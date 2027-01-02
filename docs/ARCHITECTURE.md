# InfiniteChat 架构（内部逻辑）

> 面向贡献者的内部文档：整理、压缩、主会话控制三条主线如何协作。用户视角的安装与使用见 [README.md](../README.md)。

## 0. 设计总纲

pi 原生的做法是"历史滚到阈值就整体压缩"——压缩是有损断点，压缩之后旧细节再也找不回来。InfiniteChat 换一种思路：**记忆永不结束**。

- 所有消息原文永久落盘为 log（唯一权威，append-only）；
- 后台模型把 log 组织成一棵**摘要二叉树**：叶子 = 单条消息的一行摘要（≤512B），相邻行两两合并，层层向上；
- 主会话每轮看到的只是一张 ≤128KB 的**视图**：新消息一行一条，越老的被并进越粗的行；
- 细节永不丢：用 `zoom` / `ask` / `search` 按需拉取，不占上下文。

配套三件事：字节稳定的视图前缀（provider prompt cache 几乎全命中）、专用 compactor 角色模型（与主模型解耦）、每个子代理开跑即继承主会话视图。

```
用户输入 ─▶ pi turn
   │ before_agent_start：撤掉 pi 自带 prompt/compaction，换自建管线
   ▼
context_with_system（心脏）：
   等记忆 settle ─▶ render 视图快照
   buildContext = [自建 system, 上轮问答≤16KB, 视图+本轮原文, 状态行]
   │ before_provider_request：anthropic 在视图上打 cache 标记
   ▼
模型调用 ◀──── 视图前缀缓存命中（字节稳定）
   │
message_end：消息实时分类落 log（user/talk/tool/echo/work）
   │ 后台 pump：叶子(≤512B) → 两两合并 → … → 树
   ▼
视图超128KB ─▶ 批量合并最久远相邻对 ─▶ 降到≤64KB（锯齿，前缀仍稳）
```

## 1. 数据模型与磁盘布局

### 磁盘布局 `~/.infinite-chat/profiles/<name>/`

| 文件 | 作用 |
| --- | --- |
| `profile.json` | 归属目录 cwd / createdAt / lastUsedAt |
| `config.json` | 三角色模型 `main` / `subagent` / `compactor` + maxAgents、jobs、refreshAt、previousExchange、summaryAcceptBytes 等 |
| `AGENTS.md` | 用户指令，注入主代理与每个子代理 |
| log（entries / nodes / view.json） | 记忆三件套：权威 log、树节点、视图快照 |
| `runs/` | 子代理 transcript（不进树） |
| `renames.json` | 改名映射链，旧绑定自愈 |

### Entry（log 的原子）

`{ i, kind, text, date, receipt?, origin? }`，六类：

| kind | 内容 |
| --- | --- |
| `user` | 用户原话 |
| `talk` | 回复（assistant 文本块） |
| `tool` | 工具调用 |
| `echo` | 工具结果（截 30KB） |
| `work` | 子代理报告 `[id] …` |
| `note` | 导入的记忆 |

### 关键常量（memory.ts）

| 常量 | 值 | 含义 |
| --- | --- | --- |
| NODE | 512B | 树行字节基准 |
| VIEW | 128KB（默认） | 主视图预算，settings 页 "View budget" 可配 32–1024KB（chat 高水位=预算，低水位=预算/2；压缩视图=预算/4→/8；子代理 compaction 预留同步缩放） |
| CAP | 30KB | 单条 echo 入库上限 |
| SOURCE | 100KB | 送压原文上限 |
| PAGE | 25KB | zoom 一页 |

**log 是权威**：树和视图全是派生物，丢了可从 log 重建；写盘失败则 Memory 进入 fail-fast（后续 append 抛错，不让记忆静默缺页）。

## 2. 整理：log → 二叉树 → 锯齿视图

### 2.1 写入（实时）

`message_end` → `flush()` 把本轮消息分类落 log：assistant 文本块→`talk`、toolCall→`tool`、toolResult→`echo`（30KB 截断）、带 report receipt 的用户消息→`work`、普通用户→`user`。图片先存盘再落引用。

### 2.2 建树（后台并发）

每个 log 条目是树的叶子：

- **建叶**：消息 >512B 就让 compactor 压成一行 ≤512B（短消息原文即行，一字不动）；
- **合并**：相邻两个建好的行 → 合并成一个父行，层层向上，直到整棵树；
- **调度**（`pump`）：消息叶优先、合并随后（否则积压时视图永远超支、缓存永远 miss）；并发 = `jobs`；失败 10s 重试；模型拒答/空回复（`Refused`）→ 该行保留源开头占位，不无限重试；
- **turn 门槛**（`settle('turn')`）：视图里所有行建好（或全部失败带占位）才放行下一轮——模型永远看不到半成品树。

