import { Container, fuzzyFilter, getKeybindings, Input, SelectList, SettingsList, Spacer, Text, type Component, type SelectItem, type SettingItem } from '@earendil-works/pi-tui';
import { DynamicBorder, type ExtensionContext, type Theme } from '@earendil-works/pi-coding-agent';
import { defaults, THINKING, type ProfileConfig } from './profiles.ts';
import { invalid, isNumberKey, percent, SETTING_KEYS, SETTINGS, type NumberKey, type SettingKey } from './settings.ts';
import { bi, CHOICE_LABELS, t, type Bi, type Lang } from './i18n.ts';
import type { ModelChoice } from './compactor.ts';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';

type Role = 'compactor' | 'subagent';
const ROLES: Record<Role, { label: Bi; description: Bi; applies: Bi }> = {
  compactor: { label: bi('Compactor model', '压缩模型'), description: bi('Writes memory summaries, imports and fallback handoffs. Shortcut: /infinite-chat model.', '写记忆摘要、导入和后备交接。快捷方式：/infinite-chat model。'), applies: bi('Applies to the next summary.', '对下一次摘要生效。') },
  subagent: { label: bi('Subagent model', '子代理模型'), description: bi('Runs every subagent. Shortcut: /infinite-chat agents model.', '运行所有子代理。快捷方式：/infinite-chat agents model。'), applies: bi('Applies to new subagents.', '对新子代理生效。') },
};
const modelName = (choice: ModelChoice) => `${choice.provider}/${choice.model}`;
export const showModel = (choice: ModelChoice) => `${modelName(choice)} · ${choice.thinking}`;
/** The value column: the model, then whether it is the default (shown short, without its provider). */
const modelValue = (theme: Theme, lang: Lang, role: Role, choice: ModelChoice) => `${showModel(choice)}${theme.fg('dim', showModel(choice) === showModel(defaults[role])
  ? t(lang, bi('  default', '  默认')) : t(lang, bi(`  default ${defaults[role].model} · ${defaults[role].thinking}`, `  默认 ${defaults[role].model} · ${defaults[role].thinking}`)))}`;
const show = (lang: Lang, key: SettingKey, value: number | boolean | Lang) => {
  const spec = SETTINGS[key];
  return typeof value === 'boolean' ? t(lang, value ? bi('on', '开') : bi('off', '关')) : spec.kind === 'percent' ? percent(value as number)
    : spec.kind === 'choice' ? CHOICE_LABELS[value as Lang] : spec.kind === 'number' && spec.unit ? `${value} ${spec.unit}` : String(value);
};
const withDefault = (lang: Lang, key: SettingKey, spec: { default: number | boolean | Lang }, text: string) =>
  `${text} ${t(lang, bi('Default {0}.', '默认值 {0}。'), show(lang, key, spec.default))}`;

interface Options {
  profile: string; config: ProfileConfig;
  /** Each model with the thinking levels Pi can send it (Sonnet 5.5 has no "off"). */
  models: { name: string; thinking: readonly ThinkingLevel[] }[];
  /** Saves the whole profile config; throws if it can't be written. */
  save: (config: ProfileConfig) => void;
}

/** A titled step inside the page: what it changes, the control, and its keys. */
function step(theme: Theme, title: string, description: string, control: Component, hint: string, extra: Component[] = []) {
  const box = new Container();
  for (const child of [new Text(theme.bold(theme.fg('accent', title)), 0, 0), new Spacer(1), new Text(theme.fg('muted', description), 0, 0),
    new Spacer(1), control, ...extra, new Spacer(1), new Text(theme.fg('dim', hint), 0, 0)]) box.addChild(child);
  return box;
}
const listTheme = (theme: Theme) => ({ selectedPrefix: (t: string) => theme.fg('accent', t), selectedText: (t: string) => theme.fg('accent', t),
  description: (t: string) => theme.fg('muted', t), scrollInfo: (t: string) => theme.fg('muted', t),
  noMatch: () => theme.fg('muted', '  No matching models. Pi lists the models you are logged in to.') });

