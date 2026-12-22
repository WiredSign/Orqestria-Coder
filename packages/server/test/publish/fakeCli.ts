/**
 * Test support for the code that runs a provider CLI: the fake `vercel` and `npm` in
 * fixtures/publish/bin, a script for the fake CLI, and a reader for the calls it recorded. Nothing
 * here runs a real CLI or reaches the network.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const FAKE_CLI = join(HERE, '../fixtures/publish/bin/fake-cli.mjs');
export const FAKE_NPM = join(HERE, '../fixtures/publish/bin/fake-npm.mjs');
const VERCEL_FIXTURES = join(HERE, '../fixtures/publish/vercel');

/** The absolute path of a recorded Vercel CLI output, for a fake CLI response. */
export const fixture = (name: string): string => join(VERCEL_FIXTURES, name);

export interface FakeResponse {
  /** Files (absolute, or relative to the script) whose text is printed. */
  stdout?: string;
  stderr?: string;
  /** Inline text, for output no recording exists for. */
  stdoutText?: string;
  stderrText?: string;
  exitCode?: number;
  /** A file the child's stdin is saved to. */
  stdinTo?: string;
  /** Print, then stay alive until the process is signalled, or its parent is gone (Ruling 117). */
  hang?: boolean;
}
/** `argv` is a prefix of the call's arguments; the longest matching prefix wins. */
export interface FakeRule extends FakeResponse {
  argv: string[];
  /** One response per call, in order; the last one repeats. */
  responses?: FakeResponse[];
}
export interface FakeCall {
  argv: string[];
  pid: number;
  /** The index of the rule that answered, or null when none did. */
  rule: number | null;
  n: number;
  stdin: string | null;
  /** The variables the fake CLI watches: their value in the child's environment, or null when unset. */
  env: Record<string, string | null>;
  /** Only on a line the fake npm wrote. */
  tool?: 'npm';
  cwd?: string;
}

/** A folder holding a script, the calls file and an empty `bin` for a PATH that holds no CLI. */
export class FakeCliKit {
  readonly dir: string;
  readonly script: string;
  readonly callsFile: string;
  readonly emptyBin: string;

  constructor(dir: string, rules: FakeRule[] = []) {
    this.dir = dir;
    this.script = join(dir, 'fake-cli-script.json');
    this.callsFile = join(dir, 'fake-cli-calls.jsonl');
    this.emptyBin = join(dir, 'empty-bin');
    mkdirSync(this.emptyBin, { recursive: true });
    writeFileSync(this.callsFile, '');
    this.setRules(rules);
  }

  setRules(rules: FakeRule[]): void {
    writeFileSync(this.script, JSON.stringify(rules));
  }

  /** The environment the code under test starts its children from: the fake CLI's files and a PATH with no CLI on it. */
  env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return { ...process.env, PATH: this.emptyBin, FAKE_CLI_SCRIPT: this.script, FAKE_CLI_CALLS: this.callsFile, ...extra };
  }

  calls(): FakeCall[] {
    return readFileSync(this.callsFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as FakeCall);
  }

  /** The recorded calls of the fake CLI whose first argument is `first`. */
  callsOf(first: string): FakeCall[] {
    return this.calls().filter((call) => call.tool === undefined && call.argv[0] === first);
  }
}

/** Polls `check` until it is true; fails the test with `what` after `timeoutMs`. */
export async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  for (const end = Date.now() + timeoutMs; Date.now() < end;) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/**
 * The fake CLI's sign-ins (`fake-cli.mjs login`) still running whose command line names one of `dirs`
 * (the scratch folders of a test), by pid: a test that started a sign-in must leave none behind
 * (Ruling 117). A process that has ended and is not reaped yet is not counted.
 */
export function liveFakeLogins(dirs: readonly string[]): number[] {
  // The whole process table, full command lines: past the 1 MB default on a busy machine (agent CLIs have long ones).
  const listed = execFileSync('ps', ['-A', '-ww', '-o', 'pid=,stat=,args='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return listed.split('\n').flatMap((line) => {
    const found = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!found) return [];
    const [, pid = '', stat = '', args = ''] = found;
    const login = args.includes('fake-cli.mjs') && /\slogin(\s|$)/.test(args) && dirs.some((dir) => args.includes(dir));
    return login && !stat.startsWith('Z') ? [Number(pid)] : [];
  });
}
