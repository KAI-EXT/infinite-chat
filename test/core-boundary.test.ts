import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, posix, relative, dirname } from 'node:path';

/** The layering in docs/PORTING-TO-DSH.md §4.1: `src/*` is core and must run on any harness, `src/pi/` and
 * `src/dsh/` are adapters and may import their harness. This test is the boundary — a stray import fails here
 * long before it fails in an install of the other harness. Taint is transitive: importing `runs.ts` imports Pi. */

const SRC = join(import.meta.dirname, '..', 'src');
const ADAPTERS = ['pi', 'dsh'];

/** Files that must be harness-free. Add a file here as it moves into core. */
const CORE = [
  'activity.ts', 'ask.ts', 'browser.ts', 'cache.ts', 'chat.ts', 'checkpoint.ts', 'compactor.ts', 'i18n.ts', 'images.ts',
  'inbox.ts', 'memory.ts', 'profiles.ts', 'prompts.ts', 'sessions.ts', 'settings.ts', 'store.ts',
  'taskflow.ts', 'title.ts', 'transcript.ts', 'types.ts', 'usage.ts',
];

/** Still coupled. Phase 2 (`Msg` / `Usage` / `ChatRegistry`) empties this list; until then it may only shrink —
 * delete the line when you un-couple the file. `pi-messages.ts` is the crossing and belongs here by design. */
const PI_COUPLED = [
  'agent-view.ts', 'agents.ts', 'connected-window.ts', 'handoff.ts', 'import/job.ts',
  'import/multi-select.ts', 'import/sources.ts', 'import/ui.ts', 'index.ts', 'inspector.ts', 'menu.ts',
  'navigation.ts', 'pi-chat.ts', 'pi-messages.ts', 'report-message.ts', 'runs.ts', 'settings-page.ts',
  'tools.ts', 'window-bridge.ts',
];

const HARNESS = /^@(earendil-works|deepseek-ai)\//;

/** Every module specifier in a file, from static imports, re-exports, dynamic imports and requires alike. */
const specifiers = (code: string) => [...code.matchAll(
  /\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s*['"]([^'"]+)['"]/g,
)].map(m => m[1] ?? m[2] ?? m[3] ?? m[4]);

const sources = () => {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { if (!ADAPTERS.includes(entry.name)) walk(full); continue; }
      if (entry.name.endsWith('.ts')) found.push(relative(SRC, full).split('\\').join('/'));
    }
  };
  walk(SRC);
  return found;
};

const files = sources();

test('core does not import a harness, directly or through a sibling', () => {
  /** file → the harness-free siblings it imports. */
  const local = new Map<string, string[]>();
  const direct = new Map<string, string[]>();
  for (const file of files) {
    const specs = specifiers(readFileSync(join(SRC, file), 'utf8'));
    const here = posix.dirname(file);
    local.set(file, specs.filter(s => s.startsWith('.')).map(s => posix.normalize(posix.join(here, s))));
    direct.set(file, specs.filter(s => HARNESS.test(s)));
  }

  const tainted = new Set(files.filter(f => direct.get(f)!.length > 0));
  for (let grew = true; grew;) {
    grew = false;
    for (const file of files) {
      if (tainted.has(file)) continue;
      const via = local.get(file)!.find(dep => tainted.has(dep));
      if (via === undefined) continue;
      tainted.add(file);
      grew = true;
    }
  }

  const pure = files.filter(f => !tainted.has(f)).sort();
  const expected = [...CORE, ...PI_COUPLED].sort();
  assert.deepEqual(files.slice().sort(), expected, 'a source file was added or removed — put it in CORE (harness-free) or PI_COUPLED (not yet)');

  // A file that is no longer coupled fails here until its line above is deleted; that is the ratchet.
  const stragglers = files.filter(f => CORE.includes(f) && tainted.has(f));
  assert.deepEqual(stragglers, [], 'core file reaches a harness package');
  const stale = PI_COUPLED.filter(f => !tainted.has(f));
  assert.deepEqual(stale, [], 'these files are harness-free now: move them to CORE');

  assert.ok(pure.length >= CORE.length);
});

test('the taint really is transitive, so the walk above is not vacuous', () => {
  // `runs.ts` is coupled through `SessionManager`; phase 2 replaced a `./runs.ts` type import with `./types.ts`
  // precisely so `prompts.ts` would not inherit that. Keep one such case under test.
  const runs = readFileSync(join(SRC, 'runs.ts'), 'utf8');
  assert.ok(specifiers(runs).some(s => HARNESS.test(s)), 'runs.ts is expected to be coupled until phase 2');
  const prompts = readFileSync(join(SRC, 'prompts.ts'), 'utf8');
  assert.ok(!specifiers(prompts).some(s => s.includes('./runs.ts')), 'prompts.ts must name shared types from ./types.ts');
});

test('specifier parsing sees every import form the codebase uses', () => {
  const code = [
    "import type { A } from '@earendil-works/pi-ai';",
    "import { b } from './b.ts';",
    "import * as sdk from '@earendil-works/pi-coding-agent';",
    "import './side.ts';",
    "const c = await import('@deepseek-ai/dsh');",
    "const d = require('./d.ts');",
    "export { e } from './e.ts';",
  ].join('\n');
  assert.deepEqual(specifiers(code), [
    '@earendil-works/pi-ai', './b.ts', '@earendil-works/pi-coding-agent', './side.ts',
    '@deepseek-ai/dsh', './d.ts', './e.ts',
  ]);
});