import { afterEach, expect, it, vi } from 'vitest';
import { extractCatalogInstall } from '../src/chat.ts';
import { CATALOG_MCP_NAME, type CatalogAgentContext } from '../src/catalog/agentMcp.ts';
import { digest } from '../src/catalog/bundle.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { containsDatabase } from '../src/launch/workspace.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const fixtures: Array<{ dir: string; rt: Runtime }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const { dir, rt } of fixtures.splice(0)) {
    await rt.chat.idle(); rt.close();
    if (!await containsDatabase(dir)) cleanup(dir);
  }
});
const request = { previewId: 'd952c824-59ad-470c-ac19-78a845c59135', reason: 'Missing SQL expertise for this task' };
const fence = (value: unknown) => '```orqestria-catalog-install\n' + JSON.stringify(value) + '\n```';

it('extracts exactly one bounded catalog request and rejects extra authority fields or multiple requests', () => {
  expect(extractCatalogInstall('Need an expert.\n' + fence(request))).toEqual({ content: 'Need an expert.', request, invalid: false });
  for (const answer of [fence({ ...request, projectId: 'another-project' }), fence({ ...request, reason: '' }), fence(request) + '\n' + fence(request), '```orqestria-catalog-install\ninvalid\n```']) {
    expect(extractCatalogInstall(answer)).toMatchObject({ request: null, invalid: true });
  }
  expect(extractCatalogInstall('Ordinary reply')).toEqual({ content: 'Ordinary reply', request: null, invalid: false });
});

it.each(['autonomous', 'auto', 'approval'] as const)('processes a primary chat install under %s autonomy without another model call', async autonomy => {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: () => ({ answer: 'This package fits the task.\n' + fence(request) }) });
  const rt = makeRuntime(dir, { dbPath: ':memory:' }, { backend });
  fixtures.push({ dir, rt });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const install = vi.spyOn(rt.catalogAgent, 'installForReply').mockResolvedValue({
    receipt: { id: 'receipt', origin: 'sql-expert', version: '1.0.0', kind: 'agent', root: 'agent', installedAt: new Date().toISOString() },
    agents: [{ id: 'agent', name: 'SQL expert', active: true }],
    skills: [{ id: 'skill', name: 'SQL knowledge', trust: 'untrusted', usable: false, active: true }],
    workflows: [], templateOnly: false, activated: true,
  });
  const sent = await rt.chat.send(project.id, { message: 'Find the missing SQL specialist', provider: 'claude-code', autonomy }, 'test');
  await rt.chat.idle();
  const reply = rt.chat.message(sent.messages[1]!.id);
  expect(reply.status).toBe('done');
  expect(reply.content).not.toContain('```orqestria-catalog-install');
  expect(backend.calls).toHaveLength(1);
  // At Auto and Autonomous the lead adds the specialist itself; at Approval the person decides.
  if (autonomy !== 'approval') {
    expect(install).toHaveBeenCalledWith(project.id, sent.conversation.id, reply.id, request.previewId, request.reason);
    expect(reply.content).toContain('sql-expert');
    expect(reply.content).toContain('SQL knowledge');
    expect(reply.content).toContain('review');
  } else {
    expect(install).not.toHaveBeenCalled();
    expect(reply.content).toContain('approval');
  }
});

it('previews through the real read-only chat capability and installs once after the reply, preserving skill trust', async () => {
  const dir = scratchDir();
  let token = '';
  const backend = new ScriptedBackend({ script: async execution => {
    const definition = execution.mcp?.claude?.definitions[CATALOG_MCP_NAME] as { headers: { Authorization: string } };
    token = definition.headers.Authorization.slice(7);
    const context = rt.catalogAgent.contextFor(token) as CatalogAgentContext;
    expect(context).toMatchObject({ kind: 'chat', primary: true, autonomy: 'autonomous' });
    const preview = await rt.catalogAgent.call(context, 'preview_catalog_package', { slug: 'sql-knowledge', version: '1.0.0' }) as { previewId: string };
    return { answer: 'This knowledge package fits the task.\n' + fence({ previewId: preview.previewId, reason: 'SQL expertise needed for the requested task' }) };
  } });
  const rt = makeRuntime(dir, { dbPath: ':memory:' }, { backend });
  fixtures.push({ dir, rt });
  rt.catalogAgent.listening(34567);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const source = rt.skills.create({ name: 'SQL knowledge', description: 'SQL', body: 'Use query plans to verify SQL performance.' }, 'test');
  const bundle = await rt.catalog.export({ kind: 'skill', id: source.id, package: { id: 'sql-knowledge', version: '1.0.0', name: 'SQL knowledge', description: 'SQL expertise', readme: '', requirements: [] } });
  const bytes = JSON.stringify(bundle);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(url.endsWith('/download') ? bytes : JSON.stringify({ sha256: digest(bytes) }))));
  const sent = await rt.chat.send(project.id, { message: 'Install the SQL knowledge package', provider: 'claude-code', autonomy: 'autonomous' }, 'test');
  await rt.chat.idle();
  const reply = rt.chat.message(sent.messages[1]!.id);
  expect(reply).toMatchObject({ status: 'done' });
  expect(reply.content).toContain('Installed sql-knowledge (1.0.0)');
  const receipts = rt.catalog.library().installations;
  expect(receipts).toHaveLength(1);
  expect(rt.skills.get(receipts[0]!.root)).toMatchObject({ trust: 'untrusted', usable: false });
  expect(rt.skills.activeSkillIds(project.id).has(receipts[0]!.root)).toBe(true);
  expect(backend.calls).toHaveLength(1);
  expect(rt.catalogAgent.contextFor(token)).toBeNull();
});
