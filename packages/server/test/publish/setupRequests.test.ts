import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { m } from '@orqestria/i18n';
import type { Runtime } from '../../src/runtime.ts';
import { DomainError } from '../../src/errors.ts';
import { PublishSetupRequests } from '../../src/publish/setupRequests.ts';
import type { PublishCore } from '../../src/publish/service/core.ts';
import {cleanup,makeRepo,makeRuntime,scratchDir} from '../helpers.ts';
let dir:string,rt:Runtime,projectId:string;
const owner={type:'conversation' as const,id:'conversation-one'};
beforeEach(async()=>{dir=scratchDir();rt=makeRuntime(dir);projectId=(await rt.projects.register({repoPath:await makeRepo(dir)},'user')).id;});
afterEach(async()=>{if(rt){await rt.publish.idle();rt.close();}if(dir)cleanup(dir);});
const propose=(input:unknown)=>rt.publish.setupRequests.propose(projectId,'agent-one',owner,input);
const core=()=>(rt.publish as unknown as {core:PublishCore}).core;
describe('owner-reviewed agent hosting configuration',()=>{
 it.each(['vercel','ssh_docker','sftp','do_app'])('prepares the first %s target without credentials or deployment',async provider=>{
  const request=propose({provider,environment:'test'});
  expect(request.status).toBe('pending');expect(rt.publish.store.targetsOf(projectId)).toHaveLength(0);
  const applied=await rt.publish.setupRequests.apply(projectId,request.id,request.requestHash,'user');
  expect(applied.status).toBe('applied');expect(applied.continueUrl).toBe('#/publish/setup/test');
  const target=rt.publish.store.target(applied.targetId!)!;expect(target.provider).toBe(provider);expect(target.secretRefs).toEqual({});expect(target.remoteResourceId).toBeNull();
  expect(target.wizard.answers).toMatchObject({'hosting.recommend':provider});
  expect(await rt.publish.setupRequests.apply(projectId,request.id,request.requestHash,'user')).toEqual(applied);expect(rt.publish.store.targetsOf(projectId)).toHaveLength(1);
 });
 it('updates the executable Vercel destination before the next direct broker plan',async()=>{
  const target=rt.publish.store.createTarget({projectId,environment:'test',provider:'vercel',state:'ready',configuration:{projectName:'old-site'},remoteResourceId:'old-remote'});
  const request=propose({provider:'vercel',environment:'test',settings:{projectName:'new-site'}});
  expect((await rt.publish.setupRequests.apply(projectId,request.id,request.requestHash,'user')).status).toBe('applied');
  expect(rt.publish.store.target(target.id)).toMatchObject({configuration:{projectName:'new-site'},remoteResourceId:null,state:'draft',wizard:{answers:{'connect.project':'new-site'}}});
 });
 it('configures only reviewed SSH public settings, leaving authentication and policy for owner',async()=>{
  const request=propose({provider:'ssh_docker',environment:'test',settings:{host:'server.example.com',username:'deploy',port:22}});
  const applied=await rt.publish.setupRequests.apply(projectId,request.id,request.requestHash,'user');expect(applied.status).toBe('applied');
  const view=rt.publish.sshSetup(applied.targetId!);expect(view.connection?.host).toBe('server.example.com');expect(view.key).toBeNull();expect(view.stage).toBe('access');
 });
 it.each([
  {provider:'ssh_docker',environment:'test',settings:{host:'server.example.com',username:'root',policy:{publish:'allow'}}},
  {provider:'sftp',environment:'test',settings:{host:'server.example.com',username:'owner',port:22,protocol:'sftp',auth:'password',value:'private-password'}},
  {provider:'do_app',environment:'test',token:'private-api-token'},
  {provider:'vercel',environment:'test',settings:{projectName:'site',approve:true}},
  {provider:'ssh_docker',environment:'test',settings:{host:'user:secret@example.com',username:'root'}},
 ])('rejects credential, policy and arbitrary field injection without an event',input=>{
  const before=rt.events.lastId();expect(()=>propose(input)).toThrow();expect(rt.events.lastId()).toBe(before);
 });
 it('deduplicates an identical proposal in one owner context but not another',()=>{
  const first=propose({provider:'vercel',environment:'test'});expect(propose({provider:'vercel',environment:'test'}).id).toBe(first.id);
  expect(rt.publish.setupRequests.propose(projectId,'agent-two',owner,{provider:'vercel',environment:'test'}).id).not.toBe(first.id);
 });
 it('rejects an agent applying its own request and a mismatched request hash',async()=>{
  const request=propose({provider:'vercel',environment:'test'});
  await expect(rt.publish.setupRequests.apply(projectId,request.id,request.requestHash,'agent:agent-one')).rejects.toMatchObject({code:'forbidden'});
  await expect(rt.publish.setupRequests.apply(projectId,request.id,'a'.repeat(64),'user')).rejects.toThrow();expect(rt.publish.store.targetsOf(projectId)).toHaveLength(0);
 });
 it('rejects requests from another project and stale same-name secret replacement',async()=>{
  const target=rt.publish.store.createTarget({projectId,environment:'test',provider:'vercel',secretRefs:{APP_KEY:'ref-one'}});
  const request=propose({provider:'vercel',environment:'test'});
  rt.publish.store.updateTarget(target.id,{secretRefs:{APP_KEY:'ref-two'}});
  expect(rt.publish.setupRequests.get(projectId,request.id).status).toBe('stale');await expect(rt.publish.setupRequests.apply(projectId,request.id,request.requestHash,'user')).rejects.toThrow();
  const other=(await rt.projects.register({repoPath:await makeRepo(dir,'other')},'user')).id;expect(()=>rt.publish.setupRequests.get(other,request.id)).toThrow();
 });
 it('expires proposals and keeps rejection idempotent',async()=>{
  const request=propose({provider:'vercel',environment:'test'}),c=core(),original=c.now;
  c.now=()=>new Date(Date.parse(request.expiresAt)+1);expect(rt.publish.setupRequests.get(projectId,request.id).status).toBe('expired');await expect(rt.publish.setupRequests.apply(projectId,request.id,request.requestHash,'user')).rejects.toThrow();c.now=original;
  expect(rt.publish.setupRequests.reject(projectId,request.id,request.requestHash,'user').status).toBe('rejected');expect(rt.publish.setupRequests.reject(projectId,request.id,request.requestHash,'user').status).toBe('rejected');
 });
 it('requires explicit plain FTP confirmation in the owner API',async()=>{
  const request=propose({provider:'sftp',environment:'test',settings:{protocol:'ftp',host:'files.example.com',port:21,username:'owner',auth:'password'}});
  await expect(rt.publish.setupRequests.apply(projectId,request.id,request.requestHash,'user')).rejects.toThrow();expect(rt.publish.setupRequests.get(projectId,request.id).status).toBe('pending');
  const view=await rt.publish.setupRequests.apply(projectId,request.id,request.requestHash,'user',{allowPlainFtp:true});expect(view.status).toBe('applied');expect(rt.publish.fileSetup(view.targetId!).connection?.protocol).toBe('ftp');
 });
 it('never retries a partial settings application, including after a service restart',async()=>{
  const action=vi.fn(async()=>{throw new DomainError('conflict',m.srv_publish_agent_failed());});
  const deps={core:core(),sshAction:action,fileAction:action,digitalOceanAction:action};const requests=new PublishSetupRequests(deps);
  const request=requests.propose(projectId,'agent-one',owner,{provider:'ssh_docker',environment:'test',settings:{host:'server.example.com',username:'root'}});
  const result=await requests.apply(projectId,request.id,request.requestHash,'user');expect(result.status).toBe('needs_attention');expect(result.continueUrl).toBe('#/publish/setup/test');
  expect((await new PublishSetupRequests(deps).apply(projectId,request.id,request.requestHash,'user')).status).toBe('needs_attention');expect(action).toHaveBeenCalledTimes(1);
 });
 it('rechecks the approved target under its settings lock before applying',async()=>{
  const target=rt.publish.store.createTarget({projectId,environment:'test',provider:'ssh_docker'});
  let calls=0;const action=async(_id:string,_action:unknown,_actor:string,guard?:()=>void)=>{calls++;rt.publish.store.updateTarget(target.id,{secretRefs:{KEY:'replacement'}});guard?.();};
  const requests=new PublishSetupRequests({core:core(),sshAction:action,fileAction:action,digitalOceanAction:action});
  const request=requests.propose(projectId,'agent-one',owner,{provider:'ssh_docker',environment:'test',settings:{host:'server.example.com',username:'root'}});
  expect((await requests.apply(projectId,request.id,request.requestHash,'user')).status).toBe('needs_attention');expect(calls).toBe(1);expect(rt.publish.sshSetup(target.id).connection).toBeNull();
 });
});