/** Whole numbers only: typing replaces the value, Enter saves it, a bad value stays on screen with the reason. */
/** "30", "30%" and "0.3" all mean 30%: a number from 1 up, or with a percent sign, is a percentage. */
export function parsePercent(text: string) {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(%?)\s*$/.exec(text);
  if (!match) return NaN;
  const n = Number(match[1]);
  return match[2] || n >= 1 ? n / 100 : n;
}
class NumberStep extends Container {
  private readonly input: Input;
  private readonly error = new Text('', 0, 0);
  constructor(theme: Theme, lang: Lang, key: NumberKey, current: number, submit: (value: number) => string | undefined, cancel: () => void) {
    super();
    const spec = SETTINGS[key];
    // Empty with the current value as placeholder: typing starts a new value, Enter alone keeps the old one.
    this.input = new Input({ placeholder: spec.kind === 'percent' ? percent(current) : String(current), placeholderStyle: text => theme.fg('dim', text) }); this.input.focused = true;
    this.input.onEscape = cancel;
    this.input.onSubmit = text => {
      if (!text.trim()) return cancel();
      const value = spec.kind === 'percent' ? parsePercent(text) : /^\s*\d+\s*$/.test(text) ? Number(text) : NaN;
      const problem = invalid(key, value, lang) ?? submit(value);
      if (problem) this.error.setText(theme.fg('error', problem));
    };
    this.addChild(step(theme, `${t(lang, spec.label)}${'unit' in spec && spec.unit ? ` (${spec.unit})` : ''}`,
      withDefault(lang, key, spec, t(lang, spec.description)),
      this.input, t(lang, bi('Type a number · Enter to save · Esc to go back', '输入数字 · Enter 保存 · Esc 返回')), [this.error]));
  }
  handleInput(data: string) { this.input.handleInput(data); }
}

/** Model first (type to filter), then thinking level; Esc goes back a step. */
class ModelStep extends Container {
  private active: { handleInput(data: string): void } = { handleInput: () => {} };
  constructor(private readonly theme: Theme, private readonly lang: Lang, private readonly role: Role, private readonly models: Options['models'], private readonly current: ModelChoice,
    private readonly submit: (choice: ModelChoice) => string | undefined, private readonly cancel: () => void) {
    super();
    this.pickModel();
  }
  private pickModel() {
    const { theme, lang, current } = this, filter = new Input();
    const items: SelectItem[] = this.models.map(({ name }) => ({ value: name, label: name, description: name === modelName(current) ? t(lang, bi('current', '当前')) : undefined }));
    let list = new SelectList(items, 10, listTheme(theme));
    const build = () => {
      list = new SelectList(filter.getValue() ? fuzzyFilter(items, filter.getValue(), i => i.value) : items, 10, listTheme(theme));
      list.onSelect = item => this.pickThinking(item.value); list.onCancel = this.cancel;
      return list;
    };
    build(); list.setSelectedIndex(Math.max(0, this.models.findIndex(m => m.name === modelName(current))));
    filter.focused = true;
    const box = step(theme, t(lang, ROLES[this.role].label), `${t(lang, ROLES[this.role].description)} ${t(lang, bi('Now {0}.', '当前 {0}。'), showModel(current))}`,
      filter, t(lang, bi('Type to filter · Enter to choose · Esc to go back', '输入过滤 · Enter 选择 · Esc 返回')), [new Spacer(1), list]);
    this.show(box, data => {
      const keys = getKeybindings();
      if ((['tui.select.up', 'tui.select.down', 'tui.select.confirm', 'tui.select.cancel'] as const).some(k => keys.matches(data, k))) return list.handleInput(data);
      filter.handleInput(data);
      const index = box.children.indexOf(list); box.children[index] = build();
    });
  }
  private pickThinking(model: string) {
    const { theme, current } = this, error = new Text('', 0, 0);
    const levels = this.models.find(m => m.name === model)?.thinking ?? THINKING;
    const list = new SelectList(levels.map(value => ({ value, label: value })), levels.length, listTheme(theme));
    list.setSelectedIndex(Math.max(0, levels.indexOf(current.thinking)));
    list.onCancel = () => this.pickModel();
    list.onSelect = item => {
      const thinking = levels.find(level => level === item.value);
      const slash = model.indexOf('/');
      const problem = thinking && this.submit({ provider: model.slice(0, slash), model: model.slice(slash + 1), thinking });
      if (problem) error.setText(theme.fg('error', problem));
    };
    this.show(step(theme, t(this.lang, bi('Thinking level', '思考强度')), t(this.lang, bi('For {0}.', '用于 {0}。'), model),
      list, t(this.lang, bi('Enter to save · Esc to go back', 'Enter 保存 · Esc 返回')), [error]), data => list.handleInput(data));
  }
  private show(box: Component, input: (data: string) => void) { this.clear(); this.addChild(box); this.active = { handleInput: input }; }
  handleInput(data: string) { this.active.handleInput(data); }
}

