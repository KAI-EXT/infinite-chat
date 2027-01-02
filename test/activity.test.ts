import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activitySegments, estimate, elapsed, layoutActivity, Meter, STALE, STREAMING, Tally, tap } from '../src/activity.ts';
import type { Lang } from '../src/i18n.ts';
import type { Chat, ChatModel, ChatStream } from '../src/chat.ts';
import type { AssistantMsg } from '../src/types.ts';
import { answer } from '../src/ask.ts';
/** The segments as the one line they make when they fit. */
const line = (meter: Meter, now = Date.now(), lang: Lang = 'en') => activitySegments(meter, now, lang).join(' | ');
import { createCompressor, retryTransient } from '../src/compactor.ts';
import { Memory } from '../src/memory.ts';
import { emptyUsage } from '../src/usage.ts';

const model: ChatModel = { provider: 'test', id: 'm', api: 'openai-completions', maxTokens: 1000, contextWindow: 200000 };
const reply = (text: string, extra: Partial<AssistantMsg> = {}): AssistantMsg =>
  ({ role: 'assistant', content: text ? [{ type: 'text', text }] : [], api: 'openai-completions', provider: 'test', model: 'm', usage: emptyUsage(), stopReason: 'stop', timestamp: 0, ...extra });

/** A stream that yields the given events, then finishes with `message`. */
function stream(events: { type: string; delta?: string }[], message: AssistantMsg): ChatStream {
  return {
    async *[Symbol.asyncIterator]() { for (const event of events) yield event; },
    result: () => Promise.resolve(message),
  };
}

test('tokens are estimated per script and durations read in both languages', () => {
  assert.equal(estimate('abcd'), 1);
  assert.equal(estimate('摘要'), 2);
  assert.equal(estimate('ab摘要c'), 2.75);
  assert.equal(estimate(''), 0);
  assert.equal(elapsed(45_400, 'en'), '45s');
  assert.equal(elapsed(100_000, 'en'), '1m40s');
  assert.equal(elapsed(12 * 60_000, 'en'), '12m');
  assert.equal(elapsed(3_780_000, 'en'), '1h03m');
  assert.equal(elapsed(-5, 'en'), '0s');
  assert.equal(elapsed(45_400, 'zh'), '45秒');
  assert.equal(elapsed(100_000, 'zh'), '1分40秒');
  assert.equal(elapsed(12 * 60_000, 'zh'), '12分');
  assert.equal(elapsed(3_780_000, 'zh'), '1小时03分');
});

test('a ticket moves between phases, counts what streams, and leaves the meter when it ends', () => {
  const meter = new Meter(), t0 = 1_000_000, changes: number[] = [];
  const watch = meter.onChange(() => changes.push(meter.live.length));
  const ticket = meter.start('cmp', undefined, t0);
  assert.deepEqual(meter.live, [ticket]);
  assert.deepEqual(changes, [1], 'a listener hears what starts');
  ticket.at({ kind: 'warming' }, t0 + 10);
  ticket.at({ kind: 'warming' }, t0 + 20); // the same phase keeps its start
  assert.equal(ticket.phaseSince, t0 + 10);
  ticket.restart({ kind: 'streaming', n: 2, of: 5, thinking: 'high' }, t0 + 30);
  assert.equal(ticket.phaseSince, t0 + 30);
  tap(ticket, { type: 'text_delta', delta: 'abcd' }, t0 + 40);
  tap(ticket, { type: 'thinking_delta', delta: '摘要' }, t0 + 50);
  tap(ticket, { type: 'toolcall_delta', delta: '{"a":1}' }, t0 + 60);
  tap(ticket, { type: 'text-delta', delta: 'xy' }, t0 + 70); // dsh's names count too
  tap(ticket, { type: 'done' }); // and an event without text is ignored
  assert.deepEqual([ticket.text, ticket.reasoning, ticket.tool], [6, 2, 7]);
  assert.equal(ticket.firstAt, t0 + 40);
  assert.equal(ticket.lastAt, t0 + 70);
  // 1 + 2 + 1.75 + 0.5 estimated tokens over the 2s window
  assert.equal(Math.round(ticket.rate(t0 + 70)! * 100), 263);
  assert.equal(ticket.rate(t0 + 70 + 3000), undefined, 'the window slides past the deltas');
  ticket.at({ kind: 'tool', name: 'bash' }, t0 + 100);
  ticket.at({ kind: 'tool', name: 'read' }, t0 + 110);
  assert.equal(ticket.phaseSince, t0 + 110, 'another tool is a new phase');
  ticket.end(); ticket.end();
  assert.deepEqual(meter.live, []);
  ticket.count('text', 'more');
  assert.equal(ticket.text, 6, 'an ended ticket counts nothing more');
  assert.deepEqual(changes, [1, 0], 'and what ends, once');
  watch(); meter.start('ask').end();
  assert.deepEqual(changes, [1, 0], 'an unsubscribed listener hears nothing');
});

