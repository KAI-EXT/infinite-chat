# InfiniteChat

[简体中文](README.md) | English

A Pi extension — and a DeepSeek Harness plugin — that gives you one endless chat per directory, remembered through a summary tree instead of compaction — rebuilt from [pi-optchat](https://github.com/jonaslsaa/pi-optchat) with per-directory profiles, session binding, and first-class ohos support.

> Internal design of organizing, compaction, and main-session control: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
> Dual-harness support (one repo, both Pi and DeepSeek Harness): [docs/PORTING-TO-DSH.md](docs/PORTING-TO-DSH.md).

## What it changes from pi-optchat

| | pi-optchat | InfiniteChat |
| --- | --- | --- |
| Data home | `~/.optchat` | `~/.infinite-chat` (`INFINITE_CHAT_HOME` overrides; the old `OPTCHAT_HOME` spelling still works) |
| Profile scope | global | **per directory**: a profile belongs to the project directory it was created in |
| Picker | all profiles, last used first | this directory's profiles first, others behind `── Profiles from other directories…` |
| Session resume | remembers the binding | same, plus sessions bound by pi-optchat still resume (legacy `optchat.profile` entries are read; the bound profile is converted on demand) |
| Defaults | — | **subagents and compactor default to `zai-coding-cn/glm-5.3-flash`** (thinking: high / medium) |
| Global defaults | per profile only | `~/.infinite-chat/config.json` seeds every new profile and fills gaps when a profile loads |
| Sockets | `lock.sock` inside the profile, fail hard elsewhere | **candidate fallback**: profile dir → `<dataHome>/sock/` → temp dir, so ohos sandboxes that refuse unix sockets still lock and connect |
| Title | `π work · 2 agents` | `π work · glm-5.3-flash (sub high / cmp medium) · 2 agents` |
| Footer | `OptChat: work · 12 messages …` | `InfiniteChat: work · sub zai-coding-cn/glm-5.3-flash(high) · cmp zai-coding-cn/glm-5.3-flash(medium) · 12 messages …` |
| Command | `/optchat` | `/infinite-chat` (flags: `--infinite-chat-profile`, `--infinite-chat-connect`, `--infinite-chat-agent`; the `--optchat-*` spellings still work) |
| Memory tools | `zoom` loads whole text | **`ask(question, id, n)`**: the profile's compactor model reads the line (or a subagent's whole run) and returns only the answer, so huge archives never enter the context; `zoom`/`ask` results also note files that changed after the line was written |

