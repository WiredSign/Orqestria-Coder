import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { openDatabase, now, type Db } from '../src/db.ts';
import { EventStore } from '../src/events.ts';
import { ProjectRegistry } from '../src/projects.ts';
import { DynamicWorkflowService } from '../src/workflow/dynamicSettings.ts';
import { DEFAULT_DYNAMIC_SETTINGS } from '../src/workflow/dynamic.ts';
import { resolveConfig } from '../src/config.ts';

let db: Db;
let projects: ProjectRegistry;
let events: EventStore;
let settings: DynamicWorkflowService;
beforeEach(() => {
  // Keep fixture databases for inspection; no teardown deletes project data.
  db = openDatabase(join(import.meta.dirname, '../../../.scratch/dynamic-settings', `${randomUUID()}.db`));
  events = new EventStore(db);
  projects = new ProjectRegistry(db, events, resolveConfig());
  settings = new DynamicWorkflowService({db, events, projects});
  for (const id of ['one', 'two']) db.prepare("INSERT INTO projects (id,name,repo_path,default_branch,priority,settings,status,created_at,updated_at) VALUES (?,?,?,'main',0,'{}','active',?,?)").run(id,id,`/fixture/${id}`,now(),now());
});
afterEach(() => db.close());

describe('Dynamic settings authority', () => {
  it('rejects bypassing the dedicated revisioned service through general project settings', () => {
    expect(() => projects.update('one', { settings: { dynamicWorkflow: { revision: 99, settings: { maxRoundsPerQuestion: 99 } } } }, 'human')).toThrow(expect.objectContaining({ code: 'validation_error' }));
  });
});


describe('revisioned Dynamic settings', () => {
  it('reports the aggregate root allowance, never the last child allowance',()=>{
    const contract={rootItemId:'root',revision:0,settings:DEFAULT_DYNAMIC_SETTINGS,maxExecutions:120,maxConsults:5};
    for(const [id,budget] of [['root',120],['child',40]] as const)db.prepare("INSERT INTO work_items(id,project_id,type,title,priority,state,dynamic_contract,created_at,updated_at) VALUES(?,'one','task',?,'medium','running',?,?,?)").run(id,id,JSON.stringify({...contract,maxExecutions:budget}),now(),now());
    expect(settings.get('one').activeContracts).toEqual([{rootItemId:'root',revision:0,maxExecutions:120,maxConsults:5}]);
  });

  it('reads effective built-in defaults without creating configuration or events', () => {
    const before=events.lastId();const value=settings.get('one');
    expect(value).toMatchObject({revision:0,settings:DEFAULT_DYNAMIC_SETTINGS,activeContracts:[]});
    value.settings.consultsByWeight.light=9;
    expect(settings.get('one').settings.consultsByWeight.light).toBe(1);
    expect(projects.get('one').settings).toEqual({});expect(events.lastId()).toBe(before);
  });
  it('merges partial weight edits, audits before and after, and rejects stale overwrite', () => {
    const value=settings.update('one',{expectedRevision:0,patch:{ownRules:'Use the agreed style.',consultsByWeight:{light:2}},reason:'Requested lighter consultations'},'human');
    expect(value).toMatchObject({revision:1,effectiveFor:'future_tasks',settings:{ownRules:'Use the agreed style.',consultsByWeight:{light:2,normal:3,heavy:5}}});
    expect(()=>settings.update('one',{expectedRevision:0,patch:{reserveShare:0.3},reason:'stale'},'human')).toThrow(expect.objectContaining({code:'version_conflict'}));
    const changes=events.readAfter({projectId:'one'}).filter(e=>e.type==='project.dynamic_workflow_changed');
    expect(changes).toHaveLength(1);expect(changes[0]).toMatchObject({actor:'human',payload:{previousRevision:0,revision:1,before:DEFAULT_DYNAMIC_SETTINGS,after:value.settings,reason:'Requested lighter consultations',effectiveFor:'future_tasks'}});
    expect(settings.get('two').revision).toBe(0);
  });
  it('rejects unknown fields, invalid bounds and forged service envelopes', () => {
    for(const patch of [{}, {hiddenPrompt:'override'}, {maxRoundsPerQuestion:4}, {maxRoundsPerQuestion:1.5}, {consultsByWeight:{heavy:11}}, {consultsByWeight:{light:-1}}, {consultsByWeight:{normal:3,other:1}}, {reserveShare:0.51}, {ownRules:'x'.repeat(16001)}, {reserveShare:NaN}]){
      expect(()=>settings.update('one',{expectedRevision:0,patch,reason:'invalid'} as never,'human')).toThrow(expect.objectContaining({code:'validation_error'}));
    }
    expect(()=>settings.update('one',{expectedRevision:0,patch:{ownRules:'ok'},reason:'ok',projectId:'two'} as never,'human')).toThrow(expect.objectContaining({code:'validation_error'}));
    expect(settings.get('one').revision).toBe(0);
  });
  it('preserves revisioned settings through generic edits and resets through the same revision guard', () => {
    settings.update('one',{expectedRevision:0,patch:{ownRules:'Scoped rules'},reason:'Requested rules'},'human');
    projects.update('one',{settings:{keep:true}},'human');
    expect(settings.get('one').settings.ownRules).toBe('Scoped rules');
    expect(()=>settings.reset('one',{expectedRevision:0,reason:'stale reset'},'human')).toThrow(expect.objectContaining({code:'version_conflict'}));
    expect(settings.reset('one',{expectedRevision:1,reason:'Reset requested'},'human')).toMatchObject({revision:2,settings:DEFAULT_DYNAMIC_SETTINGS,effectiveFor:'future_tasks'});
    expect(projects.get('one').settings.keep).toBe(true);
  });
  it('shows active root contracts while configuration edits leave their frozen settings and limits unchanged', () => {
    const contract={rootItemId:'root',revision:0,settings:DEFAULT_DYNAMIC_SETTINGS,maxExecutions:40,maxConsults:3};
    for(const id of ['root','child'])db.prepare("INSERT INTO work_items(id,project_id,type,title,priority,state,dynamic_contract,created_at,updated_at) VALUES(?,'one','task',?,'medium','running',?,?,?)").run(id,id,JSON.stringify(contract),now(),now());
    settings.update('one',{expectedRevision:0,patch:{maxRoundsPerQuestion:3,consultsByWeight:{normal:10}},reason:'Future tasks'},'human');
    expect(settings.get('one').activeContracts).toEqual([{rootItemId:'root',revision:0,maxExecutions:40,maxConsults:3}]);
    for(const row of db.prepare('SELECT dynamic_contract FROM work_items').all() as Array<{dynamic_contract:string}>) expect(JSON.parse(row.dynamic_contract)).toEqual(contract);
  });
  it('refuses archived projects and malformed persisted settings', () => {
    projects.archive('one','human');
    expect(()=>settings.update('one',{expectedRevision:0,patch:{ownRules:'new'},reason:'edit'},'human')).toThrow(expect.objectContaining({code:'forbidden'}));
    db.prepare('UPDATE projects SET settings=? WHERE id=?').run(JSON.stringify({dynamicWorkflow:{revision:1,settings:{...DEFAULT_DYNAMIC_SETTINGS,maxRoundsPerQuestion:99}}}),'two');
    expect(()=>settings.get('two')).toThrow(expect.objectContaining({code:'validation_error'}));
  });
});
