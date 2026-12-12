# infinite-chat × DeepSeek Harness：单仓库双 harness 移植设计

> 状态：设计草案（未动代码）。目标读者：实现者。
> 依据：dsh `0.2.2-rc.5`（本机 `@deepseek-ai/dsh`）源码 + 本仓库 `src/` 审计。文末附证据索引。

## 1. 结论摘要

**可以做，且不需要把记忆系统重写成另一种东西。** dsh 的扩展面比 pi 更系统化：每个能力都有官方 seam 和自带范例，没有需要 hack 的地方。

核心判断三条：

| 判断 | 结论 | 依据 |
|---|---|---|
| 引擎（`memory.ts` 记忆树/锯齿视图/预算调度）能否原样复用 | **能**。`Memory` 构造器本就注入 `Compressor` + `Store`，零 harness 依赖 | `src/memory.ts:20,137,144` |
| 自研压缩在 dsh 里怎么活 | **我们自己的 Memory 压缩照旧，禁用 dsh 内建压缩**。dsh 的 compaction seam 不能承载二叉树的非连续多级合并 | `dsh-compaction/src/types.ts`、`surface.ts` `replacementRange` |
| “模型只见视图”怎么落 | **`ctx.systemPrompt.context()`**——官方定义就是“动态模型上下文，物化为持久 user-role 快照” | `dsh-system-prompt/lib/types/index.d.ts:71-83` |

**真正要重写的只有三块**：`agents.ts` 子代理引擎（cordis 会话 API 不同）、`index.ts` 装配层（事件名与 UI 都不同）、8 个 pi-tui 界面文件（dsh 是 web-first，没有 TUI）。

## 2. 目标与非目标

**目标**
1. 同一仓库、同一 npm 包，同时可被 pi（`pi install <path|npm:pkg>`）和 dsh（`dsh plugin --profile <name> add <pkg>`）安装。
2. 记忆引擎 / 提示词 / 缓存策略 / 429 与 length 语义 **单份源码**，两侧共享。
3. 每个 harness 的能力面各自完整：pi 侧保留现有全部行为（343 测不回归），dsh 侧拿到等价的压缩、拉取式工具、设置页、i18n。

**非目标**
- 不追求两侧 UI 一致（pi 有 TUI 菜单/inspector；dsh 走 web 设置页 + conversation view）。
- 不把 dsh 的 profile/workspace 概念搬回 pi，反之亦然。
- 不迁移历史数据：`~/.infinite-chat/profiles/*` 的记忆树不自动导入 dsh 侧（可选后置）。

## 3. 能力映射

