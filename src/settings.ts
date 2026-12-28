import { NODE } from './memory.ts';
import { bi, CHOICE_LABELS, t, type Bi, type Lang } from './i18n.ts';

/** Per-profile choices where InfiniteChat departs from Victor's recipe. Each default is the recipe's behaviour unless noted. */
export const SETTINGS = {
  subagentLevels: { kind: 'number', label: bi('Subagent levels', '子代理层数'), default: 1, min: 1, unit: '',
    description: bi('How deep subagents can nest. 1: only the main agent starts them.', '子代理可以嵌套多深。1：只有主代理能启动子代理。'),
    applies: bi('Applies to new or resumed subagents.', '对新启动或恢复的子代理生效。') },
  maxAgents: { kind: 'number', label: bi('Max active agents', '最大并发代理数'), default: 8, min: 1, unit: '',
    description: bi('Subagents running at once, all levels together. Also caps chain depth.', '同时运行的子代理数量（所有层级合计）。也限制链式深度。'),
    applies: bi('Applies to the next spawn.', '对下一次派生生效。') },
  groupReports: { kind: 'toggle', label: bi('Group subagent reports', '归并子代理报告'), default: false,
    description: bi('On: subagents from one spawn report together, once the last finishes. Off: each reports when done (Victor\'s recipe).',
      '开：同一次派生的子代理等最后一个完成后一起报告。关：每个完成即报告（Victor 配方）。'),
    applies: bi('Applies to the next spawn.', '对下一次派生生效。') },
  previousExchange: { kind: 'toggle', label: bi('Previous exchange', '上一轮问答'), default: true,
    description: bi('Send your last request and its answer in full with the next turn, so follow-ups see the exact wording. Off: memory view only (Victor\'s recipe).',
      '把上一轮的提问和回答原文随下一轮一起发送，追问时能看到确切措辞。关：只发记忆视图（Victor 配方）。'),
    applies: bi('Applies from the next turn.', '从下一轮起生效。') },
  previousExchangeKB: { kind: 'number', label: bi('Previous exchange limit', '上一轮问答上限'), default: 16, min: 1, unit: 'KB',
    description: bi('A larger exchange, usually a big paste, is left out; the model zooms instead.', '超过此大小的上一轮（通常是大段粘贴内容）不发送，模型改为用 zoom 查看记忆。'),
    applies: bi('Applies from the next turn.', '从下一轮起生效。') },
  memorySearch: { kind: 'toggle', label: bi('Memory search', '记忆搜索'), default: false,
    description: bi('Lets agents search original messages by plain text. Off: zoom and date only (Victor\'s recipe). Toggling re-caches the prompt once.',
      '允许代理按纯文本搜索原始消息。关：只有 zoom 和 date（Victor 配方）。切换会使提示词缓存重建一次。'),
    applies: bi('Applies from the next turn and to new or resumed subagents.', '从下一轮起生效，并对新启动或恢复的子代理生效。') },
  viewKB: { kind: 'number', label: bi('View budget', '视图预算'), default: 128, min: 32, max: 1024, unit: 'KB',
    description: bi('How large the summarized view may grow before its oldest lines merge together. Larger: fewer merges, but a bigger prompt every turn.',
      '摘要视图允许增长到多大才把最旧的行合并。越大：合并越少，但每轮提示词更大。'),
    applies: bi('Applies when a profile opens: the next session start or profile switch.', '在配置档案打开时生效：下次会话启动或切换配置档案。') },
  summaryAcceptBytes: { kind: 'number', label: bi('Summary size tolerance', '摘要长度容差'), default: NODE * 1.25, min: NODE, unit: 'bytes',
    description: bi(`Summary lines up to this size are kept instead of retried (the compactor aims for ${NODE}). ${NODE}: strict (Victor's recipe).`,
      `不超过此大小的摘要行直接保留而不重试（压缩模型目标是 ${NODE}）。${NODE}：严格（Victor 配方）。`),
    applies: bi('Applies to the next summary.', '对下一次摘要生效。') },
  jobs: { kind: 'number', label: bi('Summaries at once', '同时摘要数'), default: 8, min: 1, max: 64, unit: '',
    description: bi('Summaries built in parallel. Higher is faster, slightly less accurate and harder on rate limits; keep it below your provider\'s parallel cap.',
      '并行构建摘要的数量。越大越快，但准确度略降、对限流压力更大；请保持在服务商并发上限以下。'),
    applies: bi('Applies to the next import, and to chat after /reload.', '对下一次导入生效；/reload 后对聊天生效。') },
  waitSeconds: { kind: 'number', label: bi('Summary wait', '等待摘要上限'), default: 60, min: 0, max: 3600, unit: 's',
    description: bi('How long a turn may wait for pending summaries before it goes on without them; they finish in the background, and the view marks the lines until then. 0: as long as it takes (Victor\'s recipe).',
      '一轮开始前最多等待未完成的摘要多久，超时则继续；摘要在后台完成，期间视图里会标出这些行。0：一直等（Victor 配方）。'),
    applies: bi('Applies from the next turn.', '从下一轮起生效。') },
  refreshAt: { kind: 'percent', label: bi('Turn refresh threshold', '轮次刷新阈值'), default: 0.3, min: 0, max: 0.9,
    description: bi('When a turn fills this share of the context window, it moves into memory and continues in a fresh window. 0%: off (Victor\'s recipe). INFINITE_CHAT_REFRESH_AT overrides it.',
      '当一轮对话占到上下文窗口的这个比例时，该轮移入记忆并在新窗口继续。0%：关闭（Victor 配方）。INFINITE_CHAT_REFRESH_AT 可覆盖。'),
    applies: bi('Applies from the next call and to new or resumed subagents.', '从下一次调用起生效，并对新启动或恢复的子代理生效。') },
  lang: { kind: 'choice', label: bi('Language', '界面语言'), default: 'en', options: ['en', 'zh'] as const,
    description: bi('Language for InfiniteChat interface text: menus, settings and notices. Memory content and anything sent to the model stay as written.',
      'InfiniteChat 界面文字的语言：菜单、设置和通知。记忆内容和发送给模型的文字保持原样。'),
    applies: bi('Applies immediately; the page reopens in the new language.', '立即生效；页面会以新语言重新打开。') },
} as const;

