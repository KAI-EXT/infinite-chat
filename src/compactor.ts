import { setTimeout as sleep } from 'node:timers/promises';
import type { AssistantMsg, ModelChoice, Msg, ThinkingLevel } from './types.ts';
import { reasoningFor, type Chat } from './chat.ts';
import { COMPACT, compaction, IMPORT_GUIDANCE, tooLong } from './prompts.ts';
import { bytes, cut, Refused, type Compressor } from './memory.ts';
import { cachePayload, splitView } from './cache.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import { tap, type Meter, type Ticket } from './activity.ts';

const WARM_MS = 4 * 60_000; // Anthropic's short cache lives 5 minutes from its last use.

/** Parallel calls can't read a cache entry that isn't written yet, so one call primes a cold prefix and the rest wait until it answers.
 * Parallel compactions end their views at different messages, so a call also waits for a primer of a shorter prefix of its own view. */
function primeFirst() {
  const warm = new Map<string, number | Promise<void>>();
  return async (prefix: string, signal: AbortSignal) => {
    const priming = () => { for (const [k, state] of warm) if (typeof state !== 'number' && prefix.startsWith(k)) return state; };
    for (let state = warm.get(prefix) ?? priming(); state !== undefined; state = warm.get(prefix) ?? priming()) {
      if (typeof state === 'number') { if (Date.now() - state < WARM_MS) break; warm.delete(prefix); continue; }
      // A cancelled waiter leaves at once instead of waiting for someone else's primer.
      signal.throwIfAborted();
      let wake = () => {};
      const aborted = new Promise<void>(resolve => { wake = resolve; });
      signal.addEventListener('abort', wake, { once: true });
      await Promise.race([state, aborted]);
      signal.removeEventListener('abort', wake);
      signal.throwIfAborted();
    }
    let release = () => {};
    const pending = warm.has(prefix) ? undefined : new Promise<void>(resolve => { release = resolve; });
    if (pending) warm.set(prefix, pending);
    return (ok: boolean) => {
      if (ok) { for (const [k, at] of warm) if (typeof at === 'number' && Date.now() - at >= WARM_MS) warm.delete(k); warm.set(prefix, Date.now()); }
      else if (warm.get(prefix) === pending) warm.delete(prefix);
      release();
    };
  };
}
/** A concurrency-limited gateway answers 429 with its own retry hint (`retry-after: 5`); re-asking every second only feeds the jam. */
const RATE_DELAYS = [5_000, 15_000];
const rateLimited = (reply: AssistantMsg) =>
  reply.stopReason === 'error' && /429|rate.?limit|并发已满/i.test(reply.errorMessage ?? '');

/** A max-effort model can spend its whole token budget on reasoning and be cut off before any summary line —
 * the gateway logs show these replies as out ≈ reasoning, no text, five tries in a row. Asking the same way again
 * repeats the cut-off, so the retry is asked for the line directly and the effort steps down to leave room for it. */
const LENGTH_HINT = 'Your previous reply was cut off by the length limit before it contained any summary. Do not call tools; think as little as possible and output the summary line now, in the exact format the task above specifies.';
const STEP_DOWN: Partial<Record<ThinkingLevel, ThinkingLevel>> = { max: 'high', xhigh: 'high', high: 'medium', medium: 'low', low: 'off' };

/** Pi's agent loop retries a dropped connection itself; streamSimple doesn't, so a transient error is asked again before it surfaces.
 * A rate-limited reply waits on the rate delays instead: the pool frees on the gateway's `retry-after` timescale, not a second's.
 * `ticket`, if given, shows each wait on the status line. */
export async function retryTransient(chat: Chat, ask: () => Promise<AssistantMsg>, onReply: (reply: AssistantMsg) => void,
  delays: readonly number[] = [1000, 2000], signal?: AbortSignal, rateDelays: readonly number[] = RATE_DELAYS, ticket?: Ticket) {
  for (let retry = 0; ; retry++) {
    const reply = await ask();
    onReply(reply);
    const rate = rateLimited(reply), waits = rate ? rateDelays : delays;
    if (retry >= waits.length || !chat.retryable(reply)) return reply;
    ticket?.at({ kind: 'backoff', ms: waits[retry]!, rate });
    await sleep(waits[retry]!, undefined, { signal });
  }
}

