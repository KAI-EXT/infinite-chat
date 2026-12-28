/** The dsh plugin: the memory engine wired to dsh's surfaces — its session log, its tool registry, its llm service.
 *
 * What dsh gives us and pi does not: the model-visible history is the session's *surface*, so it is written by
 * appending (and rewriting in place), not rebuilt per request. What pi gives us and dsh does not: a hook that
 * replaces the whole request. So this file keeps one node for the view (`view.ts`), logs every new message into
 * memory, and stays out of the way of the loop's own messages.
 *
 * See docs/PORTING-TO-DSH.md. */
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { createCompressor } from '../compactor.ts'
import { answer } from '../ask.ts'
import { bi, t, type Lang } from '../i18n.ts'
import { Memory, PAGE, flat, isView, start } from '../memory.ts'
import { logMessage, textContent } from '../transcript.ts'
import { UsageLedger, summarizeUsage } from '../usage.ts'
import type { AssistantMsg, ModelChoice, Msg, ThinkingLevel } from '../types.ts'
import { askArchive, searchPage, staleFiles } from '../tools.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation } from '@deepseek-ai/dsh-commands'
import { textOf, coreAssistant, coreToolResult } from './messages.ts'
import { dshChat } from './chat.ts'
import { findView, foldBoundary, projectView, tailBytes } from './view.ts'

export const name = 'infinite-chat'
/** Registered after these services exist; `llm` is the compactor's, the other two are ours to write to. */
export const inject = ['llm', 'tools', 'commands']

const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const level = () => z.union(LEVELS.map(value => z.const(value)))

export interface Config {
  lang: Lang
  viewKB: number
  keeperKB: number
  summaries: number
  summaryAcceptBytes: number
  waitSeconds: number
  compactor: { provider: string; model: string; thinking: ThinkingLevel }
}

/** Every field is editable on dsh's own Settings page: declaring the schema is the whole UI. */
export const Config: z<Config> = z.object({
  lang: z.union([z.const('en'), z.const('zh')]).default('en')
    .description('Language of the tools, the /infinite-chat command and this settings page.'),
  viewKB: z.number().min(32).max(1024).default(128)
    .description('How large the summarized view may grow before its oldest lines merge. Read when a workspace opens.'),
  keeperKB: z.number().min(0).max(512).default(32)
    .description('History kept verbatim under the view (the last exchange). 0 keeps only the current turn.'),
  summaries: z.number().min(1).max(16).default(8)
    .description('Summaries built at once. Keep it below the provider parallel cap.'),
  summaryAcceptBytes: z.number().min(512).default(640)
    .description('Summary lines up to this size are kept instead of retried; the compactor aims for 512.'),
  waitSeconds: z.number().min(0).max(3600).default(60)
    .description('How long a turn may wait for pending summaries before going on without them; they finish in the background. 0: as long as it takes.'),
  compactor: z.object({
    provider: z.string().default('')
      .description('Provider for summaries and ask. Empty: the session\'s own model.'),
    model: z.string().default('')
      .description('Model for summaries and ask. Empty: the session\'s own model.'),
    thinking: level().default('medium')
      .description('Reasoning effort for summaries; it steps down when a reply is cut off.'),
  }).default({ provider: '', model: '', thinking: 'medium' }),
})