| infinite-chat 能力（pi 现状） | pi 落点（现状，不动） | dsh 落点（要新写） |
|---|---|---|
| 记忆树 + 锯齿视图 `memory.ts` | `context_with_system` 钩子 → `buildContext()` 把视图塞进当前 user 消息 | `ctx.systemPrompt.context({name, order, text})`；**文本变化才物化**，天然增量 |
| 禁用宿主内建压缩 | `session_before_compact` → `{cancel:true}` | bundle patch 把 `compaction-basic` 的 `auto` 设 `false`，并禁用 `command-compact` |
| compactor 自调模型 | `registry.streamSimple(model, {systemPrompt,messages}, {sessionId:'infinite-chat-compactor', reasoning, cacheRetention:'short'})` | `ctx.llm.prepareCall(route, signal, configure)` → `call.stream({...messages, system, sessionId, purpose:'infinite-compactor'})` + `BlockAssembler` 取 usage |
| 429 退避 / length 降档 | `retryTransient` + `RATE_DELAYS` + `STEP_DOWN` + `LENGTH_HINT`（`compactor.ts`） | **同一份逻辑留在 core**；dsh 的 `ctx.llm.stream` 单次调用不自动重试，正好由我们接管 |
| zoom / ask / search / date 工具 | `pi.registerTool(...)`，typebox 参数 | `ctx.tools.register(defineTool({name, description, parameters, output, timeoutMs}), {when})` |
| 工具 UI 卡片 | pi-tui 渲染 | `tool.call.toolview` keyed slot（按工具名） |
| `<chat>` 视图块缓存标记 | `cachePayload()` (Anthropic `cache_control`) | **待验证**：dsh 的 anthropic-messages 路径是否暴露可改 payload 的钩子；退化方案=只靠 PromptContext 的稳定前缀 |
| `/infinite-chat` 命令 | `pi.registerCommand('infinite-chat')` | `ctx.commands.register({name:'infinite-chat', input, handler})`，不走模型轮次 |
| 设置页（viewKB/lang/模型） | pi-tui `settings-page.ts` | Host: `Config = z.object({...}).volatile()`；UI: `settings.section` slot 卡片 |
| i18n en/zh | `i18n.ts` 自持字典 + `t(lang, bi)` | Host 侧保持 `i18n.ts`；client 侧 `ctx.locale.register(ns, {zh, en})` |
| 用量账本 | `usage.ts` + inspector | 保留 `usage.ts`（core）；UI 用 `conversation.view` 自定义 target（照抄 `dsh-experimental-client-ui-stats`） |
| 子代理 | `createAgentSession` + `SessionManager.create(id: parent-sub<slot>)` | `ctx.subagents.startActivation({... childId: parent-sub<slot>})` |
| profile 目录/锁/rename/legacy 转换 | `profiles.ts` 全套 | **不移植**（dsh 自带 profile），记忆作用域改为 workspace |
| 双窗桥 `window-bridge.ts` | 自有 socket 协议 | **不移植**（dsh web 原生多会话） |
| 检查点 `checkpoint.ts` | 每日 git commit | 原样复用，落在 dsh 数据目录 |
| 记忆导出 `browser.ts` | 生成 HTML | 原样复用；dsh 可另加一个 web 路由 |
| 导入 ChatGPT/Claude/pi 会话 | `import/` | ChatGPT/Claude 扫描器复用；pi 会话扫描器留 pi 侧 |

## 4. 仓库结构

### 4.1 布局（推荐）

不改 pi 侧入口路径，用**目录边界 + 自动守卫**而不是 pnpm workspace 拆包——理由：本仓库只有 ~35 个源文件、42 个测试文件，拆多包会带来构建/发布/peer 解析三处新摩擦，收益不足以抵消。

```
infinite-chat/
  package.json          # 双 manifest（见 4.2）
  cordis.patch.yml      # dsh bundle 的挂载层
  src/                  # ← core：零 pi / 零 dsh 依赖
    types.ts            # 共享词表：ThinkingLevel / ModelChoice / FinishReason / Usage / Msg / Entry（阶段 1-2）
    chat.ts             # 模型端口：Chat（find / streamSimple / clamp / retryable）+ ChatModel/ChatStream
    memory.ts store.ts cache.ts prompts.ts settings.ts i18n.ts profiles.ts
    inbox.ts checkpoint.ts browser.ts sessions.ts title.ts usage.ts
    transcript.ts compactor.ts ask.ts images.ts
    handoff.ts runs.ts tools.ts import/{job,sources}.ts   # 仍耦合：见下
  src/pi/               # ← pi 适配层（现 index.ts/agents.ts/UI 迁入）
    index.ts agents.ts window-bridge.ts sessions.ts menu.ts settings-page.ts
    inspector.ts agent-view.ts connected-window.ts navigation.ts report-message.ts
    import/{ui,multi-select}.ts    # pi-tui 组件
  src/dsh/              # ← dsh 适配层（全新）
    plugin.ts tools.ts compactor.ts subagents.ts client/
  lib/                  # 构建产物（dsh 用；pi 仍直读 src/*.ts）
  test/                 # 现有测试；新增 core-boundary.test.ts
```

