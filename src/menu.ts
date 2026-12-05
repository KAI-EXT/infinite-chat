import { Box, SelectList, Spacer, Text } from '@earendil-works/pi-tui';
import type { ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import type { ModelChoice } from './compactor.ts';
import { count, oneLine } from './inspector.ts';
import { frame, showModel } from './settings-page.ts';
import { bi, t, type Bi, type Lang } from './i18n.ts';

/** What `/infinite-chat` offers, in menu order; each is also `/infinite-chat <action>`. */
export const ACTIONS = ['profile', 'sessions', 'settings', 'model', 'agents', 'usage', 'activity', 'instructions', 'browse', 'import'] as const;
export type MenuAction = typeof ACTIONS[number];
const DESCRIPTIONS: Record<MenuAction, Bi> = {
  profile: bi('Switch or create a profile', '切换或创建配置档案'),
  sessions: bi('Resume another conversation in this directory', '恢复本目录的另一个会话'),
  settings: bi('Models, subagent limits, memory options', '模型、子代理上限与记忆选项'),
  model: bi('Compactor model and effort', '压缩模型与思考强度'),
  agents: bi('Live agent tree and saved runs', '实时代理树与已保存的运行'),
  usage: bi('Token usage and cost estimates', 'Token 用量与费用估算'),
  activity: bi('Memory gauge and running agents', '记忆水位与运行中的代理'),
  instructions: bi('Edit this profile\'s AGENTS.md', '编辑此配置档案的 AGENTS.md'),
  browse: bi('Open a readable snapshot of memory', '打开可读的记忆快照'),
  import: bi('Import history, or resume a paused import', '导入历史，或恢复暂停的导入'),
};

export interface MenuStatus { profile: string; messages: number; pending: number; compactor: ModelChoice; agents: ModelChoice; error?: string }
/** The status block as label and value; the plain menu outside the TUI shows the same rows. */
export const statusRows = (s: MenuStatus, lang: Lang = 'en') => [
  [t(lang, bi('Memory', '记忆')), t(lang, bi('{0} messages · {1} pending', '{0} 条消息 · {1} 条待处理'), count(s.messages), count(s.pending))],
  // config.json only checks these are strings, so one with a newline or escape code must not break the block.
  [t(lang, bi('Compactor', '压缩')), oneLine(showModel(s.compactor))],
  [t(lang, bi('Agents', '代理')), oneLine(showModel(s.agents))],
] as const;
const failing = (error: string, lang: Lang = 'en') => t(lang, bi('Summaries failing: {0}', '摘要失败：{0}'), oneLine(error));

/** Framed like the settings page: title, the profile's status as aligned rows, then the actions with what each opens. */
export function infiniteChatMenu(theme: Theme, title: string, status: MenuStatus | undefined, close: (action?: MenuAction) => void, redraw = () => {}, lang: Lang = 'en') {
  const list = new SelectList(ACTIONS.map(value => ({ value, label: value, description: t(lang, DESCRIPTIONS[value]) })), ACTIONS.length, {
    selectedPrefix: t => theme.fg('accent', t), selectedText: t => theme.fg('accent', t),
    description: t => theme.fg('muted', t), scrollInfo: t => theme.fg('muted', t), noMatch: t => theme.fg('muted', t) },
    { minPrimaryColumnWidth: 1, maxPrimaryColumnWidth: Math.max(...ACTIONS.map(a => a.length)) + 4 });
  list.onSelect = item => close(ACTIONS.find(a => a === item.value));
  list.onCancel = () => close();
  const rows = status ? statusRows(status) : [];
  const labels = Math.max(0, ...rows.map(([label]) => label.length));
  const facts = status ? rows.map(([label, value]) => new Text(`${theme.fg('muted', label.padEnd(labels))}  ${value}`, 1, 0)) : [new Text(theme.fg('muted', t(lang, bi('No active profile', '没有活跃的配置档案'))), 1, 0)];
  if (status?.error) facts.push(new Text(theme.fg('warning', failing(status.error, lang)), 1, 0));
  const actions = new Box(1, 0); actions.addChild(list);
  const page = frame(theme, title, status?.profile, [new Spacer(1), ...facts, new Spacer(1), actions, new Spacer(1),
    new Text(theme.fg('dim', t(lang, bi('↑↓ select · Enter open · Esc close', '↑↓ 选择 · Enter 打开 · Esc 关闭'))), 1, 0)]);
  return Object.assign(page, { handleInput: (data: string) => {
    // j and k move too, as in Pi's own select dialog that this menu replaces.
    const step = data === 'j' ? 1 : data === 'k' ? -1 : 0, at = ACTIONS.findIndex(a => a === list.getSelectedItem()?.value);
    if (step) list.setSelectedIndex(Math.max(0, Math.min(ACTIONS.length - 1, at + step)));
    else list.handleInput(data);
    redraw();
  } });
}

/** The menu in interactive Pi; elsewhere (RPC hosts) Pi's plain select with the same facts and actions. */
export function showMenu(ctx: ExtensionContext, title: string, status: MenuStatus | undefined, lang: Lang = 'en'): Promise<MenuAction | undefined> {
  if (ctx.mode === 'tui') return ctx.ui.custom<MenuAction | undefined>((tui, theme, _keys, done) => infiniteChatMenu(theme, title, status, done, () => tui.requestRender(), lang));
  const facts = status ? [status.profile, ...statusRows(status, lang).map(([label, value]) => `${label}: ${value}`), ...status.error ? [failing(status.error, lang)] : []] : [t(lang, bi('No active profile', '没有活跃的配置档案'))];
  return ctx.ui.select([title, ...facts].join('\n'), [...ACTIONS]).then(choice => ACTIONS.find(a => a === choice));
}
