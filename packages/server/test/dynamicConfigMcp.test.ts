import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { openDatabase, now, type Db } from '../src/db.ts';
import { BOARD_THRESHOLDS, type BoardSettingsView, type BoardThresholds } from '../src/boardSettings.ts';
import { EventStore } from '../src/events.ts';
import { ProjectRegistry } from '../src/projects.ts';
import { resolveConfig } from '../src/config.ts';
import type { ProjectLeadState } from '../src/projectLead.ts';
import type { Agent } from '../src/agents.ts';
import { DynamicWorkflowService } from '../src/workflow/dynamicSettings.ts';
import { DynamicConfigBroker, DYNAMIC_CONFIG_RUN_TOKEN_ENV, type DynamicConfigRunScope } from '../src/workflow/dynamicConfigMcp.ts';

const boardView: BoardSettingsView = {
  values: Object.fromEntries(Object.entries(BOARD_THRESHOLDS).map(([key, meta]) => [key, meta.value])) as BoardThresholds,
  thresholds: [], options: { autoPullBacklog: true, reviewColumn: false, deployColumn: false, desktopApps: false },
  tests: { command: null, off: false, detected: { kind: 'none' }, database: null },
};
const boardGet = vi.fn(() => boardView);
const boardSave = vi.fn(() => ({ ...boardView, options: { ...boardView.options, reviewColumn: true } }));
let db:Db; let broker:DynamicConfigBroker; let lead:ProjectLeadState;
const agent = { id:'lead', provider:'codex', active:true } as Agent;
const scope = ():DynamicConfigRunScope => ({ owner:{type:'chat_reply',conversationId:'chat',messageId:'reply'},mode:'read_only',dynamicConfigChat:{primary:true,autonomy:'approval',humanUserMessageId:'human',projectLeadRevision:0} });
beforeEach(() => {
  boardGet.mockClear(); boardSave.mockClear();
  db=openDatabase(join(import.meta.dirname,'../../../.scratch/dynamic-config',`${randomUUID()}.db`));
  const events=new EventStore(db); const projects=new ProjectRegistry(db,events,resolveConfig());
  db.prepare("INSERT INTO projects(id,name,repo_path,default_branch,priority,settings,status,created_at,updated_at) VALUES('one','One','/fixture/one','main',0,'{}','active',?,?)").run(now(),now());
  db.prepare("INSERT INTO agents(id,name,role,provider,created_at,updated_at) VALUES('lead','Lead','Developer','codex',?,?)").run(now(),now());
  db.prepare("INSERT INTO chat_conversations(id,project_id,agent_id,title,created_by,created_at,updated_at) VALUES('chat','one','lead','Dynamic','human',?,?)").run(now(),now());
  db.prepare("INSERT INTO chat_messages(id,conversation_id,role,author,content,status,created_at) VALUES('human','chat','user','human','Please change the Dynamic workflow rounds to 3.','done',?)").run(now());
  db.prepare("INSERT INTO chat_messages(id,conversation_id,role,author,agent_id,provider,status,created_at) VALUES('reply','chat','assistant','Lead','lead','codex','running',?)").run(now());
  events.append({projectId:'one',type:'chat.message_posted',actor:'human',payload:{conversationId:'chat',userMessageId:'human',messageId:'reply',agentId:'lead'}});
  lead={configured:false,available:false,defaultAgentId:null,defaultInstructions:'',policy:{agentId:null,autonomy:'autonomous',instructions:'',revision:0}};
  broker=new DynamicConfigBroker({db,settings:new DynamicWorkflowService({db,events,projects}),projectLead:{get:()=>lead}, boardSettings: () => ({get: boardGet, save: boardSave})});
  broker.listening(4317);
});
afterEach(()=>{broker.close();db.close();});
describe('Dynamic Hub capability',()=>{
  it('grants a live primary reply bound to a real human message',()=>{
    const access=broker.runAccess(agent,'one','/fixture/one',scope());
    expect(access).not.toBeNull();
    const token=access!.codex.env![DYNAMIC_CONFIG_RUN_TOKEN_ENV]!;
    expect(broker.contextFor(token)).toMatchObject({projectId:'one',agentId:'lead',humanUserMessageId:'human'});
  });
});

