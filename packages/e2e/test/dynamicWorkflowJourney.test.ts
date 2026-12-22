import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { createHttpServer } from '../../server/src/http.ts';
import { seedDefaultTeam } from '../../server/src/defaultTeam.ts';
import { ScriptedBackend } from '../../server/src/execution/backend.ts';
import type { Runtime } from '../../server/src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from '../../server/test/helpers.ts';
import { now } from '../../server/src/db.ts';
import { DYNAMIC_CONFIG_MCP_PATH, DYNAMIC_CONFIG_RUN_TOKEN_ENV } from '../../server/src/workflow/dynamicConfigMcp.ts';
import type { DynamicConsult } from '../../ui/src/client/api.ts';

const OUTPUT=resolve('report/dynamic-workflow-journey');
let dir:string,rt:Runtime,server:Server,browser:Browser,page:Page,origin:string,one:string,two:string;
const backend=new ScriptedBackend();const errors:string[]=[];const results:Record<string,unknown>={actualHttpAndBuiltUi:true,externalModelCalls:false};
beforeAll(async()=>{
  dir=scratchDir();mkdirSync(OUTPUT,{recursive:true});
  rt=makeRuntime(dir,{supervisionIntervalMs:0},{backend,skillHomeDir:join(dir,'skill-home'),setup:{home:dir}});
  seedDefaultTeam(rt,'test');
  one=(await rt.projects.register({repoPath:await makeRepo(dir,'alpha'),name:'Alpha Dynamic'},'test')).id;
  two=(await rt.projects.register({repoPath:await makeRepo(dir,'beta'),name:'Beta Dynamic'},'test')).id;
  rt.dynamicWorkflow.update(one,{expectedRevision:0,patch:{ownRules:'Use observable outcomes.'},reason:'Browser fixture'},'test');
  server=createHttpServer(rt,{token:'dynamic-browser-fixture',uiDir:resolve('../ui/dist')});
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));origin=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH??'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  const context=await browser.newContext({viewport:{width:1440,height:1000},locale:'en-GB',reducedMotion:'reduce'});
  await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  await context.addInitScript(project=>{localStorage.setItem('orqestria.project',project);if(!localStorage.getItem('orqestria.locale'))localStorage.setItem('orqestria.locale','en');},one);
  page=await context.newPage();page.setDefaultTimeout(12_000);page.on('pageerror',error=>errors.push(error.message));
});
afterEach(async test=>{if(test.task.result?.state==='fail'&&page&&!page.isClosed()){await page.screenshot({path:join(OUTPUT,'failure.png'),fullPage:true});writeFileSync(join(OUTPUT,'failure.txt'),`${page.url()}\n${await page.locator('body').innerText()}`);}});
afterAll(async()=>{
  writeFileSync(join(OUTPUT,'results.json'),JSON.stringify({...results,errors,backendCalls:backend.calls.length,retainedFixture:dir},null,2));
  await browser?.close();if(server){server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));}
  if(rt){rt.chat.stop();await rt.chat.idle();rt.close();}
  // Intentionally retain the runtime database and repositories. Data deletion is not authorized.
});
async function capture(name:string){await page.evaluate(async()=>{await document.fonts.ready;});await page.screenshot({path:join(OUTPUT,`${name}.png`),fullPage:true});}
async function selectProject(id:string){await page.locator('#project-switcher .project-switcher__button').click();await page.locator(`.project-switcher__item[data-project-id="${id}"]`).click();await page.locator(`.dynamic-settings[data-project-id="${id}"] textarea[name="ownRules"]:enabled`).waitFor();}

