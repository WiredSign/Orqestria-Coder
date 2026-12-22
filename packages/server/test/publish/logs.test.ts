import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RunLogs } from '../../src/publish/logs.ts';
import type { Runtime } from '../../src/runtime.ts';
import { cleanup, makeRuntime, scratchDir } from '../helpers.ts';

const RUN = 'run-1';
const PROJECT = 'project-1';
const MASK = '••••';

let dir: string;
let rt: Runtime;
let logDir: string;
let live: Array<{ projectId: string; type: string; payload: Record<string, unknown> }>;

beforeEach(() => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  logDir = join(dir, 'publish-logs');
  live = [];
  rt.events.subscribeEphemeral((event) => live.push({ projectId: event.projectId, type: event.type, payload: event.payload }));
});

afterEach(() => {
  rt.close();
  cleanup(dir);
});

function logs(): RunLogs {
  return new RunLogs({ dir: logDir, events: rt.events });
}

function fileOf(runId = RUN): string {
  return join(logDir, `${runId}.log`);
}

/** Everything that was stored or published: the log files of the folder and the live payloads. */
function everythingWritten(): string {
  const files = readdirSync(logDir).map((name) => readFileSync(join(logDir, name), 'utf8'));
  return [...files, JSON.stringify(live)].join('\n');
}

/** True when `haystack` still holds any run of `min` or more consecutive characters of `secret`. */
function leaksPartOf(haystack: string, secret: string, min = 6): boolean {
  for (let start = 0; start + min <= secret.length; start += 1) {
    if (haystack.includes(secret.slice(start, start + min))) return true;
  }
  return false;
}