**边界靠测试钉死**（第 0 阶段就落）：`test/core-boundary.test.ts` 扫描 `src/*.ts`（不含子目录），断言 0 处 `from '@earendil-works/`、0 处 `from '@deepseek-ai/`。这条测试比目录约定更可靠——迁移过程中任何一次误 import 立刻红。

**迁移顺序注意**：core 文件必须先做第 2 阶段（core 自持类型）才能搬，否则会通过 type import 反向依赖 pi。该阶段已落，见下。

**阶段 2 的实测经验**：

1. **pi 的消息可以「读进来」，不能「交回去」**。core 的 `Msg`（`src/types.ts`）只声明它读的字段，所以 pi 的 `AgentMessage` 结构上可直接赋给 `Msg`；反过来不行（core 的 `Block` 比 pi 各角色的 content 更宽）。交回 pi 的只有两个出口，`src/pi-messages.ts` 的 `piMessage` / `piMessages` 一次转型，注释说明这些值本来就是 pi 的形状。
2. **纯函数要么搬要么注，别抄**。`clampThinkingLevel`（15 行、只读 `model.reasoning` / `thinkingLevelMap`）值得搬；`isRetryableAssistantError`（上百条厂商错误正则、上游还在改）绝不能抄——它进了 `Chat` 端口的 `retryable`。`getCurrentSystemMessage` 我们只用它的 `toolsAdded`，于是 core 只写 8 行的 `currentTools`（同样按 `toolsAdded`/`toolsRemoved` 折叠），不留一整段 replay 逻辑。
3. **端口形状决定改动面**。`ModelRegistry` 只有 `find` / `streamSimple` 两个方法，加 `clamp` / `retryable` 后就不再是它的超集，于是要一层 `piChat(registry)` 适配（`src/pi-chat.ts`）；代价是每个 `createCompressor` / `answer` / `createHandoffSummarizer` 调用点（含 6 个测试文件）都包一层 `piChat(...)`，收益是 core 里再无一处 pi import。
4. **服务注入比重写便宜**。`images.ts` 只差 `resizeImage` 一个 pi 值：`saveImages(store, content, shrink)` 把缩放器作为参数（`Shrink`），pi 层在 `src/index.ts` 传 Pi 的 Photon 实现，测试传同一个。整个文件立刻变纯。

**阶段 1 的实测经验**：类型也会污染。`profiles.ts` / `prompts.ts` / `title.ts` / `cache.ts` / `inbox.ts` / `sessions.ts` 本身零 pi import，却各自因为 `import type { ModelChoice } from './compactor.ts'` 或 `{ FinishReason } from './runs.ts'` 而继承整条 pi 依赖链。把这些**共享词表**上提到 `src/types.ts`，一次就解开 7 个文件；剩下的耦合点几乎都是类型而不是逻辑。所以阶段 2 的重点应放在“把类型搬出 pi”而非“把逻辑搬出 pi”。

### 4.2 双 manifest

```jsonc
{
  "name": "infinite-chat",
  "type": "module",
  "pi":   { "extensions": ["./src/pi/index.ts"] },        // pi 侧：源码直发，保持现状
  "main": "./lib/dsh/plugin.js",                          // dsh 侧：预编译
  "exports": {
    ".":            "./lib/dsh/plugin.js",
    "./package.json": "./package.json",
    "./locale/*.json": "./locale/*.json"
  },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } },
  "engines": { "node": ">=22.19.0", "dsh": "~0.2.2-rc.5" },
  "files": ["src", "lib", "cordis.patch.yml", "locale", "README.md", "LICENSE"],
  "scripts": {
    "build": "tsc -p tsconfig.dsh.json",
    "check": "tsc --noEmit",
    "test":  "tsx --import ./test/support.ts --test test/*.test.ts"
  }
}
```

