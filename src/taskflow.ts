import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { elapsed } from './activity.ts';
import { bi, t, type Lang } from './i18n.ts';

/** What the activity line reads of a taskflow run: the slices of its RunState that it uses, named here so taskflow
 * stays out of the imports. A running flow reports itself through its tool's progress updates, so nothing here
 * watches it; only the finished runs of the same flow are read, for the estimate. */

export interface TfUsage { output?: number; cost?: number }
export interface TfPhase {
  id: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  startedAt?: number;
  endedAt?: number;
  usage?: TfUsage;
  /** Served from an earlier attempt or run: it took no time this run. */
  cacheHit?: string;
  /** Live progress of a map/parallel phase's items. */
  subProgress?: { done: number; total: number; running: number; failed: number };
}
export interface TfState {
  runId: string;
  flowName: string;
  status: 'running' | 'completed' | 'failed' | 'paused' | 'blocked';
  cwd: string;
  createdAt: number;
  updatedAt: number;
  def: { phases: Array<{ id: string; dependsOn?: string[] }> };
  phases: Record<string, TfPhase>;
}

/** The run a taskflow tool's progress update carries, or undefined for any other tool. taskflow emits its whole
 * RunState about eight times a second while a flow runs in the foreground (`details.action === 'run'`); a detached
 * run reports nothing. */
export function taskflowUpdate(event: { toolName?: string; partialResult?: unknown }): TfState | undefined {
  if (event.toolName !== 'taskflow' || !event.partialResult || typeof event.partialResult !== 'object') return undefined;
  const { details } = event.partialResult as { details?: { action?: string; state?: Partial<TfState> } };
  const state = details?.action === 'run' ? details.state : undefined;
  if (!state || typeof state.flowName !== 'string' || !state.phases || !Array.isArray(state.def?.phases)) return undefined;
  return state as TfState;
}

/** Median milliseconds each phase took in the finished runs of a flow. */
export type Durations = Record<string, number>;

/** taskflow keeps runs under the nearest `.pi/taskflows/runs` at or above `cwd`, and never the home directory's own. */
export function findRunsDir(cwd: string): string | undefined {
  const home = resolve(homedir());
  for (let dir = resolve(cwd);; dir = dirname(dir)) {
    if (dir === home) return undefined;
    const runs = join(dir, '.pi', 'taskflows', 'runs');
    if (existsSync(runs)) return runs;
    if (dirname(dir) === dir) return undefined;
  }
}

/** taskflow's own name for a flow's run directory. */
const dirName = (flow: string) => flow.replace(/[^\w.-]+/g, '_').replace(/^\.+/, '_') || '_';

/** The newest runs of a flow, the one asking excluded: its own directory, and the flat layout taskflow still reads.
 * Files are parsed newest first and only until `limit` runs match, so a long history costs little. */
function finishedRuns(runsDir: string | undefined, flow: string, current: string, limit: number): TfState[] {
  if (!runsDir) return [];
  const files: string[] = [];
  const take = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (name.endsWith('.json') && name !== 'index.json' && !name.includes('.lock')) files.push(join(dir, name));
    }
  };
  take(join(runsDir, dirName(flow)));
  take(runsDir);
  const newest = files.flatMap(file => { try { return [[statSync(file).mtimeMs, file] as const]; } catch { return []; } })
    .sort((a, b) => b[0] - a[0]);
  const runs: TfState[] = [], seen = new Set<string>();
  for (const [, file] of newest) {
    if (runs.length >= limit) break;
    try {
      const run = JSON.parse(readFileSync(file, 'utf8')) as TfState;
      if (run.flowName !== flow || run.runId === current || !run.phases || seen.has(run.runId)) continue;
      seen.add(run.runId); runs.push(run);
    } catch { /* being written, or not a run: skip it */ }
  }
  return runs;
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return sorted.length ? (sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2) : undefined;
};

/** A failed phase that worked this long still says how long its work takes; one that failed in moments because an
 * upstream phase had, says nothing. */
const FAILED_COUNTS_AFTER = 60_000;
const RUNS_READ = 20;

/** How long each phase of a flow has taken, over its finished runs: done phases, and failed ones that did real work.
 * A phase served from cache took no time, and is not counted. */
export function phaseDurations(runsDir: string | undefined, flow: string, current: string): Durations {
  const took = new Map<string, number[]>();
  for (const run of finishedRuns(runsDir, flow, current, RUNS_READ))
    for (const [id, phase] of Object.entries(run.phases)) {
      if (phase.cacheHit || phase.startedAt === undefined || phase.endedAt === undefined) continue;
      const ms = phase.endedAt - phase.startedAt;
      if (phase.status === 'done' || phase.status === 'failed' && ms >= FAILED_COUNTS_AFTER) took.set(id, [...took.get(id) ?? [], ms]);
    }
  return Object.fromEntries([...took].map(([id, all]) => [id, median(all)!]));
}

/** What a phase still owes: its own rate so far once it fans out, else what it took before less what it has taken.
 * Undefined with nothing to go on. */
