/** The view's one surface node. dsh shows a dynamic context by appending a user snapshot whenever it changes
 * (`runtime-context.ts` `RuntimeContextProjection`), which is fine for a few hundred bytes of working directory and
 * ruinous for a 128 KB memory view: every change would add a copy. Our node is rewritten in place instead — the
 * mechanism `dsh-compaction-basic` uses for its checkpoint — and the range it shadows is the history the view has
 * already summarized. See docs/PORTING-TO-DSH.md §5.1. */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import { isView } from '../memory.ts'

export interface ViewNode { seq: SessionSeq; index: number; text: string }

/** The live view node, if the session already has one: the last surface user message carrying the view frame. */
export function findView(session: Session): ViewNode | undefined {
  const nodes = session.surface.nodes
  for (let at = nodes.length - 1; at >= 0; at--) {
    const event = session.eventAt(nodes[at]!)
    if (event?.type !== 'user/message' || event.data.content.length !== 1) continue
    const [block] = event.data.content
    if (block?.type !== 'text' || !isView(block.text)) continue
    return { seq: nodes[at]!, index: at, text: block.text }
  }
  return undefined
}

/** The surface index of the last thing the person said: the exchange kept verbatim under the view. dsh speaks in the
 * user role too — runtime reminders, the skill catalog, our own view — and none of those is an instruction to keep. */
export function lastInput(session: Session): number | undefined {
  const nodes = session.surface.nodes
  for (let at = nodes.length - 1; at >= 0; at--) {
    const event = session.eventAt(nodes[at]!)
    if (event?.type !== 'user/message' || event.data.source.kind !== 'user') continue
    const [block] = event.data.content
    if (event.data.content.length === 1 && block?.type === 'text' && isView(block.text)) continue
    return at
  }
  return undefined
}

/** Where a fold stops: the last real user message and everything after it stays verbatim, unless that tail is
 * bigger than the keeper budget — then only the last two nodes do. A budget of 0 keeps nothing but the turn. */
export function foldBoundary(session: Session, keeperBytes: number): number {
  const nodes = session.surface.nodes
  if (keeperBytes <= 0) return nodes.length
  const last = lastInput(session)
  if (last === undefined) return nodes.length
  if (nodesBytes(session, last) > keeperBytes) return Math.max(last, nodes.length - 2)
  return last
}

/** Bytes of the nodes after the view: the verbatim history a turn is carrying. */
export function tailBytes(session: Session): number {
  return nodesBytes(session, (findView(session)?.index ?? 0) + 1)
}

/** Bytes of the surface nodes from `start` on: what dsh would send verbatim under the view. */
export function nodesBytes(session: Session, start: number): number {
  const nodes = session.surface.nodes
  let bytes = 0
  for (let at = start; at < nodes.length; at++) bytes += textBytes(session, nodes[at]!)
  return bytes
}

function textBytes(session: Session, seq: SessionSeq): number {
  const event = session.eventAt(seq)
  if (event === undefined) return 0
  if (event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'tool/result') {
    const message = event.type === 'assistant/message' || event.type === 'tool/result' ? event.data.message : event.data
    let bytes = 0
    for (const block of message.content) {
      if (block.type === 'text' || block.type === 'reasoning') bytes += Buffer.byteLength(block.text, 'utf8')
      else if (block.type === 'tool-call') bytes += Buffer.byteLength(block.arguments, 'utf8')
    }
    return bytes
  }
  return 0
}

/** Write the view, shadowing the nodes it now summarizes. `through` is an exclusive surface index: nodes
 * `[view.index, through)` are replaced by the new text, so the caller keeps a raw tail by passing its first index.
 * Every shadowed node is cited, as dsh's surface requires.
 *
 * The first write lands under the system prompt when there is history to fold, so the view never strands the
 * messages a resumed session already had; with nothing to fold it appends, which strands at most the one exchange
 * that was already there. Node 0 is the system prompt and is never touched. */
export function projectView(session: Session, text: string, through: number): ViewNode | undefined {
  const message = () => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  const nodes = session.surface.nodes
  const view = findView(session)
  const keep = Math.min(Math.max(through, 1), nodes.length)
  if (view === undefined) {
    if (keep > 1) {
      const event = session.append('user/message', message(), {
        surfaceOp: { op: 'replace', startSeq: nodes[1]!, endSeq: nodes[keep - 1]! },
        sourceEventSeqs: nodes.slice(1, keep),
      })
      return { seq: event.seq, index: 1, text }
    }
    const event = session.append('user/message', message(), { surfaceOp: 'append' })
    return { seq: event.seq, index: nodes.length, text }
  }
  const last = Math.min(Math.max(through - 1, view.index), nodes.length - 1)
  const startSeq = nodes[view.index]!
  const endSeq = nodes[last]!
  const event = session.append('user/message', message(), {
    surfaceOp: { op: 'replace', startSeq, endSeq },
    sourceEventSeqs: nodes.slice(view.index, last + 1),
  })
  return { seq: event.seq, index: view.index, text }
}