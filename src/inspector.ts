import { matchesKey, sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component, type Focusable } from '@earendil-works/pi-tui';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Children } from './agents.ts';
import type { Memory } from './memory.ts';
import { isActiveRun, isHandingOff, isRunning } from './runs.ts';
import type { Usage } from '@earendil-works/pi-ai';
import { ranges, RANGE_LABELS, summarizeUsage, UNREADABLE_WARNING, type UsageLedger, type UsageRange, type UsageRole } from './usage.ts';
import { bi, t, type Bi, type Lang } from './i18n.ts';

export const clean = (text: string) => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').replace(/\t/g, '  ');
export const oneLine = (text: string) => clean(text).replace(/\n/g, ' ');
export const count = (n: number) => n.toLocaleString('en-US');
const units = ['', 'k', 'M', 'B'];
/** 950, 12.3k, 164k, 2.4M: enough precision to compare rows at a glance. A value that rounds to 1000 moves up a unit. */
export const short = (n: number) => {
  let unit = 0, value = n;
  const round = (v: number) => v >= 100 || !unit ? Math.round(v) : Number(v.toFixed(1));
  while (unit < units.length - 1 && round(value) >= 1000) { value /= 1000; unit++; }
  return `${round(value)}${units[unit]}`;
};
const dollars = (n: number) => `$${n.toFixed(2)}`;
const cached = (u: Usage) => { const input = u.input + u.cacheRead + u.cacheWrite; return `${input ? Math.round(100 * u.cacheRead / input) : 0}%`; };
const roleNames: Record<UsageRole, Bi> = { main: bi('main', '主代理'), subagent: bi('subagents', '子代理'), compactor: bi('compactor', '压缩模型'), import: bi('import', '导入'), ask: bi('ask', '提问') };
export const elapsed = (ms: number) => ms < 60_000 ? `${Math.max(0, Math.floor(ms / 1000))}s` : `${Math.floor(ms / 60_000)}m ${Math.floor(ms / 1000) % 60}s`;
/** Shortens plain text with an ellipsis, preferring a word boundary. */
export function fit(text: string, width: number) {
  if (visibleWidth(text) <= width) return text;
  if (width < 2) return sliceByColumn(text, 0, width, true);
  const cut = sliceByColumn(text, 0, width - 1, true), space = cut.lastIndexOf(' '); // Unlike truncateToWidth, adds no style reset.
  return `${(space > cut.length * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
/** Left text and right text on one line, the right side flush with the edge when both fit. */
const spread = (left: string, right: string, width: number) => {
  const gap = width - visibleWidth(left) - visibleWidth(right);
  return gap >= 2 ? `${left}${' '.repeat(gap)}${right}` : left;
};
const pages = ['agents', 'usage', 'activity'] as const;
export type InspectorPage = typeof pages[number];
const pageNames: Record<InspectorPage, Bi> = { agents: bi('Agents', '代理'), usage: bi('Usage', '用量'), activity: bi('Activity', '活动') };
/** Tab order, wrapping around: Agents, Usage, Activity. */
export const nextPage = (page: InspectorPage, delta = 1) => pages[(pages.indexOf(page) + delta + pages.length) % pages.length];
/** Closing the panel either picks the subagent model or opens one agent's conversation. */
export type InspectorAction = 'model' | { open: string };
type Tone = 'accent' | 'muted' | 'dim' | 'error' | 'warning' | 'border';
interface Options {
  profile: string; session: string; children: Children; usage: UsageLedger; memory: Pick<Memory, 'root' | 'size' | 'budget' | 'lastError' | 'progress' | 'onChange'>; page: InspectorPage;
  lang?: Lang;
  rows: () => number; redraw: () => void; done: (action?: InspectorAction) => void;
  color: (tone: Tone, text: string) => string;
  context: () => number | null | undefined;
  refreshUsage?: () => void;
  signal?: AbortSignal;
}

/** UI projection only: inspecting never injects child transcripts into parent memory. */
export class Inspector implements Component, Focusable {
  focused = true;
  private readonly lang: Lang;
  private readonly tr = (text: Bi, ...args: Array<string | number>) => t(this.lang, text, ...args);
  private page: InspectorPage;
  private selected?: string;
  private top = 0;
  private scroll = 0;
  private lineCount = 0;
  private hintLines = 1;
  private range: UsageRange = 'This session';
  private confirmDelete?: string;
  private notice = '';
  private ended = false;
  private readonly unsubscribe: (() => void)[];
  private readonly timer: ReturnType<typeof setInterval>;
  constructor(private readonly options: Options) {
    this.lang = options.lang ?? 'en';
    this.page = options.page;
    this.selected = options.children.history.list()[0]?.id;
    this.unsubscribe = [options.children.subscribe(() => options.redraw()), options.memory.onChange(() => options.redraw())];
    this.timer = setInterval(() => { options.refreshUsage?.(); options.redraw(); }, 1000); this.timer.unref();
    options.signal?.addEventListener('abort', this.abort, { once: true });
    if (options.signal?.aborted) queueMicrotask(this.abort);
  }
  private readonly abort = () => this.finish();
  private finish(action?: InspectorAction) { if (!this.ended) { this.dispose(); this.options.done(action); } }
  dispose() {
    this.ended = true; clearInterval(this.timer); this.unsubscribe.forEach(stop => stop()); this.options.signal?.removeEventListener('abort', this.abort);
  }
  invalidate() {}
  /** Body rows left after the rules, title, hint and spacing; the rest of the screen keeps the footer visible. */
  private get height() { return Math.max(1, Math.floor(this.options.rows() * 0.8) - 6 - (this.hintLines - 1)); }
  private select(delta: number) {
    const list = this.options.children.history.list();
    const index = Math.max(0, list.findIndex(r => r.id === this.selected));
    this.selected = list[Math.max(0, Math.min(list.length - 1, index + delta))]?.id;
  }
  handleInput(data: string) {
    if (this.ended) return;
    if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c')) return this.finish();
    const deleting = this.confirmDelete; this.confirmDelete = undefined; this.notice = '';
    if (matchesKey(data, 'tab')) {
      this.page = nextPage(this.page); this.scroll = 0;
    } else if (this.page === 'activity') this.scrollInput(data);
    else if (this.page === 'usage') {
      if (matchesKey(data, 'left') || matchesKey(data, 'right')) {
        const delta = matchesKey(data, 'left') ? -1 : 1;
        this.range = ranges[(ranges.indexOf(this.range) + delta + ranges.length) % ranges.length]; this.scroll = 0;
      } else this.scrollInput(data);
    } else {
      if (matchesKey(data, 'up')) this.select(-1);
      else if (matchesKey(data, 'down')) this.select(1);
      else if (matchesKey(data, 'pageUp')) this.select(-this.height);
      else if (matchesKey(data, 'pageDown')) this.select(this.height);
      else if (matchesKey(data, 'home')) this.select(-Infinity);
      else if (matchesKey(data, 'end')) this.select(Infinity);
      else if (data === 'm') return this.finish('model');
      else if ((data === 'd' || matchesKey(data, 'delete')) && this.selected) {
        if (deleting === this.selected) this.remove(this.selected);
        else this.confirmDelete = this.selected;
      }
      else if (matchesKey(data, 'return') && this.selected) return this.finish({ open: this.selected });
    }
    this.options.redraw();
  }
  /** Once the run is gone, the cursor moves to the next row that is not, else the one above. */
  private remove(id: string) {
    const { children } = this.options, list = children.history.list(), doomed = new Set([id, ...children.history.descendants(id).map(r => r.id)]);
    const index = list.findIndex(r => r.id === id), next = list.slice(index).find(r => !doomed.has(r.id)) ?? list.slice(0, index).findLast(r => !doomed.has(r.id));
    children.remove(id).then(() => { if (!children.history.records.has(this.selected ?? '')) this.selected = next?.id; },
      (error: unknown) => { this.notice = this.tr(bi('Not deleted: {0}', '未删除：{0}'), error instanceof Error ? error.message : String(error)); })
      .finally(() => { if (!this.ended) this.options.redraw(); });
  }
  private scrollInput(data: string) {
    const delta = matchesKey(data, 'up') ? -1 : matchesKey(data, 'down') ? 1 : matchesKey(data, 'pageUp') ? -this.height : matchesKey(data, 'pageDown') ? this.height : 0;
    if (delta || matchesKey(data, 'home') || matchesKey(data, 'end')) {
      this.scroll = matchesKey(data, 'home') ? 0 : matchesKey(data, 'end') ? this.lineCount : this.scroll + delta;
      this.scroll = Math.max(0, Math.min(this.scroll, this.lineCount - this.height));
    }
  }
  /** Period tabs, one headline, then an aligned table with a row per role and model. */
  private usageLines(width: number) {
    const { usage, session, context, color } = this.options;
    const entries = usage.select(this.range, session);
    const { total, groups } = summarizeUsage(entries);
    // No-break spaces keep a label like "Last 7 days" on one line when the tabs wrap.
    const tabs = ranges.map(r => t(this.lang, RANGE_LABELS[r])).map(l => l.replaceAll(' ', '\u00a0')).map((l, i) => ranges[i] === this.range ? color('accent', `[${l}]`) : color('dim', l)).join('  ');
    const lines = [...wrapTextWithAnsi(tabs, width), ''];
    if (!entries.length) lines.push(color('muted', this.tr(bi('No usage in this period.', '该时段暂无用量。'))));
    else {
      lines.push(this.tr(bi('{0} estimated · {1} tokens · {2} cached', '预估 {0} · {1} 个 token · {2} 已缓存'), color('accent', dollars(total.cost.total)), short(total.totalTokens), cached(total)), '');
      const order = ['main', 'subagent', 'compactor', 'import', 'ask'] as const;
      const sorted = groups.sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role) || b.usage.cost.total - a.usage.cost.total);
      const rows = sorted.map((g, i) => [i && sorted[i - 1].role === g.role ? '' : this.tr(roleNames[g.role]), oneLine(g.model), dollars(g.usage.cost.total),
        `${total.cost.total ? Math.round(100 * g.usage.cost.total / total.cost.total) : 0}%`, short(g.usage.output), cached(g.usage)]);
      const header = ['', this.tr(bi('model', '模型')), this.tr(bi('cost', '费用')), this.tr(bi('share', '占比')), this.tr(bi('out', '输出')), this.tr(bi('cached', '缓存'))];
      const widths = header.map((h, c) => Math.max(h.length, ...rows.map(r => r[c].length)));
      // The model column goes first when the screen is too narrow for every column.
      const columns = widths.reduce((sum, w) => sum + w + 2, 0) - 2 <= width ? [0, 1, 2, 3, 4, 5] : [0, 2, 3, 4, 5];
      const line = (cells: string[]) => columns.map(c => c < 2 ? cells[c].padEnd(widths[c]) : cells[c].padStart(widths[c])).join('  ').trimEnd();
      lines.push(color('dim', line(header)), ...rows.map(r => {
        const text = line(r); return color('muted', text.slice(0, widths[0])) + text.slice(widths[0]);
      }));
    }
    const current = context();
    if (current != null) lines.push('', `${color('muted', this.tr(bi('Context now', '当前上下文')))} ${short(current)} tokens`);
    lines.push('', color('dim', this.tr(bi('Estimated at API prices, not your subscription bill.', '按 API 价格估算，不含订阅套餐的账单。'))),
      ...usage.invalidCount ? [color('warning', this.tr(UNREADABLE_WARNING, usage.invalidCount))] : []);
    return lines.flatMap(l => l ? wrapTextWithAnsi(l, width) : ['']);
  }
  /** Memory as a gauge: how full the view is, whether summaries are catching up, and how many agents run (their list is one Tab away). */
  private activityLines(width: number) {
    const { memory, children, color } = this.options;
    const { done, total, retryIn } = memory.progress();
    const list = children.history.list(), agents = list.filter(isRunning).length, paused = list.filter(r => r.state === 'paused').length, handingOff = list.filter(isHandingOff).length;
    const filled = total ? Math.floor(10 * done / total) : 0;
    const lines = [`${color('muted', this.tr(bi('Memory', '记忆')))} · ${this.tr(bi('{0} messages · view {1} KB / {2} KB', '{0} 条消息 · 视图 {1} KB / {2} KB'), count(memory.root.length), Math.round(memory.size / 1000), Math.round(memory.budget / 1000))}`,
      total ? this.tr(bi('Catching up · {0} of {1} summaries  ', '正在补齐 · {1} 份摘要中的 {0} 份  '), count(done), count(total)) + `${color('accent', '█'.repeat(filled))}${color('dim', '░'.repeat(10 - filled))}` : color('dim', this.tr(bi('Settled', '已补齐')))];
    if (memory.lastError) lines.push(color('dim', retryIn === undefined ? oneLine(memory.lastError) : this.tr(bi('{0} · retry in {1}', '{0} · {1} 后重试'), oneLine(memory.lastError), elapsed(retryIn))));
    lines.push('', `${color('muted', this.tr(bi('Agents', '代理')))} · ${this.tr(bi('{0} running', '{0} 个运行中'), agents)}${paused ? this.tr(bi(' · {0} interrupted', ' · {0} 个已中断'), paused) : ''}${handingOff ? this.tr(bi(' · {0} handing off', ' · {0} 个交接中'), handingOff) : ''}`);
    return lines.flatMap(l => l ? wrapTextWithAnsi(l, width) : ['']);
  }
  render(width: number): string[] {
    const { color, children, profile } = this.options;
    const inner = Math.max(1, width - 2);
    let title = `InfiniteChat · ${profile} · ${this.tr(pageNames[this.page])}`;
    let info: string, body: string[], hint: string;
    if (this.page !== 'agents') {
      const lines = this.page === 'usage' ? this.usageLines(inner) : this.activityLines(inner); this.lineCount = lines.length;
      this.scroll = Math.max(0, Math.min(this.scroll, lines.length - this.height));
      body = lines.slice(this.scroll, this.scroll + this.height);
      info = this.page === 'usage' || lines.length > this.height ? `${this.scroll + 1}–${Math.min(this.scroll + this.height, lines.length)} / ${lines.length}` : '';
      hint = this.page === 'usage' ? this.tr(bi('←→ period · ↑↓ scroll · Tab activity · Esc close', '←→ 时段 · ↑↓ 滚动 · Tab 活动 · Esc 关闭')) : this.tr(bi('↑↓ scroll · Tab agents · Esc close', '↑↓ 滚动 · Tab 代理 · Esc 关闭'));
    } else {
      const list = children.history.list();
      if (!this.selected) this.selected = list[0]?.id;
      const cursor = Math.max(0, list.findIndex(r => r.id === this.selected));
      this.top = Math.max(0, Math.min(this.top, list.length - this.height));
      if (cursor < this.top) this.top = cursor;
      if (cursor >= this.top + this.height) this.top = cursor - this.height + 1;
      const rows = list.slice(this.top, this.top + this.height).map(run => {
        const live = children.live(run.id), tools = live ? [...live.tools.values()].map(t => t.name).join(', ') : '';
        const status = live ? `${run.state === 'stopping' ? this.tr(bi('stopping', '正在停止')) : run.state === 'waiting' ? this.tr(bi('waiting for children', '等待子代理')) : run.state === 'paused' ? this.tr(bi('interrupted · waiting for you', '已中断 · 等待你')) : tools || (live.streaming ? this.tr(bi('responding', '回复中')) : this.tr(bi('working', '工作中')))} · ${this.tr(bi('{0} ago', '{0} 前'), elapsed(Date.now() - live.updated))}` : isHandingOff(run) ? this.tr(bi('handing off', '交接中')) : run.state;
        // The placeholder task renders here only; the stored string stays English for the model-facing handoff texts.
        const taskLabel = run.task === 'Historical child session' ? this.tr(bi('Historical child session', '历史子会话')) : run.task;
        return { run, task: `${'  '.repeat(run.depth - 1)}${run.parentId ? '↳ ' : ''}${oneLine(taskLabel)}`, status, time: elapsed((run.ended ?? Date.now()) - run.started) };
      });
      // Columns: task (flexible) · status · duration (right-aligned); status yields first on narrow screens.
      const timeWidth = Math.max(0, ...rows.map(r => r.time.length));
      let statusWidth = Math.min(Math.max(0, ...rows.map(r => visibleWidth(r.status))), Math.floor(inner * 0.4));
      if (inner - 2 - statusWidth - timeWidth - 4 < 12) statusWidth = 0;
      const taskWidth = Math.max(1, inner - 2 - timeWidth - 2 - (statusWidth ? statusWidth + 2 : 0));
      body = rows.map(({ run, task, status, time }) => {
        const selected = run.id === this.selected;
        const name = truncateToWidth(fit(task, taskWidth), taskWidth, '', true);
        const meta = `${statusWidth ? `${truncateToWidth(fit(status, statusWidth), statusWidth, '', true)}  ` : ''}${time.padStart(timeWidth)}`;
        return selected ? color('accent', `→ ${name}  ${meta}`) : `  ${name}  ${color('muted', meta)}`;
      });
      if (!body.length) body.push(color('muted', this.tr(bi('No agents yet. Ask the main agent to delegate a task.', '还没有代理。让主代理去分派任务吧。'))));
      info = `${this.tr(bi('{0} active · {1} saved', '{0} 个进行中 · {1} 个已保存'), list.filter(isActiveRun).length, list.length)}${list.length ? ` · ${cursor + 1}/${list.length}` : ''}`;
      hint = this.confirmDelete ? this.tr(bi('Press d again to {0} this agent and the agents it started', '再按一次 d，{0}这个代理以及它启动的所有代理'), children.live(this.confirmDelete) ? this.tr(bi('stop and delete', '停止并删除')) : this.tr(bi('delete', '删除')))
        : this.notice || this.tr(bi('↑↓ select · Enter open · m model · d delete · Tab usage · Esc close', '↑↓ 选择 · Enter 打开 · m 模型 · d 删除 · Tab 用量 · Esc 关闭'));
    }
    title = fit(title, Math.max(1, inner - visibleWidth(info) - 2));
    const tone = this.page !== 'agents' ? 'dim' : this.confirmDelete ? 'warning' : this.notice ? 'error' : 'dim';
    const footer = wrapTextWithAnsi(hint, inner).map(line => color(tone, line));
    this.hintLines = footer.length;
    const rule = color('border', '─'.repeat(Math.max(1, width)));
    // Same layout as Pi's own selectors: rules above and below, content indented by one column.
    const content = [spread(color('accent', title), color('dim', info), inner), '', ...body, '', ...footer].map(line => ` ${truncateToWidth(line, inner, '…')}`);
    return [rule, ...content, rule].map(line => truncateToWidth(line, width));
  }
}

let showing = false;
/** True while the panel is on screen; cleared before Pi restores the editor so the agent bar returns in the same frame. */
export const inspectorShowing = () => showing;
/** Takes the editor's place, like Pi's own selectors; Pi restores the editor and its draft on close. */
export function showInspector(ctx: ExtensionContext, options: Omit<Options, 'rows' | 'redraw' | 'done' | 'color' | 'context'>) {
  return ctx.ui.custom<InspectorAction | undefined>((tui, theme, _keys, done) => {
    showing = true;
    return new Inspector({ ...options,
      rows: () => tui.terminal.rows, redraw: () => tui.requestRender(), done: action => { showing = false; done(action); },
      color: (tone, text) => theme.fg(tone, text), context: () => ctx.getContextUsage()?.tokens,
    });
  });
}
