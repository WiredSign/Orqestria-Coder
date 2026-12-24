import { runProcess } from '@orqestria/providers';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db.ts';
import { migrations } from '../src/migrations.ts';
import { findChrome } from '../src/preview.ts';
import { parseChecks, runApiCheck, runBrowserCheck, runCommandCheck, runTestCheck, testCheckCommand, testCheckPassed } from '../src/roadmap/checks.ts';
import { roadmapReviewBlock, roadmapWorkBlock } from '../src/roadmap/runPrompt.ts';
import type { CheckDef } from '../src/roadmap/types.ts';
import { cleanup, scratchDir } from './helpers.ts';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ids = new Set(['c1', 'c2']);
const block = (checks: unknown) => `Done.\n\n\`\`\`orqestria-checks\n${JSON.stringify(checks)}\n\`\`\``;

describe('the orqestria-checks block', () => {
  it('keeps a browser check with an interaction and an expectation after it', () => {
    const steps = [{ goto: '/clients/1' }, { fill: 'Jegyzet', value: 'Hello' }, { click: 'Mentés' }, { reload: true }, { expectText: 'Hello' }];
    expect(parseChecks(block([{ criterionId: 'c1', kind: 'browser', steps }]), ids)).toEqual({ checks: [{ criterionId: 'c1', kind: 'browser', steps }], refused: [] });
  });

  it('refuses a check without an interaction, without an expectation after it, too long, or of an unknown criterion', () => {
    const { checks, refused } = parseChecks(block([
      { criterionId: 'c1', kind: 'browser', steps: [{ goto: '/' }, { expectText: 'Hello' }] },
      { criterionId: 'c1', kind: 'browser', steps: [{ goto: '/' }, { expectText: 'x' }, { click: 'Mentés' }] },
      { criterionId: 'c2', kind: 'browser', steps: [{ goto: '/' }, ...Array.from({ length: 25 }, () => ({ click: 'a' })), { expectText: 'x' }] },
      { criterionId: 'cX', kind: 'test', file: 'test/a.test.ts', name: 'a' },
      { criterionId: 'c2', kind: 'api', requests: Array.from({ length: 11 }, () => ({ method: 'GET', path: '/api/x', expectStatus: 200 })) },
      { criterionId: 'c2', kind: 'test', file: '../outside.test.ts', name: 'a' },
      { criterionId: 'c2', kind: 'browser', steps: [{ goto: '/' }, { hover: 'x' }, { expectText: 'x' }] },
    ]), ids);
    expect(checks).toEqual([]);
    expect(refused.map((r) => r.reason)).toEqual([
      expect.stringContaining('interaction'),
      expect.stringContaining('expectation after'),
      expect.stringContaining('25'),
      expect.stringContaining('criterion'),
      expect.stringContaining('10'),
      expect.stringContaining('file'),
      expect.stringContaining('step'),
    ]);
  });

  it('keeps an API check with an expectation and a test check inside the repository', () => {
    const api = { criterionId: 'c1', kind: 'api', requests: [{ method: 'POST', path: '/api/notes', json: { text: 'a' }, expectStatus: 201 }, { method: 'GET', path: '/api/notes', expectJson: { '0.text': 'a' } }] };
    const test = { criterionId: 'c2', kind: 'test', file: 'test/notes.test.ts', name: 'keeps a note' };
    expect(parseChecks(block([api, test]), ids).checks).toEqual([api, test]);
    expect(parseChecks('no block', ids)).toEqual({ checks: [], refused: [] });
  });

  it('refuses navigation-only, initial-URL and absence-only browser proofs', () => {
    const checks = [
      [{ goto: '/' }, { press: 'Tab' }, { expectText: 'Welcome' }],
      [{ goto: '/' }, { click: 'Save' }, { expectUrl: '/' }],
      [{ goto: '/' }, { click: 'Save' }, { expectNoText: 'Error' }],
    ].map((steps) => ({ criterionId: 'c1', kind: 'browser', steps }));
    expect(parseChecks(block(checks), ids).checks).toEqual([]);
    expect(parseChecks(block([{ criterionId: 'c1', kind: 'browser', steps: [{ goto: '/login' }, { fill: 'Email', value: 'a@b.test' }, { press: 'Enter' }, { expectUrl: '/dashboard' }] }]), ids).checks).toHaveLength(1);
  });

  it('keeps a command check: an argv, a folder inside the repository, the exit code and output it expects, a time limit', () => {
    const full = { criterionId: 'c1', kind: 'command', argv: ['python', '-m', 'invoices', 'total', 'sample.csv'], cwd: 'tools/cli', expectExit: 0, expectStdout: 'Total: 42', timeoutSeconds: 30 };
    const bare = { criterionId: 'c2', kind: 'command', argv: ['go', 'run', './cmd/report'] };
    expect(parseChecks(block([full, bare]), ids).checks).toEqual([full, bare]);
  });

  it('refuses a command check that leaves the repository, has no program, or a limit out of range', () => {
    const refused = [
      { argv: ['ls'], cwd: '../other-project' },
      { argv: ['ls'], cwd: '/etc' },
      { argv: ['ls'], cwd: '-rf' },
      { argv: [] },
      { argv: [''] },
      { argv: ['ls', 3] },
      { argv: 'ls -la' },
      { argv: ['ls'], timeoutSeconds: 0 },
      { argv: ['ls'], timeoutSeconds: 3600 },
      { argv: ['ls'], expectExit: 1.5 },
      { argv: ['ls'], expectStdout: '   ' },
    ].map((fields) => ({ criterionId: 'c1', kind: 'command', ...fields }));
    const parsed = parseChecks(block(refused), ids);
    expect(parsed.checks).toEqual([]);
    expect(parsed.refused).toHaveLength(refused.length);
  });

  it('tells the lead how to write a command check, with an example the runtime accepts', () => {
    const text = roadmapWorkBlock([{ path: 'Invoices', criteria: [{ id: 'c1', text: 'The total is printed', version: 1 }] }]);
    expect(text).toContain('"kind": "command"');
    const example = /\{"criterionId": "<id>", "kind": "command"[^\n]*?\}(?=[:,.]? )/.exec(text)?.[0];
    expect(example).toBeDefined();
    expect(parseChecks(block([JSON.parse(example!.replace('"<id>"', '"c1"'))]), ids).checks).toHaveLength(1);
  });

  it('binds evidence checks to inspected per-file fields in both author and review prompts', () => {
    const parts = [{ path: 'Security audit exports', criteria: [{ id: 'c1', text: 'Archived findings retain their severity', version: 1 }] }];
    for (const prompt of [roadmapWorkBlock(parts), roadmapReviewBlock(parts, '[]')]) {
      expect(prompt).toContain('Inspect each evidence file');
      expect(prompt).toContain('missing, malformed or wrong-type');
      expect(prompt).toContain('does not prove a fresh browser run');
    }
  });

  it('refuses option-like test filenames and empty API expectations', () => {
    expect(parseChecks(block([
      { criterionId: 'c1', kind: 'test', file: '--passWithNoTests', name: 'anything' },
      { criterionId: 'c1', kind: 'api', requests: [{ method: 'GET', path: '/', expectJson: {} }] },
    ]), ids).checks).toEqual([]);
  });
});

