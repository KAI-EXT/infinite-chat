import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { parseArgs, parseSkillBlock, resizeImage, type ExtensionAPI, type ExtensionContext, type ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { Container, Text, visibleWidth } from '@earendil-works/pi-tui';
import { Type } from 'typebox';
import { Memory } from './memory.ts';
import { atomicWrite, storeFor } from './store.ts';
import { createCompressor } from './compactor.ts';
import type { ModelChoice, Msg } from './types.ts';
import { createProfile, creationSeed, dataHome, globalConfigExists, globalConfigPath, groupProfiles, holdProfile, importLegacyProfile, instructions, isWindows, lastProfile, listLegacyProfiles, listProfiles, listProfilesMeta, loadConfig, loadGlobalConfig, profileOwner, profilePath, rememberProfile, renameProfile, renamedProfile, saveConfig, seedGlobalConfig, ProfileBusyError, type ProfileConfig } from './profiles.ts';
import { allowSearch, CONTINUITY, IMPORT_GUIDANCE, MASTER, modelsHint, SEARCH_DOC, TURN_REFRESHED, VIEW_DOC } from './prompts.ts';
import { cachePayload, record } from './cache.ts';
import { saveImages, type Shrink } from './images.ts';
import { piMessage, piMessages } from './pi-messages.ts';
import { piChat } from './pi-chat.ts';

/** Pi's own resizer (Photon in a worker), as its read tool uses; `saveImages` takes it so core need not import Pi. */
const piShrink: Shrink = (data, mimeType, limits) => resizeImage(Buffer.from(data, 'base64'), mimeType, limits);
import { asUser, boundedMessage, atWork, buildContext, logMessage, previousExchange, refreshedRun, refreshBudget, refreshFraction, refreshPoint, reportReceipt, REPORT_RECEIPT, REPORT_TYPE, RUN_BOUNDARY, textContent, typedText } from './transcript.ts';
import { registerReportRenderer, type ReportDetails } from './report-message.ts';
import { askTool, memoryTools, result, searchTool } from './tools.ts';
import { forkSessionFile, listSessions, type SessionSummary } from './sessions.ts';
import { Children, loadedBuiltins, modelsTool, refreshContextFiles, TASKS } from './agents.ts';
import { isActiveRun, type RunInfo } from './runs.ts';
import { exportBrowser } from './browser.ts';
import { Inbox } from './inbox.ts';
import { checkpoint } from './checkpoint.ts';
import { memoryDirectory, pendingImport, prepareImport, runImport, discardImport } from './import/job.ts';
import { chooseImport, showProgress } from './import/ui.ts';
import { UsageLedger } from './usage.ts';
import { oneLine, showInspector, type InspectorPage } from './inspector.ts';
import { showAgentView } from './agent-view.ts';
import { inspectorShortcut, mountNavigation } from './navigation.ts';
import { joinHeadless, listAttachableAgents, serveWindows } from './window-bridge.ts';
import { openConnectedWindow, registerConnectedRenderer } from './connected-window.ts';
import { createHandoffSummarizer } from './handoff.ts';
import { mainTitle, TabTitle } from './title.ts';
import { showModelPicker, showSettings } from './settings-page.ts';
import { showMenu } from './menu.ts';
import { bi, t, type Lang } from './i18n.ts';
import { activitySegments, IDLE, layoutActivity, Meter, STREAMING, Tally, type Ticket } from './activity.ts';
import { findRunsDir, phaseDurations, taskflowLine, taskflowUpdate, type Durations, type TfState } from './taskflow.ts';

const binding = 'infinite-chat.profile';
/** Sessions bound by pi-optchat keep resuming: the old key is read, only the new one is written. */
const LEGACY_BINDING = 'optchat.profile';
const CONNECT_MODES = ['auto', 'join', 'off'] as const;
/** Print mode routes `process.stdout` to stderr so only the answer reaches stdout; the joined reply goes to fd 1 itself. */
async function printReply(text: string) {
  const bytes = Buffer.from(`${text}\n`);
  for (let at = 0; at < bytes.length;) {
    try { at += writeSync(1, bytes, at); }
    catch (error) { if (!record(error) || error.code !== 'EAGAIN') throw error; await new Promise(resolve => setTimeout(resolve, 10)); }
  }
}
const toggle = (prompt: string, line: string, on: boolean, after: string) => on === prompt.includes(line) ? prompt : on ? prompt.replace(after, after + line) : prompt.replace(line, '');
/** A report run while idle reuses the last built prompt, so Previous exchange and Memory search changes since then are applied here. */
const promptFor = (prompt: string, { previousExchange, memorySearch }: ProfileConfig) =>
  allowSearch(toggle(toggle(prompt, CONTINUITY, previousExchange, VIEW_DOC), SEARCH_DOC, memorySearch, previousExchange ? VIEW_DOC + CONTINUITY : VIEW_DOC), memorySearch);
interface Active { name: string; dir: string; config: ProfileConfig; memory: Memory; inbox: Inbox; children: Children; usage: UsageLedger; meter: Meter; unlock: () => Promise<void> }

/** InfiniteChat's own version, read from the package.json beside src/ (in the checkout and the npm package alike); none if unreadable. */
export const version = ((): string | undefined => {
  try {
    const data: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return data && typeof data === 'object' && 'version' in data && typeof data.version === 'string' ? data.version : undefined;
  } catch { return undefined; }
})();
const brand = version ? `InfiniteChat v${version}` : 'InfiniteChat';

export default function infiniteChat(pi: ExtensionAPI) {
  let active: Active | undefined;
  let remote: Awaited<ReturnType<typeof openConnectedWindow>> | undefined;
  /** `pi -p` on a profile another Pi owns: the prompt goes to a subagent in that Pi (--infinite-chat-connect). */
  let joined: Awaited<ReturnType<typeof joinHeadless>> | undefined;
  let closeWindows: (() => Promise<void>) | undefined;
  let recovery: Promise<void> | undefined;
  let run: Msg[] = [];
  let previous: Msg[] = [];
  let logged = 0;
  /** After a mid-turn refresh (#146), the run is sent from here on, after its task; 0 sends it whole. */
  let keep = 0;
  let view: string | undefined;
  let prompt = '';
  let runStarted = false;
  let fault: string | undefined;
  /** Reports not yet in memory. `count`: how many subagent reports the text joins. `batch`: held while the rest of that spawn runs, not sent yet.
   * `steered`: last sent into a running turn, where Esc or a dequeue can clear it from Pi's queue unseen. */
  let reports: { text: string; count?: number; batch?: string; steered?: boolean }[] = [];
  type Report = (typeof reports)[number];
  let idle = () => true;
  const receipts = new Map<Msg, string>();
  let checkpoints = Promise.resolve();
  let importing = false;
  let stopping = false;
  let importController: AbortController | undefined;
  let importTask: Promise<void> | undefined;
  let unmountNavigation: (() => void) | undefined;
  let inspectorController: AbortController | undefined;
  const shortcut = inspectorShortcut();
  const title = new TabTitle();
  let working = false;
  /** The status line's clock, re-rendering once a second while anything is at work; `waiting` is the working message shown while the
 * main agent waits for its summaries, which the clock refreshes too. */
  let ticker: ReturnType<typeof setInterval> | undefined;
  /** The open profile's UI, for the clock's renders (Pi hands a context to handlers only). */
  let ui: ExtensionContext['ui'] | undefined;
  let unwatch: (() => void) | undefined;
  let waiting: (() => void) | undefined;
  /** The main agent's own line while it works. */
  let main: Ticket | undefined;
  /** Taskflow runs on the activity line, by the tool call running them. The run's first update names it and reads its history; later ones refresh it. */
  const flows = new Map<string, { ticket: Ticket; run: { state: TfState; durations: Durations; lang: Lang } }>();
  let mainProgress: Tally | undefined;
  let untitle: (() => void) | undefined;
  const showTitle = (ctx: ExtensionContext) => {
    const a = active;
    if (a) title.show(text => ctx.ui.setTitle(text), mainTitle(a.name, working, a.children.ids.length, a.config.lang));
  };
  /** Journals written before batches held plain strings. */
  const isPendingReport = (s: unknown): s is string | { text: string; count?: number } =>
    typeof s === 'string' || record(s) && typeof s.text === 'string' && (s.count === undefined || typeof s.count === 'number');
  const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
  pi.registerFlag('infinite-chat-profile', { description: 'InfiniteChat profile (required for noninteractive sessions without a saved binding)', type: 'string' });
  pi.registerFlag('infinite-chat-connect', { description: 'pi -p on a profile open in another Pi: auto (join it if busy, default), join (only join), off (error if busy)', type: 'string', default: 'auto' });
  pi.registerFlag('infinite-chat-agent', { description: 'Open an existing background agent by exact ID in this terminal (TUI only; requires a running profile owner)', type: 'string' });
  // pi-optchat spellings keep working for scripts and habits.
  pi.registerFlag('optchat-profile', { description: 'Legacy alias of --infinite-chat-profile', type: 'string' });
  pi.registerFlag('optchat-connect', { description: 'Legacy alias of --infinite-chat-connect', type: 'string', default: 'auto' });
  pi.registerFlag('optchat-agent', { description: 'Legacy alias of --infinite-chat-agent', type: 'string' });
  const flag = (base: 'profile' | 'connect' | 'agent') => pi.getFlag(`infinite-chat-${base}`) ?? pi.getFlag(`optchat-${base}`);
  const connectMode = () => {
    const mode = flag('connect') ?? 'auto';
    const known = CONNECT_MODES.find(m => m === mode);
    if (!known) { process.exitCode = 1; throw new Error(`--infinite-chat-connect must be ${CONNECT_MODES.join(', ')}; got ${String(mode)}`); }
    return known;
  };
  /** Pi exits 0 after an extension error; a pipeline must see a failed join. */
  const joinProfile = async (name: string) => {
    try { return await joinHeadless(profilePath(name)); }
    catch (error) { process.exitCode = 1; throw error; }
  };
  // The main model follows the profile: each pick in Pi is saved to its config.json, and opening the profile picks it again.
  // `--model`/`--provider`/`--thinking` on Pi's command line win over the saved choice for as long as this Pi runs; `--models` only keeps a saved model inside its scope.
  const launch = parseArgs(process.argv.slice(2)), pinnedModel = launch.model !== undefined || launch.provider !== undefined;
  // `restored`: where the last restore left Pi. Pi fires thinking_level_select without awaiting it, so a handler may run after the restore; that state isn't a pick.
  let restoring = false, restored: ModelChoice | undefined;
  const sameChoice = (a: ModelChoice | undefined, b: ModelChoice) => a?.provider === b.provider && a.model === b.model && a.thinking === b.thinking;
  const mainChoice = ({ model }: ExtensionContext): ModelChoice | undefined => model && { provider: model.provider, model: model.id, thinking: pi.getThinkingLevel() };
  const rememberMain = (ctx: ExtensionContext) => {
    // Read Pi's state, not the event: a model switch reports its thinking level before the model, and a late handler sees where both ended up.
    const a = active, main = mainChoice(ctx);
    if (restoring || !a || !main || sameChoice(restored, main)) return;
    restored = undefined;
    if (sameChoice(a.config.main, main)) return;
    try { saveConfig(a.dir, { ...a.config, main }); a.config.main = main; }
    catch (error) { ctx.ui.notify(t(a.config.lang, bi('Could not save the main model to {0}: {1}', '无法将主模型保存到 {0}：{1}'), a.name, errorText(error)), 'error'); }
  };
  pi.on('model_select', (_event, ctx) => rememberMain(ctx));
  pi.on('thinking_level_select', (_event, ctx) => rememberMain(ctx));
  const restoreMain = async (ctx: ExtensionContext, { name, config: { main, lang } }: Active) => {
    restored = undefined;
    if (!main || pinnedModel || launch.models && !ctx.scopedModels.some(({ model }) => model.provider === main.provider && model.id === main.model)) return;
    const model = ctx.modelRegistry.find(main.provider, main.model), thinking = launch.thinking ?? main.thinking;
    restoring = true;
    try {
      const current = ctx.model?.provider === main.provider && ctx.model.id === main.model;
      if (!model || !current && !await pi.setModel(model).catch(() => false)) {
        ctx.ui.notify(t(lang, bi('{0}\'s main model {1} is unavailable; keeping {2}.', '{0} 的主模型 {1} 不可用；保留 {2}。'),
          name, `${main.provider}/${main.model}`, ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : t(lang, bi('Pi\'s default', 'Pi 的默认模型'))), 'warning');
        return;
      }
      pi.setThinkingLevel(thinking);
      restored = mainChoice(ctx);
    } finally { restoring = false; }
  };
  const required = () => { if (!active) throw new Error('Choose an InfiniteChat profile first: /infinite-chat profile'); return active; };
  /** Full model identity for the panel: provider/model(thinking). */
  const modelTag = ({ provider, model, thinking }: ModelChoice) => `${provider}/${model}(${thinking})`;
  const STATUS = 'infinite-chat-status', PLAY = '▶ ', UNDER = '  '; // the widget's key, the marker, and what a continued line starts with
  let shown: string | undefined; // the lines last given to the widget, so that an unchanged panel is not set again
  /** The panel under the editor, a line for each kind of thing. Pi draws every extension's status on the footer's one
   * line, cut at the terminal's width, and ours did not fit; nor does a widget wrap between segments, only at any
   * space, which would set a caller's rate on a line of its own. So the lines break between segments, and only there. */
  const panelView = (head: string, models: string[], segments: string[]) => () => {
    let width = 0, lines: string[] = [];
    return {
      invalidate() { width = 0; },
      render: (w: number) => {
        if (w !== width) {
          width = w;
          const box = new Container();
          for (const line of [head, ...layoutActivity(models, w - 4, '', UNDER, visibleWidth, ' · '), ...layoutActivity(segments, w - 4, PLAY, UNDER, visibleWidth)]) box.addChild(new Text(line, 2, 0)); // the footer's margin, so the panel lines up with it
          lines = box.render(w);
        }
        return lines;
      },
    };
  };
  /** The panel: the profile with its counts, the models it runs, and what is at work now (each try, tool and wait with
   * its age, and a rate while text streams; a ticker re-renders while anything is at work, since a stuck call produces no
   * event to render on). */
  const status = (ctx: ExtensionContext) => {
    const a = active;
    if (!a) { ctx.ui.setStatus('infinite-chat', 'InfiniteChat: choose profile'); return; }
    const lang = a.config.lang;
    // A display only: a broken import journal is refused where it matters, never here.
    let note = '';
    try { note = importing ? t(lang, bi(' · importing', ' · 导入中')) : pendingImport(a.dir) ? t(lang, bi(' · import paused: /infinite-chat import', ' · 导入已暂停：/infinite-chat import')) : ''; }
    catch { note = t(lang, bi(' · import journal invalid', ' · 导入日志无效')); }
    const head = `InfiniteChat: ${a.name} · ${t(lang, bi('{0} messages · {1} pending · {2} agents', '{0} 条消息 · {1} 条待处理 · {2} 个代理'), a.memory.root.length, a.memory.pending, a.children.ids.length)}${note}`;
    const models = [`sub ${modelTag(a.config.subagent)}`, `cmp ${modelTag(a.config.compactor)}`];
    const segments = activitySegments(a.meter, Date.now(), lang);
    const key = [head, ...models, ...segments].join('\n');
    if (key !== shown) { shown = key; ctx.ui.setWidget(STATUS, panelView(head, models, segments), { placement: 'belowEditor' }); }
  };
  // `steered` describes this process's Pi queue, so it is not journaled.
  const saveReports = () => { if (active) atomicWrite(join(active.dir, 'pending-reports.json'), JSON.stringify(reports, (key, value: unknown) => key === 'steered' ? undefined : value)); };
  const flush = () => {
    if (!active) return;
    while (logged < run.length) {
      const message = run[logged];
      const receipt = receipts.get(message);
      logMessage(active.memory, message, receipt); logged++;
      if (receipt && !receipt.startsWith(REPORT_RECEIPT)) active.inbox.acknowledge(receipt);
      receipts.delete(message);
      if (message.role === 'user') {
        const text = textContent(message.content), index = reports.findIndex(r => !r.batch && r.text === text);
        if (index >= 0) { reports.splice(index, 1); saveReports(); }
      }
    }
  };
  // Shown as a dark background box, not as the user's own message. Before this profile has run once there is no
  // built system prompt to reuse, so that rare case still goes through Pi's normal prompt path as a user message.
  const sendReport = (report: Report) => {
    const { text, count } = report;
    report.steered = !idle();
    if (prompt) pi.sendMessage<ReportDetails>({ customType: REPORT_TYPE, content: text, display: true, details: { count } }, { triggerTurn: true, deliverAs: 'steer' });
    else pi.sendUserMessage(text, { deliverAs: 'steer', expandPromptTemplates: false });
  };
  const deliverReport = async (text: string, { once = false, count }: { once?: boolean; count?: number } = {}) => {
    if (once && (active?.memory.root.some(e => e.receipt === reportReceipt(text)) || reports.some(r => r.text === text))) return;
    const report = { text, count };
    reports.push(report); saveReports();
    if (!stopping) sendReport(report);
  };
  const holdReports = (batch: string, texts: string[]) => {
    reports = [...reports.filter(r => r.batch !== batch), ...texts.length ? [{ text: texts.join('\n\n'), count: texts.length, batch }] : []];
    saveReports();
  };
  const stop = async () => {
    clearInterval(ticker); ticker = undefined; waiting = undefined;
    if (ui && shown !== undefined) { ui.setWidget(STATUS, undefined); shown = undefined; }
    ui = undefined; unwatch?.(); unwatch = undefined;
    for (const flow of flows.values()) flow.ticket.end(); flows.clear();
    main?.end(); main = undefined; mainProgress = undefined;
    remote?.close(); remote = undefined; joined?.close(); joined = undefined;
    inspectorController?.abort(); unmountNavigation?.(); unmountNavigation = undefined;
    stopping = true; importController?.abort(); await importTask?.catch(() => {});
    if (!active) return;
    const old = active;
    try {
      // Ending connected windows and recovery must not wait on handoff summaries: the next start writes and delivers them.
      old.children.deferHandoffs();
      await closeWindows?.(); closeWindows = undefined;
      await recovery;
      await old.children.close(); flush(); if (!pendingImport(old.dir)) old.inbox.recover(old.memory);
      // No checkpoint here: a host may kill Pi a second after asking it to stop (#220). The next turn's checkpoint commits what this wrote.
      await old.memory.close(); await checkpoints;
    } finally {
      await old.memory.close(); await old.unlock(); active = undefined;
      run = []; previous = []; logged = 0; keep = 0; view = undefined; runStarted = false; receipts.clear(); prompt = ''; idle = () => true;
      untitle?.(); untitle = undefined; title.clear(); working = false;
    }
  };
  const CONNECT = bi('Start a connected subagent conversation here', '在此开始连接的子代理对话'), BACK = bi('Back', '返回'), SWITCH = bi('Open a different profile instead', '改为打开其他配置档案');
  const OTHERS = bi('── Profiles from other directories…', '── 其他目录的配置档案…');
  const LEGACY = bi('── Old profiles from ~/.optchat (select to convert)…', '── 来自 ~/.optchat 的旧配置档案（选中以转换）…');
  const LEGACY_CONVERT_ALL = '__convert-all__';
  const RENAME = bi('Rename profile', '重命名配置档案');
  const CREATE = bi('+ Create profile', '+ 新建配置档案');
  const BUSY_ELSEWHERE = bi('Cannot switch to {0}: it is open in another window ({1}).', '无法切换到 {0}：它已在另一个窗口中打开（{1}）。');
  const chooseProfile = async (ctx: ExtensionContext): Promise<string | undefined> => {
    // Outside the TUI (print, json, RPC hosts) never pick or create a profile: a dialog would hang the host, and a guess could write into the wrong memory.
    if (ctx.mode !== 'tui') return undefined;
    const lang = active?.config.lang ?? 'en';
    const { here, others } = groupProfiles(listProfilesMeta(), ctx.cwd);
    const legacy = listLegacyProfiles();
    // This directory's profiles first, last-used on top; then the other directories behind one expansion, so a
    // project's profiles are the ones Enter reaches. Unscoped profiles (created elsewhere, or converted) show here too.
    const last = lastProfile(ctx.cwd);
    const entries = last && here.some(({ name }) => name === last) ? [...here].sort((a, b) => Number(b.name === last) - Number(a.name === last)) : here;
    const labels = [...entries.map(({ name }) => name), ...others.length ? [t(lang, OTHERS)] : [], ...legacy.length ? [t(lang, LEGACY)] : [], t(lang, CREATE), t(lang, RENAME)];
    const selected = await ctx.ui.select(t(lang, bi('InfiniteChat profile', 'InfiniteChat 配置档案')), labels);
    if (selected === t(lang, OTHERS)) {
      const byLabel = new Map<string, string>(others.map(({ name, meta }) => [`${name} — ${meta.cwd ?? t(lang, bi('directory not recorded', '未记录目录'))}`, name]));
      return await ctx.ui.select(t(lang, bi('Profiles from other directories', '其他目录的配置档案')), [...byLabel.keys()]).then(picked => picked && byLabel.get(picked));
    }
    if (selected === t(lang, LEGACY)) {
      // Old pi-optchat profiles stay in ~/.optchat until they are explicitly picked here; converting copies one into
      // the InfiniteChat data home and opens it. Conversion is a copy, so the old plugin keeps working throughout.
      const byLabel = new Map<string, string>(legacy.map(name => [t(lang, bi('{0} — old pi-optchat profile', '{0} — 旧 pi-optchat 配置档案'), name), name]));
      if (legacy.length > 1) byLabel.set(t(lang, bi('Convert all {0} old profiles into {1}', '将全部 {0} 个旧配置档案转换到 {1}'), legacy.length, dataHome()), LEGACY_CONVERT_ALL);
      const picked = await ctx.ui.select(t(lang, bi('Old pi-optchat profiles', '旧 pi-optchat 配置档案')), [...byLabel.keys()]);
      const choice = picked === undefined || picked === null ? undefined : byLabel.get(picked);
      // Esc on this submenu cancels; it must never be read as a conversion request.
      if (choice === undefined) return undefined;
      if (choice === LEGACY_CONVERT_ALL) {
        const pending = listLegacyProfiles();
        // Bulk conversion rewrites the picker for every directory, so it always asks first and names what will land where.
        const confirmed = await ctx.ui.confirm(t(lang, bi('Convert all old profiles?', '转换全部旧配置档案？')),
          t(lang, bi('Copy {0} from ~/.optchat into {1}:\n{2}\nThe originals stay in place.', '将 {0} 从 ~/.optchat 复制到 {1}：\n{2}\n原配置档案保持不变。'),
            t(lang, pending.length === 1 ? bi('1 profile', '1 个配置档案') : bi('{0} profiles', '{0} 个配置档案'), pending.length), dataHome(), pending.join(', ')));
        if (!confirmed) return undefined;
        let converted = 0;
        for (const name of pending) {
          try { importLegacyProfile(name); converted++; }
          catch (error) { ctx.ui.notify(t(lang, bi('Could not convert {0}: {1}', '无法转换 {0}：{1}'), name, error instanceof Error ? error.message : String(error)), 'error'); }
        }
        if (converted) ctx.ui.notify(t(lang, bi('Converted {0} into {1}. Reopen /infinite-chat profile to pick one.', '已将 {0} 转换到 {1}。重新打开 /infinite-chat profile 即可选择。'),
          t(lang, converted === 1 ? bi('1 old profile', '1 个旧配置档案') : bi('{0} old profiles', '{0} 个旧配置档案'), converted), dataHome()), 'info');
        return undefined;
      }
      try { importLegacyProfile(choice); }
      catch (error) { ctx.ui.notify(t(lang, bi('Could not convert {0}: {1}', '无法转换 {0}：{1}'), choice, error instanceof Error ? error.message : String(error)), 'error'); return undefined; }
      return choice;
    }
    if (selected === t(lang, RENAME)) {
      const names = listProfiles();
      if (!names.length) { ctx.ui.notify(t(lang, bi('No profiles to rename yet.', '还没有可重命名的配置档案。')), 'info'); return undefined; }
      const oldName = await ctx.ui.select(t(lang, bi('Rename which profile?', '重命名哪个配置档案？')), names);
      if (!oldName) return undefined;
      const fresh = (await ctx.ui.input(t(lang, bi('New name for {0}', '{0} 的新名称'), oldName), t(lang, bi('1–64 lowercase letters, digits, hyphens, underscores', '1–64 个小写字母、数字、连字符或下划线'))))?.trim();
      if (!fresh || fresh === oldName) return undefined;
      // Renaming the profile this session has open: reject a bad spelling or a taken name first, then release the
      // lock with the same teardown a profile switch does, so the rename can pass its busy check. Returning the
      // name makes the caller reopen it — a switch restarts the session on the new name, startup just opens it.
      const self = oldName === active?.name;
      if (self) {
        try { if (existsSync(profilePath(fresh))) throw new Error(t(lang, bi(`Profile already exists: ${fresh}`, `配置档案已存在：${fresh}`))); }
        catch (error) { ctx.ui.notify(t(lang, bi('Could not rename {0}: {1}', '无法重命名 {0}：{1}'), oldName, errorText(error)), 'error'); return undefined; }
        await stop();
        stopping = false; // this session continues: the caller reopens the profile right away
      }
      try { await renameProfile(oldName, fresh); }
      catch (error) {
        ctx.ui.notify(t(lang, bi('Could not rename {0}: {1}', '无法重命名 {0}：{1}'), oldName, error instanceof Error ? error.message : String(error)), 'error');
        return self ? oldName : undefined; // a torn-down profile is reopened under its old name
      }
      ctx.ui.notify(self ? t(lang, bi('Renamed {0} to {1}; reopening it.', '已将 {0} 重命名为 {1}；正在重新打开。'), oldName, fresh)
        : t(lang, bi('Renamed {0} to {1}. Sessions still bound to {0} will resume as {1}.', '已将 {0} 重命名为 {1}。仍绑定到 {0} 的会话将以 {1} 恢复。'), oldName, fresh), 'info');
      return fresh; // open the renamed profile, like converting an old one does
    }
    if (selected !== t(lang, CREATE)) return selected;
    const name = (await ctx.ui.input(t(lang, bi('New profile name', '新配置档案名称')), t(lang, bi('work or personal', '工作或个人'))))?.trim();
    if (!name) return undefined;
    // Creation wizard: the subagent and compactor models start from the global config (or the built-in defaults) and
    // can be adjusted for this profile. The first setup writes the global config so the next profile starts from these
    // choices; after that the global config only changes by hand.
    const global = loadGlobalConfig(warning => ctx.ui.notify(warning, 'warning'));
    const seed = creationSeed(global);
    const models = ctx.modelRegistry.getAvailable().map(m => ({ name: `${m.provider}/${m.id}`, thinking: getSupportedThinkingLevels(m) })).sort((x, y) => x.name.localeCompare(y.name));
    for (const role of ['subagent', 'compactor'] as const) {
      const choice = await showModelPicker(ctx, role, { profile: name, config: seed, models, save: () => {} });
      if (choice) seed[role] = choice;
    }
    createProfile(name, ctx.cwd, { ...global, subagent: seed.subagent, compactor: seed.compactor });
    if (seedGlobalConfig({ subagent: seed.subagent, compactor: seed.compactor }))
      ctx.ui.notify(t(lang, bi('Saved these models to {0} as the default for new profiles; edit that file to change them.', '已将这些模型保存到 {0} 作为新配置档案的默认值；编辑该文件可更改。'), globalConfigPath()), 'info');
    return name;
  };
  const openProfile = async (requested: string, ctx: ExtensionContext) => {
    let name = requested;
    let dir = profilePath(name);
    let lang = active?.config.lang ?? 'en';
    if (!existsSync(dir)) {
      // A renamed profile: the session kept the name it was bound with, so resume maps it through the rename record.
      const fresh = renamedProfile(requested);
      if (fresh !== undefined) {
        ctx.ui.notify(t(lang, bi('Profile {0} was renamed to {1}; opening {1}.', '配置档案 {0} 已重命名为 {1}；正在打开 {1}。'), requested, fresh), 'info');
        name = fresh;
        dir = profilePath(name);
      }
      // An unconverted old pi-optchat profile (a resumed session bound via optchat.profile, a flag, or a command):
      // convert on demand, so resume stays automatic while unbound profiles wait for an explicit pick.
      else if (!listLegacyProfiles().includes(requested)) throw new Error(t(lang, bi('Profile {0} does not exist. Use /infinite-chat profile to create or convert it.', '配置档案 {0} 不存在。请用 /infinite-chat profile 创建或转换。'), requested));
      else {
        importLegacyProfile(requested);
        dir = profilePath(requested);
        ctx.ui.notify(t(lang, bi('Converted old pi-optchat profile {0} into {1}.', '已将旧 pi-optchat 配置档案 {0} 转换到 {1}。'), requested, dataHome()), 'info');
      }
    }
    const unlock = await holdProfile(storeFor(dir), dir, name, `${name} · PID ${process.pid} · ${hostname()} · ${ctx.cwd}`, warning => ctx.ui.notify(warning, 'warning'));
    let openingMemory: Memory | undefined;
    try {
      const config = loadConfig(dir, loadGlobalConfig(warning => ctx.ui.notify(warning, 'warning')));
      lang = config.lang;
      const sessionId = ctx.sessionManager.getSessionId();
      const meter = new Meter(); ui = ctx.ui; ctx.ui.setStatus('infinite-chat', undefined); // the panel takes the footer status's place
      unwatch = meter.onChange(() => { if (ui && active?.meter === meter && !stopping) status({ ui } as ExtensionContext); });
      const usage = new UsageLedger(dir);
      usage.backfill(ctx.sessionManager.getEntries(), sessionId);
      const pending = join(dir, 'pending-reports.json');
      const saved: unknown = existsSync(pending) ? JSON.parse(readFileSync(pending, 'utf8')) : [];
      if (!Array.isArray(saved) || !saved.every(isPendingReport)) throw new Error(t(lang, bi('Invalid pending report journal.', '待处理报告日志无效。')));
      const memory = await Memory.open(memoryDirectory(dir), createCompressor(piChat(ctx.modelRegistry), () => config.compactor, message => {
        usage.compression(message, 'compactor', sessionId);
        status(ctx);
      }, () => config.summaryAcceptBytes, undefined, meter), warning => ctx.ui.notify(warning, 'error'), config.viewKB * 1000, config.jobs);
      openingMemory = memory;
      const inbox = new Inbox(dir);
      const recovered = pendingImport(dir) ? 0 : inbox.recover(memory);
      if (recovered) ctx.ui.notify(t(lang, bi('Recovered {0} unanswered inputs into {1}\'s memory. Ask to continue them when ready.', '已将 {0} 条未回应的输入恢复到 {1} 的记忆。准备好后可让代理继续处理。'), recovered, name), 'info');
      const children = new Children(memory, ctx.modelRegistry, () => config.subagent, () => `${instructions(dir)}\n\n${IMPORT_GUIDANCE}`,
        deliverReport, text => ctx.ui.notify(text, 'error'), dir, { parentSession: sessionId, usage, builtins: () => loadedBuiltins(pi), settings: () => config, hold: holdReports, meter,
          summarizeHandoff: createHandoffSummarizer(piChat(ctx.modelRegistry), () => config.compactor, message => usage.compression(message, 'compactor', sessionId), undefined, meter) });
      const loggedReports = new Set(memory.root.map(e => e.receipt));
      // Reports a crash held back with their unfinished siblings are delivered now, as they are.
      reports = saved.map(s => typeof s === 'string' ? { text: s } : { text: s.text, count: s.count })
        .filter(r => !loggedReports.has(reportReceipt(r.text)));
      atomicWrite(pending, JSON.stringify(reports));
      rememberProfile(name, ctx.cwd);
      active = { name, dir, config, memory, inbox, children, usage, meter, unlock }; fault = undefined; idle = () => ctx.isIdle();
      clearInterval(ticker); ticker = setInterval(() => {
        // Only while something is at work: an idle line is already complete, and pi-cache-optimizer reads the footer too.
        if (ui && active?.meter === meter && active.meter.live.length && !stopping) { status({ ui } as ExtensionContext); waiting?.(); }
      }, 1000).unref?.();
      await restoreMain(ctx, active);
      if (ctx.mode === 'tui') unmountNavigation = mountNavigation(ctx, children, memory, shortcut, page => { void inspect(ctx, page); });
      // A one-shot run (`pi -p`, JSON) exits after its own prompt, which would end every conversation connected to it.
      if (ctx.mode !== 'print' && ctx.mode !== 'json') closeWindows = await serveWindows(dir, children, () => !stopping && !importing && !pendingImport(dir), deliverReport);
      untitle = children.subscribe(() => showTitle(ctx)); showTitle(ctx);
      status(ctx);
      ctx.ui.notify(t(lang, bi('{0} · {1} · {2} messages\nSubagents: {3}\nCompactor: {4}', '{0} · {1} · {2} 条消息\n子代理：{3}\n压缩模型：{4}'),
        brand, name, memory.root.length, `${config.subagent.provider}/${config.subagent.model} (${config.subagent.thinking})`, `${config.compactor.provider}/${config.compactor.model} (${config.compactor.thinking})`), 'info');
      const queuedReports = [...reports];
      if (!pendingImport(dir)) {
        const recover = (work: Promise<void>, what: string) => work.catch(error => ctx.ui.notify(t(lang, bi('{0}: {1}', '{0}：{1}'), what, errorText(error)), 'error'));
        // Only an interactive Pi picks cut-off subagents up: a one-shot headless run would stop them again as it exits.
        recovery = Promise.all([recover(children.recoverHandoffs(), t(lang, bi('Handoff recovery', '恢复交接'))), ...ctx.mode === 'tui' ? [recover(children.resumeCutOff(), t(lang, bi('Resuming subagents', '恢复子代理')))] : []]).then(() => {});
      }
      setImmediate(() => { if (active?.memory === memory && !pendingImport(dir)) for (const r of queuedReports) sendReport(r); });
    } catch (error) {
      await closeWindows?.(); closeWindows = undefined;
      unwatch?.(); unwatch = undefined;
      untitle?.(); untitle = undefined; title.clear();
      if (active && active.memory === openingMemory) {
        unmountNavigation?.(); unmountNavigation = undefined;
        await active.children.close(); active = undefined;
      }
      await openingMemory?.close();
      await unlock(); throw error;
    }
    return name; // the resolved name: a rename may have moved the profile since this session bound it
  };

  pi.on('session_start', async (_event, ctx) => {
    stopping = false;
    const lang = active?.config.lang ?? 'en';
    const entries = ctx.sessionManager.getEntries();
    const saved = entries.findLast(e => e.type === 'custom' && (e.customType === binding || e.customType === LEGACY_BINDING));
    const boundName = saved?.type === 'custom' && record(saved.data) && typeof saved.data.name === 'string' ? saved.data.name : undefined;
    // A session with conversation in it belongs to its profile. One that is only bound (a fresh `/infinite-chat profile` session) may still pick another.
    const settled = boundName !== undefined && entries.some(e => e.type === 'message' || e.type === 'custom_message');
    const requested = flag('profile');
    try {
      if (boundName && typeof requested === 'string' && requested !== boundName) throw new Error(`Session belongs to ${boundName}; cannot resume it as ${requested}.`);
      const agentId = flag('agent');
      if (agentId !== undefined) {
        if (typeof agentId !== 'string' || !agentId.trim()) throw new Error('--infinite-chat-agent requires an exact agent ID');
        if (ctx.mode !== 'tui') { process.exitCode = 1; throw new Error('--infinite-chat-agent requires interactive Pi (not print, JSON or RPC mode)'); }
        if (settled) throw new Error('This session already contains a main conversation. Open the agent in a fresh Pi session.');
        const name = boundName ?? (typeof requested === 'string' ? requested : undefined);
        if (!name) throw new Error('--infinite-chat-agent needs a profile: pass --infinite-chat-profile');
        remote = await openConnectedWindow(pi, ctx, name, text => title.show(t => ctx.ui.setTitle(t), text), agentId, undefined, lang);
        fault = undefined;
        // Pi sets its own title after session_start; retain the attached window title too.
        for (const ms of [0, 250, 1000]) setTimeout(() => title.reapply(), ms).unref();
        return;
      }
      let name = boundName ?? (typeof requested === 'string' ? requested : await chooseProfile(ctx));
      // Only plain `pi -p` joins: JSON and RPC output carry Pi's own events, which a joined reply would bypass.
      const connect = ctx.mode === 'print' ? connectMode() : 'off';
      if (connect === 'join' && !name) { process.exitCode = 1; throw new Error('--infinite-chat-connect join needs a profile: pass --infinite-chat-profile'); }
      for (;;) {
        if (!name) { status(ctx); return; }
        try {
          if (connect === 'join') joined = await joinProfile(name);
          else name = await openProfile(name, ctx); // a renamed profile re-binds the session to its new name
          break;
        } catch (error) {
          if (error instanceof ProfileBusyError && connect === 'auto') { joined = await joinProfile(name); break; }
          if (!(error instanceof ProfileBusyError) || ctx.mode !== 'tui') throw error;
          // A resumed conversation already belongs to this profile, so another profile needs a new session (/infinite-chat profile).
          // Older owners have no listing protocol. Keep their existing menu rather than failing startup.
          const listed = settled ? undefined : await listAttachableAgents(profilePath(name)).catch(() => undefined);
          const agents = listed ?? [];
          const hint = listed?.length === 0 ? t(lang, bi('\nNo background agents are running. Ask the main agent to start one.', '\n没有正在运行的后台代理。可以让主代理启动一个。')) : '';
          const labels = new Map(agents.map(agent => [t(lang, bi('Open subagent {0} · {1} · {2}', '打开子代理 {0} · {1} · {2}'), agent.id, agent.state, oneLine(agent.task).slice(0, 80)), agent.id]));
          // Show the resolved name: a session bound before a rename would otherwise title the dialog with the old name.
          const shown = renamedProfile(name) ?? name;
          // A resumed (settled) session lands here whenever its window is simply still open, which made Connect the
          // only way forward and habitual Enter attach to someone else's conversation. Offer the way out first.
          const choice = await ctx.ui.select(t(lang, bi('{0} is open in another window', '{0} 已在另一个窗口中打开'), shown) + `\n${error.owner}${hint}`,
            settled ? [t(lang, SWITCH), t(lang, CONNECT), ...labels.keys()] : [t(lang, CONNECT), ...labels.keys(), t(lang, BACK)]);
          const agentId = choice && labels.get(choice);
          if (agentId) {
            try {
              remote = await openConnectedWindow(pi, ctx, name, text => title.show(t => ctx.ui.setTitle(t), text), agentId, true, lang);
              fault = undefined;
              // An attached terminal saves no profile binding: its Pi session never persists, so there is nothing to resume.
              for (const ms of [0, 250, 1000]) setTimeout(() => title.reapply(), ms).unref();
              return;
            } catch (error) {
              ctx.ui.notify(errorText(error), 'error');
              continue; // It may have finished while the menu was open: refresh, never spawn a replacement.
            }
          }
          if (choice === t(lang, SWITCH)) {
            // The resumed conversation belongs to the busy profile: rebinding it here would rewrite another window's
            // session, and session_start has no newSession() to switch cleanly. Leave the session without a profile
            // and name the two paths that do work.
            status(ctx);
            ctx.ui.notify(t(lang, bi('This session stays bound to {0}. Run /infinite-chat profile to continue on another profile — the conversation forks, so the other window keeps its session — or /resume to pick a specific conversation.', '此会话仍绑定到 {0}。运行 /infinite-chat profile 可在另一配置档案上继续——对话会分叉，另一窗口保留其会话——或用 /resume 选择特定会话。'), shown), 'info');
            return;
          }
          if (choice === t(lang, CONNECT)) { remote = await openConnectedWindow(pi, ctx, name, text => title.show(t => ctx.ui.setTitle(t), text), undefined, undefined, lang); fault = undefined; break; }
          if (choice !== t(lang, BACK)) throw error;
          name = await chooseProfile(ctx);
        }
      }
      if (name !== boundName) pi.appendEntry(binding, { name });
    } catch (error) {
      if (active) await stop().catch(() => {});
      fault = errorText(error);
      // Pi reports a throwing handler on stderr (print) or as an extension_error event (RPC); notify there is a no-op or easy to miss.
      if (ctx.mode !== 'tui') throw error;
      ctx.ui.notify(fault, 'error');
    }
    // Pi sets its own title once every session_start handler has finished, so put ours back afterwards.
    for (const ms of [0, 250, 1000]) setTimeout(() => title.reapply(), ms).unref();
  });
  pi.on('session_info_changed', () => title.reapply()); // Pi retitles the tab on session renames, just before this.
  pi.on('session_shutdown', stop);
  // Pi shows nothing when a switch is cancelled, so say why and what lets it through.
  const blockSwitch = (command: string, ctx: ExtensionContext) => {
    const lang = active?.config.lang ?? 'en';
    const children = active?.children, runs = children?.active ? children.ids.flatMap(id => children.live(id)?.info ?? []) : [];
    const label = (run: RunInfo) => !isActiveRun(run) ? t(lang, bi('finishing', '收尾中')) : run.connected ? t(lang, bi('connected window', '连接窗口'))
      : run.state === 'paused' ? t(lang, bi('interrupted, waiting for you', '已中断，等待你')) : run.state === 'stopping' ? t(lang, bi('stopping', '停止中')) : t(lang, bi('working', '运行中'));
    const own = runs.filter(run => !run.connected), it = t(lang, own.length === 1 ? bi('it', '它') : bi('them', '它们'));
    const how = [
      ...own.length ? [own.some(run => run.state === 'paused') ? t(lang, bi('Open {0} in /infinite-chat agents and message {0} to resume, or press Ctrl+X twice to stop.', '在 /infinite-chat agents 中打开{0}并向{0}发消息以恢复，或按两次 Ctrl+X 停止。'), it)
        : t(lang, bi('Wait for {0} to finish, or open {0} in /infinite-chat agents and press Ctrl+X twice.', '等待{0}完成，或在 /infinite-chat agents 中打开{0}并按两次 Ctrl+X。'), it)] : [],
      ...runs.length > own.length ? [own.length || runs.length > 1 ? t(lang, bi('A connected window\'s agent ends when its window runs /complete or closes.', '连接窗口中的代理在其窗口运行 /complete 或关闭时结束。')) : t(lang, bi('It ends when that window runs /complete or closes.', '它在该窗口运行 /complete 或关闭时结束。'))] : [],
    ];
    const listed = () => runs.map(run => `${run.id} (${label(run)})`).join(', ');
    const why = remote && !remote.ended ? t(lang, bi('in a connected window. Run /complete to end this conversation, then open a new Pi window.', '在连接窗口中。运行 /complete 结束此对话，然后打开新的 Pi 窗口。'))
      : importing ? t(lang, bi('while an import is open. Close the import dialog or pause the import (Escape), then try again.', '导入对话框打开期间。请关闭导入对话框或暂停导入（Escape），然后重试。'))
      : !children?.active ? undefined
      : !runs.length ? t(lang, bi('while agents are starting or finishing. Try again in a moment.', '代理正在启动或结束。请稍后重试。'))
      : runs.length === 1 ? t(lang, bi('while 1 agent is active: {0}. {1}', '有 1 个代理正在运行：{0}。{1}'), listed(), how.join(' '))
      : t(lang, bi('while {0} agents are active: {1}. {2}', '有 {0} 个代理正在运行：{1}。{2}'), runs.length, listed(), how.join(' '));
    if (!why) return undefined;
    ctx.ui.notify(t(lang, bi('{0} is blocked {1}', '{0} 已被阻止：{1}'), command, why), 'warning');
    return { cancel: true };
  };
  pi.on('session_before_switch', (event, ctx) => blockSwitch(event.reason === 'new' ? '/new' : '/resume', ctx));
  pi.on('session_before_fork', (event, ctx) => blockSwitch(event.position === 'at' ? '/clone' : '/fork', ctx));
  pi.on('input', async (event, ctx) => {
    if (joined) {
      try {
        if (event.images?.length) throw new Error('Joining a running profile accepts text only; provide a file path for the agent to read.');
        await printReply(await joined.ask(event.text, ctx.cwd));
      } catch (error) { process.stderr.write(`InfiniteChat: ${errorText(error)}\n`); process.exitCode = 1; }
      return { action: 'handled' };
    }
    if (remote) {
      try {
        if (event.images?.length) throw new Error('Connected windows currently accept text only; provide a file path for the agent to read.');
        await remote.submit(event.text);
      } catch (error) { ctx.ui.notify(errorText(error), 'error'); ctx.ui.setEditorText(event.text); }
      return { action: 'handled' };
    }
    if (!active) {
      // Without a profile or flag, a headless run is plain Pi. A requested profile that failed to open refuses instead of running without memory.
      if (ctx.mode !== 'tui' && !fault) return { action: 'continue' };
      ctx.ui.notify(fault ?? 'Select a profile with /infinite-chat profile before chatting.', 'error'); return { action: 'handled' };
    }
    if (importing || pendingImport(active.dir)) { ctx.ui.notify(t(active.config.lang, bi('This profile has an import in progress. Use /infinite-chat import to resume or discard it, or switch profiles.', '此配置档案有导入正在进行。使用 /infinite-chat import 恢复或放弃，或切换配置档案。')), 'info'); return { action: 'handled' }; }
    if (event.source !== 'extension') {
      try { active.inbox.record(event.text, event.streamingBehavior !== undefined); }
      catch (error) { ctx.ui.notify(t(active.config.lang, bi('Could not save input: {0}', '无法保存输入：{0}'), errorText(error)), 'error'); return { action: 'handled' }; }
    }
    return { action: 'continue' };
  });
  const startRun = (ctx: ExtensionContext) => {
    flush(); run = []; logged = 0; keep = 0; view = undefined; runStarted = true;
    const config = active?.config;
    previous = config?.previousExchange ? previousExchange(ctx.sessionManager.getBranch(), config.previousExchangeKB * 1000) : [];
    pi.appendEntry(RUN_BOUNDARY, { state: 'start' });
  };
  // A report sent while Pi is idle starts its run without before_agent_start; it reuses the last built prompt.
  pi.on('agent_start', (_event, ctx) => {
    working = true; showTitle(ctx);
    main?.end(); main = active?.meter.start('main');
    if (active && !runStarted) startRun(ctx);
  });
  pi.on('before_agent_start', (event, ctx) => {
    if (!active) return; // Plain Pi run: leave Pi's own prompt untouched.
    startRun(ctx);
    const a = required();
    // Pi's own prompt sections (AGENTS.md files, skills, cwd) stay; the profile's instructions go last.
    syncSearch(a.config);
    event.systemPromptOptions.customPrompt = allowSearch(`${MASTER}\n\n${modelsHint(a.config.subagent)}\n\n${VIEW_DOC}${a.config.previousExchange ? CONTINUITY : ''}${a.config.memorySearch ? SEARCH_DOC : ''}`, a.config.memorySearch);
    event.systemPromptOptions.sections.instructions = `${instructions(a.dir)}\n\n${IMPORT_GUIDANCE}`;
    refreshContextFiles(event.systemPromptOptions);
    prompt = event.systemPrompt;
  });
  const DUPLICATE_REPORT = '(duplicate report, already delivered)';
  /** Waits for the view's summaries before the main agent asks anything, with the profile's budget ("Summary wait", 0: as long as it
 * takes). Over budget the turn goes on: the lines still unbuilt say so in the view and can be zoomed, and they finish in the background. */
  const settle = async (a: Active, ctx: ExtensionContext) => {
    main?.at({ kind: 'waiting', detail: () => t(a.config.lang, bi('{0} building', '{0} 个在压'), a.memory.active) });
    try { return await a.memory.settle(ctx.signal, 'turn', a.config.waitSeconds * 1000); }
    finally { main?.at(IDLE); }
  };
  pi.on('message_end', async (event, ctx) => {
    if (event.message.role === 'assistant') main?.at(IDLE);
    if (!active || !runStarted) return;
    const bounded = boundedMessage(event.message);
    const message = asUser(bounded);
    // Before the message is logged, so the image its text names is already there for zoom; zoom's own images are kept already.
    if (message.role === 'user' || message.role === 'toolResult' && message.toolName !== 'zoom') {
      try { await saveImages(active.memory.store, message.content, piShrink); }
      catch (error) { ctx.ui.notify(t(active.config.lang, bi('InfiniteChat could not keep an image: {0}', 'InfiniteChat 无法保留图像：{0}'), errorText(error)), 'warning'); }
    }
    if (!active) return;
    if (message.role === 'user') {
      try {
        const text = textContent(message.content);
        // A report is shown as our custom message, or sent as plain text before the first run has a prompt to reuse.
        if (bounded.role === 'custom' && bounded.customType === REPORT_TYPE || reports.some(r => !r.batch && r.text === text)) {
          // A report sent again after a lost steer can still arrive twice (Pi kept the old steer after an abort): drop the extra copy.
          // Copies are counted, so a later report that happens to repeat an earlier text still arrives.
          const receipt = reportReceipt(text), copies = run.slice(logged).filter(m => receipts.get(m) === receipt).length;
          if (reports.filter(r => !r.batch && r.text === text).length <= copies && (copies > 0 || active.memory.root.some(e => e.receipt === receipt)))
            return { message: piMessage(bounded.role === 'custom' ? { ...bounded, content: DUPLICATE_REPORT, display: false } : { ...message, content: DUPLICATE_REPORT }) };
          receipts.set(message, receipt);
        } else {
          // The inbox journaled the typed input: match without image references or Pi's image notes.
          const typed = typedText(message.content), skill = parseSkillBlock(typed.bare);
          let receipt = active.inbox.claim(typed.text) ?? active.inbox.claim(typed.bare)
            ?? (skill ? active.inbox.claimSkill(skill.name, skill.userMessage) : undefined);
          if (!receipt) { active.inbox.record(text); receipt = active.inbox.claim(text); }
          if (receipt) receipts.set(message, receipt);
        }
      } catch (error) { ctx.abort(); fault = errorText(error); ctx.ui.notify(fault, 'error'); }
    }
    run.push(message);
    if (view !== undefined) {
      try { flush(); } catch (error) { ctx.abort(); fault = errorText(error); ctx.ui.notify(fault, 'error'); }
    }
    if (bounded !== event.message) return { message: piMessage(bounded) };
  });
  // The main agent's status line: what it streams and the tool it runs between requests. A request's first delta and a
  // tool's start are events; a request that stalls produces none, which is what the clock is for.
  pi.on('message_start', (event, ctx) => { if (event.message.role === 'assistant') { mainProgress = new Tally(main); main?.restart(); status(ctx); } });
  pi.on('message_update', event => { if (event.message.role === 'assistant') mainProgress?.read(event.message); });
  pi.on('tool_execution_start', (event, ctx) => { main?.at({ kind: 'tool', name: event.toolName }); status(ctx); });
  // A taskflow run is a segment of its own while its tool call runs. taskflow reports the whole run about eight times a
  // second; the segment reads the latest report when drawn, so the second's tick and the phase changes redraw it, not
  // every report. A flow nested in a phase reports under its own runId and is left to the run that holds it.
  pi.on('tool_execution_update', event => {
    const state = taskflowUpdate(event);
    if (!state) return;
    const flow = flows.get(event.toolCallId);
    if (flow) { if (state.runId === flow.run.state.runId) flow.run.state = state; return; }
    if (!active) return;
    const run = { state, durations: phaseDurations(findRunsDir(state.cwd), state.flowName, state.runId), lang: active.config.lang };
    const ticket = active.meter.start(`tf ${state.flowName}`, { kind: 'report', text: () => taskflowLine(run.state, run.durations, Date.now(), run.lang) });
    flows.set(event.toolCallId, { ticket, run });
  });
  pi.on('tool_execution_end', (event, ctx) => {
    const flow = flows.get(event.toolCallId);
    if (flow) { flow.ticket.end(); flows.delete(event.toolCallId); }
    main?.at(IDLE); status(ctx);
  });
  pi.on('context_with_system', async (event, ctx) => {
    try {
      if (!active) return; // Plain Pi run: pass context through unmodified.
      const a = required();
      if (importing || pendingImport(a.dir)) throw new Error(t(a.config.lang, bi('Profile is unavailable while importing.', '导入期间配置档案不可用。')));
      if (fault) throw new Error(fault);
      let inTime = true; // false once a wait for summaries ran out of its budget
      if (view === undefined) {
        // A misconfigured summarizer retries forever, so say why instead of spinning silently.
        let shown: string | undefined;
        const show = () => {
          const error = a.memory.lastError;
          const text = t(a.config.lang, bi('Waiting for InfiniteChat summaries…', '正在等待 InfiniteChat 摘要…'))
            + (error ? t(a.config.lang, bi(' failing: {0}{1}', '，失败：{0}{1}'), oneLine(error), error.includes('/infinite-chat') ? '' : t(a.config.lang, bi(' (see /infinite-chat model)', '（见 /infinite-chat model）'))) : '');
          if (text !== shown) ctx.ui.setWorkingMessage(shown = text);
        };
        show();
        waiting = show;
        const unsubscribe = a.memory.onChange(show);
        try { inTime = await settle(a, ctx); } finally { waiting = undefined; unsubscribe(); ctx.ui.setWorkingMessage(); }
        if (!inTime) ctx.ui.notify(t(a.config.lang, bi('InfiniteChat stopped waiting for {1} summaries after {0}s: the turn goes on, and they finish in the background. Lines not summarized yet say so; zoom them when needed.', 'InfiniteChat 等待 {1} 条摘要超过 {0} 秒：本轮继续，摘要在后台完成。尚未摘要的行会标出，需要时请 zoom。'), a.config.waitSeconds, a.memory.pending), 'warning');
        view = a.memory.render(); // Capture old history before logging the new input.
        flush();
      }
      // Extensions that run after ours (Pi's built-in MCP adds <mcp_servers>) still change the prompt; send what Pi has now.
      // A prompt without our preamble (a report run started while Pi was idle) keeps the last one we built.
      const current = ctx.getSystemPrompt();
      if (current.startsWith(MASTER.slice(0, 40))) prompt = current;
      // A turn past its budget moves its steps into the view, keeping the task and the last tool call whole (#146).
      const refresh = refreshPoint(run, keep, refreshBudget(ctx.model?.contextWindow, refreshFraction(a.config.refreshAt)));
      if (refresh) {
        const { cut, size } = refresh, began = Date.now();
        ctx.ui.setWorkingMessage(t(a.config.lang, bi('InfiniteChat: moving this turn\'s {0}k tokens into memory…', 'InfiniteChat：正在把本轮的 {0}k 个 token 移入记忆…'), Math.round(size / 4000)));
        try { flush(); inTime = await settle(a, ctx); } finally { ctx.ui.setWorkingMessage(); }
        view = a.memory.render(); keep = cut;
        ctx.ui.notify(inTime
          ? t(a.config.lang, bi('InfiniteChat moved {0}k tokens of this turn into memory ({1}s).', 'InfiniteChat 已把本轮的 {0}k 个 token 移入记忆（{1} 秒）。'), Math.round(size / 4000), ((Date.now() - began) / 1000).toFixed(1))
          : t(a.config.lang, bi('InfiniteChat moved {0}k tokens of this turn into memory after {1}s, {2} summaries still pending in the background.', 'InfiniteChat 等待 {1} 秒后把本轮的 {0}k 个 token 移入记忆，{2} 条摘要仍在后台进行。'), Math.round(size / 4000), ((Date.now() - began) / 1000).toFixed(1), a.memory.pending), 'info');
      }
      // Built on every call, unlike the view, so it is never out of date; it goes last, after everything cached.
      return { messages: piMessages(buildContext(event.messages, refreshedRun(run, keep, TURN_REFRESHED), view, promptFor(prompt, a.config), previous, atWork(a.children.working))) };
    } catch (error) {
      // Pi catches extension errors. Explicitly abort so it cannot fall back to old context.
      ctx.abort();
      try { flush(); } catch (persistenceError) { fault = errorText(persistenceError); }
      ctx.ui.notify(errorText(error), 'error');
      return { messages: [{ role: 'system', content: 'InfiniteChat context unavailable. Stop.', timestamp: 0 }] };
    }
  });
  // The request is on its way from here, before Pi's first event: a gateway that never answers shows as no output.
  pi.on('before_provider_request', (event, ctx) => { main?.at(STREAMING); return ctx.model?.api === 'anthropic-messages' ? cachePayload(event.payload) : event.payload; });
  pi.on('cache_warming_decision', () => ({ action: 'stop' }));
  pi.on('session_before_compact', (_event, ctx) => {
    ctx.ui.notify(t(active?.config.lang ?? 'en', bi('InfiniteChat manages history between turns. Pi compaction is disabled; an exceptionally long single run may require stopping and continuing in a new turn.', 'InfiniteChat 在轮次之间管理历史。Pi 压缩已禁用；特别长的单轮可能需要停止并在新一轮继续。')), 'info');
    return { cancel: true };
  });
  const collectUsage = (ctx: ExtensionContext) => {
    try { active?.usage.backfill(ctx.sessionManager.getEntries(), ctx.sessionManager.getSessionId()); }
    catch (error) { ctx.ui.notify(t(active?.config.lang ?? 'en', bi('Could not save usage: {0}', '无法保存用量：{0}'), errorText(error)), 'error'); }
  };
  pi.on('turn_end', (_event, ctx) => collectUsage(ctx));
  pi.on('agent_settled', async (_event, ctx) => {
    collectUsage(ctx);
    try { flush(); active?.inbox.dropReturned(); } catch (error) { fault = errorText(error); ctx.ui.notify(fault, 'error'); }
    // A report steered into this run that never reached it (Esc or a dequeue cleared Pi's queue) is sent again, now as its own turn.
    if (active && !fault && !stopping) for (const r of reports) if (r.steered && !r.batch) sendReport(r);
    if (runStarted) pi.appendEntry(RUN_BOUNDARY, { state: 'end' });
    runStarted = false;
    main?.end(); main = undefined; mainProgress = undefined; // before the last render, so a settled line shows nothing at work
    status(ctx);
    working = false; showTitle(ctx);
    if (active) {
      const dir = active.dir, lang = active.config.lang;
      checkpoints = checkpoints.then(() => checkpoint(dir)).catch(error => ctx.ui.notify(t(lang, bi('Local checkpoint failed: {0}', '本地检查点失败：{0}'), errorText(error)), 'error'));
      await checkpoints;
    }
  });
  registerConnectedRenderer(pi);
  registerReportRenderer(pi);
  const [zoom, date] = memoryTools(() => required().memory, id => required().children.transcript(id));
  pi.registerTool(zoom); pi.registerTool(date);
  pi.registerTool({ ...searchTool(() => required().memory), defaultActive: false });
  pi.registerTool(askTool({
    memory: () => required().memory, runs: id => required().children.transcript(id),
    choice: () => required().config.compactor,
    onUsage: (message, session) => required().usage.compression(message, 'ask', session),
    meter: () => active?.meter,
  }));
  // The tool and its prompt line change together, once per toggle, so the cached prefix is otherwise stable.
  // Synced on save too: a report turn started while idle reuses the tool set without before_agent_start.
  const syncSearch = ({ memorySearch }: ProfileConfig) => {
    const tools = pi.getActiveTools();
    if (tools.includes('search') !== memorySearch) pi.setActiveTools(memorySearch ? [...tools, 'search'] : tools.filter(name => name !== 'search'));
  };
  pi.registerTool({ name: 'spawn', label: 'Spawn background agents',
    description: 'Start background subagents, returning IDs immediately. Use only when the user asks. Give each task the cwd of the project it works on, so the subagent starts there with that project\'s AGENTS.md. Leave a task\'s model unset for the profile\'s default; name one only when the user asks, with an id from models(). Each receives the current memory view and read-only zoom/date. Whether children may delegate further, and how many agents may run at once, is set per profile. Completion reports arrive automatically; never poll or sleep waiting for them.',
    parameters: Type.Object({ tasks: TASKS }),
    async execute(_id, args, signal, _update, ctx) {
      const text = await required().children.start(args.tasks, ctx.cwd, signal); status(ctx);
      return result(text);
    },
  });
  pi.registerTool(modelsTool(() => required().children));
  pi.registerTool({ name: 'tell', label: 'Tell background agent', description: 'Send a message to a subagent. A running one gets it at its next tool boundary. A finished one you started is resumed with its earlier conversation, and its new report arrives automatically.',
    parameters: Type.Object({ id: Type.String(), message: Type.String() }),
    async execute(_id, args) { return result(await required().children.tell(args.id, args.message)); },
  });

  /** The settings page's options: every model Pi is logged in to, with the thinking levels it takes, sorted so each provider's models sit together. */
  const settingsOptions = (ctx: ExtensionContext, a: Active) => ({ profile: a.name, config: a.config,
    models: ctx.modelRegistry.getAvailable().map(m => ({ name: `${m.provider}/${m.id}`, thinking: getSupportedThinkingLevels(m) })).sort((x, y) => x.name.localeCompare(y.name)),
    save: (config: ProfileConfig) => { saveConfig(a.dir, config); syncSearch(config); } });
  const pickModel = async (ctx: ExtensionContext, role: 'compactor' | 'subagent') => {
    const a = required();
    if (ctx.mode !== 'tui') throw new Error(t(a.config.lang, bi('Choosing a model requires interactive Pi. Edit config.json in the profile directory instead.', '选择模型需要交互式 Pi。请改为编辑配置档案目录下的 config.json。')));
    const choice = await showModelPicker(ctx, role, settingsOptions(ctx, a));
    if (choice) ctx.ui.notify(t(a.config.lang, bi('{0}: {1}/{2} ({3}); applies to new calls.', '{0}：{1}/{2}（{3}）；对新调用生效。'),
      t(a.config.lang, role === 'compactor' ? bi('compactor', '压缩模型') : bi('subagent', '子代理')), choice.provider, choice.model, choice.thinking), 'info');
  };
  const inspect = async (ctx: ExtensionContext, page: InspectorPage) => {
    if (inspectorController) return;
    const controller = new AbortController();
    try {
      const a = required();
      if (ctx.mode !== 'tui') throw new Error(t(a.config.lang, bi('The inspector requires interactive Pi.', '检查器需要交互式 Pi。')));
      if (importing) throw new Error(t(a.config.lang, bi('Close the import dialog before opening the inspector.', '请先关闭导入对话框再打开检查器。')));
      inspectorController = controller;
      const signal = inspectorController.signal;
      const action = await showInspector(ctx, { profile: a.name, session: ctx.sessionManager.getSessionId(), children: a.children, usage: a.usage, memory: a.memory, page, signal, lang: a.config.lang,
        refreshUsage: () => { collectUsage(ctx); try { a.children.collectUsage(); } catch (error) { ctx.ui.notify(t(a.config.lang, bi('Could not save child usage: {0}', '无法保存子代理用量：{0}'), errorText(error)), 'error'); } },
      });
      if (signal.aborted) return;
      if (action === 'model') await pickModel(ctx, 'subagent');
      else if (action) await showAgentView(ctx, { id: action.open, children: a.children, signal });
    } catch (error) { ctx.ui.notify(errorText(error), 'error'); }
    finally { if (inspectorController === controller) inspectorController = undefined; }
  };
  pi.registerShortcut(shortcut, { description: 'Inspect InfiniteChat agents, usage and background activity', handler: ctx => inspect(ctx, 'agents') });
  const command = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    const lang = active?.config.lang ?? 'en';
    if (remote && !remote.ended) { ctx.ui.notify(t(lang, bi('Manage this profile in its original window. Here use /tell-main or /complete.', '请在原窗口管理此配置档案。此处请使用 /tell-main 或 /complete。')), 'info'); return; }
    if (importing) throw new Error(t(lang, bi('Close the import dialog before changing profile settings.', '请先关闭导入对话框再更改配置档案设置。')));
    let action = args.trim();
    if (!action) {
      const a = active;
      action = await showMenu(ctx, brand, a && { profile: a.name, messages: a.memory.root.length, pending: a.memory.pending,
        compactor: a.config.compactor, agents: a.config.subagent, error: a.memory.lastError }, a?.config.lang) ?? '';
    }
    if (action === 'import') {
      const a = required();
      if (!ctx.hasUI) throw new Error(t(a.config.lang, bi('/infinite-chat import requires interactive Pi.', '/infinite-chat import 需要交互式 Pi。')));
      if (!ctx.isIdle() || a.children.active || reports.length) throw new Error(t(a.config.lang, bi('Finish active work and pending reports before importing.', '请先完成正在进行的工作和待处理的报告再导入。')));
      importing = true; importController = new AbortController(); let closed = false;
      status(ctx);
      const signal = importController.signal;
      importTask = (async () => {
        let job = pendingImport(a.dir);
        if (job) {
          const selected = await ctx.ui.select(t(lang, bi('Paused {0} import · {1} new messages', '{0}导入已暂停 · {1} 条新消息'), t(lang, job.mode === 'append' ? bi('append', '追加') : bi('rebuild', '重建')), job.added),
            [t(lang, bi('Resume import', '恢复导入')), t(lang, bi('Discard staged import', '放弃已暂存的导入')), t(lang, bi('Cancel', '取消'))], { signal });
          if (selected === t(lang, bi('Discard staged import', '放弃已暂存的导入'))) {
            if (await ctx.ui.confirm(t(lang, bi('Discard import?', '放弃导入？')), t(lang, bi('Original memory stays unchanged. Staged summaries will be removed.', '原记忆保持不变。已暂存的摘要将被移除。')), { signal })) { signal.throwIfAborted(); discardImport(a.dir); }
            return;
          }
          if (selected !== t(lang, bi('Resume import', '恢复导入'))) return;
        } else {
          const plan = await chooseImport(ctx, a.name, a.memory, `${a.config.compactor.provider}/${a.config.compactor.model} (${a.config.compactor.thinking})`, signal);
          if (!plan) return;
          signal.throwIfAborted();
          flush(); a.inbox.recover(a.memory); await checkpoints; await a.memory.close(); closed = true;
          signal.throwIfAborted();
          job = prepareImport(a.dir, a.memory, plan.entries, plan.mode);
          if (!job) return;
        }
        if (!closed) { await a.memory.close(); closed = true; }
        const compress = createCompressor(piChat(ctx.modelRegistry), () => a.config.compactor, message => {
          a.usage.compression(message, 'import', ctx.sessionManager.getSessionId());
        }, () => a.config.summaryAcceptBytes);
        const completed = await showProgress(ctx, job, (signal, progress) => runImport(a.dir, compress, signal, a.config.jobs, progress), signal);
        ctx.ui.notify(completed ? t(lang, bi('Imported {0} messages into {1}. Previous memory retained at {2}.', '已将 {0} 条消息导入 {1}。之前的记忆保留在 {2}。'), job.added, a.name, job.previous === '.' ? a.dir : join(a.dir, job.previous))
          : t(lang, bi('Import paused. Use /infinite-chat import to resume. Other profiles remain available.', '导入已暂停。使用 /infinite-chat import 恢复。其他配置档案仍可用。')), 'info');
      })();
      let failure: unknown;
      try { await importTask; } catch (error) { failure = error; }
      finally { importing = false; importTask = undefined; importController = undefined; ctx.ui.setWidget('infinite-chat-import', undefined); }
      if (closed && !stopping) await ctx.newSession({ setup: async manager => { manager.appendCustomEntry(binding, { name: a.name }); } });
      else status(ctx);
      if (failure) throw failure;
      return;
    }
    const named = /^profile\s+(\S+)$/.exec(action)?.[1];
    if (ctx.mode !== 'tui' && (named || action === 'profile')) {
      // RPC and SDK hosts (Pi Web) have no picker and may not support ctx.newSession(), so a still-empty session binds in place.
      const first = `Run /infinite-chat profile ${named ?? '<name>'} as the first message of a new session, or start Pi with --infinite-chat-profile <name>.`;
      if (!named || active || remote || joined || ctx.sessionManager.getEntries().some(e => e.type === 'message' || e.type === 'custom_message')) throw new Error(first);
      // As with a requested profile: one that fails to open blocks prompts instead of running without memory.
      const opened = await openProfile(named, ctx).catch(error => { fault = errorText(error); throw error; });
      pi.appendEntry(binding, { name: opened });
      return;
    }
    if (action === 'sessions') {
      if (ctx.mode !== 'tui') throw new Error('/infinite-chat sessions requires interactive Pi. Use pi -r or /resume.');
      if (!ctx.isIdle() || active?.children.active) throw new Error(t(lang, bi('Finish or stop active work before switching sessions.', '请先完成或停止正在进行的工作再切换会话。')));
      const current = ctx.sessionManager.getSessionFile();
      const items = (await listSessions(ctx.cwd)).filter(item => item.path !== current);
      if (!items.length) { ctx.ui.notify(t(lang, bi('No other sessions in this directory yet. They appear here once conversations have messages.', '此目录还没有其他会话。有对话消息后会显示在这里。')), 'info'); return; }
      const label = (item: SessionSummary) => {
        const at = new Date(item.mtimeMs), two = (n: number) => String(n).padStart(2, '0');
        const when = `${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
        const mark = item.resolved === active?.name ? t(lang, bi(' · open here', ' · 在此打开')) : item.owner !== undefined ? t(lang, bi(' · busy', ' · 占用中'))
          : item.legacy ? t(lang, bi(' · legacy', ' · 旧版')) : item.missing ? t(lang, bi(' · missing profile', ' · 配置档案缺失')) : '';
        const size = t(lang, item.userMessages === 1 ? bi('{0} msg', '{0} 条消息') : bi('{0} msgs', '{0} 条消息'), item.userMessages);
        return `${when} · ${item.resolved ?? t(lang, bi('(no profile)', '（无配置档案）'))}${mark} · ${size}${item.preview ? ` · ${item.preview}` : ''}`;
      };
      const labels = items.map(label);
      const picked = await ctx.ui.select(t(lang, bi('Resume which session? (newest first)\nThe profile follows the session: this one is released, the bound one opens.', '恢复哪个会话？（最新优先）\n配置档案跟随会话：当前会话被释放，被绑定的配置档案将打开。')), labels);
      if (picked === undefined) return;
      const item = items[labels.indexOf(picked)];
      if (!item) return;
      // session_shutdown releases this window's profile; the new session's session_start opens its bound one —
      // rename and legacy conversion follow, and a held profile lands in the busy dialog with its way out first.
      const switched = await ctx.switchSession(item.path);
      if (switched?.cancelled) return;
      return;
    }
    if (action === 'profile') {
      if (!ctx.isIdle() || active?.children.active) throw new Error(t(lang, bi('Finish or stop active work before switching profiles.', '请先完成或停止正在进行的工作再切换配置档案。')));
      const selected = await chooseProfile(ctx);
      if (!selected || selected === active?.name) return;
      // Switching profiles keeps this window's conversation: the old profile is torn down, the new one opens, and
      // the session re-binds in place (the latest binding wins on resume) — no fresh session, nothing cleared.
      // One state must not rebind: a session bound to a profile another window is running (after "Open a different
      // profile instead") shows that window's conversation — rewriting it would hijack the other window's session.
      // The pick forks the transcript into a new session file bound to it instead, so this window keeps the
      // history and the other window keeps its session; only an unforkable (unpersisted) session starts fresh.
      const entries = ctx.sessionManager.getEntries();
      const saved = entries.findLast(e => e.type === 'custom' && (e.customType === binding || e.customType === LEGACY_BINDING));
      const bound = saved?.type === 'custom' && record(saved.data) && typeof saved.data.name === 'string' ? saved.data.name : undefined;
      if (active === undefined && bound !== undefined && bound !== selected
        && await profileOwner(renamedProfile(bound) ?? bound) !== undefined) {
        const shown = renamedProfile(selected) ?? selected;
        const pickedOwner = await profileOwner(shown);
        if (pickedOwner) { ctx.ui.notify(t(lang, BUSY_ELSEWHERE, shown, pickedOwner), 'error'); return; }
        const source = ctx.sessionManager.getSessionFile();
        let forked: string | undefined;
        try { forked = source ? forkSessionFile(source, selected) : undefined; } catch { forked = undefined; }
        if (forked) {
          // Deliberately no toast: the session replacement re-renders the transcript when it completes, wiping
          // anything rendered during it, and the captured ctx is stale afterwards. The outcome is self-evident —
          // the status bar shows the new profile, the transcript is intact, and the original stays listed in
          // /infinite-chat sessions under its own profile.
          await ctx.switchSession(forked);
          return;
        }
        ctx.ui.notify(t(lang, bi('Switched to {0} in a fresh session: this conversation stays bound to {1} and is open in another window.', '已在新会话中切换到 {0}：此对话仍绑定到 {1}，并在另一窗口打开。'), selected, bound), 'info');
        await ctx.newSession({ setup: async manager => { manager.appendCustomEntry(binding, { name: selected }); } });
        return;
      }
      // A busy pick is refused before anything is torn down, so the current profile stays open and usable.
      const shown = renamedProfile(selected) ?? selected;
      const owner = await profileOwner(shown);
      if (owner) { ctx.ui.notify(t(lang, BUSY_ELSEWHERE, shown, owner), 'error'); return; }
      const previous = active?.name;
      await stop();
      stopping = false; // this session continues on the new profile
      try {
        const opened = await openProfile(selected, ctx);
        if (opened !== bound) pi.appendEntry(binding, { name: opened });
        status(ctx); showTitle(ctx);
        ctx.ui.notify(t(lang, bi('Switched to {0}. The conversation continues on this profile.', '已切换到 {0}。对话在此配置档案上继续。'), opened), 'info');
      } catch (error) {
        ctx.ui.notify(t(lang, bi('Cannot switch to {0}: {1}', '无法切换到 {0}：{1}'), selected, errorText(error)), 'error');
        if (previous) await openProfile(previous, ctx).catch(() => {}); // put the old profile back
        status(ctx); showTitle(ctx);
      }
      return;
    }
    if (action === 'settings') {
      const a = required();
      if (ctx.mode !== 'tui') throw new Error(t(a.config.lang, bi('/infinite-chat settings requires interactive Pi. Edit config.json in the profile directory instead.', '/infinite-chat settings 需要交互式 Pi。请改为编辑配置档案目录下的 config.json。')));
      // Switching Language closes the page with a sentinel; reopen so every row re-renders in the new language.
      for (let again = await showSettings(ctx, settingsOptions(ctx, a)); again === 'lang'; again = await showSettings(ctx, settingsOptions(ctx, a)));
      return;
    }
    if (action === 'model') return pickModel(ctx, 'compactor');
    if (action === 'agents model') return pickModel(ctx, 'subagent');
    if (action === 'agents' || action === 'usage' || action === 'activity') return inspect(ctx, action);
    if (action === 'instructions') {
      const a = required();
      const edited = await ctx.ui.editor(`${a.name} · AGENTS.md`, instructions(a.dir));
      if (edited !== undefined) { atomicWrite(join(a.dir, 'AGENTS.md'), edited); ctx.ui.notify(t(a.config.lang, bi('Saved. Applies to the next turn and newly spawned agents.', '已保存。对下一轮和新启动的代理生效。')), 'info'); }
      return;
    }
    if (action === 'browse') {
      const a = required(), file = exportBrowser(a.memory, a.name, a.dir, a.config.lang);
      // explorer.exe exits 1 even when it opened the file, so only its launch failing counts there.
      if (ctx.hasUI) execFile(isWindows ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open', [file], error => { if (error && (!isWindows || error.code === 'ENOENT')) ctx.ui.notify(t(a.config.lang, bi('Open {0}', '打开 {0}'), file), 'info'); });
      ctx.ui.notify(file, 'info'); return;
    }
    if (action) throw new Error(t(lang, bi('Use /infinite-chat [profile|sessions|settings|model|agents|usage|activity|instructions|browse|import].', '请使用 /infinite-chat [profile|sessions|settings|model|agents|usage|activity|instructions|browse|import]。')));
  };
  pi.registerCommand('complete', { description: 'End this connected conversation and hand off to the main agent', handler: async (_args, ctx) => {
    if (!remote) { ctx.ui.notify(t(active?.config.lang ?? 'en', bi('/complete is for connected subagent windows.', '/complete 用于连接的子代理窗口。')), 'info'); return; }
    try { await remote.complete(); } catch (error) { ctx.ui.notify(errorText(error), 'error'); }
  } });
  pi.registerCommand('tell-main', { description: 'Send a message to the main agent from this connected window', handler: async (args, ctx) => {
    if (!remote) { ctx.ui.notify(t(active?.config.lang ?? 'en', bi('/tell-main is for connected subagent windows.', '/tell-main 用于连接的子代理窗口。')), 'info'); return; }
    try { await remote.tell(args); } catch (error) { ctx.ui.notify(errorText(error), 'error'); }
  } });
  pi.registerCommand('infinite-chat', { description: 'InfiniteChat profiles, settings, models, agents, instructions, memory browser, and imports',
    getArgumentCompletions: prefix => ['profile', 'settings', 'model', 'agents', 'agents model', 'usage', 'activity', 'instructions', 'browse', 'import'].filter(s => s.startsWith(prefix)).map(value => ({ value, label: value })),
    handler: async (args, ctx) => { try { await command(args, ctx); } catch (error) { ctx.ui.notify(errorText(error), 'error'); } },
  });
}
