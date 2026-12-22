/** End-to-end portable catalog checks. The optional account URL must be a disposable local
 * Laravel catalog instance: this test uploads and publishes five fixtures through its admin UI.
 * CATALOG_ACCOUNT_URL=http://127.0.0.1:8766 npm exec -w @orqestria/e2e -- vitest run test/catalogJourney.test.ts
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { m } from '@orqestria/i18n';
import { createHttpServer } from '../../server/src/http.ts';
import { createCatalogFixture } from '../../server/test/catalogFixture.ts';
import { makeRepo, makeRuntime, scratchDir } from '../../server/test/helpers.ts';
import { parseCatalogLink } from '../../mac/src/catalogLink.ts';
import type { Runtime } from '../../server/src/runtime.ts';
import type { Kind } from '../../server/src/catalog/bundle.ts';

const account = process.env.CATALOG_ACCOUNT_URL;
if (account && !/^http:\/\/127\.0\.0\.1:\d+$/.test(account)) throw new Error('CATALOG_ACCOUNT_URL must be a disposable loopback instance');
const evidence = resolve('../../.scratch/catalog-evidence');
const dirs: string[] = [], runtimes: Runtime[] = [], servers: Server[] = [];
const runtimeServers = new Map<Runtime, Server>();
let portrait: Buffer;
let browser: Browser, source: Awaited<ReturnType<typeof createCatalogFixture>>, sourceUrl: string;
const nativeFetch = globalThis.fetch;
async function serve(rt: Runtime) {
  const server = createHttpServer(rt, {token: 'catalog-browser-fixture', uiDir: resolve('../ui/dist')}); servers.push(server);runtimeServers.set(rt,server);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as {port:number}).port}`;
}
function fixtureRuntime() {
  const dir=scratchDir();dirs.push(dir);const rt=makeRuntime(dir);
  // Catalog import/export starts after onboarding, including after a library-only restart.
  const completedAt='2026-10-25T00:00:00.000Z';
  rt.db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('setup.completedAt',JSON.stringify(completedAt),completedAt);
  runtimes.push(rt);return {dir,rt};
}
async function catalog(page: Page, url: string, route = '#/catalog') {
  await page.goto(url + '/' + route);
  await page.locator('#cai-splash').waitFor({state:'detached'});
  try {
    await page.locator('#catalog-panel-install').waitFor({state:'attached'});
  } catch(error) {
    await page.screenshot({path:join(evidence,'catalog-load-failure.png'),fullPage:true});
    writeFileSync(join(evidence,'catalog-load-failure.txt'),`${page.url()}\n${await page.locator('body').innerText()}\n${await page.content()}`);
    throw error;
  }
}
beforeAll(async () => {
  mkdirSync(evidence,{recursive:true});
  const f=fixtureRuntime();source=await createCatalogFixture(f.rt,f.dir);
  portrait=readFileSync(new URL('../../ui/assets/agents/portraits/53.jpg',import.meta.url));
  const avatar=await f.rt.avatars.save(portrait);
  source.agents=source.agents.map(a=>f.rt.agents.update(a.id,{avatarUrl:avatar.url},'fixture'));
  sourceUrl=await serve(f.rt);
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  // The installed app still requests its pinned HTTPS origin; only this disposable test transport
  // substitutes the local Laravel instance, exercising real metadata and download HTTP responses.
  if(account)globalThis.fetch=((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url=typeof input==='string'?input:input instanceof URL?input.href:input.url;
    return nativeFetch(url.startsWith('https://orqestria.com/api/catalog/')?url.replace('https://orqestria.com',account):input,init);
  }) as typeof fetch;
});
afterAll(async () => {
  globalThis.fetch=nativeFetch;
  await browser?.close();
  for(const s of servers){s.closeAllConnections();await new Promise<void>(done=>s.close(()=>done()));}
  for(const rt of runtimes)rt.close();
  // Runtime fixture directories are retained for recovery (AGENTS.md).
});

it('exports every kind in the app, publishes locally when configured, and installs into five clean app libraries',async()=>{
  const context=await browser.newContext({viewport:{width:1440,height:1000},locale:'en-US',acceptDownloads:true,reducedMotion:'reduce'});
  const pageErrors: string[]=[];context.on('page',p=>p.on('pageerror',e=>pageErrors.push(e.message)));
  const page=await context.newPage();
  let admin:Page|undefined;
  if(account){admin=await context.newPage();await admin.goto(account+'/admin/login');await admin.locator('input[type=email]').fill('catalog-admin@example.test');await admin.locator('input[type=password]').fill('catalog-local-only');await admin.getByRole('button',{name:'Sign in'}).click();await admin.waitForURL(url=>!url.pathname.endsWith('/login'));await admin.goto(account+'/admin/catalog');}
  const kinds:Kind[]=['skill','agent','team','workflow','project'];
  const ids={skill:source.skill.id,agent:source.agents[0]!.id,team:source.team.id,workflow:source.workflow.key,project:source.project.id};
  const suffix=Date.now().toString(36);const results=[];
  for(const kind of kinds){
    await catalog(page,sourceUrl);
    await page.locator('[role=tab][data-catalog-view=export]').click();
    const panel=page.locator('#catalog-panel-export');
    if(await panel.locator('.catalog-export-details').getAttribute('open')===null) await panel.locator('.catalog-export-details > summary').click();
    await panel.getByLabel(m.catalog_kind(),{exact:true}).selectOption(kind);
    await panel.getByLabel(m.catalog_source(),{exact:true}).selectOption(ids[kind]);
    const slug=`journey-${kind}-${suffix}`,name=`Journey ${kind} ${suffix}`;
    const version=kind==='project'?'1.0.0-beta.1+fixture.1':'1.0.0';
    await panel.getByLabel(m.catalog_version(),{exact:true}).fill(version);
    await panel.getByLabel(m.catalog_slug(),{exact:true}).fill(slug);
    await panel.getByLabel(m.catalog_name(),{exact:true}).fill(name);
    await panel.getByLabel(m.catalog_description(),{exact:true}).fill('Portable roundtrip fixture');
    await panel.getByLabel(m.catalog_readme(),{exact:true}).fill('Start the included example with npm start after reviewing its source.');
    if(kind==='project'){for(const a of source.agents)await panel.getByRole('checkbox',{name:a.name,exact:true}).check();await panel.getByRole('checkbox',{name:source.workflow.name,exact:true}).check();}
    const exported=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/catalog/export' && r.request().method()==='POST');
    await panel.getByRole('button',{name:m.catalog_prepare_export()}).click();
    const exportResponse=await exported;expect(exportResponse.status()).toBe(200);
    const file=join(evidence,`${kind}.orqestria.json`);
    const downloaded=page.waitForEvent('download');await panel.locator('a[download]').click();await (await downloaded).saveAs(file);
    const bundle=JSON.parse(readFileSync(file,'utf8'));
    expect(bundle).toEqual(await exportResponse.json());expect(bundle.package.kind).toBe(kind);expect(bundle.package.id).toBe(slug);
    if(admin){
      await admin.goto(account+'/admin/catalog');
      const uploaded=admin.waitForResponse(r=>new URL(r.url()).pathname.endsWith('/upload-file')&&r.status()===200);
      await admin.locator('#bundle').setInputFiles(file);await uploaded;
      await admin.getByRole('button',{name:'Upload draft',exact:true}).click();
      const row=admin.locator('section').filter({has:admin.getByRole('heading',{name:`${name} · ${version} · ${kind[0]!.toUpperCase()+kind.slice(1)}`,exact:true})}).first();
      await row.getByRole('button',{name:'Publish',exact:true}).click();
      await expect.poll(()=>row.innerText()).toContain('Published');
      const metadata=await (await nativeFetch(`${account}/api/catalog/packages/${slug}/${encodeURIComponent(version)}`)).json() as {sha256:string};
      const bytes=Buffer.from(await (await nativeFetch(`${account}/api/catalog/packages/${slug}/${encodeURIComponent(version)}/download`)).arrayBuffer());
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(metadata.sha256);
      expect(JSON.parse(bytes.toString())).toEqual(bundle);
      const publicPage=await context.newPage();await publicPage.goto(`${account}/en/catalog/${slug}?version=${encodeURIComponent(version)}`);
      const href=await publicPage.locator('a[href^="orqestria:"]').getAttribute('href');expect(parseCatalogLink(href!)).toEqual({package:slug,version});
      await expect.poll(()=>publicPage.locator('img[src*="/catalog/assets/"]').evaluateAll(images=>images.every(img=>(img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth>0))).toBe(true);
      if(kind==='team'){await publicPage.screenshot({path:join(evidence,'public-detail-desktop.png'),fullPage:true});const mobile=await browser.newPage({viewport:{width:390,height:844},reducedMotion:'reduce'});await mobile.goto(publicPage.url(),{waitUntil:'networkidle'});await mobile.screenshot({path:join(evidence,'public-detail-mobile.png')});expect(await mobile.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await mobile.locator('#install-link').scrollIntoViewIfNeeded();await mobile.screenshot({path:join(evidence,'public-detail-mobile-install.png')});await mobile.close();}
      await publicPage.close();
    }
    const target=fixtureRuntime();const repo=await makeRepo(target.dir,'receiver');const project=await target.rt.projects.register({repoPath:repo},'test');const targetUrl=await serve(target.rt);
    const receiver=await context.newPage();await catalog(receiver,targetUrl,account?`#/catalog?package=${slug}&version=${encodeURIComponent(version)}`:'#/catalog');
    if(!account)await receiver.getByLabel(m.catalog_file()).setInputFiles(file);
    await receiver.getByRole('heading',{name,exact:true}).waitFor();
    expect(target.rt.catalog.library().installations).toHaveLength(0);
    await expect.poll(()=>receiver.locator('.catalog-assets img').evaluateAll(images=>images.every(img=>(img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth>0))).toBe(true);
    if(kind==='project'){await receiver.getByLabel(m.catalog_project_name(),{exact:true}).fill('Imported sample');await receiver.getByLabel(m.catalog_folder(),{exact:true}).fill(target.dir);}
    await receiver.getByRole('checkbox',{name:m.catalog_confirm(),exact:true}).check();
    await receiver.getByRole('button',{name:m.catalog_install(),exact:true}).click();
    await receiver.getByRole('button',{name:m.catalog_installed(),exact:true}).waitFor();
    await receiver.locator('dialog.catalog-install-dialog [data-catalog-dismiss]').click();
    const receipt=target.rt.catalog.library().installations[0]!;expect(receipt.kind).toBe(kind);
    if(kind==='team'){
      await receiver.locator('[role=tab][data-catalog-view=library]').click();
      const team=receiver.locator('form.catalog-team').filter({has:receiver.getByRole('heading',{name:'Portable team',exact:true})});
      await team.getByLabel(m.catalog_project(),{exact:true}).selectOption(project.id);
      await team.getByRole('button',{name:m.catalog_assign()}).click();
      await expect.poll(()=>target.rt.agents.listForProject(project.id).length).toBe(2);
      expect(target.rt.catalog.library().teams[0]!.agentIds).toHaveLength(2);
      await receiver.evaluate(()=>window.scrollTo({top:0,behavior:'instant'}));await receiver.screenshot({path:join(evidence,'desktop-team-installed.png'),fullPage:true});
      await receiver.setViewportSize({width:390,height:844});await receiver.screenshot({path:join(evidence,'desktop-mobile.png'),fullPage:true});expect(await receiver.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    }
    if(kind==='agent'){const a=target.rt.agents.get(receipt.root);expect((await target.rt.avatars.read(a.avatarUrl!.slice(9)))!.bytes).toEqual(portrait);expect(a.persona).toEqual(source.agents[0]!.persona);expect(a.preferredModel).toBe(source.agents[0]!.preferredModel);expect(a.preferredEffort).toBe(source.agents[0]!.preferredEffort);expect(a.fallbackModels).toEqual(source.agents[0]!.fallbackModels);expect(a.fallbackEngines).toEqual(source.agents[0]!.fallbackEngines);expect(a.role).toBe(source.agents[0]!.role);expect(a.provider).toBe(source.agents[0]!.provider);}
    for(const id of Object.values(receipt.mappedIds.skills)){const skill=target.rt.skills.get(id);expect(skill.trust).toBe('untrusted');expect(readFileSync(join(skill.originPath!,'../assets/data.txt'),'utf8')).toBe('portable bytes');}
    if(kind==='workflow'){const workflow=target.rt.workflows.get(receipt.root);expect(workflow.automatic?.preview?.lead).toBe(Object.values(receipt.mappedIds.agents)[1]);expect(workflow.steps[0]!.skillIds).toEqual(Object.values(receipt.mappedIds.skills));}
    if(kind==='project'){const imported=target.rt.projects.get(receipt.root);expect(readFileSync(join(imported.repoPath,'index.js'),'utf8')).toContain('portable');expect(imported.repoPath).not.toBe(source.project.repoPath);expect(existsSync(join(imported.repoPath,'.env'))).toBe(false);expect(existsSync(join(imported.repoPath,'.env.production'))).toBe(false);expect(existsSync(join(imported.repoPath,'.env.example'))).toBe(true);expect(execFileSync('npm',['start'],{cwd:imported.repoPath,encoding:'utf8',timeout:10_000})).toContain('portable');}
    if(kind==='project'){
      // Reopen the installed library after restart, with its public version withdrawn.
      if(admin){
        await admin.goto(account+'/admin/catalog');
        const row=admin.locator('section').filter({has:admin.getByRole('heading',{name:`${name} · ${version} · Project`,exact:true})}).first();
        await row.getByRole('button',{name:'Unpublish',exact:true}).click();
        await expect.poll(async()=>(await nativeFetch(`${account}/api/catalog/packages/${slug}/${encodeURIComponent(version)}`)).status).toBe(404);
      }
      await receiver.goto('about:blank');
      const server=runtimeServers.get(target.rt)!;server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));servers.splice(servers.indexOf(server),1);
      target.rt.close();runtimes.splice(runtimes.indexOf(target.rt),1);
      target.rt=makeRuntime(target.dir);runtimes.push(target.rt);
      const reopenedUrl=await serve(target.rt);await catalog(receiver,reopenedUrl);
      await receiver.locator('[role=tab][data-catalog-view=library]').click();
      await receiver.getByRole('button',{name:m.catalog_template_preview(),exact:true}).click();
      await receiver.getByRole('heading',{name,exact:true}).first().waitFor();
      await receiver.getByLabel(m.catalog_project_name(),{exact:true}).fill('Second sample');
      await receiver.getByLabel(m.catalog_folder(),{exact:true}).fill(target.dir);
      await receiver.getByRole('checkbox',{name:m.catalog_confirm(),exact:true}).check();
      await receiver.getByRole('button',{name:m.catalog_install(),exact:true}).click();
      await receiver.getByRole('button',{name:m.catalog_installed(),exact:true}).waitFor();
      await receiver.locator('dialog.catalog-install-dialog [data-catalog-dismiss]').click();
      const receipts=target.rt.catalog.library().installations;expect(receipts).toHaveLength(2);
      const second=receipts.find(r=>r.id!==receipt.id)!;expect(second.root).not.toBe(receipt.root);
      expect(second.mappedIds.skills).toEqual(receipt.mappedIds.skills);expect(second.mappedIds.agents).toEqual(receipt.mappedIds.agents);expect(second.mappedIds.workflows).toEqual(receipt.mappedIds.workflows);
      expect(execFileSync('npm',['start'],{cwd:target.rt.projects.get(second.root).repoPath,encoding:'utf8',timeout:10_000})).toContain('portable');
      await receiver.screenshot({path:join(evidence,'retained-template-second-project.png'),fullPage:true});
    }
    results.push({kind,slug,version,sha256:createHash('sha256').update(readFileSync(file)).digest('hex'),receipt:receipt.id,adminPublished:!!account,retainedTemplateAfterRestart:kind==='project'});await receiver.close();
  }
  expect(pageErrors).toEqual([]);
  writeFileSync(join(evidence,'journey.json'),JSON.stringify(results,null,2));await context.close();
},180_000);