it('keeps guidance compact and exposes its details by keyboard in every language and layout',async()=>{
  await page.goto(`${origin}/#/workflows/dynamic`);await page.locator('textarea[name="ownRules"]:enabled').waitFor();
  for(const locale of ['en','hu','de'] as const){
    const catalog=JSON.parse(readFileSync(resolve(`../i18n/messages/dynamic/${locale}.json`),'utf8')) as Record<string,string>;
    for(const width of [1440,1100,390]){
      await page.setViewportSize({width,height:900});
      await page.evaluate(value=>localStorage.setItem('orqestria.locale',value),locale);await page.reload();
      await page.locator('textarea[name="ownRules"]:enabled').waitFor();
      const revision=page.getByText(catalog.dynamic_revision!.replace('{revision}',String(rt.dynamicWorkflow.get(one).revision)),{exact:true});
      expect(await revision.isVisible()).toBe(false);
      const disclosure=page.locator('.dynamic-summary summary');await disclosure.press('Enter');
      expect(await revision.isVisible()).toBe(true);
      expect(await page.getByText(catalog.dynamic_active_contracts!.replace('{count}','0'),{exact:true}).isVisible()).toBe(true);
      await disclosure.press('Space');expect(await revision.isVisible()).toBe(false);
      const summary=page.locator('.dynamic-summary');await summary.scrollIntoViewIfNeeded();await capture(`summary-${locale}-${width}`);
      const layout=await summary.evaluate(element=>({width:element.clientWidth,scrollWidth:element.scrollWidth,left:element.getBoundingClientRect().left,right:element.getBoundingClientRect().right}));
      expect(layout.scrollWidth).toBeLessThanOrEqual(layout.width);expect(layout.left).toBeGreaterThanOrEqual(0);expect(layout.right).toBeLessThanOrEqual(width);
      // Preserve the full-page checks; the extra middle width targets this panel, not the unrelated app header.
      if(width!==1100)expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    }
  }
  await page.evaluate(()=>localStorage.setItem('orqestria.locale','en'));await page.setViewportSize({width:1440,height:1000});await page.reload();await page.locator('textarea[name="ownRules"]:enabled').waitFor();
  Object.assign(results,{compactSummary:true,keyboardDisclosure:true,summaryLocales:['en','hu','de'],summaryLayouts:[1440,1100,390]});
});

