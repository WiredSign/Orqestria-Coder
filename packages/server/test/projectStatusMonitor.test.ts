import { describe, expect, it, vi } from 'vitest';
import { ProjectStatusMonitor } from '../src/projectStatus/monitor.ts';
import type { DeploymentTarget } from '../src/publish/types.ts';
import type { CollectionResult } from '../src/projectStatus/types.ts';

const target = (id='target'): DeploymentTarget => ({id,projectId:'project',environment:'live',component:'app',provider:'ssh_docker',state:'ready',configuration:{},secretRefs:{}} as DeploymentTarget);
const measured = (): CollectionResult => ({state:'ready', readings:[{key:'memory.used',scope:'container',unit:'bytes',value:100}]});
function setup() {
  let time=Date.parse('2026-10-29T12:00:00Z');
  const targets=[target()];
  const host=vi.fn(async()=>measured());
  const application=vi.fn(async()=>measured());
  const connection=vi.fn(()=>null as {endpoint:string;token:string}|null);
  const monitor=new ProjectStatusMonitor({targets:()=>targets,host,application,connection,now:()=>time});
  return {monitor,host,application,connection,targets,advance:(ms=60_000)=>{time+=ms;}};
}
describe('remote project status collection',()=>{
  it('GET is read-only, refresh samples each target at most once a minute',async()=>{
    const s=setup(); expect(s.monitor.snapshot('project').targets).toHaveLength(1); expect(s.host).not.toHaveBeenCalled();
    const first=await s.monitor.refresh('project');
    expect(first.targets[0]!.sources[0]!.samples).toHaveLength(1);
    await s.monitor.refresh('project'); expect(s.host).toHaveBeenCalledTimes(1);
    s.advance(); await s.monitor.refresh('project'); expect(s.host).toHaveBeenCalledTimes(2);
  });
  it('keeps last success after errors, backs off and marks sleeping gaps stale',async()=>{
    const s=setup(); await s.monitor.refresh('project'); s.advance();
    s.host.mockRejectedValueOnce(new Error('private provider error must not escape'));
    const failed=await s.monitor.refresh('project'); const source=failed.targets[0]!.sources[0]!;
    expect(source.state).toBe('stale'); expect(source.samples[0]!.readings[0]!.value).toBe(100);
    expect(JSON.stringify(failed)).not.toContain('private provider');
    s.advance(); await s.monitor.refresh('project'); expect(s.host).toHaveBeenCalledTimes(2);
    s.advance(); await s.monitor.refresh('project'); expect(s.host).toHaveBeenCalledTimes(3);
    s.advance(180_000); expect(s.monitor.snapshot('project').targets[0]!.sources[0]!.state).toBe('stale');
  });
  it('backs off consecutive invalid measurement timestamps for two, four and at most five minutes',async()=>{
    const s=setup();
    try {
      await s.monitor.refresh('project');
      const success=s.monitor.snapshot('project').targets[0]!.sources[0]!.lastSuccessAt;
      s.host.mockResolvedValue({...measured(),measuredAt:'not-an-iso-timestamp'});
      s.advance();await s.monitor.refresh('project');
      let attempts=2;
      for(const delay of [120_000,240_000,300_000,300_000]) {
        s.advance(delay-1);await s.monitor.refresh('project');expect(s.host).toHaveBeenCalledTimes(attempts);
        s.advance(1);await s.monitor.refresh('project');expect(s.host).toHaveBeenCalledTimes(++attempts);
        const source=s.monitor.snapshot('project').targets[0]!.sources[0]!;
        expect(source).toMatchObject({state:'stale',reason:'invalid_response',lastSuccessAt:success});
        expect(source.samples).toHaveLength(1);expect(source.samples[0]!.readings[0]!.value).toBe(100);
      }
      s.host.mockResolvedValue(measured());
      s.advance(300_000);await s.monitor.refresh('project');expect(s.host).toHaveBeenCalledTimes(++attempts);
      expect(s.monitor.snapshot('project').targets[0]!.sources[0]!.state).toBe('ready');
      s.advance();await s.monitor.refresh('project');expect(s.host).toHaveBeenCalledTimes(++attempts);
    } finally {s.monitor.close();}
  });
  it('retains only thirty minutes and thirty samples, without bridging offline time',async()=>{
    const s=setup(); for(let i=0;i<40;i++){await s.monitor.refresh('project');s.advance();}
    expect(s.monitor.snapshot('project').targets[0]!.sources[0]!.samples.length).toBeLessThanOrEqual(30);
    s.advance(1_800_001); expect(s.monitor.snapshot('project').targets[0]!.sources[0]!.samples).toHaveLength(0);
  });
  it('never overlaps a target and caps global concurrency at two',async()=>{
    const s=setup(); s.targets.push(target('two'),target('three'));
    let active=0,peak=0; const releases:Array<()=>void>=[];
    s.host.mockImplementation(async()=>{active++;peak=Math.max(peak,active);await new Promise<void>(r=>releases.push(r));active--;return measured();});
    const first=s.monitor.refresh('project'); const second=s.monitor.refresh('project');
    await vi.waitFor(()=>expect(releases.length).toBe(2)); releases.splice(0).forEach(r=>r());
    await vi.waitFor(()=>expect(releases.length).toBe(1)); releases.splice(0).forEach(r=>r());
    await Promise.all([first,second]); expect(peak).toBe(2);expect(s.host).toHaveBeenCalledTimes(3);
  });
  it('drops results after target identity or app credentials change',async()=>{
    const s=setup(); let release!:()=>void;
    s.host.mockImplementationOnce(async()=>{await new Promise<void>(r=>{release=r;});return measured();});
    const pending=s.monitor.refresh('project');await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
    s.targets[0]!.configuration={changed:true};release();await pending;
    expect(s.monitor.snapshot('project').targets[0]!.sources[0]!.samples).toHaveLength(0);
  });
  it('does not turn unchanged or missing application measurements into fresh data',async()=>{
    const s=setup();s.connection.mockReturnValue({endpoint:'https://app.example/status',token:'private'});
    s.application.mockResolvedValue({...measured(),measuredAt:'2026-10-29T12:00:00Z'});
    await s.monitor.refresh('project');s.advance();await s.monitor.refresh('project');
    const app=s.monitor.snapshot('project').targets[0]!.sources.find(x=>x.kind==='application')!;
    expect(app.samples).toHaveLength(1);expect(app.lastSuccessAt).toBe('2026-10-29T12:00:00.000Z');
    s.advance(120_000);expect(s.monitor.snapshot('project').targets[0]!.sources.find(x=>x.kind==='application')!.state).toBe('stale');
  });
  it('runtime sampling continues without UI reads and shutdown cancels the timer',async()=>{
    vi.useFakeTimers();
    try {
      const targets=[target()];const host=vi.fn(async()=>measured());
      const monitor=new ProjectStatusMonitor({targets:()=>targets,connection:()=>null,host,application:async()=>measured(),enabled:()=>true});
      monitor.start(()=>['project']);await vi.advanceTimersByTimeAsync(0);expect(host).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);expect(host).toHaveBeenCalledTimes(2);
      monitor.close();await vi.advanceTimersByTimeAsync(120_000);expect(host).toHaveBeenCalledTimes(2);
    } finally {vi.useRealTimers();}
  });
  it('disabled targets never dispatch a request',async()=>{
    const host=vi.fn(async()=>measured());
    const monitor=new ProjectStatusMonitor({targets:()=>[target()],connection:()=>null,host,application:async()=>measured(),enabled:()=>false});
    await monitor.refresh('project');expect(host).not.toHaveBeenCalled();expect(monitor.snapshot('project').targets[0]!.monitoring).toBe(false);
  });
  it.each(['resolve','reject'] as const)('aborts an in-flight read on pause and preserves the last success after a late %s',async(outcome)=>{
    let time=Date.parse('2026-10-29T12:00:00Z');let enabled=true;let inFlightSignal:AbortSignal|undefined;
    let finish!:()=>void;
    const host=vi.fn<(_target:DeploymentTarget,signal:AbortSignal)=>Promise<CollectionResult>>(async()=>measured());
    const monitor=new ProjectStatusMonitor({targets:()=>[target()],connection:()=>null,host,application:async()=>measured(),enabled:()=>enabled,now:()=>time});
    try {
      await monitor.refresh('project');
      const success=monitor.snapshot('project').targets[0]!.sources[0]!.lastSuccessAt;
      host.mockImplementationOnce(async(_target,signal)=>{
        inFlightSignal=signal;
        return new Promise<CollectionResult>((resolve,reject)=>{
          finish=()=>outcome==='resolve'?resolve({state:'ready',readings:[{key:'memory.used',scope:'container',unit:'bytes',value:999}]}):reject(signal.reason);
        });
      });
      time+=60_000;const pending=monitor.refresh('project');
      await vi.waitFor(()=>expect(inFlightSignal).toBeDefined());
      enabled=false;monitor.cancel('target');expect(inFlightSignal!.aborted).toBe(true);
      finish();await pending;
      const paused=monitor.snapshot('project').targets[0]!;
      expect(paused.monitoring).toBe(false);expect(paused.sources[0]!.lastSuccessAt).toBe(success);
      expect(paused.sources[0]!.samples).toHaveLength(1);expect(paused.sources[0]!.samples[0]!.readings[0]!.value).toBe(100);
      expect(paused.sources[0]!.reason).toBeNull();
      time+=180_000;await monitor.refresh('project');expect(host).toHaveBeenCalledTimes(2);
      expect(monitor.snapshot('project').targets[0]!.sources[0]!.state).toBe('stale');
    } finally {monitor.close();}
  });
  it('counts enabled targets instead of the deployment list position',async()=>{
    const targets=Array.from({length:13},(_,i)=>target(String(i)));
    const monitor=new ProjectStatusMonitor({targets:()=>targets,connection:()=>null,host:async()=>measured(),application:async()=>measured(),enabled:t=>t.id==='12'});
    const snapshot=await monitor.refresh('project');expect(snapshot.targets[12]!.sources[0]!.state).toBe('ready');
  });
});
