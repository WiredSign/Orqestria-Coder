/** Screenshot the built app in a separate fixture runtime; never opens the person's microphone. */
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { _electron } from 'playwright-core';
import { makeRuntime, makeRepo, scratchDir } from '../../packages/server/test/helpers.ts';
import { createHttpServer } from '../../packages/server/src/http.ts';

if (process.env.ORQESTRIA_LIVE_POC !== '1') throw new Error('opt_in_required');
const output = process.env.ORQESTRIA_SCREENSHOTS;
if (!output) throw new Error('output_required');
await mkdir(output, { recursive: true });
const fixture = scratchDir(); // Retained, including its database.
const runtime = makeRuntime(fixture);
await runtime.projects.register({ repoPath: await makeRepo(fixture), name: 'Hangos mód – tesztprojekt' }, 'screenshot');
runtime.agents.create({ name: 'Leo', role: 'Developer', provider: 'claude-code', preferredModel: 'sonnet', avatarUrl: '/agents/leo.webp', persona: { toneOfVoice: 'Concise and friendly' } }, 'screenshot');
const token = randomUUID();
const server = createHttpServer(runtime, { token, uiDir: resolve('packages/ui/dist') });
const scratch = await mkdtemp(join(tmpdir(), 'orqestria-screenshot-'));
let app;
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${server.address().port}/#/hub`;
  const host = join(scratch, 'host.cjs');
  await writeFile(host, `const {app,BrowserWindow,session}=require('electron'); app.whenReady().then(async()=>{
    session.defaultSession.setPermissionRequestHandler((_w,_p,cb)=>cb(false));
    const win=new BrowserWindow({show:true,width:1440,height:1000,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});
    await win.loadURL(${JSON.stringify(url)});
  }); app.on('window-all-closed',()=>app.quit());`);
  const require = createRequire(import.meta.url); const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  app = await _electron.launch({ executablePath: require('electron'), args: [host, `--user-data-dir=${join(scratch,'profile')}`, '--autoplay-policy=no-user-gesture-required'], env });
  const page = await app.firstWindow();
  await page.evaluate(() => localStorage.setItem('orqestria.locale','hu'));
  await page.reload();
  await page.locator('[data-voice-open]').waitFor({state:'visible',timeout:20000});
  console.log(JSON.stringify({ stage:'loaded', dialogs:await page.locator('dialog[open]').innerText().catch(()=>''), output }));
  if (process.env.ORQESTRIA_SCREENSHOT_AVAILABILITY_ONLY === '1') {
    await page.route('**/api/providers/health', route => route.fulfill({ json: [{ provider: 'codex', installed: true, auth: { state: 'logged_out' } }] }));
    await page.evaluate(() => { window.micCalls = 0; navigator.mediaDevices.getUserMedia = async () => { window.micCalls++; throw new Error('test_microphone_must_not_open'); }; window.dispatchEvent(new Event('focus')); });
    const mic = page.locator('[data-voice-open]');
    await page.waitForFunction(() => document.querySelector('[data-voice-open]')?.getAttribute('aria-disabled') === 'true');
    await mic.click({ force: true }); // Exercise the product guard even though Playwright recognises aria-disabled.
    if (await page.evaluate(() => window.micCalls !== 0)) throw new Error('disabled_microphone_opened');
    await mic.hover();
    await page.screenshot({ path: join(output, '08-mikrofon-nincs-kapcsolat.png') });
    console.log(JSON.stringify({ disabledTooltip: await mic.getAttribute('title'), microphoneCalls: await page.evaluate(() => window.micCalls) }));
    await page.unroute('**/api/providers/health');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(() => document.querySelector('[data-voice-open]')?.getAttribute('aria-disabled') === 'false');
    await page.screenshot({ path: join(output, '09-mikrofon-kapcsolodva.png') });
  } else {
  await page.screenshot({ path: join(output,'01-chat-mikrofon.png') });
  await page.locator('.hub-head').filter({hasText:'Leo'}).click();
  await page.screenshot({ path: join(output,'02-leo-chat.png') });
  // A silent synthetic track instead of the microphone. The real CLI connects normally.
  await page.evaluate(() => {
    window.screenshotAudio = new AudioContext();
    const destination = window.screenshotAudio.createMediaStreamDestination();
    const source = window.screenshotAudio.createOscillator(); const gain = window.screenshotAudio.createGain(); gain.gain.value=0;
    source.connect(gain).connect(destination); source.start();
    navigator.mediaDevices.getUserMedia = async () => destination.stream;
  });
  await page.locator('[data-voice-open]').click();
  await page.waitForFunction(()=>document.querySelector('.voice-mode-shell')?.dataset.state==='listening',null,{timeout:45000});
  await page.screenshot({ path: join(output,'03-leo-elo-hang.png') });
  await page.locator('[data-voice-mute]').click();
  await page.screenshot({ path: join(output,'04-leo-nemitva.png') });
  await page.locator('[data-voice-end-call]').click();
  await page.goto(url.replace('#/hub', '#/team'));
  await page.locator('.team-card').filter({ hasText: 'Leo' }).locator('.team-card__configure').click();
  await page.locator('dialog.agent-editor .cai-tab').filter({ hasText: 'Személyiség' }).click();
  await page.locator('select[name="liveVoice"]').selectOption('cove');
  await page.screenshot({ path: join(output, '07-beszedhang-beallitas.png') });

  }
  console.log(JSON.stringify({status:'captured',output, fixturePreserved:true, physicalMicrophone:false}));
} finally {
  await app?.close(); server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve)); runtime.close();
}