it('explains every limit with hover, keyboard and touch without changing settings in every language',async()=>{
  const before=rt.dynamicWorkflow.get(one);
  const names=['maxRoundsPerQuestion','consults-light','consults-normal','consults-heavy','reserveShare'];
  const keys=['dynamic_rounds_hint','dynamic_consults_light_hint','dynamic_consults_normal_hint','dynamic_consults_heavy_hint','dynamic_reserve_hint'];
  for(const locale of ['en','hu','de'] as const){
    const catalog=JSON.parse(readFileSync(resolve(`../i18n/messages/dynamic/${locale}.json`),'utf8')) as Record<string,string>;
    for(const width of [1440,390]){
      const context=await browser.newContext({viewport:{width,height:900},hasTouch:width===390,reducedMotion:'reduce'});
      await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
      await context.addInitScript(({project,language})=>{localStorage.setItem('orqestria.project',project);localStorage.setItem('orqestria.locale',language);},{project:one,language:locale});
      const view=await context.newPage();view.on('pageerror',error=>errors.push(error.message));
      try{
        await view.goto(`${origin}/#/workflows/dynamic`);await view.locator('input[name="reserveShare"]:enabled').waitFor();
        expect(await view.locator('.dynamic-limits button').count()).toBe(5);
        for(const [index,name] of names.entries()){
          const help=view.locator(`[data-limit-help="${name}"]`);
          const input=view.locator(`input[name="${name}"]`);
          const tip=view.locator(`#${await help.getAttribute('aria-describedby')}`);
          await help.scrollIntoViewIfNeeded();
          if(width===390)await help.tap();else await help.hover();
          await tip.waitFor({state:'visible'});expect(await tip.textContent()).toBe(catalog[keys[index]!]!);
          if(width===1440){await tip.hover();expect(await tip.isVisible()).toBe(true);await help.click();}
          expect(await view.locator('[role="tooltip"]:visible').count()).toBe(1);
          const box=(await tip.boundingBox())!;expect(box.x).toBeGreaterThanOrEqual(0);expect(box.x+box.width).toBeLessThanOrEqual(width);expect(box.y).toBeGreaterThanOrEqual(0);expect(box.y+box.height).toBeLessThanOrEqual(900);
          if(name==='reserveShare')await view.screenshot({path:join(OUTPUT,`limits-${locale}-${width}.png`),fullPage:true});
          if(width===390){await help.tap();expect(await tip.isVisible()).toBe(false);await help.tap();await input.tap();}
          else {await help.press('Escape');expect(await tip.isVisible()).toBe(false);await input.focus();await view.keyboard.press('Shift+Tab');expect(await tip.isVisible()).toBe(true);await help.press('Escape');}
          expect(await tip.isVisible()).toBe(false);
        }
        expect(await view.locator('#workflow-save').isDisabled()).toBe(true);
        expect(await view.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      }finally{await context.close();}
    }
  }
  expect(rt.dynamicWorkflow.get(one).revision).toBe(before.revision);
  expect(rt.dynamicWorkflow.get(one).settings).toEqual(before.settings);
  expect(backend.calls).toHaveLength(0);expect(errors).toEqual([]);
  Object.assign(results,{limitHelp:true,limitHelpLocales:['en','hu','de'],limitHelpLayouts:[1440,390],limitHelpTouch:true,limitHelpKeyboard:true,limitHelpSettingsUnchanged:true});
});

it('keeps editor and scoped Hub tools on one revisioned store, protects drafts on project switch, and works on desktop and mobile',async()=>{
  await page.goto(`${origin}/#/workflows/dynamic`);await page.locator('textarea[name="ownRules"]:enabled').waitFor();
  expect(await page.locator('.wf-tabs [role="tab"]').first().getAttribute('data-key')).toBe('dynamic');
  expect(await page.locator('textarea[name="ownRules"]').inputValue()).toBe('Use observable outcomes.');
  expect(await page.locator('.dynamic-settings textarea[name="goal"]').count()).toBe(0);
  await page.locator('textarea[name="ownRules"]').fill('Use tests and a reproducible preview.');await page.locator('input[name="maxRoundsPerQuestion"]').fill('3');await page.locator('.dynamic-actions').getByRole('button',{name:'Save workflow',exact:true}).click();
  await expect.poll(()=>rt.dynamicWorkflow.get(one).revision).toBe(2);expect(rt.dynamicWorkflow.get(one).settings.maxRoundsPerQuestion).toBe(3);
  await page.locator('textarea[name="ownRules"]:enabled').waitFor();await capture('desktop-en');

  // A synthetic live primary reply uses the actual scoped MCP HTTP endpoint, without a model call.
  const agent=rt.agents.list().find(value=>value.active&&value.provider==='codex')!;
  const conversationId=randomUUID(),userId=randomUUID(),replyId=randomUUID();
  rt.db.prepare('INSERT INTO chat_conversations(id,project_id,agent_id,title,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(conversationId,one,agent.id,'Dynamic settings','human',now(),now());
  rt.db.prepare("INSERT INTO chat_messages(id,conversation_id,role,author,content,status,created_at) VALUES(?,?,'user','human',?,'done',?)").run(userId,conversationId,'Please update the Dynamic workflow settings.',now());
  rt.db.prepare("INSERT INTO chat_messages(id,conversation_id,role,author,agent_id,provider,status,created_at) VALUES(?,?,'assistant',?,?,?,'running',?)").run(replyId,conversationId,agent.name,agent.id,agent.provider,now());
  rt.events.append({projectId:one,type:'chat.message_posted',actor:'human',payload:{conversationId,userMessageId:userId,messageId:replyId,agentId:agent.id}});
  const access=rt.dynamicConfig.runAccess(agent,one,rt.projects.get(one).repoPath,{mode:'read_only',owner:{type:'chat_reply',conversationId,messageId:replyId},dynamicConfigChat:{primary:true,autonomy:'approval',humanUserMessageId:userId,projectLeadRevision:rt.projectLead.get(one).policy.revision}})!;
  expect(access).not.toBeNull();const token=access.codex.env![DYNAMIC_CONFIG_RUN_TOKEN_ENV]!;
  async function tool(name:string,input:object){const response=await fetch(`${origin}${DYNAMIC_CONFIG_MCP_PATH}`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:input}})});expect(response.status).toBe(200);return await response.json() as {result:{structuredContent?:{revision:number};isError?:boolean}};}
  expect((await tool('get_dynamic_workflow',{})).result.structuredContent?.revision).toBe(2);
  expect((await tool('update_dynamic_workflow',{expectedRevision:2,patch:{ownRules:'Updated from the authorized Hub reply.'},reason:'Human requested the project settings change'})).result.isError).not.toBe(true);
  await expect.poll(()=>page.locator('textarea[name="ownRules"]').inputValue()).toBe('Updated from the authorized Hub reply.');

  await page.locator('textarea[name="ownRules"]').fill('Alpha draft stays in Alpha.');await selectProject(two);
  expect(await page.locator('textarea[name="ownRules"]').inputValue()).toBe('');await page.locator('textarea[name="ownRules"]').fill('Only Beta.');await page.locator('#workflow-save').click();
  await expect.poll(()=>rt.dynamicWorkflow.get(two).settings.ownRules).toBe('Only Beta.');expect(rt.dynamicWorkflow.get(one).settings.ownRules).toBe('Updated from the authorized Hub reply.');
  await selectProject(one);expect(await page.locator('textarea[name="ownRules"]').inputValue()).toBe('Alpha draft stays in Alpha.');
  expect((await tool('update_dynamic_workflow',{expectedRevision:3,patch:{ownRules:'Concurrent Hub edit.'},reason:'Concurrent test edit'})).result.isError).not.toBe(true);
  await page.locator('#workflow-save').click();await page.locator('.dynamic-settings [role="alert"]').waitFor();
  expect(await page.locator('textarea[name="ownRules"]').inputValue()).toBe('Alpha draft stays in Alpha.');
  await page.locator('.dynamic-actions button').filter({hasText:'Reload'}).click();await expect.poll(()=>page.locator('textarea[name="ownRules"]').inputValue()).toBe('Concurrent Hub edit.');
  await page.locator('.dynamic-actions button').filter({hasText:'Reset to the built-in'}).click();await expect.poll(()=>rt.dynamicWorkflow.get(one).settings.ownRules).toBe('');
  expect(rt.dynamicWorkflow.get(one).settings.maxRoundsPerQuestion).toBe(2);access.release();
  rt.db.prepare("UPDATE chat_messages SET status='done',completed_at=? WHERE id=?").run(now(),replyId);

  await page.setViewportSize({width:390,height:844});await page.locator('textarea[name="ownRules"]:enabled').waitFor();await capture('mobile-en');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  expect(await page.locator('input[type="number"]').count()).toBe(5);
  for(const [locale,label] of [['en','Own rules'],['hu','Saját szabályok'],['de','Eigene Regeln']] as const){
    await page.evaluate(value=>localStorage.setItem('orqestria.locale',value),locale);await page.reload();
    await page.locator('textarea[name="ownRules"]:enabled').waitFor();expect(await page.locator('textarea[name="ownRules"]').getAttribute('aria-label')).toBe(label);
    const catalog=JSON.parse(readFileSync(resolve(`../i18n/messages/workflow/${locale}.json`),'utf8')) as Record<string,string>;
    const bottomSave=page.locator('.dynamic-actions').getByRole('button',{name:catalog.workflow_save!,exact:true});
    expect(await bottomSave.isDisabled()).toBe(true);
    const rules=`Saved from the bottom (${locale}).`;await page.locator('textarea[name="ownRules"]').fill(rules);await bottomSave.click();
    await expect.poll(()=>rt.dynamicWorkflow.get(one).settings.ownRules).toBe(rules);
    await expect.poll(()=>bottomSave.isDisabled()).toBe(true);expect(await page.locator('#workflow-save').isDisabled()).toBe(true);
    await page.reload();await page.locator('textarea[name="ownRules"]:enabled').waitFor();expect(await page.locator('textarea[name="ownRules"]').inputValue()).toBe(rules);
    await bottomSave.scrollIntoViewIfNeeded();await capture(`mobile-${locale}-bottom-save`);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  }
  expect(backend.calls).toHaveLength(0);expect(errors).toEqual([]);
  Object.assign(results,{firstCard:true,revisionedSave:true,bottomSave:true,scopedMcpSharedStore:true,projectDraftIsolation:true,conflictPreservesDraft:true,resetFutureTasks:true,mobileOverflow:false});
});