export type SettingKey = keyof typeof SETTINGS;
export type Settings = { -readonly [K in SettingKey]: (typeof SETTINGS)[K]['default'] extends boolean ? boolean : (typeof SETTINGS)[K]['default'] extends string ? Lang : number };
export type NumberKey = { [K in SettingKey]: Settings[K] extends number ? K : never }[SettingKey];
export const SETTING_KEYS = Object.keys(SETTINGS) as SettingKey[];
export const isNumberKey = (key: SettingKey): key is NumberKey => { const kind = SETTINGS[key].kind; return kind === 'number' || kind === 'percent'; };
/** A percent setting is saved as a fraction of 1 and shown as a percentage. */
export const percent = (fraction: number) => `${Math.round(fraction * 1000) / 10}%`;

const reason = (lang: Lang, text: Bi, ...args: Array<string | number>) => t(lang, text, ...args);
const range = (lang: Lang, label: Bi, min: number, max?: number) =>
  reason(lang, bi('{0} must be a whole number {1}.', '{0} 必须是整数，{1}。'), t(lang, label), max === undefined ? t(lang, bi(`of ${min} or more`, `最小 ${min}`)) : t(lang, bi(`from {0} to {1}`, `在 {0} 到 {1} 之间`), min, max));

/** Why a value can't be used, or undefined if it can. Numbers are whole and within their range; a choice must be one of its options. */
export function invalid(key: SettingKey, value: unknown, lang: Lang = 'en') {
  if (SETTINGS[key].kind === 'choice') {
    const spec = SETTINGS[key];
    return typeof value === 'string' && (spec.options as readonly string[]).includes(value) ? undefined
      : reason(lang, bi('{0} must be {1} or {2}.', '{0} 必须是 {1} 或 {2}。'), t(lang, spec.label), spec.options.map(option => CHOICE_LABELS[option as Lang]).join(' / '));
  }
  if (isNumberKey(key)) {
    const spec = SETTINGS[key];
    if (spec.kind === 'percent') return typeof value === 'number' && value >= spec.min && value <= spec.max ? undefined
      : reason(lang, bi('{0} must be from {1} to {2}.', '{0} 必须在 {1} 到 {2} 之间。'), t(lang, spec.label), percent(spec.min), percent(spec.max));
    const { min, max }: { min: number; max?: number } = spec;
    return Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= (max ?? Infinity) ? undefined
      : range(lang, spec.label, min, max);
  }
  return typeof value === 'boolean' ? undefined
    : reason(lang, bi('{0} must be true or false.', '{0} 必须是 true 或 false。'), t(lang, SETTINGS[key].label));
}

/** Missing keys take their defaults, so config files written before a setting existed keep working. */
export function readSettings(value: Record<string, unknown>): Settings {
  // "Summaries at once" was `importJobs` while it only covered imports; an older config.json keeps its value.
  if (!Object.hasOwn(value, 'jobs') && Object.hasOwn(value, 'importJobs')) value = { ...value, jobs: value.importJobs };
  return Object.fromEntries(SETTING_KEYS.map(key => {
    const raw = Object.hasOwn(value, key) ? value[key] : SETTINGS[key].default, problem = invalid(key, raw);
    if (problem) throw new Error(problem);
    return [key, raw];
  })) as Settings;
}
export const DEFAULT_SETTINGS = readSettings({});
