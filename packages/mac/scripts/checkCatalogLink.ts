/** Runs the production catalog event handler in an actual Electron process and renderer.
 * Usage: node packages/mac/scripts/checkCatalogLink.ts /path/to/Electron output.json
 * Uses an isolated userData directory; never registers an OS protocol or touches installed apps.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { rolldown } from 'rolldown';

const executable = process.argv[2];
const output = process.argv[3];
assert(executable && output, 'Expected Electron executable and evidence output path');
const scratch = await mkdtemp(join(tmpdir(), 'orqestria-catalog-electron-'));
const server = createServer((_req, res) => res.end('<!doctype html><title>Orqestria catalog handler test</title><main id="selection"></main><script>window.selections=[];const show=()=>{document.querySelector("main").textContent=location.hash;window.selections.push(location.hash)};show();addEventListener("hashchange",show)</script>'));
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const port = (server.address() as {port: number}).port;
const evidence = join(scratch, 'evidence.json');
try {
  const entry = join(scratch, 'entry.ts');
  await writeFile(entry, `
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {app,BrowserWindow} from 'electron';
import {bindCatalogLinks,catalogNavigationScript} from ${JSON.stringify(resolve(import.meta.dirname, '../src/catalogLink.ts'))};
app.setPath('userData', ${JSON.stringify(join(scratch, 'user-data'))});
console.log('catalog-check: main loaded');
let window;
let shown = 0;
const seen = [];
let navigation = Promise.resolve();
const ownPage = ${JSON.stringify(`http://127.0.0.1:${port}/`)};
const open = (hash) => {
  navigation = window.webContents.getURL().startsWith(ownPage) && !window.webContents.isLoadingMainFrame()
    ? window.webContents.executeJavaScript(catalogNavigationScript(hash))
    : window.loadURL(ownPage + hash);
};
const links = bindCatalogLinks(app, ['test', 'orqestria://catalog/install?package=crm-demo&version=1.0.0'], open, () => { shown++; });
const next = () => new Promise(resolve => {
  const done = () => {window.webContents.removeListener('did-finish-load',done);window.webContents.removeListener('did-navigate-in-page',done);resolve();};
  window.webContents.once('did-finish-load',done);window.webContents.once('did-navigate-in-page',done);
});
(async () => {
  await app.whenReady();
  console.log('catalog-check: app ready');
  window = new BrowserWindow({show:false,webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false}});
  let loaded = next(); links.ready(); await loaded;
  console.log('catalog-check: cold link loaded');
  seen.push(await window.webContents.executeJavaScript('document.querySelector("main").textContent'));
  loaded = next(); app.emit('open-url', {preventDefault(){}}, 'orqestria://catalog/install?package=shared-team&version=2.0.0'); await loaded;
  console.log('catalog-check: open-url loaded');
  seen.push(await window.webContents.executeJavaScript('document.querySelector("main").textContent'));
  loaded = next(); app.emit('second-instance', {}, ['test','orqestria://catalog/install?package=workflow-demo&version=3.0.0-rc.1%2Bbuild.7'], '/tmp', {}); await loaded;
  seen.push(await window.webContents.executeJavaScript('document.querySelector("main").textContent'));
  app.emit('open-url', {preventDefault(){}}, 'orqestria://catalog/install?package=crm-demo&version=1.0.0&url=https://evil.test');
  const beforePackageRepeat = await window.webContents.executeJavaScript('window.selections.length');
  assert.equal(beforePackageRepeat, 3);
  app.emit('open-url', {preventDefault(){}}, 'orqestria://catalog/install?package=workflow-demo&version=3.0.0-rc.1%2Bbuild.7');
  await navigation;
  assert.equal(await window.webContents.executeJavaScript('window.selections.length'), beforePackageRepeat + 1);
  assert.equal(shown, 4);
  loaded = next(); app.emit('open-url', {preventDefault(){}}, 'orqestria://catalog/project?repository=krayin'); await loaded;
  seen.push(await window.webContents.executeJavaScript('document.querySelector("main").textContent'));
  loaded = next(); app.emit('second-instance', {}, ['test','orqestria://catalog/project?repository=erpnext'], '/tmp', {}); await loaded;
  seen.push(await window.webContents.executeJavaScript('document.querySelector("main").textContent'));
  app.emit('open-url', {preventDefault(){}}, 'orqestria://catalog/project?repository=krayin&parentPath=/tmp');
  assert.deepEqual(seen, ['#/catalog?package=crm-demo&version=1.0.0','#/catalog?package=shared-team&version=2.0.0','#/catalog?package=workflow-demo&version=3.0.0-rc.1%2Bbuild.7','#/catalog?repository=krayin','#/catalog?repository=erpnext']);
  assert.equal(shown, 6);
  assert.equal(await window.webContents.executeJavaScript('location.hash'),seen[4]);
  const beforeRepositoryRepeat = await window.webContents.executeJavaScript('window.selections.length');
  assert.equal(beforeRepositoryRepeat, 6);
  app.emit('open-url', {preventDefault(){}}, 'orqestria://catalog/project?repository=erpnext');
  await navigation;
  assert.equal(await window.webContents.executeJavaScript('window.selections.length'), beforeRepositoryRepeat + 1);
  assert.equal(shown, 7);
  writeFileSync(${JSON.stringify(evidence)},JSON.stringify({electron:process.versions.electron,seen,invalidRejected:true,repeatedSelectionReopened:true,repeatedRepositorySelectionReopened:true,eventHandlerOnly:true},null,2));
  app.exit(0);
})().catch(error => { console.error(error); app.exit(1); });
`);
  const bundle = await rolldown({input: entry, platform: 'node', external: ['electron', /^node:/]});
  await bundle.write({file: join(scratch, 'main.cjs'), format: 'cjs'});
  await bundle.close();
  const exit = await new Promise<number | null>((done, reject) => {
    const child = spawn(executable, [join(scratch, 'main.cjs')], {stdio: 'inherit'});
    const timer = setTimeout(() => {child.kill('SIGKILL'); reject(new Error('Electron catalog check timed out'));}, 30_000);
    child.once('error', e => {clearTimeout(timer); reject(e);});
    child.once('exit', code => {clearTimeout(timer); done(code);});
  });
  assert.equal(exit, 0);
  const result = await readFile(evidence, 'utf8');
  await writeFile(resolve(output), result + '\n');
  console.log(result);
} finally {
  await new Promise<void>(done => server.close(() => done()));
  // Retain the isolated Electron profile and its databases for recovery (AGENTS.md).
  console.log(`Electron verification data retained: ${scratch}`);
}