/** The model is asked for 512 bytes; `accepted` is the longest line kept without a retry (the profile's summary size tolerance). */
export function createCompressor(chat: Chat, choice: () => ModelChoice,
  onUsage: (message: AssistantMsg) => void = () => {}, accepted = () => DEFAULT_SETTINGS.summaryAcceptBytes,
  retryDelays?: readonly number[], meter?: Meter): Compressor {
  const gate = primeFirst();
  return async (input, signal) => {
    const ticket = meter?.start('cmp');
    try {
      const selected = choice();
      const model = chat.find(selected.provider, selected.model);
      if (!model) throw new Error(`Compactor model unavailable: ${selected.provider}/${selected.model}. Use /infinite-chat model.`);
      const baseThinking = reasoningFor(chat, model, selected.thinking);
      let thinking = baseThinking;
      const step = `${input.historical ? IMPORT_GUIDANCE + '\n\n' : ''}${compaction(input)}`;
      // OpenAI joins text blocks with nothing between them, so the task starts its own paragraph after the view.
      const messages: Msg[] = [{ role: 'user', content: [{ type: 'text', text: input.context }, { type: 'text', text: `\n\n${step}` }], timestamp: Date.now() }];
      const view = splitView(input.context);
      const prefix = model.api === 'anthropic-messages' && view.length > 1 ? `${model.provider}/${model.id}/${baseThinking ?? 'off'}\n${view.slice(0, -1).join('')}` : undefined;
      const tries: string[] = [];
      let hinted = false;
      let attempt = 0; // the try `ask` is on, shown on the status line
      const ask = async () => {
        if (prefix) ticket?.at({ kind: 'warming' });
        const warmed = prefix ? await gate(prefix, signal) : () => {};
        try {
          ticket?.restart({ kind: 'streaming', n: attempt + 1, of: 5, thinking: thinking ?? undefined });
          const stream = chat.streamSimple(model, { systemPrompt: COMPACT, messages }, {
            // A shared session id is the OpenAI prompt-cache key; SSE because over a websocket Codex would chain unrelated parallel calls on one cached connection.
            sessionId: 'infinite-chat-compactor', transport: 'sse',
            reasoning: thinking, signal, cacheRetention: 'short',
            onPayload: payload => model.api === 'anthropic-messages' ? cachePayload(payload, { end: false }) : payload,
          });
          // The cache entry is usable once the model starts answering. The stream is read to its end so the ticket counts the output.
          let primed = false;
          for await (const event of stream) {
            if (!primed && event.type !== 'start') { primed = true; warmed(event.type !== 'error'); }
            tap(ticket, event);
          }
          return await stream.result();
        } finally { warmed(false); }
      };
      const answer = () => retryTransient(chat, ask, onUsage, retryDelays, signal, undefined, ticket);
      for (; attempt < 5; attempt++) {
        const reply = await answer();
        // A stop reason means the model answered: a refusal or a content filter, which asking again repeats.
        // A provider's own 'error' stop (Mistral) is a failure on its side, not an answer: a plain error, tried again later.
        if (reply.stopReason === 'error' && reply.rawStopReason !== undefined && reply.rawStopReason !== 'error' && !chat.retryable(reply))
          throw new Refused(reply.errorMessage ?? `Compactor stopped: ${reply.rawStopReason}`);
        if (reply.stopReason === 'error' || reply.stopReason === 'aborted') throw new Error(reply.errorMessage ?? `Compactor ${reply.stopReason}`);
        // A reply cut off at the token limit, or one that calls a tool, is no summary: ask again, but not the same
        // way — a wall of reasoning cut at `length` repeats forever unchanged. The hint stays once it is in, so
        // every later try (also after a tooLong exchange) reads it; only the effort keeps stepping down.
        if (reply.stopReason === 'length' || reply.content.some(c => c.type === 'toolCall')) {
          thinking = thinking ? reasoningFor(chat, model, STEP_DOWN[thinking] ?? thinking) : undefined;
          if (!hinted) { hinted = true; messages.push({ role: 'user', content: LENGTH_HINT, timestamp: Date.now() }); }
          continue;
        }
        // The compactions' view shows each line under its id+n| head, which a line can copy.
        const line = reply.content.filter(c => c.type === 'text').map(c => c.text).join('').trim().replace(/^\d+\+\d+\|\s*/, '');
        if (!line) throw new Refused('Compactor returned no text.');
        tries.push(line);
        // A merge of two short lines can come back nearly as big as both, so a line must also shrink what it replaces.
        if (bytes(line) <= accepted() && bytes(line) < bytes(input.source)) break;
        messages.push(reply);
        messages.push({ role: 'user', content: tooLong(bytes(line), cut(line)), timestamp: Date.now() });
      }
      if (!tries.length) throw new Refused('Compactor returned no whole line in 5 tries.');
      return tries.reduce((a, b) => bytes(a) <= bytes(b) ? a : b);
    } finally { ticket?.end(); }
  };
}
