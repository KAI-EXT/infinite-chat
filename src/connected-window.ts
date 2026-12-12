import { getMarkdownTheme, keyText, UserMessageComponent, type ExtensionAPI, type ExtensionContext, type Theme } from '@earendil-works/pi-coding-agent';
import { Container, Editor, getKeybindings, Loader, Markdown, Spacer, TruncatedText, TuiAltScreen, TuiMainScreen, type Component, type TUI } from '@earendil-works/pi-tui';
import type { Msg } from './types.ts';
import { piMessage, piMessages } from './pi-messages.ts';
import { connectWindow, type LiveState, type WindowEvent } from './window-bridge.ts';
import { profilePath } from './profiles.ts';
import { TranscriptView } from './agent-view.ts';
import { isReport, reportBox } from './report-message.ts';
import { statusState, windowTitle, type WindowState } from './title.ts';
import { bi, t, type Bi, type Lang } from './i18n.ts';

/** `turn` is one finished reply of the agent with the results of its tool calls, drawn like Pi draws its own turns. */
type Details = { from?: WindowEvent['from']; turn?: Msg[] };

/**
 * One transcript for the window, shared by the chat and the live widget, so tool calls keep their timings when they settle into the chat.
 * Pi's built-in tools keep their own renderers. Other tools' definitions live in the owner's process, out of reach here, so they get the
 * look Pi gives any registered tool without a renderer (`spawn tasks=[…]`) instead of the raw-JSON look of an unknown one.
 */
let transcript: TranscriptView | undefined;
const transcriptOn = (tui: TUI) => new TranscriptView(tui, process.cwd(), () => ({}));
const view = (tui: TUI) => transcript ??= transcriptOn(tui);
/** Turns drawn before this window has a live view (after /reload) still get their tool boxes; there is just no live screen to redraw. */
let detached: TranscriptView | undefined;
const NO_SCREEN = { requestRender() {} } as unknown as TUI;

/** The conversation itself renders like a normal chat; everything else keeps Pi's boxed custom-message look. */
export function registerConnectedRenderer(pi: ExtensionAPI) {
  pi.registerMessageRenderer<Details>('infinite-chat-connected', (message, { expanded, outputPad }, theme) => {
    const text = typeof message.content === 'string' ? message.content : '';
    if (message.details?.from === 'user') return new UserMessageComponent(text, getMarkdownTheme(), outputPad);
    const turn = message.details?.turn;
    if (turn) {
      const shown = transcript ?? (detached ??= transcriptOn(NO_SCREEN));
      shown.setExpanded(expanded);
      const container = new Container();
      for (const part of shown.build('', piMessages(turn))) container.addChild(part);
      return container;
    }
    if (message.details?.from === 'agent') return new Markdown(text.trim(), outputPad, 0, getMarkdownTheme());
    // Reports from the agent's own subagents get the same dark box as in the main window.
    return isReport(text) ? reportBox(text, outputPad, theme) : undefined;
  });
}

const toolCalls = (message: Msg) => message.role === 'assistant' ? message.content.flatMap(part => part.type === 'toolCall' ? [part.id] : []) : [];