- **为什么需要 `engines.dsh`**：声明了就只按它判定兼容；不声明会逐个检查 `peerDependencies` 里的 `@deepseek-ai/dsh*` range，容易误伤。rc 版本会参与匹配。
- **为什么 dsh 要 `lib/`**：dsh 从 `node_modules` 加载插件包，源码 `.ts` 依赖宿主 Node 的类型剥离行为，不可控；预编译 + `.d.ts` 是官方 bundle 的既有形状。pi 侧继续源码直发（现状，`files` 含 `src`）。
- **发布策略**：pi 与 dsh 共用同一个 npm 包（也可 `dsh plugin add git+https://...`）。`dsh plugin` 走 profile 内 pnpm，git 包装需 `prepare` 构建（记得 `allowBuilds` 批准）。

### 4.3 dsh 挂载层 `cordis.patch.yml`

```yaml
- insert:
    - id: infinite-chat
      name: infinite-chat
      config:
        viewKB: 128
        lang: en
        jobs: 8
        # compactor/subagent 模型选择见 6.4
- id: compaction-basic        # 禁用 dsh 内建自动压缩（我们自己的 Memory 就是压缩器）
  config: { auto: false }
- id: command-compact
  disabled: true              # 避免 /compact 往 surface 里塞 dsh 式摘要把视图搅乱
```

`disabled: true` 与 `auto: false` 的最终取舍需实测一次 `dsh --profile web --dump-config` 确认条目 id（见 §11 开放问题 1）。

## 5. 三个关键技术判断

### 5.1 视图落点：`ctx.systemPrompt.context()`

官方类型注释（`dsh-system-prompt/lib/types/index.d.ts:71-83`）：

```ts
/** Dynamic model context materialized as a durable user-role snapshot. */
export interface PromptContext {
  readonly name: string
  readonly order: number                                    // 升序拼接
  readonly text: string | ((context: AssembleContext) => string)   // 装配与放行刷新时求值
  readonly interpolate?: boolean
  readonly required?: boolean
}
```

这就是“锯齿视图”：每次请求装配时求值 `memory.render()`，内容与上次相同则**不产生新节点**（天然 KV-cache 友好），变了才落一份新的 user-role 快照。

与 pi 的差异要点：pi 是把 `<chat>` 文本块插进**当前用户消息**的第一个 content 块（`transcript.ts:166-180`），前缀永远稳定；dsh 的快照是**独立节点**，位置在 retained history 之后。

**待验证（P0，影响缓存成本）**：快照文本变化时，agent-loop 是「原位替换上一份快照」还是「追加新节点」。
- 若**原位替换**：Anthropic 侧等于每次压缩都改前缀 → 一次 cache write，可接受；OpenAI/kkws 侧 prompt cache 前缀失效 → 需退化方案。
- 退化方案：改用 `agent.inject({..., form:'snapshot'})` 追加到尾部（`dsh-time-context` 的做法：按 digest 抑制重复），保持“只增尾不改前缀”，与现有 `splitView`/`cachePayload` 的缓存哲学一致。

验证方法：跑一次 `dsh --profile web`，在两次请求间人为改 view 文本，`--dump` 会话 JSONL 看 `user/message` 是 replace 还是 append。

### 5.2 压缩：为什么不用 dsh 的 compaction seam

dsh 的 `CompactionEngine`（`dsh-compaction/src/index.ts`）三条硬约束：

1. **只能压缩表面位置连续的区间**：`surface.ts` 的 `replacementRange` 把 shadowed 集合固定为 `nodes.slice(startIdx, endIdx+1)`。
2. **只能替换成一个节点**：一条不透明 `user/message`，内容被 `<compacted-summary>` 包裹。
3. **不可逆**：shadowed 节点永不回到表面。

而二叉记忆树的合并是**非连续、多级**的：合并 `(i·2^l, (i+1)·2^l)` 与下一个兄弟块，形成 `l+1` 层，四个 l=1 摘要可能合成一个 l=2。这在 seam 里只能拆成多次压缩，每次一个锁 + 一次 LLM 调用 + 一个 summary 节点——语义与成本双退化。

