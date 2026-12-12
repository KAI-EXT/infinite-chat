/** dsh's message vocabulary on one side, core's on the other. dsh messages are read into core (logging, the
 * compactor's input) and core messages go back only for a one-shot call, so this file is the whole crossing.
 * See docs/PORTING-TO-DSH.md §4.1. */
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, RequestMessage, TokenUsage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { AssistantMessage, ToolResultMessage, UserMessage } from '@deepseek-ai/dsh-llm'
import type { AssistantMsg, Block, Content, Msg, ToolResultMsg, Usage, UserMsg } from '../types.ts'

const EMPTY: Usage = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

/** dsh bills tokens, not money: `cost` stays zero and the usage ledger shows counts. */
export function coreUsage(usage: TokenUsage | undefined): Usage {
  if (!usage) return EMPTY
  const billed = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  return {
    input: usage.inputTokens, output: usage.outputTokens,
    cacheRead: usage.cacheReadTokens ?? 0, cacheWrite: usage.cacheWriteTokens ?? 0,
    totalTokens: usage.totalTokens ?? billed + usage.outputTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

/** The text of a message, for logging and previews; thinking is left out, as pi's own transcript does. */
export function textOf(content: readonly ContentBlock[]): string {
  return content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

/** dsh content blocks as core blocks. An image is a reference dsh's attachment service owns, so it is dropped:
 * core logs text, and the view's images come back through `zoom` from the harness's own store. */
export function coreBlocks(content: readonly ContentBlock[]): Block[] {
  const blocks: Block[] = []
  for (const block of content) {
    if (block.type === 'text') blocks.push({ type: 'text', text: block.text })
    else if (block.type === 'reasoning') blocks.push({ type: 'thinking', thinking: block.text })
    else if (block.type === 'tool-call') blocks.push({ type: 'toolCall', id: block.id, name: block.name, arguments: parse(block.arguments) })
  }
  return blocks
}

function parse(argumentsText: string): unknown {
  try { return JSON.parse(argumentsText) } catch { return argumentsText }
}

export function coreUser(message: UserMessage, timestamp: number): UserMsg {
  return { role: 'user', content: coreBlocks(message.content), timestamp }
}

export function coreAssistant(message: AssistantMessage, timestamp: number, extra: {
  stopReason?: string; usage?: TokenUsage; errorMessage?: string
}): AssistantMsg {
  return {
    role: 'assistant', content: coreBlocks(message.content),
    api: 'dsh', provider: message.source.provider, model: message.source.model,
    usage: coreUsage(extra.usage), stopReason: extra.stopReason ?? 'stop',
    ...(extra.errorMessage === undefined ? {} : { errorMessage: extra.errorMessage }),
    timestamp,
  }
}

export function coreToolResult(message: ToolResultMessage, toolName: string, timestamp: number): ToolResultMsg {
  return {
    role: 'toolResult', toolCallId: message.toolCallId, toolName,
    content: coreBlocks(message.content), isError: message.isError, timestamp,
  }
}

/** Core messages as the request one one-shot call sends. A tool result needs its call's id, which core keeps. */
export function requestMessages(messages: readonly Msg[]): RequestMessage[] {
  const out: RequestMessage[] = []
  for (const message of messages) {
    if (message.role === 'user') out.push({ role: 'user', content: blocksOf(message.content) })
    else if (message.role === 'assistant')
      out.push(createAssistantMessage({ content: blocksOf(message.content), source: { provider: message.provider, model: message.model } }))
    else if (message.role === 'toolResult')
      out.push(createToolResultMessage({
        callId: brandString<ToolCallId>(message.toolCallId), content: blocksOf(message.content), isError: message.isError === true,
      }))
  }
  return out
}

function blocksOf(content: Content): ContentBlock[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return content.flatMap((block): ContentBlock[] => {
    if (block.type === 'text') return [{ type: 'text', text: block.text }]
    if (block.type === 'thinking') return [{ type: 'reasoning', text: block.thinking }]
    if (block.type === 'toolCall')
      return [{ type: 'tool-call', id: brandString<ToolCallId>(block.id), name: block.name, arguments: JSON.stringify(block.arguments ?? {}) }]
    return []
  })
}