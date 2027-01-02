# InfiniteChat

简体中文 | [English](README.en.md)

一个 Pi 扩展(同时也是 DeepSeek Harness 插件),为每个目录提供一段无尽对话,通过摘要树 (summary tree) 而非上下文压缩 (compaction) 来记忆内容。本项目基于 [pi-optchat](https://github.com/jonaslsaa/pi-optchat) 重建,新增了按目录区分的配置档案、会话绑定,以及对 ohos 的一等公民支持。

> 整理、压缩、主会话控制的内部逻辑详见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。
> 同一仓库同时支持 Pi 与 DeepSeek Harness (dsh) 的移植说明见 [docs/PORTING-TO-DSH.md](docs/PORTING-TO-DSH.md)。

## 与 pi-optchat 的差异

| | pi-optchat | InfiniteChat |
| --- | --- | --- |
| 数据主目录 | `~/.optchat` | `~/.infinite-chat`（`INFINITE_CHAT_HOME` 可覆盖;旧的 `OPTCHAT_HOME` 写法仍然有效） |
| 配置档案作用域 | 全局 | **按目录区分**:配置档案归属于创建它时所在的项目目录 |
| 选择器 | 显示全部配置档案,最近使用的在前 | 先显示本目录的配置档案,其他目录的收纳在 `── Profiles from other directories…` 之后 |
| 会话恢复 | 记住绑定关系 | 相同,并且 pi-optchat 绑定的会话仍可恢复（读取旧版 `optchat.profile` 条目;所绑定的配置档案按需转换） |
| 默认值 | — | **子代理和压缩器默认使用 `zai-coding-cn/glm-5.3-flash`**（thinking 为 high / medium） |
| 全局默认 | 仅限单个配置档案 | `~/.infinite-chat/config.json` 为每个新配置档案提供初始值,并在配置档案加载时补齐缺失项 |
| 套接字 | 配置档案目录内的 `lock.sock`,在其他位置直接失败 | **候选回退**:配置档案目录 → `<dataHome>/sock/` → 临时目录,拒绝 Unix 域套接字的 ohos 沙箱也能正常加锁和连接 |
| 标题栏 | `π work · 2 agents` | `π work · glm-5.3-flash (sub high / cmp medium) · 2 agents` |
| 底部状态栏 | `OptChat: work · 12 messages …` | `InfiniteChat: work · sub zai-coding-cn/glm-5.3-flash(high) · cmp zai-coding-cn/glm-5.3-flash(medium) · 12 messages …` |
| 命令 | `/optchat` | `/infinite-chat`（标志:`--infinite-chat-profile`、`--infinite-chat-connect`、`--infinite-chat-agent`;旧的 `--optchat-*` 写法仍然有效） |
| 记忆工具 | `zoom` 会加载整段文本 | **`ask(question, id, n)`**:由配置档案的压缩器模型读取该行内容（或某个子代理的完整运行记录）,只返回答案,海量历史内容不会进入上下文;`zoom` 和 `ask` 的结果还会标注在该行写入之后发生变更的文件 |

其余部分——OptChat 的配方数值 (recipe numbers)、摘要树、zoom/date、子代理、导入、连接的窗口、用量与活动检查器——均与上游一致。完整介绍见[上游 README](https://github.com/jonaslsaa/pi-optchat#readme)。

## 安装

先移除 pi-optchat 再安装本扩展:两个扩展会争抢相同的工具与钩子。安装前,将 `/path/to/infinite-chat` 替换为本仓库的实际路径。

```sh
pi remove npm:pi-optchat
pi install /path/to/infinite-chat
```

重启 Pi,运行 `/infinite-chat`,选择 **+ Create profile**（创建配置档案）——配置档案会创建在你启动 Pi 时所在的目录。

创建配置档案时会运行一个简短的向导:向导展示该配置档案将要使用的**子代理模型**和**压缩器模型**——若 `~/.infinite-chat/config.json` 存在则以其预填,否则使用内置默认值——并允许你在创建前逐项修改。所选结果会固化到新配置档案自己的 `config.json` 中。如果全局 `config.json` 尚不存在,你的选择也会写入其中,下一个配置档案便从这里起步;此后,全局配置只在你手动编辑时才会变化。

同一选择器中的 **Rename profile**（重命名配置档案）可将配置档案改为新名称（原地重命名目录——模型、记忆和历史保持不变）。重命名当前会话已打开的配置档案同样可行:它会释放锁、执行重命名,并以新名称重新打开该配置档案。被另一个 Pi 实例占用的配置档案会拒绝重命名;请先在那个窗口切换到其他配置档案。仍绑定旧名称的会话继续可用:恢复时通过 `~/.infinite-chat/renames.json` 将旧名称映射,并重新绑定到新名称。

### 从 pi-optchat 迁移

不会自动复制任何内容。旧配置档案保留在 `~/.optchat`,直到你手动转换:配置档案选择器 (`/infinite-chat profile`) 会显示一个 `── Old profiles from ~/.optchat (select to convert)…` 分区,列出尚未转换的配置档案。选中一项会将其复制到 `~/.infinite-chat`（原件保持不动;失效的锁套接字和锁文件不会被复制）并立即打开。同一菜单中还有一次性的「Convert all」（全部转换）入口。

恢复 pi-optchat 绑定的会话无需任何手动选择即可工作:恢复时按需转换所绑定的配置档案。转换后的配置档案没有记录所属目录,因此会出现在每个目录的选择器中,直到你打开其中一个——一旦打开,它就归属于该目录。设置 `INFINITE_CHAT_NO_LEGACY=1` 可完全隐藏旧配置档案。

## 在 DeepSeek Harness (dsh) 上使用

同一个仓库也是 dsh `0.2.2-rc.5` 的插件。记忆引擎、提示词、摘要规则是同一份源码;dsh 侧只换了三块——模型调用(`src/dsh/chat.ts`)、消息形状(`src/dsh/messages.ts`)、以及「模型看到什么」的落点(`src/dsh/view.ts`)。

```sh
npm install && npm run build                    # 装依赖、生成 lib/index.js
dsh plugin --profile <name> add /abs/path/to/infinite-chat
```

`dsh plugin add` 只做链接（`link:`），不会替你装宿主侧依赖；插件用 peer 解析宿主的 `@deepseek-ai/*`，所以克隆后要先 `npm install`，否则加载时会 `Cannot find package '@deepseek-ai/dsh-llm'`。

安装后该 bundle 的 `cordis.patch.yml` 会做三件事:插入插件、把 dsh 内建的自动压缩关掉(`compaction-basic.auto: false`)、禁用 `/compact`——因为 InfiniteChat 自己就是压缩器,两套摘要会互相改写同一段历史。

用起来是 pi 侧那套配方:

- 模型只看见**记忆视图**(`<chat>` 里一行一条),超预算时最旧的行合并;视图变化时**原位替换**同一个节点,而不是每轮追加一份。
- 视图下面保留**上一轮问答原文**(`keeperKB`,默认 32 KB),再往下的历史都在视图里,用工具按需拉回:`zoom`、`date`、`search`、`ask`。
- 摘要、`ask` 都走压缩器模型:配置里的 `compactor` 为空时就用当前会话自己的模型。
- 记忆落在 `$DSH_HOME/infinite-chat/workspaces/<目录名>-<哈希>/`,按工作目录共享——同一目录的多次会话共有一段记忆。
- `/infinite-chat` 命令:`stats`(默认)、`find <文本>`、`zoom <id> [n]`、`usage`、`settings`。
- 配置项(`lang` / `viewKB` / `keeperKB` / `summaries` / `waitSeconds` / `compactor.*`)由 schema 直接投影到 dsh 的设置页。

**没有移植**:配置档案(profile 目录、锁、重命名、旧档案转换)、双窗桥、pi 会话导入、子代理(`agents.ts` 整块是 pi 的会话 API 写的;dsh 自带的 subagent 工具可用)。工作目录请只让一个 dsh 进程写:两个进程同时开同一目录会让记忆日志出现重复序号。

## 目录作用域

- `~/.infinite-chat/profiles/<name>/profile.json` 记录 `cwd`（创建目录）、`createdAt` 和 `lastUsedAt`。
- 选择器显示当前目录的配置档案（以及尚未归属的配置档案）,最近使用的在前,**按 Enter 会选中最近使用的一个**。
- 切换配置档案会保留对话:旧配置档案被释放,新配置档案打开,会话在原地重新绑定——不会清空任何内容。一个例外:当会话仍绑定着一个正在被另一个窗口运行的配置档案时（在「Open a different profile instead」之后）,该会话属于那个窗口,此时切换会把对话记录分叉为一个绑定到所选配置档案的新会话——本窗口保留历史,另一个窗口的会话不受影响。
- 其他目录的配置档案一次展开即可看到;每一行都会显示其所属目录。
- 无论从哪个目录恢复,恢复会话总会还原其绑定的配置档案——目录作用域只影响选择,从不影响恢复。

## 恢复会话

- Pi 按目录存储会话,该目录下所有配置档案共享一个会话池。`pi -r` 恢复池中最近写入的会话——只要某个窗口仍打开并在对话,它的会话就总是最新的,因此直接执行 `pi -r` 会恢复到那里,而不是你上次使用的配置档案。
- 绑定关系仍然决定配置档案:无论 `pi -r` 选中哪个会话,打开的都是它所属的配置档案。如果该配置档案正被占用（其窗口仍然打开）,对话框会先提供 **Open a different profile instead**（改用其他配置档案）选项——该选项不会改动被恢复的会话;随后可用 `/infinite-chat profile` 把对话分叉到你选中的配置档案,因为当前会话仍绑定着被占用的那个。
- 在多配置档案目录中恢复某个特定对话时,使用 `/infinite-chat sessions`（也位于 `/infinite-chat` 菜单中）:它按最新在前列出该目录的会话,并标注每个会话绑定的配置档案、消息数、首条消息预览,以及该配置档案处于占用、旧版还是缺失状态。选中一项即切换到该会话并打开其绑定的配置档案（重命名会被自动跟随;被占用的配置档案会进入占用对话框）。`/resume` 同样可用,但没有这些标注。`pi --infinite-chat-profile <name>` 会启动一个绑定到指定配置档案的全新会话。

## 全局默认配置

`~/.infinite-chat/config.json` 与配置档案自身的 `config.json` 使用相同的结构:

```json
{
  "compactor": { "provider": "zai-coding-cn", "model": "glm-5.3-flash", "thinking": "medium" },
  "subagent": { "provider": "zai-coding-cn", "model": "glm-5.3-flash", "thinking": "high" },
  "subagentLevels": 2,
  "maxAgents": 8,
  "lang": "en"
}
```

- **界面语言**:设置页（`/infinite-chat settings`）里的 `lang` 项切换界面文案（`en` / `zh`）。写入这里的全局文件时对之后打开的每个配置档案生效;单档案覆盖则写各自的 `config.json`。改动在下次打开配置档案（新会话或换绑）时生效。
- **创建**配置档案时,向导从这些值开始,并把最终选择固化到该配置档案的 `config.json`（而非代码内置默认值）。在此文件不存在时的首次创建,会依据向导中的选择生成这个文件。
- **加载**配置档案时,其自身 `config.json` 缺失的键先由这个文件补齐,再由内置默认值补齐。
- 无效的键会被丢弃并给出警告,绝不会导致致命错误。

## 状态面板：档案、模型、谁在干活

输入框下方的面板取代了 footer 里那行扩展状态——pi 给所有扩展的状态只留 footer 一行、按终端宽度硬截，120 列就把最有用的计数切掉了：

```
  InfiniteChat: smoke · 1 条消息 · 1 条待处理 · 0 个代理
  sub magpie/auto/glm-5.3-flash(medium) · cmp magpie/auto/glm-5.3-flash(medium)
  ▶ main · 等摘要 1m40s · 2 个在压 | cmp×2 · 第 3/5 试 · xhigh · 1m40s · 思考 12k 正文 0 · 18 tok/s · 20s无输出 | sub r3 · bash 4m
```

前两行常在：第一行是档案名与记忆计数（导入时带 `导入中` / `导入已暂停` 等注记），第二行是子代理与压缩模型。第三行 `▶` 活动行只在有东西工作时出现（每秒刷新；全部结束即消失）：

- `main`：`等摘要 Ns · N 个在压`（本轮开始前在等压缩）/ 流式中 `思考 N 正文 N · N tok/s` / `bash 4m`（工具执行中）/ `…`（步骤间隙）；
- `sub rN`：同 main；`cmp` / `ask` / `handoff`：后台模型调用——`第 n/5 试 · 思考级别`、`429 退避 15s` / `Ns后重试`、`等缓存`（在等另一次压缩把缓存预热）；同类多个显示 `cmp×3`，取最老的那个；
- `tf <flow>`：taskflow 运行——`2/5`（已完成/总 phase）、正在跑的 phase（map/parallel 带 `▸3/8` 子进度，多于两个显示 `+N`）、`✗N`（失败）、`均 38 tok/s`（整个 run 自首个 phase 开始的平均输出速率——taskflow 按整条消息上报用量，不是逐 token）、`$0.12`（累计成本）、`还剩 ~4m`（预计剩余：待跑 phase 取同名 flow 历史运行的中位时长，按 DAG 分层、同层取最长再相加；进行中的 fan-out 按自身速率外推；任何一个待跑 phase 没有依据就不显示，不猜数）。数据来自 taskflow 工具每秒约 8 次的进度更新；`detach` 的后台运行没有。
- 两种“卡住”直接可读：`尚无输出 45s`（请求已发出 5 秒以上、网关一个字没回）和 `20s无输出`（流中途停了）；
- tok/s 是估算（CJK 1 字 1 token，其余 4 字符 1 token，2 秒窗口）；
- 终端放不下时只在段与段之间换行（不会把某个调用者的 tok/s 甩到下一行），续行缩进两格对齐上一个调用者——模型行放不下时 `sub` / `cmp` 各占一行，任何一行都不会被截断；等摘要时 working 行只说“正在等待 InfiniteChat 摘要…”，详情在面板里。

**等待上限**：设置页 `等待摘要上限`（`waitSeconds`，默认 60 秒，`0` = 一直等）。本轮开始前等摘要超过这个时间就继续：尚未摘要的行在视图里标 `(not summarized yet: zoom it)`，压缩在后台继续，并给一条 warning。轮中刷新（把本轮前段移入视图）同样受限。dsh 侧设置页有同名项。

## ohos 说明

ohos 应用沙箱可能把主目录映射到拒绝 Unix 域套接字的存储上,这曾导致 pi-optchat 的配置档案锁失效（`listen`/`bind` 失败）。InfiniteChat 通过一个有序的候选列表解析套接字路径,持有者与任何连接方计算出的都是同一份列表:

1. `$INFINITE_CHAT_SOCK_HOME` — 显式覆盖;在 ohos 上,把它指向一个路径短、沙箱内可写的目录。
2. `<profile>/lock.sock`（以及 `windows.sock`）— 路径能放进 `sun_path` 且文件系统允许套接字时的经典布局。
3. `<dataHome>/sock/infinite-chat-<hash>-<purpose>.sock` — 仍在数据主目录内,但路径更短。
4. `<tmpdir>/infinite-chat-<hash>-<purpose>.sock` — 最后的备选。

表示「此目录无法存放套接字」的绑定失败（权限不足、不支持套接字、路径过长）会尝试下一个候选;已被活跃持有者占用的套接字总是报告为「占用中」,绝不会静默地被顶替。如果主目录本身不可写,请将 `INFINITE_CHAT_HOME` 设置为一个可写的目录。

## 存储结构

```text
~/.infinite-chat/
├── config.json              # 全局默认值（可选）
├── renames.json             # 已重命名的配置档案:旧的会话绑定在新名称下恢复
├── sock/                    # 套接字回退目录
└── profiles/<name>/
    ├── profile.json         # cwd / createdAt / lastUsedAt（目录作用域）
    ├── config.json          # 此配置档案的模型与设置
    ├── AGENTS.md            # 此配置档案的指令
    ├── main/ tree/ view.json images/
    ├── active-memory.json memories/ imports/
    ├── runs/ usage.jsonl pending-*.json
    └── lock.sock            # 当配置档案目录可以存放套接字时
```

每个配置档案文件夹都是一个本地 Git 仓库,每轮对话结束后提交一次,与上游完全一致。删除配置档案所在的文件夹即可删除该配置档案。

## 开发

以下命令依次安装依赖、运行类型检查和离线测试:

```sh
npm install
npm run check   # tsc --noEmit
npm test        # 离线测试套件（332 个测试）
```

采用 MIT 许可证;衍生自 Jonas 的 pi-optchat（参见上游的 LICENSE 和 THIRD_PARTY_NOTICES）。
