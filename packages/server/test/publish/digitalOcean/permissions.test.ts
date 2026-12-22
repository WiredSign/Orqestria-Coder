import { describe, expect, it } from 'vitest';
import { defaultDoPolicy, doIdentity, doPolicyDecision, doSettings, parseDoPolicy } from '../../../src/publish/digitalOcean/permissions.ts';
import type { DeploymentTarget } from '../../../src/publish/types.ts';

const target = () => ({ id:'target',projectId:'project',environment:'test',provider:'do_app',configuration:{digitalOcean:{auth:{ref:'secret-one',grantId:'grant'},account:{id:'account',name:'Team'},selection:{appName:'example'},policy:defaultDoPolicy(),policyConfirmed:true,ready:true}} }) as unknown as DeploymentTarget;
describe('DigitalOcean operation permissions',()=>{
  it('defaults every mutation to approval and permits reads',()=>{
    const t=target();expect(doPolicyDecision(t,['do.inspect']).decision).toBe('allow');
    for(const op of ['do.publish','do.create_resources','do.database_changes','do.rollback'])expect(doPolicyDecision(t,[op])).toMatchObject({decision:'ask',ask:[op],requiresBackup:false});
  });
  it('fails closed for unknown operations and malformed or unconfirmed policy',()=>{
    const t=target();expect(doPolicyDecision(t,['do.delete']).decision).toBe('deny');expect(parseDoPolicy({...defaultDoPolicy(),delete:'allow'})).toBeNull();
    const config=t.configuration as {digitalOcean:Record<string,unknown>};config.digitalOcean.policyConfirmed=false;expect(doPolicyDecision(t,['do.publish']).decision).toBe('deny');
  });
  it('invalidates approved identity on policy, selection, account and grant changes, but not secret rotation',()=>{
    const t=target(),initial=doIdentity(t);const settings=doSettings(t);settings.auth!.ref='rotated';t.configuration={digitalOcean:JSON.parse(JSON.stringify(settings))};expect(doIdentity(t)).toBe(initial);
    settings.policy.publish='allow';t.configuration={digitalOcean:JSON.parse(JSON.stringify(settings))};expect(doIdentity(t)).not.toBe(initial);
    settings.policy=defaultDoPolicy();settings.auth!.grantId='different';t.configuration={digitalOcean:JSON.parse(JSON.stringify(settings))};expect(doIdentity(t)).not.toBe(initial);
  });
});