**所以：dsh 侧禁用内建压缩，Memory 原样工作**（和 pi 侧今天禁用 pi 内建压缩是同构的）。代价是拿不到 dsh 的白送件（`compaction/summary` 记账、崩溃锁协议、`/compact`）——但这些本仓库早已自己实现：压缩记账走 `usage.ts`，崩溃恢复走 jsonl 的 `Lease`/`stalled`，成本可控。

### 5.3 消息形状：core 自持 `Msg`

`transcript.ts` 是最大的一块“纯逻辑但 pi 形状”：`AgentMessage`（pi-agent-core）+ `SessionEntry`（pi 会话日志）+ `getCurrentSystemMessage`（pi-ai 运行时函数）。

做法：core 定义自己的消息联合类型（user / assistant / toolResult / custom，块 text / thinking / toolCall / image），两侧各写双向映射。pi 侧映射几乎同构（薄）；`getCurrentSystemMessage` 自写 10 行等价物即可。

这是**整个抽取的关键决策点**：先做它，`transcript.ts`/`usage.ts`/`tools.ts`/`runs.ts`/`images.ts` 才能干净进 core。

## 6. core 对外接口（草案）

### 6.1 ChatRegistry —— 一次模型调用的最小抽象

```ts
export interface ChatModel { provider: string; id: string; api: string; contextWindow: number; maxTokens: number }
export interface ChatReply {
  stopReason: 'stop' | 'error' | 'aborted' | 'length'
  rawStopReason?: string                    // 区分 provider 错误 vs 模型拒答（Refused 语义依赖它）
  errorMessage?: string
  content: Array<{ type: 'text'; text: string } | { type: 'toolCall'; name: string }>
  usage?: Usage
}
export interface ChatStream {
  [Symbol.asyncIterator](): AsyncIterable<{ type: string }>   // 首个非 'start' 事件即判定缓存预热
  result(): Promise<ChatReply>
}
export interface ChatRegistry {
  find(provider: string, model: string): ChatModel | undefined
  streamSimple(model: ChatModel,
    req: { systemPrompt?: string; messages: Msg[] },
    opts: { sessionId?: string; transport?: 'sse' | 'ws'; reasoning?: ThinkingLevel
            maxTokens?: number; signal?: AbortSignal; cacheRetention?: 'short'
            onPayload?: (p: unknown) => unknown }): ChatStream
}
// 另需注入：clampThinkingLevel(model, level)、isRetryableAssistantError(reply)
```

- **pi 侧实现**：现有代码直接满足（`ModelRegistry` 包一层）。
- **dsh 侧实现**：`ctx.llm.prepareCall()` + `call.stream()` + `BlockAssembler`；`streamSimple` 的语义映射为「一条 system + messages 的单次调用」。
- **不迁就处**：dsh 若无法暴露同粒度的流事件，`primeFirst` 缓存预热闸降级为启动时一次空调用（收益变小，语义不变）。

### 6.2 Compressor —— 已经是现成的

```ts
export type Compressor = (input: Compression, signal: AbortSignal) => Promise<string>
```

两侧各提供一个 `createCompressor(registry, choice, onUsage, accepted)`。**重试语义（`retryTransient` / `RATE_DELAYS` / `STEP_DOWN` / `LENGTH_HINT`）留在 core**，这是反复踩坑换来的资产（429 风暴 + length 级联），不能有第二份实现。

### 6.3 宿主适配面（每侧各实现一次）

```ts
export interface Harness {
  log(entry: Entry): void                       // 会话消息 → 记忆条目
  requestContext(view: string): void            // 视图进入模型请求
  usage(role: 'main'|'compactor'|'ask'|'handoff', u: Usage, sessionId: string): void
  notify(text: string, level?: 'info'|'warn'|'error'): void
  abortSignal(): AbortSignal
}
```

### 6.4 配置

core 的 `SETTINGS`（11 键）保持单一来源。dsh 侧用 schemastery 生成表单：