/** A tiny app: a note saved by a form, shown after a reload, unless it forgets (`saves: false`). */
function app(saves: boolean): Promise<{ server: Server; url: string }> {
  let note = '';
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/save') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        if (saves) note = new URLSearchParams(body).get('note') ?? '';
        res.writeHead(303, { Location: '/' }).end();
      });
      return;
    }
    if (req.url === '/api/notes' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        if (saves) note = (JSON.parse(body) as { text: string }).text;
        res.writeHead(201, { 'content-type': 'application/json' }).end('{"ok":true}');
      });
      return;
    }
    if (req.url === '/api/notes') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([{ text: note }]));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>Notes</title><form method="post" action="/save"><label>Jegyzet <textarea name="note"></textarea></label><button>Mentés</button></form><p id="saved">${note}</p>`);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })));
}

const saveAndReload: CheckDef = { criterionId: 'c1', kind: 'browser', steps: [{ goto: '/' }, { fill: 'Jegyzet', value: 'Hívd vissza kedden' }, { click: 'Mentés' }, { reload: true }, { expectText: 'Hívd vissza kedden' }] };

describe.skipIf(!findChrome())('the browser runner', () => {
  let good: { server: Server; url: string };
  let forgetful: { server: Server; url: string };
  beforeAll(async () => {
    good = await app(true);
    forgetful = await app(false);
  });
  afterAll(() => {
    good.server.close();
    forgetful.server.close();
  });

  it('save → reload → read back passes on an app that saves', async () => {
    const outcome = await runBrowserCheck(saveAndReload, { baseUrl: good.url, signal: new AbortController().signal });
    expect(outcome).toEqual(expect.objectContaining({ result: 'passed', failedStep: null }));
    expect(outcome.log).toHaveLength(5);
  }, 60_000);

  it('the same check fails on an app that forgets, with the step and a picture', async () => {
    const outcome = await runBrowserCheck(saveAndReload, { baseUrl: forgetful.url, signal: new AbortController().signal });
    expect(outcome.result).toBe('failed');
    expect(outcome.failedStep).toBe(4);
    expect(outcome.reason).toContain('Hívd vissza kedden');
    expect(outcome.pictures.length).toBeGreaterThan(0);
    expect(outcome.code).toBe('target_missing');
  }, 60_000);

  it('a step that never finds its element fails within the limit', async () => {
    const started = Date.now();
    const outcome = await runBrowserCheck({ criterionId: 'c1', kind: 'browser', steps: [{ goto: '/' }, { click: 'Nincs ilyen gomb' }, { expectText: 'x' }] }, { baseUrl: good.url, signal: new AbortController().signal, timeoutMs: 20_000 });
    expect(outcome).toEqual(expect.objectContaining({ result: 'failed', failedStep: 1, code: 'target_missing' }));
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 60_000);

  it('never leaves the app: a goto to another origin fails', async () => {
    const outcome = await runBrowserCheck({ criterionId: 'c1', kind: 'browser', steps: [{ goto: 'https://example.com/' }, { click: 'x' }, { expectText: 'x' }] }, { baseUrl: good.url, signal: new AbortController().signal });
    expect(outcome).toEqual(expect.objectContaining({ result: 'failed', failedStep: 0, code: 'target_missing' }));
  }, 60_000);

  it('masks the given values in the log', async () => {
    const outcome = await runBrowserCheck({ criterionId: 'c1', kind: 'browser', steps: [{ goto: '/' }, { fill: 'Jegyzet', value: 'titok123' }, { click: 'Mentés' }, { expectText: 'titok123' }] }, { baseUrl: good.url, signal: new AbortController().signal, mask: ['titok123'] });
    expect(outcome.result).toBe('passed');
    expect(outcome.log.join('\n')).not.toContain('titok123');
  }, 60_000);

  it('does not let a URL substring prove a different destination', async () => {
    const outcome = await runBrowserCheck({ criterionId: 'c1', kind: 'browser', steps: [{ goto: '/not-dashboard' }, { press: 'Enter' }, { expectUrl: '/' }] }, { baseUrl: good.url, signal: new AbortController().signal });
    expect(outcome.result).toBe('failed');
  }, 30_000);

  it('waits for text to disappear after a positive assertion', async () => {
    const server = createServer((_req, res) => res.end(`<button onclick="document.getElementById('busy').textContent='Saving';setTimeout(()=>document.getElementById('busy').remove(),1200)">Save</button><p id="busy"></p>`));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const outcome = await runBrowserCheck({ criterionId: 'c1', kind: 'browser', steps: [{ goto: '/' }, { click: 'Save' }, { expectText: 'Saving' }, { expectNoText: 'Saving' }] }, { baseUrl: url, signal: new AbortController().signal });
      expect(outcome.result).toBe('passed');
    } finally { server.close(); }
  }, 30_000);

  it('does not treat a hidden duplicate as proof that all matching text disappeared', async () => {
    const server = createServer((_req, res) => res.end(`<p hidden>Saving</p><p>Saving</p><button onclick="document.getElementById('result').textContent='Saved'">Save</button><p id="result"></p>`));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const outcome = await runBrowserCheck({ criterionId: 'c1', kind: 'browser', steps: [{ goto: '/' }, { click: 'Save' }, { expectText: 'Saved' }, { expectNoText: 'Saving' }] }, { baseUrl: url, signal: new AbortController().signal });
      expect(outcome).toMatchObject({ result: 'failed', failedStep: 3 });
    } finally { server.close(); }
  }, 30_000);

  it('finds the visible text when an earlier match on the page is hidden', async () => {
    const server = createServer((_req, res) => res.end(`<p hidden>Open the invoice link in the mail.</p><button onclick="document.getElementById('result').hidden=false">Pay</button><label id="result" hidden>Invoice link</label>`));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const outcome = await runBrowserCheck({ criterionId: 'c1', kind: 'browser', steps: [{ goto: '/' }, { click: 'Pay' }, { expectText: 'Invoice link' }] }, { baseUrl: url, signal: new AbortController().signal });
      expect(outcome.result).toBe('passed');
    } finally { server.close(); }
  }, 30_000);

  it('uses the visible button and field when an earlier one of the same name is hidden', async () => {
    const server = createServer((_req, res) => res.end(`<!doctype html><form hidden><label>Name <input></label><button>Save</button></form><label>Name <input id="n"></label><button onclick="document.getElementById('result').textContent='Saved '+document.getElementById('n').value">Save</button><p id="result"></p>`));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const outcome = await runBrowserCheck({ criterionId: 'c1', kind: 'browser', steps: [{ goto: '/' }, { fill: 'Name', value: 'Ada' }, { click: 'Save' }, { expectText: 'Saved Ada' }] }, { baseUrl: url, signal: new AbortController().signal, timeoutMs: 15_000 });
      expect(outcome.result).toBe('passed');
    } finally { server.close(); }
  }, 30_000);

  it('chooses an option by its words when an invisible control lies over them', async () => {
    const option = (kind: string, name: string) => `<label style="position:relative;display:inline-block;padding:20px"><input type="${kind}" name="o" value="${name}" style="position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0" onchange="document.getElementById('result').textContent='Chosen '+this.value"><span>${name}</span></label>`;
    const server = createServer((_req, res) => res.end(`<!doctype html>${option('radio', 'Morning tide')}${option('checkbox', 'Remind me')}<p id="result"></p>`));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const outcome = await runBrowserCheck({ criterionId: 'c1', kind: 'browser', steps: [{ goto: '/' }, { click: 'Morning tide' }, { expectText: 'Chosen Morning tide' }, { click: 'Remind me' }, { expectText: 'Chosen Remind me' }] }, { baseUrl: url, signal: new AbortController().signal, timeoutMs: 40_000 });
      expect(outcome.result, JSON.stringify(outcome.reason)).toBe('passed');
    } finally { server.close(); }
  }, 60_000);

  it('shows where the text it found stands, so a longer sentence is not taken for the thing looked for', async () => {
    const server = createServer((_req, res) => res.end(`<button onclick="this.after('Paid')">Pay</button><p>You can download every invoice later from the receipts page of your account.</p>`));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const outcome = await runBrowserCheck({ criterionId: 'c1', kind: 'browser', steps: [{ goto: '/' }, { click: 'Pay' }, { expectText: 'Paid' }, { expectNoText: 'Receipt' }] }, { baseUrl: url, signal: new AbortController().signal });
      expect(outcome).toMatchObject({ result: 'failed', failedStep: 3 });
      expect(outcome.log.join('\n')).toContain('invoice later from the receipts page');
    } finally { server.close(); }
  }, 30_000);

  it('blocks decorative external resources without failing a valid local interaction', async () => {
    let received = 0;
    const outside = createServer((_req, res) => { received++; res.end('External'); });
    await new Promise<void>((resolve) => outside.listen(0, '127.0.0.1', resolve));
    const otherUrl = `http://127.0.0.1:${(outside.address() as AddressInfo).port}`;
    const server = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(`<img src="${otherUrl}/decoration.png"><button onclick="document.getElementById('result').textContent='Saved'">Save</button><p id="result"></p>`));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const outcome = await runBrowserCheck({ criterionId: 'c1', kind: 'browser', steps: [{ goto: '/' }, { click: 'Save' }, { expectText: 'Saved' }] }, { baseUrl: url, signal: new AbortController().signal });
      expect(outcome, JSON.stringify({ reason: outcome.reason, log: outcome.log })).toMatchObject({ result: 'passed' });
      expect(received).toBe(0);
    } finally { server.close(); outside.close(); }
  }, 30_000);

  it('blocks a cross-origin HTTP redirect after a same-origin redirect hop', async () => {
    let received = 0;
    const outside = createServer((_req, res) => { received++; res.end('External'); });
    await new Promise<void>((resolve) => outside.listen(0, '127.0.0.1', resolve));
    const otherUrl = `http://127.0.0.1:${(outside.address() as AddressInfo).port}`;
    const server = createServer((req, res) => {
      if (req.url === '/next') res.writeHead(303, { location: '/hop' }).end();
      else if (req.url === '/hop') res.writeHead(302, { location: otherUrl }).end();
      else res.end('<a href="/next">Continue</a>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const outcome = await runBrowserCheck({ criterionId: 'c1', kind: 'browser', steps: [{ goto: '/' }, { click: 'Continue' }, { expectText: 'External' }] }, { baseUrl: url, signal: new AbortController().signal });
      expect(outcome.result).toBe('failed');
      expect(received).toBe(0);
    } finally { server.close(); outside.close(); }
  }, 30_000);

  it('blocks cross-origin navigation before a link reaches the other server', async () => {
    let received = 0;
    const outside = createServer((_req, res) => { received++; res.end('External'); });
    await new Promise<void>((resolve) => outside.listen(0, '127.0.0.1', resolve));
    const otherUrl = `http://127.0.0.1:${(outside.address() as AddressInfo).port}`;
    const server = createServer((_req, res) => res.end(`<a href="${otherUrl}">Leave</a>`));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const outcome = await runBrowserCheck({ criterionId: 'c1', kind: 'browser', steps: [{ goto: '/' }, { click: 'Leave' }, { expectText: 'External' }] }, { baseUrl: url, signal: new AbortController().signal });
      expect(outcome.result).toBe('failed');
      expect(received).toBe(0);
    } finally { server.close(); outside.close(); }
  }, 30_000);
});

