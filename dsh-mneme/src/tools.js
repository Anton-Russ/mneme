import { defineTool } from "@deepseek-ai/dsh-tools";
import { createScopeResolver, isHardWallWorkspace, normalizeExplicitScope, resolveScopeStamp, sessionKeyOf, sessionOf } from "./scope.js";
import { describeLocalRuntime, resolveRuntimeEntry } from "./runtime/loader.js";
import { defaultRuntimeDir } from "./runtime/layout.js";
import { hostModulesDir, loadRuntimeManifest, provisionRuntime } from "./runtime/provision.js";
import { matchesPlatform } from "./runtime/closure.js";
import { verifyPayload } from "./runtime/verify.js";
import { TOOL_GUIDE, CONTINUITY_TOOL_RULE } from "./guide.js";
import { injectChildEnabled } from "./config.js";
import { normalizeScopeStateDimension, normalizeScopeStateValue, normalizeScopeStateState } from "./scope-state.js";
import { lastUserQuery } from "./inject.js";
import { formatTimeAgo } from "./date-hint.js";
import { langOf } from "./lang.js";
// issue #607：工具报错里的 CLI 命令同样要给绝对路径入口——profile 装的插件没有
// 全局 shim，光写 `dsh-mneme-choro` 用户照抄只会 command not found。
import { choroCliCommandFrom } from "./wiki/cli-hint.js";
// 知识库三工具（契约 §3.4）：定义住在 kb/tools.js，本文件只决定注册不注册。
import { kbToolDefinitions } from "./kb/tools.js";

const TEXT_OUTPUT = (text) => [{ type: "text", text }];
// 工具报错里的命令串：本文件在 src/ 与 lib/ 同一层（bin/ 的父级），模块加载时推导一次。
// 推导不出（源码树被裁剪）就返回 null，文案退回通用说法。
const CHORO_CLI = choroCliCommandFrom(import.meta.url, "<repo>");
const incompleteChoroSearch = (pages) =>
  `Search was incomplete because these pages could not be read (${pages.join(", ")}). Check the local checkout and page permissions.`;
// Per-registry tool-name registry: guards against duplicate registration on
// live patch reload (DSH Desktop `patchReload: "live"`) where a plugin may be
// re-applied on the same tools registry without an intervening unregister.
const REGISTERED_TOOLS = new WeakMap();

// Wire shape emitted by service.toApiList: shared by memory_search and
// memory_list so their output schemas always declare every key the runtime
// value carries (additionalProperties: false would reject undeclared keys).
const MEMORY_ITEM_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    id: { type: "string", required: true },
    type: { type: "string", required: true },
    title: { type: "string", required: true },
    content: { type: "string", required: true },
    tags: { type: "array", items: { type: "string" } },
    importance: { type: "integer", required: true },
    source: { type: "string" },
    // v0.8.0 A2：scope 标注与事件发生时间随行透出（未标注时缺省，可选属性）。
    // v0.8.1 底座：scope 来源（auto/explicit）与决策时间随行透出（同样可选）。
    agent_scope: { type: "string" },
    workspace_scope: { type: "string" },
    agent_scope_source: { type: "string" },
    workspace_scope_source: { type: "string" },
    scope_decided_at: { type: "string" },
    sensitivity: { type: "string" },
    occurred_at: { type: "string" },
    // #230：document 指针行的文件定位——「全文按需读」的入口；普通行缺省。
    doc_path: { type: "string" },
    // #735：`_score` 与 #713 的 vectorSearchThreshold 是同一把尺子——它就是
    // finalThreshold 真的比过的那一个余弦（service.js 的 searchMemories 末尾按
    // fuseRecall 记下的 signals.vector 回填），只在向量路命中时出现；
    // keyword 模式、memory_list / memory_get 恒不带该键，所以是可选项。
    // 之所以必须在这里声明：schema 是 additionalProperties:false，未声明的键会被
    // 宿主 in-process 校验直接拒收（#735 = 向量路一开 memory_search 就整体报
    // "invalid output"）。#713 那次只补了 DTO 产地、没补声明，测试只断 DTO 形状
    // 而不过 output schema，于是两边各自绿着、合起来红。
    _score: { type: "number" },
    created_at: { type: "string", required: true },
    updated_at: { type: "string", required: true }
  }
};
// 导出供回归测试断言 memory_get 与共享 schema 同源（#184 防漂移护栏）。
export { MEMORY_ITEM_SCHEMA };

// v0.8.0 A2：occurred 时间窗参数 → store 过滤选项（list/count 同口径）；
// 未传参返回空对象，既有调用方不受影响。（A3 复核：此处入参仅含 occurred 边界。）
function occurredWindow(args) {
  const from = args?.occurred_from ?? null;
  const to = args?.occurred_to ?? null;
  return from !== null || to !== null ? { occurredFrom: from, occurredTo: to } : {};
}

// v0.8.0 A3：strictScope 硬过滤的 visibility 选项（store.list/count 同口径）。
// flag 关或会话 scope 未解析出（flag 关时解析器返回 null）→ 空对象不过滤；
// scope 为 {null,null}（匿名会话）时照传——store 侧 fail-closed 只放行未标注行。
function strictVisibility(config, scope) {
  if (config?.strictScope !== true || !scope) return {};
  return { visibility: { agentScope: scope.agent_scope, workspaceScope: scope.workspace_scope } };
}

// v0.8.0 A2：检索结果的 provenance 附加段——只在有标注时出现，未标注行渲染
// 与 A2 前逐字节一致。
const MEMORY_PROVENANCE = (m) => {
  const parts = [];
  if (m.occurred_at) parts.push(`occurred: ${m.occurred_at}`);
  if (m.agent_scope || m.workspace_scope) {
    parts.push(`scope: ${m.agent_scope ?? "global"} / ${m.workspace_scope ?? "global"}`);
  }
  if (m.sensitivity) parts.push(`sensitivity: ${m.sensitivity}`);
  return parts.length ? ` | ${parts.join(" | ")}` : "";
};

// 条目年龄段（模型可见时间线索）：created 是落库时间，与 updated 一起给，因为
// updated 会被巩固合并刷新（见 src/date-hint.js 顶部），单看 updated 会把旧条目
// 当新条目。带前导分隔符返回，created_at 是 schema 必填列，形状不对才整段消失
// （不留悬空 ` | `）。
//
// #801：这里原来给的是 `2026-12-04` 这种 UTC 日期串，而读它的模型活在宿主本地
// 时区里——UTC+8 的凌晨（占一天的三分之一）会把十几分钟前的事标成前一天。改成
// 相对时间，顺带短了六个字符。语言由调用方给：本函数是模块级的，读不到 config。
const MEMORY_AGE = (m, language, nowMs = Date.now()) => {
  const created = formatTimeAgo(m?.created_at, nowMs, language);
  const updated = formatTimeAgo(m?.updated_at, nowMs, language);
  const parts = [];
  if (created) parts.push(`created: ${created}`);
  if (updated) parts.push(`updated: ${updated}`);
  return parts.length ? ` | ${parts.join(" | ")}` : "";
};