/** What normally sits at the bottom of Pi's chat while it works: the streaming reply, running tools, the working spinner and your queued messages. */
class LiveTurn implements Component {
  private readonly loader: Loader;
  private readonly body = new Container();
  private readonly queued = new Container();
  private spinning = false;
  turn: Msg[] = [];
  live?: LiveState;
  constructor(readonly tui: TUI, private readonly theme: Theme, private readonly lang: Lang = 'en') {
    this.loader = new Loader(tui, text => theme.fg('accent', text), text => theme.fg('muted', text), t(lang, bi('Working', '工作中')));
    // Running tools show their elapsed time, which only moves when they are redrawn.
    this.timer = setInterval(() => { if (this.live?.tools.length) this.update(); }, 1000); this.timer.unref();
  }
  private readonly timer: ReturnType<typeof setInterval>;
  update() {
    const streaming = this.live?.streaming;
    const running = new Map((this.live?.tools ?? []).map(t => [t.id, { output: t.output, started: t.started }] as const));
    this.body.clear();
    for (const part of view(this.tui).build('', piMessages(streaming ? [...this.turn, streaming] : this.turn), streaming ? piMessage(streaming) : undefined, running)) this.body.addChild(part);
    const state = this.live?.state;
    // Waiting with no agents of its own means it is waiting for you, so nothing spins, like an idle Pi.
    const agents = this.live?.agents ?? 0;
    const spin = !!state && statusState(state, agents) === 'working';
    // Owners that send `queued` also take Esc; older ones would drop the connection on it.
    const interrupt = this.live?.queued ? t(this.lang, bi(` (${keyText('app.interrupt')} to interrupt)`, `（${keyText('app.interrupt')} 中断）`)) : '';
    this.loader.setMessage(state === 'waiting' ? t(this.lang, agents === 1 ? bi('Waiting for 1 agent', '等待 1 个代理') : bi('Waiting for {0} agents', '等待 {0} 个代理'), agents) + interrupt
      : state === 'stopping' ? t(this.lang, bi('Stopping', '正在停止')) : t(this.lang, bi('Working', '工作中')) + interrupt);
    if (spin && !this.spinning) this.loader.start(); else if (!spin && this.spinning) this.loader.stop();
    this.spinning = spin;
    // Like Pi's own queue: what you sent shows at once, and leaves this list when the agent reads it into the chat.
    this.queued.clear();
    const queued = this.live?.queued ?? [];
    if (queued.length) this.queued.addChild(new Spacer(1));
    for (const text of queued) this.queued.addChild(new TruncatedText(this.theme.fg('dim', t(this.lang, bi('Steering: {0}', '转向：{0}'), text.replace(/\s+/g, ' '))), 1, 0));
    if (queued.length) this.queued.addChild(new TruncatedText(this.theme.fg('dim', t(this.lang, bi(`↳ ${keyText('app.message.dequeue')} to edit the last one`, `↳ ${keyText('app.message.dequeue')} 撤回上一条以编辑`))), 1, 0));
    this.tui.requestRender();
  }
  render(width: number) { return [...this.body.render(width), ...(this.spinning ? this.loader.render(width) : []), ...this.queued.render(width)]; }
  invalidate() { this.body.invalidate(); this.loader.invalidate(); this.queued.invalidate(); }
  dispose() { clearInterval(this.timer); this.loader.stop(); }
}

