/** Core's message vocabulary and dsh's, through the one file that crosses between them. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AssistantMessage, ContentBlock, ToolResultMessage, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Msg } from '../src/types.ts'
import { coreAssistant, coreBlocks, coreToolResult, coreUsage, requestMessages, textOf } from '../src/dsh/messages.ts'

const text = (value: string): ContentBlock => ({ type: 'text', text: value })
/** dsh brands a tool-call id; a fixture only has to name one. */
const call = (id: string, name: string, args: string) => ({ type: 'tool-call', id, name, arguments: args } as unknown as ContentBlock)

test('dsh blocks keep their text, turn thinking into core thinking, and parse tool arguments', () => {
  const blocks = coreBlocks([
    text('hello'),
    { type: 'reasoning', text: 'because' },
    call('call-1', 'zoom', '{"id":0,"n":2}'),
    { type: 'image', attachment: 'ref' } as unknown as ContentBlock,
  ])
  assert.deepEqual(blocks, [
    { type: 'text', text: 'hello' },
    { type: 'thinking', thinking: 'because' },
    { type: 'toolCall', id: 'call-1', name: 'zoom', arguments: { id: 0, n: 2 } },
  ])
})

test('an unparseable tool argument stays a string rather than failing the log', () => {
  const [block] = coreBlocks([call('c', 'x', 'not json')])
  assert.deepEqual(block, { type: 'toolCall', id: 'c', name: 'x', arguments: 'not json' })
})

test('usage keeps dsh billing separate: cached input is counted, money is zero', () => {
  const usage = coreUsage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 5, totalTokens: 1025 })
  assert.deepEqual(usage, {
    input: 100, output: 20, cacheRead: 900, cacheWrite: 5, totalTokens: 1025,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  })
  assert.equal(coreUsage(undefined).totalTokens, 0)
})

test('a dsh message becomes the core message the logger and the ledger read', () => {
  const user = { role: 'user', content: [text('what')] } as unknown as UserMessage
  const assistant = {
    role: 'assistant', content: [text('answer')], source: { kind: 'model', provider: 'magpie', model: 'glm' },
  } as unknown as AssistantMessage
  assert.deepEqual(coreAssistant(assistant, 1_700_000_000_000, { usage: { inputTokens: 1, outputTokens: 2 } }), {
    role: 'assistant', content: [{ type: 'text', text: 'answer' }], api: 'dsh', provider: 'magpie', model: 'glm',
    usage: {
      input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop', timestamp: 1_700_000_000_000,
  })
  assert.equal(textOf(user.content), 'what')
})

test("a one-shot request keeps the arguments as the JSON string providers expect", () => {
  const messages: Msg[] = [
    { role: 'user', content: 'ask', timestamp: 0 },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'call-9', name: 'date', arguments: { id: 3 } }],
      api: 'dsh', provider: 'magpie', model: 'glm', usage: coreUsage(undefined), stopReason: 'toolUse', timestamp: 0 },
    { role: 'toolResult', toolCallId: 'call-9', toolName: 'date', content: [{ type: 'text', text: 'Monday' }], timestamp: 0 },
  ]
  const request = requestMessages(messages)
  assert.deepEqual(request.map(m => m.role), ['user', 'assistant', 'tool'])
  const call = request[1]!.content[0]!
  assert.equal(call.type, 'tool-call')
  assert.equal(call.type === 'tool-call' ? call.arguments : '', '{"id":3}')
  const result = request[2] as ToolResultMessage
  assert.equal(result.toolCallId, 'call-9')
  assert.equal(result.isError, false)
})

test('a tool result keeps its failure flag, which the view then shows as an error line', () => {
  const message = { role: 'tool', content: [text('boom')], toolCallId: 'call-2', isError: true } as unknown as ToolResultMessage
  assert.deepEqual(coreToolResult(message, 'bash', 5), {
    role: 'toolResult', toolCallId: 'call-2', toolName: 'bash',
    content: [{ type: 'text', text: 'boom' }], isError: true, timestamp: 5,
  })
})