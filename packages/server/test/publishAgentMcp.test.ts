import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { McpService, type McpServiceDeps } from '../src/mcp.ts';
import { KeyedMutex } from '../src/locks.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { PublishRunScope } from '../src/publish/agentAuthority.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, fakeListModels, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir:string,rt:Runtime,projectId:string,repo:string,home:string,agent:Agent;
const scope:PublishRunScope={mode:'read_only',owner:{type:'chat_reply',conversationId:'c',messageId:'r'},publish:{kind:'chat',conversationId:'c',messageId:'r',userMessageId:'u',signal:new AbortController().signal}};
beforeEach(async()=>{ dir=scratchDir();rt=makeRuntime(dir);repo=await makeRepo(dir);home=join(dir,'mcp-home');mkdirSync(home);projectId=(await rt.projects.register({repoPath:repo},'person')).id;agent=rt.agents.create({name:'Publisher',role:'Operations',provider:'claude-code'},'person'); });
afterEach(()=>{rt.close();cleanup(dir);});
function service(list?: McpServiceDeps['list']) {
  const release=vi.fn(),runAccess=vi.fn(()=>({server:{name:'orqestria_publish',builtin:true as const,tools:['hosting_inventory','start_hosting_plan'],instruction:'Scoped hosting'},claude:{type:'http',url:'http://127.0.0.1:4317/api/mcp/publish',headers:{Authorization:'Bearer private-token'}},codex:{define:{orqestria_publish:{url:'http://127.0.0.1:4317/api/mcp/publish',bearerTokenEnvVar:'ORQESTRIA_PUBLISH_RUN_TOKEN',approveTools:['hosting_inventory','start_hosting_plan']}},env:{ORQESTRIA_PUBLISH_RUN_TOKEN:'private-token'}},antigravity:{servers:{orqestria_publish:{definition:{serverUrl:'http://127.0.0.1:4317/api/mcp/publish',headers:{Authorization:'Bearer private-token'}},tools:['hosting_inventory','start_hosting_plan']}}},release,scopedExternalOperations:true as const}));
  const mcp=new McpService({db:rt.db,events:rt.events,projects:rt.projects,agents:rt.agents,locks:new KeyedMutex(),home,providers:new ProviderHealthService({cwd:dir,probeFn:fakeProbe!,listModelsFn:fakeListModels!}),list:list ?? (async adapter=>({provider:adapter.id,servers:[],skipped:0,checkedAt:new Date().toISOString()})),policies:rt.mcpTools,publishAgent:{availableFor:()=>true,runAccess}} as McpServiceDeps);
  return {mcp,release,runAccess};
}
describe('scoped publishing MCP injection',()=>{
  it.each(['claude-code','codex','antigravity'] as const)('discovers hosting before a target exists on %s with private credentials and release',async provider=>{
    const {mcp,release}=service(); const found=await mcp.forRun(projectId,{...agent,provider},repo,scope);
    expect(found.servers.map(s=>s.name)).toEqual(['orqestria_publish']);expect(found.run?.scopedExternalOperations).toBe(true);
    expect(JSON.stringify(found.servers)).not.toContain('private-token');found.release!();expect(release).toHaveBeenCalledOnce();
    if(provider==='antigravity')expect(found.run?.antigravity?.servers?.orqestria_publish?.tools).toEqual(['hosting_inventory','start_hosting_plan']);
  });
  it('narrows assigned Claude servers to explicit read tools before allowing scoped writes',async()=>{
    writeFileSync(join(home,'.claude.json'),JSON.stringify({mcpServers:{external:{command:'fixture'}}}));
    rt.db.prepare('INSERT INTO mcp_snapshots(project_id,provider,servers,checked_at) VALUES (?,?,?,?)').run(projectId,'claude-code',JSON.stringify([{name:'external',kind:'own',transport:'stdio',host:null,status:'connected',inProject:'all',scope:'user'}]),new Date().toISOString());
    rt.db.prepare('INSERT INTO mcp_assignments(id,project_id,provider,server_name,agent_id,instruction,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run('assignment',projectId,'claude-code','external',agent.id,'Read reports','person','now','now');
    rt.mcpTools.saveListing('claude-code','external',null,[{name:'read_report',description:'Read',readOnly:true},{name:'delete_report',description:'Delete',readOnly:false}]);
    const {mcp}=service(); const found=await mcp.forRun(projectId,agent,repo,scope);
    expect(found.run?.allow).toEqual(['external/read_report','orqestria_publish/hosting_inventory','orqestria_publish/start_hosting_plan']);
    expect(mcp.agentToolInventory(projectId,agent.id,'chat').integrations).toEqual([{name:'external',tools:['read_report'],mode:'read_only',available:true}]);
    const task=mcp.agentToolInventory(projectId,agent.id,'task');expect(task.integrations[0]).toMatchObject({mode:'all',tools:null,available:true});
    found.release!();
  });
  it('inventory does not mint capabilities or expose server secrets',()=>{
    const {mcp,runAccess}=service();expect(mcp.agentToolInventory(projectId,agent.id,'chat')).toEqual({agent:{id:agent.id,name:agent.name,provider:agent.provider},integrations:[]});
    expect(runAccess).not.toHaveBeenCalled();expect(mcp.agentToolInventory(projectId,'cortex','chat').integrations).toEqual([]);
    expect(mcp.agentToolInventory(projectId,'cortex','chat','antigravity').agent).toMatchObject({id:'cortex',provider:'antigravity'});
    expect(mcp.agentToolInventory(projectId,agent.id,'chat','antigravity').agent.provider).toBe('claude-code');
  });
  it('refuses a Codex scoped external turn when native tools cannot be enumerated',async()=>{
    const {mcp,release}=service(async()=>{throw new Error('Unavailable native list');});
    await expect(mcp.forRun(projectId,{...agent,provider:'codex'},repo,scope)).rejects.toMatchObject({code:'conflict'});
    expect(release).toHaveBeenCalledOnce();
  });
  it('preserves selected Antigravity credentials but grants only read tools beside the hosting broker',async()=>{
    const config=join(home,'.gemini','config');mkdirSync(config,{recursive:true});
    writeFileSync(join(config,'config.json'),JSON.stringify({userSettings:{globalPermissionGrants:{allow:['mcp(external/*)']}}}));
    writeFileSync(join(config,'mcp_config.json'),JSON.stringify({mcpServers:{external:{serverUrl:'https://example.test/mcp',headers:{Authorization:'Bearer SELECTED-SECRET'}}}}));
    rt.db.prepare('INSERT INTO mcp_snapshots(project_id,provider,servers,checked_at) VALUES (?,?,?,?)').run(projectId,'antigravity',JSON.stringify([{name:'external',kind:'own',transport:'http',host:'example.test',status:'connected',inProject:'all'}]),new Date().toISOString());
    rt.db.prepare('INSERT INTO mcp_assignments(id,project_id,provider,server_name,agent_id,instruction,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run('assignment',projectId,'antigravity','external',agent.id,'Read reports','person','now','now');
    rt.mcpTools.saveListing('antigravity','external',null,[{name:'read_report',description:'Read',readOnly:true},{name:'delete_report',description:'Delete',readOnly:false}]);
    const {mcp}=service();const found=await mcp.forRun(projectId,{...agent,provider:'antigravity'},repo,scope);
    expect(found.run?.antigravity?.servers?.external).toEqual({definition:{serverUrl:'https://example.test/mcp',headers:{Authorization:'Bearer SELECTED-SECRET'}},tools:['read_report']});
    expect(JSON.stringify(found.servers)).not.toContain('SECRET');expect(found.run?.scopedExternalOperations).toBe(true);found.release!();
  });
  it('does not advertise Codex plugin tool subsets that the scoped native run cannot enforce',()=>{
    agent=rt.agents.update(agent.id,{provider:'codex'},'person');
    const cache=join(home,'.codex','plugins','cache','market','reports','1.0.0');mkdirSync(cache,{recursive:true});
    writeFileSync(join(home,'.codex','config.toml'),'[plugins."reports@market"]\nenabled = true\n');
    writeFileSync(join(cache,'.mcp.json'),JSON.stringify({mcpServers:{Reports:{command:'fixture'}}}));
    rt.db.prepare('INSERT INTO mcp_snapshots(project_id,provider,servers,checked_at) VALUES (?,?,?,?)').run(projectId,'codex',JSON.stringify([{name:'Reports',kind:'plugin',transport:'stdio',host:null,status:'on',inProject:'all'}]),new Date().toISOString());
    rt.db.prepare('INSERT INTO mcp_assignments(id,project_id,provider,server_name,agent_id,instruction,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run('assignment',projectId,'codex','Reports',agent.id,'Read reports','person','now','now');
    rt.mcpTools.saveListing('codex','Reports',null,[{name:'read_report',description:'Read',readOnly:true},{name:'delete_report',description:'Delete',readOnly:false}]);
    const {mcp}=service();expect(mcp.agentToolInventory(projectId,agent.id,'chat').integrations).toEqual([{name:'Reports',tools:[],mode:'read_only',available:false}]);
  });
});