### 2.3 视图（Sawtooth 锯齿）

视图 = 树的当前平铺：一组相邻不重叠的行，oldest first，拼起来恰好盖住全部消息。

- **主视图**：high=预算 / low=预算/2（默认 128/64KB，settings 页 "View budget" 可改）。超预算进入合并态，批量把 "most-due" 相邻对并成父行，降到预算一半以下退出合并态；
- **压缩专用视图**：high=32KB / low=16KB——给 compactor 当 `<chat>` 上下文用，比主视图更粗，让并行压缩共享几乎相同的前缀（缓存命中）；
- **most-due 顺序**：优先合并"结束得最久、自身越长越优先"的相邻对（Taelin rollback push 顺序）→ 视图呈锯齿形：**两次批量合并之间只在尾部增长**；
- 合并完成才落 view.json；重启按 log + view.json 重放。

这个性质是整个系统的经济基础：**字节稳定前缀 = provider prompt cache 几乎全命中**。

### 2.4 导航（拉取式，不推送）

| 工具 | 行为 |
| --- | --- |
| `zoom(id, n)` | 把行 id+n 打开成它下面的两个半行；n=1 给消息原文（超 25KB 分页）。可向上也可向下 |
| `ask(question, id, n)` | 同一行发给 compactor 模型，**只返回答案**——大档案不进上下文；`ask(..., "<run id>")` 问整个子代理对话 |
| `search(text)` | 原文 log 线性扫描（精确名字/数字/路径/报错），命中后 zoom 读全文 |

`zoom`/`ask` 附带**过期文件注解**：页面里点名的文件若 mtime 晚于该行写入时间（+2s），列出来——旧的结论不会悄悄误导。

## 3. 压缩：compactor 一次调用

**模型**：profile config 的 `compactor` 角色（与 main 解耦，可选便宜快速的模型）。

**输入**：`COMPACT` system prompt（512B 尺子 + 价值排序：用户原话近逐字 > 有持久后果的事 > 发现/结论 > 工具步骤；一个词也要点名、不得遗漏）+ 一条 user 消息 = 压缩专用视图 `<chat>` + 压缩任务 `<input>`（源 ≤100KB；echo 叶还附它回答的原始 tool call ≤4KB 作上下文，A/B 实测召回 3.88→4.22）。

**调用参数**：`streamSimple`，`sessionId: 'infinite-chat-compactor'`（与 ask 共用；openai 系当 prompt_cache_key、kkws 当亲和头），`transport: 'sse'`（防 websocket 串并行调用），`cacheRetention: 'short'`。

**韧性与经济性**：

- `retryTransient`：普通瞬断 [1s, 2s]；**429/限流（含"并发已满"）改走 [5s, 15s]**，顺着网关 retry-after 的量级退，不再风暴化；
- `primeFirst`：并行压缩的冷前缀预热门——第一个调用 prime，其余等它（Anthropic 短缓存窗口内），避免并发各自写一份缓存；
- 超 512B 或调了工具 → `tooLong` 带尺子重问；拒答立即 `Refused`；≤5 次取最短合格行。
- **length 截断级联（12-07 修）**：thinking max + 大源时模型可能纯 reasoning 数千～52k token、零正文被 `finish_reason: length` 掊（判据：网关日志 firstText 空、out ≈ reasoning）→ 原样重问必五连败。现遇 `length`/toolCall 后：后续尝试附 `LENGTH_HINT`（直接出摘要行、少思考，只附一次）且 thinking 沿 max→high→medium→low→off 逐次降档；五次仍无合格行才 `Refused`。

## 4. 主会话控制

### 4.1 生命周期与绑定

- **绑定记在 pi session jsonl 里**（custom entry `infinite-chat.profile {name}`，旧 `optchat.profile` 只读兼容）→ resume 永远取最新绑定；
- `session_start` → `openProfile`：抢 **profile 锁**（socket 心跳 10s / 失约 30s 判死）→ `Memory.open` → 起 `Children` 跑器 → 按 config 恢复 main 模型；
- 无绑定时：TUI 弹 picker（当前目录优先，legacy 折叠菜单按需转换）；headless 用 `--infinite-chat-profile` 或首条消息绑定；
- 状态条实时显示：`profile · sub 模型 · cmp 模型 · N messages · pending · agents`。

### 4.2 每轮上下文（`context_with_system`）

模型每轮实际收到的东西，**pi 的原生消息数组被整体替换**为：