test('the status segment names what each thing at work does, oldest first within its kind', () => {
  const meter = new Meter(), now = 10_000_000, at = now - 100_000;
  const main = meter.start('main', undefined, at);
  main.at({ kind: 'waiting', detail: () => '2 building' }, at + 1);
  const cmp = meter.start('cmp', undefined, at + 5), cmp2 = meter.start('cmp', undefined, at + 50);
  cmp.restart({ kind: 'streaming', n: 3, of: 5, thinking: 'xhigh' }, at + 10);
  tap(cmp, { type: 'thinking_delta', delta: 'x'.repeat(12_300) }, now - 30_000);
  tap(cmp, { type: 'text_delta', delta: 'y'.repeat(4000) }, now - 30_000);
  assert.equal(line(meter, now), 'main · waiting summaries 1m40s · 2 building | cmp×2 · try 3/5 · xhigh · 1m40s · think 12k text 4k · silent 30s',
    'a stalled stream says how long it has been silent');
  assert.match(line(meter, now - 29_000), /tok\/s$/, 'a stream still moving gives its rate instead');
  const sub = meter.start('sub r3', undefined, now - 5000);
  sub.at({ kind: 'tool', name: 'bash' }, now - 4000);
  assert.equal(line(meter, now), 'main · waiting summaries 1m40s · 2 building | sub r3 · bash 4s | cmp×2 · try 3/5 · xhigh · 1m40s · think 12k text 4k · silent 30s');
  cmp2.at({ kind: 'backoff', ms: 15_000, rate: true }, now - 5000);
  main.at({ kind: 'streaming' }, now - 1000);
  assert.equal(line(meter, now), 'main · 1m40s · no output yet 1m40s | sub r3 · bash 4s | cmp×2 · try 3/5 · xhigh · 1m40s · think 12k text 4k · silent 30s', 'the oldest of a kind speaks for it');
  cmp.end();
  assert.equal(line(meter, now), 'main · 1m40s · no output yet 1m40s | sub r3 · bash 4s | cmp · 429 backoff 10s');
  assert.equal(line(meter, now, 'zh'), 'main · 1分40秒 · 尚无输出 1分40秒 | sub r3 · bash 4秒 | cmp · 429 退避 10秒');
  sub.at({ kind: 'idle' }, now - 200);
  assert.equal(line(meter, now), 'main · 1m40s · no output yet 1m40s | sub r3 · … 0s | cmp · 429 backoff 10s');
  assert.equal(line(meter, now).includes('silent'), false, 'an idle phase shows no streaming figures');
  for (const ticket of meter.live) ticket.end();
  assert.equal(line(meter, now), '');
  assert.equal(STALE, 5000);
});

test('a request with nothing back yet says so once it has stayed silent', () => {
  const meter = new Meter(), now = 20_000_000;
  const ask = meter.start('ask', undefined, now - 3000);
  ask.restart(STREAMING, now - 3000);
  assert.equal(line(meter, now), 'ask · 3s', 'a young request is just shown');
  assert.equal(line(meter, now + 3000), 'ask · 6s · no output yet 6s');
  tap(ask, { type: 'text_delta', delta: 'P' }, now + 3000);
  assert.equal(line(meter, now + 3000), 'ask · 6s · think 0 text 1', 'a rate under 1 tok/s is no rate');
});