function owedMs(phase: TfPhase, took: number | undefined, now: number): number | undefined {
  const soFar = phase.startedAt === undefined ? 0 : now - phase.startedAt;
  const { done, total, running } = phase.subProgress ?? { done: 0, total: 0, running: 0 };
  if (phase.status === 'running' && done > 0 && total > done) {
    // Steady throughput says `soFar × left / done`. Before the first wave of a wide fan-out finishes that overstates
    // badly (one of eight done reads as eight waves), so the denominator is at least the items running at once.
    return Math.round(soFar * (total - done) / Math.max(done, Math.min(running || done, total)));
  }
  if (took === undefined) return undefined;
  return phase.status === 'running' ? Math.max(0, took - soFar) : took;
}

/** Every phase of a run: those defined, and any an expand promoted, each with its state. taskflow lists a phase in
 * `state.phases` only once it schedules it, so a defined phase not there yet is pending. */
function allPhases(state: TfState): TfPhase[] {
  const ids = [...new Set([...state.def.phases.map(phase => phase.id), ...Object.keys(state.phases)])];
  return ids.map(id => state.phases[id] ?? { id, status: 'pending' });
}

/** Milliseconds until the run should finish, by what the phases still owed have taken before; undefined when one of
 * them never has, so that no number is made up. Phases that can run together (one layer of the DAG, by `dependsOn`)
 * count once, by the longest; the layers add up. Phases promoted by an expand are not in the definition and count
 * as a last layer of their own. */
export function remainingMs(state: TfState, durations: Durations, now: number): number | undefined {
  const depth = new Map<string, number>();
  const layerOf = (id: string, trail: Set<string>): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (trail.has(id)) return 0; // Not a DAG, which taskflow refuses: nowhere to put it.
    trail.add(id);
    const deps = state.def.phases.find(phase => phase.id === id)?.dependsOn ?? [];
    const value = deps.length ? 1 + Math.max(...deps.map(dep => layerOf(dep, trail))) : 0;
    depth.set(id, value);
    return value;
  };
  const defined = new Set(state.def.phases.map(phase => phase.id));
  const longest = new Map<number, number>();
  for (const phase of allPhases(state)) {
    if (phase.status !== 'running' && phase.status !== 'pending') continue;
    const owed = owedMs(phase, durations[phase.id], now);
    if (owed === undefined) return undefined;
    const layer = defined.has(phase.id) ? layerOf(phase.id, new Set()) : state.def.phases.length;
    longest.set(layer, Math.max(longest.get(layer) ?? 0, owed));
  }
  return [...longest.values()].reduce((sum, ms) => sum + ms, 0);
}

/** The run on the activity line, after its name: `2/5 · explore ▸3/8 · avg 38 tok/s · $0.12 · ~4m left`. Tokens per
 * second are the run's average since its first phase started, because taskflow reports usage per finished message,
 * not per token; it appears once a message has been counted and five seconds have passed. The estimate appears only
 * while the run is going and every phase still owed has a basis (see remainingMs), and not once it is under a second:
 * a phase past its median has no basis left for how much longer it runs. */
export function taskflowLine(state: TfState, durations: Durations, now: number, lang: Lang): string {
  const phases = allPhases(state);
  const done = phases.filter(p => p.status === 'done').length, failed = phases.filter(p => p.status === 'failed').length;
  const running = phases.filter(p => p.status === 'running');
  const parts = [`${done}/${phases.length}`];
  if (running.length) {
    const named = running.slice(0, 2).map(p => p.subProgress?.total ? `${p.id} ▸${p.subProgress.done}/${p.subProgress.total}` : p.id);
    parts.push(`${named.join(', ')}${running.length > 2 ? ` +${running.length - 2}` : ''}`);
  } else if (state.status === 'running') parts.push('…');
  if (failed) parts.push(`✗${failed}`);
  if (state.status === 'blocked') parts.push(t(lang, bi('awaiting approval', '等审批')));
  if (state.status === 'paused') parts.push(t(lang, bi('paused', '已暂停')));
  const fresh = phases.filter(p => !p.cacheHit);
  const output = fresh.reduce((sum, p) => sum + (p.usage?.output ?? 0), 0);
  const starts = fresh.map(p => p.startedAt).filter((at): at is number => at !== undefined);
  const span = starts.length ? now - Math.min(...starts) : 0;
  if (output > 0 && span >= 5_000) parts.push(t(lang, bi('avg {0} tok/s', '均 {0} tok/s'), Math.round(output * 1000 / span)));
  const cost = fresh.reduce((sum, p) => sum + (p.usage?.cost ?? 0), 0);
  if (cost > 0) parts.push(`$${cost >= 0.01 ? cost.toFixed(2) : cost.toFixed(4)}`);
  const left = state.status === 'running' ? remainingMs(state, durations, now) : undefined;
  if (left !== undefined && left >= 1_000) parts.push(t(lang, bi('~{0} left', '还剩 ~{0}'), elapsed(left, lang)));
  return parts.join(' · ');
}
