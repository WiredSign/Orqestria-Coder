import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(async () => { for (const rt of runtimes.splice(0)) { await rt.chat.idle(); rt.close(); } });

it('records outcomes and indexes historical observations for exact reads without automatic prompt injection', async () => {
  const dir = scratchDir();
  const backend = new ScriptedBackend({script: request => ({answer: request.role === 'reviewer' ? JSON.stringify({verdict:'approved', summary:'checked', findings:[]})
    : request.prompt.includes('Concurrent cache updates lose writes') ? 'Inspect locking before implementing the cache.' : 'Need source evidence to choose a cache strategy.'})});
  const rt = makeRuntime(dir, {}, {backend, skillHomeDir:join(dir,'skills')}); runtimes.push(rt);
  const project = await rt.projects.register({repoPath:await makeRepo(dir)},'test');
  const agent = rt.agents.create({name:'Alex', role:'Backend architect', provider:'codex'},'test');
  rt.agents.create({name:'Reviewer', role:'Code reviewer',provider:'claude-code'},'test');
  rt.agents.create({name:'Tester', role:'Tester reviewer',provider:'antigravity'},'test');
  const baseline = await rt.chat.send(project.id,{agentId:agent.id,message:'Plan SQLite cache concurrency with safe writes'},'test');
  await rt.chat.idle();
  expect(rt.chat.messages(baseline.conversation.id).some(message=>message.content==='Need source evidence to choose a cache strategy.')).toBe(true);
  const item = rt.workItems.create({projectId:project.id,type:'spike',title:'SQLite cache concurrency',description:'Prevent lost writes'},'test');
  await rt.orchestrator.start(item.id,'test');
  await rt.orchestrator.waitForIdle();
  expect(rt.knowledge.list(project.id).some(d=>d.canonicalKey.startsWith('experience:')), JSON.stringify(rt.db.prepare('SELECT state,blocked_reason FROM runs').all())).toBe(true);
  const run = rt.db.prepare('SELECT id FROM runs WHERE work_item_id=? ORDER BY created_at DESC LIMIT 1').get(item.id) as {id:string};
  rt.db.prepare("UPDATE runs SET state='blocked',blocked_reason='Concurrent cache updates lose writes' WHERE id=?").run(run.id);
  rt.knowledge.recordRunExperience(project.id,run.id);
  const learned = await rt.chat.send(project.id,{agentId:agent.id,message:'Plan SQLite cache concurrency with safe writes'},'test');
  await rt.chat.idle();
  const prompt = backend.calls.filter(call=>call.phase==='chat').at(-1)!.prompt;
  const observation = rt.knowledge.list(project.id).find(doc => doc.canonicalKey === `experience:${run.id}`)!;
  expect(prompt).toContain('CURRENT KNOWLEDGE');
  expect(prompt).toContain(observation.id);
  expect(prompt).toContain('\"purpose\":\"observation\"');
  expect(prompt).not.toContain('Concurrent cache updates lose writes');
  expect(prompt).toContain('Index entries are not source reads.');
  const index = rt.knowledge.readDocument(project.id, observation.id, { version: observation.currentVersion });
  const content = index.sections.map(section => rt.knowledge.readDocument(project.id, observation.id, { version: observation.currentVersion, sectionId: section.id }).content).join('\n');
  expect(content).toContain('Concurrent cache updates lose writes');
  expect(content).toContain('not a verified general lesson');
  expect(rt.chat.messages(learned.conversation.id).some(message=>message.content==='Need source evidence to choose a cache strategy.')).toBe(true);
  // Scripted backend proves indexing and source availability, not model comprehension or efficacy.
});
