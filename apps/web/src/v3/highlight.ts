import { createHighlighterCore } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';

// Only locally bundled grammars. No URLs or module paths are taken from replies.
const languages = {
  javascript: () => import('@shikijs/langs/javascript'),
  typescript: () => import('@shikijs/langs/typescript'),
  python: () => import('@shikijs/langs/python'),
  shellscript: () => import('@shikijs/langs/shellscript'),
  json: () => import('@shikijs/langs/json'),
  sql: () => import('@shikijs/langs/sql'),
  diff: () => import('@shikijs/langs/diff'),
};
type Language = keyof typeof languages;
const aliases = new Map<string, Language>([
  ['js', 'javascript'], ['mjs', 'javascript'], ['ts', 'typescript'], ['py', 'python'],
  ['sh', 'shellscript'], ['shell', 'shellscript'], ['bash', 'shellscript'], ['patch', 'diff'],
]);
const init = () => createHighlighterCore({
  engine: createJavaScriptRegexEngine(),
  themes: [import('shiki/themes/github-light.mjs'), import('shiki/themes/github-dark.mjs')],
  langs: [],
});
let engine: ReturnType<typeof init> | undefined;
const loaded = new Map<string, Promise<void>>();

export async function highlight(code: string, name: string) {
  const key = name.toLowerCase();
  const lang = aliases.get(key) ?? key;
  if (!Object.hasOwn(languages, lang)) return;
  const highlighter = await (engine ??= init());
  if (!loaded.has(lang)) loaded.set(lang, highlighter.loadLanguage(languages[lang as Language]()));
  await loaded.get(lang);
  return highlighter.codeToTokensWithThemes(code, { lang, themes: { light: 'github-light', dark: 'github-dark' } });
}