/** Saves a change to the profile config and applies it in memory; returns the reason if it couldn't be written. */
function update(o: Options, patch: Partial<ProfileConfig>) {
  try { o.save({ ...o.config, ...patch }); }
  catch (error) { return t(o.config.lang, bi('Could not save: {0}', '无法保存：{0}'), error instanceof Error ? error.message : String(error)); }
  Object.assign(o.config, patch);
  return undefined;
}
/** Bordered, titled like Pi's own dialogs. */
export function frame(theme: Theme, title: string, profile: string | undefined, body: Component[]) {
  const page = new Container();
  for (const child of [new DynamicBorder(s => theme.fg('border', s)), new Text(`${theme.bold(theme.fg('accent', title))}${profile ? theme.fg('muted', ` · ${profile}`) : ''}`, 1, 0),
    ...body, new DynamicBorder(s => theme.fg('border', s))]) page.addChild(child);
  return page;
}

/** The page itself: Pi's settings list over this profile's config, one row per setting, saved on change. */
export function settingsPage(theme: Theme, o: Options, close: (again?: 'lang') => void, redraw = () => {}) {
  const { config } = o, lang = config.lang;
  const notice = new Text('', 2, 0);
  const marker = (same: boolean, fallback: string) => theme.fg('dim', same ? t(lang, bi('  default', '  默认')) : t(lang, bi(`  default {0}`, '  默认 {0}'), fallback));
  const value = (key: SettingKey, current: number | boolean | Lang) => `${show(lang, key, current)}${marker(current === SETTINGS[key].default, show(lang, key, SETTINGS[key].default))}`;
  const apply = (patch: Partial<ProfileConfig>, what: string, applies: string) => {
    const problem = update(o, patch);
    if (!problem) notice.setText(theme.fg('success', t(lang, bi('Saved {0}. ', '已保存：{0}。'), what)) + theme.fg('muted', applies));
    return problem;
  };
  const models = (['compactor', 'subagent'] as const).map((role): SettingItem => {
    const { label, description, applies } = ROLES[role];
    return { id: role, label: t(lang, label), description: `${t(lang, description)} ${t(lang, bi('Default {0}.', '默认 {0}。'), showModel(defaults[role]))} ${t(lang, applies)}`,
      currentValue: modelValue(theme, lang, role, config[role]),
      submenu: (_value, done) => new ModelStep(theme, lang, role, o.models, config[role], choice => {
        const problem = apply({ [role]: choice }, `${t(lang, label).toLowerCase()} ${showModel(choice)}`, t(lang, applies));
        if (!problem) done(modelValue(theme, lang, role, choice));
        return problem;
      }, () => done()),
    };
  });
  const settings = SETTING_KEYS.map((key): SettingItem => {
    const spec = SETTINGS[key], base = { id: key, label: t(lang, spec.label), description: `${t(lang, spec.description)} ${t(lang, spec.applies)}` };
    if (isNumberKey(key)) return { ...base, currentValue: value(key, config[key]),
      submenu: (_value, done) => new NumberStep(theme, lang, key, config[key], next => {
        const problem = apply({ [key]: next }, `${t(lang, spec.label).toLowerCase()} ${show(lang, key, next)}`, t(lang, spec.applies));
        if (!problem) done(value(key, next));
        return problem;
      }, () => done()) };
    return { ...base, currentValue: value(key, config[key]), values: spec.kind === 'choice' ? spec.options.map(option => value(key, option)) : [value(key, true), value(key, false)] };
  });
  const list = new SettingsList([...models, ...settings], models.length + settings.length, {
    label: (text, selected) => selected ? theme.fg('accent', text) : text,
    value: (text, selected) => selected ? theme.fg('accent', text) : theme.fg('muted', text),
    description: text => theme.fg('dim', text), cursor: theme.fg('accent', '→ '), hint: text => theme.fg('dim', text),
  }, (id, next) => {
    // Only the on/off and choice rows change here; the others save from their own step.
    const key = SETTING_KEYS.find(k => k === id);
    if (!key || isNumberKey(key)) return;
    if (key === 'lang') {
      // The page was built in the old language; close with a sentinel so the caller reopens it in the new one.
      const problem = apply({ lang: next === CHOICE_LABELS.en ? 'en' : 'zh' }, t(lang, SETTINGS.lang.label), t(lang, SETTINGS.lang.applies));
      if (problem) { list.updateValue('lang', value('lang', config.lang)); notice.setText(theme.fg('error', problem)); } else close('lang');
      return;
    }
    const on = next === value(key, true);
    const problem = apply({ [key]: on }, `${t(lang, SETTINGS[key].label).toLowerCase()} ${t(lang, on ? bi('on', '开') : bi('off', '关'))}`, t(lang, SETTINGS[key].applies));
    if (problem) { list.updateValue(key, value(key, config[key])); notice.setText(theme.fg('error', problem)); }
  }, close);
  const page = frame(theme, t(lang, bi('InfiniteChat settings', 'InfiniteChat 设置')), o.profile, [
    new Text(theme.fg('dim', t(lang, bi('Saved as you change them · Victor\'s recipe by default, except Previous exchange, Summary size tolerance and Group subagent reports',
      '改动即保存 · 默认沿用 Victor 配方，除上一轮问答、摘要长度容差和归并子代理报告三项外'))), 1, 0),
    new Spacer(1), list, notice]);
  return Object.assign(page, { handleInput: (data: string) => { notice.setText(''); list.handleInput(data); redraw(); } });
}

/** Just the settings page's model step, for /infinite-chat model and /infinite-chat agents model: closes with the saved choice, or nothing on Esc. */
export function modelPicker(theme: Theme, role: Role, o: Options, close: (choice?: ModelChoice) => void, redraw = () => {}) {
  const step = new ModelStep(theme, o.config.lang, role, o.models, o.config[role], choice => {
    const problem = update(o, { [role]: choice });
    if (!problem) close(choice);
    return problem;
  }, () => close());
  return Object.assign(frame(theme, 'InfiniteChat', o.profile, [new Spacer(1), step]), { handleInput: (data: string) => { step.handleInput(data); redraw(); } });
}

export function showSettings(ctx: ExtensionContext, o: Options) {
  return ctx.ui.custom<'lang' | undefined>((tui, theme, _keys, done) => settingsPage(theme, o, again => done(again), () => tui.requestRender()));
}
export function showModelPicker(ctx: ExtensionContext, role: Role, o: Options) {
  return ctx.ui.custom<ModelChoice | undefined>((tui, theme, _keys, done) => modelPicker(theme, role, o, done, () => tui.requestRender()));
}
