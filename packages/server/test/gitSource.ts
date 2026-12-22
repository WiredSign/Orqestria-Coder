/**
 * Reads the server source for its `git(...)` and `gitText(...)` calls (used by gitHooks.test.ts): which
 * git command each runs, and whether it turns the hooks off. Structure is read from a masked copy of the
 * source (comments blanked, the inside of strings and regular expressions filled), words from the source.
 */
import { basename } from 'node:path';

/**
 * The check below reads every `git(...)` and `gitText(...)` call of the server source. A call is fine
 * when the git command it runs is one of the read-only forms (they run no hook: checked with git 2.39
 * to 2.53 and a hook of every kind), or when the arguments carry the hooks-off config as a spread
 * element before the command. Everything else fails: a command it does not know (so a new one is
 * decided by whoever adds it), and a call it cannot read.
 */
export interface Element {
  kind: 'word' | 'config' | 'spread' | 'other';
  text: string;
}

/**
 * The source with every comment blanked and the inside of every string, template text and regular
 * expression filled with `_`, character for character, so a position in it is a position in the source.
 * The code inside a template's `${...}` stays, so a call there is seen.
 */
export function mask(source: string): string {
  return maskCode(source, 0, false)[0];
}

const fill = (text: string) => text.replace(/[^\n]/g, '_');

/** Masks code from `from` to the end, or (inside `${...}`) to the `}` that closes it; returns the text and where it stopped. */
function maskCode(source: string, from: number, inTemplate: boolean): [string, number] {
  let out = '';
  let depth = 0;
  let i = from;
  while (i < source.length) {
    const c = source[i]!;
    const next = source[i + 1];
    if (c === '/' && next === '/') {
      for (; i < source.length && source[i] !== '\n'; i++) out += ' ';
    } else if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) throw new Error('unterminated comment');
      for (const stop = end + 2; i < stop; i++) out += source[i] === '\n' ? '\n' : ' ';
    } else if (c === "'" || c === '"') {
      let end = i + 1;
      for (; end < source.length && source[end] !== c; end++) if (source[end] === '\\') end++;
      if (end >= source.length) throw new Error(`unterminated string at line ${source.slice(0, i).split('\n').length}`);
      out += c + fill(source.slice(i + 1, end)) + c;
      i = end + 1;
    } else if (c === '`') {
      const [text, end] = maskTemplate(source, i);
      out += text;
      i = end;
    } else if (c === '/' && startsRegex(out)) {
      // A regular expression literal: its quotes and slashes are not code.
      let inClass = false;
      let end = i + 1;
      for (; end < source.length && source[end] !== '\n'; end++) {
        if (source[end] === '\\') end++;
        else if (source[end] === '[') inClass = true;
        else if (source[end] === ']') inClass = false;
        else if (source[end] === '/' && !inClass) break;
      }
      out += `/${fill(source.slice(i + 1, end))}/`;
      i = end + 1;
    } else {
      if (inTemplate) {
        if (c === '{') depth++;
        else if (c === '}') {
          if (depth === 0) return [out, i];
          depth--;
        }
      }
      out += c;
      i++;
    }
  }
  if (inTemplate) throw new Error('unterminated template expression');
  return [out, i];
}

/** Masks the template literal that starts at `start`; returns the text and the index after it. */
function maskTemplate(source: string, start: number): [string, number] {
  let out = '`';
  let i = start + 1;
  while (i < source.length) {
    const c = source[i]!;
    if (c === '\\') {
      out += `_${source[i + 1] === '\n' ? '\n' : '_'}`;
      i += 2;
    } else if (c === '`') {
      return [`${out}\``, i + 1];
    } else if (c === '$' && source[i + 1] === '{') {
      const [code, end] = maskCode(source, i + 2, true);
      out += `\${${code}}`;
      i = end + 1;
    } else {
      out += c === '\n' ? '\n' : '_';
      i++;
    }
  }
  throw new Error(`unterminated template at line ${source.slice(0, start).split('\n').length}`);
}

/** Whether a `/` after this masked code starts a regular expression and not a division. */
function startsRegex(before: string): boolean {
  const last = before.trimEnd().slice(-1);
  return last === '' || '(,=:[!&|?{};+-*%<>~^'.includes(last) || /\b(?:return|typeof|case|void|delete|in|of|else|yield|await)\s*$/.test(before.slice(-20));
}

/** Splits masked text at the commas that are not inside brackets; returns the [start, end) of each part. */
function splitTop(masked: string, from: number, to: number): Array<[number, number]> {
  const parts: Array<[number, number]> = [];
  let depth = 0;
  let start = from;
  for (let i = from; i < to; i++) {
    const c = masked[i]!;
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      parts.push([start, i]);
      start = i + 1;
    }
  }
  if (masked.slice(start, to).trim()) parts.push([start, to]);
  return parts;
}

/** The index of the bracket that closes the one at `open` in masked text. */
function closing(masked: string, open: number): number {
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    const c = masked[i]!;
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error('unbalanced brackets');
}

