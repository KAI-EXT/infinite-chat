import { clampThinkingLevel, isRetryableAssistantError, type Api, type AssistantMessage, type Context, type Model, type StreamOptions } from '@earendil-works/pi-ai';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import type { Chat, ChatContext, ChatModel, ChatOptions, ChatStream } from './chat.ts';

/** Pi's side of core's `Chat` port: Pi's model registry, its clamped thinking levels and its transient-error
 * classifier. The casts are the port boundary — core names a subset of Pi's model and request fields, so what it
 * hands back is already the shape Pi's signatures take. See docs/PORTING-TO-DSH.md §4.1. */
export const piChat = (registry: ModelRegistry): Chat => {
  const model = (m: ChatModel) => m as unknown as Model<Api>;
  return {
    find: (provider, name) => registry.find(provider as never, name) as ChatModel | undefined,
    streamSimple: (m, context: ChatContext, options: ChatOptions) =>
      registry.streamSimple(model(m), context as unknown as Context, options as unknown as StreamOptions) as ChatStream,
    clamp: (m, level) => clampThinkingLevel(model(m), level),
    retryable: reply => isRetryableAssistantError(reply as unknown as AssistantMessage),
  };
};