```ts
export const Config = z.object({
  viewKB:            z.number().min(32).max(1024).default(128).volatile(),
  lang:              z.union([z.const('en'), z.const('zh')]).default('en').volatile(),
  maxAgents:         z.number().min(1).max(16).default(8).volatile(),
  jobs:              z.number().min(1).max(32).default(8).volatile(),
  previousExchangeKB: z.number().default(16).volatile(),
  summaryAcceptBytes: z.number().default(512).volatile(),
  refreshAt:         z.number().default(70).volatile(),   // 百分比
  memorySearch:      z.boolean().default(true).volatile(),
  subagentLevels:    z.number().default(2).volatile(),
  compactor:         ModelSelection.volatile(),           // { provider, model, thinking }
  subagent:          ModelSelection.volatile(),
  main:              ModelSelection.optional().volatile(),
})
```

持久化：`.volatile()` 字段进 dsh 设置表单 → 写进 `$DSH_HOME/cordis.patch.yml`（per‑`$DSH_HOME` 全局；dsh 没有 per‑workspace 插件配置）。

### 6.5 数据落盘

| 数据类型 | 位置 | 理由 |
|---|---|---|
| 记忆树/视图（`main/*.jsonl`、`tree/*.jsonl`、`view.json`） | `$DSH_HOME/infinite-chat/workspaces/<slug(workspaceRoot)>/` | 复用 `FileStore`（fsync 逐行 + 原子替换 + `Lease`），零改动；记忆按 workspace 连续（对应 pi 侧按 profile/目录） |
| usage 账本 | 同目录 `usage.jsonl` | 同上，`UsageLedger` 幂等回填语义保留 |
| 配置 | `$DSH_HOME/cordis.patch.yml`（插件 Config） | dsh 的设置落点 |
| 检查点 git 仓库 | 同目录 `checkpoint/` | 原样 |

**不要**写 `$DSH_HOME/profiles/<name>/`：该目录归 plugin-manager 所有（`package.json`/lock/patch 会被回滚与 `.bak-*` 重写）。若后续想用 dsh 的 `ctx.storageDomain`（`~/.dsh/storages`），只适合把 renames 之类的 KV 迁过去——记忆树是追加式日志，`FileStore` 更贴合。

## 7. dsh 侧要新写的模块

| 模块 | 职责 | 参考实现（照抄对象） |
|---|---|---|
| `plugin.ts` | `apply(ctx, config)`：开 Memory（`Compressor` 接 `ctx.llm`）、注册工具/命令/提示词段/context、挂事件 | `dsh-time-context`、`dsh-agent-instructions` |
| `tools.ts` | zoom / ask / search / date 四个 `defineTool`；`exec.signal`、`timeoutMs`、`when` 限定子代理作用域 | `dsh-tool-web/src/search.ts:354`、`dsh-tool-session-query`（模型侧只读查会话） |
| `compactor.ts` | `ChatRegistry` 的 cordis 实现 + `purpose:'infinite-compactor'` 声明合并 | `dsh-session-title-llm/src/index.ts:249-292`（标题生成=完全相同的一次性调用模式） |
| `affinity.ts` | `llm-pi-ai/request-headers` 监听器：按 `request.sessionId` 注入网关会话亲和头 | `dsh-llm-pi-ai/src/index.ts:242` |
| `subagents.ts` | 子代理引擎重写；`childId = <root>-sub<slot>` 稳定槽位 | `dsh-subagent/src/manager.ts:335` |
| `client/` | 设置卡片（`settings.section`）、usage 视图（`conversation.view` + 自定义 target）、zoom/ask 工具卡片（`tool.call.toolview`）、locale 字典 | `dsh-experimental-client-ui-stats`、`dsh-client-ui-tool/.../search-row.tsx` |

**子代理槽位治理必须复刻**。这是踩过坑换来的：网关按 session 绑定，绑定要等超时才释放，于是 `maxAgents=1` 也会出现 15 个“并发”。dsh 侧 `startActivation` 的 `childId` 是显式参数（缺省才 `randomUUID()`），语义与我们 `SessionManager.create({id})` 完全对齐：槽位取最低空闲、全忙轮转、resume 保留原槽。

