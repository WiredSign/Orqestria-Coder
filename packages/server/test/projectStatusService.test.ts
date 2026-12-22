import {DatabaseSync} from 'node:sqlite';
import {afterEach,describe,it,expect,vi} from 'vitest';
import {monitoringTargetIdentity} from '../src/projectStatus/deployment.ts';
import {ProjectStatusService} from '../src/projectStatus/service.ts';
import {projectStatusRoutes} from '../src/projectStatus/http.ts';
import type {Runtime} from '../src/runtime.ts';
import type {Handler,Context} from '../src/http.ts';
import type {DeploymentTarget} from '../src/publish/types.ts';
import type {WorkItem} from '../src/workItems.ts';
const closers:Array<()=>void>=[];
afterEach(()=>{for(const close of closers.splice(0))close();});
function setup(){
  const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)');
  const targets:DeploymentTarget[]=[{id:'target',projectId:'project',provider:'ssh_docker',environment:'live',component:'app',configuration:{},secretRefs:{},state:'ready'} as DeploymentTarget];
  const tasks:WorkItem[]=[];const values=new Map<string,string>();let next=0;
  const monitoring={setObservationReader:vi.fn(),start:vi.fn(),close:vi.fn()};
  const liveRelease=vi.fn(()=>null as object|null),latestRun=vi.fn(()=>null as object|null);
  const host=vi.fn(async()=>({state:'ready' as const,readings:[{key:'disk.used' as const,scope:'filesystem' as const,value:100,unit:'bytes' as const}]}));
  const service=new ProjectStatusService({db,host,
    secrets:{put:(value:string)=>{const ref='ref-'+(++next);values.set(ref,value);return ref;},get:(ref:string)=>values.get(ref)??null,delete:(ref:string)=>values.delete(ref)},
    projects:{get:(id:string)=>{if(id!=='project')throw new Error('unknown project');return {id};}},
    publish:{monitoring,store:{targetsOf:(id:string)=>targets.filter(target=>target.projectId===id),liveRelease,latestRun}},
    workItems:{list:()=>tasks,create:(input:Partial<WorkItem>)=>{const task={...input,id:'task',state:'backlog'} as WorkItem;tasks.push(task);return task;}},
  } as unknown as ConstructorParameters<typeof ProjectStatusService>[0]);
  closers.push(()=>{service.close();db.close();});return {service,host,targets,tasks,values,liveRelease,latestRun,monitoring};
}
describe('wired project status service',()=>{
  it('offers agents a read-only release-bound observation without collecting or inventing a success',()=>{
    const s=setup();expect(s.monitoring.setObservationReader).toHaveBeenCalledOnce();
    const read=s.monitoring.setObservationReader.mock.calls[0]![0];
    expect(read(s.targets[0])).toMatchObject({configured:false,verified:false,lastSuccessAt:null});
    s.service.configure('project','target',{endpoint:'https://example.com/metrics',token:'t'.repeat(32)});
    const snapshot=s.service.snapshot('project');snapshot.targets[0]!.monitoring=true;
    const source=snapshot.targets[0]!.sources.find(source=>source.kind==='application')!;
    source.state='ready';source.lastSuccessAt=new Date().toISOString();source.samples=[{at:source.lastSuccessAt,readings:[{key:'http.requests',scope:'process',unit:'count',value:1}]}];
    vi.spyOn(s.service.monitor,'snapshot').mockReturnValue(snapshot);
    expect(read(s.targets[0])).toMatchObject({configured:true,verified:false,expectedRelease:null});
    expect(s.host).not.toHaveBeenCalled(); // A manual connection cannot prove a managed release.
  });
  it('only reports a managed release verified from a fresh nonempty matching monitor snapshot',()=>{
    const s=setup(),target=s.targets[0]!;s.values.set('provider-token','t'.repeat(32));target.secretRefs.ORQESTRIA_METRICS_TOKEN='provider-token';
    s.monitoring.start.mockImplementation(bind=>bind(target,{endpoint:'https://example.com/_orqestria/metrics',expectedRelease:'release-one',sourceSha:'deployed-sha',tokenRef:'provider-token',releaseId:'release-row',targetIdentity:monitoringTargetIdentity(target),resourceId:null}));
    vi.spyOn(s.service.monitor,'start').mockImplementation(()=>{});s.service.start();
    const read=s.monitoring.setObservationReader.mock.calls[0]![0];expect(read(target)).toMatchObject({configured:true,verified:false,sourceSha:'deployed-sha',expectedRelease:'release-one',lastSuccessAt:null});
    const snapshot=s.service.snapshot('project'),source=snapshot.targets[0]!.sources.find(source=>source.kind==='application')!;
    vi.spyOn(s.service.monitor,'snapshot').mockReturnValue(snapshot);source.state='ready';source.lastSuccessAt=new Date().toISOString();
    expect(read(target).verified).toBe(false);source.samples=[{at:source.lastSuccessAt,readings:[{key:'http.requests',scope:'process',unit:'count',value:1}]}];
    expect(read(target).verified).toBe(true);source.state='stale';expect(read(target).verified).toBe(false);expect(s.host).not.toHaveBeenCalled();
    expect(JSON.stringify(read(target))).not.toContain('provider-token');expect(JSON.stringify(read(target))).not.toContain('t'.repeat(32));
  });
  it('distinguishes wizard placeholders from configured targets without depending on measurement freshness',()=>{
    const s=setup(),target=s.targets[0]!;
    expect(s.service.snapshot('project').targets[0]!.configured).toBe(true);
    expect(s.service.snapshot('project').targets[0]!.monitoring).toBe(false);
    target.state='draft';expect(s.service.snapshot('project').targets[0]!.configured).toBe(false);
    target.state='needs_input';s.liveRelease.mockReturnValue({id:'previously-live'});
    expect(s.service.snapshot('project').targets[0]!.configured).toBe(true);
    s.liveRelease.mockReturnValue(null);s.latestRun.mockReturnValue({id:'failed-deploy',state:'failed'});
    expect(s.service.snapshot('project').targets[0]!.configured).toBe(true);
    expect(s.latestRun).toHaveBeenCalledWith(target.id,['publish','rollback']);
    target.state='archived';expect(s.service.snapshot('project').targets).toEqual([]);
  });
  it('starts scheduled sampling only when the owning runtime explicitly starts it',async()=>{
    vi.useFakeTimers();
    try {
      const s=setup();
      await s.service.setEnabled('project','target',true);
      expect(s.host).toHaveBeenCalledTimes(1); // Explicit user activation still measures immediately.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(s.host).toHaveBeenCalledTimes(1); // CLI and stdio MCP runtimes must not become pollers.
      s.service.start();
      await vi.advanceTimersByTimeAsync(0);expect(s.host).toHaveBeenCalledTimes(2);
      s.service.start(); // Startup is idempotent.
      await vi.advanceTimersByTimeAsync(60_000);expect(s.host).toHaveBeenCalledTimes(3);
      s.service.close();
      await vi.advanceTimersByTimeAsync(120_000);expect(s.host).toHaveBeenCalledTimes(3);
    } finally {vi.useRealTimers();}
  });
  it('requires explicit activation, isolates targets, and returns no application token',async()=>{
    const s=setup();await s.service.refresh('project');expect(s.host).not.toHaveBeenCalled();
    expect(()=>s.service.configure('project','other',{endpoint:'https://example.com/metrics',token:'t'.repeat(32)})).toThrow();
    const saved=s.service.configure('project','target',{endpoint:'https://example.com/metrics',token:'t'.repeat(32)});
    expect(saved.targets[0]!.application.configured).toBe(true);expect(JSON.stringify(saved)).not.toContain('t'.repeat(32));
    s.service.disconnect('project','target');await s.service.setEnabled('project','target',true);expect(s.host).toHaveBeenCalledTimes(1);
    await s.service.setEnabled('project','target',false);expect(s.service.snapshot('project').targets[0]!.monitoring).toBe(false);
  });
  it('creates a normal task carrying the tested module and no connection secret; repeated click reuses it',async()=>{
    const s=setup();s.service.configure('project','target',{endpoint:'https://example.com/metrics',token:'t'.repeat(32)});
    const first=await s.service.addApplicationTask('project','user');const second=await s.service.addApplicationTask('project','user');
    expect(second.id).toBe(first.id);expect(s.tasks).toHaveLength(1);expect(first.description).toContain('orqestria-application-metrics v1');
    expect(first.description).toContain('createMetrics');expect(first.description).not.toContain('t'.repeat(32));expect(first.state).toBe('backlog');
  });
  it('deduplicates concurrent module-task requests',async()=>{
    const s=setup();const results=await Promise.all([s.service.addApplicationTask('project','user'),s.service.addApplicationTask('project','user')]);
    expect(s.tasks).toHaveLength(1);expect(results[0]!.id).toBe(results[1]!.id);
  });
  it('registers strict owner API routes, keeps secret writes outside idempotency storage',async()=>{
    const s=setup();const routes=new Map<string,{handler:Handler;extra?:{noIdempotency?:boolean}}>();
    projectStatusRoutes({projectStatus:s.service} as Runtime,(method,path,handler,extra)=>routes.set(method+' '+path,{handler,extra}));
    const base='/api/projects/:projectId/status';
    const context={params:{projectId:'project',targetId:'target'},body:{endpoint:'https://example.com/metrics',token:'t'.repeat(32)},actor:'user'} as unknown as Context;
    const secret=routes.get('PUT '+base+'/targets/:targetId/application')!;expect(secret.extra?.noIdempotency).toBe(true);
    const saved=await secret.handler(context);expect(JSON.stringify(saved)).not.toContain('t'.repeat(32));
    expect(()=>secret.handler({...context,body:{...context.body as object,unexpected:true}})).toThrow();
    expect(()=>secret.handler({...context,params:{projectId:'project',targetId:'other'}})).toThrow();
    expect(routes.has('PUT '+base+'/targets/:targetId/monitoring')).toBe(true);expect(routes.has('GET '+base)).toBe(true);
  });
});
