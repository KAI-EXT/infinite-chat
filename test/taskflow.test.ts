import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findRunsDir, phaseDurations, remainingMs, taskflowLine, taskflowUpdate, type TfPhase, type TfState } from '../src/taskflow.ts';
import { activitySegments, Meter, STREAMING } from '../src/activity.ts';

const MIN = 60_000;
const timed = (status: TfPhase['status'], startedAt: number, endedAt: number, extra: Partial<TfPhase> = {}): TfPhase =>
  ({ id: 'x', status, startedAt, endedAt, ...extra });

/** A flow whose phases depend on the ones before them, each in the state given (pending otherwise). */
function flow(defs: Array<[id: string, dependsOn: string[]]>, states: Record<string, Partial<TfPhase>> = {}, status: TfState['status'] = 'running'): TfState {
  return {
    runId: 'r1', flowName: 'review', status, cwd: '/nowhere', createdAt: 0, updatedAt: 0,
    def: { phases: defs.map(([id, dependsOn]) => ({ id, dependsOn })) },
    phases: Object.fromEntries(defs.map(([id]) => [id, { id, status: states[id]?.status ?? 'pending', ...states[id] }])),
  };
}

test('only a taskflow run report is a run', () => {
  const state = flow([['a', []]]);
  const update = (toolName: string, partialResult: unknown) => taskflowUpdate({ toolName, partialResult });
  assert.equal(update('taskflow', { content: [], details: { action: 'run', state } }), state);
  assert.equal(update('bash', { details: { action: 'run', state } }), undefined);
  assert.equal(update('taskflow', { details: { action: 'peek', state } }), undefined);
  assert.equal(update('taskflow', { content: [] }), undefined);
  assert.equal(update('taskflow', { details: { action: 'run', state: { flowName: 'x' } } }), undefined);
});