test('the things at work break onto another line only between them', () => {
  const segments = ['main · waiting summaries 1m40s · 2 building', 'cmp×2 · try 3/5 · xhigh · 1m40s', 'sub r3 · bash 4s'];
  const first = '▶ main · waiting summaries 1m40s · 2 building', rest = 'cmp×2 · try 3/5 · xhigh · 1m40s';
  assert.deepEqual(layoutActivity(segments, 200, '▶ ', '  '), [`${first} | ${rest} | sub r3 · bash 4s`], 'what fits stays on one line');
  assert.deepEqual(layoutActivity(segments, 70, '▶ ', '  '), [first, `  ${rest} | sub r3 · bash 4s`], 'a caller with no room left starts the next line, under the first');
  assert.deepEqual(layoutActivity(segments, 40, '▶ ', '  '), [first, `  ${rest}`, '  sub r3 · bash 4s'], 'one too long for a line of its own is left whole for the terminal to wrap');
  assert.deepEqual(layoutActivity([], 80, '▶ ', '  '), [], 'nothing at work is no line');
  assert.deepEqual(layoutActivity(['ab', 'cde'], 16, '▶ ', '  ', text => text.length * 2), ['▶ ab', '  cde'], 'the width is what the caller measures');
  const models = ['sub a/b(c)', 'cmp d/e(f)'];
  assert.deepEqual(layoutActivity(models, 30, '', '  ', undefined, ' · '), ['sub a/b(c) · cmp d/e(f)'], 'the models share a line, joined by a dot');
  assert.deepEqual(layoutActivity(models, 16, '', '  ', undefined, ' · '), ['sub a/b(c)', '  cmp d/e(f)'], 'and break between them the same way');
});

test('a partial message is read by what each block gained', () => {
  const meter = new Meter(), ticket = meter.start('main'), tally = new Tally(ticket), now = 5_000_000;
  tally.read({ content: [{ type: 'text', text: 'abc' }] }, now);
  tally.read({ content: [{ type: 'text', text: 'abcdef' }, { type: 'thinking', thinking: '思考' }] }, now + 10);
  tally.read({ content: [{ type: 'text', text: 'abcdef' }, { type: 'thinking', thinking: '思考中' }, { type: 'toolCall', id: 'c', name: 'bash', arguments: {} }] }, now + 20);
  assert.deepEqual([ticket.text, ticket.reasoning], [6, 3]);
  assert.equal(ticket.lastAt, now + 20);
  tally.reset();
  tally.read({ content: [{ type: 'text', text: 'abcdef' }] }, now + 30);
  assert.equal(ticket.text, 12, 'after a reset the same block counts again');
  new Tally(undefined).read({ content: [{ type: 'text', text: 'x' }] }, now); // no ticket: nothing to count, nothing thrown
});

test('retryTransient shows each wait, and a rate-limited one as the gateway\'s', async () => {
  const phases: string[] = [];
  let calls = 0;
  const chat: Chat = { find: () => model, clamp: (_model, level) => level, retryable: reply => reply.stopReason === 'error',
    streamSimple: () => { throw new Error('not used'); } };
  const meter = new Meter(), ticket = meter.start('cmp');
  const reply429 = reply('', { stopReason: 'error', errorMessage: '429 并发已满' });
  const seen = new Promise<void>(resolve => setTimeout(() => { phases.push(`${(ticket.phase as { kind: string }).kind} ${(ticket.phase as { rate?: boolean }).rate}`); resolve(); }, 20));
  const out = await retryTransient(chat, async () => ++calls === 1 ? reply429 : reply('ok'), () => {}, [0, 0], undefined, [60, 60], ticket);
  await seen;
  assert.equal(out.stopReason, 'stop');
  assert.deepEqual(phases, ['backoff true']);
  calls = 0; ticket.at({ kind: 'streaming' });
  const seenTransient = new Promise<void>(resolve => setTimeout(() => { phases.push(`${(ticket.phase as { rate?: boolean }).rate}`); resolve(); }, 10));
  await retryTransient(chat, async () => ++calls === 1 ? reply('', { stopReason: 'error', errorMessage: 'ECONNRESET' }) : reply('ok'), () => {}, [40, 40], undefined, [60, 60], ticket);
  await seenTransient;
  assert.equal(phases.at(-1), 'false', 'a dropped connection is not shown as a 429');
});