const accessContext=()=>{const access=broker.runAccess(agent,'one','/fixture/one',scope())!;const token=access.codex.env![DYNAMIC_CONFIG_RUN_TOKEN_ENV]!;return {access,token,ctx:broker.contextFor(token)!};};
/** The designated, available project lead with a current autonomous mandate, and a reply run under it. */
const mandateContext=()=>{
  lead={...lead,configured:true,available:true,policy:{agentId:'lead',autonomy:'autonomous',instructions:'Tune project workflows as needed',revision:1}};
  const autonomous=scope();autonomous.dynamicConfigChat!.autonomy='autonomous';autonomous.dynamicConfigChat!.projectLeadRevision=1;
  const access=broker.runAccess(agent,'one','/fixture/one',autonomous)!;
  return {access,ctx:broker.contextFor(access.codex.env![DYNAMIC_CONFIG_RUN_TOKEN_ENV]!)!};
};
const stored=()=>JSON.parse((db.prepare("SELECT proposals FROM chat_messages WHERE id='reply'").get() as {proposals:string}).proposals) as unknown[];
const settingsRevision=()=>((JSON.parse((db.prepare("SELECT settings FROM projects WHERE id='one'").get() as {settings:string}).settings) as {dynamicWorkflow?:{revision:number}}).dynamicWorkflow?.revision ?? 0);

