import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  buildProblemReport,
  openSealedReport,
  ProblemLog,
  PROBLEM_REPORT_PUBLIC_KEY,
  scrubForReport,
  sealReport,
  sendProblemReport,
  cleanNote,
} from '../src/problemReport.ts';

const who = { home: '/Users/kovacs.anna', user: 'kovacs.anna' };

describe('what a problem report may carry', () => {
  it('takes keys, tokens, emails and passwords in URLs out', () => {
    const text = scrubForReport([
      'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789',
      'key sk-ant-api03-abcdefghijklmnopqrstuvwx',
      'mail anna@ugyfel.hu',
      'postgres://admin:titok@db.ugyfel.hu/prod',
      'token ghp_abcdefghijklmnopqrstuvwxyz0123456789AB',
    ].join('\n'), who);
    expect(text).not.toMatch(/abcdefghijklmnop|anna@|titok|ugyfel/);
    expect(text).toContain('<email>');
  });

  it('keeps no folder or file of the person, only where the app itself lives', () => {
    const text = scrubForReport([
      'opening /Users/kovacs.anna/Ügyfelek/Acme Kft/szerzodes.pdf',
      'C:\\Users\\kovacs.anna\\Documents\\Acme\\terv.docx failed',
      'runtime at /Applications/Orqestria.app/Contents/Resources/runtime/server.js:12',
      'log at /Users/kovacs.anna/Library/Logs/Orqestria/orqestria.log',
      'cli /home/orqestria/.local/bin/claude',
    ].join('\n'), who);
    expect(text).not.toMatch(/Ügyfelek|Acme|szerzodes|terv\.docx|Documents/);
    expect(text).not.toContain('kovacs.anna');
    expect(text).toContain('/Applications/Orqestria.app/Contents/Resources/runtime/server.js:12');
    expect(text).toContain('~/Library/Logs/Orqestria/orqestria.log');
    expect(text).toContain('/.local/bin/claude');
  });

  // A Windows report (2026-12-14) hid the very paths the isolation refused, so its cause could not be read:
  // the system's own places in WSL and the app's own request paths are nobody's files.
  it('keeps the system places of WSL and the app\'s own request paths, still hiding the person\'s', () => {
    const text = scrubForReport([
      '[page] unknown: POST /api/engines/codex/check · Codex CLI · exit 1',
      'isolation blocked: read /mnt/wsl/resolv.conf, write /run/user/1000/codex.sock',
      'opening /mnt/c/Users/kovacs.anna/Ügyfelek/terv.docx',
    ].join('\n'), who);
    expect(text).toContain('POST /api/engines/codex/check');
    expect(text).toContain('read /mnt/wsl/resolv.conf');
    expect(text).toContain('write /run/user/1000/codex.sock');
    expect(text).not.toMatch(/Ügyfelek|terv\.docx|kovacs/);
  });

  it('keeps the hosts of the services Orqestria talks to, and hides any other address', () => {
    const text = scrubForReport('fetch https://orqestria.com/updates/releases-windows.json failed; GET https://shop.ugyfel.hu/admin?id=42 503; 10.1.2.3', who);
    expect(text).toContain('https://orqestria.com/…');
    expect(text).not.toMatch(/ugyfel|admin\?id|10\.1\.2\.3/);
  });

  it('cuts a very long line', () => {
    expect(scrubForReport('x '.repeat(1000), who).length).toBeLessThanOrEqual(401);
  });
});

describe('the problems the app noticed', () => {
  it('keeps the last twenty, scrubbed, newest last', () => {
    const log = new ProblemLog({ ...who, now: () => new Date('2026-11-21T10:00:00Z') });
    for (let i = 0; i < 25; i++) log.record({ source: 'page', code: `c${i}`, message: `failed for anna@ugyfel.hu #${i}` });
    const list = log.list();
    expect(list).toHaveLength(20);
    expect(list[19]).toEqual({ at: '2026-11-21T10:00:00.000Z', source: 'page', code: 'c24', message: 'failed for <email> #24' });
  });

  it('refuses a code that is not machine text', () => {
    const log = new ProblemLog({ ...who });
    log.record({ source: 'page', code: 'Anna Kovács szerződése', message: 'x' });
    expect(log.list()[0]?.code).toBe('unknown');
  });
});