function elementOf(source: string, masked: string, [from, to]: [number, number]): Element {
  let a = from;
  let b = to;
  while (a < b && /\s/.test(masked[a]!)) a++;
  while (b > a && /\s/.test(masked[b - 1]!)) b--;
  const shape = masked.slice(a, b);
  if (/^'_*'$/.test(shape)) return { kind: 'word', text: source.slice(a + 1, b - 1) };
  // The hooks config counts only as the whole spread: `...noHooksConfig(h).slice(2)` is something else.
  const config = /^\.\.\.\s*(?:noHooksConfig|safeCommitConfig)\s*\(/.exec(shape);
  if (config && closing(masked, a + config[0].length - 1) === b - 1) return { kind: 'config', text: shape };
  if (shape.startsWith('...')) return { kind: 'spread', text: shape };
  return { kind: 'other', text: shape };
}

/** What the server source calls git with: every call's line, command and whether it turns hooks off. */
export interface Call {
  line: number;
  /** null when the command cannot be told. */
  command: string | null;
  hooksOff: boolean;
  readOnly: boolean;
  /** A call that is not an array literal in the second argument, or whose command is not a word. */
  unreadable: string | null;
  /** The call's options ask for the repository's hooks (`runHooks`), which git() otherwise turns off. */
  runsHooks: boolean;
}

const OPTIONS_WITH_VALUE = new Set(['-c', '-C', '--git-dir', '--work-tree']);

/** The options of `symbolic-ref` that read; `-d`, `--delete` and `-m` write a ref (and run reference-transaction). */
const SYMBOLIC_REF_READ_OPTIONS = new Set(['--short', '--quiet', '-q']);

/**
 * Whether the command, in the form it is called, leaves refs, the index and the files alone and runs
 * no hook. `diff` is never one: with a working-tree side it refreshes and writes a stale index, and
 * whether it has one cannot be told from the arguments (a path after a revision, an option's value in
 * its own token), so every diff turns hooks off. `symbolic-ref` and `config` read with one argument
 * and no option but the read ones.
 */
function isReadOnly(command: string, rest: Element[]): boolean {
  const positional = rest.filter((e) => e.kind === 'other' || (e.kind === 'word' && !e.text.startsWith('-')));
  const options = rest.flatMap((e) => (e.kind === 'word' && e.text.startsWith('-') ? [e.text] : []));
  const words = rest.flatMap((e) => (e.kind === 'word' ? [e.text] : []));
  const fixed = rest.every((e) => e.kind !== 'spread' && e.kind !== 'config');
  switch (command) {
    case '--version': case 'for-each-ref': case 'init': case 'log': case 'ls-files': case 'ls-tree': case 'merge-base': case 'rev-list': case 'rev-parse': case 'show': case 'show-ref': case 'status':
    case 'worktree list': case 'worktree prune': case 'worktree remove':
      return true;
    case 'symbolic-ref': return fixed && positional.length === 1 && options.every((o) => SYMBOLIC_REF_READ_OPTIONS.has(o));
    case 'config': return fixed && positional.length === 1 && options.length === 0;
    case 'add': return words.includes('--dry-run');
    default: return false;
  }
}

/** The runGuard's own calls are built as `[...safe, ...args]`, and `safe` is checked in a test of its own. */
const pinsItsOwnConfig = (file: string, array: string) => basename(file) === 'runGuard.ts' && array.replace(/\s/g, '') === '[...safe,...args]';

export function gitCalls(file: string, source: string): Call[] {
  const masked = mask(source);
  const calls: Call[] = [];
  const found = /(?<![.\w$])(?:git|gitText|gitSync)\s*\(/g;
  for (let hit = found.exec(masked); hit; hit = found.exec(masked)) {
    // A declaration (`function git(`, `private async git(`), not a call.
    if (DECLARATION.test(masked.slice(Math.max(0, hit.index - 20), hit.index))) continue;
    const open = hit.index + hit[0].length - 1;
    const line = source.slice(0, hit.index).split('\n').length;
    const args = splitTop(masked, open + 1, closing(masked, open));
    const arrayPart = args[1];
    const runsHooks = Boolean(args[2] && /\brunHooks\b/.test(source.slice(...args[2])));
    const unreadable = (why: string): Call => ({ line, command: null, hooksOff: false, readOnly: false, unreadable: why, runsHooks });
    if (!arrayPart || !masked.slice(...arrayPart).trim().startsWith('[')) {
      calls.push(unreadable('the arguments are not an array literal'));
      continue;
    }
    const arrayText = masked.slice(...arrayPart).trim();
    if (pinsItsOwnConfig(file, arrayText)) continue;
    const elements = splitTop(masked, arrayPart[0] + masked.slice(...arrayPart).indexOf('[') + 1, arrayPart[0] + masked.slice(...arrayPart).lastIndexOf(']')).map((r) => elementOf(source, masked, r));
    let command: string | null = null;
    let hooksOff = false;
    let at = 0;
    for (; at < elements.length; at++) {
      const e = elements[at]!;
      if (e.kind === 'config') hooksOff = true;
      else if (e.kind === 'word' && OPTIONS_WITH_VALUE.has(e.text)) at++;
      else if (e.kind === 'word' && e.text === '--version') {
        command = '--version';
        break;
      } else if (e.kind === 'word' && e.text.startsWith('-')) continue;
      else if (e.kind === 'spread') continue;
      else {
        command = e.kind === 'word' ? e.text : null;
        break;
      }
    }
    if (command === null) {
      calls.push(unreadable('the command is not a string'));
      continue;
    }
    const rest = elements.slice(at + 1);
    if (command === 'worktree') {
      const sub = rest.find((e) => e.kind !== 'word' || !e.text.startsWith('-'));
      command = `worktree ${sub?.kind === 'word' ? sub.text : '?'}`;
    }
    calls.push({ line, command, hooksOff, readOnly: isReadOnly(command, rest), unreadable: null, runsHooks });
  }
  return calls;
}

/** The commands that start a program, as the server source calls them. */
const STARTS_A_PROGRAM = /(?<![\w$])(?:runProcess|spawn|spawnSync|execFile|execFileSync|exec|execSync)\s*\(/g;
const DECLARATION = /\b(?:function|async|private|public|protected|static)\s+$/;

/** Calls that start `git` by name, which skip git() (its fsmonitor pin, and this check). */
function directGitStarts(source: string, masked: string): number[] {
  const lines: number[] = [];
  STARTS_A_PROGRAM.lastIndex = 0;
  for (let hit = STARTS_A_PROGRAM.exec(masked); hit; hit = STARTS_A_PROGRAM.exec(masked)) {
    if (DECLARATION.test(masked.slice(Math.max(0, hit.index - 20), hit.index))) continue;
    const open = hit.index + hit[0].length - 1;
    const first = splitTop(masked, open + 1, closing(masked, open))[0];
    if (!first) continue;
    const text = source.slice(...first).trim();
    if (/^(['"`])git(?:\.exe)?\1$/.test(text)) lines.push(source.slice(0, hit.index).split('\n').length);
  }
  return lines;
}

/** Imports and re-exports of git.ts that rename what they take, so a call can no longer be found by its name. */
function aliasedGitImports(source: string, masked: string): Array<{ line: number; dynamic: boolean }> {
  const found: Array<{ line: number; dynamic: boolean }> = [];
  const lineOf = (index: number) => source.slice(0, index).split('\n').length;
  const isGit = (from: number, quote: string) => /(?:^|\/)git\.ts$/.test(source.slice(from, masked.indexOf(quote, from)));
  const staticForm = /\b(?:import|export)\s+([^;'"`]*?)\s*from\s*(['"])/g;
  for (let hit = staticForm.exec(masked); hit; hit = staticForm.exec(masked)) {
    if (!isGit(hit.index + hit[0].length, hit[2]!)) continue;
    if (!/^(?:type\s+)?\{[^}]*\}$/.test(hit[1]!) || /\bas\b/.test(hit[1]!)) found.push({ line: lineOf(hit.index), dynamic: false });
  }
  const dynamicForm = /\bimport\s*\(\s*(['"])/g;
  for (let hit = dynamicForm.exec(masked); hit; hit = dynamicForm.exec(masked)) {
    if (isGit(hit.index + hit[0].length, hit[1]!)) found.push({ line: lineOf(hit.index), dynamic: true });
  }
  return found;
}

/** What is wrong with the git use of one source text; empty when each call is a read-only form or turns hooks off. */
export function problems(file: string, source: string, options: { hooksOffByDefault?: boolean } = {}): string[] {
  const name = basename(file);
  const masked = mask(source);
  // git() turns hooks off for every call itself (gitEnv; on Windows the data folder's empty hooks
  // folder, useHooksFolderOf): with hooksOffByDefault only a call that asks for runHooks is read.
  const read = gitCalls(file, source).filter((c) => !options.hooksOffByDefault || c.runsHooks);
  const calls = read.flatMap((c) => {
    if (c.unreadable) return [`${name}:${c.line} cannot be read (${c.unreadable})`];
    if (c.readOnly || c.hooksOff) return [];
    return [`${name}:${c.line} git ${c.command} can run a hook and does not turn hooks off`];
  });
  const imports = aliasedGitImports(source, masked).map((i) =>
    i.dynamic ? `${name}:${i.line} imports git.ts dynamically, so its calls cannot be checked` : `${name}:${i.line} imports git.ts with an alias, a namespace or a default import, so its calls cannot be checked`);
  const starts = directGitStarts(source, masked).map((line) => `${name}:${line} starts git without git(), which pins fsmonitor and is the one the hooks check reads`);
  return [...calls, ...imports, ...starts];
}