```
[ 自建 system（MASTER + modelsHint + VIEW_DOC + SEARCH_DOC，
    instructions 段 = profile AGENTS.md + IMPORT_GUIDANCE）,
  上一次完整问答（≤16KB，previousExchange 可关）,
  本轮 run 原文——第一条 user 消息前插入 <chat>视图快照</chat>,
  状态行 [InfiniteChat status] Agents at work…（放最后，永不移动缓存前缀）]
```

- 视图快照 turn 内不变；历史消息（哪怕几千轮）只以摘要行形式存在；
- **pi 自带 compaction 被禁**（`session_before_compact` cancel）；
- **单轮过长保护**（mid-turn refresh）：本轮发送量超过 `refreshAt × 窗口 × 4` 字符时，把本轮前段步骤移入视图（成为视图最后几行），只保留 task + 最后一次工具调用原文，并给 task 追加说明；
- 子代理报告：steer 进正在跑的 turn（工具调用间隙送达）或开新 turn；receipt 去重；断线未送达的存 `pending-reports.json` 重启补投；
- **等待上限**（`waitSeconds`，默认 60）：轮前/轮中等摘要 `settle(signal, 'turn', 预算ms)`，超时返回 false 照常往下走——未建节点在视图里是 `(not summarized yet: zoom it)`，pump 继续后台建；`stalled`（全部失败）语义不变，预算 0 = 一直等；
- **状态面板**（`src/activity.ts`，零 harness 依赖；`src/index.ts` 把整条 InfiniteChat 状态渲染成编辑器下方的 `belowEditor` widget——pi footer 把所有扩展 status 拼成一行并按宽度截断，120 列就切掉计数）：`Meter.start(who)` 发 `Ticket`，生产者只记阶段——compactor/ask/handoff 每次调用一张票（`restart(streaming, n/of/thinking)`、`retryTransient` 的 backoff、`warming`），主会话与子代理每个 agent loop 一张票（`message_start/update/end`、`tool_execution_start/end`，`Tally` 读 `message_update` 的增量），index.ts 在 settle 等待时标 `waiting`；`activitySegments` 按 main → sub → cmp/ask/handoff 排序、同类合并 `cmp×N`，每段渲染年龄、`思考/正文` 字符数、2 秒窗口估算 tok/s（CJK 1 字 1 token，其余 /4）、`尚无输出`（请求发出 ≥5s 无首字节）与 `Ns无输出`（流停 ≥5s）；有票时 1s ticker 重绘，票的开始/结束各触发一次重绘（否则最后一张票的画面会留在屏上）。widget（key `infinite-chat-status`，openProfile 时清掉 footer 里的 status）三行各管一类：`InfiniteChat: <name> · 计数[注记]`、模型行 `layoutActivity([sub, cmp], width−4, '', '  ', visibleWidth, ' · ')`、活动段 `layoutActivity(segments, width−4, '▶ ', '  ', visibleWidth)`——都只在段之间断开（pi 自己的 widget 换行在任意空格处断，会把 tok/s 甩到下一行），每行包 `Text(line, 2, 0)`（footer 的边距，上下对齐）；内容没变就不重设 widget，stop() 撤下。taskflow 运行另成一段 `tf <flow>`（`src/taskflow.ts`，零依赖）：`pi.on('tool_execution_update')` 里 `toolName === 'taskflow'` 且 `details.action === 'run'` 的更新带整份 RunState（约 8 次/秒），首次更新时开一张 `report` 相位的票、按 `state.cwd` 向上找 `.pi/taskflows/runs/` 读同名 flow 的历史运行取各 phase 中位时长，之后只替换 state，由 1 秒 ticker 重绘；`tool_execution_end` 结票。进度/速率/成本直接从 state 算，ETA 只在所有待跑 phase 都有依据（历史中位或 fan-out 自身速率）时显示，按 DAG 层取最长再相加，不足 1 秒不显；嵌套 flow（另一个 runId）归外层 run。

### 4.3 子代理（spawn / tell）

- 每 run 建独立 session：`SessionManager.create(runs/, { id: '<parentSession>-sub<slot>' })`——slot 取活跑最低空闲号，完成即释放，上限 maxAgents。**稳定 id** = 网关亲和绑定不增殖 + 同窗子任务共享网关 prompt 缓存前缀；
- 子代理 system：`SUBAGENT + VIEW_DOC(+SEARCH_DOC)`，instructions = AGENTS.md + 委派规则 + STEERABLE（单命令 ≤60s，可被 steer）；**首条消息 = 主会话视图 + 任务**——子代理天生继承用户的全部决定与偏好；
- 子代理 transcript 不进树：`zoom("<run id>")` 分页读、`ask("<run id>")` 问答；最终回复以 `[id] …` work 消息回流主会话；
- 截断恢复：pi 重启切断的子代理收到 `RESTARTED` 提示先核查再续跑；连接窗口结束写结构化 handoff（Goal / Constraints / Decisions / Done / Failed / Open）。

