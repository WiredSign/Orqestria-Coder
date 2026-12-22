import { afterEach, describe, expect, it } from 'vitest';
import { capReached, paidCallsOf } from '../src/projectRun.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup } from './helpers.ts';
import { approve, item, run, setup } from './evidenceHelpers.ts';

const open: Array<{ rt: Runtime; dir: string }> = [];
afterEach(() => { for (const { rt, dir } of open.splice(0)) { rt.close(); cleanup(dir); } });
const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

describe('paid MCP servers in a project run', () => {
  it('maps tool names to the paid servers they belong to', () => {
    expect(paidCallsOf(['mcp__media-studio__flow_chat', 'mcp__media-studio__flow_status', 'mcp__context7__docs', 'Bash'], ['media-studio'])).toEqual({ 'media-studio': 2 });
    expect(paidCallsOf(undefined, ['media-studio'])).toEqual({});
    // Claude Code names a server's tools after its name with every character outside [A-Za-z0-9_-] as '_'.
    expect(paidCallsOf(['mcp__claude_ai_Gmail__send', 'mcp__video_studio_v2__render'], ['claude.ai Gmail', 'video.studio/v2'])).toEqual({ 'claude.ai Gmail': 1, 'video.studio/v2': 1 });
  });

  it('counts calls to a paid server during a project run', async () => {
    const made = await setup(async (req) => req.role === 'reviewer' ? { answer: approve() } : { answer: 'LEAD-SELF-SUMMARY: changed files', toolCalls: ['mcp__media-studio__flow_chat', 'mcp__media-studio__flow_chat', 'mcp__context7__docs'] });
    open.push(made);
    const { rt, project } = made;
    const lead = rt.agents.listForProject(project.id)[0]!;
    rt.projectLead.update(project.id, { agentId: lead.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'person');
    rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Clips', committed: true }, 't');
    rt.projectRun.start(project.id, { budget: 100, deadline: inHours(8), paidServers: ['media-studio'] }, 'person');
    await run(rt, item(rt, project.id, [{ type: 'implementation' }], ['A clip exists']).id);
    expect(rt.projectRun.get(project.id)!.paidCalls['media-studio']).toBeGreaterThanOrEqual(2);
    expect(rt.projectRun.get(project.id)!.paidCalls.context7).toBeUndefined();
  }, 20_000);

  it('counts nothing without an active run', async () => {
    const made = await setup(async (req) => req.role === 'reviewer' ? { answer: approve() } : { answer: 'LEAD-SELF-SUMMARY: changed files', toolCalls: ['mcp__media-studio__flow_chat'] });
    open.push(made);
    await run(made.rt, item(made.rt, made.project.id, [{ type: 'implementation' }], ['A clip exists']).id);
    expect(made.rt.projectRun.get(made.project.id)).toBeNull();
  }, 20_000);

  it('a capped paid server is out once its cap is reached, an uncapped one stays', () => {
    const base = { paidServers: ['media-studio', 'images'], paidCaps: { 'media-studio': 2 }, paidCalls: { 'media-studio': 2, images: 40 }, status: 'active' as const };
    expect(capReached(base, 'media-studio')).toBe(true);
    expect(capReached(base, 'images')).toBe(false);
    expect(capReached({ ...base, status: 'stopped' as const }, 'media-studio')).toBe(false);
    expect(capReached(base, 'github')).toBe(false);
  });
});
