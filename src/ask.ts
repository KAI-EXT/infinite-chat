import { reasoningFor, type Chat } from './chat.ts';
import { retryTransient } from './compactor.ts';
import type { AssistantMsg, ModelChoice, Msg } from './types.ts';
import { ASK } from './prompts.ts';
import { through, type Meter } from './activity.ts';

/** One archive question: the profile's compactor model (cheap, already configured) reads the whole range
 * and answers, so the archive never enters the asking agent's context. It rides the compactor's session id
 * (one gateway binding for both background roles) and SSE as in the compactor; Pi's own cache marks cover the rest. */
export async function answer(chat: Chat, choice: () => ModelChoice, archive: string,
  question: string, onUsage: (message: AssistantMsg) => void = () => {}, signal?: AbortSignal, meter?: Meter) {
  const ticket = meter?.start('ask');
  try {
  const selected = choice();
  const model = chat.find(selected.provider, selected.model);
  if (!model) throw new Error(`Ask model unavailable: ${selected.provider}/${selected.model}. Use /infinite-chat model.`);
  const thinking = reasoningFor(chat, model, selected.thinking);
  const messages: Msg[] = [{ role: 'user', content: [
    { type: 'text', text: `<archive>\n${archive}\n</archive>` },
    // OpenAI joins text blocks with nothing between them, so the question starts its own paragraph.
    { type: 'text', text: `\n\n${question}` },
  ], timestamp: Date.now() }];
  const reply = await retryTransient(chat, async () => {
    ticket?.restart();
    const stream = chat.streamSimple(model, { systemPrompt: ASK, messages }, {
      sessionId: 'infinite-chat-compactor', transport: 'sse', reasoning: thinking, signal, cacheRetention: 'short',
    });
    await through(stream, ticket);
    return stream.result();
  }, onUsage, undefined, signal, undefined, ticket);
  if (reply.stopReason === 'error' || reply.stopReason === 'aborted') throw new Error(reply.errorMessage ?? `Ask model ${reply.stopReason}.`);
  if (reply.stopReason === 'length') throw new Error('The answer hit the model\'s token limit; ask a narrower question.');
  const text = reply.content.filter(c => c.type === 'text').map(c => c.text).join('').trim();
  if (!text) throw new Error('The ask model returned no text.');
  return text;
  } finally { ticket?.end(); }
}