describe('the report', () => {
  const report = buildProblemReport({
    reference: '7b1f4a52-0c1e-4a5e-9a51-3f0b7d0c2a11',
    version: '0.5.2140', platform: 'win32', osVersion: '10.0.26100', arch: 'x64', locale: 'hu',
    problems: [{ at: '2026-11-21T10:00:00.000Z', source: 'shell', code: 'update_failed', message: 'installer check failed' }],
    log: ['line 1', 'opening /Users/kovacs.anna/Ügyfelek/a.pdf', ...Array.from({ length: 400 }, (_, i) => `tail ${i}`)].join('\n'),
    ...who,
  });

  it('carries the version, the system, the problems and only the end of the log', () => {
    expect(report.meta).toEqual({ version: '0.5.2140', platform: 'win32', arch: 'x64', code: 'update_failed' });
    expect(report.text).toContain('Orqestria 0.5.2140');
    expect(report.text).toContain('win32 10.0.26100 (x64)');
    expect(report.text).toContain('update_failed');
    expect(report.text).toContain('tail 399');
    expect(report.text).not.toContain('line 1');
    expect(report.text).not.toContain('Ügyfelek');
  });

  it('is sealed for the developer: only the private key opens it', () => {
    const keys = generateKeyPairSync('x25519');
    const publicPem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privatePem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const sealed = sealReport(report.text, publicPem);
    expect(JSON.stringify(sealed)).not.toContain('update_failed');
    expect(openSealedReport(sealed, privatePem)).toBe(report.text);
    const other = generateKeyPairSync('x25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(() => openSealedReport(sealed, other)).toThrow();
  });

  it('ships with a public key it can seal with', () => {
    expect(() => sealReport('x', PROBLEM_REPORT_PUBLIC_KEY)).not.toThrow();
  });
});

describe('sending', () => {
  const meta = { version: '0.5.2426', platform: 'darwin', arch: 'arm64', os: '15.2.0', locale: 'hu', code: 'reply_failed:codex:unknown', installation: null } as const;

  it('posts the report and the note in plain text for the developers, without cookies or anything sealed', async () => {
    const fetch = vi.fn(async () => ({ ok: true, status: 202 }));
    const ok = await sendProblemReport({ reference: 'r', meta, report: 'Orqestria 0.5.2426\n## log\nline', note: 'Codex will not answer', fetch });
    expect(ok).toBe(true);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, { method: string; body: string; credentials: string }];
    expect(url).toBe('https://orqestria.com/api/desktop/problem-reports');
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('omit');
    expect(JSON.parse(init.body)).toEqual({ v: 2, reference: 'r', meta, report: 'Orqestria 0.5.2426\n## log\nline', note: 'Codex will not answer' });
  });

  it('says false when the server could not pass it on, refuses it, or cannot be reached', async () => {
    const send = (fetch: Parameters<typeof sendProblemReport>[0]['fetch']) => sendProblemReport({ reference: 'r', meta, report: 'x', note: '', fetch });
    expect(await send(async () => ({ ok: false, status: 502 }))).toBe(false);
    expect(await send(async () => ({ ok: false, status: 429 }))).toBe(false);
    expect(await send(async () => { throw new Error('offline'); })).toBe(false);
  });

  it('counts only an accepted report as sent, not any other success', async () => {
    expect(await sendProblemReport({ reference: 'r', meta, report: 'x', note: '', fetch: async () => ({ ok: true, status: 200 }) })).toBe(false);
  });
});

describe('the note', () => {
  it('is the person\'s words, scrubbed like the report and cut to 2000 characters', () => {
    const note = cleanNote(`  write me at anna@ugyfel.hu, the file is /Users/kovacs.anna/Ügyfelek/terv.docx ${'x'.repeat(3000)}`, who);
    expect(note).not.toMatch(/anna@|Ügyfelek/);
    expect(note.length).toBeLessThanOrEqual(2000);
    expect(note.startsWith('write me at')).toBe(true);
  });
});

describe('the end of the log', () => {
  it('reads only the last part of a long log, from a whole line, and nothing when there is none', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { readLogTail } = await import('../src/problemReport.ts');
    const dir = mkdtempSync(join(tmpdir(), 'orq-report-'));
    try {
      const path = join(dir, 'orqestria.log');
      writeFileSync(path, Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n'));
      const tail = readLogTail(path, 1000);
      expect(tail.length).toBeLessThanOrEqual(1000);
      expect(tail.split('\n')[0]).toMatch(/^line \d+$/);
      expect(tail.endsWith('line 4999')).toBe(true);
      expect(readLogTail(join(dir, 'missing.log'))).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the size of a report', () => {
  it('stays within what orqestria.com takes, dropping the oldest log lines first', () => {
    const report = buildProblemReport({
      reference: 'r', version: '1', platform: 'darwin', osVersion: '15', arch: 'arm64', locale: 'en', problems: [],
      log: Array.from({ length: 300 }, (_, i) => `${i} ${'ab '.repeat(130)}`).join('\n'), ...who,
    });
    expect(Buffer.byteLength(report.text)).toBeLessThanOrEqual(64 * 1024);
    expect(report.text).toContain('\n299 ab ab');
    expect(report.text).not.toContain('\n0 ab ab');
  });
});