describe('test identity', () => {
  it('does not count a successful but unrelated test report', async () => {
    const dir = scratchDir();
    try {
      mkdirSync(join(dir, 'test'));
      writeFileSync(join(dir, 'test', 'feature.test.ts'), '');
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^5' } }));
      const def: CheckDef = { criterionId: 'c1', kind: 'test', file: 'test/feature.test.ts', name: 'saves' };
      const outcome = await runTestCheck(def, { cwd: dir, signal: new AbortController().signal, run: async (_bin, args) => {
        const report = args.at(-1);
        if (report) writeFileSync(report, JSON.stringify({ success: true, numFailedTests: 0, testResults: [{ name: join(dir, 'test/feature.test.ts'), assertionResults: [{ fullName: 'saves unrelated data', status: 'passed' }] }] }));
        return { exitCode: 0, signal: null, timedOut: false, cancelled: false, pgid: 1, durationMs: 1, stdout: '      Tests  1 passed (1)', stderr: '', truncated: false };
      } });
      expect(outcome.result).toBe('failed');
      expect(outcome.code).toBe('target_missing');
    } finally { cleanup(dir); }
  });
});

describe('the API runner', () => {
  it('marks a 404 as a target the check may have wrong, and a server error as the app\'s', async () => {
    const server = createServer((req, res) => res.writeHead(req.url === '/api/missing' ? 404 : 500).end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const check = (path: string): Extract<CheckDef, { kind: 'api' }> => ({ criterionId: 'c1', kind: 'api', requests: [{ method: 'GET', path, expectStatus: 200 }] });
      expect(await runApiCheck(check('/api/missing'), { baseUrl, signal: new AbortController().signal })).toEqual(expect.objectContaining({ result: 'failed', code: 'target_missing' }));
      expect((await runApiCheck(check('/api/broken'), { baseUrl, signal: new AbortController().signal })).code).toBeUndefined();
    } finally { server.close(); }
  });

  it('checks status and JSON paths', async () => {
    const good = await app(true);
    const forgetful = await app(false);
    try {
      const def: CheckDef = { criterionId: 'c1', kind: 'api', requests: [{ method: 'POST', path: '/api/notes', json: { text: 'a' }, expectStatus: 201 }, { method: 'GET', path: '/api/notes', expectJson: { '0.text': 'a' } }] };
      expect((await runApiCheck(def, { baseUrl: good.url, signal: new AbortController().signal })).result).toBe('passed');
      const failed = await runApiCheck(def, { baseUrl: forgetful.url, signal: new AbortController().signal });
      expect(failed).toEqual(expect.objectContaining({ result: 'failed', failedStep: 1 }));
    } finally {
      good.server.close();
      forgetful.server.close();
    }
  });
});

