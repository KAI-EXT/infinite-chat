/** The `Chat` port on dsh's llm service: one place where core's compactor names a model and asks it something.
 * `src/pi-chat.ts` is pi's side; dsh's call is prepared and dispatched in two steps and never retries, so the
 * retry and step-down rules in `compactor.ts` stay in force here. See docs/PORTING-TO-DSH.md §4.1. */
declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'infinite-compactor': true
  }
}

import { BlockAssembler, LlmError } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/brand'
import type { ContentBlock, FinishReason, GenerateOptions, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import type { Chat, ChatContext, ChatModel, ChatOptions, ChatStream } from '../chat.ts'
import type { AssistantMsg, ThinkingLevel } from '../types.ts'
import { coreBlocks, coreUsage, requestMessages } from './messages.ts'

/** The levels a model takes, when dsh knows them; `find` has to answer synchronously, so it reads a cache. */
export interface DshModel extends ChatModel { efforts?: readonly string[] }

/** What a call gets when dsh has not resolved the model yet: the compactor only reads these two to size its budget. */
const DEFAULT_MAX_TOKENS = 32_768
const DEFAULT_CONTEXT = 200_000

/** dsh reports a failed call as the terminal chunk's `failure`, with codes the retry rules can name. A reply carries
 * its code in front of the message, so `retryable` and `compactor.ts`'s rate-limit check both keep working. */
const TRANSIENT = new Set(['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED', 'MALFORMED_RESPONSE'])

export interface DshChatOptions { maxTokens?: number; contextWindow?: number }

/** The port plus a warm-up hook: `find` must answer synchronously, so the first call on a model reads a placeholder
 * and the resolved levels arrive a moment later. */
export interface DshChat extends Chat { prime(provider: string, model: string): void }

/** The nearest level a model declares, at or below the one asked for; `undefined` when it declares none. */
function nearest(efforts: readonly string[] | undefined, level: string | undefined): string | undefined {
  if (level === undefined) return undefined
  if (efforts === undefined || efforts.length === 0) return undefined
  if (efforts.includes(level)) return level
  const order = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  for (let at = order.indexOf(level) - 1; at >= 0; at--) if (efforts.includes(order[at]!)) return order[at]
  return efforts[0]
}

export function dshChat(ctx: Context, defaults: DshChatOptions = {}): DshChat {
  const models = new Map<string, DshModel>()
  const resolving = new Map<string, Promise<DshModel>>()
  const key = (provider: string, model: string) => `${provider}/${model}`

  const provisional = (provider: string, model: string): DshModel => ({
    provider, id: model, api: 'dsh',
    maxTokens: defaults.maxTokens ?? DEFAULT_MAX_TOKENS,
    contextWindow: defaults.contextWindow ?? DEFAULT_CONTEXT,
  })

  const resolve = async (provider: string, model: string): Promise<DshModel> => {
    const cached = models.get(key(provider, model))
    if (cached?.efforts !== undefined) return cached
    const running = resolving.get(key(provider, model))
    if (running) return running
    const work = (async () => {
      try {
        const info = await ctx.llm.resolveModelInfo(provider, model)
        const resolved: DshModel = {
          provider, id: model, api: 'dsh',
          maxTokens: info.defaultMaxTokens ?? provisional(provider, model).maxTokens,
          contextWindow: info.context?.contextWindow ?? provisional(provider, model).contextWindow,
          efforts: info.reasoning?.efforts?.map(effort => String(effort)),
        }
        models.set(key(provider, model), resolved)
        return resolved
      } catch {
        // An unlisted model still routes (dsh sends it, the gateway decides); it just has no declared levels.
        const fallback: DshModel = { ...provisional(provider, model), efforts: [] }
        models.set(key(provider, model), fallback)
        return fallback
      } finally { resolving.delete(key(provider, model)) }
    })()
    resolving.set(key(provider, model), work)
    return work
  }

  return {
    prime(provider, model) { void resolve(provider, model) },

    find(provider, model) {
      const cached = models.get(key(provider, model))
      if (cached?.efforts !== undefined) return cached
      void resolve(provider, model)
      return cached ?? provisional(provider, model)
    },

    clamp(model, level) {
      const efforts = (model as DshModel).efforts
      if (efforts === undefined) return level
      // dsh does not clamp: an unsupported level makes the call fail. Nearest level at or below, else the lowest.
      const order: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      for (let at = order.indexOf(level); at >= 0; at--) if (efforts.includes(order[at]!)) return order[at]!
      return 'off'
    },

    retryable(reply) {
      if (reply.stopReason !== 'error') return false
      const code = /^([A-Z_]+):/.exec(reply.errorMessage ?? '')?.[1]
      if (code === undefined) return true
      return TRANSIENT.has(code)
    },

    streamSimple(model, context, options) {
      const stream = new Queue()
      void pump(model, context, options, stream).then(message => stream.end(message), error => stream.end(failure(model, error)))
      return stream
    },
  }

  /** One prepared call. dsh dispatches once and normalizes a provider failure into the terminal chunk, so the only
   * throws here are preparation failures (no adapter, an unsupported level, a rejected config). */
  async function pump(model: ChatModel, context: ChatContext, options: ChatOptions, stream: Queue): Promise<AssistantMsg> {
    // dsh rejects an effort the model does not declare instead of clamping, and `clamp` may have run before the
    // model's levels were known; resolve here, where awaiting is possible, and step down if it must.
    const info = await resolve(model.provider, model.id)
    const chosen = nearest(info.efforts, options.reasoning)
    const effort = chosen === undefined ? undefined : brandString<ReasoningEffortId>(chosen)
    const call = await ctx.llm.prepareCall(
      { provider: model.provider, model: model.id, ...options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens } },
      options.signal,
      controls => effort === undefined ? controls : { ...controls, reasoningEffort: effort },
    )
    const generate: GenerateOptions = {
      ...call.config,
      messages: requestMessages(context.messages),
      system: context.systemPrompt,
      ...options.sessionId === undefined ? {} : { sessionId: SessionId(options.sessionId) },
      purpose: 'infinite-compactor',
      ...options.signal === undefined ? {} : { signal: options.signal },
    }
    const assembler = new BlockAssembler()
    for await (const chunk of call.stream(generate)) {
      assembler.push(chunk)
      if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') stream.push({ type: chunk.type, delta: chunk.text })
      else if (chunk.type === 'tool-call-delta') stream.push({ type: chunk.type, delta: chunk.argumentsDelta })
      else if (chunk.type === 'finish' && chunk.reason.kind !== 'stop' && chunk.reason.kind !== 'tool-calls') stream.push({ type: chunk.reason.kind })
    }
    return reply(model, assembler.blocks(), assembler.usage, assembler.finish)
  }
}