describe('RunLogs', () => {
  it('keeps a Vercel address readable, while a value registered for the run stays masked (Ruling 116)', () => {
    const log = logs().open(RUN, PROJECT);
    const bypass = 'Kq3vT9xLm2Rw8Zp4Hs6Jd1Fy7Nc5Bg0Ua2Ve4Wi6Ox8';
    log.mask(bypass);
    const host = 'orqestria-m1-check-7eqt9uvnw-lgabors-projects.vercel.app';
    log.line(`▲ Production https://${host} [4s]`);
    log.line(`> Success! orqestria-m1-check was rolled back to ${host} (dpl_6XW4b3zQ)`);
    log.line(`x-vercel-protection-bypass: ${bypass}`);
    // Neither registered nor an address: a long token is still taken out.
    log.line(`token ${'a1b2c3d4e5'.repeat(5)}`);

    const file = readFileSync(fileOf(), 'utf8');
    expect(file).toContain(`▲ Production https://${host} [4s]`);
    expect(file).toContain(`rolled back to ${host} (dpl_6XW4b3zQ)`);
    expect(file).not.toContain(bypass);
    expect(leaksPartOf(everythingWritten(), bypass)).toBe(false);
    expect(file).toContain(`x-vercel-protection-bypass: ${MASK}`);
    expect(file).toContain('token <token>');
    expect(JSON.stringify(live)).toContain(`https://${host}`);
  });

  it('a registered secret never reaches the file or the live event', () => {
    const log = logs().open(RUN, PROJECT);
    log.mask('s3cr3t-value');
    log.line('token s3cr3t-value used');

    const file = readFileSync(fileOf(), 'utf8');
    expect(file).not.toContain('s3cr3t-value');
    expect(leaksPartOf(file, 's3cr3t-value')).toBe(false);
    expect(file).toBe(`token ${MASK} used\n`);

    expect(live).toHaveLength(1);
    const published = JSON.stringify(live[0]);
    expect(published).not.toContain('s3cr3t-value');
    expect(leaksPartOf(published, 's3cr3t-value')).toBe(false);
  });

  it('masks every occurrence of a secret in one line, also where occurrences overlap', () => {
    const log = logs().open(RUN, PROJECT);
    log.mask('hunter2hunter2');
    log.line('a hunter2hunter2 b hunter2hunter2 c hunter2hunter2hunter2 d');

    const written = everythingWritten();
    expect(leaksPartOf(written, 'hunter2hunter2')).toBe(false);
    expect(readFileSync(fileOf(), 'utf8')).toBe(`a ${MASK} b ${MASK} c ${MASK} d\n`);
  });

  it('masks a secret that the generic rules would rewrite only in part', () => {
    const secret = 'sk-live-abcdefghijklmnop-QRSTUV';
    const log = logs().open(RUN, PROJECT);
    log.mask(secret);
    log.line(`key=${secret} and again ${secret}!`);

    expect(leaksPartOf(everythingWritten(), secret)).toBe(false);
    expect(readFileSync(fileOf(), 'utf8')).toBe(`key=${MASK} and again ${MASK}!\n`);
  });

  it('masks a secret that holds a part the generic rules would rewrite and keep the rest of', () => {
    // redact alone turns this into "postgres://<credentials>@db.internal:5432/app": most of it survives.
    const secret = 'postgres://admin:Tr0ub4dor-and-3@db.internal:5432/app';
    const log = logs().open(RUN, PROJECT);
    log.mask(secret);
    log.line(`connecting to ${secret}`);
    log.line(`retry ${secret} ${secret}`);

    expect(leaksPartOf(everythingWritten(), secret)).toBe(false);
    expect(readFileSync(fileOf(), 'utf8')).toBe(`connecting to ${MASK}\nretry ${MASK} ${MASK}\n`);
  });

  it('masks a secret of regular-expression characters literally', () => {
    const log = logs().open(RUN, PROJECT);
    log.mask('p.*(a)+$[x]\\1|^');
    log.line('pass p.*(a)+$[x]\\1|^ end, not paaaaa');

    expect(readFileSync(fileOf(), 'utf8')).toBe(`pass ${MASK} end, not paaaaa\n`);
  });

  it('masks the longer of two secrets whole when one holds the other', () => {
    const log = logs().open(RUN, PROJECT);
    log.mask('open-sesame');
    log.mask('open-sesame-and-more');
    log.line('x open-sesame-and-more y open-sesame z');

    expect(readFileSync(fileOf(), 'utf8')).toBe(`x ${MASK} y ${MASK} z\n`);
    expect(leaksPartOf(everythingWritten(), 'open-sesame-and-more')).toBe(false);
  });

  it('masks a secret at the very start and the very end of a line', () => {
    const log = logs().open(RUN, PROJECT);
    log.mask('abcdef123456');
    log.line('prefix abcdef123456');
    log.line('abcdef123456 suffix');

    expect(readFileSync(fileOf(), 'utf8')).toBe(`prefix ${MASK}\n${MASK} suffix\n`);
  });

  it('masks the URL-encoded and the JSON-escaped form of a secret as well', () => {
    const secret = 'p@ss w/"rd\\1';
    const log = logs().open(RUN, PROJECT);
    log.mask(secret);
    log.line(`ftp://user:${encodeURIComponent(secret)}@host`);
    log.line(`{"password":${JSON.stringify(secret)}}`);

    const file = readFileSync(fileOf(), 'utf8');
    expect(file).not.toContain(encodeURIComponent(secret));
    expect(file).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(leaksPartOf(file, encodeURIComponent(secret))).toBe(false);
  });

  it('masks a multi-line secret whole and also line by line', () => {
    const key = ['-----BEGIN OPENSSH PRIVATE KEY-----', 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmU', 'QyNTUxOQAAACDfakefakefakefakefake', '-----END OPENSSH PRIVATE KEY-----'].join('\n');
    const log = logs().open(RUN, PROJECT);
    log.mask(key);
    log.line(`loaded ${key} ok`);
    log.line('b3BlbnNzaC1rZXktdjEAAAAABG5vbmU');
    log.line('QyNTUxOQAAACDfakefakefakefakefake');

    expect(leaksPartOf(everythingWritten(), key.split('\n')[1]!)).toBe(false);
    expect(leaksPartOf(everythingWritten(), key.split('\n')[2]!)).toBe(false);
  });

  it('masks a secret that was registered with whitespace around it', () => {
    const log = logs().open(RUN, PROJECT);
    log.mask('  tok-9f8e7d6c5b  \n');
    log.line('got tok-9f8e7d6c5b back');

    expect(readFileSync(fileOf(), 'utf8')).toBe(`got ${MASK} back\n`);
  });

  it('ignores an empty secret instead of masking between every character', () => {
    const log = logs().open(RUN, PROJECT);
    log.mask('');
    log.mask('   ');
    log.line('plain text');

    expect(readFileSync(fileOf(), 'utf8')).toBe('plain text\n');
  });

  it('keeps no secret in any file of the folder, the earlier lines included', () => {
    const log = logs().open(RUN, PROJECT);
    log.line('before registration, nothing to hide');
    log.mask('zq-8841-secret-token');
    log.line('after: zq-8841-secret-token');
    log.line('[zq-8841-secret-token]');

    expect(leaksPartOf(everythingWritten(), 'zq-8841-secret-token')).toBe(false);
    expect(log.read(0).lines.join('\n')).not.toContain('zq-8841');
    expect(log.tail(10)).not.toContain('zq-8841');
  });

  it('well-known secret shapes are redacted without registration', () => {
    const log = logs().open(RUN, PROJECT);
    log.line('Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345');
    log.line('mail me at someone@example.com');

    const { lines } = log.read(0);
    expect(lines).toEqual(['Authorization: Bearer <token>', 'mail me at <email>']);
    expect(live.map((event) => event.payload.line)).toEqual(lines);
  });

  it('the log file is owner-only', () => {
    const log = logs().open(RUN, PROJECT);
    expect(statSync(fileOf()).mode & 0o777).toBe(0o600);
    log.line('one');
    expect(statSync(fileOf()).mode & 0o777).toBe(0o600);
  });

  it('tightens the mode of a file that was left with wider permissions', () => {
    mkdirSync(logDir, { recursive: true });
    writeFileSync(fileOf(), 'old\n', { mode: 0o644 });

    logs().open(RUN, PROJECT);

    expect(statSync(fileOf()).mode & 0o777).toBe(0o600);
  });

  it('publishes each line as an ephemeral publish.log event with the run, the line and its number', () => {
    const log = logs().open(RUN, PROJECT);
    log.line('first');
    log.line('second');

    expect(live).toEqual([
      { projectId: PROJECT, type: 'publish.log', payload: { runId: RUN, line: 'first', n: 1 } },
      { projectId: PROJECT, type: 'publish.log', payload: { runId: RUN, line: 'second', n: 2 } },
    ]);
  });

  it('read continues after a line number', () => {
    const log = logs().open(RUN, PROJECT);
    expect(log.read(0)).toEqual({ lines: [], next: 0 });
    log.line('one');
    log.line('two');
    log.line('three');

    expect(log.read(0)).toEqual({ lines: ['one', 'two', 'three'], next: 3 });
    expect(log.read(2)).toEqual({ lines: ['three'], next: 3 });
    expect(log.read(3)).toEqual({ lines: [], next: 3 });
    expect(log.read(99)).toEqual({ lines: [], next: 3 });
    expect(log.read(-4)).toEqual({ lines: ['one', 'two', 'three'], next: 3 });
    expect(log.read(Number.NaN)).toEqual({ lines: ['one', 'two', 'three'], next: 3 });

    log.line('four');
    expect(log.read(3)).toEqual({ lines: ['four'], next: 4 });
  });

  it('survives a new RunLogs on the same dir', () => {
    const first = logs().open(RUN, PROJECT);
    first.line('one');
    first.line('two');

    const again = logs().open(RUN, PROJECT);
    expect(again.read(0)).toEqual({ lines: ['one', 'two'], next: 2 });

    again.line('three');
    expect(again.read(1)).toEqual({ lines: ['two', 'three'], next: 3 });
    expect(live.at(-1)?.payload).toEqual({ runId: RUN, line: 'three', n: 3 });
  });

  it('does not carry registered secrets over to a new RunLogs, and writes none to disk', () => {
    const first = logs().open(RUN, PROJECT);
    first.mask('only-in-memory-secret');
    first.line('x only-in-memory-secret y');

    expect(readFileSync(fileOf(), 'utf8')).toBe(`x ${MASK} y\n`);
    expect(readdirSync(logDir)).toEqual([`${RUN}.log`]);
  });

  it('continues the numbering after a file that ended in a partial line', () => {
    mkdirSync(logDir, { recursive: true });
    writeFileSync(fileOf(), 'one\ntwo\npart', { mode: 0o600 });

    const log = logs().open(RUN, PROJECT);
    log.line('three');

    expect(log.read(0)).toEqual({ lines: ['one', 'two', 'part', 'three'], next: 4 });
  });

  it('shares the count and the secrets between two opens of one run in the same RunLogs', () => {
    const set = logs();
    const a = set.open(RUN, PROJECT);
    const b = set.open(RUN, PROJECT);
    a.mask('shared-secret-xyz');
    a.line('one');
    b.line('two shared-secret-xyz');

    expect(a.read(0)).toEqual({ lines: ['one', `two ${MASK}`], next: 2 });
    expect(live.map((event) => event.payload.n)).toEqual([1, 2]);
  });

  it('close lets go of a run and its secrets; the next open continues the file', () => {
    const set = logs();
    const before = set.open(RUN, PROJECT);
    before.mask('released-secret-xyz');
    before.line('one');

    set.close(RUN);
    set.close('never-opened');
    const after = set.open(RUN, PROJECT);
    after.line('two released-secret-xyz');

    expect(after).not.toBe(before);
    // Nothing is held for the run any more: a caller that still has a value registers it again.
    expect(after.read(0)).toEqual({ lines: ['one', 'two released-secret-xyz'], next: 2 });
    expect(live.map((event) => event.payload.n)).toEqual([1, 2]);
  });

  it('keeps runs apart', () => {
    const set = logs();
    set.open('run-a', PROJECT).line('in a');
    set.open('run-b', 'project-2').line('in b');

    expect(set.open('run-a', PROJECT).read(0).lines).toEqual(['in a']);
    expect(set.open('run-b', 'project-2').read(0).lines).toEqual(['in b']);
    expect(live.map((event) => event.projectId)).toEqual([PROJECT, 'project-2']);
  });

  it('stores a text of several lines as several numbered lines', () => {
    const log = logs().open(RUN, PROJECT);
    log.line('a\nb\r\nc\n');
    log.line('');

    expect(log.read(0)).toEqual({ lines: ['a', 'b', 'c', ''], next: 4 });
    expect(live.map((event) => event.payload.n)).toEqual([1, 2, 3, 4]);
  });

  it('tail returns the last lines, as text', () => {
    const log = logs().open(RUN, PROJECT);
    expect(log.tail(3)).toBe('');
    for (const word of ['one', 'two', 'three', 'four']) log.line(word);

    expect(log.tail(2)).toBe('three\nfour');
    expect(log.tail(10)).toBe('one\ntwo\nthree\nfour');
    expect(log.tail(0)).toBe('');
    expect(log.tail(-1)).toBe('');
  });

  it('refuses a run id that would leave the log folder', () => {
    const set = logs();
    for (const bad of ['', '../x', 'a/b', 'a\\b', '.', '..', 'run 1', 'a\0b']) {
      expect(() => set.open(bad, PROJECT), JSON.stringify(bad)).toThrow();
    }
  });
});