describe('the command runner', () => {
  const node = process.execPath;
  const run = (def: Partial<Extract<CheckDef, { kind: 'command' }>>, cwd: string, runner: typeof runProcess = runProcess) =>
    runCommandCheck({ criterionId: 'c1', kind: 'command', argv: [node, '-e', ''], ...def }, { cwd, signal: new AbortController().signal, run: runner });

  it('passes on the expected exit code and output, in the folder it names', async () => {
    const dir = scratchDir();
    try {
      mkdirSync(join(dir, 'tools'));
      writeFileSync(join(dir, 'tools', 'total.js'), "console.log('Total: ' + (40 + 2));");
      const outcome = await run({ argv: [node, 'total.js'], cwd: 'tools', expectStdout: 'Total: 42' }, dir);
      expect(outcome).toMatchObject({ result: 'passed', reason: null, failedStep: null });
      expect(outcome.log.join('\n')).toContain('total.js');
    } finally { cleanup(dir); }
  }, 30_000);

  it('lets a command in a subfolder read the whole project, as a monorepo package needs its root', async () => {
    // Orqestria Finance 2026-12-15: `npm test` in packages/server could not read the root package.json and node_modules,
    // so every try-out check failed with ERR_MODULE_NOT_FOUND and the task spent rounds on a failure that was not its own.
    const dir = scratchDir();
    try {
      mkdirSync(join(dir, 'packages', 'server'), { recursive: true });
      let options: Parameters<typeof runProcess>[2] | undefined;
      await run({ argv: [node, '-e', ''], cwd: 'packages/server' }, dir, async (bin, args, given) => { options = given; return runProcess(bin, args, given); });
      expect(options?.cwd).toBe(join(dir, 'packages', 'server'));
      expect((options as { readPaths?: string[] } | undefined)?.readPaths).toEqual([dir]);
    } finally { cleanup(dir); }
  }, 30_000);

  it('fails on another exit code or on missing output, with the output in the log', async () => {
    const dir = scratchDir();
    try {
      const exit = await run({ argv: [node, '-e', "console.error('no such invoice'); process.exit(3)"] }, dir);
      expect(exit).toMatchObject({ result: 'failed', failedStep: 0 });
      expect(exit.log.join('\n')).toContain('no such invoice');
      expect(await run({ argv: [node, '-e', 'process.exit(3)'], expectExit: 3 }, dir)).toMatchObject({ result: 'passed' });
      expect(await run({ argv: [node, '-e', "console.log('Total: 41')"], expectStdout: 'Total: 42' }, dir)).toMatchObject({ result: 'failed' });
      // The expected text must be on standard output, not standard error.
      expect(await run({ argv: [node, '-e', "console.error('Total: 42')"], expectStdout: 'Total: 42' }, dir)).toMatchObject({ result: 'failed' });
    } finally { cleanup(dir); }
  }, 30_000);

  it('stops a command at its time limit and fails it', async () => {
    const dir = scratchDir();
    try {
      const started = Date.now();
      const outcome = await run({ argv: [node, '-e', "console.log('ready'); setTimeout(() => {}, 60_000)"], expectStdout: 'ready', timeoutSeconds: 1 }, dir);
      expect(outcome.result).toBe('failed');
      expect(outcome.reason).toBeTruthy();
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally { cleanup(dir); }
  }, 30_000);

  it('never runs outside the repository: a folder that leads out through a link is refused before starting', async () => {
    const dir = scratchDir();
    const outside = scratchDir();
    try {
      symlinkSync(outside, join(dir, 'elsewhere'));
      for (const cwd of ['elsewhere', 'missing', '../outside']) {
        const outcome = await run({ cwd }, dir, async () => { throw new Error('must not execute'); });
        expect(outcome.result).toBe('not_run');
      }
    } finally { cleanup(dir); cleanup(outside); }
  });

  it('does not run a command that resets a database', async () => {
    const dir = scratchDir();
    try {
      const outcome = await run({ argv: ['php', 'artisan', 'migrate:fresh'] }, dir, async () => { throw new Error('must not execute'); });
      expect(outcome.result).toBe('not_run');
    } finally { cleanup(dir); }
  });

  it('says a program that is not there could not start, instead of failing the criterion', async () => {
    const dir = scratchDir();
    try {
      expect(await run({ argv: ['orqestria-no-such-program'] }, dir)).toMatchObject({ result: 'not_run' });
    } finally { cleanup(dir); }
  });
});

describe('the test runner', () => {
  it('requires one exact passing identity in JSON and JUnit reports', () => {
    const dir = scratchDir();
    try {
      mkdirSync(join(dir, 'test'));
      writeFileSync(join(dir, 'test/a.test.ts'), '');
      writeFileSync(join(dir, 'test/other.test.ts'), '');
      const expected = { cwd: dir, file: 'test/a.test.ts', name: 'Notes keeps it' };
      const report = (name = expected.name, file = join(dir, expected.file), status = 'passed') => JSON.stringify({ success: true, numFailedTests: 0, testResults: [{ name: file, assertionResults: [{ fullName: name, status }] }] });
      for (const framework of ['vitest', 'jest'] as const) {
        expect(testCheckPassed(framework, report(), 0, expected)).toBe(true);
        expect(testCheckPassed(framework, report(), 1, expected)).toBe(false);
        expect(testCheckPassed(framework, report('Notes keeps it later'), 0, expected)).toBe(false);
        expect(testCheckPassed(framework, report(expected.name, join(dir, 'test/other.test.ts')), 0, expected)).toBe(false);
        expect(testCheckPassed(framework, report(expected.name, join(dir, expected.file), 'skipped'), 0, expected)).toBe(false);
        expect(testCheckPassed(framework, 'Tests 1 passed', 0, expected)).toBe(false);
        const duplicate = JSON.parse(report());
        duplicate.testResults[0].assertionResults.push({ fullName: expected.name, status: 'passed' });
        expect(testCheckPassed(framework, JSON.stringify(duplicate), 0, expected)).toBe(false);
      }
      const phpExpected = { ...expected, name: 'NotesTest::test_keeps_it' };
      const junit = `<testsuites><testsuite><testcase classname="NotesTest" name="test_keeps_it" file="${join(dir, expected.file)}" /></testsuite></testsuites>`;
      expect(testCheckPassed('phpunit', junit, 0, phpExpected)).toBe(true);
      expect(testCheckPassed('phpunit', junit.replace('test_keeps_it', 'test_keeps_it_later'), 0, phpExpected)).toBe(false);
      expect(testCheckPassed('phpunit', junit.replace('/>', '><failure>bad</failure></testcase>'), 0, phpExpected)).toBe(false);
      expect(testCheckPassed('phpunit', 'OK (1 test, 2 assertions)', 0, phpExpected)).toBe(false);
      const namespaced = junit.replace('classname="NotesTest"', 'class="Tests\\NotesTest" classname="Tests.NotesTest"');
      expect(testCheckPassed('phpunit', namespaced, 0, { ...phpExpected, name: 'Tests\\NotesTest::test_keeps_it' })).toBe(true);
    } finally { cleanup(dir); }
  });

  it('executes only the exact Vitest file and escaped full test name', async () => {
    const dir = scratchDir();
    try {
      mkdirSync(join(dir, 'test'));
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', devDependencies: { vitest: '^5' } }));
      writeFileSync(join(dir, 'test/a.test.ts'), `import { describe, it, expect } from 'vitest'; describe('Notes', () => { it('keeps a.b', () => expect(1).toBe(1)); it('keeps axb', () => { throw new Error('wrong name ran'); }); });`);
      writeFileSync(join(dir, 'test/a.test.ts.extra.test.ts'), `import { it } from 'vitest'; it('Notes keeps a.b', () => { throw new Error('wrong file ran'); });`);
      let report = '';
      const outcome = await runTestCheck({ criterionId: 'c1', kind: 'test', file: 'test/a.test.ts', name: 'Notes keeps a.b' }, { cwd: dir, signal: new AbortController().signal, run: async (bin, args, options) => {
        const result = await runProcess(bin, args, options);
        try { report = readFileSync(args.at(-1)!, 'utf8'); } catch { /* Included in the assertion diagnostics below. */ }
        return result;
      } });
      expect(outcome, `${outcome.log.join('\n')}\n${report}`).toMatchObject({ result: 'passed', reason: null });
      const absent = await runTestCheck({ criterionId: 'c1', kind: 'test', file: 'test/a.test.ts', name: 'Notes keeps' }, { cwd: dir, signal: new AbortController().signal, run: runProcess });
      expect(absent.result).toBe('failed');
    } finally { cleanup(dir); }
  }, 30_000);

  it('rejects missing or option-like test files before starting a command', async () => {
    const dir = scratchDir();
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^5' } }));
      for (const file of ['missing.test.ts', '--passWithNoTests']) {
        const outcome = await runTestCheck({ criterionId: 'c1', kind: 'test', file, name: 'anything' }, { cwd: dir, signal: new AbortController().signal, run: async () => { throw new Error('must not execute'); } });
        expect(outcome.result).toBe('not_run');
      }
      expect(testCheckCommand(dir, { criterionId: 'c1', kind: 'test', file: '--passWithNoTests', name: 'anything' })).toBeNull();
    } finally { cleanup(dir); }
  });
});

