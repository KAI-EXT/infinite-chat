/** The view's surface rules, on a fake session that enforces what dsh's surface enforces: a replacement range must
 * cover live nodes, and must cite every node it shadows. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Session } from '@deepseek-ai/dsh-session'
import { findView, foldBoundary, lastInput, projectView, tailBytes } from '../src/dsh/view.ts'

type SurfaceOp = 'append' | { op: 'replace'; startSeq: number; endSeq: number }
interface Intent { surfaceOp: SurfaceOp; sourceEventSeqs?: number[] }

class FakeSession {
  readonly surface = { nodes: [] as number[] }
  readonly ops: string[] = []
  private readonly events = new Map<number, { type: string; data: unknown }>()
  private seq = 0

  /** A node the loop appends: a system prompt, a user message, an assistant reply, a tool result. */
  push(type: string, data: unknown) {
    const seq = this.seq++
    this.events.set(seq, { type, data })
    this.surface.nodes.push(seq)
    this.ops.push(`${type} ${typeof data === 'string' ? data : ''}`.trim())
    return seq
  }

  eventAt(seq: number) { return this.events.get(seq) }

  append(type: string, data: unknown, intent?: Intent) {
    const seq = this.seq++
    this.events.set(seq, { type, data })
    const op = intent?.surfaceOp
    if (op === undefined || op === 'append') this.surface.nodes.push(seq)
    else {
      const start = this.surface.nodes.indexOf(Number(op.startSeq))
      const end = this.surface.nodes.indexOf(Number(op.endSeq))
      assert.ok(start >= 0 && end >= start, 'a replacement range must cover live surface nodes')
      const shadowed = this.surface.nodes.slice(start, end + 1)
      assert.deepEqual([...(intent?.sourceEventSeqs ?? [])].map(Number), shadowed, 'every shadowed node is cited')
      this.surface.nodes.splice(start, end - start + 1, seq)
    }
    this.ops.push(op === undefined || op === 'append' ? `${type} append` : `${type} replace ${op.startSeq}..${op.endSeq}`)
    return { seq }
  }

  asSession() { return this as unknown as Session }
}

const text = (value: string) => [{ type: 'text', text: value }]
const user = (value: string) => ({ role: 'user', content: text(value), source: { kind: 'user' } })
const reply = (value: string) => ({ message: { role: 'assistant', content: text(value), source: { kind: 'model' } } })
const viewOf = (lines: string) => user(`<chat>\n${lines}\n</chat>`)

/** `[system][user][assistant]`: one exchange, no view yet. */
function exchange(session: FakeSession) {
  session.push('system/message', { role: 'system', content: [] })
  session.push('user/message', user('first'))
  session.push('assistant/message', reply('one'))
}

test('the first view lands under the system prompt, folding the history it covers', () => {
  const session = new FakeSession()
  session.push('system/message', { role: 'system', content: [] })
  session.push('user/message', user('first'))
  session.push('user/message', user('<system-reminder>runtime'))
  session.push('assistant/message', reply('one'))
  projectView(session.asSession(), '<chat>\n0+1|user: first\n</chat>', 3)
  const nodes = session.surface.nodes
  assert.equal(nodes.length, 3, 'system, the view, and the kept reply')
  assert.equal(findView(session.asSession())?.index, 1, 'the view sits right under the system prompt')
  const [block] = (session.eventAt(nodes[1]!) as unknown as { data: { content: { text: string }[] } }).data.content
  assert.match(block!.text, /^<chat>/, 'the node is the view')
})

test('with nothing to fold the first view appends, adding no history to the request', () => {
  const session = new FakeSession()
  session.push('system/message', { role: 'system', content: [] })
  projectView(session.asSession(), '<chat>\n0+1|user: first\n</chat>', 1)
  assert.equal(session.surface.nodes.length, 2)
  assert.equal(findView(session.asSession())?.index, 1)
  assert.match(session.ops.at(-1)!, /append$/)
})

test('the same text is a single-node rewrite; a fold shadows the tail it now summarizes', () => {
  const session = new FakeSession()
  session.push('system/message', { role: 'system', content: [] })
  projectView(session.asSession(), '<chat>\n0+1|user: first\n</chat>', 1)
  const seq = findView(session.asSession())!.seq
  session.push('user/message', user('second'))
  session.push('assistant/message', reply('two'))
  // Through the node before the kept tail: only the view itself is shadowed.
  projectView(session.asSession(), '<chat>\n0+1|user: first\n</chat>', 2)
  assert.match(session.ops.at(-1)!, new RegExp(`user/message replace ${seq}\\.\\.${seq}$`), 'a rewrite covers the view alone')
  // Through everything: the exchange after it is folded in too.
  projectView(session.asSession(), '<chat>\n0+1|user: first\n1+1|user: second\n</chat>', 4)
  const last = session.ops.at(-1)!
  assert.match(last, /user\/message replace \d+\.\.\d+$/)
  assert.equal(session.surface.nodes.length, 2, 'the fold leaves the system prompt and one view')
  assert.equal(findView(session.asSession())?.index, 1)
})

test('the last real user message is kept verbatim, and the view itself is never mistaken for one', () => {
  const session = new FakeSession()
  session.push('system/message', { role: 'system', content: [] })
  projectView(session.asSession(), '<chat>\n0+1|user: first\n</chat>', 1)
  session.push('assistant/message', reply('one'))
  session.push('user/message', user('second'))
  // dsh keeps talking in the user role after the person does; the fold must not treat that as the last instruction.
  session.push('user/message', { role: 'user', content: text('<system-reminder>runtime'), source: { kind: 'runtime-context' } })
  const at = lastInput(session.asSession())
  assert.equal(at, 3, 'the view and the injected reminder are both skipped')
  const tail = tailBytes(session.asSession())
  assert.ok(tail > 0, 'the kept tail has a size')
  assert.ok(tailBytes(session.asSession()) < 1000)
})

test('the fold boundary keeps the last exchange, shrinks it when it is over budget, and keeps none at zero', () => {
  const session = new FakeSession()
  session.push('system/message', { role: 'system', content: [] })
  session.push('user/message', user('first'))
  session.push('assistant/message', reply('one'))
  session.push('user/message', user('second'))
  session.push('assistant/message', reply('two'))
  session.push('tool/result', { message: { role: 'tool', content: text('x'.repeat(4_000)), toolCallId: 't', isError: false } })
  session.push('assistant/message', reply('three'))
  const asSession = session.asSession()
  assert.equal(foldBoundary(asSession, 16_000), 3, 'the last exchange starts at its user message')
  assert.equal(foldBoundary(asSession, 1_000), 5, 'an oversized exchange falls back to its last two nodes')
  assert.equal(foldBoundary(asSession, 0), 7, 'zero keeps nothing but the turn')
})