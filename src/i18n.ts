/** UI text language. Model-facing strings (prompts, memory content, log envelopes) stay English:
 *  they are cache-stable prefix and data format, not interface text. */
export type Lang = 'en' | 'zh';
export const LANGS: readonly Lang[] = ['en', 'zh'];

/** One interface string in both languages. Declared next to where it is shown. */
export interface Bi { en: string; zh: string }
export const bi = (en: string, zh: string): Bi => ({ en, zh });

/** The text for `lang`, with `{0}`, `{1}`, … filled from the remaining arguments. */
export const t = (lang: Lang, text: Bi, ...args: Array<string | number>): string =>
  text[lang].replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)]));

/** Choice settings render their values under their own names, whatever the interface language. */
export const CHOICE_LABELS: Record<Lang, string> = { en: 'English', zh: '中文' };