describe('a database made before command checks', () => {
  it('keeps its checks and proofs, in their order, and then takes command checks', () => {
    const dir = scratchDir();
    try {
      const path = join(dir, 'orqestria.db');
      const before = migrations.findIndex((migration) => migration.id === '0075_roadmap_command_checks');
      expect(before).toBeGreaterThan(0);
      const at = '2026-11-05T10:00:00.000Z';
      const old = openDatabase(path, { migrations: migrations.slice(0, before) });
      old.exec(`
        INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES ('p', 'Invoices', '/nowhere', 'main', '${at}', '${at}');
        INSERT INTO roadmap_items (id, project_id, position, title, created_by, created_at, updated_at) VALUES ('i', 'p', 0, 'Totals', 't', '${at}', '${at}');
        INSERT INTO roadmap_criteria (id, project_id, item_id, position, text, created_at, updated_at) VALUES ('c', 'p', 'i', 0, 'The total is printed', '${at}', '${at}');
        INSERT INTO roadmap_checks (id, project_id, criterion_id, kind, definition, written_by, created_at, criterion_version, scope, source_commit) VALUES ('k1', 'p', 'c', 'test', '{"file":"t.py"}', 'a', '${at}', 1, 'default', 'abc');
        INSERT INTO roadmap_verifications (id, project_id, criterion_id, criterion_version, check_id, kind, result, stage, evidence, by, created_at) VALUES ('v2', 'p', 'c', 1, 'k1', 'test', 'failed', 'default', '{"reason":"x"}', 'runtime', '${at}');
        INSERT INTO roadmap_verifications (id, project_id, criterion_id, criterion_version, check_id, kind, result, stage, evidence, by, created_at) VALUES ('v1', 'p', 'c', 1, NULL, 'person', 'passed', 'default', '{}', 'gabor', '${at}');
      `);
      const rows = (db: typeof old) => [
        db.prepare('SELECT rowid, * FROM roadmap_checks ORDER BY rowid').all(),
        db.prepare('SELECT rowid, * FROM roadmap_verifications ORDER BY rowid').all(),
      ];
      const kept = rows(old);
      old.close();
      const db = openDatabase(path);
      try {
        expect(rows(db)).toEqual(kept);
        db.prepare("INSERT INTO roadmap_checks (id, project_id, criterion_id, kind, definition, written_by, created_at, criterion_version, scope) VALUES ('k2', 'p', 'c', 'command', '{}', 'a', ?, 1, 'branch')").run(at);
        db.prepare("INSERT INTO roadmap_verifications (id, project_id, criterion_id, criterion_version, check_id, kind, result, stage, by, created_at) VALUES ('v3', 'p', 'c', 1, 'k2', 'command', 'passed', 'branch', 'runtime', ?)").run(at);
        expect(() => db.prepare("INSERT INTO roadmap_checks (id, project_id, criterion_id, kind, definition, written_by, created_at) VALUES ('k3', 'p', 'c', 'shell', '{}', 'a', ?)").run(at)).toThrow();
        expect(() => db.prepare("INSERT INTO roadmap_verifications (id, project_id, criterion_id, criterion_version, check_id, kind, result, stage, by, created_at) VALUES ('v4', 'p', 'c', 1, 'gone', 'command', 'passed', 'branch', 'runtime', ?)").run(at)).toThrow();
        expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('roadmap_checks', 'roadmap_verifications') AND sql IS NOT NULL ORDER BY name").all().map((row) => (row as { name: string }).name))
          .toEqual(['roadmap_checks_criterion', 'roadmap_checks_current_default', 'roadmap_verifications_criterion']);
      } finally { db.close(); }
    } finally { cleanup(dir); }
  });
});

