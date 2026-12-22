import { describe, it, expect, vi } from 'vitest';
import { APPLICATION_METRICS_ENV, DeploymentMonitoring, detectApplicationIntegration, monitoringBinding, monitoringTargetIdentity, supportsApplicationMonitoring } from '../src/projectStatus/deployment.ts';
import { applicationTemplate } from '../src/projectStatus/application.ts';
import type { DeploymentPlan, DeploymentTarget, SourceRevision } from '../src/publish/types.ts';
import type { ProjectAnalysis } from '../src/publish/analysis/types.ts';

const revision={sha:'a'.repeat(40),treeHash:'b'.repeat(40),subject:'fixture',date:new Date().toISOString()} as SourceRevision;
const analysis={runtime:{value:'node'},needsServerProcess:{value:true},workers:{value:[]},root:{value:'.'},envNames:[]} as unknown as ProjectAnalysis;
function fixture(){
  const target={id:'target',projectId:'project',environment:'test',component:'app',provider:'ssh_docker',state:'ready',secretRefs:{},accountRef:null,region:null,configuration:{ssh:{connection:{host:'app.example.com',fingerprint:'pinned'}}}} as unknown as DeploymentTarget;
  const values=new Map<string,string>();let next=0;let plan:DeploymentPlan|null=null;let run:any=null;let latest:any=null;let release:any=null;let listener:((event:any)=>void)|null=null;
  const secrets={put:vi.fn((value:string)=>{const ref='ref-'+(++next);values.set(ref,value);return ref;}),get:(ref:string)=>values.get(ref)??null,delete:(ref:string)=>values.delete(ref)};
  const inspectSource=vi.fn(async()=>({module:'orqestria-metrics.mjs',integration:'server.mjs'} as {module:string;integration:string}|null));
  const events={append:vi.fn(),subscribe:vi.fn((callback:typeof listener)=>{listener=callback;return ()=>{listener=null;};})};
  const store={target:()=>target,steps:()=>[{kind:'release',checkpoint:{remoteResourceId:'app-a'}}],activeRunFor:()=>null,updateTarget:(_id:string,patch:Partial<DeploymentTarget>)=>Object.assign(target,patch),
    targetsOf:()=>[target],liveRelease:()=>release,latestRun:()=>latest??run,run:()=>run,plan:()=>plan};
  const monitoring=new DeploymentMonitoring({store,secrets,events,inspectSource,projects:{get:()=>({status:'active',repoPath:'/fixture',defaultBranch:'main'}),list:()=>[{id:'project'}]},analyse:async()=>analysis} as unknown as ConstructorParameters<typeof DeploymentMonitoring>[0]);
  return {monitoring,target,values,secrets,events,inspectSource,store,
    setRelease:(p:DeploymentPlan,state='succeeded',url='https://app.example.com')=>{plan=p;run={id:'run',planId:p.id,releaseId:'release-row',state};release={id:'release-row',runId:'run',url};},
    newerFailure:()=>{latest={id:'newer-failed',planId:'newer-plan',releaseId:null,state:'failed'};},
    event:()=>listener?.({type:'publish.run_state_changed',payload:{targetId:'target',state:'succeeded'}})};
}
function planWith(binding:unknown):DeploymentPlan{return {id:'plan',targetId:'target',kind:'publish',sourceRevision:revision,steps:[{key:'ssh.release',kind:'release',input:{payload:{releaseId:'runtime-release'},...(binding?{applicationMonitoring:binding}:{})}}]} as unknown as DeploymentPlan;}

describe('committed monitoring integration evidence', () => {
  it('requires both the actual module and source that imports and mounts its handler', async () => {
    const module = await applicationTemplate();
    expect(detectApplicationIntegration({ 'orqestria-metrics.mjs': module })).toBeNull();
    const files = { 'orqestria-metrics.mjs': module, 'server.mjs': "import { createMetrics } from './orqestria-metrics.mjs'; const metrics = createMetrics(); server.on('request',(req,res)=>metrics.handleMetrics(req,res));" };
    expect(detectApplicationIntegration(files)).toEqual({ module: 'orqestria-metrics.mjs', integration: 'server.mjs' });
  });
});