describe('Dynamic configuration authority at use time',()=>{
  it('uses the same settings service under the mandate, preserves other fields and returns a conflict for a stale writer',async()=>{
    const {ctx}=mandateContext();
    expect(await broker.call(ctx,'get_dynamic_workflow',{})).toMatchObject({revision:0,settings:{maxRoundsPerQuestion:2}});
    expect(await broker.call(ctx,'update_dynamic_workflow',{expectedRevision:0,patch:{maxRoundsPerQuestion:3},reason:'Three rounds'})).toMatchObject({revision:1,settings:{maxRoundsPerQuestion:3,reserveShare:0.2},effectiveFor:'future_tasks'});
    await expect(broker.call(ctx,'update_dynamic_workflow',{expectedRevision:0,patch:{maxRoundsPerQuestion:2},reason:'stale'})).rejects.toMatchObject({code:'version_conflict'});
    await expect(broker.call(ctx,'get_dynamic_workflow',{projectId:'other'})).rejects.toMatchObject({code:'validation_error'});
    expect(stored()).toEqual([]);
  });
  it('refuses foreign projects, guest replies, forged human sources and task scopes',()=>{
    expect(broker.runAccess(agent,'other','/fixture/one',scope())).toBeNull();
    const forged=scope();forged.dynamicConfigChat!.humanUserMessageId='other';expect(broker.runAccess(agent,'one','/fixture/one',forged)).toBeNull();
    const guest=scope();guest.dynamicConfigChat!.primary=false;expect(broker.runAccess(agent,'one','/fixture/one',guest)).toBeNull();
    db.prepare("UPDATE chat_messages SET invited_by='guest' WHERE id='reply'").run();expect(broker.runAccess(agent,'one','/fixture/one',scope())).toBeNull();
  });
  it('revalidates provider, source, owner revision and primary status rather than trusting the token',()=>{
    let value=accessContext();db.prepare("UPDATE chat_messages SET provider='claude-code' WHERE id='reply'").run();expect(broker.contextFor(value.token)).toBeNull();
    db.prepare("UPDATE chat_messages SET provider='codex' WHERE id='reply'").run();value=accessContext();lead.policy.revision=1;expect(broker.contextFor(value.token)).toBeNull();
    lead.policy.revision=0;value=accessContext();db.prepare("UPDATE chat_messages SET content='What are the Dynamic settings?' WHERE id='human'").run();expect(broker.contextFor(value.token)).toBeNull();
    value=accessContext();db.prepare("UPDATE chat_messages SET round=? WHERE id='reply'").run(JSON.stringify({step:'view',of:'another'}));expect(broker.contextFor(value.token)).toBeNull();
  });
  it('rejects every consultation-round reply even if a caller marks it primary',()=>{
    for(const step of ['draft','view','final']) {
      db.prepare("UPDATE chat_messages SET round=? WHERE id='reply'").run(JSON.stringify({step,of:'another'}));
      expect(broker.runAccess(agent,'one','/fixture/one',scope())).toBeNull();
    }
  });
  it('writes only under the designated available lead with a current autonomous mandate, and otherwise proposes',async()=>{
    db.prepare("UPDATE chat_messages SET content='Summarize our progress.' WHERE id='human'").run();
    const value=accessContext();
    expect(await broker.call(value.ctx,'update_dynamic_workflow',{expectedRevision:0,patch:{ownRules:'Tune'},reason:'Tune'})).toMatchObject({applied:false,waitingFor:'person'});
    expect(settingsRevision()).toBe(0);
    const {ctx}=mandateContext();
    expect(await broker.call(ctx,'update_dynamic_workflow',{expectedRevision:0,patch:{ownRules:'Tune'},reason:'Current project mandate'})).toMatchObject({revision:1});
    lead.available=false;
    expect(await broker.call(ctx,'reset_dynamic_workflow',{expectedRevision:1,reason:'reset'})).toMatchObject({applied:false,waitingFor:'person'});
    expect(settingsRevision()).toBe(1);
  });
  it('releases capabilities on replacement, abort and completed reply',()=>{
    const first=accessContext();const second=accessContext();expect(broker.contextFor(first.token)).toBeNull();second.access.release();expect(broker.contextFor(second.token)).toBeNull();
    const controller=new AbortController();const input=scope();input.dynamicConfigChat!.signal=controller.signal;
    const access=broker.runAccess(agent,'one','/fixture/one',input)!;controller.abort();expect(broker.contextFor(access.codex.env![DYNAMIC_CONFIG_RUN_TOKEN_ENV]!)).toBeNull();
    const last=accessContext();db.prepare("UPDATE chat_messages SET status='done' WHERE id='reply'").run();expect(broker.contextFor(last.token)).toBeNull();
  });
  it('offers Board reads and writes Board switches in the bound project only under the mandate', async () => {
    const {ctx, access} = mandateContext();
    expect(access.server.tools).toContain('get_board_settings');
    expect(access.server.tools).toContain('update_board_settings');
    expect(await broker.call(ctx, 'get_board_settings', {})).toMatchObject({ options: { reviewColumn: false } });
    await broker.call(ctx, 'update_board_settings', { reviewColumn: true });
    expect(boardSave).toHaveBeenCalledWith('one', { reviewColumn: true }, 'agent:lead');
    await expect(broker.call(ctx, 'update_board_settings', { projectId: 'other', reviewColumn: true })).rejects.toMatchObject({code:'validation_error'});
    await expect(broker.call(ctx, 'update_board_settings', { reviewColumn: 'false' })).rejects.toMatchObject({code:'validation_error'});
    // Desktop apps in the sandbox are the person's security choice: no agent may switch them on.
    await expect(broker.call(ctx, 'update_board_settings', { desktopApps: true })).rejects.toMatchObject({code:'validation_error'});
    expect(stored()).toEqual([]);
  });
  it('keeps the active reply capability alive when a follow-up user turn is queued after the reply', async () => {
    const { ctx, token } = accessContext();
    db.prepare("INSERT INTO chat_messages(id,conversation_id,role,author,content,status,created_at) VALUES('followup','chat','user','human','Is that done yet?','done',?)").run(now());
    db.prepare("INSERT INTO chat_messages(id,conversation_id,role,author,agent_id,provider,status,wait_job,created_at) VALUES('queued-reply','chat','assistant','Lead','lead','codex','waiting',?,?)")
      .run(JSON.stringify({ queued: true, humanUserMessageId: 'followup' }), now());
    expect(broker.contextFor(token)).not.toBeNull();
    expect(await broker.call(ctx, 'get_dynamic_workflow', {})).toMatchObject({ revision: 0 });
  });
});