Everything else — the OptChat recipe numbers, summary tree, zoom/date, subagents, imports, connected windows, usage and activity inspectors — works as in upstream. See the [upstream README](https://github.com/jonaslsaa/pi-optchat#readme) for the full tour.

## Install

```sh
pi remove npm:pi-optchat        # do this first: both extensions would fight over the same tools and hooks
pi install /path/to/infinite-chat
```

Restart Pi, run `/infinite-chat`, and choose **+ Create profile** — the profile is created for the directory you started Pi in.

Creating a profile runs a short wizard: it shows the **subagent model** and the **compactor model** the profile will use — prefilled from `~/.infinite-chat/config.json` when that exists, otherwise from the built-in defaults — and lets you change each before the profile is created. The choices are baked into the new profile's own `config.json`. If the global `config.json` does not exist yet, your choices are written there too, so the next profile starts from them; from then on the global config only changes when you edit it by hand.

**Rename profile** in the same picker moves a profile to a new name (directory rename in place — models, memory and history stay). Renaming the profile this session has open works too: it releases the lock, renames, and reopens the profile under its new name. A profile held by another Pi refuses; switch that one away first. Sessions still bound to the old name keep working: resume maps the old name through `~/.infinite-chat/renames.json` and re-binds to the new one.

### Coming from pi-optchat

Nothing is copied automatically. Old profiles stay in `~/.optchat` until you convert them: the profile picker (`/infinite-chat profile`) shows a `── Old profiles from ~/.optchat (select to convert)…` section listing what has not been converted yet. Picking one copies it into `~/.infinite-chat` (the original is kept untouched; stale lock sockets and lock files are not copied) and opens it right away. There is also a one-shot "Convert all" entry in the same menu.

Resuming a session that pi-optchat bound still works without any picking: the bound profile is converted on demand on resume. Converted profiles have no recorded directory, so they appear in every directory's picker until you open one — opening it claims it for that directory. Set `INFINITE_CHAT_NO_LEGACY=1` to hide the old profiles entirely.

## In the DeepSeek Harness (dsh)

The same repository is also a plugin for dsh `0.2.2-rc.5`. The memory engine, the prompts and the summary rules are one copy of the source; only three things differ on the dsh side — the model call (`src/dsh/chat.ts`), the message shapes (`src/dsh/messages.ts`), and where the model's history comes from (`src/dsh/view.ts`).

```sh
npm install && npm run build                    # dependencies, then lib/index.js
dsh plugin --profile <name> add /abs/path/to/infinite-chat
```

`dsh plugin add` only links the package; it does not install the host-side dependencies the plugin shares through peer resolution. A fresh clone therefore needs `npm install` first, or the loader fails with `Cannot find package '@deepseek-ai/dsh-llm'`.

The bundle's `cordis.patch.yml` then inserts the plugin, turns off dsh's own automatic compaction (`compaction-basic.auto: false`) and disables `/compact`: InfiniteChat is the compressor here, and two summarizers would rewrite the same history against each other.

What you get is the same recipe as on Pi:

- The model sees the **memory view** (one line per message inside `<chat>`) and the oldest lines merge when it outgrows its budget. When the view changes, the same surface node is **rewritten in place** instead of another copy being appended.
- Under the view the **previous exchange** stays verbatim (`keeperKB`, 32 KB by default); everything older lives in the view and comes back on demand through `zoom`, `date`, `search` and `ask`.
- Summaries and `ask` run on the compactor model, or on the session's own model when `compactor` is left empty.
- Memory lives in `$DSH_HOME/infinite-chat/workspaces/<dir>-<hash>/` and is shared per working directory, so sessions in one project share one history.
- `/infinite-chat` takes `stats` (default), `find <text>`, `zoom <id> [n]`, `usage` and `settings`.
- The settings (`lang`, `viewKB`, `keeperKB`, `summaries`, `waitSeconds`, `compactor.*`) are projected onto dsh's own Settings page straight from the schema.

**Not ported**: profiles (directory scoping, locks, rename, old-profile conversion), the connected-window bridge, importing Pi sessions, and subagents (`agents.ts` is written against Pi's session API; dsh ships its own subagent tool). Let one dsh process write a working directory at a time: two processes on the same directory would produce duplicate sequence numbers in the memory log.

## Directory scoping

- `~/.infinite-chat/profiles/<name>/profile.json` records `cwd` (creation directory), `createdAt` and `lastUsedAt`.
- The picker shows profiles of the current directory (plus not-yet-claimed ones), most recently used first, and **Enter picks the last used one**.
- Switching profiles keeps the conversation: the old profile is released, the new one opens, and the session re-binds in place — nothing is cleared. One exception: a session still bound to a profile another window is running (after "Open a different profile instead") belongs to that window, so switching forks the transcript into a new session bound to the pick — this window keeps the history, the other window keeps its session untouched.
- Other directories' profiles are one expansion away; each row shows its directory.
- Resuming a session always restores its bound profile, whatever directory you resume from — the scope only affects picking, never resuming.

## Resuming sessions

- Pi stores sessions **per directory**, and all profiles of that directory share one pool. `pi -r` resumes the most recently written session in the pool — while a window is open and chatting, its conversation is always the newest, so plain `pi -r` lands there, not on the profile you last worked in.
- The binding still decides the profile: whatever session `pi -r` picks, the profile it belongs to is the one that opens. If that profile is busy (its window is still open), the dialog offers **Open a different profile instead** first — it leaves the resumed session untouched; `/infinite-chat profile` then forks the conversation onto the profile you pick, since this session stays bound to the busy one.
- To resume a specific conversation in a multi-profile directory, use `/infinite-chat sessions` (also in the `/infinite-chat` menu): it lists the directory's sessions newest-first, each annotated with its bound profile, message count, first-message preview, and whether that profile is busy, legacy or missing. Picking one switches to that session and opens its bound profile (renames followed; a held profile lands in the busy dialog). `/resume` works too, without the annotations. `pi --infinite-chat-profile <name>` starts a fresh session bound to a chosen profile.

## Global default config

`~/.infinite-chat/config.json` uses the same shape as a profile's own `config.json`:

```json
{
  "compactor": { "provider": "zai-coding-cn", "model": "glm-5.3-flash", "thinking": "medium" },
  "subagent": { "provider": "zai-coding-cn", "model": "glm-5.3-flash", "thinking": "high" },
  "subagentLevels": 2,
  "maxAgents": 8,
  "lang": "en"
}
```

- **Interface language**: the `lang` entry in the settings page (`/infinite-chat settings`) switches UI copy (`en` / `zh`). Put it in the global file to apply to every profile opened afterwards; set it per profile in that profile's `config.json` to override. Takes effect the next time a profile opens (new session or switch).
- **Creating** a profile starts the wizard from these values and bakes the final choices into the profile's `config.json` (instead of the code defaults). The first creation without this file writes it from the wizard's choices.
- **Loading** a profile fills any key its own `config.json` leaves out from this file, then the built-in defaults.
- Invalid keys are dropped with a warning, never fatal.

## The panel: profile, models, and who is working

The panel under the editor takes the place of the footer's extension-status line — Pi gives every extension's status one footer line, cut hard at the terminal's width, and at 120 columns the counts were already gone:

```
  InfiniteChat: smoke · 1 messages · 1 pending · 0 agents
  sub magpie/auto/glm-5.3-flash(medium) · cmp magpie/auto/glm-5.3-flash(medium)
  ▶ main · waiting summaries 1m40s · 2 building | cmp×2 · try 3/5 · xhigh · 1m40s · think 12k text 0 · 18 tok/s · silent 20s | sub r3 · bash 4m
```

The first two lines stay: the profile with its memory counts (with a note while an import runs), and the two models it runs. The third, the `▶` activity line, appears only while anything is at work (refreshed every second; gone once everything has ended):

- `main`: `waiting summaries Ns · N building` (waiting for the compactor before the turn starts) / while streaming `think N text N · N tok/s` / `bash 4m` (a tool running) / `…` (between steps);
- `sub rN`: as main; `cmp` / `ask` / `handoff`: background model calls — `try n/5 · effort`, `429 backoff 15s` / `retry in Ns`, `cache Ns` (waiting for another compaction to warm the prompt cache); several of a kind show as `cmp×3`, the oldest speaking for them;
- `tf <flow>`: a taskflow run — `2/5` (phases done / total), the phases running (a map/parallel with its item progress `▸3/8`; more than two show as `+N`), `✗N` (failed), `avg 38 tok/s` (the run's output rate since its first phase started — taskflow reports usage per finished message, not per token), `$0.12` (cost so far), `~4m left` (the estimate: a phase still owed takes the median of its durations in the flow's earlier runs, longest per layer of the DAG, layers added up; a fan-out part-way through is extrapolated from its own rate; the moment any phase still owed has no such basis, no number is shown). The data comes in taskflow's tool progress updates, about eight a second; a `detach`ed run reports none.
- The two kinds of "stuck" read directly: `no output yet 45s` (asked more than 5 seconds ago, the gateway has not answered at all) and `silent 20s` (the stream stopped mid-way);
- tok/s is an estimate (one token per CJK character, one per four other characters, over a 2-second window);
- When the terminal is too narrow the lines break only between segments (a caller's tok/s is never left on a line of its own), a continued line indented two cells under the one before it — the model line splits between `sub` and `cmp` — and no line is ever cut; while the turn waits for summaries, Pi's working message only says it is waiting — the details are on this line.

**Summary wait**: the settings page's `Summary wait` (`waitSeconds`, default 60; `0` = as long as it takes). Once a turn has waited that long for pending summaries it goes on: lines not summarized yet are marked `(not summarized yet: zoom it)` in the view, the compaction finishes in the background, and a warning says so. The mid-turn refresh (moving a long turn's steps into memory) is bound by the same limit. dsh's settings page has the same entry.

## ohos notes

ohos app sandboxes may map the home directory onto storage that rejects unix domain sockets, which broke pi-optchat's profile lock (`listen`/`bind` failures). InfiniteChat resolves the socket path through an ordered candidate list, and both the owner and any connector compute the same list:

1. `$INFINITE_CHAT_SOCK_HOME` — explicit override; on ohos point this at a short, sandbox-writable directory.
2. `<profile>/lock.sock` (and `windows.sock`) — the classic layout when the path fits `sun_path` and the filesystem allows sockets.
3. `<dataHome>/sock/infinite-chat-<hash>-<purpose>.sock` — still inside your data home, but short.
4. `<tmpdir>/infinite-chat-<hash>-<purpose>.sock` — last resort.

A bind failure that means "this directory cannot hold a socket" (permissions, no socket support, path too long) tries the next candidate; a socket already held by a live owner is always reported as busy, never silently shadowed. If the home directory itself is not writable, set `INFINITE_CHAT_HOME` to one that is.

## Storage

```
~/.infinite-chat/
├── config.json              # global defaults (optional)
├── renames.json             # renamed profiles: old session bindings resume under the new name
├── sock/                    # socket fallback directory
└── profiles/<name>/
    ├── profile.json         # cwd / createdAt / lastUsedAt (directory scoping)
    ├── config.json          # this profile's models and settings
    ├── AGENTS.md            # this profile's instructions
    ├── main/ tree/ view.json images/
    ├── active-memory.json memories/ imports/
    ├── runs/ usage.jsonl pending-*.json
    └── lock.sock            # when the profile dir can hold it
```

Each profile folder is a local Git repository, committed after each turn, exactly as upstream. Delete a profile by deleting its folder.

## Development

```sh
npm install
npm run check   # tsc --noEmit
npm test        # offline test suite (332 tests)
```

Licensed MIT; derived from pi-optchat by Jonas (see LICENSE and THIRD_PARTY_NOTICES of upstream).