describe('deployment-bound monitoring preparation',()=>{
  it('does not mutate a target that changed destination while source was being inspected',async()=>{
    const f=fixture();f.inspectSource.mockImplementation(async()=>{f.target.provider='vercel';return {module:'orqestria-metrics.mjs',integration:'server.mjs'};});
    expect(await f.monitoring.forPlan(f.target,analysis,revision,'owner')).toEqual({binding:null,warnings:[{code:'application_monitoring_preparation_unavailable'}]});
    expect(f.secrets.put).not.toHaveBeenCalled();
  });
  it('reconciles the actual live successful release even if a newer attempt failed',async()=>{
    const f=fixture();const {binding}=await f.monitoring.forPlan(f.target,analysis,revision,'owner');f.setRelease(planWith(binding));f.newerFailure();const bind=vi.fn();
    f.monitoring.start(bind);expect(bind).toHaveBeenCalledWith(f.target,expect.objectContaining({expectedRelease:'runtime-release'}));f.monitoring.close();
  });
  it('reconciles only the provider app resource confirmed by the successful run',async()=>{
    const f=fixture();f.target.provider='do_app';f.target.remoteResourceId='app-a';
    const {binding}=await f.monitoring.forPlan(f.target,analysis,revision,'owner');f.setRelease(planWith(binding));const bind=vi.fn();
    f.monitoring.start(bind);expect(bind).toHaveBeenCalledWith(f.target,expect.objectContaining({resourceId:'app-a'}));f.monitoring.close();
    bind.mockClear();f.target.remoteResourceId='app-b';f.monitoring.start(bind);expect(bind).not.toHaveBeenCalled();f.monitoring.close();
  });
  it('does not generate a secret before committed integration evidence and treats it as optional',async()=>{
    const f=fixture();f.inspectSource.mockResolvedValue(null);
    expect(await f.monitoring.forPlan(f.target,analysis,revision,'owner')).toEqual({binding:null,warnings:[{code:'application_monitoring_source_required'}]});
    expect(f.secrets.put).not.toHaveBeenCalled();expect(f.target.secretRefs).toEqual({});
  });
  it('returns an optional warning if source inspection fails',async()=>{
    const f=fixture();f.inspectSource.mockRejectedValue(new Error('synthetic git timeout'));
    expect(await f.monitoring.forPlan(f.target,analysis,revision,'owner')).toEqual({binding:null,warnings:[{code:'application_monitoring_preparation_unavailable'}]});
    expect(f.secrets.put).not.toHaveBeenCalled();
  });
  it('creates one private target secret, reuses it, and freezes source, ref and destination identity',async()=>{
    const f=fixture();const first=await f.monitoring.forPlan(f.target,analysis,revision,'owner');
    expect(first.binding).toMatchObject({sourceSha:revision.sha,targetIdentity:monitoringTargetIdentity(f.target)});
    expect(f.target.secretRefs[APPLICATION_METRICS_ENV]).toBe(first.binding!.tokenRef);
    expect(f.values.get(first.binding!.tokenRef)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await f.monitoring.forPlan(f.target,analysis,revision,'owner')).toEqual(first);expect(f.secrets.put).toHaveBeenCalledTimes(1);
    const plan=planWith(first.binding);expect(monitoringBinding(plan)).toEqual(first.binding);expect(()=>f.monitoring.assertPlan(plan,f.target)).not.toThrow();
    expect(JSON.stringify(f.events.append.mock.calls)).not.toContain(f.values.get(first.binding!.tokenRef)!);
    f.target.secretRefs[APPLICATION_METRICS_ENV]='different';expect(()=>f.monitoring.assertPlan(plan,f.target)).toThrow();
  });
  it('repairs an invalid optional metrics credential after source evidence',async()=>{
    const f=fixture();f.target.secretRefs[APPLICATION_METRICS_ENV]='missing-reference';
    const prepared=await f.monitoring.forPlan(f.target,analysis,revision,'owner');expect(prepared.binding).not.toBeNull();
    expect(f.target.secretRefs[APPLICATION_METRICS_ENV]).not.toBe('missing-reference');
  });
  it('rejects frozen identity changes, source changes and expired preparation authority',async()=>{
    const f=fixture();const {binding}=await f.monitoring.forPlan(f.target,analysis,revision,'owner');const plan=planWith(binding);
    const moved={...f.target,configuration:{ssh:{connection:{host:'other.example.com',fingerprint:'other'}}}} as unknown as DeploymentTarget;
    expect(()=>f.monitoring.assertPlan(plan,moved)).toThrow();
    expect(()=>monitoringBinding({...plan,sourceRevision:{...revision,sha:'c'.repeat(40)}})).toThrow();
    const fresh=fixture();await expect(fresh.monitoring.forPlan(fresh.target,analysis,revision,'owner',()=>{throw new Error('revoked');})).rejects.toThrow('revoked');expect(fresh.secrets.put).not.toHaveBeenCalled();
  });
  it.each(['sftp','vercel'] as const)('does not prepare unsupported %s targets',async provider=>{
    const f=fixture();f.target.provider=provider;expect(await f.monitoring.forPlan(f.target,analysis,revision,'owner')).toEqual({binding:null,warnings:[]});expect(f.inspectSource).not.toHaveBeenCalled();
  });
  it('does not advertise static, unknown workers, PHP or multiple-process workloads as the Node adapter',()=>{
    const f=fixture();for(const changed of [{runtime:{value:'static'}},{runtime:{value:'php'}},{workers:{value:null}},{workers:{value:['queue']}}])expect(supportsApplicationMonitoring(f.target,{...analysis,...changed} as ProjectAnalysis)).toBe(false);
  });
  it('stages only authoritative successful releases after start and clears old managed bindings on uninstrumented rollback',async()=>{
    const f=fixture();const {binding}=await f.monitoring.forPlan(f.target,analysis,revision,'owner');const plan=planWith(binding);const bind=vi.fn();
    expect(f.events.subscribe).not.toHaveBeenCalled();f.setRelease(plan,'partially_succeeded');f.monitoring.start(bind);expect(bind).not.toHaveBeenCalled();
    f.setRelease(plan);f.event();expect(bind).toHaveBeenLastCalledWith(f.target,expect.objectContaining({endpoint:'https://app.example.com/_orqestria/metrics',expectedRelease:'runtime-release',tokenRef:binding!.tokenRef}));
    f.monitoring.start(bind);expect(f.events.subscribe).toHaveBeenCalledTimes(1);
    f.setRelease({...planWith(null),kind:'rollback'});f.event();expect(bind).toHaveBeenLastCalledWith(f.target,null);
    f.monitoring.close();bind.mockClear();f.event();expect(bind).not.toHaveBeenCalled();
  });
  it('reconciles at restart without accepting a changed destination or insecure URL',async()=>{
    const f=fixture();const {binding}=await f.monitoring.forPlan(f.target,analysis,revision,'owner');f.setRelease(planWith(binding));
    const bind=vi.fn();f.monitoring.start(bind);expect(bind).toHaveBeenCalledTimes(1);f.monitoring.close();
    f.target.configuration={ssh:{connection:{host:'elsewhere.example.com'}}};bind.mockClear();f.monitoring.start(bind);expect(bind).not.toHaveBeenCalled();f.monitoring.close();
    const fresh=fixture();const prepared=await fresh.monitoring.forPlan(fresh.target,analysis,revision,'owner');fresh.setRelease(planWith(prepared.binding),'succeeded','http://app.example.com');fresh.monitoring.start(bind);expect(bind).not.toHaveBeenCalled();fresh.monitoring.close();
  });
});
