import {DatabaseSync} from 'node:sqlite';
import {describe,it,expect} from 'vitest';
import {StatusSettings} from '../src/projectStatus/settings.ts';
import {monitoringTargetIdentity} from '../src/projectStatus/deployment.ts';
import type {SecretStore} from '../src/secrets.ts';
import type {DeploymentTarget} from '../src/publish/types.ts';
const target=(id='a',projectId='p')=>({id,projectId} as DeploymentTarget);
function setup(){
 const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)');
 const vault=new Map<string,string>();let count=0;
 const secrets={put:(s:string)=>{const ref='secret-'+(++count);vault.set(ref,s);return ref;},get:(ref:string)=>vault.get(ref)??null,delete:(ref:string)=>vault.delete(ref)} as unknown as SecretStore;
 return {db,vault,secrets,settings:new StatusSettings(db,secrets)};
}
describe('monitoring connection ownership',()=>{
 it('stops using a managed endpoint when the target destination changes',()=>{
  const s=setup();const item={...target(),provider:'ssh_docker',environment:'live',configuration:{ssh:{connection:{host:'host-a.example',fingerprint:'a'}}}} as DeploymentTarget;
  const tokenRef=s.secrets.put('t'.repeat(32));item.secretRefs={ORQESTRIA_METRICS_TOKEN:tokenRef};
  const input={endpoint:'https://host-a.example/_orqestria/metrics',expectedRelease:'r',tokenRef,sourceSha:'sha',releaseId:'row',targetIdentity:monitoringTargetIdentity(item),resourceId:null};
  try {
   s.settings.bindDeployment(item,input);expect(s.settings.connection(item)).not.toBeNull();
   const moved={...item,configuration:{ssh:{connection:{host:'host-b.example',fingerprint:'b'}}}} as DeploymentTarget;
   expect(s.settings.connection(moved)).toBeNull();
  }finally{s.db.close();}
 });
 it('does not reuse a managed endpoint after its provider app resource changes',()=>{
  const s=setup(),item={...target(),provider:'do_app',remoteResourceId:'app-a',secretRefs:{}} as DeploymentTarget;
  const tokenRef=s.secrets.put('t'.repeat(32));item.secretRefs.ORQESTRIA_METRICS_TOKEN=tokenRef;
  const input={endpoint:'https://a.example/_orqestria/metrics',expectedRelease:'r',tokenRef,sourceSha:'sha',releaseId:'row',targetIdentity:monitoringTargetIdentity(item),resourceId:'app-a'};
  try{s.settings.bindDeployment(item,input);expect(s.settings.connection(item)).not.toBeNull();expect(s.settings.connection({...item,remoteResourceId:'app-b'})).toBeNull();}finally{s.db.close();}
 });
 it('binds a managed candidate without revealing its token and keeps an explicit pause or disconnect',()=>{
  const s=setup();const token='t'.repeat(32);const tokenRef=s.secrets.put(token);
  const item={...target(),secretRefs:{ORQESTRIA_METRICS_TOKEN:tokenRef}} as DeploymentTarget;
  const input={endpoint:'https://example.com/_orqestria/metrics',expectedRelease:'release-one',tokenRef,sourceSha:'sha',releaseId:'release-row',targetIdentity:monitoringTargetIdentity(item),resourceId:null};
  try {
   s.settings.bindDeployment(item,input);
   expect(s.settings.connection(item)).toEqual({endpoint:input.endpoint,token,expectedRelease:'release-one'});
   expect(s.settings.enabled(item)).toBe(true);
   expect(JSON.stringify(s.db.prepare('SELECT * FROM settings').all())).not.toContain(token);
   s.settings.setEnabled(item,false);s.settings.bindDeployment(item,{...input,expectedRelease:'release-two'});
   expect(s.settings.enabled(item)).toBe(false);
   s.settings.disconnect(item);s.settings.bindDeployment(item,{...input,expectedRelease:'release-three'});
   expect(s.settings.connection(item)).toBeNull();expect(s.secrets.get(tokenRef)).toBe(token);
  } finally {s.db.close();}
 });
 it('persists activation and only secret references, never tokens or endpoint values in settings',()=>{
  const s=setup();s.settings.configure(target(),'https://example.com/metrics','secret-token-123456789012345678901234567890');s.settings.setEnabled(target(),true);
  const restored=new StatusSettings(s.db,s.secrets);
  expect(restored.enabled(target())).toBe(true);expect(restored.projects()).toEqual(['p']);
  expect(restored.connection(target())).toEqual({endpoint:'https://example.com/metrics',token:'secret-token-123456789012345678901234567890'});
  const rows=JSON.stringify(s.db.prepare('SELECT * FROM settings').all());expect(rows).not.toContain('secret-token');expect(rows).not.toContain('example.com');s.db.close();
 });
 it('prevents cross-project access and requires a new token when endpoint changes',()=>{
  const s=setup();s.settings.configure(target(),'https://example.com/metrics','secret-token-123456789012345678901234567890');
  expect(s.settings.connection(target('a','other'))).toBeNull();
  expect(()=>s.settings.configure(target(),'https://other.example/metrics')).toThrow();
  expect(s.settings.connection(target())?.endpoint).toBe('https://example.com/metrics');s.db.close();
 });
 it('disconnect revokes only the monitoring secret, without losing host activation',()=>{
  const s=setup();s.settings.configure(target(),'https://example.com/metrics','secret-token-123456789012345678901234567890');s.settings.setEnabled(target(),true);s.settings.disconnect(target());
  expect(s.settings.connection(target())).toBeNull();expect(s.vault.size).toBe(0);expect(s.settings.enabled(target())).toBe(true);s.db.close();
 });
 it('caps active targets globally at twelve, then allows another after pausing',()=>{
  const s=setup();for(let i=0;i<12;i++)s.settings.setEnabled(target(String(i)),true);
  expect(()=>s.settings.setEnabled(target('extra','other'),true)).toThrow();
  s.settings.setEnabled(target('0'),false);s.settings.setEnabled(target('extra','other'),true);expect(s.settings.projects()).toContain('other');s.db.close();
 });
 it('excludes an archived target from the global cap and scheduler without deleting its saved settings',()=>{
  const s=setup();const available=new Set<string>();
  const settings=new StatusSettings(s.db,s.secrets,(id,projectId)=>available.has(projectId+'/'+id));
  try {
   for(let i=0;i<12;i++){
    const item=target(String(i),i===0?'archived-project':'p');available.add(item.projectId+'/'+item.id);settings.setEnabled(item,true);
   }
   const old=s.db.prepare('SELECT value FROM settings WHERE key = ?').get('projectStatus.target.0');
   available.add('other/extra');expect(()=>settings.setEnabled(target('extra','other'),true)).toThrow();
   available.delete('archived-project/0');
   expect(settings.projects()).not.toContain('archived-project');
   settings.setEnabled(target('extra','other'),true);expect(settings.projects()).toEqual(['p','other']);
   expect(s.db.prepare('SELECT value FROM settings WHERE key = ?').get('projectStatus.target.0')).toEqual(old);
   available.add('other/over-limit');expect(()=>settings.setEnabled(target('over-limit','other'),true)).toThrow();
  } finally {s.db.close();}
 });
});
