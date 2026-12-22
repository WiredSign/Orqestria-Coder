/**
 * Orqestria decides meaning with the model's structured answer, not with word lists over prose (AGENTS.md, "Universal
 * mechanisms, not cases"). This fails on a new word-list regex in server code. The word lists that were there when the
 * guard came are in keywordGuard.baseline.json, a list that only shrinks: remove an entry when its regex goes.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { scanKeywords, wordAlternatives } from './keywordScan.ts';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const BASELINE = fileURLToPath(new URL('./keywordGuard.baseline.json', import.meta.url));
const HINT = 'Ask the model for a structured field (an enum, the agent it names, a category) instead of matching words in prose. '
  + 'A regex over machine text (CLI output, commands, file names) or a fail-closed backstop that only adds caution carries `// keyword-ok: <why>`.';

const sources = (readdirSync(SRC, { recursive: true }) as string[]).filter((file) => file.endsWith('.ts')).sort();
const found = sources.flatMap((file) => scanKeywords(readFileSync(join(SRC, file), 'utf8')).map((f) => `${relative(SRC, join(SRC, file))}: /${f.body}/`));
const baseline = JSON.parse(readFileSync(BASELINE, 'utf8')) as string[];

/** The entries of `a` left after taking out one of each entry of `b`. */
function minus(a: readonly string[], b: readonly string[]): string[] {
  const left = [...b];
  return a.filter((entry) => {
    const at = left.indexOf(entry);
    if (at < 0) return true;
    left.splice(at, 1);
    return false;
  });
}

describe('no new word lists over prose', () => {
  it('server code decides nothing with a new word-list regex', () => {
    expect(minus(found, baseline), HINT).toEqual([]);
  });

  it('the baseline lists only word lists that are still there', () => {
    expect(minus(baseline, found), 'Remove these entries from test/keywordGuard.baseline.json').toEqual([]);
  });
});

describe('scanKeywords', () => {
  const bodies = (source: string) => scanKeywords(source).map((f) => f.body);

  it('flags a word list in any language', () => {
    expect(bodies('const DESIGN = /\\b(?:design|colou?rs?|button|layout)\\b|szín|gomb/i;')).toEqual(['\\b(?:design|colou?rs?|button|layout)\\b|szín|gomb']);
    expect(bodies('if (/kaufen|bezahlen|abonnieren|lizenz/i.test(question)) return;')).toHaveLength(1);
  });

  it('leaves short alternations, strings, comments and divisions alone', () => {
    expect(bodies("const kind = /^(?:yes|no)$/;")).toEqual([]);
    expect(bodies("const text = 'design|colour|button|layout';")).toEqual([]);
    expect(bodies('// /design|colour|button|layout/ is gone')).toEqual([]);
    expect(bodies('const half = total / 2 / count;')).toEqual([]);
  });

  it('honours a keyword-ok mark on the line or the line above', () => {
    expect(bodies('const E = /not found|permission denied|timed out|refused/i; // keyword-ok: CLI output')).toEqual([]);
    expect(bodies('// keyword-ok: git output\nconst E = /not found|permission denied|timed out|refused/i;')).toEqual([]);
    expect(bodies('// keyword-ok:\nconst E = /not found|permission denied|timed out|refused/i;')).toHaveLength(1);
  });

  it('flags a word list built with new RegExp, and leaves a fence or an escaped name alone', () => {
    expect(bodies("const E = new RegExp(['staging', 'sandbox', 'demo', 'fixture'].join('|'), 'iu');")).toHaveLength(1);
    expect(bodies("const E = new RegExp('(?:test|staging|sandbox|demo)[\\s-]?server', 'i');")).toHaveLength(1);
    expect(bodies('const fence = new RegExp(`\\n?```${FENCE}[^\\n]*\\n([\\s\\S]*?)```[ \\t]*`, \'g\');')).toEqual([]);
    expect(bodies("const re = new RegExp(`^${name.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}$`);")).toEqual([]);
    expect(bodies("// keyword-ok: file names\nconst E = new RegExp(NAMES.join('|'));")).toEqual([]);
  });

  it('flags an array of words, and leaves an as-const enum, identifiers and short lists alone', () => {
    expect(bodies("const GENERAL_TERMS = new Set(['developer', 'engineer', 'programmer', 'fejlesztő', 'entwickler', 'coder']);")).toHaveLength(1);
    expect(bodies("const ROLE_KINDS = ['developer', 'reviewer', 'tester', 'writer', 'designer', 'architect'] as const;")).toEqual([]);
    expect(bodies("const PATHS = ['src/app.ts', 'src/main.ts', 'README.md', 'package.json', 'Dockerfile', '.env.example'];")).toEqual([]);
    expect(bodies("const FEW = ['then', 'majd', 'dann'];")).toEqual([]);
    expect(bodies("const SHELLS = ['bash', 'zsh', 'dash', 'fish', 'tcsh', 'ksh']; // keyword-ok: program names")).toEqual([]);
  });

  it('counts the alternatives that hold a word', () => {
    expect(wordAlternatives('\\b(?:design|token|UI)\\b|[a-z]+|\\d{2,}')).toBe(2);
    expect(wordAlternatives('fizess|fizetn|vásárol|előfizess')).toBe(4);
  });
});