export async function openConnectedWindow(pi: ExtensionAPI, ctx: ExtensionContext, profile: string, setTitle: (title: string) => void = title => ctx.ui.setTitle(title), agentId?: string, activeOnly = false, lang: Lang = 'en') {
  // Each window draws with its own transcript, so nothing from an earlier window carries over.
  transcript = undefined;
  let started = false, ended = false, liveTurn: LiveTurn | undefined, live: LiveState | undefined, turn: Msg[] = [];
  const title = (state: WindowState) => setTitle(windowTitle(profile, state, lang));
  const display = (text: string, details: Details = {}) => pi.sendMessage<Details>({ customType: 'infinite-chat-connected', content: text, display: true, details }, { triggerTurn: false });
  const refresh = () => { if (liveTurn) { liveTurn.turn = turn; liveTurn.live = live; liveTurn.update(); } };
  /** A reply moves into the chat once all its tool calls have results, as Pi's own chat does when a tool finishes. */
  const commit = () => {
    if (!turn.length) return;
    const [reply] = turn;
    display(reply.role === 'assistant' ? reply.content.flatMap(p => p.type === 'text' ? [p.text] : []).join('\n') : '', { from: 'agent', turn });
    turn = [];
  };
  const settled = () => { const done = new Set(turn.flatMap(m => m.role === 'toolResult' ? [m.toolCallId] : [])); return turn.length > 0 && toolCalls(turn[0]).every(id => done.has(id)); };
  const showLive = () => ctx.ui.setWidget('infinite-chat-connected', (tui, theme) => { view(tui); liveTurn = new LiveTurn(tui, theme, lang); refresh(); return liveTurn; });
  const hideLive = () => { live = undefined; liveTurn = undefined; ctx.ui.setWidget('infinite-chat-connected', undefined); };
  const connection = await connectWindow(profilePath(profile), event => {
    if (event.name === 'started') {
      started = true; showLive(); title('working');
      ctx.ui.setStatus('infinite-chat', `InfiniteChat: ${profile} · ${agentId ? 'attached' : 'connected'} agent ${event.text} · /complete`);
    } else if (event.name === 'status') {
      live = event.live; refresh();
      // The tab says working exactly when the spinner spins.
      if (!ended && live) title(statusState(live.state, live.agents));
    } else if (event.message?.role === 'assistant') {
      commit(); turn = [event.message];
      if (settled()) commit();
      refresh();
    } else if (event.message?.role === 'toolResult') {
      if (turn.length) { turn.push(event.message); if (settled()) commit(); }
      refresh();
    } else {
      commit();
      display(event.text, { from: event.from });
      if (event.name === 'finished') {
        ended = true; hideLive(); title('done');
        ctx.ui.setStatus('infinite-chat', `InfiniteChat: ${profile} · conversation ended · /complete to exit`);
      } else refresh();
    }
  }, () => {
    if (ended) return;
    ended = true; commit(); hideLive();
    ctx.ui.setStatus('infinite-chat', `InfiniteChat: ${profile} · disconnected`); title('disconnected');
    ctx.ui.notify(agentId ? 'Detached from the background agent. Closing this window does not stop it; no local agent will run here.'
      : 'Connection closed. If you sent a task here, the main agent gets its handoff when the profile next opens. Use /new to start over: after the profile picker if Pi started without --infinite-chat-profile, a profile still open elsewhere offers Connect again, and a free one opens here.', 'info');
  });
  if (agentId) {
    display(`Opening existing agent ${agentId}. Messages go to that same agent; /tell-main contacts the main agent. /complete or closing this window only detaches. The original Pi window must remain open.`);
    try { await connection.request('attach', agentId, undefined, { activeOnly }); }
    catch (error) {
      ended = true; connection.close(); hideLive();
      // The compared message stays English: window-bridge throws it and the check above matches it by string equality.
      if (!started && error instanceof Error && error.message === 'Connection to the original Pi window was lost')
        throw new Error(t(lang, bi('The original Pi window closed the connection before attachment. It may run an InfiniteChat version that cannot open existing agents. Update InfiniteChat and restart that window.', '原来的 Pi 窗口在挂接完成前关闭了连接。它运行的 InfiniteChat 版本可能无法打开已有代理。请更新 InfiniteChat 并重启那个窗口。')));
      throw error;
    }
  } else {
    ctx.ui.setStatus('infinite-chat', `InfiniteChat: ${profile} · connected window · send a task to start`); title('waiting');
    display(`Connected to ${profile}'s original window. Messages here go to one subagent using the profile's subagent model. /tell-main sends a message to the main agent; /complete ends this conversation and sends a handoff. Closing this window interrupts it.`);
  }
  const failed = (what: Bi) => (error: unknown) => ctx.ui.notify(t(lang, bi('Could not {0}: {1}', '无法{0}：{1}'), t(lang, what), error instanceof Error ? error.message : String(error)), 'error');
  /** The agent runs in the original window, so Esc and Alt+Up go there; only at the chat's editor, so dialogs and autocomplete keep them. */
  const unlisten = ctx.ui.onTerminalInput(data => {
    const tui = liveTurn?.tui, focused = tui instanceof TuiMainScreen || tui instanceof TuiAltScreen ? tui.getFocusedComponent() : undefined;
    if (ended || !live?.queued || !(focused instanceof Editor) || focused.isShowingAutocomplete() || tui?.hasOverlay()) return;
    const keys = getKeybindings();
    if (keys.matches(data, 'app.interrupt') && live.state !== 'stopping' && statusState(live.state, live.agents) === 'working') {
      connection.request('interrupt').catch(failed(bi('interrupt', '中断')));
      return { consume: true };
    }
    if (keys.matches(data, 'app.message.dequeue') && live.queued.length) {
      connection.request('withdraw').then(text => {
        if (text !== undefined) ctx.ui.setEditorText([text, ctx.ui.getEditorText()].filter(part => part.trim()).join('\n\n'));
      }, failed(bi('take the message back', '撤回消息')));
      return { consume: true };
    }
  });
  return {
    /** Ended by /complete, by the owner, or by losing the owner: nothing left here to protect from a session switch. */
    get ended() { return ended; },
    async submit(text: string) {
      if (ended) throw new Error(t(lang, bi('Conversation ended. Use /new to start another.', '会话已结束。用 /new 开始新的会话。')));
      await connection.request(started ? 'say' : 'start', text, ctx.cwd);
    },
    async tell(text: string) { await connection.request('tell-main', text); },
    async complete() {
      ctx.ui.setWorkingMessage(agentId ? t(lang, bi('Detaching from background agent…', '正在脱离后台代理…')) : t(lang, bi('Ending conversation and preparing handoff…', '正在结束对话并准备交接…')));
      try {
        if (started && !ended) await connection.request('complete');
        ended = true; connection.close(); ctx.shutdown();
      } finally { ctx.ui.setWorkingMessage(); }
    },
    close() { ended = true; unlisten(); connection.close(); },
  };
}