describe('the Node test runner (node --test)', () => {
  it('takes a test by its own title when that names one test, and by its full name when it does not', () => {
    const dir = scratchDir();
    try {
      const file = join(dir, 'a.test.mjs');
      writeFileSync(file, '');
      const suite = (name: string, body = '') => `<testsuite name="${name}"><testcase name="adds tax" file="${file}">${body}</testcase></testsuite>`;
      const passed = (xml: string, name: string) => testCheckPassed('node', `<testsuites>${xml}</testsuites>`, 0, { cwd: dir, file: 'a.test.mjs', name });
      expect(passed(suite('Invoice'), 'adds tax')).toBe(true);
      expect(passed(suite('Invoice'), 'Invoice adds tax')).toBe(true);
      expect(passed(suite('Invoice'), 'Order adds tax')).toBe(false);
      expect(passed(suite('Invoice') + suite('Order'), 'adds tax')).toBe(false);
      expect(passed(suite('Invoice') + suite('Order', '<skipped/>'), 'adds tax')).toBe(false);
    } finally { cleanup(dir); }
  });

  // ugyfelkapu-letolto (2026-11-06): approved, tested work stopped because this runner was not known.
  it('runs one named node:test test alone and proves only that one passed', async () => {
    const dir = scratchDir();
    try {
      mkdirSync(join(dir, 'tests'));
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test "tests/**/*.test.mjs"' } }));
      writeFileSync(join(dir, 'tests/a.test.mjs'), "import { describe, it, test } from 'node:test';\nimport assert from 'node:assert';\ndescribe('Notes', () => { it('keeps it', () => {}); it('drops it', () => assert.fail('no')); });\ntest('keeps it later', () => {});\n");
      const check = (name: string) => runTestCheck({ criterionId: 'c1', kind: 'test', file: 'tests/a.test.mjs', name }, { cwd: dir, signal: new AbortController().signal, run: runProcess });
      expect(testCheckCommand(dir, { criterionId: 'c1', kind: 'test', file: 'tests/a.test.mjs', name: 'Notes keeps it' }, join(dir, 'r'))?.framework).toBe('node');
      expect(await check('Notes keeps it')).toMatchObject({ result: 'passed' });
      expect(await check('Notes drops it')).toMatchObject({ result: 'failed' });
      expect(await check('Notes keeps')).toMatchObject({ result: 'failed' });
    } finally { cleanup(dir); }
  });
});
