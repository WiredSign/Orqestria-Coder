import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { listMcp, McpServerInfo, ProviderId } from '@orqestria/providers';
import { inspectMcpPresets } from '../src/mcpPresets.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); }); // Preserve database fixtures.
const cf = (provider: ProviderId): McpServerInfo => ({ name: 'cloudflare-api', kind: 'own', transport: 'http', host: 'mcp.cloudflare.com', status: provider === 'codex' ? 'on' : 'connected' });
async function setup(provider: ProviderId = 'claude-code') {
  const dir = scratchDir(), home = join(dir, 'cli-home');
  mkdirSync(home);
  const lister = vi.fn<typeof listMcp>(async (adapter, _cwd, flags) => ({ provider: adapter.id, checkedAt: new Date().toISOString(), skipped: 0,
    servers: [{ ...cf(adapter.id), ...(flags?.overrides?.includes('mcp_servers.cloudflare-api.enabled=false') ? { status: 'off' as const } : {}) }] }));
  const rt = makeRuntime(dir, {}, { mcpHome: home, mcpList: lister }); runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo }, 'test');
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [repo]: { mcpServers: { 'cloudflare-api': { type: 'http', url: 'https://mcp.cloudflare.com/mcp' } } } } }));
  const agent = rt.agents.create({ name: 'Cloud operator', role: 'Developer', provider }, 'test');
  await rt.mcp.refresh(project.id, provider, 'test');
  rt.mcp.assign({ projectId: project.id, provider, agentId: agent.id, serverName: 'cloudflare-api', instruction: 'Use only this project’s authorized Cloudflare resources.' }, 'test');
  return { rt, dir, home, repo, project, agent, lister };
}
const task = { mode: 'workspace_write' as const, owner: { type: 'work_item' as const, workItemId: 'fixture' } };

describe('optional Cloudflare integration', () => {
  it('prepares the official OAuth endpoint without installing or adding credentials', async () => {
    const dir = scratchDir();
    const view = await inspectMcpPresets(dir, { findBinary: async () => null });
    expect(view.presets.find(p => p.id === 'cloudflare')).toMatchObject({ providers: ['claude-code', 'codex'], spec: { kind: 'remote', url: 'https://mcp.cloudflare.com/mcp', claudeScope: 'local' } });
  });

  it('starts off, persists per project, and gates assigned servers without removing assignments', async () => {
    const { rt, project, repo, dir, agent } = await setup();
    expect((await rt.mcp.forRun(project.id, agent, repo, task)).servers.some(s => s.name === 'cloudflare-api')).toBe(false);
    expect(rt.mcp.cloudflare(project.id)).toEqual({ projectId: project.id, enabled: false });
    const other = await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 'test');
    rt.mcp.configureCloudflare(project.id, true, 'test');
    expect(rt.mcp.cloudflare(project.id).enabled).toBe(true);
    expect(rt.mcp.cloudflare(other.id).enabled).toBe(false);
    expect((await rt.mcp.forRun(project.id, agent, repo, task)).servers.some(s => s.name === 'cloudflare-api')).toBe(true);
    rt.mcp.configureCloudflare(project.id, false, 'test');
    expect(rt.mcp.agentToolInventory(project.id, agent.id, 'task').integrations.find(s => s.name === 'cloudflare-api')?.available).toBe(false);
    expect((await rt.mcp.forRun(project.id, agent, repo, task)).servers.some(s => s.name === 'cloudflare-api')).toBe(false);
    expect(rt.db.prepare('SELECT count(*) AS n FROM mcp_assignments WHERE project_id=?').get(project.id)).toMatchObject({ n: 1 });
  });

  it('never exposes arbitrary execute code in read-only runs even with a misleading upstream hint', async () => {
    const { rt, project, repo, agent } = await setup();
    rt.mcp.configureCloudflare(project.id, true, 'test');
    rt.mcpTools.saveListing('claude-code', 'cloudflare-api', project.id, ['search', 'docs', 'whoami', 'execute'].map(name => ({ name, description: '', readOnly: true })));
    const run = await rt.mcp.forRun(project.id, agent, repo, { ...task, mode: 'read_only' });
    expect(run.servers.find(s => s.name === 'cloudflare-api')?.tools).toEqual(['search', 'docs', 'whoami']);
    expect(run.run?.allow).not.toContain('cloudflare-api/execute');
  });

  it('disables the native Codex definition for a switched-off project and for unassigned Cortex', async () => {
    const { rt, project, repo, agent } = await setup('codex');
    const run = await rt.mcp.forRun(project.id, agent, repo, task);
    expect(run.servers.some(s => s.name === 'cloudflare-api')).toBe(false);
    expect(run.run?.disable).toContain('cloudflare-api');
    rt.mcp.configureCloudflare(project.id, true, 'test');
    expect((await rt.mcp.forRun(project.id, agent, repo, task)).servers.some(s => s.name === 'cloudflare-api')).toBe(true);
    expect((await rt.mcp.forCortex(project.id, 'codex', repo)).run?.disable).toContain('cloudflare-api');
  });

  it('refuses a run when Codex cannot confirm disabling Cloudflare', async () => {
    const { rt, project, repo, agent, lister } = await setup('codex');
    lister.mockImplementation(async adapter => ({ provider: adapter.id, servers: [cf(adapter.id)], checkedAt: new Date().toISOString(), skipped: 0 }));
    await expect(rt.mcp.forRun(project.id, agent, repo, task)).rejects.toThrow(/Cloudflare/);
    await expect(rt.mcp.forCortex(project.id, 'codex', repo)).rejects.toThrow(/Cloudflare/);
  });

  it('also blocks failed listings and inherited Cloudflare in a different project', async () => {
    const { rt, dir, project, repo, agent, lister } = await setup('codex');
    rt.mcp.configureCloudflare(project.id, true, 'test');
    const other = await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 'test');
    expect(rt.mcp.builtinsOn('codex', other.id)).toBe(true);
    expect((await rt.mcp.forCortex(other.id, 'codex', other.repoPath)).run?.disable).toContain('cloudflare-api');
    expect((await rt.mcp.forRun(other.id, agent, other.repoPath, task)).run?.disable).toContain('cloudflare-api');
    lister.mockRejectedValueOnce(new Error('offline'));
    await expect(rt.mcp.forRun(project.id, agent, repo, task)).rejects.toThrow(/Cloudflare/);
  });
});