export function apply(ctx: Context, config: Config): void {
  const root = join(process.env['DSH_HOME'] ?? join(homedir(), '.dsh'), 'infinite-chat', 'workspaces')
  const chat = dshChat(ctx)
  const memories = new Map<string, Promise<Memory>>()
  const ledgers = new Map<string, UsageLedger>()
  const choices = new Map<string, ModelChoice>()
  const calls = new Map<string, string>()

  const warn = (message: string) => { try { console.warn(`infinite-chat: ${message}`) } catch { /* a closed stderr must not fail the turn */ } }

  /** One workspace directory per project, named so it can be read and hashed so it cannot collide. */
  const workspace = (cwd: string) => {
    const path = resolve(cwd)
    const label = basename(path).replace(/[^\w.-]+/gu, '-').slice(0, 40) || 'workspace'
    return join(root, `${label}-${createHash('sha256').update(path).digest('hex').slice(0, 8)}`)
  }

  const dirOf = (session: Session) => workspace(session.header.cwd ?? process.cwd())

  const ledgerFor = (directory: string) => {
    let ledger = ledgers.get(directory)
    if (ledger === undefined) { ledger = new UsageLedger(directory); ledgers.set(directory, ledger) }
    return ledger
  }

  const fallback = (): ModelChoice => config.compactor.provider !== '' && config.compactor.model !== ''
    ? { provider: config.compactor.provider, model: config.compactor.model, thinking: config.compactor.thinking }
    : { provider: '', model: '', thinking: config.compactor.thinking }

  const openMemory = (directory: string) => {
    const opening = memories.get(directory)
    if (opening !== undefined) return opening
    const compress = createCompressor(chat, () => choices.get(directory) ?? fallback(),
      message => ledgerFor(directory).compression(message, 'compactor', directory),
      () => config.summaryAcceptBytes)
    const opened = Memory.open(directory, compress, warn, config.viewKB * 1000, config.summaries)
    memories.set(directory, opened)
    return opened
  }

  const memoryFor = (session: Session) => openMemory(dirOf(session))

  /** Log a message into the workspace's memory, in event order: every call chains on the same open promise. */
  const log = (session: Session, message: Msg) => {
    void memoryFor(session).then(memory => logMessage(memory, message)).catch(error => warn(String(error)))
  }

  ctx.on('agent/pre-step', async ({ agent, step, signal, modelSelection }, next) => {
    try {
      const session = agent.session
      const directory = dirOf(session)
      const choice = choiceOf(modelSelection, config)
      choices.set(directory, choice)
      if (choice.provider !== '' && choice.model !== '') chat.prime(choice.provider, choice.model)
      const memory = await openMemory(directory)
      // The view is rendered once per turn, so its cached prefix is stable across the turn's steps; only an
      // oversized tail drags a fresh rendering in mid-turn, as pi's refresh point does. `step` is 1-based.
      // Node 0 belongs to the system prompt (`surface.ts` guards it), so nothing is written before it exists.
      const head = session.surface.nodes[0]
      if (head === undefined || session.eventAt(head)?.type !== 'system/message') return next()
      if (step <= 1 || tailBytes(session) > config.viewKB * 1000) {
        await memory.settle(signal, 'turn', config.waitSeconds * 1000)
        const text = memory.render()
        if (memory.view.length === 0) return next()
        const view = findView(session)
        const through = foldBoundary(session, config.keeperKB * 1000)
        if (view === undefined || view.text !== text || through > view.index + 1) projectView(session, text, through)
      }
    } catch (error) {
      // Never abort the turn over memory: the model then runs on dsh's own history, which is still correct.
      warn(`memory unavailable for this step: ${error instanceof Error ? error.message : String(error)}`)
    }
    return next()
  })

  ctx.on('session/event', (session, event) => {
    if (event.type === 'tool/call') { calls.set(String(event.data.callId), event.data.name); return }
    if (event.type === 'user/message') {
      // dsh injects its own user-role context (runtime reminders, model notes); only what the person typed is memory.
      if (event.data.source.kind !== 'user') return
      const [block] = event.data.content
      if (event.data.content.length === 1 && block?.type === 'text' && isView(block.text)) return
      const text = textOf(event.data.content)
      if (text.trim() === '') return
      log(session, { role: 'user', content: text, timestamp: event.time })
      return
    }
    if (event.type === 'assistant/message') {
      const usage = event.data.usage
      const message = coreAssistant(event.data.message, event.time, {
        stopReason: event.data.interrupted === true ? 'aborted' : 'stop', usage,
      })
      log(session, message)
      if (usage !== undefined && usage.inputTokens + usage.outputTokens > 0)
        ledgerFor(dirOf(session)).add({
          id: `dsh:${session.header.id}:${event.seq}`, date: new Date(event.time).toISOString(), role: 'main',
          session: String(session.header.id), provider: message.provider, model: message.model, usage: message.usage,
        })
      return
    }
    if (event.type === 'tool/result')
      log(session, coreToolResult(event.data.message, calls.get(String(event.data.message.toolCallId)) ?? 'tool', event.time))
  })

  // Summaries run in the background; closing the memories on unload stops new ones and lets the writes land, so a
  // short headless run does not end with a compactor call against a disposed context.
  ctx.effect(() => () => {
    for (const opening of memories.values()) void opening.then(memory => memory.close()).catch(() => {})
  }, 'infinite-chat memories')

  ctx.effect(() => {
    const registered = [
      ctx.tools.register(defineTool({
        name: 'zoom',
        description: `Open line id+n of the memory view into the two lines of n/2 under it; n = 1 (the default) gives the message whole. A message over ${PAGE.toLocaleString('en-US')} characters comes in pages; offset and limit (characters) read any part of it.`,
        parameters: {
          id: { type: 'integer', required: true, description: 'Message id, as the view prints it.' },
          n: { type: 'integer', description: 'Power of two: 1 for the message, 2 for its halves, 4 for quarters.' },
          offset: { type: 'integer', description: 'First character of a long message to return.' },
          limit: { type: 'integer', description: `Characters to return, at most ${PAGE}.` },
        },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        async execute(args, exec) {
          const memory = await memoryFor(agentSession(exec))
          const text = memory.zoom(args.id, args.n ?? 1, args.offset, Math.min(args.limit ?? PAGE, PAGE))
          return text + staleFiles(memory, args.id, text)
        },
      })),
      ctx.tools.register(defineTool({
        name: 'date',
        description: 'The date and time of message id.',
        parameters: { id: { type: 'integer', required: true, description: 'Message id.' } },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        async execute(args, exec) { return (await memoryFor(agentSession(exec))).date(args.id) },
      })),
      ctx.tools.register(defineTool({
        name: 'search',
        description: 'Find the original messages that contain text (plain text, any case), newest first, 20 at a time; before: id continues with older ones. zoom(id, 1) gives a hit whole.',
        parameters: {
          text: { type: 'string', required: true, description: 'Plain text to look for.' },
          before: { type: 'integer', description: 'Continue from the oldest id of the previous page.' },
        },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        async execute(args, exec) { return searchPage(await memoryFor(agentSession(exec)), args.text, args.before) },
      })),
      ctx.tools.register(defineTool({
        name: 'ask',
        description: 'Answer one question about archived memory without loading it into context: ask("what did the user decide about X?", id, n) reads line id+n whole (n a power of 2, like zoom) and returns only the answer. Prefer it over zoom when the text is huge and one fact or a summary is enough.',
        parameters: {
          question: { type: 'string', required: true, description: 'What to answer about the archived text.' },
          id: { type: 'integer', required: true, description: 'Message id, as the view prints it.' },
          n: { type: 'integer', description: 'Power of two, as zoom takes it.' },
        },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        async execute(args, exec) {
          const session = agentSession(exec)
          const memory = await memoryFor(session)
          if (!Number.isSafeInteger(args.id) || args.id < 0 || args.id >= memory.root.length) throw new Error(`No message ${args.id}.`)
          const archive = (args.n ?? 1) === 1 ? `${args.id}+1|${memory.root[args.id]!.kind}: ${memory.root[args.id]!.text}` : memory.zoom(args.id, args.n ?? 1)
          const directory = dirOf(session)
          const text = await answer(chat, () => choices.get(directory) ?? fallback(), askArchive(archive), args.question,
            message => ledgerFor(directory).compression(message, 'ask', directory), exec.signal)
          return text + staleFiles(memory, args.id, archive)
        },
      })),
    ]
    return () => { for (const dispose of registered) dispose() }
  }, 'infinite-chat tools')

  ctx.commands.register({
    name: 'infinite-chat',
    description: 'Memory view, usage and settings for this workspace',
    input: { hint: 'stats | find <text> | zoom <id> [n] | usage | settings' },
    async handler(invocation: CommandInvocation) {
      const lang = config.lang
      const memory = await memoryFor(invocation.agent.session)
      const [head, ...rest] = invocation.rawInput.trim().split(/\s+/u)
      try {
        if (head === 'find') {
          if (!rest.length) return { kind: 'error', text: t(lang, bi('Usage: /infinite-chat find <text>', '用法：/infinite-chat find <文本>')) }
          return { kind: 'success', text: searchPage(memory, rest.join(' ')) }
        }
        if (head === 'zoom') {
          const id = Number(rest[0]), n = rest[1] === undefined ? 1 : Number(rest[1])
          if (!Number.isSafeInteger(id) || id < 0 || id >= memory.root.length)
            return { kind: 'error', text: t(lang, bi('No message {0}.', '没有消息 {0}。'), String(rest[0])) }
          return { kind: 'success', text: memory.zoom(id, Number.isSafeInteger(n) && n > 0 ? n : 1) }
        }
        if (head === 'usage') {
          const summary = summarizeUsage(ledgerFor(dirOf(invocation.agent.session)).select('All time', dirOf(invocation.agent.session)))
          const lines = summary.groups.map(group => `${group.role} · ${group.model} · in ${group.usage.input} out ${group.usage.output} cache ${group.usage.cacheRead}`)
          return { kind: 'success', text: lines.length ? lines.join('\n') : t(lang, bi('No usage recorded yet.', '还没有用量记录。')) }
        }
        if (head === 'settings')
          return { kind: 'success', text: t(lang, bi('Edit these on dsh\'s Settings page (plugin {0}):\n', '在 dsh 的设置页（插件 {0}）修改：\n'), name)
            + [`lang ${config.lang}`, `viewKB ${config.viewKB}`, `keeperKB ${config.keeperKB}`, `summaries ${config.summaries}`,
              `summaryAcceptBytes ${config.summaryAcceptBytes}`, `compactor ${config.compactor.provider || '(session model)'} ${config.compactor.model} ${config.compactor.thinking}`].join('\n') }
        const choice = choices.get(dirOf(invocation.agent.session)) ?? fallback()
        const lines = memory.view.map(part => `${start(part)}+${2 ** part.l}|${flat(memory.node(part)?.text ?? '')}`)
        return { kind: 'success', text: [
          `${memory.directory}`,
          t(lang, bi('{0} messages · view {1} lines · {2} KB of {3} KB · pending {4} · active {5}',
            '{0} 条消息 · 视图 {1} 行 · {2} KB / {3} KB · 待摘要 {4} · 进行中 {5}'),
          String(memory.root.length), String(memory.view.length), String(Math.round(memory.size / 1000)),
          String(Math.round(memory.budget / 1000)), String(memory.pending), String(memory.active)),
          t(lang, bi('compactor: {0}/{1} ({2})', '压缩模型：{0}/{1}（{2}）'), choice.provider, choice.model, choice.thinking),
          ...lines.slice(-8),
        ].join('\n') }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },
  })

  /** The memory of the agent a tool call came from; a call without one cannot be answered. */
  function agentSession(exec: { agent?: { session: Session } }): Session {
    const session = exec.agent?.session
    if (session === undefined) throw new Error('infinite-chat: this tool needs an agent session.')
    return session
  }
}

/** What a summary and an ask run on: the configured model, else the one this session is using. */
function choiceOf(selection: ModelSelection | undefined, config: Config): ModelChoice {
  if (config.compactor.provider !== '' && config.compactor.model !== '')
    return { provider: config.compactor.provider, model: config.compactor.model, thinking: config.compactor.thinking }
  if (selection !== undefined)
    return { provider: selection.provider, model: selection.model, thinking: config.compactor.thinking }
  return { provider: '', model: '', thinking: config.compactor.thinking }
}