## 8. 网关与稳定性

- **kkws 这类 OpenAI-compatible 网关不需要写 adapter**：`llm-pi-ai` 的 `providers.<name>` 支持 `api: openai-completions` + `baseURL` + `apiKeyEnv` + `models[]` + `retryPolicy`。
- **429/5xx 有内建退避**（`dsh-llm-retry`，默认 5 次、指数 500ms→10s、10% jitter、尊重 `Retry-After`），但**只覆盖 agent loop 的步级重试**。我们 compactor 用 `ctx.llm.stream()` 直调是单次尝试 → 必须继续用自己的 `retryTransient`（这正是 core 保留它的理由）。
- **会话亲和头**：静态值可写 `providers.<name>.headers`；动态（每会话变化）走 waterfall：

```ts
ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
  if (request.sessionId) Object.assign(headers, affinityHeaders(request.sessionId))
  return next()
})
```

上下文类型携带 `{ provider, model, sessionId, purpose, baseURL }`——亲和键就是 `sessionId`，与主会话/子代理槽位/compactor 常量 id 一一对应。

## 9. 分阶段计划

| 阶段 | 内容 | 验收 |
|---|---|---|
| **0** ✅ | 立边界：`test/core-boundary.test.ts`（传递闭包 + `CORE`/`PI_COUPLED` 棘轮）；文档化 core/pi/dsh 三层 | 测试在现状下即绿；allowlist 只准缩不准长 |
| **1** ✅ | 搬纯逻辑进 core：新增 `src/types.ts` 收 `ThinkingLevel`/`ModelChoice`/`FinishReason`；解开 profiles/prompts/title/cache/inbox/sessions/job 的传递污染 | core 13 个文件零污染（`PI_COUPLED` 22）；353 测 352 pass / 1 skip；`tsc` 零错 |
| **2** ✅ | core 自持类型：`types.ts` 收 `Msg` / `Usage` / `Entry`；新增 `chat.ts` 的 `Chat` 端口（find / streamSimple / clamp / retryable）与 `pi-chat.ts` 适配；images 的缩放器改为参数注入；`pi-messages.ts` 是 core→pi 的唯一出口 | core 19 个文件零污染（`PI_COUPLED` 19）；353 测 352 pass / 1 skip；`tsc` 零错 |
| **2b** | 余下三个文件仍需端口：`runs.ts`（`SessionManager` 三处）、`handoff.ts`（经 runs 污染）、`import/sources.ts`（`getAgentDir` / `parseSkillBlock`）；`tools.ts` 的表层是 pi 的工具上下文 | 每搬一个，`PI_COUPLED` 相应缩短 |
| **3** | 抽 `src/pi/`：index.ts + agents.ts + 9 个 UI 文件迁入；`pi` manifest 指向新入口 | 全量测试 + 真实 pi 冒烟（`SMOKE-OK`） |
| **4** | dsh 最小闭环：plugin.ts + compactor + zoom/date 工具 + systemPrompt.context 视图 + 禁内建压缩 | `dsh --profile web` 里跑通：视图出现、超预算触发压缩、zoom 拉回历史 |
| **5** | dsh 完整面：ask/search、子代理 + 稳定槽位、亲和头、settings 卡片、locale en/zh、usage 视图 | 手动验收 + 网关并发绑定数实测（预期 ≈ 窗数 + maxAgents + 1） |
| **6** | 分发：构建 `lib/`、`cordis.patch.yml`、`engines.dsh` 校验、README 双安装章节 | `dsh plugin --profile <name> add <本地路径>` → 重启 → 功能可用 |

阶段 1–2 是 pi 侧纯重构（行为不变，测试兜底）；阶段 4 起才是 dsh 新增。任何阶段 pi 侧不得回归。

## 10. 风险

