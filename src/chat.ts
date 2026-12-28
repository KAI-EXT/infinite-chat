import type { AssistantMsg, Msg, ThinkingLevel } from './types.ts';

/** The model a call runs on: the fields core reads of the harness's model record. */
export interface ChatModel {
  provider: string; id: string; api: string;
  maxTokens: number; contextWindow: number;
}

/** A streamed reply. Iterating it yields the provider's events — the compactor waits for the first one, which
 * proves the cached prefix is readable — and `result()` is the finished message. A delta carries its text. */
export interface ChatStream extends AsyncIterable<{ type: string; delta?: string }> {
  result(): Promise<AssistantMsg>;
}

export interface ChatContext { systemPrompt: string; messages: Msg[] }

/** What a call asks for. The names are pi's; another harness's adapter maps them onto its own options. */
export interface ChatOptions {
  sessionId?: string;
  /** SSE, because over a websocket unrelated parallel calls would chain on one cached connection. */
  transport?: 'sse';
  reasoning?: ThinkingLevel;
  maxTokens?: number;
  /** `short`: the prompt cache entry lives minutes, as a background call's does. */
  cacheRetention?: 'short';
  signal?: AbortSignal;
  /** Last chance to edit the request body; the compactor marks the cached prefix here. */
  onPayload?: (payload: unknown) => unknown;
}

/** The harness's chat facilities, as core uses them: the one place core names a model and asks it something.
 * `pi-chat.ts` is pi's side of this; the dsh plugin writes its own. */
export interface Chat {
  find(provider: string, model: string): ChatModel | undefined;
  streamSimple(model: ChatModel, context: ChatContext, options: ChatOptions): ChatStream;
  /** A level the model can't take steps to the nearest one it can (pi's `clampThinkingLevel`). */
  clamp(model: ChatModel, level: ThinkingLevel): ThinkingLevel;
  /** Whether a failed reply looks transient, so asking it again is worth a wait (pi's `isRetryableAssistantError`). */
  retryable(reply: AssistantMsg): boolean;
}

/** The level to send: `off` is sent as no level at all, the way Pi's own sessions clamp it. */
export function reasoningFor(chat: Chat, model: ChatModel, level: ThinkingLevel) {
  const thinking = chat.clamp(model, level);
  return thinking === 'off' ? undefined : thinking;
}