describe('a change the person did not apply is a card on the reply', () => {
  // Probed 2026-11-05: the words of the person's message granted these in part or whole, or (Spanish) nothing at all.
  const probes = [
    'Schalte die Review-Spalte aus, Deploy bleibt an.',
    'We should switch hosting providers before the next deploy.',
    'Should we reset the dynamic settings at some point?',
    'Desactiva la columna de revisión.',
    'Please change the Dynamic workflow rounds to 3.',
  ];
  it.each(probes)('the message %j authorizes no write: the tools record the change for the person', async (content) => {
    db.prepare("UPDATE chat_messages SET content=? WHERE id='human'").run(content);
    const {ctx, access} = accessContext();
    expect(access.server.tools).toEqual(expect.arrayContaining(['update_dynamic_workflow', 'reset_dynamic_workflow', 'update_board_settings']));
    expect(await broker.call(ctx, 'update_board_settings', { reviewColumn: true, deployColumn: true })).toMatchObject({ applied: false, waitingFor: 'person' });
    expect(boardSave).not.toHaveBeenCalled();
    expect(await broker.call(ctx, 'update_dynamic_workflow', { expectedRevision: 0, patch: { reserveShare: 0.3 }, reason: 'More reserve' })).toMatchObject({ applied: false, waitingFor: 'person' });
    expect(settingsRevision()).toBe(0);
    expect(stored()).toMatchObject([{ kind: 'settings', applied: false, dismissed: false, dynamic: { reset: false, after: { reserveShare: 0.3 } }, board: { changes: { reviewColumn: true, deployColumn: true } } }]);
  });

  it('records the exact change with what it replaces, and a later call in the reply replaces the earlier one', async () => {
    const {ctx} = accessContext();
    await broker.call(ctx, 'update_dynamic_workflow', { expectedRevision: 0, patch: { maxRoundsPerQuestion: 1 }, reason: 'first' });
    await broker.call(ctx, 'update_dynamic_workflow', { expectedRevision: 0, patch: { maxRoundsPerQuestion: 3, consultsByWeight: { heavy: 7 } }, reason: 'Three rounds for the hard questions' });
    await broker.call(ctx, 'update_board_settings', { reviewColumn: true });
    expect(stored()).toEqual([{
      kind: 'settings', applied: false, dismissed: false,
      dynamic: { reset: false, expectedRevision: 0, reason: 'Three rounds for the hard questions',
        before: { ownRules: '', maxRoundsPerQuestion: 2, consultsByWeight: { light: 1, normal: 3, heavy: 5 }, reserveShare: 0.2 },
        after: { ownRules: '', maxRoundsPerQuestion: 3, consultsByWeight: { light: 1, normal: 3, heavy: 7 }, reserveShare: 0.2 } },
      board: { changes: { reviewColumn: true }, before: { reviewColumn: false } },
    }]);
    expect(settingsRevision()).toBe(0);
    expect(boardSave).not.toHaveBeenCalled();
  });

  it('refuses a stale or invalid proposal as it refuses the write, and records nothing for a change that changes nothing', async () => {
    const {ctx} = accessContext();
    await expect(broker.call(ctx, 'update_dynamic_workflow', { expectedRevision: 4, patch: { maxRoundsPerQuestion: 3 }, reason: 'stale' })).rejects.toMatchObject({ code: 'version_conflict' });
    await expect(broker.call(ctx, 'update_dynamic_workflow', { expectedRevision: 0, patch: { maxRoundsPerQuestion: 9 }, reason: 'too many' })).rejects.toMatchObject({ code: 'validation_error' });
    expect(await broker.call(ctx, 'update_dynamic_workflow', { expectedRevision: 0, patch: { maxRoundsPerQuestion: 2 }, reason: 'same' })).toMatchObject({ revision: 0, settings: { maxRoundsPerQuestion: 2 } });
    expect(await broker.call(ctx, 'update_board_settings', { reviewColumn: false })).toMatchObject({ options: { reviewColumn: false } });
    expect(stored()).toEqual([]);
  });
});