function reply(model: ChatModel, blocks: ContentBlock[], usage: TokenUsage | undefined, finish: FinishReason): AssistantMsg {
  const failure = finish.kind === 'error' || finish.kind === 'aborted' ? finish.failure : undefined
  return {
    role: 'assistant', content: coreBlocks(blocks), api: 'dsh', provider: model.provider, model: model.id,
    usage: coreUsage(usage),
    stopReason: finish.kind === 'tool-calls' ? 'toolUse' : finish.kind === 'max-tokens' ? 'length' : finish.kind === 'stop' ? 'stop' : finish.kind,
    ...failure === undefined ? {} : { errorMessage: `${failure.code}: ${failure.message}` },
    timestamp: Date.now(),
  }
}

function failure(model: ChatModel, error: unknown): AssistantMsg {
  const message = error instanceof LlmError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error)
  return {
    role: 'assistant', content: [], api: 'dsh', provider: model.provider, model: model.id,
    usage: coreUsage(undefined), stopReason: 'error', errorMessage: message, timestamp: Date.now(),
  }
}

/** A streamed reply the caller may read, stop reading early, or ignore: the call is driven eagerly and `result()`
 * always settles, so the cache-priming read in `compactor.ts` costs nothing when it breaks after the first event. */
class Queue implements ChatStream {
  private readonly events: { type: string; delta?: string }[] = []
  private readonly wake: (() => void)[] = []
  private done = false
  private settle!: (message: AssistantMsg) => void
  private readonly finished: Promise<AssistantMsg>

  constructor() {
    this.finished = new Promise(resolve => { this.settle = resolve })
  }
  push(event: { type: string; delta?: string }) {
    if (this.done) return
    this.events.push(event)
    this.wake.shift()?.()
  }
  end(message: AssistantMsg) {
    if (this.done) return
    this.done = true
    this.settle(message)
    for (const resolve of this.wake.splice(0)) resolve()
  }
  result() { return this.finished }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      const next = this.events.shift()
      if (next !== undefined) { yield next; continue }
      if (this.done) return
      await new Promise<void>(resolve => { this.wake.push(resolve) })
    }
  }
}