it('opens the recorded expert context as escaped text and distinguishes requested, prepared and legacy context on mobile in every language', async () => {
  const agent = rt.agents.list().find(value => value.active)!;
  const item = rt.workItems.create({ projectId: one, type: 'task', template: 'dynamic', title: 'Synthetic expert context audit', preferredLeadAgentId: agent.id }, 'test');
  const runId = randomUUID(), at = now();
  const historyDir = join(dir, 'expert-history');
  mkdirSync(historyDir, { recursive: true });
  const historyPath = join(historyDir, `complete-${'retained-context-'.repeat(12)}.json`);
  const history = JSON.stringify({ synthetic: true, question: 'Does the saved result survive a reload?', records: ['Local browser fixture only.'] });
  writeFileSync(historyPath, history);
  const historyHash = createHash('sha256').update(history).digest('hex');
  const literalMarkup = '<svg data-context-probe="prompt" onload="document.documentElement.dataset.contextExecuted=\'yes\'">Literal model input</svg>';
  const sourceRefs = [`work-item:${item.id}`, '<img data-context-probe="source" src=x onerror="document.documentElement.dataset.contextExecuted=\'yes\'">'];
  const prompt = `Assess the saved result using read-only evidence.\n${literalMarkup}\nCOMPLETE RUN HISTORY FILE\n${JSON.stringify({ historyPath, historyHash }, null, 2)}`;
  const snapshot = (level: 'question' | 'goals' | 'run', text: string): NonNullable<DynamicConsult['contextSnapshot']> => ({
    level, prompt: text, sourceRefs: [`question:${item.id}`], truncated: false,
    repository: level === 'run' ? 'read_only' : 'none', contentHash: createHash('sha256').update(text).digest('hex'),
  });
  const consult = (question: string, extra: Partial<DynamicConsult>): DynamicConsult => ({
    id: randomUUID(), expertAgentId: agent.id, agent: agent.name, role: 'opinion', question, questionId: randomUUID(),
    round: 1, durationMs: 1250, outcome: 'answered', answer: 'Synthetic read-only advice.', ...extra,
  });
  const consults: DynamicConsult[] = [
    consult('Question-only browser fixture', { contextLevel: 'question', contextSnapshot: snapshot('question', 'Assess only this independent question.') }),
    consult('Goal-based browser fixture', { contextLevel: 'goals', contextSnapshot: snapshot('goals', 'Assess the question against the supplied project goals.') }),
    consult('Full-run browser fixture', { contextLevel: 'run', contextSnapshot: { ...snapshot('run', prompt), sourceRefs, truncated: true, historyPath, historyHash } }),
    consult('Requested and prepared levels differ', { contextLevel: 'run', contextSnapshot: snapshot('goals', 'Only project goals were prepared.') }),
    consult('Preparation failed before dispatch', { contextLevel: 'run', outcome: 'failed', error: 'Synthetic preparation failure.', answer: 'UNCONFIRMED_ANSWER_MUST_NOT_APPEAR' }),
    consult('Legacy consultation without an audit snapshot', {}),
  ];
  // Seed completed local audit records directly; no agent or model is dispatched.
  rt.db.prepare("INSERT INTO runs(id,project_id,work_item_id,template,phases,state,lead_agent_id,execution_count,created_at,updated_at) VALUES(?,?,?,?,?,'completed',?,0,?,?)")
    .run(runId, one, item.id, 'dynamic', JSON.stringify(['dynamic']), agent.id, at, at);
  rt.db.prepare("INSERT INTO phase_attempts(id,run_id,phase,attempt,state,lead_agent_id,selection,created_at,updated_at) VALUES(?,?,'dynamic',1,'complete',?,?,?,?)")
    .run(randomUUID(), runId, agent.id, JSON.stringify({ dynamicConsults: consults }), at, at);

  const checked: string[] = [];
  const mobileLayouts: Array<{ locale: string; overflow: boolean }> = [];
  await page.goto(`${origin}/#/board`);
  for (const locale of ['en', 'hu', 'de'] as const) {
    const catalog = JSON.parse(readFileSync(resolve(`../i18n/messages/dynamic/${locale}.json`), 'utf8')) as Record<string, string>;
    const text = (key: string) => catalog[`dynamic_context_${key}`]!;
    const recorded = (level: string) => text('recorded').replace('{level}', text(level));
    const requested = text('requested').replace('{level}', text('run'));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(value => localStorage.setItem('orqestria.locale', value), locale);
    await page.reload();
    await page.locator('.kanban-card', { hasText: item.title }).click();
    const dialog = page.locator('dialog.task-modal[open]');
    await dialog.waitFor();
    await dialog.locator('#td-tab-activity').click();
    const rows = dialog.locator('.td-consult');
    await expect.poll(() => rows.count()).toBe(consults.length);
    await capture(`consult-tabs-mobile-${locale}`);
    const cases = [
      { required: [recorded('question'), text('repository_none'), text('not_truncated')], absent: [text('repository_read_only')] },
      { required: [recorded('goals'), text('repository_none'), text('not_truncated')], absent: [text('repository_read_only')] },
      { required: [recorded('run'), text('repository_read_only'), text('truncated'), text('history_file')], absent: [text('repository_none')] },
      { required: [requested, recorded('goals'), text('repository_none')], absent: [text('repository_read_only'), recorded('run')] },
      { required: [requested, text('unprepared'), 'Synthetic preparation failure.'], absent: [recorded('run'), text('repository_none'), text('repository_read_only'), 'UNCONFIRMED_ANSWER_MUST_NOT_APPEAR'] },
      { required: [text('unavailable')], absent: [requested, recorded('goals'), text('repository_none'), text('repository_read_only')] },
    ];
    for (const [index, check] of cases.entries()) {
      const row = rows.nth(index), summary = row.locator(':scope > summary');
      expect(await row.evaluate(element => (element as HTMLDetailsElement).open)).toBe(false);
      await summary.click();
      expect(await row.evaluate(element => (element as HTMLDetailsElement).open)).toBe(true);
      const visibleText = await row.innerText();
      for (const expected of check.required) expect(visibleText).toContain(expected);
      for (const absent of check.absent) expect(visibleText).not.toContain(absent);
      if (index >= 4) expect(await row.locator('.td-consult-context__prompt').count()).toBe(0);
      await summary.click();
      expect(await row.locator('.td-consult-context').isVisible()).toBe(false);
    }

    const fullRun = rows.nth(2);
    await fullRun.locator(':scope > summary').click();
    const prepared = fullRun.locator('.td-consult-context__prompt');
    const sources = fullRun.locator('.td-consult-context__sources');
    expect(await prepared.locator('pre').isVisible()).toBe(false);
    expect(await sources.locator('ul').isVisible()).toBe(false);
    expect(await fullRun.locator('.td-consult-context__history').textContent()).toBe(historyPath);
    expect(await fullRun.locator('.td-consult-context__history a').count()).toBe(0);
    await fullRun.locator(':scope > summary').scrollIntoViewIfNeeded();
    await capture(`consult-audit-mobile-${locale}`);
    await prepared.locator('summary').click();
    await sources.locator('summary').click();
    expect(await prepared.locator('pre').innerText()).toBe(prompt);
    expect(await prepared.locator('pre').innerText()).toContain(historyHash);
    expect(await sources.locator('li').allTextContents()).toEqual(sourceRefs);
    expect(await fullRun.locator('svg, img, script, [data-context-probe]').count()).toBe(0);
    expect(await page.evaluate(() => document.documentElement.dataset.contextExecuted)).toBeUndefined();
    const layout = await dialog.evaluate(element => {
      const body = element.querySelector<HTMLElement>('.td-body')!;
      const context = element.querySelector<HTMLElement>('.td-consult[open] .td-consult-context')!;
      const bounds = body.getBoundingClientRect();
      return { dialog: { width: element.clientWidth, scrollWidth: element.scrollWidth }, body: { width: body.clientWidth, scrollWidth: body.scrollWidth, scrollLeft: body.scrollLeft },
        context: { width: context.clientWidth, scrollWidth: context.scrollWidth }, page: { width: innerWidth, scrollWidth: document.documentElement.scrollWidth },
        overflowing: [...body.querySelectorAll<HTMLElement>('*')].filter(child => child.getBoundingClientRect().right + body.scrollLeft > bounds.right + 1)
          .slice(0, 15).map(child => ({ tag: child.tagName, class: child.className, width: child.clientWidth, scrollWidth: child.scrollWidth })) };
    });
    writeFileSync(join(OUTPUT, `consult-layout-${locale}.json`), JSON.stringify(layout, null, 2));
    for (const [region, size] of Object.entries({ dialog: layout.dialog, body: layout.body, context: layout.context, page: layout.page })) {
      expect.soft(size.scrollWidth, `${locale}: ${region} must fit the mobile viewport`).toBeLessThanOrEqual(size.width + 1);
    }
    mobileLayouts.push({ locale, overflow: [layout.dialog, layout.body, layout.context, layout.page].some(size => size.scrollWidth > size.width + 1) });
    await capture(`consult-expanded-mobile-${locale}`);
    if (locale === 'en') {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await fullRun.locator(':scope > summary').scrollIntoViewIfNeeded();
      await capture('consult-audit-desktop-en');
    }
    await sources.locator('summary').click();
    await prepared.locator('summary').click();
    expect(await sources.locator('ul').isVisible()).toBe(false);
    expect(await prepared.locator('pre').isVisible()).toBe(false);
    checked.push(locale);
  }
  expect(backend.calls).toHaveLength(0);
  expect(errors).toEqual([]);
  Object.assign(results, { expertContextAudit: { locales: checked, requestedPreparedAndLegacy: true, nestedDisclosure: true, literalPromptAndSources: true, historyPathAndHash: true, mobileOverflow: mobileLayouts.some(layout => layout.overflow), mobileLayouts } });
});