| 风险 | 影响 | 处置 |
|---|---|---|
| PromptContext 快照是替换还是追加？（§5.1） | 决定 prompt cache 是否每次压缩都失效 | P0 实测；退化到 `agent.inject(form:'snapshot')` |
| dsh 的 anthropic-messages 路径是否可改 payload（`cache_control` 标记） | 若不可改，Anthropic 侧缓存收益下降 | 退化：靠 `systemPrompt.context` 的稳定前缀；标记逻辑留 pi 侧 |
| client 半的构建格式（lazy-CJS factory，`clientBundle` tsdown preset 未随包发布） | 需自行复刻构建 | 阶段 5 先做最小卡片验证构建链；实在不行先只做 Host 半 + 用内置 Plugins 页表单 |
| `preset` patch 关键字解析器未在发行版 dist 中定位 | 挂载层写法可能不合预期 | 用 `config.plugins` 整列替换（文档验证过的稳妥路径） |
| dsh 消息模型与 core `Msg` 差异大 | 阶段 2 工作量放大 | 阶段 2 只做类型与映射，不改行为；映射层厚薄在真实代码里验证 |
| rc 版本 API 漂移（0.2.2‑rc.5） | 上游变动 | `engines.dsh` 精确 range；CI 定期跑 `--dump-config` 冒烟 |

## 11. 开放问题（实现前需实测）

1. `compaction-basic` 的条目 id 与 `command-compact` 的禁用写法——`dsh --profile web --dump-config` 核对。
2. `PromptContext` 快照的落日志形态（replace vs append）与它的 source kind 是否需要 `MessageSourceMap` 声明。
3. `ctx.sessionProjections` 是否允许插件改写**历史节点**的派生消息（若允许，是比 §5.1 更强的落点，但与“投影必须确定性重放”的约束冲突风险更高）。
4. 第三方 client 插件能否为 `SessionProjectionMap` 合并新 key（影响 usage 视图的数据来源写法）。
5. settings.yaml 与 profile patch 对同一 `llm-pi-ai` 段的合并优先级（写用户文档前需确认）。

## 12. 证据索引

**dsh 侧**（`@deepseek-ai/dsh` 安装目录）
- `node_modules/@deepseek-ai/dsh-compaction/src/index.ts` — `CompactionEngine` 三方法
- `node_modules/@deepseek-ai/dsh-compaction/src/types.ts` — `CompactionResult`、`shadowedRange` 注释
- `node_modules/@deepseek-ai/dsh-compaction-basic/src/{config,region,summarizer}.ts` — 阈值/保留/总结调用范本
- `node_modules/@deepseek-ai/dsh-session/src/surface.ts` — `replacementRange`（连续区间约束）
- `node_modules/@deepseek-ai/dsh-system-prompt/lib/types/index.d.ts:36-83` — `AssembleContext` / `PromptSection` / `PromptContext`
- `node_modules/@deepseek-ai/dsh-llm-pi-ai/src/index.ts:242` — `llm-pi-ai/request-headers` waterfall
- `node_modules/@deepseek-ai/dsh-subagent/src/manager.ts:335` — `childId` 预订
- `node_modules/@deepseek-ai/dsh-session-title-llm/src/index.ts:249-292` — 一次性 LLM 调用范本
- `node_modules/@deepseek-ai/dsh-tool-web/src/search.ts:354` — `defineTool` 完整范例
- `node_modules/@deepseek-ai/dsh-base/cordis.patch.yml` — bundle patch 实例
- `docs/architecture.md`、`docs/subsystems/{compaction,subagent,spill,session-projection}.md`、`docs/cookbook/*`

**本仓库**
- `src/memory.ts:20,137,144` — `Compressor` 注入点、`Memory.open` 签名
- `src/compactor.ts:31-146` — 预热闸、重试、降档、择短主循环
- `src/transcript.ts:166-180` — 视图块插入位置
- `src/agents.ts:299-306` — 稳定子会话 id 槽位
- `src/index.ts:601-655` — pi 事件面（视图注入、缓存标记、禁内建压缩）