test('how long phases took is read from the finished runs of the same flow, from the nearest .pi above the cwd', () => {
  const root = mkdtempSync(join(tmpdir(), 'ic-tf-'));
  try {
    const runs = join(root, 'project', '.pi', 'taskflows', 'runs'), dir = join(runs, 'review');
    mkdirSync(dir, { recursive: true });
    const write = (file: string, runId: string, flowName: string, phases: TfState['phases']) =>
      writeFileSync(file, JSON.stringify({ runId, flowName, status: 'completed', cwd: root, updatedAt: 1, def: { phases: [] }, phases }));
    write(join(dir, 'old.json'), 'old', 'review', {
      a: timed('done', 0, 10 * MIN), b: timed('done', 0, 30 * MIN), c: timed('skipped', 0, 0),
      d: timed('failed', 0, 400), e: timed('done', 0, 5 * MIN, { cacheHit: 'cross-run' }),
    });
    write(join(dir, 'new.json'), 'new', 'review', { a: timed('done', 0, 20 * MIN), b: timed('failed', 0, 45 * MIN) });
    write(join(dir, 'other.json'), 'other', 'another-flow', { a: timed('done', 0, 99 * MIN) });
    write(join(dir, 'current.json'), 'current', 'review', { a: timed('done', 0, 99 * MIN) });
    write(join(runs, 'flat.json'), 'flat', 'review', { a: timed('done', 0, 30 * MIN) });
    write(join(runs, 'index.json'), 'index', 'review', {});
    assert.equal(findRunsDir(join(root, 'project', 'packages', 'app')), runs);
    // a: 10, 20, 30 → 20. b: a 30-minute success and a 45-minute failure that did real work → 37.5. c never ran, d
    // failed in moments, e was served from cache: none of them says how long they take.
    assert.deepEqual(phaseDurations(runs, 'review', 'current'), { a: 20 * MIN, b: 37.5 * MIN });
    assert.deepEqual(phaseDurations(undefined, 'review', 'current'), {});
    assert.deepEqual(phaseDurations(runs, 'never-run', 'current'), {});
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the estimate adds the layers of the DAG, takes the longest in each, and refuses without a basis', () => {
  const now = 1_000_000;
  const defs: Array<[string, string[]]> = [['a', []], ['b', ['a']], ['c', ['a']], ['d', ['b', 'c']], ['x', []]];
  const durations = { a: 10 * MIN, b: 10 * MIN, c: 5 * MIN, d: 1 * MIN };
  // a done; b two minutes into a ten-minute median; c pending, five, in b's layer; d pending, one; x skipped.
  let state = flow(defs, {
    a: { status: 'done', startedAt: now - 30 * MIN, endedAt: now - 25 * MIN },
    b: { status: 'running', startedAt: now - 2 * MIN }, x: { status: 'skipped' },
  });
  assert.equal(remainingMs(state, durations, now), 8 * MIN + 1 * MIN);
  // b past its median owes nothing; its layer still waits on c.
  state = flow(defs, { a: { status: 'done' }, b: { status: 'running', startedAt: now - 20 * MIN }, x: { status: 'skipped' } });
  assert.equal(remainingMs(state, durations, now), 5 * MIN + 1 * MIN);
  // A phase still owed that has never been seen to run: no number at all.
  state = flow(defs, { a: { status: 'done' }, b: { status: 'running' } });
  assert.equal(remainingMs(state, durations, now), undefined);
  // Nothing owed: finished.
  state = flow(defs, { a: { status: 'done' }, b: { status: 'done' }, c: { status: 'failed' }, d: { status: 'skipped' }, x: { status: 'skipped' } });
  assert.equal(remainingMs(state, durations, now), 0);
  // A phase an expand promoted is not in the definition: it counts as a last layer of its own.
  const promoted = flow([['a', []]], { a: { status: 'done' } });
  promoted.phases['p'] = { id: 'p', status: 'pending' };
  assert.equal(remainingMs(promoted, { a: MIN, p: 2 * MIN }, now), 2 * MIN);
});

test('a fan-out part-way through is extrapolated from its own rate', () => {
  const now = 1_000_000;
  const defs: Array<[string, string[]]> = [['m', []]];
  // Four of eight in ten minutes, four at a time: ten more minutes, whatever history says.
  const steady = flow(defs, { m: { status: 'running', startedAt: now - 10 * MIN, subProgress: { done: 4, total: 8, running: 4, failed: 0 } } });
  assert.equal(remainingMs(steady, { m: 999 * MIN }, now), 10 * MIN);
  // One of eight done with eight running: the first wave is part-way, not one of seven waves done.
  const early = flow(defs, { m: { status: 'running', startedAt: now - 10 * MIN, subProgress: { done: 1, total: 8, running: 8, failed: 0 } } });
  assert.equal(remainingMs(early, {}, now), Math.round(10 * MIN * 7 / 8));
  // Nothing done yet: history is the only basis.
  const none = flow(defs, { m: { status: 'running', startedAt: now - MIN, subProgress: { done: 0, total: 8, running: 8, failed: 0 } } });
  assert.equal(remainingMs(none, {}, now), undefined);
  assert.equal(remainingMs(none, { m: 20 * MIN }, now), 19 * MIN);
});

test('the line says how far, who, how fast, at what cost, and how long is left', () => {
  const now = 1_000_000;
  const defs: Array<[string, string[]]> = [['a', []], ['b', ['a']], ['c', ['a']], ['d', ['b', 'c']]];
  const durations = { a: MIN, b: 2 * MIN, c: 2 * MIN, d: MIN };
  const state = flow(defs, {
    a: { status: 'done', startedAt: now - 60_000, endedAt: now - 50_000, usage: { output: 3000, cost: 0.1 } },
    b: { status: 'running', startedAt: now - 10_000, usage: { output: 500, cost: 0.02 }, subProgress: { done: 2, total: 5, running: 3, failed: 0 } },
    c: { status: 'running', startedAt: now - 10_000 },
  });
  // 3500 output tokens over 60 s; b has 2/5 in 10 s (15 s more), c 110 s more, then d's minute.
  assert.equal(taskflowLine(state, durations, now, 'en'), '1/4 · b ▸2/5, c · avg 58 tok/s · $0.12 · ~2m50s left');
  assert.equal(taskflowLine(state, durations, now, 'zh'), '1/4 · b ▸2/5, c · 均 58 tok/s · $0.12 · 还剩 ~2分50秒');
  // Under five seconds, or with nothing counted, no rate; a run with no basis has no estimate.
  assert.equal(taskflowLine(flow(defs, { a: { status: 'running', startedAt: now - 1000, usage: { output: 300 } } }), {}, now, 'en'), '0/4 · a');
  // Failures are counted, the third runner on is a number, and a run not going shows no estimate.
  const busy = flow(defs, { a: { status: 'done' }, b: { status: 'failed' }, c: { status: 'running' } });
  busy.phases['e'] = { id: 'e', status: 'running' }; busy.phases['f'] = { id: 'f', status: 'running' };
  assert.equal(taskflowLine(busy, {}, now, 'en'), '1/6 · c, e +1 · ✗1');
  assert.equal(taskflowLine(flow(defs, { a: { status: 'running' } }, 'blocked'), {}, now, 'en'), '0/4 · a · awaiting approval');
  assert.equal(taskflowLine(flow([['a', []]], {}, 'paused'), {}, now, 'zh'), '0/1 · 已暂停');
  assert.equal(taskflowLine(flow([['a', []]], { a: { status: 'done', startedAt: now - 5000, endedAt: now } }, 'completed'), { a: MIN }, now, 'en'), '1/1');
  // taskflow lists a phase only once it schedules it: one defined and not yet listed counts as pending.
  const lazy = flow([['a', []], ['b', ['a']]], { a: { status: 'running', startedAt: now - 1000 } });
  delete lazy.phases['b'];
  assert.equal(taskflowLine(lazy, { a: MIN, b: 2 * MIN }, now, 'en'), '0/2 · a · ~2m59s left');
  // An estimate under a second is no estimate: a phase past its median has nothing left to go on.
  const over = flow([['a', []]], { a: { status: 'running', startedAt: now - 5 * MIN } });
  assert.equal(taskflowLine(over, { a: MIN }, now, 'en'), '0/1 · a');
  // A phase served from cache spent nothing this run: its usage stays out of the rate and the cost.
  const cached = flow([['a', []], ['b', ['a']]], { a: { status: 'done', cacheHit: 'cross-run', usage: { output: 9000, cost: 9 } }, b: { status: 'running', startedAt: now - 20_000, usage: { output: 1000, cost: 0.5 } } });
  assert.equal(taskflowLine(cached, {}, now, 'en'), '1/2 · b · avg 50 tok/s · $0.50');
});

test('the run takes its place on the activity line after the subagents', () => {
  const meter = new Meter(), now = Date.now();
  meter.start('cmp', STREAMING, now); meter.start('sub r1', STREAMING, now); meter.start('main', STREAMING, now);
  const state = flow([['a', []], ['b', ['a']]], { a: { status: 'done' }, b: { status: 'running' } });
  meter.start('tf review', { kind: 'report', text: () => taskflowLine(state, {}, now, 'en') }, now);
  assert.equal(activitySegments(meter, now).join(' | '), 'main · 0s | sub r1 · 0s | tf review · 1/2 · b | cmp · 0s');
});