test('the compressor\'s ticket shows the try, its effort and its output, and ends with the call', { timeout: 20_000 }, async () => {
  const meter = new Meter();
  // Each call's events wait behind one gate and its result behind another, so the test can look at the line mid-stream
  // and between two tries.
  const gates: Record<string, { promise: Promise<void>; open: () => void }> = {};
  const gate = (key: string) => gates[key] ??= (() => { let open = () => {}; const promise = new Promise<void>(resolve => { open = resolve; }); return { promise, open }; })();
  let call = 0;
  const chat: Chat = { find: () => model, clamp: (_model, level) => level, retryable: () => false,
    streamSimple: () => {
      const n = ++call;
      const events = [{ type: 'start' }, { type: 'thinking_delta', delta: 'r'.repeat(300) }, { type: 'text_delta', delta: 'summary line' }];
      return { async *[Symbol.asyncIterator]() { for (const event of events) { await gate(`${n}:events`).promise; yield event; } },
        result: () => gate(`${n}:result`).promise.then(() => reply(n === 1 ? '' : 'summary line', n === 1 ? { stopReason: 'length' } : {})) };
    } };
  const compress = createCompressor(chat, () => ({ provider: 'test', model: 'm', thinking: 'max' }), undefined, () => 640, [0, 0], meter);
  // A source longer than the line the fake model answers with, or the compressor would ask for a shorter one.
  const source = `user: ${'a fairly long message. '.repeat(20)}`;
  const done = compress({ context: `<chat>0+1|${source}</chat>`, source, part: { l: 0, i: 0 } }, new AbortController().signal);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(meter.live.length, 1);
  const ticket = meter.live[0]!;
  assert.equal(ticket.who, 'cmp');
  assert.deepEqual(ticket.phase, { kind: 'streaming', n: 1, of: 5, thinking: 'max' });
  gate('1:events').open();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual([ticket.reasoning, ticket.text], [300, 12], 'the first try\'s output was counted');
  assert.deepEqual(ticket.phase, { kind: 'streaming', n: 1, of: 5, thinking: 'max' }, 'still the first try while its stream is open');
  gate('1:result').open();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(ticket.phase, { kind: 'streaming', n: 2, of: 5, thinking: 'high' }, 'a cut-off reply steps the effort down');
  assert.equal(ticket.reasoning, 0, 'and the counts start over');
  assert.match(line(meter, Date.now()), /^cmp · try 2\/5 · high · \d+s/);
  gate('2:events').open(); gate('2:result').open();
  assert.equal(await done, 'summary line');
  assert.deepEqual(meter.live, [], 'the ticket leaves with the call');
});

test('ask shows on the line while it reads the archive', { timeout: 20_000 }, async () => {
  const meter = new Meter();
  let release: () => void = () => {};
  const chat: Chat = { find: () => model, clamp: (_model, level) => level, retryable: () => false,
    streamSimple: () => stream([{ type: 'start' }, { type: 'text_delta', delta: 'PINEAPPLE' }], reply('PINEAPPLE-42')) };
  const chat2: Chat = { ...chat, streamSimple: () => ({ async *[Symbol.asyncIterator]() { await new Promise<void>(resolve => { release = resolve; }); yield { type: 'text_delta', delta: 'PINEAPPLE-42' }; }, result: () => Promise.resolve(reply('PINEAPPLE-42')) }) };
  const pending = answer(chat2, () => ({ provider: 'test', model: 'm', thinking: 'off' }), '<archive>0+1|user: Remember PINEAPPLE-42.</archive>', 'Which codeword?', () => {}, undefined, meter);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(meter.live[0]?.who, 'ask');
  release();
  assert.equal(await pending, 'PINEAPPLE-42');
  assert.deepEqual(meter.live, []);
  assert.equal(await answer(chat, () => ({ provider: 'test', model: 'm', thinking: 'off' }), 'a', 'b', () => {}, undefined, meter), 'PINEAPPLE-42');
});

test('a wait for summaries over its budget lets the turn go on while the builds finish', { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'infinite-chat-wait-'));
  let release: () => void = () => {};
  const memory = await Memory.open(dir, (_input, signal) => new Promise<string>((resolve, reject) => {
    release = () => resolve('summary line'); signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }));
  try {
    memory.append('user', 'x'.repeat(2000));
    assert.equal(memory.pending, 1);
    const began = Date.now();
    assert.equal(await memory.settle(undefined, 'turn', 60), false, 'over budget');
    assert.ok(Date.now() - began >= 50, 'the budget is waited out');
    assert.match(memory.render(), /not summarized yet: zoom it/);
    assert.equal(memory.active, 1, 'the build still runs');
    release();
    assert.equal(await memory.settle(undefined, 'turn'), true, 'without a budget the wait ends with the build');
    assert.equal(memory.ready, true);
    memory.append('user', 'y'.repeat(2000));
    await new Promise(resolve => setTimeout(resolve, 5));
    release();
    assert.equal(await memory.settle(undefined, 'turn', 0), true, 'a zero budget waits as long as it takes');
  } finally { await memory.close(); rmSync(dir, { recursive: true, force: true }); }
});
