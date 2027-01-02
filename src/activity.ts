import { bi, t, type Lang } from './i18n.ts';
import type { Block } from './types.ts';

/** What one thing at work is doing now. The activity line shows it, so a turn that seems stuck says where it waits:
 * a model streaming, a tool running, a 429 backoff, a compressor waiting for its cache, the main agent waiting
 * for its summaries, or a taskflow run describing itself. Core only records; the activity line (src/index.ts) renders. */
export type Phase =
  /** A model request in flight; `n` of `of` at `thinking` says which try of a compressor's it is. */
  | { kind: 'streaming'; n?: number; of?: number; thinking?: string }
  /** Waiting before asking again after a failure. `rate`: the gateway's slots were full (429). `ms` is the whole wait. */
  | { kind: 'backoff'; ms: number; rate: boolean }
  /** A compressor waiting for another call's primer, which makes its cached prefix readable. */
  | { kind: 'warming' }
  /** A tool running, named. */
  | { kind: 'tool'; name: string }
  /** Between two steps: nothing asked, nothing running. */
  | { kind: 'idle' }
  /** The main agent waiting for its summaries before it asks anything; `detail` says what is still owed. */
  | { kind: 'waiting'; detail?: () => string }
  /** Something that says what it is doing itself: `text` follows its name on the line. */
  | { kind: 'report'; text: () => string };

export const STREAMING: Phase = { kind: 'streaming' };
export const IDLE: Phase = { kind: 'idle' };
const same = (a: Phase, b: Phase) => a.kind === b.kind
  && (a.kind !== 'tool' || a.name === (b as { name: string }).name)
  && (a.kind !== 'streaming' || a.n === (b as { n?: number }).n);

/** A rate is estimated tokens over this span. */
const WINDOW = 2_000;
/** No delta for this long while a request is in flight: the line says so, which is what a stalled stream looks like. */
export const STALE = 5_000;

/** A rough token count of streamed text: one per CJK character, one per four others, as pi-token-speed estimates. */
export function estimate(text: string): number {
  let wide = 0, other = 0;
  for (const ch of text) /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(ch) ? wide++ : other++;
  return wide + other / 4;
}