### 4.4 会话与 profile 切换

- `/infinite-chat profile <name>` = **原地换绑**：stop()（拆锁、defer handoff）→ openProfile(新) → `appendEntry(binding)`，**transcript 不清、不建新 session**；busy 目标在拆卸前拒；
- 例外：本 session 绑定的 profile 被别的窗口跑着 → **fork transcript**（`forkSessionFile`：entries 原样拷入新文件 + `parentSession` 回链 + 尾部新绑定），本窗保历史换 profile，他窗原件分毫不动；只有不可落盘的 session 才回退 fresh；
- `/infinite-chat sessions`：列本目录池里的会话（时间 · profile · busy/legacy · 消息数 · 预览），选中 `switchSession`——profile 跟着会话走。

## 5. 缓存策略（cache.ts）

- `splitView`：视图按 4 行一块切；
- `MARKS [0, 20, 40]` + 尾标 = 4 个 cache_control 标记（每标覆盖 20 块）；尾标落末块而非顶层（防 proxy TTL 冲突）；删 pi 自带标记；
- 压缩任务 `end: false` 不标记结尾（省 1.25× 缓存写）；
- pi 重绘 transcript 时 toast 不可靠——切换 profile 不发 toast，结果自明（状态条 + transcript）。

## 6. 网关绑定账目

每窗稳态绑定 = **main 1 + sub ≤maxAgents + compactor/ask 共用 1**（maxAgents=8 时 ≈10）。

- 稳定 `-sub<slot>` id 消灭了"每 run 一具绑定尸体"的增殖；
- 429 走 [5s, 15s] 优雅退避，不再 1-2s 硬轰放大风暴；
- 治本仍在网关侧：按在飞请求数而非绑定数计配额。

## 7. 失败语义

| 场景 | 行为 |
| --- | --- |
| 记忆写盘失败 | fail-fast：后续 append 抛错，不静默缺页 |
| compactor 拒答叶子 | 该行保留源开头占位（#193），不无限重试 |
| compactor 5 次无合格行 | 逐次降档 + 摘要提示后仍败才 `Refused('Compactor returned no whole line in 5 tries')` 上浮 |
| pump 合并失败 | 10s 重试至 stalled；settle 全败带占位也放行 turn |
| 子代理报告断线丢失 | `pending-reports.json` 重启补投（receipt 去重） |
| pi 重启切断子代理 | `RESTARTED` 提示先核查再续跑 |

## 8. 源码索引

| 文件 | 职责 |
| --- | --- |
| `src/index.ts` | 扩展入口：hooks 接线（session_start / context_with_system / message_end）、报告投递、`/infinite-chat` 命令分派、profile 生命周期 |
| `src/memory.ts` | 权威 log、二叉树、双锯齿视图、后台 pump、settle、分页底层 |
| `src/agent-view.ts` | 视图渲染与行操作 |
| `src/compactor.ts` | 压缩调用、retryTransient（429 感知）、primeFirst、createCompressor |
| `src/activity.ts` | 活动行：Meter/Ticket（阶段、估算 tok/s、静默/尚无输出）、Tally（读 message_update 增量）、activitySegments（分段）+ layoutActivity（按宽度在调用者之间折行） |
| `src/taskflow.ts` | taskflow 段：taskflowUpdate（从工具进度更新取 RunState）、findRunsDir/phaseDurations（同名 flow 历史运行的各 phase 中位时长）、remainingMs（按 DAG 分层估剩余，无依据即不显）、taskflowLine（进度/运行中/速率/成本/ETA） |
| `src/prompts.ts` | 全部提示词模板（MASTER / VIEW_DOC / COMPACT / SUBAGENT / ASK / handoff…） |
| `src/transcript.ts` | 主 transcript 解析、receipt、buildContext、mid-turn refresh |
| `src/tools.ts` | zoom / date / search / ask 工具面、过期文件注解 |
| `src/cache.ts` | 视图切块与 cache_control 标记 |
| `src/agents.ts` | 子代理跑器（Children）：session 生命周期、稳定 slot id、steering、handoff |
| `src/sessions.ts` | 会话池列举、forkSessionFile |
| `src/profiles.ts` | profile 目录、锁、创建向导 seed、legacy 转换、renames |
| `src/usage.ts` / `src/runs.ts` / `src/store.ts` / `src/window-bridge.ts` / `src/connected-window.ts` / `src/browser.ts` / `src/inspector.ts` / `src/settings-page.ts` | 用量记账、run 记录、绑定存储、连接窗口、浏览器/检查器、设置页等周边 |
