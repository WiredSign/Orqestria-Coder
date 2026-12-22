/** Supply the test directory containing installed-0.0.1 and installed-0.0.2, each with a fresh Orqestria.app. Uses a local update feed. */
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, openSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
assert.ok(process.argv[2], 'Pass the directory containing both isolated test installs');
const here = resolve(process.argv[2]);
mkdirSync('.scratch', { recursive: true });
const root = mkdtempSync(resolve('.scratch/solo-mac-'));
console.log('Evidence', root);
const home = join(root, 'desktop'),
  repo = join(root, 'inventory'),
  envHome = join(root, 'user');
for (const dir of [home, repo, envHome]) mkdirSync(dir);
const git = (cwd, ...args) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Solo QA', '-c', 'user.email=qa@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' },
  ).trim();
git(repo, 'init', '-q', '-b', 'main');
writeFileSync(join(repo, 'stock.mjs'), 'export function total(items) {return items.length}\n');
git(repo, 'add', 'stock.mjs');
git(repo, 'commit', '-qm', 'Initial stock count');
const listen = async (s) => {
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  return s.address().port;
};
let base;
const feed = createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  res.end(
    JSON.stringify({
      version: '0.0.2',
      commit: 'local-fixture',
      date: new Date().toISOString().slice(0, 10),
      download: base + '/test',
      sourceUrl: 'https://orqestria.com/download/0.0.2/Orqestria-0.0.2-source.tar.gz',
      notes: { en: base + '/en', hu: base + '/hu', de: base + '/de' },
    }),
  );
});
base = 'http://127.0.0.1:' + (await listen(feed));
writeFileSync(
  join(root, 'offline.mjs'),
  "const orig=globalThis.fetch; globalThis.fetch=(u,...args)=>new URL(u.url??u).hostname==='127.0.0.1'?orig(u,...args):Promise.reject(new Error('offline test'));",
);
let project, item, wt, sha;
try {
  for (const [i, v] of ['0.0.1', '0.0.1', '0.0.2'].entries()) {
    const tmp = createServer();
    const port = await listen(tmp);
    await new Promise((done) => tmp.close(done));
    const url = 'http://127.0.0.1:' + port,
      log = openSync(join(root, 'runtime-' + i + '.log'), 'a');
    const resources = join(here, 'installed-' + v, 'Orqestria.app/Contents/Resources');
    const child = spawn(
      join(resources, 'node/node'),
      ['--import', join(root, 'offline.mjs'), 'runtime/orqestria.mjs', 'start', '--port', String(port)],
      {
        cwd: resources,
        env: {
          ORQESTRIA_HOME: home,
          ORQESTRIA_UPDATE_URL: base + '/latest.json',
          ORQESTRIA_BACKEND: 'cli',
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
          HOME: envHome,
          TMPDIR: process.env.TMPDIR,
          LANG: 'en_US.UTF-8',
        },
        stdio: ['ignore', log, log],
      },
    );
    try {
      let ready = false;
      for (let j = 0; j < 90 && child.exitCode === null; j++) {
        if (
          await fetch(url + '/api/health').then(
            (r) => r.ok,
            () => false,
          )
        ) {
          ready = true;
          break;
        }
        await delay(250);
      }
      assert.ok(ready, 'Runtime startup');
      const token = readFileSync(join(home, 'token'), 'utf8').trim();
      async function api(path, body, expected) {
        const r = await fetch(url + '/api/' + path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json',
            'X-Orqestria-Actor': 'Solo-QA',
          },
          body: JSON.stringify(body),
        });
        if (expected) {
          const error = (await r.json()).error;
          assert.equal(r.status, expected, JSON.stringify(error));
          assert.equal(error.code, expected === 409 ? 'conflict' : 'forbidden');
          return;
        }
        if (!r.ok) throw Error(path + ' ' + r.status + ' ' + (await r.text()).slice(0, 350));
        return r.json();
      }
      const licence = await api('licence');
      assert.equal(licence.required, false);
      assert.equal(licence.serial, null);
      const current = await api('updates/check', {});
      assert.equal(current.current, v);
      assert.equal(current.available, i < 2);
      assert.equal(current.covered, true);
      console.log('boot', i, v, licence.status, 'update offered', current.available);
      await api('remote/pair', {}, 409);
      await api('phone/team', undefined, 403);
      if (i === 0) {
        project = await api('projects', { repoPath: repo });
        item = await api('projects/' + project.id + '/work-items', {
          type: 'task',
          title: 'Sum the quantities in a stock list',
          acceptance: ['Handles varied quantities and empty lists'],
        });
        wt = await api('work-items/' + item.id + '/worktree', {});
        assert.ok(wt.path.startsWith(home + '/'));
        writeFileSync(
          join(wt.path, 'stock.test.mjs'),
          "import assert from 'node:assert/strict';import {total} from './stock.mjs';assert.equal(total([2,4,0]),6);assert.equal(total([]),0);",
        );
        const test = () =>
          spawnSync(process.execPath, ['--test', 'stock.test.mjs'], { cwd: wt.path, encoding: 'utf8' });
        const before = test();
        assert.equal(before.status, 1);
        assert.match(before.stdout, /3 !== 6/);
        writeFileSync(
          join(wt.path, 'stock.mjs'),
          'export function total(items) {return items.reduce((sum,n)=>sum+n,0)}\n',
        );
        const after = test();
        assert.equal(after.status, 0);
        git(wt.path, 'add', 'stock.test.mjs', 'stock.mjs');
        git(wt.path, 'commit', '-qm', 'Count quantities including empty lists');
        sha = git(wt.path, 'rev-parse', 'HEAD');
        const status = await api('worktrees/' + wt.id);
        assert.equal(status.ahead, 1);
        await api('work-items/' + item.id + '/evidence', {
          criterion: 0,
          reason: 'node --test stock.test.mjs failed on 3 !== 6 then passed on commit ' + sha,
        });
        console.log('real worktree test red then green', sha);
      }
      const saved = await api('work-items/' + item.id);
      assert.equal(saved.evidence.length, 1);
      assert.ok(saved.evidence[0].ref.includes(sha));
      assert.equal(git(wt.path, 'rev-parse', 'HEAD'), sha);
      const bundle = await api('catalog/export', {
        kind: 'project', id: project.id,
        package: { id: 'inventory', name: 'Stock', version: '1.0.0', description: '', readme: '', requirements: [] },
      });
      assert.equal(bundle.format, 'orqestria.bundle');
      assert.equal(bundle.entities.projects.length, 1);
      const history = await api('events?projectId=' + project.id);
      assert.ok(JSON.stringify(history).includes('work_item.created'));
      writeFileSync(
        join(root, 'evidence-' + i + '.json'),
        JSON.stringify({ v, project: project.id, sha, item: saved.id, exported: bundle.package, evidence: saved.evidence, history }, null, 2),
      );
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await once(child, 'exit');
      }
    }
  }
  console.log('PASS isolated Mac DMG runtime with no account, real worktree test, restart, local package replacement');
} finally {
  feed.close();
}