/** `45s`, `1m40s`, `12m`, `1h05m`, in the interface language. */
export function elapsed(ms: number, lang: Lang): string {
  const s = Math.max(0, Math.round(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = s % 60;
  if (lang === 'zh') return h ? `${h}小时${m ? `${String(m).padStart(2, '0')}分` : ''}` : m ? `${m}分${sec ? `${String(sec).padStart(2, '0')}秒` : ''}` : `${sec}秒`;
  return h ? `${h}h${String(m).padStart(2, '0')}m` : m ? `${m}m${sec ? `${String(sec).padStart(2, '0')}s` : ''}` : `${sec}s`;
}
const compact = (n: number) => n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${Math.round(n / 100) / 10}k` : `${Math.round(n)}`;

export type Output = 'reasoning' | 'text' | 'tool';

/** One thing at work. Producers move it between phases and count streamed text; `end()` takes it off the line. */
export class Ticket {
  ended = false;
  phase: Phase;
  phaseSince: number;
  reasoning = 0;
  text = 0;
  tool = 0;
  firstAt?: number;
  lastAt?: number;
  /** `[at, tokens]` of the deltas inside the rate window, oldest first. */
  private readonly deltas: [number, number][] = [];

  constructor(readonly who: string, readonly since: number, phase: Phase, private readonly leave: () => void) { this.phase = phase; this.phaseSince = since; }
  /** Moves to a phase; the same phase again keeps its start time. */
  at(phase: Phase, now = Date.now()) {
    if (this.ended || same(this.phase, phase)) return;
    this.phase = phase; this.phaseSince = now;
  }
  /** Counts text that just streamed out. */
  count(kind: Output, text: string, now = Date.now()) {
    if (this.ended || !text) return;
    this[kind] += text.length;
    this.deltas.push([now, estimate(text)]);
    // A long stream keeps its last few seconds only; the window never reaches further back.
    if (this.deltas.length > 512) this.deltas.splice(0, 256);
    this.firstAt ??= now; this.lastAt = now;
  }
  /** Estimated tokens per second over the last window; undefined with nothing streamed in it. */
  rate(now = Date.now()): number | undefined {
    let sum = 0;
    for (let at = this.deltas.length - 1; at >= 0 && this.deltas[at]![0] >= now - WINDOW; at--) sum += this.deltas[at]![1];
    return sum ? sum * 1000 / WINDOW : undefined;
  }
  /** A phase change back to streaming forgets the counts, so a retry is not shown with its predecessor's text. */
  restart(phase: Phase = STREAMING, now = Date.now()) {
    this.at(phase, now);
    this.reasoning = this.text = this.tool = 0; this.firstAt = this.lastAt = undefined; this.deltas.length = 0;
  }
  end() { if (!this.ended) { this.ended = true; this.leave(); } }
}

/** Counts a streamed event's text as output. pi names its deltas `text_delta`, `thinking_delta`, `toolcall_delta`;
 * dsh's stream yields `text-delta`, `reasoning-delta`, `tool-call-delta`; both carry the text in `delta`. */
export function tap(ticket: Ticket | undefined, event: { type: string; delta?: string }, now = Date.now()) {
  if (!ticket || typeof event.delta !== 'string') return;
  if (event.type === 'text_delta' || event.type === 'text-delta') ticket.count('text', event.delta, now);
  else if (event.type === 'thinking_delta' || event.type === 'reasoning-delta') ticket.count('reasoning', event.delta, now);
  else if (event.type === 'toolcall_delta' || event.type === 'tool-call-delta') ticket.count('tool', event.delta, now);
}

/** Reads a harness's growing partial assistant message (`message_update`), counting what each block gained since
 * the last read. Tool call arguments are objects there, so only text and thinking are counted. */
export class Tally {
  private readonly seen: number[] = [];
  constructor(private readonly ticket: Ticket | undefined) {}
  read(message: { content: readonly Block[] }, now = Date.now()) {
    const ticket = this.ticket;
    if (!ticket) return;
    message.content.forEach((block, at) => {
      const text = block.type === 'text' ? block.text : block.type === 'thinking' ? block.thinking : undefined;
      if (text === undefined) return;
      const from = this.seen[at] ?? 0;
      ticket.count(block.type === 'text' ? 'text' : 'reasoning', text.slice(from), now);
      this.seen[at] = text.length;
    });
  }
  /** The next message starts over. */
  reset() { this.seen.length = 0; }
}

/** The things at work now, for the activity line. */
export class Meter {
  private readonly tickets = new Set<Ticket>();
  private readonly listeners = new Set<() => void>();
  /** Something at work from `now` on, named `who` on the line. */
  start(who: string, phase: Phase = IDLE, now = Date.now()): Ticket {
    const ticket = new Ticket(who, now, phase, () => { this.tickets.delete(ticket); this.changed(); });
    this.tickets.add(ticket);
    this.changed();
    return ticket;
  }
  get live(): readonly Ticket[] { return [...this.tickets]; }
  /** Called whenever something starts or stops being at work: the last render of a ticket would otherwise stay on the line. */
  onChange(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private changed() { for (const listener of this.listeners) listener(); }
}

/** Reads a stream to its end, counting what came, and returns the finished message. */
export async function through(stream: AsyncIterable<{ type: string; delta?: string }>, ticket: Ticket | undefined): Promise<void> {
  for await (const event of stream) tap(ticket, event);
}

const ORDER = ['main', 'sub', 'tf', 'cmp', 'ask', 'handoff'];
const group = (who: string) => ORDER.find(name => who === name || who.startsWith(`${name} `)) ?? '';

function line(ticket: Ticket, now: number, lang: Lang, count: number): string {
  const parts = [count > 1 ? `${ticket.who}×${count}` : ticket.who];
  const age = now - ticket.since, held = now - ticket.phaseSince, p = ticket.phase;
  switch (p.kind) {
    case 'streaming': {
      if (p.n !== undefined) parts.push(t(lang, bi('try {0}{1}', '第 {0}{1} 试'), p.n, p.of ? `/${p.of}` : ''));
      if (p.thinking) parts.push(p.thinking);
      parts.push(elapsed(age, lang));
      if (ticket.firstAt === undefined) {
        // Asked, and nothing back yet: the gateway has not answered at all.
        if (age >= STALE) parts.push(t(lang, bi('no output yet {0}', '尚无输出 {0}'), elapsed(age, lang)));
      } else {
        parts.push(t(lang, bi('think {0} text {1}', '思考 {0} 正文 {1}'), compact(ticket.reasoning), compact(ticket.text)));
        const rate = ticket.rate(now);
        if (rate !== undefined && rate >= 1) parts.push(`${Math.round(rate)} tok/s`);
        if (ticket.lastAt !== undefined && now - ticket.lastAt >= STALE) parts.push(t(lang, bi('silent {0}', '{0}无输出'), elapsed(now - ticket.lastAt, lang)));
      }
      break;
    }
    case 'backoff':
      parts.push(p.rate ? t(lang, bi('429 backoff {0}', '429 退避 {0}'), elapsed(Math.max(0, p.ms - held), lang))
        : t(lang, bi('retry in {0}', '{0}后重试'), elapsed(Math.max(0, p.ms - held), lang)));
      break;
    case 'warming': parts.push(t(lang, bi('cache {0}', '等缓存 {0}'), elapsed(held, lang))); break;
    case 'tool': parts.push(`${p.name} ${elapsed(held, lang)}`); break;
    case 'idle': parts.push(`… ${elapsed(held, lang)}`); break;
    case 'waiting': parts.push(t(lang, bi('waiting summaries {0}', '等摘要 {0}'), elapsed(age, lang)), ...(p.detail ? [p.detail()] : [])); break;
    case 'report': parts.push(p.text()); break;
  }
  return parts.join(' · ');
}

/** The things at work, one segment each: the main agent first, then its subagents, then taskflow runs, then the
 * background callers, each with what it is doing and for how long; several of one kind show as `cmp×3` with the
 * oldest's phase. Empty when nothing is at work. */
export function activitySegments(meter: Meter, now = Date.now(), lang: Lang = 'en'): string[] {
  const rank = (who: string) => ORDER.indexOf(group(who));
  const tickets = meter.live.filter(ticket => !ticket.ended).sort((a, b) => rank(a.who) - rank(b.who) || a.since - b.since);
  const groups = new Map<string, Ticket[]>();
  for (const ticket of tickets) groups.set(ticket.who, [...groups.get(ticket.who) ?? [], ticket]);
  return [...groups].map(([, all]) => line(all[0]!, now, lang, all.length));
}

/** The segments over as few lines as fit `width` cells, breaking only between them: a break inside one would leave its
 * rate or age on a line of its own. The first line starts with `head`, the others with `indent`, and `sep` goes between
 * two segments that share a line; a segment too long for a line of its own stays whole for the terminal to wrap.
 * `measure` gives a text's width in cells. */
export function layoutActivity(segments: readonly string[], width: number, head = '', indent = '', measure: (text: string) => number = text => text.length, sep = ' | '): string[] {
  const lines: string[] = [];
  let current = head, bare = true;
  for (const segment of segments) {
    if (!bare && measure(`${current}${sep}${segment}`) > width) { lines.push(current); current = indent; bare = true; }
    current += `${bare ? '' : sep}${segment}`;
    bare = false;
  }
  if (!bare) lines.push(current);
  return lines;
}