// choro（M1）：chorography 只读查询对象（createChoroQueries 产物）。缺省 null =
// 装配层没接（headless/测试），三个 choro_* 工具走 hiddenTools 闸根本不注册。
// 它与 service 刻意分开传——chorography 的所有权模型与记忆域相反（spec §3）。
// kb：知识库装配对象（createKb 产物）；缺省 null = 宿主没装它，三个 kb 工具不注册。
export function createTools(ctx, service, config, embedder, sessionGate = null, choro = null, kb = null) {
  // #801：工具回执与注入行用同一套语言判定，两处的相对时间不会一个中文一个英文。
  // 但不在这里闭死：宿主热重载后会在同一个 ctx.tools 上再调一次 createTools，
  // 而已登记的工具名会被 registeredTools 挡掉（下面的跳过分支），旧执行器仍活着。
  // 闭包里留一份 language，配置改成 en 之后那批旧执行器照旧吐中文。所以存进
  // registration（与 sessionGate 同一条路），渲染时现读——注入行本来每帧都读。
  const toolsRegistry = ctx.tools;
  let registration = REGISTERED_TOOLS.get(toolsRegistry);
  if (!registration) {
    registration = { names: new Set(), sessionGate: null, config: null };
    REGISTERED_TOOLS.set(toolsRegistry, registration);
  }
  registration.sessionGate = sessionGate;
  // 存 config 而不是存 language：热重载后 config 对象换新，现读 langOf 才跟着变。
  registration.config = config;
  const registeredTools = registration.names;
  // v0.8.0 A1/A2（issue #17）：会话 scope 解析（agentPreset + workspace 反查）。
  // flag 关闭时恒返回 null——写入不标注，检索不加权，行为与 A1 前完全一致。
  // logger 透传：registry 反查失败时 warnOnce 才有出口（否则静默降级无观测）。
  const resolveSessionScope = createScopeResolver({ ctx, config, logger: ctx.logger });
  // 宿主在 render 前按成功 schema 校验返回值，仓库解析失败要走工具错误通道。
  const resolveChoroRepo = (ref) => {
    const row = choro.resolveRepo(ref);
    if (!row) {
      const reason = ref ? `Repository ${JSON.stringify(ref)} is not registered.` : "No repository is registered for chorography.";
      throw new Error(`${reason} ${CHORO_CLI ? `Run \`${CHORO_CLI}\`` : "Run `dsh-mneme-choro <repo> --apply`"} to register a repository.`);
    }
    if (row.ambiguous) {
      const choices = row.ambiguous.map(({ id, name }) => `${id} (${name})`).join(", ");
      throw new Error(`More than one repository is registered. Pass one of these repository IDs (${choices}).`);
    }
    return row;
  };
  // #249 能力说明（injectGuidanceEnabled）：开启时给「何时用」最有歧义的两个
  // 工具补一句判断指引。工具描述常驻、不进每轮上下文，这个位子零注入成本；
  // 关闭时描述逐字节不变，也不动其他工具的文案。
  // 它是注入父开关的子项（#249 第二批）：`autoInject` 关掉时这里同样不生效——
  // 工具描述是这个子项唯一住在注入器之外的落点，不在闸门内就漏了。
  // #249 N3 降级路径（continuityRescueEnabled）：宿主若不提供可挂钩的压缩前时机，
  // 双落点里的注入那一半就没有触发者，这时把规则交给 agent 自判（见 CONTINUITY_TOOL_RULE）。
  // 与能力说明各自独立：任一开关关闭时描述逐字节不变。
  // 本批不做宿主能力探测（没有可靠的探测口），所以子开关打开时这条规则常驻，与自动双落点并存。
  const withToolGuide = (name, description) => {
    let text = description;
    if (injectChildEnabled(config, "injectGuidanceEnabled") && TOOL_GUIDE[name]) text += TOOL_GUIDE[name];
    if (injectChildEnabled(config, "continuityRescueEnabled") && CONTINUITY_TOOL_RULE[name]) text += CONTINUITY_TOOL_RULE[name];
    return text;
  };

  // 硬墙名单（2026-11-15）：命中的工作区写入时盖 explicit 章，让 strictScope
  // 的硬墙真的立起来（auto 只吃软加权，圈不住）。判定与盖章的口径都在 scope.js，
  // 三处写入点（memory_save / register_document / memory_organize）共用这一份，
  // 免得哪天有人只改了其中一处。
  const stampScope = (scope, args) => {
    // autoStamping 关掉时不该有自动标注：adapter 在这一层就把 autoValue 清掉，
    // 别指望 scope.js 知道 flag 的存在（它不该知道）。
    const autoOn = config?.scopeEnabled === true;
    const autoValue = autoOn ? scope : null;
    const hardWall = autoOn
      && isHardWallWorkspace(autoValue?.workspace_scope, config?.scopeHardWallWorkspaces);
    const warn = (msg) => ctx.logger?.warn?.(msg);
    // 硬墙按工作区圈地：agent 维不跟着翻 explicit（那会把同一 agent 在别的
    // 工作区的记忆一起圈进来）。
    const agentLabel = resolveScopeStamp({
      explicitValue: args.agent_scope,
      autoValue: autoValue?.agent_scope,
      hardWall: false,
      warn
    });
    const workspaceLabel = resolveScopeStamp({
      explicitValue: args.workspace_scope,
      autoValue: autoValue?.workspace_scope,
      hardWall,
      warn
    });
    return { agentLabel, workspaceLabel, hardWall };
  };

  // 复核项 4（issue #170）：strictScope 下他 scope（explicit）的行对工具侧按
  // 「不存在」处理——update/delete 与 memory_get 同款无存在性泄漏。strictScope
  // 关、或会话身份取不到（scope 为 null）时恒可见（与 get 的短路语义一致）。
  const visibleUnderStrictScope = (memory, exec) => {
    if (config?.strictScope !== true) return true;
    const scope = resolveSessionScope(exec);
    return !scope || service.isVisibleInScope(memory, scope);
  };
  // 在调用点以「展开恒为 undefined」的形态前置校验（抛错即中止写入）。
  const assertVisibleForTool = (id, exec) => {
    const memory = id ? service.getById(id) : undefined;
    if (!visibleUnderStrictScope(memory, exec)) throw new Error("memory not found");
    return undefined;
  };
  // delete 侧需要目标行本身判断存在性（不可见 = 视作不存在，不抛错）。
  const visibleForTool = (id, exec) => {
    const memory = id ? service.getById(id) : undefined;
    return visibleUnderStrictScope(memory, exec) ? memory : undefined;
  };
  const tools = [
    defineTool({
      name: "memory_save",
      description: withToolGuide(
        "memory_save",
        "Сохраняет одну запись памяти для будущих сессий (предпочтения пользователя, состояние проекта, решения). Вызывайте, когда пользователь сообщает о постоянном предпочтении, принимается решение по проекту или обнаруживается урок. Если название совпадает, объединяется с существующей записью того же типа."
      ),
      parameters: {
        // document 不在此列（#230）：document 行只能经 memory_register_document
        // 铸造（注册校验 + doc_path + evidence），防止 memory_save 造出无指针
        // 无回链的伪行。
        type: { type: "string", required: true, enum: ["preference", "project", "decision", "history", "rejected_solution", "pitfall", "constraint"], description: "preference=профиль пользователя; project=знания и состояние проекта; decision=ключевое решение; history=сводка разговора; rejected_solution=отклонённый/брошенный подход к реализации; pitfall=урок отладки (симптом+причина+исправление); constraint=инженерное ограничение" },
        title: { type: "string", required: true, description: "Короткое уникальное название" },
        content: { type: "string", required: true, description: "Текст записи памяти" },
        tags: { type: "array", items: { type: "string" }, description: "Необязательные теги" },
        importance: { type: "integer", description: "1-5; >= порога автоматически внедряется в будущие сессии" },
        source: { type: "string", description: "Необязательное происхождение" },
        sensitivity: { type: "string", description: "Необязательная метка чувствительности (произвольная, например личные). Записи с одинаковым названием и разной чувствительностью остаются отдельными вместо объединения." },
        occurred_at: { type: "string", description: "Необязательный момент ISO-8601, когда произошло запоминаемое событие (отличается от времени записи). Некорректные значения игнорируются." },
        agent_scope: { type: "string", description: "Необязательное явное объявление области агента (issue #170): 'global' или '*' делает эту запись памяти видимой для каждого агента; любое другое значение сужает её до этой метки. Переопределяет автоматическую метку носителя для этой записи; учитывается даже при отключённой автоматической разметке областей." },
        workspace_scope: { type: "string", description: "Необязательное явное объявление области рабочего пространства: 'global' или '*' делает эту запись памяти видимой в каждом рабочем пространстве; любое другое значение сужает её до этой метки. Переопределяет автоматическую метку носителя для этой записи; учитывается даже при отключённой автоматической разметке областей." }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            action: { type: "string", required: true, enum: ["created", "merged", "denied"] },
            // denied 时压根没有行可指，所以 id 缺省而不是空串：空串会让「写成功但
            // id 为空」与「根本没写」在读回执时长得一样，与 #254 验收第 2 条
            // （被拒写入可解释、不静默丢弃）相悖。
            id: { type: "string", description: "ID строки; отсутствует при action=denied." },
            reason: { type: "string", description: "Причина отклонения при action=denied: blank | noise | sensitive." }
          }
        },
        render: (_args, value) => TEXT_OUTPUT(value.action === "denied"
          ? `memory save rejected (${value.reason ?? "denied"}): nothing was written`
          : `memory ${value.action}: ${value.id}`)
      },
      async execute(args, exec) {
        // scope 标注（v0.8.1 底座，issue #170）：默认由会话身份解析（载体自动
        // 标注，盖 auto 章）；显式 agent_scope/workspace_scope 参数逐维覆盖并盖
        // explicit 章。解析绝不抛错、取不到落 NULL。
        // 复核项 2（#170）：scopeEnabled 只门控「自动标注」分支——显式声明与
        // 读取身份（search/list/get/注入经同一解析器）不受 flag 限制，否则
        // strictScope 硬墙会被 flag 静默拆掉（fail-open）。
        // （存储 NULL，由 source 列与「从未标注」区分）。非字符串参数在工具
        // 入参 schema 层即被拒（type: "string"）——脏值到不了归一化，无静默放宽。
        const scope = resolveSessionScope(exec);
        // 硬墙（2026-11-15）：命中 config.scopeHardWallWorkspaces 的工作区，
        // 自动标注改盖 explicit 章——auto 只吃软加权，圈不住（见 stampScope）。
        const { agentLabel, workspaceLabel } = stampScope(scope, args);
        const result = service.saveWithDedupe({
          // #254 写入准入的计数单位：会话键作为瞬时字段随写入传递（与 _mergeInto /
          // _overwrite 同款约定，不落库）。缺会话身份的宿主返回 null = 这次写入不进
          // 预算；系统写入（dream / summarize / organize）从不带这个字段。
          _sessionKey: sessionKeyOf(exec),
          type: args.type,
          title: args.title,
          content: args.content,
          tags: args.tags ?? [],
          importance: args.importance ?? 3,
          source: args.source ?? "tool",
          ...(agentLabel ? { agent_scope: agentLabel.value, agent_scope_source: agentLabel.source } : {}),
          ...(workspaceLabel ? { workspace_scope: workspaceLabel.value, workspace_scope_source: workspaceLabel.source } : {}),
          ...(args.sensitivity !== undefined ? { sensitivity: args.sensitivity } : {}),
          ...(args.occurred_at !== undefined ? { occurred_at: args.occurred_at } : {})
        });
        // #254 第 1 级硬拒：工具层是模型唯一能看到这次失败的地方，必须显式回一句
        // 可行动的拒绝理由。静默返回成功会让模型以为记住了，然后永远不再重写。
        if (result.action === "denied") return { action: "denied", reason: result.reason };
        return { action: result.action, id: result.memory.id };
      }
    }),

    defineTool({
      name: "memory_search",
      description: withToolGuide(
        "memory_search",
        "Ищет в хранилище памяти между сессиями прошлый контекст (решённые проблемы, предпочтения пользователя, решения по проекту). ВАЖНО: соответствующие записи памяти между сессиями уже внедряются в ваш контекст каждый ход — вызывайте только когда внедрённый блок памяти не содержит необходимого или нужно найти конкретное. Совпадения по подстроке в title/content/tags, а также семантический (векторный) поиск и необязательный rerank при настроенном провайдере embeddings. Возвращает подходящие записи с источником и метками времени."
      ),
      // A2 检索接线：occurred 时间窗 + 会话 scope 加成（见 execute）。
      parameters: {
        query: { type: "string", required: true, description: "Текст поиска; совпадение по подстроке в title/content/tags" },
        limit: { type: "integer", description: "Максимум результатов (по умолчанию 20)" },
        mode: { type: "string", enum: ["auto", "keyword", "vector", "hybrid"], description: "auto (по умолчанию) = сначала keyword, затем векторное дополнение при включении; keyword = только текст; vector = сначала семантическое вспоминание (при неудаче keyword); hybrid = вектор ведущий, keyword заполняет оставшиеся slots" },
        semantic: { type: "boolean", description: "Сокращение: включить семантическое (векторное) вспоминание (то же, что mode=vector при true)" },
        rerank: { type: "boolean", description: "Запустить rerank cross-encoder по кандидатам, если настроен локальный reranker (по умолчанию true)" },
        occurred_from: { type: "string", description: "Необязательная нижняя граница ISO даты/времени, когда произошло запоминаемое событие (occurred_at, при отсутствии created_at). Значения только с датой включают весь этот день с 00:00Z." },
        occurred_to: { type: "string", description: "Необязательная верхняя граница occurred_at. Значения только с датой включают весь этот день до 23:59:59.999Z." }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            items: {
              type: "array", required: true,
              items: MEMORY_ITEM_SCHEMA
            }
          }
        },
        render: (_args, value) => {
          const items = value.items ?? [];
          if (items.length === 0) return TEXT_OUTPUT("No memory entries found.");
          const body = items
            .map((m, i) => {
              const preview = (m.content ?? "").replace(/\s+/g, " ").trim();
              const cut = preview.length > 200 ? `${preview.slice(0, 200)}…` : preview;
              return `[${i + 1}] ${m.title}\n    ID: ${m.id} | type: ${m.type} | importance: ${m.importance}${MEMORY_AGE(m, langOf(registration.config))}${MEMORY_PROVENANCE(m)}\n    ${cut}`;
            })
            .join("\n\n");
          return TEXT_OUTPUT(`Found ${items.length} memory entr${items.length === 1 ? "y" : "ies"}:\n\n${body}`);
        }
      },
      async execute(args, exec) {
        const limit = args.limit ?? 20;
        const mode = args.semantic === true && !args.mode ? "vector" : args.mode ?? "auto";
        // v0.8.0 A2（issue #17）：scope 检索加权 + occurred 时间窗的检索接线。
        // flag 关闭或解析不出 scope 时为 null，检索行为与 A2 前一致。
        const scope = resolveSessionScope(exec);
        const occurredFrom = args.occurred_from ?? null;
        const occurredTo = args.occurred_to ?? null;
        const rows = await service.searchMemories(args.query, {
          mode,
          topK: limit,
          useRerank: args.rerank !== false,
          ...(scope ? { scope } : {}),
          ...(occurredFrom !== null || occurredTo !== null ? { occurredFrom, occurredTo } : {})
        });
        return { items: service.toApiList(rows) };
      }
    }),

    defineTool({
      name: "memory_list",
      description: "Список записей памяти по типу: сначала с высокой важностью, затем новые, с пагинацией. Установите include_archived=true, чтобы также включить архивные (скрытые) записи, чтобы их можно было найти и восстановить.",
      parameters: {
        type: { type: "string", enum: ["preference", "project", "decision", "history", "rejected_solution", "pitfall", "constraint", "document"], description: "Фильтр по типу; опустите для всех. 'document' (#230) = строки-указатели на документы, зарегистрированные агентом" },
        limit: { type: "integer", description: "Размер страницы (по умолчанию 50)" },
        offset: { type: "integer", description: "Смещение страницы (по умолчанию 0)" },
        include_archived: { type: "boolean", description: "Включить архивные (скрытые) записи, чтобы их можно было найти и восстановить (по умолчанию false)" },
        occurred_from: { type: "string", description: "Необязательная нижняя граница ISO даты/времени, когда произошло запоминаемое событие (occurred_at, при отсутствии created_at). Значения только с датой включают весь этот день с 00:00Z." },
        occurred_to: { type: "string", description: "Необязательная верхняя граница occurred_at. Значения только с датой включают весь этот день до 23:59:59.999Z." },
        workspace_scope: { type: "string", description: "Необязательно: список только записей, принадлежащих точно этой метке рабочего пространства (точное совпадение, любой источник области). Это фильтр выбора, а не ограничение видимости — он НЕ расширяет то, что скрывает strictScope." }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            items: {
              type: "array", required: true,
              items: MEMORY_ITEM_SCHEMA
            },
            total: { type: "integer", required: true }
          }
        },
        render: (_args, value) => {
          const items = value.items ?? [];
          if (items.length === 0) return TEXT_OUTPUT(`0 memory entries (of ${value.total}).`);
          const body = items
            .map((m, i) => `[${i + 1}] ${m.title} (type=${m.type}, importance=${m.importance})\n    ID: ${m.id}${MEMORY_AGE(m, langOf(registration.config))}${MEMORY_PROVENANCE(m)}`)
            .join("\n\n");
          return TEXT_OUTPUT(`${items.length} memory entries (of ${value.total}):\n\n${body}`);
        }
      },
      async execute(args) {
        const includeArchived = args.include_archived === true;
        // 选料视图（2026-11-15）：按工作区精确列出，供人挑着搬到别处。
        // 它与下面那行 visibility 是两件事：visibility 决定「看得见什么」，
        // 这个决定「列的是哪一格」。两者叠加（AND）——所以给一个他区的标签
        // 也不会把 strictScope 挡住的行翻出来。
        const pickScope = typeof args.workspace_scope === "string" ? args.workspace_scope : null;
        const rows = service.toApiList(service.list({
          type: args.type,
          limit: args.limit ?? 50,
          offset: args.offset ?? 0,
          includeArchived,
          ...(pickScope ? { workspaceScope: pickScope } : {}),
          ...occurredWindow(args),
          // A3：strict 开启时按会话 scope 硬过滤（宿主按 (args, runContext) 调用，
          // 从 arguments 取第二参）。
          ...strictVisibility(config, resolveSessionScope(arguments[1]))
        }));
        return {
          items: rows,
          total: service.count(args.type, {
            includeArchived,
            ...(pickScope ? { workspaceScope: pickScope } : {}),
            ...occurredWindow(args),
            ...strictVisibility(config, resolveSessionScope(arguments[1]))
          })
        };
      }
    }),

    defineTool({
      name: "memory_get",
      description: "Получить одну запись памяти по ID и вернуть её полное содержимое как текст. Используйте после memory_list для чтения конкретной записи.",
      parameters: {
        id: { type: "string", required: true, description: "ID записи памяти" }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            // 与 memory_search / memory_list 共用同一份 item schema——DTO 由
            // toApiList 统一产出，内联副本曾漏掉 v0.8.1 的 scope 来源三键，
            // 任何被标注过的行都过不了 in-process 校验（#184）。
            memory: MEMORY_ITEM_SCHEMA
          }
        },
        render: (_args, value) => {
          const m = value.memory;
          // #230：document 指针行把文件路径亮在首行——「全文按需读」从这里拿路径。
          const doc = m.doc_path ? ` | doc: ${m.doc_path}` : "";
          return TEXT_OUTPUT(`${m.title}\nID: ${m.id} | type: ${m.type} | importance: ${m.importance}${doc}${MEMORY_AGE(m, langOf(registration.config))}${MEMORY_PROVENANCE(m)}\n\n${m.content}`);
        }
      },
      async execute(args) {
        const memory = service.getById(args.id);
        if (memory === undefined) throw new Error("memory not found");
        // v0.8.0 A3：strictScope 下他 scope 的行按不存在处理（无存在性泄漏）。
        // 宿主注册表按 (args, runContext) 两参调用处理器，从 arguments 取第二参。
        const runContext = arguments[1];
        const scope = resolveSessionScope(runContext);
        if (config.strictScope === true && scope && !service.isVisibleInScope(memory, scope)) {
          throw new Error("memory not found");
        }
        return { memory: service.toApiList([memory])[0] };
      }
    }),

    defineTool({
      name: "memory_update",
      description: "Изменить существующую запись памяти (название, содержимое, тип, теги, важность).",
      parameters: {
        id: { type: "string", required: true, description: "ID записи памяти" },
        title: { type: "string" },
        content: { type: "string" },
        // document 不在此列（#230）：type 不许改入 document——既有 document 行
        // 的摘要修复（只改 content/title）不受影响。
        type: { type: "string", enum: ["preference", "project", "decision", "history", "rejected_solution", "pitfall", "constraint"] },
        tags: { type: "array", items: { type: "string" } },
        importance: { type: "integer", description: "1-5" },
        reason: { type: "string", description: "Необязательный контекст исправления (что пользователь фактически сказал/хотел), записывается для размышления" },
        agent_scope: { type: "string", description: "Необязательное явное исправление области агента (issue #170): 'global' или '*' расширяет видимость для каждого агента; любое другое значение сужает её до этой метки. Опустите, чтобы сохранить текущую область агента. Записывается как явное решение об области (с аудитом)." },
        workspace_scope: { type: "string", description: "Необязательное явное исправление области рабочего пространства: 'global' или '*' расширяет видимость для каждого рабочего пространства; любое другое значение сужает её до этой метки. Опустите, чтобы сохранить текущую область рабочего пространства. Записывается как явное решение об области (с аудитом)." }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            memory: {
              type: "object",
              additionalProperties: false,
              properties: {
                id: { type: "string", required: true },
                title: { type: "string", required: true },
                content: { type: "string", required: true }
              }
            }
          }
        },
        render: (_args, value) => TEXT_OUTPUT(`Updated memory ${value.memory.id}: ${value.memory.title}`)
      },
      async execute(args) {
        // v0.9.0：失败表的 query 是「当时到底想干什么」唯一的落点，而 service
        // 层看不到会话（它只认 ctx.query，见 src/service.js 的 saveFailure 注释）。
        // 工具层是唯一同时握着改写动作与本轮会话的入口：没给 reason 就退回当轮用户
        // 原话，取法与注入侧共用同一份实现（src/inject.js 的 lastUserQuery），不复制
        // 第二份。两边都取不到时仍然写 NULL——空串会假装「有意图」，NULL 才说实话。
        const exec = arguments[1];
        const reason = typeof args.reason === "string" ? args.reason.trim() : "";
        const query = reason || lastUserQuery(exec) || undefined;
        const memory = service.update(args.id, {
          title: args.title,
          content: args.content,
          type: args.type,
          tags: args.tags,
          importance: args.importance,
          // 复核项 4（#170）：strictScope 下他 scope 的行按「不存在」处理（与 get 对齐），
          // 展开恒为 undefined，仅承担写入前校验。
          ...(assertVisibleForTool(args.id, exec)),
          ...(args.agent_scope !== undefined ? { agent_scope: args.agent_scope } : {}),
          ...(args.workspace_scope !== undefined ? { workspace_scope: args.workspace_scope } : {})
        }, { query });
        return { memory: { id: memory.id, title: memory.title, content: memory.content } };
      }
    }),

    defineTool({
      name: "memory_delete",
      description: "Безвозвратно удалить запись памяти.",
      parameters: {
        id: { type: "string", required: true }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: { deleted: { type: "boolean", required: true } }
        },
        render: (_args, value) => TEXT_OUTPUT(value.deleted ? "Memory deleted." : "Memory not found.")
      },
      async execute(args) {
        // 复核项 4（#170）：不可见（explicit 他 scope）= 视作不存在，无存在性泄漏。
        const target = visibleForTool(args.id, arguments[1]);
        if (target) service.remove(args.id);
        return { deleted: !!target };
      }
    }),

    defineTool({
      name: "memory_forget",
      description:
        "Прекратить автоматическое внедрение записи памяти и её появление в поисках и списках без удаления. Запись остаётся в хранилище; передайте forgotten: false для восстановления. #532: подавление относится к СТРОКЕ — факты, объединённые в одну запись, теряют видимость вместе. Если запрос касается одного факта среди нескольких в строке, сначала изучите строку (memory_get), при необходимости разделите её через memory_update или укажите в ответе, что ещё было затронуто подавлением (docs/FORGET.md описывает пробел замены за этим).",
      parameters: {
        id: { type: "string", required: true },
        forgotten: { type: "boolean", description: "Подавить (true, по умолчанию) или восстановить (false) видимость записи" }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            memory: {
              type: "object",
              additionalProperties: false,
              properties: {
                id: { type: "string", required: true },
                forgotten: { type: "boolean", required: true }
              }
            },
            // 取代链连带面（#532）：predecessors = 这行取代了几条更早的记忆；
            // chainActive = 这条链**现在**是否仍压着它们（继任者被归档后不再压）；
            // activePredecessors = 前序里仍活跃（未归档未遗忘）的条数——只有这部分
            // 才是「显式搜索仍可达」（PR #681 评审：别对已退场的前序承诺可查）。
            chain: {
              type: "object",
              additionalProperties: false,
              properties: {
                predecessors: { type: "integer", required: true },
                activePredecessors: { type: "integer" },
                chainActive: { type: "boolean" },
                supersededBy: { type: "string" }
              }
            }
          }
        },
        render: (_args, value) => {
          const base = `Memory ${value.memory.id} injection ${value.memory.forgotten ? "suppressed" : "restored"}.`;
          const preds = value.chain?.predecessors ?? 0;
          const chainActive = value.chain?.chainActive === true;
          if (!value.memory.forgotten || preds === 0 || !chainActive) return TEXT_OUTPUT(base);
          const active = value.chain?.activePredecessors ?? 0;
          const reachable = active > 0
            ? (active === preds
              ? " Explicit search can still reach them."
              : ` Explicit search can still reach the ${active} that remain active.`)
            : "";
          return TEXT_OUTPUT(
            `${base} It supersedes ${preds} older ${preds === 1 ? "entry" : "entries"}; ` +
            `they are not treated as the current value.${reachable}`
          );
        }
      },
      async execute(args) {
        if (service.getById(args.id) === undefined) {
          throw new Error("memory not found");
        }
        // 先读链（setForget 不改 superseded_by，两侧等价；放在前面是为了让「找不到
        // 链」与「行不存在」共用一个前置检查，不产生第二次 getById）。
        // typeof 守卫与 service.js 的 store 层守卫对称：生产 createService 一定有这个
        // 方法，但旧装配/手写测试替身没有时，裸调用会抛 TypeError 把整条遗忘操作打掉
        // ——回执增强不该有否决权。缺方法按「无链信息」降级。
        const chain = typeof service.supersedeContext === "function" ? service.supersedeContext(args.id) : null;
        const memory = service.setForget(args.id, args.forgotten ?? true);
        return {
          memory: { id: memory.id, forgotten: memory.forgotten },
          ...(chain
            ? {
                chain: {
                  predecessors: chain.predecessors,
                  activePredecessors: chain.activePredecessors,
                  chainActive: chain.chainActive,
                  ...(chain.supersededBy ? { supersededBy: chain.supersededBy } : {})
                }
              }
            : {})
        };
      }
    }),

    // #249 第二批：显式 pin。注入侧原来靠「type 是 constraint/preference 就算
    // 重要」推断谁该每轮置顶，那是隐含假设——库里 1100+ 条自动成了「每轮必进」
    // 的候选而预算只有 5，真正该进去的反而排到二十名外。这个工具是那条推断的
    // 唯一人工替代口：钉住 = 每轮注入块最前面那几条（受 pinnedInjectBudget 约束），
    // 与类型无关（写得最全的那版常常是 pattern）。
    //
    // 三个边界写在这里：
    // - 它不改记忆内容，也不改任何「记忆行」字段，只动 pinned_memories 这张关系
    //   表，所以与 memory_forget / memory_archive / set_scope_state 都是**不同的轴**：
    //   遗忘/归档/暂停作用域仍然优先——被它们处理掉的行就算钉着也不会注入，
    //   回执里的 injectable 就是如实告诉我们这件事。
    // - 存在性校验走 visibleForTool：strictScope 下 he scope 的行按「不存在」处理，
    //   与 memory_delete 同款无存在性泄漏。
    // - unpin 幂等：本来没钉也返回 pinned:false，不报错。
    defineTool({
      name: "memory_pin",
      description:
        "Закрепить запись памяти так, чтобы она внедрялась в начало блока памяти каждый ход, независимо от типа и позиции в рейтинге относительно других записей. Используйте только когда пользователь явно говорит, что запись должна всегда присутствовать (жёсткое правило, постоянное предпочтение); это не способ отметить что-то как важное — важность уже влияет на рейтинг. Закреплённые записи подчиняются забыванию, архивированию, шлюзу области и двум переключателям внедрения: при выключенном autoInject хост вообще не регистрирует injector, а при pinnedInjectBudget=0 пул закреплений выключен (его значение по умолчанию). В любом случае закреплённая запись не внедряется через канал закрепления, и квитанция сообщает injectable: false. Квитанция отвечает на вопрос, открыт ли канал закрепления прямо сейчас, а не удерживается ли эта запись вне каждого блока: строка с false всё ещё может быть выбрана обычным путём кандидатов по собственным достоинствам. Передайте unpin: true для снятия. Порядок закрепления — первым закреплённым первым, поэтому самое старое закрепление занимает место при нехватке бюджета.",
      parameters: {
        id: { type: "string", required: true, description: "ID записи памяти для закрепления (или unpin с unpin: true)" },
        note: { type: "string", description: "Необязательная короткая причина для закрепления, чтобы позже поняли, почему запись закреплена" },
        unpin: { type: "boolean", description: "true снимает закрепление вместо установки" }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            memory_id: { type: "string", required: true },
            pinned: { type: "boolean", required: true },
            // 如实回显库现值，不是回显入参：重钉一条已有的 pin 不刷新 created_at，
            // 回显它才看得出「这次其实没改变顺序」。
            created_at: { type: "string" },
            note: { type: "string" },
            // 钉着 ≠ 会注入。遗忘/归档/暂停作用域/autoInject 关/pinnedInjectBudget=0
            // 都优先于 pin，把这件事放进回执，而不是让用户以为钉完就一定出现在上下文里。
            // 回执回答的是「pin 这条通道此刻开不开」：报 false 不等于这条记忆一定不在
            // 上下文里——它仍可能凭自身重要性走常规候选路进块。
            // autoInject 是这条通道的总闸：关着时宿主根本不注册注入器
            // （src/index.js:617 的 if (cfg.autoInject)），pin 段自然也不执行。
            injectable: { type: "boolean", required: true }
          }
        },
        render: (_args, value) => {
          if (!value.pinned) return TEXT_OUTPUT(`Memory ${value.memory_id} is no longer pinned.`);
          const when = value.created_at ? ` (pinned at ${value.created_at})` : "";
          const blocked = value.injectable
            ? ""
            : " The pin channel is closed right now (forgotten, archived, inside a paused scope, autoInject off, or pinnedInjectBudget is 0 — the pin pool is off by default), so it is not placed at the top of the block; the ordinary candidate path can still pick it up on its own merits.";
          return TEXT_OUTPUT(`Memory ${value.memory_id} is pinned${when}.${blocked}`);
        }
      },
      async execute(args) {
        // 不可见（explicit 他 scope）= 视作不存在，无存在性泄漏。
        const target = visibleForTool(args.id, arguments[1]);
        if (target === undefined) throw new Error("memory not found");
        // 钉着 ≠ 会注入。这里必须跟注入侧用同一个出口判定，否则回执照样会说谎：
        // 暂停作用域的行在 enforce 档会被 scopeStateGate 剔掉，但 forgotten/archived
        // 两个标志位对此一无所知——只算这两项，一条被暂停作用域挡住的行就会报
        // injectable: true 而实际一条都没注入。filterPaused 正是那个出口（开关关、
        // 或只开观察档时它原样返回，于是此时报 true 是对的：那种状态下本来就不拦）。
        // #593 遗留缺口：pin 池整体由 pinnedInjectBudget 开关（src/service.js:1885 的
        // pinnedBudget > 0 才读表选路），而它默认 0 = 关闭。只看遗忘/归档/暂停作用域时，
        // 预算为 0 的一条回执照样报 injectable: true——钉住的动作确实成功了，但它此刻
        // 一条都不会被注入，这正是「返回成功不等于生效」。预算 0 必须报 false。
        //
        // 同一类谎话的第二处（CodeRabbit 在 #596 指出）：autoInject 才是 pin 通道的总闸
        // ——关着时 src/index.js:617 根本不注册注入器，pin 段无从执行，而回执仍会报
        // true。config schema 里它的默认值是 true（src/config.js:10），所以按「只有显式
        // false 才算关」判：拿不到已填 defaults 的 config（测试直连 createTools）时不会
        // 被误报成 false。
        //
        // 仍然没建模的：候选池侧的 type / importance / codingGate 闸（一条被钉的
        // document 行同样进不了注入块）。那几道闸随候选池变化，回执不做猜测；
        // 这里只回答「pin 这条通道此刻开不开」——报 false 也不等于这条记忆一定不在
        // 上下文里，它仍可能凭自身重要性走常规候选路进块。
        const pinnedBudget = Math.max(0, Math.min(5, Math.floor(config?.pinnedInjectBudget ?? 0)));
        const autoInjectOn = config?.autoInject !== false;
        const injectable =
          autoInjectOn &&
          pinnedBudget > 0 &&
          !target.forgotten &&
          !target.archived &&
          service.filterPaused([target]).length > 0;
        if (args.unpin === true) {
          service.unpinMemory(target.id);
          return { memory_id: target.id, pinned: false, injectable };
        }
        const row = service.pinMemory(target.id, { note: args.note });
        if (row === undefined) throw new Error("pin could not be recorded");
        return {
          memory_id: row.memory_id,
          pinned: true,
          created_at: row.created_at,
          // 没写过理由时键整个不出现（output schema 是闭合的，留 undefined 等于空壳）。
          ...(row.note === undefined ? {} : { note: row.note }),
          injectable
        };
      }
    }),

    defineTool({
      name: "memory_archive",
      description:
        "Архивировать запись памяти (скрыть её из активных списков, поиска, внедрения и консолидации снов) или восстановить её. Архивные записи остаются в хранилище и восстанавливаются: передайте archived=false для восстановления и используйте memory_list с include_archived=true, чтобы найти архивные записи. Архивируйте только по просьбе пользователя или когда запись явно устарела/больше не актуальна — не архивируйте заранее в середине сессии для уборки.",
      parameters: {
        id: { type: "string", required: true, description: "ID записи памяти" },
        archived: { type: "boolean", description: "Архив (true, по умолчанию) или восстановление (false) записи" }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            memory: {
              type: "object",
              additionalProperties: false,
              properties: {
                id: { type: "string", required: true },
                archived: { type: "boolean", required: true }
              }
            }
          }
        },
        render: (_args, value) => TEXT_OUTPUT(`Memory ${value.memory.id} ${value.memory.archived ? "archived" : "restored"}.`)
      },
      async execute(args) {
        if (service.getById(args.id) === undefined) {
          throw new Error("memory not found");
        }
        const memory = service.setArchived(args.id, args.archived ?? true);
        return { memory: { id: memory.id, archived: memory.archived } };
      }
    }),

    // #471：政策轴——作用域级可逆闸门。与 memory_forget/memory_archive 的分工：
    // 那两个是事实轴的单条操作（改的是「这条记忆属于谁 / 还算不算数」，一条条来）；
    // 本工具是政策轴的按作用域操作（改的是「这一路现在通不通」，跨会话存续、
    // 松开即原样回来，一条记忆行都不动）。判断指引：整条工作线要临时静音用本工具；
    // 单条记忆不该再被想起才用 memory_forget/memory_archive。
    defineTool({
      name: "set_scope_state",
      description:
        "Нажать или снять обратимый шлюз одной области (issue #471): пока приостановлено, записи памяти этой области остаются сохранёнными и неизменными, но не внедряются и не участвуют в консолидации снов. Это не удаление и не забывание — снимите с state=active, и всё вернётся точно как было, поэтому это правильный инструмент для временного отключения целого потока работы вместо редактирования записей по одной. dimension — agent или workspace; scope_value — сама метка, или * для глобального шлюза этого измерения. Оба переключателя (scopeState.enabled/enforce) выключены по умолчанию, поэтому установка состояния не влияет на внедрение, пока пользователь не включит их на панели.",
      parameters: {
        dimension: { type: "string", required: true, description: "Измерение области для нажатия: \"agent\" или \"workspace\"" },
        scope_value: { type: "string", required: true, description: "Метка области или \"*\" для глобального шлюза этого измерения" },
        state: { type: "string", required: true, description: "\"paused\" нажимает шлюз, \"active\" снимает его" },
        note: { type: "string", description: "Необязательная короткая причина, хранится с решением, чтобы следующий читатель понял, почему шлюз был нажат" }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            scope: {
              type: "object",
              additionalProperties: false,
              properties: {
                dimension: { type: "string", required: true },
                scope_value: { type: "string", required: true },
                state: { type: "string", required: true },
                // 理由要能读回来：不带它，下次读的人只知道「按下过」却不知道为什么。
                // 这与库层 setScopeState 的 note 取舍是同一条理由——不带理由的重按
                // 不抹掉旧理由，正是为了让这里读得回来。可选：从没写过就没有。
                note: { type: "string" },
                decided_at: { type: "string", required: true }
              }
            }
          }
        },
        // 回执如实回显当前值（不是回显入参）：同一个状态重复按下时 decided_at 保持
        // 首次值，回显它才看得出「这次没有真的改变什么」。
        render: (_args, value) =>
          TEXT_OUTPUT(
            `Scope ${value.scope.dimension}:${value.scope.scope_value} is now ${value.scope.state} (decided at ${value.scope.decided_at}).`
          )
      },
      async execute(args) {
        const dimension = normalizeScopeStateDimension(args.dimension);
        const scopeValue = normalizeScopeStateValue(args.scope_value);
        const state = normalizeScopeStateState(args.state);
        if (dimension === null) throw new Error("dimension must be \"agent\" or \"workspace\"");
        if (scopeValue === null) throw new Error("scope_value must be a non-empty label or \"*\"");
        if (state === null) throw new Error("state must be \"active\" or \"paused\"");
        const row = service.setScopeState({ dimension, scope_value: scopeValue, state, note: args.note });
        if (row === undefined) throw new Error("scope state could not be recorded");
        return {
          scope: {
            dimension: row.dimension,
            scope_value: row.scope_value,
            state: row.state,
            // 没写过理由时键整个不出现（而不是 note: undefined）：output schema 是
            // 闭合的，DTO 矩阵会拿真实返回值过 validateJsonSchemaValue，留一个
            // 值为 undefined 的键等于留个空壳。
            ...(row.note === undefined ? {} : { note: row.note }),
            decided_at: row.decided_at
          }
        };
      }
    }),

    // #230（#164 设计稿评审线）：document 型记忆注册——agent 产长文档的指针
    // 行铸造口。写入权分离：全文归 agent（管线对文件零读零写零改），库里只
    // 存摘要 + doc_path + evidence 三样；C2 比对去重、supersede 记账在
    // service.registerDocument（src/document.js）内完成。判断指引：调研报告/
    // 设计稿/长整理产物「存外档」用本工具；原子事实（偏好/决策/教训）仍走
    // memory_save；tag 与章节名建议用英文（跨语言稳定键），摘要正文可多语言。
    defineTool({
      name: "memory_register_document",
      description:
        "Зарегистрировать документ, созданный агентом (отчёт о исследовании, дизайн-документ, длинную сводку), в памяти как строку-указатель. Разделение прав на запись: полный текст остаётся на диске за агентом — pipeline никогда не читает и не перезаписывает его; БД хранит только summary + doc_path + evidence. Проверяет существование файла (абсолютный путь, непустой обычный файл), сопоставляет evidence с реальными ID памяти (все выдуманные evidence отклоняются; неизвестные ID отбрасываются, а строка помечается evidence_degraded), и выполняет дедупликацию: повторная регистрация того же path или title заменяет старую строку (старый файл никогда не трогается; content_history остаётся отслеживаемой), а лишьпочти дубликат summary другой строки документа отклоняется — обновите ту строку вместо этого. При успехе поглощённые атомарные строки evidence убираются из активного лица в той же транзакции (обратимо, ничего не удаляется); строки constraint/preference и другие строки document/summary никогда не архивируются автоматически, а keep_evidence_active: true отключает это. ID, поглощённые этим же документом в более ранней версии, всё ещё считаются его evidence, поэтому регистрация новой версии не читается как выдуманные доказательства. Используйте для запросов 'где документ с выводом для этого проекта?'; атомарные факты всё ещё идут в memory_save.",
      parameters: {
        path: { type: "string", required: true, description: "Абсолютный путь к файлу документа (~ раскрывается); файл уже должен существовать как непустой обычный файл. Полный текст принадлежит агенту — этот pipeline его не касается." },
        title: { type: "string", required: true, description: "Короткое уникальное название (рекомендуется английский: стабильный ключ дедупликации/суперседа между языками)" },
        summary: { type: "string", required: true, description: "Одноабзацная сводка, хранится в БД и используется для внедрения (на любом языке)" },
        tags: { type: "array", items: { type: "string" }, description: "Необязательные теги (рекомендуется английский)" },
        importance: { type: "integer", description: "1-5 (по умолчанию 3); строка сводки внедряется на следующем приоритетном уровне в пределах documentInjectBudget, если важность >= порога" },
        evidence: { type: "array", items: { type: "string" }, description: "ID памяти, на которые опирается этот документ (атомарные факты, не другие строки-указатели); каждый проверяется по хранилищу — выдуманные evidence отклоняются, неизвестные/архивные ID отбрасываются, а строка помечается evidence_degraded, кроме ID, поглощённых этим же документом в более ранней версии, которые остаются его evidence. При успехе поглощённые атомарные строки убираются из активного лица, если keep_evidence_active не true." },
        keep_evidence_active: { type: "boolean", description: "Отказ от архивирования строк evidence, поглощённых этим документом. По умолчанию false: после успешной регистрации поглощённые атомарные строки убираются из активного лица (обратимо, ничего не удаляется); строки constraint/preference и другие строки document/summary никогда не архивируются автоматически." },
        source: { type: "string", description: "Необязательное происхождение" },
        sensitivity: { type: "string", description: "Необязательная метка чувствительности (произвольная, например личные). Является частью ключа совпадения для суперседа — одинаковые path/title с разной чувствительностью остаются отдельными документами." },
        agent_scope: { type: "string", description: "Необязательное явное объявление области агента (issue #170): 'global' или '*' делает этот документ видимым для каждого агента; любое другое значение сужает его до этой метки. Переопределяет автоматическую метку носителя для этой записи; учитывается даже при отключённой автоматической разметке областей." },
        workspace_scope: { type: "string", description: "Необязательное явное объявление области рабочего пространства: 'global' или '*' делает этот документ видимым в каждом рабочем пространстве; любое другое значение сужает его до этой метки. Переопределяет автоматическую метку носителя для этой записи; учитывается даже при отключённой автоматической разметке областей." }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            action: { type: "string", required: true, enum: ["created", "superseded"] },
            id: { type: "string", required: true },
            superseded_id: { type: "string" },
            evidence_kept: { type: "integer", required: true },
            evidence_dropped: { type: "integer", required: true },
            evidence_archived: { type: "integer", required: true },
            degraded: { type: "boolean", required: true }
          }
        },
        render: (_args, value) => {
          const sup = value.superseded_id ? ` (supersedes ${value.superseded_id})` : "";
          const ev = ` | evidence: ${value.evidence_kept} kept, ${value.evidence_dropped} dropped, ${value.evidence_archived} archived${value.degraded ? " [degraded]" : ""}`;
          return TEXT_OUTPUT(`document ${value.action}: ${value.id}${sup}${ev}`);
        }
      },
      async execute(args, exec) {
        // scope 标注与 memory_save 同款（#170）：默认会话身份自动标注，显式
        // 参数逐维覆盖。校验/去重/supersede 全在 service.registerDocument。
        const scope = resolveSessionScope(exec);
        // 硬墙（2026-11-15）：命中 config.scopeHardWallWorkspaces 的工作区，
        // 自动标注改盖 explicit 章——auto 只吃软加权，圈不住（见 stampScope）。
        const { agentLabel, workspaceLabel } = stampScope(scope, args);
        // strictScope（#170 复核项 4 同款无存在性泄漏）：他 scope 的 evidence id
        // 按「不存在」处理——注册器用全局 getById 求交，看不见的行在这里先标出，
        // 与 unknown/archived 同落 dropped，不进持久化 evidence（不得为跨 scope
        // id 建立引用）。
        const hiddenEvidence = [];
        if (config?.strictScope === true && scope && Array.isArray(args.evidence)) {
          for (const raw of args.evidence) {
            const id = String(raw ?? "").trim();
            if (!id) continue;
            const row = service.getById(id);
            if (row && !service.isVisibleInScope(row, scope)) hiddenEvidence.push(id);
          }
        }
        const result = await service.registerDocument({
          path: args.path,
          title: args.title,
          summary: args.summary,
          tags: args.tags ?? [],
          ...(args.importance !== undefined ? { importance: args.importance } : {}),
          evidence: args.evidence ?? [],
          source: args.source ?? "tool",
          ...(args.sensitivity !== undefined ? { sensitivity: args.sensitivity } : {}),
          ...(agentLabel ? { agent_scope: agentLabel.value, agent_scope_source: agentLabel.source } : {}),
          ...(workspaceLabel ? { workspace_scope: workspaceLabel.value, workspace_scope_source: workspaceLabel.source } : {})
        }, {
          hiddenEvidenceIds: hiddenEvidence,
          // 默认开着归档（#275 拍板 5）；agent 显式要保留活跃面时走 keep_evidence_active。
          archiveEvidence: args.keep_evidence_active !== true
        });
        return {
          action: result.action,
          id: result.memory.id,
          ...(result.superseded ? { superseded_id: result.superseded.id } : {}),
          evidence_kept: result.evidence_kept,
          evidence_dropped: result.evidence_dropped,
          evidence_archived: result.evidence_archived,
          degraded: result.degraded
        };
      }
    }),

    // #231 第二批：agent 主动整理接口的调用入口。引擎在 src/organize.js（PR #267），
    // 当时刻意「不进工具列表、不加独立 opt-in 开关——#249 到位时只差注册工具一步」，
    // 本条就是那一步。工具描述是 agent 侧唯一的协议说明，所以两步规则（apply 必须带
    // 真实 run_id、筛除=discard 不删任何东西、archive 可恢复）都写在这里：本体已经
    // 强制了这些，描述的作用是让第一次调用就成功，而不是靠被拒后试错。
    defineTool({
      name: "memory_organize",
      description:
        "Завершить отрезок работы: сначала сравнитекандидаты памяти с хранилищем, затем зафиксируйте только то, что решили оставить. Два шага через один инструмент. mode=dryRun (по умолчанию) принимает `candidates` и возвращает один вердикт на кандидата — exact / near / new — с совпавшей строкой, если она есть; он НЕ пишет memories, только audit receipt. mode=apply принимает `run_id` этого отчёта плюс одно решение на кандидата (save | discard) и может заархивировать строку, которую отчёт отметил как superseded (action=archive с этим совпавшим id). apply отклоняется без реального run_id, а отчёт можно применить только один раз: кандидаты, которые никогда не сравнивались, нельзя записать, а строку, которую отчёт никогда не сопоставил, нельзя заархивировать. Discard удерживает кандидата вне записи и ничего не удаляет; archive обратим и никогда физически не удаляет строку. Этот инструмент существует только при включённом organizeEnabled (выключен по умолчанию и в лёгком режиме) — если его нет в списке инструментов, пользователь не включал его. Для одиночной записи используйте memory_save вместо этого.",
      parameters: {
        mode: { type: "string", description: "\"dryRun\" (по умолчанию: сравнить и сообщить, ничего не записывает) или \"apply\" (зафиксировать решения отчётного dryRun)" },
        candidates: {
          type: "array",
          // 宿主强制的 JSON Schema 子集要求 object 显式声明 additionalProperties，
          // 所以候选字段在这里逐键写死：scope **来源**两列（*_scope_source）故意不给
          // ——那是可信调用层盖的章，不是模型可自选的内容。
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              type: { type: "string", required: true, description: "Тип памяти (project / preference / constraint / ... ; 'document' здесь отклоняется — он создаётся memory_register_document)" },
              title: { type: "string", required: true, description: "Короткое стабильное название — часть ключа дедупликации (type + title + scope)" },
              content: { type: "string", required: true, description: "Текст, который будет сохранён" },
              importance: { type: "integer", description: "1-5 (по умолчанию 3)" },
              tags: { type: "array", items: { type: "string" }, description: "Необязательные теги" },
              sensitivity: { type: "string", description: "Необязательная чувствительность для кандидата, переопределяющая значение по умолчанию для payload" },
              agent_scope: { type: "string", description: "Необязательная область агента для кандидата, переопределяющая значение по умолчанию для payload" },
              workspace_scope: { type: "string", description: "Необязательная область рабочего пространства для кандидата, переопределяющая значение по умолчанию для payload" }
            }
          },
          description: "Только dryRun: кандидаты для сравнения (жёсткий лимит 50 на вызов — это для завершения отрезка работы, не массового импорта). Кандидаты без type/title/content или типа document возвращаются в `skipped`."
        },
        run_id: { type: "string", description: "Только apply: run_id, возвращённый отчётом dryRun, с которым вы работаете" },
        decisions: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              action: { type: "string", required: true, enum: ["save", "discard", "archive"], description: "save записывает кандидата по `index` через обычный путь дедупликации (существующая строка с тем же ключом объединяется, а не дублируется); discard удерживает его вне записи и ничего не удаляет; archive скрывает строку по `id` (обратимо, и только законно для строки, которую сопоставил этот отчёт)" },
              index: { type: "integer", description: "save | discard: индекс кандидата из отчёта dryRun" },
              id: { type: "string", description: "archive: id сопоставленной строки для архивирования" }
            }
          },
          description: "Только apply: одна запись на каждого оценённого кандидата. Записи с индексами, которые dryRun никогда не принял, сообщаются в `skipped`."
        },
        sensitivity: { type: "string", description: "Только dryRun: метка чувствительности по умолчанию для payload для кандидатов, не задающих свою (также измерение области, в пределах которого идёт сравнение)" },
        agent_scope: { type: "string", description: "Только dryRun: область агента по умолчанию для payload для кандидатов, не задающих свою. 'global' или '*' расширяет видимость для каждого агента; любое другое значение сужает её. По умолчанию используется автоматическая метка агента этой сессии при включённой разметке областей (то же правило, что memory_save)." },
        workspace_scope: { type: "string", description: "Только dryRun: область рабочего пространства по умолчанию для payload для кандидатов, не задающих свою. 'global' или '*' расширяет видимость для каждого рабочего пространства; любое другое значение сужает её. По умолчанию используется автоматическая метка рабочего пространства этой сессии при включённой разметке областей." }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            // mode 是判别键：两种分支的返回键集不同，渲染与调用方都要靠它分流。
            mode: { type: "string", required: true, enum: ["dryRun", "apply"] },
            run_id: { type: "string", required: true },
            status: { type: "string", required: true },
            skipped: {
              type: "array",
              required: true,
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  index: { type: "integer", required: true },
                  action: { type: "string" },
                  error: { type: "string", required: true },
                  ids: { type: "array", items: { type: "string" } }
                }
              }
            },
            // --- dryRun 分支 ---
            created_at: { type: "string" },
            counts: {
              type: "object",
              additionalProperties: false,
              properties: {
                total: { type: "integer", required: true },
                exact: { type: "integer", required: true },
                near: { type: "integer", required: true },
                new: { type: "integer", required: true },
                skipped: { type: "integer", required: true },
                truncated: { type: "integer", required: true }
              }
            },
            items: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  index: { type: "integer", required: true },
                  type: { type: "string", required: true },
                  title: { type: "string", required: true },
                  verdict: { type: "string", required: true, enum: ["exact", "near", "new"] },
                  // match.sim 只在向量档命中时出现（exact 档无相似度可报）；
                  // 归档目标必须是报告里出现过的 id，所以这条链接就是 archive 的凭据。
                  match: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      id: { type: "string", required: true },
                      title: { type: "string", required: true },
                      sim: { type: "number" }
                    }
                  }
                }
              }
            },
            // --- apply 分支 ---
            dry_run_id: { type: "string" },
            saved: { type: "integer" },
            merged: { type: "integer" },
            discarded: { type: "integer" },
            archived: { type: "integer" },
            memory_ids: { type: "array", items: { type: "string" } },
            degraded: { type: "boolean" }
          }
        },
        render: (_args, value) => {
          if (value.mode === "apply") {
            return TEXT_OUTPUT(
              `organize applied (${value.run_id}, report ${value.dry_run_id}): ${value.saved} saved, ${value.merged} merged, ` +
              `${value.archived} archived, ${value.discarded} discarded${value.skipped.length ? ` | ${value.skipped.length} skipped` : ""}.`
            );
          }
          const c = value.counts;
          return TEXT_OUTPUT(
            `organize dryRun ${value.run_id}: ${c.total} compared — ${c.new} new, ${c.exact} exact, ${c.near} near` +
            `${c.skipped ? `, ${c.skipped} rejected` : ""}${c.truncated ? `, ${c.truncated} over the cap not compared` : ""}. ` +
            `Nothing was written; pass this run_id with your decisions to memory_organize mode=apply.`
          );
        }
      },
      async execute(args, exec) {
        const mode = String(args?.mode ?? "dryRun").trim();
        const scope = resolveSessionScope(exec);
        // 载荷级缺省与 memory_save 同源：显式参数盖 explicit 章，否则吃会话自动标注
        // 盖 auto 章。少了这一步，整理接口就成了第二条「写进库却不带 scope」的通道
        // ——candidates 会全部落在未标注（全局可见）那一档。
        // 硬墙（2026-11-15）：命中名单同样升级成 explicit（stampScope 三处共用）。
        const { agentLabel, workspaceLabel } = stampScope(scope, args);
        const hiddenIds = [];
        if (mode === "apply" && config?.strictScope === true && scope && Array.isArray(args.decisions)) {
          // #170 复核项 4 的口径延伸（register_document 的 hiddenEvidenceIds 同形）：
          // 他 scope 的 explicit 行按「不存在」处理，由**可信调用层**算好传入，绝不
          // 取 payload 里的字段——那是调用方可自选的内容，不是授权。少了这一段，
          // archive 就成了第二条绕过 scope 治理的改库通道。
          for (const decision of args.decisions) {
            if (String(decision?.action ?? "").trim() !== "archive") continue;
            const id = String(decision?.id ?? "").trim();
            if (!id) continue;
            const row = service.getById(id);
            if (row && !service.isVisibleInScope(row, scope)) hiddenIds.push(id);
          }
        }
        const result = await service.organize(
          {
            mode,
            ...(args.candidates !== undefined ? { candidates: args.candidates } : {}),
            ...(args.run_id !== undefined ? { run_id: args.run_id } : {}),
            ...(args.decisions !== undefined ? { decisions: args.decisions } : {}),
            ...(args.sensitivity !== undefined ? { sensitivity: args.sensitivity } : {}),
            ...(agentLabel ? { agent_scope: agentLabel.value, agent_scope_source: agentLabel.source } : {}),
            ...(workspaceLabel ? { workspace_scope: workspaceLabel.value, workspace_scope_source: workspaceLabel.source } : {})
          },
          { hiddenIds }
        );
        if (mode === "apply") {
          return {
            mode: "apply",
            run_id: result.run_id,
            dry_run_id: result.dry_run_id,
            status: result.status,
            saved: result.saved,
            merged: result.merged,
            discarded: result.discarded,
            archived: result.archived,
            memory_ids: result.memory_ids,
            skipped: result.skipped,
            degraded: result.degraded
          };
        }
        // dryRun 的落点必须过一遍调用方的可见性。`agent_scope` / `workspace_scope`
        // 是模型自己给的参数，而 `organize.dryRun` 的比对只看三列**值**（不看
        // `*_scope_source`、不调 `isVisibleInScope`）——不过这一关，dryRun 就成了
        // 「那一档有没有这个标题」的探测口：#170 复核项 4 给 memory_get / memory_delete
        // 的口径是「不存在」，这里也按不存在说，落点一个键都不带。
        // counts 跟着重算：留着引擎那份计数，`exact: 1` 配一个不带 match 的条目本身就是
        // 存在性oracle，等于把泄露从 id 挪到计数器。审计行仍存原始落点（那是给操作者看的
        // 证据面），apply 侧另有 hiddenIds 挡归档。
        const visibleItems = result.items.map((item) => {
          const match = item.match && visibleUnderStrictScope(service.getById(item.match.id), exec) ? item.match : null;
          return {
            index: item.index,
            type: item.type,
            title: item.title,
            verdict: match ? item.verdict : "new",
            ...(match ? { match: { id: match.id, title: match.title, ...(match.sim != null ? { sim: match.sim } : {}) } } : {})
          };
        });
        const verdictCount = (verdict) => visibleItems.filter((i) => i.verdict === verdict).length;
        return {
          mode: "dryRun",
          run_id: result.run_id,
          created_at: result.created_at,
          status: result.status,
          counts: {
            total: visibleItems.length,
            exact: verdictCount("exact"),
            near: verdictCount("near"),
            new: verdictCount("new"),
            skipped: result.counts.skipped,
            truncated: result.counts.truncated
          },
          items: visibleItems,
          skipped: result.skipped
        };
      }
    }),

    // 运行时口子（issue #131 / PR-C）。
    //
    // 为什么要有这个工具：mneme 的取向是「本体保持完善但轻量；重的功能存在、默认不开、不被依赖」。
    // 本地向量化就是那个重功能 —— 它需要额外一份运行时（解包后数百 MB）。面板上有按钮，但用户
    // 可能根本不看面板；这时 agent 需要一个入口，能先查状态、把代价告诉用户，再按需取回。
    //
    // 关于「要不要直接 provision」：它会联网、可能传几十到上百 MB、耗时数分钟。所以工具描述里
    // 明确要求先告知用户；只有在用户已经表示要本地向量化时才直接动手。
    defineTool({
      name: "memory_runtime",
      description:
        "Изучить или подготовить ЛОКАЛЬНЫЙ рантайм вывода, необходимый локальному (offline) embedding и rerank dsh-mneme: зависимостный closure transformers + onnxruntime, сотни МБ после распаковки. Это намеренно НЕ зависимость по умолчанию — ядро mneme остаётся лёгким, а локальная векторизация включается по выбору, поэтому этот инструмент открывает тяжёлую возможность по запросу. Сначала используйте action=status: только чтение, сообщает, готов ли рантайм, и какова бы была стоимость provisioning. action=provision пытается по порядку: (1) адоптацию существующей копии из node_modules этого профиля (без сети; hardlink при том же томе, поэтому без extra диска), (2) настроенного локального каталога .tgz, (3) загрузки из npm registry по закреплённому manifest с проверкой sha512 каждого tarball. Provisioning может передать десятки-сотни МБ и занять минуты: если пользователь ещё не просил локальную векторизацию, сообщите ему об этом перед вызовом. action=verify загружает рантайм и выполняет один реальный вывод (строго offline, поэтому модель должна быть уже в кеш).",
      parameters: {
        action: { type: "string", enum: ["status", "provision", "verify"], required: true, description: "status = только чтение; provision = загрузить/адоптировать рантайм; verify = выполнить один реальный вывод" },
        overwrite: { type: "boolean", description: "Только provision: заменить существующий payload (используйте при repair повреждённого)" }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            summary: { type: "string", required: true },
            status: { type: "string", required: true },
            cost: { type: "string", required: true },
            strategy: { type: "string" },
            payloadId: { type: "string" },
            packages: { type: "integer" },
            files: { type: "integer" },
            bytes: { type: "integer" },
            dimension: { type: "integer" },
            reason: { type: "string" }
          }
        },
        render: (_args, value) => TEXT_OUTPUT(value.summary)
      },
      async execute(args) {
        const runtimeDir = config?.runtimeDir ?? "";
        const manifest = loadRuntimeManifest();
        const forPlatform = Array.isArray(manifest?.packages) ? manifest.packages.filter((pkg) => matchesPlatform(pkg, process.platform, process.arch)) : null;
        const cost =
          `Local vectorization needs an extra local inference runtime (transformers + onnxruntime closure, ` +
          `hundreds of MB unpacked${forPlatform ? `, ${forPlatform.length} packages for this platform` : ""}). ` +
          `It is not a default dependency: provisioning adopts an existing copy when possible, otherwise downloads it.`;

        if (args.action === "provision") {
          const result = await provisionRuntime({
            hostModulesDir: hostModulesDir(import.meta.url),
            runtimeDir,
            localTarballDir: config?.runtimeTarballDir ?? "",
            mirror: config?.runtimeMirror ?? "",
            overwrite: args.overwrite === true,
            manifest
          });
          return {
            summary: result.ok
              ? `Runtime ${result.strategy === "download" ? "downloaded from npm" : "adopted from this machine"}: ` +
                `${result.packages} packages / ${result.files} files. Local embedding can be used after a DSH reload.`
              : `Could not provision the runtime: ${result.reason}`,
            status: result.ok ? "available" : "failed",
            cost,
            strategy: result.strategy,
            ...(result.payloadId ? { payloadId: result.payloadId } : {}),
            ...(result.packages === undefined ? {} : { packages: result.packages }),
            ...(result.files === undefined ? {} : { files: result.files }),
            ...(result.bytes === undefined ? {} : { bytes: result.bytes }),
            ...(result.reason ? { reason: result.reason } : {})
          };
        }

        if (args.action === "verify") {
          const candidate = resolveRuntimeEntry({ runtimeDir: runtimeDir || undefined });
          if (candidate === null) {
            return { summary: "No usable runtime payload to verify.", status: "missing", cost };
          }
          // 验的必须是用户真实在用的那一份：缓存目录与嵌入模型都跟配置走。空目录交给 verify
          // 自己补默认值（「空 = ~/.dsh/mneme/models」是配置与文档的约定，嵌入侧同一份解析）；
          // 模型不给会让 verify 恒探默认小模型，用户换了模型时这份结论就不是他实际使用的那份（#387）。
          const report = await verifyPayload(candidate.dir, {
            cacheDir: config?.embedModelCacheDir,
            model: config?.localEmbedModel || undefined
          });
          return {
            summary: report.ok
              ? `Runtime verified: real inference succeeded (dim ${report.functional.dim}, ${report.functional.rows} rows, ` +
                `${report.functional.elapsedMs}ms, offline). Integrity: ${report.integrity.status}.`
              : `Runtime verification failed — structural: ${report.structural.ok}, functional: ${report.functional.ok} (${report.functional.reason}).`,
            status: report.ok ? "verified" : "failed",
            cost,
            payloadId: candidate.payloadId,
            ...(report.functional.dim ? { dimension: report.functional.dim } : {}),
            ...(report.ok ? {} : { reason: report.functional.reason })
          };
        }

        // status：只读，且刻意不加载模型（那要几百毫秒且碰缓存）。报告要给到 agent 足够的信息去
        // 决定「要不要打扰用户」。
        const report = describeLocalRuntime({ runtimeDir: runtimeDir || defaultRuntimeDir() });
        return {
          summary:
            `Local inference runtime: ${report.status}` +
            (report.payloadId ? ` (${report.payloadId}, ${report.procedure ?? "?"}, ${report.materialize ?? "?"})` : "") +
            `. ${report.status === "available" ? "Local embedding/rerank can be used." : "Local embedding is unavailable — " + (report.hint ?? "")}`,
          status: report.status,
          cost,
          ...(report.payloadId ? { payloadId: report.payloadId } : {}),
          ...(forPlatform ? { packages: forPlatform.length } : {}),
          ...(report.reason ? { reason: report.reason } : {})
        };
      }
    }),

    // --- chorography（仓库地志）只读工具（M1，spec §7）------------------
    // 三个全只读（红线 3：写操作一个不注册——生成只走 dsh-mneme-choro CLI，
    // 那是人按的按钮，不是模型的权利）。默认不在场：chorographyEnabled 关着时
    // 走下面的 hiddenTools 闸，模型连名字都看不到（与 memory_organize 同款反向
    // 语义）。执行器包 sessionGate 由注册循环统一做——仓库地志是文档不是会话
    // 派生内容，无痕会话里被一并关掉是保守取向，可接受。
    defineTool({
      name: "choro_module_map",
      description: "Показать карту модулей хорографии зарегистрированного репозитория: список модулей (slug, title, число файлов, статус) и связи зависимостей между модулями. Только чтение. Используйте для ориентации в кодовой базе перед чтением страниц; требует, чтобы пользователь включил хорографию и создал wiki (скелет T0).",
      parameters: {
        repo: { type: "string", description: "ID или отображаемое имя репозитория; опустите, когда зарегистрирован ровно один репозиторий" }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            repo: { type: "string", required: true },
            modules: { type: "array", required: true, items: { type: "object", additionalProperties: true } },
            edges: { type: "array", required: true, items: { type: "object", additionalProperties: true } }
          }
        },
        render: (_args, value) => {
          const mods = value.modules ?? [];
          const edges = value.edges ?? [];
          const lines = mods.map((m) =>
            `- ${m.slug} — ${m.title}（${m.file_count} 文件${m.page_status ? `，页 ${m.page_status}` : "，无页"}）`
          );
          for (const e of edges) lines.push(`  ↳ ${e.from_slug} → ${e.to_slug} ×${e.weight}`);
          return TEXT_OUTPUT(`${mods.length} modules, ${edges.length} edges:\n${lines.join("\n")}`);
        }
      },
      async execute(args) {
        const repo = resolveChoroRepo(args?.repo);
        const { modules, edges } = choro.moduleMap(repo.id);
        return { repo: repo.name, modules, edges };
      }
    }),

    defineTool({
      name: "choro_read_page",
      description: "Прочитать одну страницу wiki хорографии (скелет модуля: список файлов, записи, внутренние/внешние зависимости) зарегистрированного репозитория по slug. Сначала используйте choro_module_map, чтобы узнать slugs. Только чтение.",
      parameters: {
        slug: { type: "string", description: "Slug страницы, перечисленный by choro_module_map" },
        repo: { type: "string", description: "ID или отображаемое имя репозитория; опустите, когда зарегистрирован ровно один репозиторий" }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            slug: { type: "string", required: true },
            content: { type: "string", required: true }
          }
        },
        render: (_args, value) => TEXT_OUTPUT(value.content)
      },
      async execute(args) {
        const repo = resolveChoroRepo(args?.repo);
        const page = choro.readPage(repo.id, args?.slug);
        if (!page) {
          throw new Error(`Page ${JSON.stringify(args?.slug ?? "")} was not found. Use choro_module_map to list page slugs.`);
        }
        if (page.error === "page-missing") {
          throw new Error(`Page ${JSON.stringify(page.slug)} is missing from disk (${page.relPath}). Check the local checkout or run ${CHORO_CLI ? `\`${CHORO_CLI}\`` : "`dsh-mneme-choro <repo> --apply`"} to rebuild it.`);
        }
        if (page.error) {
          throw new Error(`Page ${JSON.stringify(page.slug)} could not be read (${page.relPath}). Check the local file and its permissions.`);
        }
        return { slug: page.slug, content: page.content };
      }
    }),

    defineTool({
      name: "choro_search",
      description: "Поисковое запросы по страницам wiki хорографии репозитория. Возвращает подходящие разделы со slug страницы, названием раздела, номером строки и excerpt (case-insensitive substring; совпадения в frontmatter тоже — разделы позволяют отличать метаданные от тела). Только чтение.",
      parameters: {
        query: { type: "string", description: "Подстрока ключевого слова для поиска" },
        repo: { type: "string", description: "ID или отображаемое имя репозитория; опустите, когда зарегистрирован ровно один репозиторий" },
        module: { type: "string", description: "Ограничить одним slug модуля" },
        limit: { type: "integer", description: "Максимум совпадений (по умолчанию 20, лимит 100)" }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            hits: { type: "array", required: true, items: { type: "object", additionalProperties: true } },
            unreadablePages: { type: "array", items: { type: "string" }, description: "Slug страниц, которые не удалось прочитать во время поиска" }
          }
        },
        render: (_args, value) => {
          const { hits, unreadablePages } = value;
          if (hits.length === 0) return TEXT_OUTPUT("0 hits.");
          const lines = hits.map((hit) => `${hit.slug} · ${hit.section} · L${hit.line}: ${hit.excerpt}`);
          if (unreadablePages?.length) lines.push("", incompleteChoroSearch(unreadablePages));
          return TEXT_OUTPUT(lines.join("\n"));
        }
      },
      async execute(args) {
        const repo = resolveChoroRepo(args?.repo);
        const unreadablePages = [];
        const hits = choro.search(repo.id, args?.query, {
          moduleSlug: args?.module ?? null,
          limit: args?.limit,
          onUnreadablePage: (slug) => unreadablePages.push(slug)
        });
        if (unreadablePages.length === 0) return { hits };
        if (hits.length === 0) throw new Error(incompleteChoroSearch(unreadablePages));
        return { hits, unreadablePages };
      }
    })
  ];

  // Tool-exposure gate (v0.8.5): 跨会话记忆已自动注入，memory_search /
  // memory_archive 在慢/轻量模型上是多余往返，面板开关可直接隐藏工具——
  // 模型看不到就不会调，比在描述里劝它少调用更可靠。注意：live patch reload
  // 下已注册的工具不会被宿主反注册，排除只对全新会话生效。
  const hiddenTools = new Set();
  if (config?.disableMemorySearch === true) hiddenTools.add("memory_search");
  if (config?.disableMemoryArchive === true) hiddenTools.add("memory_archive");
  // #231 第二批是**反向**语义：memory_organize 默认不在场，organizeEnabled 打开才
  // 注册。仍走同一个闸门而不是在数组里条件展开——模型看不到就不会调，这比在描述里
  // 劝它别用可靠（上面那段 v0.8.5 的定性对两个方向都成立）。
  if (config?.organizeEnabled !== true) hiddenTools.add("memory_organize");
  // chorography 三个只读工具（M1）：默认不在场，chorographyEnabled 打开才注册。
  // 与 organizeEnabled 同款反向语义；queries 未装配（null）时同样藏——「开了开关
  // 但装配缺件」与「没开」对模型都是不可见，可区分性由面板路由的 409/503 负责。
  if (config?.chorographyEnabled !== true || !choro) {
    hiddenTools.add("choro_module_map");
    hiddenTools.add("choro_read_page");
    hiddenTools.add("choro_search");
  }
  // 知识库三工具（契约 §3.4）：与 choro 同款反向语义。装配缺件（kb 为 null）与没开
  // 对模型同样不可见——可区分性归路由层（503 / 409），模型侧不需要看见半个知识库。
  if (config?.kbEnabled !== true || !kb) {
    hiddenTools.add("kb_list_collections");
    hiddenTools.add("kb_search");
    hiddenTools.add("kb_read_doc");
  }

  // 知识库工具定义在 kb/tools.js。**必须过 defineTool**：那里返回的是「describe 形状」
  // （属性上的 required:true、output.schema 用 spec 写法），直接 ctx.tools.register
  // 会被宿主的 JSON Schema 校验拒（"required is not supported on type string"）——
  // 这是接线时踩到的真故障，不是可选加工。判定按 parameters.type==="object" 分：
  // 已经是 JSON Schema 的说明调用方自己包过，再包一次会把 schema 转坏。
  if (typeof kbToolDefinitions === "function") {
    for (const def of kbToolDefinitions({ kb, cfg: config })) {
      tools.push(def?.parameters?.type === "object" ? def : defineTool(def));
    }
  }

  for (const tool of tools) {
    if (hiddenTools.has(tool.name)) {
      ctx.logger?.info?.(`[dsh-mneme] tool "${tool.name}" hidden by config (disableMemorySearch/disableMemoryArchive/organizeEnabled)`);
      continue;
    }
    if (registeredTools.has(tool.name)) {
        ctx.logger?.warn?.(`[dsh-mneme] tool "${tool.name}" already registered, skipping duplicate`);
        continue;
      }
      // #539：闸门包在**注册期**，而不是在 execute 内部各写一遍。已注册的执行器
      // 不会被宿主反注册（同上面 disableMemorySearch 那段 v0.8.5 的定性），所以
      // 包一层的意义在于：热重载后 registration.sessionGate 换成新实例，旧的执行器
      // 也跟着读新的闸门，不会拿着过期 config 继续放行。
      //
      // 取会话走 sessionOf(exec) = exec.agent.session。ToolExecutionInput.agent 在
      // 宿主类型里是**可选**的，PTC 内层派发可能压根不带 agent；这种调用会拿到
      // null → isOff(null) 为 false → 放行。这是有意的：不认识调用者的工具调用
      // 不能一律拒绝（那会把正常会话也打死），闸门只对「能证明自己是谁」的调用生效。
      if (typeof tool.execute === "function") {
        const execute = tool.execute.bind(tool);
        tool.execute = async (args, exec) => {
          if (registration.sessionGate?.isOff(sessionOf(exec))) {
            throw new Error("dsh-mneme: memory tools are disabled for this incognito session");
          }
          return execute(args, exec);
        };
      }
      registeredTools.add(tool.name);
      ctx.tools.register(tool);
  }

  return tools;
}
