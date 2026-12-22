import { afterEach, describe, expect, it, vi } from 'vitest';
import { integrationName, MCP_PAGES, mcpTileSummary, renderIntegrationsPage } from '../app/integrations';
import { renderDiff, renderKnowledgePage } from '../app/knowledge';
import { renderSkillsPage, scopeText } from '../app/skills';
import { ApiError, type McpAssignInput, type McpAssignment, type McpServerRow, type McpSnapshot, type OrqestriaClient, type KnowledgeDocument, type ServerAgent, type ServerCard, type SkillInfo } from '../src/client/api';
import { EventMapper, toBoardCard } from '../src/client/mapping';
import { en } from '../src/i18n';
import { renderCard } from '../src/render/card';

const tick = () => new Promise((r) => setTimeout(r, 0));

const doc = (over: Partial<KnowledgeDocument> = {}): KnowledgeDocument => ({
  id: 'd1', projectId: 'p1', canonicalKey: 'spec:w1', docType: 'spec', title: 'Specification: Login', status: 'approved', currentVersion: 2,
  humanProtected: false, workItemId: 'w1', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), pendingProposals: 0, staleWorkItems: 0, ...over,
});

describe('Knowledge Base page', () => {
  it('lists documents with ContentTrail badges and highlights search matches without HTML injection', async () => {
    vi.useFakeTimers();
    const client = {
      knowledge: async () => [doc({ humanProtected: true, pendingProposals: 1 }), doc({ id: 'd2', docType: 'adr', title: '<img src=x onerror=alert(1)>', staleWorkItems: 2 })],
      searchKnowledge: async (_p: string, q: string) => [{ document: doc(), score: -1, snippet: `the [[${q}]] flow <b>bold</b>` }],
    } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderKnowledgePage(root, { client, projectId: 'p1', openWorkItem: () => undefined, openConversation: () => undefined, openAgent: () => undefined });
    const rows = [...root.querySelectorAll('.kb-row')];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('Edited by a person');
    expect(rows[0]!.textContent).toContain('1 proposal');
    expect(rows[1]!.querySelector('.kb-icon--adr')).not.toBeNull();
    expect(rows[1]!.textContent).toContain('2 stale work items');
    expect(root.querySelector('img')).toBeNull();

    const search = root.querySelector('input[type="search"]') as HTMLInputElement;
    search.value = 'login';
    search.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(300);
    vi.useRealTimers();
    await tick();
    expect(root.querySelector('mark')?.textContent).toBe('login');
    expect(root.querySelector('.kb-desc b')).toBeNull();
    expect(root.querySelector('.kb-desc')!.textContent).toContain('<b>bold</b>');
  });

  it('opens a document: edits with the expected version, proposals with a diff, accept', async () => {
    const calls: unknown[] = [];
    const detail = {
      document: doc({ humanProtected: true }),
      revisions: [
        { id: 'r2', version: 2, content: '## Login\n\nnew **text**', contentHash: 'b'.repeat(64), provenance: { source: 'human', editedBy: 'gabor' }, createdAt: new Date().toISOString() },
        { id: 'r1', version: 1, content: 'old text', contentHash: 'a'.repeat(64), provenance: { phase: 'specification', reviews: 'Maya: approved', commitSha: 'abc123def456' }, createdAt: new Date().toISOString() },
      ],
      proposals: [{ id: 'pr1', baseVersion: 2, content: 'agent text', provenance: { phase: 'documentation' }, state: 'pending', decidedBy: null, createdAt: new Date().toISOString() }],
    };
    const client = {
      knowledge: async () => [doc()],
      document: async () => detail,
      documentDiff: async () => ({ added: 1, removed: 1, truncated: false, hunks: [{ oldStart: 1, newStart: 1, lines: [{ op: '-', text: 'new text' }, { op: '+', text: 'agent text' }] }] }),
      editDocument: async (...args: unknown[]) => calls.push(['edit', ...args]),
      decideProposal: async (...args: unknown[]) => calls.push(['decide', ...args]),
    } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderKnowledgePage(root, { client, projectId: 'p2', openWorkItem: () => undefined, openConversation: () => undefined, openAgent: () => undefined });
    (root.querySelector('.kb-row') as HTMLElement).click();
    await tick();
    await tick();
    expect(root.querySelector('.kb-doc__header h2')!.textContent).toBe('Specification: Login');
    expect(root.querySelector('.kb-alert')!.textContent).toContain('cannot overwrite it');
    expect(root.querySelector('.kb-provenance')!.textContent).toContain('Edited by');

    // The text reads as rendered markdown, never as markup.
    expect(root.querySelector('.kb-doc__text h2')!.textContent).toBe('Login');
    expect(root.querySelector('.kb-doc__text strong')!.textContent).toBe('text');

    const button = (label: string) => [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!;
    button('Edit').click();
    expect(root.querySelector('.kb-doc .rich-editor .ql-toolbar')).not.toBeNull();
    button('Save as a new version').click(); // untouched: nothing to save
    await tick();
    await tick();
    expect(calls).toEqual([]);

    button('Edit').click();
    button('Markdown').click();
    const source = root.querySelector('.rich-editor__source') as HTMLTextAreaElement;
    expect(source.value).toBe('## Login\n\nnew **text**');
    source.value = 'my text';
    source.dispatchEvent(new Event('input'));
    button('Save as a new version').click();
    await tick();
    expect(calls[0]).toEqual(['edit', 'd1', { content: 'my text', expectedVersion: 2 }]);

    await renderKnowledgePage(root, { client, projectId: 'p2', openWorkItem: () => undefined, openConversation: () => undefined, openAgent: () => undefined });
    await tick();
    const proposalsTab = [...root.querySelectorAll('.cai-tab')].find((t) => t.textContent === 'Proposals (1)') as HTMLElement;
    proposalsTab.click();
    await tick();
    await tick();
    expect(root.querySelector('.diff__add')!.textContent).toBe('+agent text\n');
    [...root.querySelectorAll('button')].find((b) => b.textContent?.includes('Accept as new version'))!.click();
    await tick();
    expect(calls[1]).toEqual(['decide', 'pr1', 'accept']);
  });

  it('shows the screenshots of an implementation note, full size on a click', async () => {
    const note = '## Screenshots\n\n### Settings (`/settings`)\n\n![Settings, desktop](attachment:a1) ![Settings, phone](attachment:a2)';
    const detail = {
      document: doc({ docType: 'impl_note', title: 'Implementation note: Settings' }),
      revisions: [{ id: 'r1', version: 1, content: note, contentHash: 'a'.repeat(64), provenance: { phase: 'documentation' }, createdAt: new Date().toISOString() }],
      proposals: [],
    };
    const client = {
      knowledge: async () => [doc()],
      document: async () => detail,
      attachmentUrl: async (id: string) => `blob:${id}`,
      attachment: async (id: string) => ({ id, projectId: 'p1', name: `${id}.png`, mime: 'image/png', size: 2048, kind: 'image', textChars: 0, createdBy: 'orchestrator', createdAt: '' }),
    } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    document.body.appendChild(root);
    await renderKnowledgePage(root, { client, projectId: 'p3', openWorkItem: () => undefined, openConversation: () => undefined, openAgent: () => undefined });
    (root.querySelector('.kb-row') as HTMLElement).click();
    await tick();
    await tick();
    const images = [...root.querySelectorAll('.kb-doc__text .kb-doc__image')];
    expect(images.map((b) => b.getAttribute('aria-label'))).toEqual(['Show Settings, desktop full size', 'Show Settings, phone full size']);
    expect((images[0]!.querySelector('img') as HTMLImageElement).src).toBe('blob:a1');
    (images[1] as HTMLButtonElement).click();
    await tick();
    expect(document.querySelector('dialog.cai-lightbox .cai-lightbox__name')!.textContent).toBe('a2.png');
    document.querySelectorAll('dialog').forEach((d) => d.remove());
    root.remove();
  });

  describe('Developments', () => {
    const detail = {
      document: doc(),
      revisions: [{ id: 'r1', version: 3, content: 'Login flow', contentHash: 'a'.repeat(64), provenance: { phase: 'specification' }, createdAt: new Date().toISOString() }],
      proposals: [],
    };
    async function openDocument(documentDevelopments: OrqestriaClient['documentDevelopments'], projectId: string) {
      const client = { knowledge: async () => [doc()], document: async () => detail, documentDevelopments: vi.fn(documentDevelopments) } as unknown as OrqestriaClient;
      const root = document.createElement('div');
      await renderKnowledgePage(root, { client, projectId, openWorkItem: () => undefined, openConversation: () => undefined, openAgent: () => undefined });
      (root.querySelector('.kb-row') as HTMLElement).click();
      await tick();
      await tick();
      return { root, client, section: root.querySelector<HTMLElement>('.kb-developments')! };
    }

    it('lists the developments that wrote the document and those built on it, each a link to the Git page', async () => {
      const { client, section } = await openDocument(async () => ({
        wrote: [{ workItemId: 'w1', title: 'Login', parentTitle: 'Accounts', state: 'done' }],
        usedBy: [
          { workItemId: 'w2', title: 'Sessions', parentTitle: null, state: 'running', version: 2, stale: true },
          { workItemId: 'w/3', title: 'Logout', parentTitle: null, state: 'done', version: 3, stale: false },
        ],
      }), 'p4');
      expect(client.documentDevelopments).toHaveBeenCalledWith('d1');
      expect(section.querySelector('.kb-section-title')!.textContent).toBe('Developments');
      expect([...section.querySelectorAll('.kb-subsection-title')].map((t) => t.textContent)).toEqual(['Wrote or updated', 'Built on']);
      const links = [...section.querySelectorAll('a')];
      expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
        ['Accounts › Login', '#/git/item/w1'],
        ['Sessions', '#/git/item/w2'],
        ['Logout', '#/git/item/w%2F3'],
      ]);
      expect(links[0]!.title).toBe('Open on the Git page');
      expect([...section.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Accounts › Login', 'Sessionsv2, now stale', 'Logoutv3']);
      expect(section.querySelector('.kb-developments__version.is-stale')!.textContent).toBe('v2, now stale');
    });

    it('says when no development wrote or built on the document, and when they could not be read', async () => {
      const none = await openDocument(async () => ({ wrote: [], usedBy: [] }), 'p5');
      expect(none.section.querySelectorAll('.kb-subsection-title')).toHaveLength(0);
      expect(none.section.textContent).toContain('No development has written or built on this document yet.');
      const failed = await openDocument(async () => { throw new ApiError(500, 'internal', 'down', null); }, 'p6');
      expect(failed.section.textContent).toContain('The developments could not be loaded.');
      // The document itself still shows.
      expect(failed.root.querySelector('.kb-doc__text')!.textContent).toContain('Login flow');
    });
  });

  it('renders line diffs with hunk headers', () => {
    const el = renderDiff({ added: 1, removed: 0, truncated: false, hunks: [{ oldStart: 3, newStart: 3, lines: [{ op: ' ', text: 'a' }, { op: '+', text: 'b' }] }] });
    expect(el.textContent).toContain('@@ -3 +3 @@');
    expect(el.querySelectorAll('.diff__add')).toHaveLength(1);
  });
});

describe('Skills page', () => {
  const skill = (over: Partial<SkillInfo> = {}): SkillInfo => ({
    id: 's1', name: 'release-notes', description: 'Write release notes', source: 'discovered', origin: 'shared', originPath: '/h/.agents/skills/release-notes/SKILL.md',
    projectId: null, version: '1.2.0+37450ced3b6ac5e0471f54b7', contentHash: 'c'.repeat(64), executable: ['scripts/collect.sh'], trust: 'untrusted', status: 'available', usable: false,
    reviewedBy: null, reviewedAt: null, updatedAt: new Date().toISOString(), duplicates: [], assignments: [], ...over,
  });

  it('shows trust state, executables and the native-skill limits; trusting an executable skill needs confirmation', async () => {
    const trust = vi.fn(async () => skill());
    const client = {
      skills: async () => [skill(), skill({ id: 's2', name: 'api-design', origin: 'manual', executable: [], trust: 'trusted', usable: true, assignments: [{ id: 'a1', skillId: 's2', agentId: 'ag1', phase: 'implementation', projectId: null, mode: 'mandatory' }] })],
      skill: async () => ({ ...skill(), body: '# release-notes' }),
      skillSources: async () => ({ sources: [], configuredPaths: [], nativeSkillControl: { 'claude-code': { off: true, how: '--safe-mode' }, antigravity: { off: false, how: 'agy has no switch' } } }),
      team: async () => [{ id: 'ag1', name: 'Leo' }],
      setSkillTrust: trust,
    } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderSkillsPage(root, { client, projectId: 'p1' });
    expect(root.textContent).toContain('agy has no switch');
    expect(root.textContent).toContain('1 wait for review');
    const rows = [...root.querySelectorAll('.kb-row')];
    expect(rows.map((r) => r.querySelector('.kb-title')!.textContent)).toEqual(['release-notes', 'api-design']);
    const version=rows[0]!.querySelector('.kb-meta__value')!;
    expect(version.textContent).toBe('1.2.0');expect(version.getAttribute('title')).toBe('1.2.0+37450ced3b6ac5e0471f54b7');
    expect(rows[0]!.textContent).toContain('Needs review');
    expect(rows[0]!.textContent).toContain('Ships 1 executable file');
    expect(rows[1]!.textContent).toContain('Trusted');
    expect(rows[1]!.textContent).toContain('Mandatory');

    (rows[0] as HTMLElement).click();
    await tick();
    expect(root.querySelector('.skill-detail')!.textContent).toContain('1.2.0+37450ced3b6ac5e0471f54b7');
    const confirmSpy = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal('confirm', confirmSpy);
    const trustButton = () => [...root.querySelectorAll('button')].find((b) => b.textContent?.includes('Trust this version'))!;
    trustButton().click();
    await tick();
    expect(trust).not.toHaveBeenCalled();
    trustButton().click();
    await tick();
    expect(trust).toHaveBeenCalledWith('s1', 'trusted', true);
    expect(confirmSpy.mock.calls[0]![0]).toContain('scripts/collect.sh');
    vi.unstubAllGlobals();
  });

  it('describes rule scopes', () => {
    expect(scopeText({ id: 'a', skillId: 's', agentId: 'ag1', phase: 'fix', projectId: 'p1', mode: 'disabled' }, [{ id: 'ag1', name: 'Leo' }] as never, 'p1')).toBe('Disabled for Leo, Fix, this project');
    expect(scopeText({ id: 'a', skillId: 's', agentId: null, phase: null, projectId: null, mode: 'dynamic' }, [], null)).toBe('Dynamic for every agent, every phase, every project');
  });
});

describe('Integrations page', () => {
  // The MCP tiles: a CLI's last list, the assignments, and the team that names the agents.
  type CliId = McpSnapshot['provider'];
  const tileNamed = (root: ParentNode, name: string) => root.querySelector<HTMLElement>(`.int-tile[aria-label="${name}"]`)!;
  const server = (name: string, status: McpServerRow['status']): McpServerRow => ({ name, kind: 'own', transport: 'stdio', host: null, status, inProject: 'all' });
  const servers = (spec: Array<[McpServerRow['status'], number]>) => spec.flatMap(([status, n]) => Array.from({ length: n }, (_, i) => server(`${status}-${i}`, status)));
  const snap = (provider: CliId, over: Partial<McpSnapshot> = {}): McpSnapshot => ({ provider, cli: 'ok', checkedAt: new Date().toISOString(), servers: [], error: null, ...over });
  const claudeSnap = snap('claude-code', { servers: servers([['connected', 16], ['needs_sign_in', 10], ['failed', 2], ['not_configured', 2]]) });
  const codexSnap = snap('codex', { servers: servers([['on', 9], ['on_signed_in', 2], ['needs_sign_in', 1], ['off', 2]]) });
  const maya = { id: 'maya', name: 'Maya', provider: 'codex' } as ServerAgent;
  const cleo = { id: 'cleo', name: 'Cleo', provider: 'codex' } as ServerAgent;
  const assignment = (agentId: string, over: Partial<McpAssignment> = {}): McpAssignment => ({
    id: `a-${agentId}`, projectId: 'p1', provider: 'codex', serverName: 'freshdesk', agentId, instruction: 'Read tickets', createdBy: 'person', createdAt: '', updatedAt: '', ...over,
  });
  const mayaFreshdesk = assignment('maya');
  const mcpClient = (snapshots: Partial<Record<CliId, McpSnapshot>>, assignments: McpAssignment[] = [], team: ServerAgent[] = []) => ({
    mcp: async () => ({ snapshots: { 'claude-code': snap('claude-code'), codex: snap('codex'), antigravity: snap('antigravity'), ...snapshots }, assignments }),
    team: async () => team,
  });
  /** Stubs for a test of the Sentry tile alone: every CLI is listed already, so nothing is refreshed. */
  const quietMcp = mcpClient({});
  /** Context7 on and set up everywhere, and Images on with Codex ready: their tiles follow Sentry's, and nothing is asked again in the background. */
  const context7Ready = {
    context7: async () => ({ enabled: true, providers: { 'claude-code': true, codex: true, antigravity: true }, hasApiKey: false, antigravity: { state: 'ready' } }),
    saveContext7: vi.fn(),
    images: async () => ({ enabled: true, state: 'ready' }),
    saveImages: vi.fn(),
  };

  it('shows a read-only tile per CLI next to Sentry, with counts, agents and a Details link', async () => {
    const client = {
      sentry: async () => ({ integration: null, issues: [] }),
      ...mcpClient({ 'claude-code': claudeSnap, codex: codexSnap, antigravity: { ...snap('antigravity'), cli: 'not_signed_in' } }, [mayaFreshdesk], [maya]),
      ...context7Ready,
    } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderIntegrationsPage(root, { client, projectId: 'p1', openWorkItem: () => undefined });
    const tiles = [...root.querySelectorAll('.int-tile')];
    const claude = tileNamed(root, 'Claude Code');
    const codex = tileNamed(root, 'Codex');
    const antigravity = tileNamed(root, 'Antigravity');
    expect(tiles.map((t) => t.querySelector('h3')!.textContent)).toEqual(['Sentry', 'Context7', 'DBHub', 'Cloudflare', 'Images', 'Gemini', 'Flow', 'Flow Music', 'Claude Code', 'Codex', 'Antigravity', 'Add MCP server']);
    expect(claude.textContent).toContain('Read-only');
    expect(claude.textContent).toContain('Your own MCP servers that Claude Code loads.');
    expect(claude.textContent).not.toContain('connectors');
    expect(claude.textContent).toContain('10 need sign-in');
    expect(claude.textContent).toContain('16 of 30 connected · 2 failed');
    expect(claude.textContent).toContain('No agent assigned');
    expect(claude.textContent).toMatch(/Checked \d+ s ago/);
    expect(codex.textContent).toContain('1 needs sign-in');
    expect(codex.textContent).toContain('11 of 14 on');
    expect(codex.textContent).toContain('Maya');
    expect(codex.textContent).not.toContain('No agent assigned');
    expect(antigravity.classList.contains('is-inactive')).toBe(true);
    expect(antigravity.textContent).toContain('Not signed in');
    expect(antigravity.textContent).toContain('Sign in to Antigravity to see its servers.');
    expect(antigravity.textContent).not.toContain('Checked');
    expect(codex.querySelector('a.int-tile__configure')!.getAttribute('href')).toBe('#/integrations/mcp-codex');
    expect(codex.querySelector('a.int-tile__configure')!.textContent).toBe('Details ›');
    expect(claude.querySelector('input[role="switch"]')).toBeNull();
    expect(tileNamed(root, 'Sentry').querySelector('input[role="switch"]')).not.toBeNull();
    // Context7 has a switch like Sentry's, and a "7" for a logo.
    expect(tileNamed(root, 'Context7').querySelector('input[role="switch"]')).not.toBeNull();
    expect(tileNamed(root, 'Context7').querySelector('.int-tile__logo')!.textContent).toBe('7');
    // Images has one too, and an image for a logo.
    expect(tileNamed(root, 'Images').querySelector('input[role="switch"]')).not.toBeNull();
    expect(tileNamed(root, 'Images').querySelector('.int-tile__logo i.bx-image')).not.toBeNull();
    // Each CLI's own mark, not a letter: Claude's starburst, Codex's prompt cloud, Antigravity's arch
    const marks = [claude, codex, antigravity].map((t) => t.querySelector('.int-tile__logo svg path')!.getAttribute('d')!);
    expect(marks[0]).toMatch(/^m4\.7144 15\.9555 /);
    expect(marks[1]).toMatch(/^M8\.086\.457/);
    expect(marks[2]).toMatch(/^M21\.751 22\.607/);
    expect([claude, codex, antigravity].map((t) => t.querySelector('.int-tile__logo')!.textContent)).toEqual(['', '', '']);
    expect(codex.querySelector('.int-tile__logo svg')!.getAttribute('fill-rule')).toBe('evenodd');
    expect(root.querySelector('.page-lead')!.textContent).toBe('Services and agent tools this project is connected to. Switch an integration on or off here; Configure and Details open its settings.');
  });

  it('names every agent assigned on a CLI once, in the order they were first assigned, and skips agents no longer in the team', async () => {
    const client = {
      sentry: async () => ({ integration: null, issues: [] }),
      ...mcpClient({ codex: codexSnap }, [assignment('cleo'), assignment('maya'), assignment('cleo', { id: 'again', serverName: 'github' }), assignment('gone')], [maya, cleo]),
    } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderIntegrationsPage(root, { client, projectId: 'p1', openWorkItem: () => undefined });
    expect(tileNamed(root, 'Codex').querySelector('.bx-bot')!.parentElement!.textContent).toBe('Cleo, Maya');
    expect(tileNamed(root, 'Codex').textContent).not.toContain('gone');
  });

  it('refreshes each never-checked CLI once on the first visit, one after another, and shows the result', async () => {
    const refreshed: Array<[string, string]> = [];
    const answers = new Map<CliId, (s: McpSnapshot) => void>();
    const refreshMcp = vi.fn((projectId: string, provider: CliId) => {
      refreshed.push([projectId, provider]);
      return new Promise<McpSnapshot>((resolve) => answers.set(provider, resolve));
    });
    const client = {
      sentry: async () => ({ integration: null, issues: [] }),
      refreshMcp,
      ...mcpClient({ 'claude-code': snap('claude-code', { checkedAt: null }), codex: snap('codex', { checkedAt: null }), antigravity: snap('antigravity', { checkedAt: null, cli: 'not_installed' }) }),
    } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderIntegrationsPage(root, { client, projectId: 'p1', openWorkItem: () => undefined });
    expect(tileNamed(root, 'Claude Code').textContent).toContain('Not checked yet');
    expect(tileNamed(root, 'Claude Code').textContent).not.toContain('All connected');
    expect(tileNamed(root, 'Antigravity').textContent).toContain('Not installed');

    await tick();
    expect(refreshed).toEqual([['p1', 'claude-code']]);
    answers.get('claude-code')!(claudeSnap);
    await tick();
    expect(tileNamed(root, 'Claude Code').textContent).toContain('16 of 30 connected · 2 failed');
    expect(refreshed).toEqual([['p1', 'claude-code'], ['p1', 'codex']]);
    expect(tileNamed(root, 'Codex').textContent).toContain('Not checked yet');
    answers.get('codex')!(codexSnap);
    await tick();
    expect(tileNamed(root, 'Codex').textContent).toContain('11 of 14 on');
    expect(refreshMcp).toHaveBeenCalledTimes(2);
    expect(root.querySelectorAll('.int-tile')).toHaveLength(10);
  });

  it('keeps going with the next CLI when one refresh fails, and leaves that tile as it was', async () => {
    const refreshMcp = vi.fn(async (_p: string, provider: CliId) => {
      if (provider === 'claude-code') throw new ApiError(500, 'internal', 'Claude Code did not answer', undefined);
      return codexSnap;
    });
    const client = {
      sentry: async () => ({ integration: null, issues: [] }),
      refreshMcp,
      ...mcpClient({ 'claude-code': snap('claude-code', { checkedAt: null }), codex: snap('codex', { checkedAt: null }) }),
    } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderIntegrationsPage(root, { client, projectId: 'p1', openWorkItem: () => undefined });
    await tick();
    await tick();
    expect(refreshMcp.mock.calls.map((c) => c[1])).toEqual(['claude-code', 'codex']);
    expect(tileNamed(root, 'Claude Code').textContent).toContain('Not checked yet');
    expect(tileNamed(root, 'Codex').textContent).toContain('11 of 14 on');
  });

  it('stops refreshing the other CLIs once the page has been replaced', async () => {
    const answers = new Map<CliId, (s: McpSnapshot) => void>();
    const refreshMcp = vi.fn((_p: string, provider: CliId) => new Promise<McpSnapshot>((resolve) => answers.set(provider, resolve)));
    const client = {
      sentry: async () => ({ integration: null, issues: [] }),
      refreshMcp,
      ...mcpClient({ 'claude-code': snap('claude-code', { checkedAt: null }), codex: snap('codex', { checkedAt: null }) }),
    } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderIntegrationsPage(root, { client, projectId: 'p1', openWorkItem: () => undefined });
    await tick();
    expect(refreshMcp.mock.calls.map((c) => c[1])).toEqual(['claude-code']);

    // Another page takes the root while Claude Code is still being listed; its answer must not start Codex's listing.
    root.replaceChildren(document.createElement('p'));
    answers.get('claude-code')!(claudeSnap);
    await tick();
    await tick();
    expect(refreshMcp).toHaveBeenCalledTimes(1);
    expect(root.querySelector('.int-tile')).toBeNull();
    expect(root.children).toHaveLength(1);
  });

  it('still shows the Sentry tile when the MCP calls fail, as a runtime without them answers 404', async () => {
    const client = {
      sentry: async () => ({ integration: null, issues: [] }),
      mcp: async () => { throw new ApiError(404, 'not_found', 'No route GET /api/projects/p1/mcp', undefined); },
      team: async () => { throw new ApiError(404, 'not_found', 'No route', undefined); },
      refreshMcp: vi.fn(),
    } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderIntegrationsPage(root, { client, projectId: 'p1', openWorkItem: () => undefined });
    await tick();
    const tiles = [...root.querySelectorAll('.int-tile')];
    expect(tiles.map((t) => t.querySelector('h3')!.textContent)).toEqual(['Sentry', 'DBHub', 'Cloudflare', 'Gemini', 'Flow', 'Flow Music']);
    expect(tiles[0]!.textContent).toContain('Not set up');
    expect(root.querySelector('.page-lead')).not.toBeNull();
    expect(client.refreshMcp).not.toHaveBeenCalled();
  });

  it('still shows the Sentry tile when a client has no MCP calls at all', async () => {
    const client = { sentry: async () => ({ integration: null, issues: [] }) } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderIntegrationsPage(root, { client, projectId: 'p1', openWorkItem: () => undefined });
    expect([...root.querySelectorAll('.int-tile h3')].map((t) => t.textContent)).toEqual(['Sentry', 'DBHub', 'Cloudflare', 'Gemini', 'Flow', 'Flow Music']);
  });

  it('shows the CLI tiles without agent names when only the team cannot be loaded', async () => {
    const client = {
      sentry: async () => ({ integration: null, issues: [] }),
      mcp: async () => ({ snapshots: { 'claude-code': claudeSnap, codex: codexSnap, antigravity: snap('antigravity') }, assignments: [mayaFreshdesk] }),
      team: async () => { throw new ApiError(500, 'internal', 'Disk full', undefined); },
      ...context7Ready,
    } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderIntegrationsPage(root, { client, projectId: 'p1', openWorkItem: () => undefined });
    const tiles = [...root.querySelectorAll('.int-tile')];
    expect(tiles.map((t) => t.querySelector('h3')!.textContent)).toEqual(['Sentry', 'Context7', 'DBHub', 'Cloudflare', 'Images', 'Gemini', 'Flow', 'Flow Music', 'Claude Code', 'Codex', 'Antigravity', 'Add MCP server']);
    expect(tileNamed(root, 'Codex').textContent).toContain('11 of 14 on');
  });

  it('shows the error of Sentry as before when Sentry itself fails', async () => {
    const client = { sentry: async () => { throw new ApiError(500, 'internal', 'Disk full', undefined); }, ...quietMcp } as unknown as OrqestriaClient;
    await expect(renderIntegrationsPage(document.createElement('div'), { client, projectId: 'p1', openWorkItem: () => undefined })).rejects.toThrow('Disk full');
  });

  it('never shows stored credentials and sends only the fields that were typed', async () => {
    const configure = vi.fn(async () => ({}));
    const client = {
      sentry: async () => ({
        integration: { projectId: 'p1', baseUrl: 'https://sentry.io', organization: 'acme', project: 'app', mode: 'auto_investigate', environments: ['production'], minLevel: 'error', enabled: true, hasWebhookSecret: true, hasApiToken: false, webhookPath: '/hooks/sentry/p1', lastReconciledAt: null },
        issues: [{ id: 'i1', sentryIssueId: '42', shortId: 'APP-7', title: 'TypeError', culprit: 'src/a.ts', level: 'error', status: 'unresolved', lastSeen: new Date().toISOString(), eventCount: 12, userCount: 3, permalink: 'https://sentry.io/i/42', release: null, workItemId: 'w9', recurrences: 1, suspectCommits: [] }],
      }),
      configureSentry: configure,
    } as unknown as OrqestriaClient;
    const opened: string[] = [];
    const root = document.createElement('div');
    await renderIntegrationsPage(root, { client, projectId: 'p1', openWorkItem: (id) => opened.push(id), integration: 'sentry' });
    const passwords = [...root.querySelectorAll('input[type="password"]')] as HTMLInputElement[];
    expect(passwords.map((p) => p.value)).toEqual(['', '']);
    expect(passwords[1]!.placeholder).toContain('set');
    expect(root.textContent).toContain('/hooks/sentry/p1');
    expect((root.querySelector('input[value="auto_investigate"]') as HTMLInputElement).checked).toBe(true);
    expect(root.textContent).toContain('recurred 1×');
    (root.querySelectorAll('.kb-row')[0] as HTMLElement).click();
    expect(opened).toEqual(['w9']);

    (root.querySelector('input[value="auto_fix"]') as HTMLInputElement).checked = true;
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    expect(configure).toHaveBeenCalledWith('p1', { organization: 'acme', project: 'app', baseUrl: 'https://sentry.io', environments: ['production'], minLevel: 'error', dailyRunLimit: null, mode: 'auto_fix' });
  });

  const sentryOptions = () => vi.fn(async (_p: string, input: { organization?: string; project?: string }) => (
    !input.organization ? { organizations: [{ slug: 'acme', name: 'Acme' }] }
      : !input.project ? { projects: [{ slug: 'app', name: 'App' }, { slug: 'web', name: 'Web' }], suggestedProject: 'web' }
        : { environments: ['production', 'staging'] }));

  it('lets a new connection be picked from lists loaded with the typed token, with defaults filled in', async () => {
    const configure = vi.fn(async () => ({}));
    const options = sentryOptions();
    const client = { sentry: async () => ({ integration: null, issues: [] }), sentryOptions: options, configureSentry: configure } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderIntegrationsPage(root, { client, projectId: 'p1', openWorkItem: () => undefined, integration: 'sentry' });
    const form = root.querySelector('form')!;
    const step2 = root.querySelector('.int-step2') as HTMLElement;
    expect(step2.hidden).toBe(true);

    const tokenLink = root.querySelector('.int-token a') as HTMLAnchorElement;
    expect(tokenLink.getAttribute('href')).toBe('https://sentry.io/settings/account/api/auth-tokens/new-token/');
    const token = root.querySelector('input[type="password"]') as HTMLInputElement;
    token.value = ' sntryu_typed ';
    token.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await tick();
    const base = { baseUrl: 'https://sentry.io', apiToken: 'sntryu_typed' };
    expect(options.mock.calls.map((c) => c[1])).toEqual([base, { ...base, organization: 'acme' }, { ...base, organization: 'acme', project: 'web' }]);
    const [org, project] = [...root.querySelectorAll('select')];
    expect(step2.hidden).toBe(false);
    expect([org!.value, project!.value]).toEqual(['acme', 'web']);
    expect(tokenLink.getAttribute('href')).toBe('https://acme.sentry.io/settings/account/api/auth-tokens/new-token/');
    expect(root.querySelector('.wh-open')!.getAttribute('href')).toBe('https://acme.sentry.io/settings/developer-settings/new-internal/');
    const baseUrl = root.querySelector('input[type="url"]') as HTMLInputElement;
    baseUrl.value = 'https://sentry.example.com/';
    baseUrl.dispatchEvent(new Event('input'));
    expect(root.querySelector('.wh-open')!.getAttribute('href')).toBe('https://sentry.example.com/settings/acme/developer-settings/new-internal/');
    baseUrl.value = 'https://sentry.io';
    baseUrl.dispatchEvent(new Event('input'));
    (root.querySelector('.wh-guide-button') as HTMLButtonElement).click();
    expect(document.querySelector('dialog.wh-guide')).not.toBeNull();
    document.querySelector('dialog.wh-guide')!.remove();
    expect([...root.querySelectorAll<HTMLInputElement>('.int-env input')].map((e) => [e.value, e.checked])).toEqual([['production', true], ['staging', false]]);
    expect(root.querySelector('.cai-check')).toBeNull();

    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    expect(configure).toHaveBeenCalledWith('p1', { organization: 'acme', project: 'web', baseUrl: 'https://sentry.io', environments: ['production'], minLevel: 'error', dailyRunLimit: null, mode: 'auto_investigate', apiToken: 'sntryu_typed' });
  });

  it('keeps everything but the token hidden and says why when the token cannot load', async () => {
    const why = 'The API token is missing Organization: Read. Create a new personal token in Sentry with Read for Organization, Project and Issue & Event (this one has: project:read, event:read).';
    const client = {
      sentry: async () => ({ integration: null, issues: [] }),
      sentryOptions: vi.fn(async () => { throw new ApiError(400, 'validation_error', why, undefined); }),
    } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderIntegrationsPage(root, { client, projectId: 'p1', openWorkItem: () => undefined, integration: 'sentry' });
    const token = root.querySelector('input[type="password"]') as HTMLInputElement;
    token.value = 'sntryu_typed';
    (root.querySelector('.int-token .cai-button') as HTMLButtonElement).click();
    await tick();
    expect((root.querySelector('.int-step2') as HTMLElement).hidden).toBe(true);
    expect(root.querySelector('.int-token + p')!.textContent).toBe(why);
  });

  it('reloads the lists with the stored token and keeps the saved choices', async () => {
    const options = sentryOptions();
    const client = {
      sentry: async () => ({
        integration: { projectId: 'p1', baseUrl: 'https://sentry.io', organization: 'acme', project: 'app', mode: 'monitor', environments: ['staging'], minLevel: 'error', enabled: true, hasWebhookSecret: false, hasApiToken: true, webhookPath: '/hooks/sentry/p1', lastReconciledAt: null },
        issues: [],
      }),
      sentryOptions: options,
    } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderIntegrationsPage(root, { client, projectId: 'p1', openWorkItem: () => undefined, integration: 'sentry' });
    await tick();
    expect(options.mock.calls.every((c) => !('apiToken' in c[1]))).toBe(true);
    const [org, project] = [...root.querySelectorAll('select')];
    expect([org!.value, project!.value]).toEqual(['acme', 'app']);
    expect([...root.querySelectorAll<HTMLInputElement>('.int-env input')].map((e) => [e.value, e.checked])).toEqual([['production', false], ['staging', true]]);
    expect(root.textContent).toContain('Checked every 15 minutes');
  });

  const saved = (over: Record<string, unknown> = {}) => ({
    projectId: 'p1', baseUrl: 'https://sentry.example.com', organization: 'acme', project: 'app', mode: 'auto_investigate', environments: ['production'], minLevel: 'error',
    enabled: true, hasWebhookSecret: false, hasApiToken: true, webhookPath: '/hooks/sentry/p1', lastReconciledAt: null, ...over,
  });

  it('shows Sentry as a card that switches the saved integration off and on, keeping its settings', async () => {
    const configure = vi.fn(async () => ({}));
    const client = { sentry: async () => ({ integration: saved({ lastReconciledAt: new Date().toISOString() }), issues: [{ id: 'i1' }, { id: 'i2' }] }), configureSentry: configure, ...quietMcp } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderIntegrationsPage(root, { client, projectId: 'p1', openWorkItem: () => undefined });
    const card = root.querySelector('.int-tile') as HTMLElement;
    expect(root.querySelector('form')).toBeNull();
    expect(card.textContent).toContain('Connected');
    expect(card.textContent).toContain('acme / app · Auto-investigate');
    expect(card.textContent).toContain('2 linked issues · checked ');
    expect(card.textContent).not.toContain('[object');
    expect(card.querySelector('.int-tile__configure')!.getAttribute('href')).toBe('#/integrations/sentry');
    expect(card.querySelector('.int-tile__logo svg path')!.getAttribute('d')).toMatch(/^M13\.91 /);

    const toggle = card.querySelector('input[role="switch"]') as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change'));
    await tick();
    expect(configure).toHaveBeenLastCalledWith('p1', { organization: 'acme', project: 'app', baseUrl: 'https://sentry.example.com', enabled: false });
    expect(card.classList.contains('is-inactive')).toBe(true);
    expect(card.querySelector('.int-tile__status')!.textContent).toBe('Disabled');

    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    await tick();
    expect(configure).toHaveBeenLastCalledWith('p1', { organization: 'acme', project: 'app', baseUrl: 'https://sentry.example.com', enabled: true });
    expect(card.classList.contains('is-inactive')).toBe(false);
  });

  it('puts the switch back and says why when the change is refused', async () => {
    const client = {
      sentry: async () => ({ integration: saved({ enabled: false }), issues: [] }),
      configureSentry: vi.fn(async () => { throw new ApiError(500, 'internal', 'Disk full', undefined); }),
      ...quietMcp,
    } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderIntegrationsPage(root, { client, projectId: 'p1', openWorkItem: () => undefined });
    const card = root.querySelector('.int-tile') as HTMLElement;
    expect(card.classList.contains('is-inactive')).toBe(true);
    const toggle = card.querySelector('input[role="switch"]') as HTMLInputElement;
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    await tick();
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(false);
    expect(card.classList.contains('is-inactive')).toBe(true);
    expect(card.querySelector('.int-tile__error')!.textContent).toBe('Disk full');
  });

  it('sends a switch of an unconnected Sentry to its setup', async () => {
    const configure = vi.fn();
    const client = { sentry: async () => ({ integration: null, issues: [] }), configureSentry: configure, ...quietMcp } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    location.hash = '#/integrations';
    await renderIntegrationsPage(root, { client, projectId: 'p1', openWorkItem: () => undefined });
    expect(root.querySelector('.int-tile')!.textContent).toContain('Not set up');
    const toggle = root.querySelector('input[role="switch"]') as HTMLInputElement;
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    expect(toggle.checked).toBe(false);
    expect(location.hash).toBe('#/integrations/sentry');
    expect(configure).not.toHaveBeenCalled();
    location.hash = '';
  });

  it('switches Sentry from its settings page too', async () => {
    const configure = vi.fn(async () => ({}));
    const client = { sentry: async () => ({ integration: saved(), issues: [] }), sentryOptions: sentryOptions(), configureSentry: configure } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderIntegrationsPage(root, { client, projectId: 'p1', openWorkItem: () => undefined, integration: 'sentry' });
    const toggle = root.querySelector('.int-card h2 input[role="switch"]') as HTMLInputElement;
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change'));
    await tick();
    expect(configure).toHaveBeenCalledWith('p1', { organization: 'acme', project: 'app', baseUrl: 'https://sentry.example.com', enabled: false });
    expect(root.querySelector('.int-card h2')!.textContent).toContain('Disabled');
  });

  describe('MCP Details pages', () => {
    const row = (name: string, over: Partial<McpServerRow> = {}): McpServerRow => ({ ...server(name, 'connected'), ...over });
    const many = (count: number, make: (i: number) => McpServerRow) => Array.from({ length: count }, (_, i) => make(i));
    // 30 servers: 19 connectors (one of them signed out), 8 plugin servers and the person's own 3.
    const claudeDetails = snap('claude-code', {
      servers: [
        ...many(18, (i) => row(`claude.ai Tool ${i}`, { kind: 'connector', transport: 'http', host: 'mcp.claude.example' })),
        row('claude.ai Canva', { kind: 'connector', transport: 'http', host: 'canva.example', status: 'needs_sign_in' }),
        ...many(7, (i) => row(`plugin:data:server-${i}`, { kind: 'plugin' })),
        row('plugin:data:hex', { kind: 'plugin', transport: 'http', host: 'hex.example', status: 'needs_sign_in' }),
        row('google-ads-mcp', { scope: 'user' }),
        row('local-one', { scope: 'local', inProject: 'this' }),
        row('aws-mcp', { scope: 'user', status: 'failed' }),
      ],
    });
    const open = async (integration: string, client: Record<string, unknown>) => {
      const root = document.createElement('div');
      // Nothing installed from Orqestria unless a test says so (the same object, so a test can still spy on it).
      client.mcpInstalls ??= async () => [];
      await renderIntegrationsPage(root, { client: client as unknown as OrqestriaClient, projectId: 'p1', openWorkItem: () => undefined, integration });
      return root;
    };
    const rowOf = (root: HTMLElement, name: string) => [...root.querySelectorAll('tbody tr')].find((tr) => tr.querySelector('.int-mcp__name')?.textContent === name)!;
    const names = (root: HTMLElement) => [...root.querySelectorAll('.int-mcp__name')].map((e) => e.textContent);

    it('lists Claude servers in three groups with pills, scope and hints', async () => {
      const root = await open('mcp-claude-code', mcpClient({ 'claude-code': claudeDetails }));
      expect([...root.querySelectorAll('.int-mcp__group-title')].map((e) => e.textContent)).toEqual(['claude.ai connectors19', 'Plugin servers8', 'Your servers3']);
      expect(root.querySelector('.page-lead')!.textContent).toBe("Your own MCP servers that Claude Code loads in this project's folder. Read-only: change them in Claude Code.");
      expect([...root.querySelectorAll('thead')[0]!.querySelectorAll('th')].map((e) => e.textContent)).toEqual(['Server', 'Connected', 'In this project', 'Agents']);
      // Only the person's own servers have actions (Tools, Remove), in a last column named for screen readers.
      expect([...root.querySelectorAll('thead')[2]!.querySelectorAll('th')].map((e) => e.textContent)).toEqual(['Server', 'Connected', 'In this project', 'Agents', 'Actions']);
      const canva = rowOf(root, 'claude.ai Canva');
      expect(canva.textContent).toContain('Needs sign-in');
      expect(canva.textContent).toContain('Sign in: claude.ai → Settings → Connectors');
      expect(canva.querySelector('.kb-pill')!.className).toContain('kb-pill--amber');
      expect(canva.textContent).toContain('http · canva.example');
      expect(rowOf(root, 'plugin:data:hex').textContent).toContain('Sign in: /mcp in Claude Code');
      const aws = rowOf(root, 'aws-mcp');
      expect(aws.textContent).toContain('Failed');
      expect(aws.querySelector('.kb-pill')!.className).toContain('kb-pill--red');
      expect(aws.textContent).toContain('stdio · user scope');
      expect(aws.textContent).not.toContain('Sign in');
      expect(rowOf(root, 'google-ads-mcp').textContent).toContain('Connected');
      expect(rowOf(root, 'google-ads-mcp').textContent).toContain('All projects');
      expect(rowOf(root, 'local-one').textContent).toContain('This project only');
      expect(rowOf(root, 'local-one').textContent).toContain('stdio · local scope');
      expect(rowOf(root, 'claude.ai Tool 1').textContent).not.toContain('scope');
      expect(root.textContent).not.toMatch(/https?:\/\//);
    });

    it('tells the person on the Claude Code page, under the bar, that steps that only read run only read-only tools', async () => {
      const note = 'Claude Code agents get these servers in every step. In steps that only read (reviews, planning, Agent Hub replies), Claude Code runs only the tools a server marks as read-only and refuses the others.';
      const claude = await open('mcp-claude-code', mcpClient({ 'claude-code': claudeDetails }));
      expect([...claude.querySelectorAll('.int-mcp__note')].map((e) => e.textContent)).toEqual([note]);
      // The first thing under the bar, before the groups, in the style of the Antigravity note.
      expect(claude.querySelector('.int-mcp__lists')!.firstElementChild!.matches('p.int-mcp__note')).toBe(true);
      expect(claude.querySelector('.int-mcp__bar')!.nextElementSibling!.className).toContain('int-tile__error');

      // Codex has no such note; Antigravity has only its own.
      expect((await open('mcp-codex', mcpClient({ codex: codexSnap }))).querySelectorAll('.int-mcp__note')).toHaveLength(0);
      const antigravity = await open('mcp-antigravity', mcpClient({ antigravity: snap('antigravity', { servers: [row('blender', { status: 'on', grant: 'all' })] }) }));
      expect([...antigravity.querySelectorAll('.int-mcp__note')].map((e) => e.textContent)).toEqual([expect.stringContaining('Antigravity calls an MCP tool only if you granted it')]);
      // A Claude Code that is not installed has nothing to say about runs, only how to get its servers.
      const missing = await open('mcp-claude-code', mcpClient({ 'claude-code': snap('claude-code', { cli: 'not_installed' }) }));
      expect([...missing.querySelectorAll('.int-mcp__note')].map((e) => e.textContent)).toEqual(['Install Claude Code to see its servers.']);
    });

    it('says what the bar counts and when it was checked, with the pills first', async () => {
      const root = await open('mcp-claude-code', mcpClient({ 'claude-code': claudeDetails }));
      const bar = root.querySelector('.int-mcp__bar')!;
      expect([...bar.querySelectorAll('.kb-pill')].map((e) => [e.textContent, e.className.replace('kb-pill kb-pill--', '')])).toEqual([['2 need sign-in', 'amber'], ['1 failed', 'red']]);
      expect(bar.textContent).toMatch(/27 of 30 connected · checked \d+ s ago/);
      expect(bar.textContent.match(/failed/g)).toHaveLength(1);
      expect(bar.querySelector('button.int-mcp__refresh i.bx-refresh')).not.toBeNull();
      expect(root.querySelector('.int-tile__error')!.textContent).toBe('');
    });

    it('puts servers that need sign-in or failed first in each table, then the rest by name', async () => {
      const mixed = snap('claude-code', {
        servers: [row('zeta', { kind: 'own' }), row('beta', { kind: 'own', status: 'failed' }), row('Alpha', { kind: 'own' }), row('gamma', { kind: 'own', status: 'needs_sign_in' }), row('alpha-2', { kind: 'own', status: 'not_configured' })],
      });
      expect(names(await open('mcp-claude-code', mcpClient({ 'claude-code': mixed })))).toEqual(['beta', 'gamma', 'Alpha', 'alpha-2', 'zeta']);
    });

    it('leaves out a Claude group that has no servers', async () => {
      const onlyOwn = snap('claude-code', { servers: [row('solo', { scope: 'user' })] });
      const root = await open('mcp-claude-code', mcpClient({ 'claude-code': onlyOwn }));
      expect([...root.querySelectorAll('.int-mcp__group-title')].map((e) => e.textContent)).toEqual(['Your servers1']);
    });

    it('Refresh runs one listing, disables the button meanwhile, and shows an error without losing the list', async () => {
      let answer!: (s: McpSnapshot) => void;
      const refreshMcp = vi.fn(() => new Promise<McpSnapshot>((resolve) => { answer = resolve; }));
      const root = await open('mcp-claude-code', { ...mcpClient({ 'claude-code': claudeDetails }), refreshMcp });
      const button = root.querySelector('button.int-mcp__refresh') as HTMLButtonElement;
      expect(button.textContent).toBe('Refresh');
      expect(button.disabled).toBe(false);
      button.click();
      button.click();
      expect(refreshMcp).toHaveBeenCalledTimes(1);
      expect(refreshMcp).toHaveBeenCalledWith('p1', 'claude-code');
      expect(button.disabled).toBe(true);
      expect(button.classList.contains('is-running')).toBe(true);

      answer({ ...claudeDetails, error: 'claude mcp list timed out' });
      await tick();
      expect(button.disabled).toBe(false);
      expect(button.classList.contains('is-running')).toBe(false);
      expect(root.querySelectorAll('tbody tr')).toHaveLength(30);
      expect(root.querySelector('.int-tile__error')!.textContent).toBe('claude mcp list timed out');
      expect(root.querySelector('.int-tile__error')!.getAttribute('role')).toBe('alert');
    });

    it('a Refresh that fails keeps the rows and shows the message, and the next one clears it', async () => {
      const refreshMcp = vi.fn()
        .mockRejectedValueOnce(new ApiError(500, 'internal', 'Claude Code did not answer', undefined))
        .mockResolvedValueOnce({ ...claudeDetails, servers: claudeDetails.servers.slice(0, 20) });
      const root = await open('mcp-claude-code', { ...mcpClient({ 'claude-code': claudeDetails }), refreshMcp });
      const button = root.querySelector('button.int-mcp__refresh') as HTMLButtonElement;
      button.click();
      await tick();
      expect(root.querySelector('.int-tile__error')!.textContent).toBe('Claude Code did not answer');
      expect(root.querySelectorAll('tbody tr')).toHaveLength(30);
      expect(button.disabled).toBe(false);

      button.click();
      await tick();
      expect(root.querySelector('.int-tile__error')!.textContent).toBe('');
      expect(root.querySelectorAll('tbody tr')).toHaveLength(20);
      expect(root.querySelector('.int-mcp__bar')!.textContent).toContain('19 of 20 connected');
    });

    it('shows what the last listing reported when the page opens', async () => {
      const root = await open('mcp-codex', mcpClient({ codex: snap('codex', { servers: [row('freshdesk', { status: 'on' })], error: 'codex mcp list timed out' }) }));
      expect(root.querySelector('.int-tile__error')!.textContent).toBe('codex mcp list timed out');
      expect(rowOf(root, 'freshdesk')).toBeDefined();
    });

    it('lists a never-listed CLI by itself on the first visit, as the cards do', async () => {
      let answer!: (s: McpSnapshot) => void;
      const refreshMcp = vi.fn(() => new Promise<McpSnapshot>((resolve) => { answer = resolve; }));
      const root = await open('mcp-codex', { ...mcpClient({ codex: snap('codex', { checkedAt: null }) }), refreshMcp });
      expect(root.querySelector('.int-mcp__bar')!.textContent).toContain('Not checked yet');
      expect((root.querySelector('button.int-mcp__refresh') as HTMLButtonElement).disabled).toBe(true);
      expect(refreshMcp).toHaveBeenCalledOnce();
      expect(refreshMcp).toHaveBeenCalledWith('p1', 'codex');
      answer(snap('codex', { servers: [row('freshdesk', { status: 'on' })] }));
      await tick();
      expect(names(root)).toEqual(['freshdesk']);
      expect((root.querySelector('button.int-mcp__refresh') as HTMLButtonElement).disabled).toBe(false);
    });

    it('does not list on opening when the CLI was listed already, or cannot be asked', async () => {
      const refreshMcp = vi.fn();
      await open('mcp-codex', { ...mcpClient({ codex: codexSnap }), refreshMcp });
      await open('mcp-codex', { ...mcpClient({ codex: snap('codex', { checkedAt: null, cli: 'not_installed' }) }), refreshMcp });
      await tick();
      expect(refreshMcp).not.toHaveBeenCalled();
    });

    it('says that a CLI which is not installed or not signed in cannot be listed, with no table', async () => {
      const notInstalled = await open('mcp-antigravity', mcpClient({ antigravity: snap('antigravity', { cli: 'not_installed', servers: [row('old')] }) }));
      expect(notInstalled.querySelector('.int-mcp__bar')!.textContent).toContain('Not installed');
      expect(notInstalled.textContent).toContain('Install Antigravity to see its servers.');
      expect(notInstalled.querySelector('table')).toBeNull();
      expect(notInstalled.textContent).not.toContain('In a run, Antigravity calls');
      const signedOut = await open('mcp-codex', mcpClient({ codex: snap('codex', { cli: 'not_signed_in' }) }));
      expect(signedOut.querySelector('.int-mcp__bar .kb-pill')!.textContent).toBe('Not signed in');
      expect(signedOut.textContent).toContain('Sign in to Codex to see its servers.');
    });

    it('Codex rows show on, signed-in and sign-in pills, OAuth, the hint, and the agents already assigned', async () => {
      const codexDetails = snap('codex', {
        servers: [
          row('freshdesk', { status: 'on' }),
          row('contenttrail', { status: 'on_signed_in', transport: 'http', host: 'contenttrail.example', oauth: true }),
          row('Adobe', { status: 'needs_sign_in', transport: 'http', host: 'adobe.example', oauth: true }),
          row('computer-use', { status: 'off', inProject: null }),
          row('a.b', { status: 'on', cannotDisable: true }),
        ],
      });
      const root = await open('mcp-codex', mcpClient({ codex: codexDetails }, [mayaFreshdesk, assignment('cleo', { serverName: 'Adobe' }), assignment('gone', { serverName: 'Adobe' }), assignment('maya', { provider: 'antigravity', serverName: 'computer-use' })], [maya, cleo]));
      expect(root.querySelector('.page-lead')!.textContent).toBe("MCP servers in Codex's config for this project's folder. Codex reports on/off and sign-in, not whether a server starts. Read-only: change them in Codex.");
      expect(root.querySelectorAll('.int-mcp__group-title')).toHaveLength(0);
      expect(root.querySelectorAll('table')).toHaveLength(1);
      expect(names(root)).toEqual(['Adobe', 'a.b', 'computer-use', 'contenttrail', 'freshdesk']);
      expect(rowOf(root, 'freshdesk').querySelector('.kb-pill')!.textContent).toBe('Enabled');
      expect(rowOf(root, 'freshdesk').querySelector('.kb-pill')!.className).toContain('kb-pill--green');
      expect(rowOf(root, 'contenttrail').textContent).toContain('On · signed in');
      expect(rowOf(root, 'contenttrail').textContent).toContain('http · contenttrail.example · OAuth');
      const adobe = rowOf(root, 'Adobe');
      expect(adobe.textContent).toContain('Needs sign-in');
      expect(adobe.textContent).toContain('Sign in: codex mcp login Adobe');
      expect(rowOf(root, 'freshdesk').textContent).not.toContain('Sign in');
      const off = rowOf(root, 'computer-use');
      expect(off.querySelector('.kb-pill')!.textContent).toBe('Off');
      expect(off.querySelector('.kb-pill')!.className).toContain('kb-pill--gray');
      expect(off.textContent).toContain('—');
      expect([...rowOf(root, 'freshdesk').querySelectorAll('.int-mcp__chip-name')].map((e) => e.textContent)).toEqual(['Maya']);
      expect([...adobe.querySelectorAll('.int-mcp__chip-name')].map((e) => e.textContent)).toEqual(['Cleo']);
      expect(off.querySelectorAll('.int-mcp__chip')).toHaveLength(0);
      expect(root.textContent).not.toContain('Antigravity calls');
    });

    it('a Codex name that cannot be turned off says so', async () => {
      const root = await open('mcp-codex', mcpClient({ codex: snap('codex', { servers: [row('a.b', { status: 'on', cannotDisable: true }), row('plain', { status: 'on' })] }) }));
      expect(rowOf(root, 'a.b').textContent).toContain('Codex cannot turn this one off per run');
      expect(rowOf(root, 'plain').textContent).not.toContain('cannot turn');
    });

    it("a Codex plugin's server names its plugin, which a run switches off whole, unless no run can", async () => {
      const servers = [
        row('Adobe', { status: 'on', plugins: ['adobe-for-creativity@claude-plugins-official'] }),
        row('dotted', { status: 'on', plugins: ['tool@market.place'], cannotDisable: true }),
        row('plain', { status: 'on' }),
      ];
      const root = await open('mcp-codex', mcpClient({ codex: snap('codex', { servers }) }));
      expect(rowOf(root, 'Adobe').textContent).toContain("Comes with the Codex plugin adobe-for-creativity@claude-plugins-official. A run that uses none of the plugin's servers switches the whole plugin off");
      expect(rowOf(root, 'Adobe').textContent).not.toContain('cannot turn');
      expect(rowOf(root, 'dotted').textContent).toContain('Codex cannot turn this one off per run');
      expect(rowOf(root, 'dotted').textContent).not.toContain('Comes with');
      expect(rowOf(root, 'plain').textContent).not.toContain('plugin');
    });

    it('Antigravity rows show their grant and the page explains grants', async () => {
      const antigravity = snap('antigravity', {
        servers: [
          row('context7', { status: 'on', grant: ['resolve-library-id', 'get-library-docs', 'search'] }),
          row('blender', { status: 'on', grant: 'all' }),
          row('one-tool', { status: 'on', grant: ['ping'] }),
          row('puppeteer', { status: 'on', grant: null }),
          row('stale', { status: 'off', inProject: null, grant: [] }),
        ],
      });
      const root = await open('mcp-antigravity', mcpClient({ antigravity }));
      expect(root.querySelector('.page-lead')!.textContent).toBe('MCP servers in Antigravity\'s config. Antigravity reports on/off only. Read-only: change them in Antigravity.');
      expect(rowOf(root, 'context7').textContent).toContain('granted: 3 tools');
      expect(rowOf(root, 'blender').textContent).toContain('granted: all tools');
      expect(rowOf(root, 'one-tool').textContent).toContain('granted: 1 tool');
      expect(rowOf(root, 'one-tool').textContent).not.toContain('1 tools');
      expect(rowOf(root, 'context7').textContent).not.toContain('Grant it in Antigravity');
      expect(rowOf(root, 'blender').textContent).not.toContain('Grant it in Antigravity');
      const puppeteer = rowOf(root, 'puppeteer');
      expect(puppeteer.textContent).toContain('no grant');
      expect(puppeteer.textContent).toContain('Grant it in Antigravity: allow mcp(puppeteer/…) for the tools agents may call');
      expect(rowOf(root, 'stale').textContent).toContain('no grant');
      expect(root.querySelectorAll('.int-mcp__note')).toHaveLength(1);
      expect(root.querySelector('.int-mcp__note')!.textContent).toBe('In a run, Antigravity calls an MCP tool only if you granted it in Antigravity. Without a grant the call ends the run. Antigravity cannot turn servers off per run, so a grant applies to every Antigravity session. An assignment tells the agent which granted server it may use, and how.');
      expect(rowOf(root, 'context7').querySelector('.kb-pill')!.textContent).toBe('Enabled');
    });

    it('maps a status the page does not know to Unknown, and shows the project scope of each server', async () => {
      const root = await open('mcp-claude-code', mcpClient({ 'claude-code': snap('claude-code', { servers: [
        row('odd', { status: 'weird' as McpServerRow['status'] }),
        row('unset', { status: 'not_configured' }),
        row('mcpjson', { scope: 'project', inProject: 'off' }),
        row('shared', { scope: 'project', inProject: 'this' }),
      ] }) }));
      expect(rowOf(root, 'odd').querySelector('.kb-pill')!.textContent).toBe('Unknown');
      expect(rowOf(root, 'odd').querySelector('.kb-pill')!.className).toContain('kb-pill--gray');
      expect(rowOf(root, 'unset').querySelector('.kb-pill')!.textContent).toBe('Not configured');
      expect(rowOf(root, 'mcpjson').textContent).toContain('Off in this project');
      expect(rowOf(root, 'mcpjson').textContent).toContain('stdio · project scope');
      expect(rowOf(root, 'shared').textContent).toContain('This project only');
    });

    it('never renders a command, an environment value or a URL, only the fields of the row', async () => {
      const leaky = { ...row('leaky', { transport: 'http', host: 'api.example', scope: 'user' }), command: 'node server.js --token=sk-secret', env: { API_KEY: 'sk-secret' }, url: 'https://api.example/mcp?key=sk-secret', headers: { Authorization: 'Bearer sk-secret' } } as McpServerRow;
      const root = await open('mcp-claude-code', mcpClient({ 'claude-code': snap('claude-code', { servers: [leaky] }) }));
      expect(root.textContent).toContain('http · api.example · user scope');
      expect(root.textContent).not.toMatch(/sk-secret|https?:\/\/|--token|Bearer/);
    });

    it('opens from the Integrations route without asking Sentry for anything', async () => {
      const sentry = vi.fn();
      const root = await open('mcp-codex', { sentry, ...mcpClient({ codex: codexSnap }) });
      expect(sentry).not.toHaveBeenCalled();
      expect(root.querySelectorAll('tbody tr')).toHaveLength(14);
      expect(root.querySelector('.int-tiles')).toBeNull();
    });

    it('shows no chips and keeps the page when the team cannot be loaded', async () => {
      const root = await open('mcp-codex', { ...mcpClient({ codex: snap('codex', { servers: [row('freshdesk', { status: 'on' })] }) }, [mayaFreshdesk]), team: async () => { throw new ApiError(500, 'internal', 'Disk full', undefined); } });
      expect(names(root)).toEqual(['freshdesk']);
      expect(root.querySelectorAll('.int-mcp__chip')).toHaveLength(0);
    });

    describe('assigning agents', () => {
      afterEach(() => document.querySelectorAll('dialog').forEach((d) => d.remove()));

      const agent = (id: string, name: string, provider: string, over: Partial<ServerAgent> = {}): ServerAgent =>
        ({ id, name, role: 'Technical writer', provider, avatarUrl: null, active: true, ...over }) as ServerAgent;
      const team = [agent('maya', 'Maya', 'codex'), agent('cleo', 'Cleo', 'codex'), agent('leo', 'Leo', 'claude-code'), agent('ned', 'Ned', 'codex', { active: false })];
      const codexList = snap('codex', { servers: [row('freshdesk', { status: 'on' }), row('contenttrail', { status: 'on_signed_in' }), row('Adobe', { status: 'needs_sign_in' }), row('computer-use', { status: 'off', inProject: null })] });

      /** A client that keeps the assignments the way the runtime does, so a page that asks again sees what was saved. */
      const assigning = (snapshots: Partial<Record<CliId, McpSnapshot>>, agents: ServerAgent[] = team, initial: McpAssignment[] = []) => {
        const stored = [...initial];
        const base = mcpClient(snapshots, [], agents);
        const assignMcp = vi.fn(async (_p: string, input: McpAssignInput) => {
          const saved = assignment(input.agentId, { id: `new-${stored.length}`, provider: input.provider, serverName: input.serverName, instruction: input.instruction });
          stored.push(saved);
          return saved;
        });
        const updateMcpAssignment = vi.fn(async (_p: string, id: string, instruction: string) => {
          const saved = { ...stored.find((a) => a.id === id)!, instruction };
          stored.splice(stored.findIndex((a) => a.id === id), 1, saved);
          return saved;
        });
        const removeMcpAssignment = vi.fn(async (_p: string, id: string) => {
          stored.splice(stored.findIndex((a) => a.id === id), 1);
          return { removed: true };
        });
        return { ...base, mcp: async () => ({ ...(await base.mcp()), assignments: [...stored] }), assignMcp, updateMcpAssignment, removeMcpAssignment };
      };

      const assignButton = (root: HTMLElement, name: string) => [...rowOf(root, name).querySelectorAll('button')].find((b) => b.textContent === '+ Assign agent');
      const chipOf = (root: HTMLElement, server: string, agentName: string) => [...rowOf(root, server).querySelectorAll<HTMLElement>('.int-mcp__chip')].find((c) => c.textContent?.includes(agentName))!;
      const dialogOf = () => document.querySelector('dialog.int-assign') as HTMLDialogElement;
      const buttonOf = (dialog: HTMLElement, text: string) => [...dialog.querySelectorAll('button')].find((b) => b.textContent === text) as HTMLButtonElement | undefined;
      const type = (dialog: HTMLElement, text: string) => {
        const area = dialog.querySelector('textarea')!;
        area.value = text;
        area.dispatchEvent(new Event('input', { bubbles: true }));
      };

      it('assigns an agent with an instruction from the Codex page', async () => {
        const client = assigning({ codex: codexList });
        const root = await open('mcp-codex', client);
        assignButton(root, 'freshdesk')!.click();

        const dialog = dialogOf();
        expect(dialog.open).toBe(true);
        expect(dialog.querySelector('h2')!.textContent).toBe('Assign an agent to freshdesk');
        const select = dialog.querySelector('select') as HTMLSelectElement;
        // Active agents of this CLI only: not Leo (Claude Code), not Ned (turned off).
        expect([...select.options].map((o) => o.textContent)).toEqual(['Maya · Technical writer (Codex)', 'Cleo · Technical writer (Codex)']);
        expect(dialog.textContent).toContain('Active team agents that run on Codex.');
        const area = dialog.querySelector('textarea')!;
        expect(area.getAttribute('maxlength')).toBe('2000');
        expect(area.required).toBe(true);
        expect(area.getAttribute('placeholder')).toBe('What should this agent use it for, and what should it leave alone?');
        expect(dialog.textContent).toContain("Required · up to 2,000 characters · goes into this agent's runs in this project.");
        expect([...dialog.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Cancel', 'Save']);

        select.value = 'maya';
        type(dialog, 'Read tickets only.');
        buttonOf(dialog, 'Save')!.click();
        await tick();
        expect(client.assignMcp).toHaveBeenCalledWith('p1', { provider: 'codex', serverName: 'freshdesk', agentId: 'maya', instruction: 'Read tickets only.' });
        expect(dialog.open).toBe(false);
        expect([...rowOf(root, 'freshdesk').querySelectorAll('.int-mcp__chip-name')].map((e) => e.textContent)).toEqual(['Maya']);
        expect(assignButton(root, 'freshdesk')).toBeDefined();
      });

      it('sends the instruction without the blanks around it, and the server decides when nothing is left', async () => {
        const client = assigning({ codex: codexList });
        client.assignMcp.mockRejectedValueOnce(new ApiError(400, 'validation_error', 'Write an instruction: what may the agent do with this server?', undefined));
        const root = await open('mcp-codex', client);
        assignButton(root, 'freshdesk')!.click();
        const dialog = dialogOf();
        type(dialog, '   ');
        buttonOf(dialog, 'Save')!.click();
        await tick();
        expect(client.assignMcp).toHaveBeenCalledWith('p1', expect.objectContaining({ instruction: '' }));
        expect(dialog.querySelector('[role="alert"]')!.textContent).toBe('Write an instruction: what may the agent do with this server?');
        type(dialog, '  Read tickets only.\n');
        buttonOf(dialog, 'Save')!.click();
        await tick();
        expect(client.assignMcp).toHaveBeenLastCalledWith('p1', expect.objectContaining({ instruction: 'Read tickets only.' }));
      });

      it('edits and removes an assignment from its chip', async () => {
        const client = assigning({ codex: codexList }, team, [mayaFreshdesk, assignment('cleo')]);
        const root = await open('mcp-codex', client);
        chipOf(root, 'freshdesk', 'Maya').click();

        const dialog = dialogOf();
        expect(dialog.querySelector('h2')!.textContent).toBe("Edit Maya's instruction for freshdesk");
        expect(dialog.querySelector('select')).toBeNull();
        expect(dialog.querySelector('textarea')!.value).toBe('Read tickets');
        expect([...dialog.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Remove', 'Cancel', 'Save']);

        type(dialog, 'Read and answer tickets.');
        buttonOf(dialog, 'Save')!.click();
        await tick();
        expect(client.updateMcpAssignment).toHaveBeenCalledWith('p1', 'a-maya', 'Read and answer tickets.');
        expect(client.assignMcp).not.toHaveBeenCalled();
        expect(dialog.open).toBe(false);

        chipOf(root, 'freshdesk', 'Maya').click();
        expect(dialogOf().querySelector('textarea')!.value).toBe('Read and answer tickets.');
        buttonOf(dialogOf(), 'Remove')!.click();
        await tick();
        expect(client.removeMcpAssignment).toHaveBeenCalledWith('p1', 'a-maya');
        expect([...rowOf(root, 'freshdesk').querySelectorAll('.int-mcp__chip-name')].map((e) => e.textContent)).toEqual(['Cleo']);
      });

      it('lets the chip of an agent that is turned off be edited too, with the agent named in the title', async () => {
        const root = await open('mcp-codex', assigning({ codex: codexList }, team, [assignment('ned')]));
        chipOf(root, 'freshdesk', 'Ned').click();
        expect(dialogOf().querySelector('h2')!.textContent).toBe("Edit Ned's instruction for freshdesk");
      });

      it('Cancel closes the dialog and changes nothing', async () => {
        const client = assigning({ codex: codexList }, team, [mayaFreshdesk]);
        const root = await open('mcp-codex', client);
        chipOf(root, 'freshdesk', 'Maya').click();
        const dialog = dialogOf();
        type(dialog, 'Something else');
        buttonOf(dialog, 'Cancel')!.click();
        expect(dialog.open).toBe(false);
        expect(client.updateMcpAssignment).not.toHaveBeenCalled();
        expect(client.removeMcpAssignment).not.toHaveBeenCalled();
        chipOf(root, 'freshdesk', 'Maya').click();
        expect(dialogOf().querySelector('textarea')!.value).toBe('Read tickets');
      });

      it('keeps the dialog open with the server error, and the rows as they were', async () => {
        const client = assigning({ codex: codexList });
        client.assignMcp.mockRejectedValueOnce(new ApiError(400, 'validation_error', 'That server is not in the last Codex list; refresh first', undefined));
        const root = await open('mcp-codex', client);
        assignButton(root, 'freshdesk')!.click();
        const dialog = dialogOf();
        type(dialog, 'Read tickets only.');
        buttonOf(dialog, 'Save')!.click();
        await tick();
        const alert = dialog.querySelector('[role="alert"]')!;
        expect(alert.textContent).toBe('That server is not in the last Codex list; refresh first');
        expect(dialog.open).toBe(true);
        expect(buttonOf(dialog, 'Save')!.disabled).toBe(false);
        expect(rowOf(root, 'freshdesk').querySelectorAll('.int-mcp__chip')).toHaveLength(0);

        // Trying again clears the message and saves.
        buttonOf(dialog, 'Save')!.click();
        await tick();
        expect(dialog.open).toBe(false);
        expect(rowOf(root, 'freshdesk').querySelectorAll('.int-mcp__chip')).toHaveLength(1);
      });

      it('shows the server error of an edit and of a removal in the dialog as well', async () => {
        const client = assigning({ codex: codexList }, team, [mayaFreshdesk]);
        client.updateMcpAssignment.mockRejectedValueOnce(new ApiError(400, 'validation_error', 'The instruction can be at most 2,000 characters', undefined));
        client.removeMcpAssignment.mockRejectedValueOnce(new ApiError(404, 'not_found', 'Assignment not found', undefined));
        const root = await open('mcp-codex', client);
        chipOf(root, 'freshdesk', 'Maya').click();
        const dialog = dialogOf();
        buttonOf(dialog, 'Save')!.click();
        await tick();
        expect(dialog.querySelector('[role="alert"]')!.textContent).toBe('The instruction can be at most 2,000 characters');
        buttonOf(dialog, 'Remove')!.click();
        await tick();
        expect(dialog.querySelector('[role="alert"]')!.textContent).toBe('Assignment not found');
        expect(dialog.open).toBe(true);
        expect(chipOf(root, 'freshdesk', 'Maya')).toBeDefined();
      });

      it('keeps the page and says why when the assignments cannot be read again after a save', async () => {
        const client = assigning({ codex: codexList });
        const root = await open('mcp-codex', client);
        assignButton(root, 'freshdesk')!.click();
        type(dialogOf(), 'Read tickets only.');
        const mcp = vi.spyOn(client, 'mcp').mockRejectedValueOnce(new ApiError(500, 'internal', 'Disk full', undefined));
        buttonOf(dialogOf(), 'Save')!.click();
        await tick();
        expect(mcp).toHaveBeenCalledOnce();
        expect(root.querySelector('.int-tile__error')!.textContent).toBe('Disk full');
        expect(root.querySelectorAll('tbody tr')).toHaveLength(4);
      });

      it('offers "+ Assign agent" on Codex servers that are not off, beside the chips already there', async () => {
        const root = await open('mcp-codex', assigning({ codex: codexList }, team, [mayaFreshdesk]));
        for (const name of ['freshdesk', 'contenttrail', 'Adobe']) expect(assignButton(root, name), name).toBeDefined();
        const cell = rowOf(root, 'freshdesk').querySelector('td.int-mcp__agents')!;
        expect([...cell.children].map((c) => c.tagName)).toEqual(['BUTTON', 'BUTTON']);
        expect(cell.querySelector('.int-mcp__chip-name')!.textContent).toBe('Maya');
        expect(cell.lastElementChild!.textContent).toBe('+ Assign agent');
      });

      it('shows "—" and no button on a server that is off', async () => {
        const root = await open('mcp-codex', assigning({ codex: codexList }));
        const off = rowOf(root, 'computer-use');
        expect(off.querySelector('td.int-mcp__agents')!.textContent).toBe('—');
        expect(off.querySelector('td.int-mcp__agents button')).toBeNull();
      });

      it('offers no assignment for Claude connectors and plugin servers', async () => {
        const root = await open('mcp-claude-code', assigning({ 'claude-code': claudeDetails }));
        for (const name of ['claude.ai Canva', 'claude.ai Tool 1', 'plugin:data:hex', 'plugin:data:server-1']) {
          expect(rowOf(root, name).querySelector('td.int-mcp__agents')!.textContent, name).toBe('Not available to Claude Code agents');
          expect(rowOf(root, name).querySelector('button'), name).toBeNull();
        }
        // The person's own servers can be assigned.
        for (const name of ['google-ads-mcp', 'local-one', 'aws-mcp']) expect(assignButton(root, name), name).toBeDefined();
      });

      it('says a Claude server whose definition is in no config file is not in them, instead of calling it unavailable', async () => {
        const root = await open('mcp-claude-code', assigning({ 'claude-code': snap('claude-code', { servers: [row('undefined-here', { status: 'not_configured' }), row('defined', { scope: 'user' }), row('claude.ai Gmail', { kind: 'connector' })] }) }));
        expect(rowOf(root, 'undefined-here').querySelector('td.int-mcp__agents')!.textContent).toBe('Not in your Claude Code config files');
        expect(assignButton(root, 'undefined-here')).toBeUndefined();
        expect(assignButton(root, 'defined')).toBeDefined();
        // Connectors and plugin servers keep the old wording: they are not the person's to hand out.
        expect(rowOf(root, 'claude.ai Gmail').querySelector('td.int-mcp__agents')!.textContent).toBe('Not available to Claude Code agents');
      });

      it('lists only the agents of Claude Code in the dialog of a Claude server', async () => {
        const root = await open('mcp-claude-code', assigning({ 'claude-code': claudeDetails }));
        assignButton(root, 'google-ads-mcp')!.click();
        expect([...dialogOf().querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Leo · Technical writer (Claude Code)']);
        expect(dialogOf().querySelector('h2')!.textContent).toBe('Assign an agent to google-ads-mcp');
        expect(dialogOf().textContent).toContain('Active team agents that run on Claude Code.');
      });

      it('adds the read-only limit to the instruction hint for Claude Code, and keeps the old wording for Codex and Antigravity', async () => {
        const otherHint = "Required · up to 2,000 characters · goes into this agent's runs in this project.";
        const readOnly = 'In steps that only read, only the tools the server marks as read-only work.';
        const claudeHint = `${otherHint} ${readOnly}`;

        const claude = await open('mcp-claude-code', assigning({ 'claude-code': claudeDetails }, team, [assignment('leo', { id: 'mine', provider: 'claude-code', serverName: 'local-one' })]));
        assignButton(claude, 'google-ads-mcp')!.click();
        expect(dialogOf().querySelector('textarea')!.parentElement!.querySelector('.cai-field__hint')!.textContent).toBe(claudeHint);
        buttonOf(dialogOf(), 'Cancel')!.click();
        // The dialog of an existing assignment says the same.
        chipOf(claude, 'local-one', 'Leo').click();
        expect(dialogOf().textContent).toContain(claudeHint);
        buttonOf(dialogOf(), 'Cancel')!.click();

        const codex = await open('mcp-codex', assigning({ codex: codexList }));
        assignButton(codex, 'freshdesk')!.click();
        expect(dialogOf().textContent).toContain(otherHint);
        expect(dialogOf().textContent).not.toContain(readOnly);
        buttonOf(dialogOf(), 'Cancel')!.click();

        const ada = agent('ada', 'Ada', 'antigravity');
        const antigravity = await open('mcp-antigravity', assigning({ antigravity: snap('antigravity', { servers: [row('blender', { status: 'on', grant: 'all' })] }) }, [ada]));
        assignButton(antigravity, 'blender')!.click();
        expect(dialogOf().textContent).toContain(otherHint);
        expect(dialogOf().textContent).not.toContain(readOnly);
      });

      it('says there is no agent on the CLI instead of offering a dialog nobody can use', async () => {
        const noCodex = [agent('leo', 'Leo', 'claude-code'), agent('ned', 'Ned', 'codex', { active: false })];
        const root = await open('mcp-codex', assigning({ codex: codexList }, noCodex));
        for (const name of ['freshdesk', 'contenttrail', 'Adobe']) {
          expect(rowOf(root, name).querySelector('td.int-mcp__agents')!.textContent, name).toBe('No agent on Codex');
          expect(assignButton(root, name), name).toBeUndefined();
        }
        expect(rowOf(root, 'computer-use').querySelector('td.int-mcp__agents')!.textContent).toBe('—');
      });

      it('shows neither buttons nor "No agent" when the team could not be loaded', async () => {
        const client = { ...assigning({ codex: codexList }), team: async () => { throw new ApiError(500, 'internal', 'Disk full', undefined); } };
        const root = await open('mcp-codex', client);
        expect(root.querySelector('td.int-mcp__agents button')).toBeNull();
        expect(root.textContent).not.toContain('No agent on');
      });

      it('warns on a chip whose agent now runs on another CLI or is turned off', async () => {
        const root = await open('mcp-codex', assigning({ codex: codexList }, team, [assignment('leo'), assignment('ned'), assignment('maya')]));
        const leo = chipOf(root, 'freshdesk', 'Leo');
        expect(leo.getAttribute('title')).toBe('Leo now runs on Claude Code; this assignment is ignored');
        expect(leo.classList.contains('is-warn')).toBe(true);
        expect(leo.querySelector('.int-mcp__warn')!.textContent).toBe('⚠');
        expect(leo.querySelector('.int-mcp__chip-name')!.textContent).toBe('Leo');
        // The tooltip of the whole chip is the warning, not the name the avatar would show.
        expect(leo.querySelector('.avatar')!.hasAttribute('title')).toBe(false);
        expect(chipOf(root, 'freshdesk', 'Ned').getAttribute('title')).toBe('Ned is turned off; this assignment is ignored');
        const maya = chipOf(root, 'freshdesk', 'Maya');
        expect(maya.hasAttribute('title')).toBe(false);
        expect(maya.classList.contains('is-warn')).toBe(false);
        expect(maya.querySelector('.int-mcp__warn')).toBeNull();
      });

      it('warns on a chip whose server is not connected, off or failed, and not otherwise', async () => {
        const root = await open('mcp-codex', assigning({ codex: codexList }, team, [
          assignment('cleo', { serverName: 'Adobe' }), assignment('cleo', { id: 'off', serverName: 'computer-use' }), assignment('cleo', { id: 'signed', serverName: 'contenttrail' }),
        ]));
        const notConnected = 'Not passed to runs until it is connected again';
        expect(chipOf(root, 'Adobe', 'Cleo').getAttribute('title')).toBe(notConnected);
        // A server that was switched off keeps its chip, so the assignment can still be removed.
        expect(chipOf(root, 'computer-use', 'Cleo').getAttribute('title')).toBe(notConnected);
        // No "+ Assign agent" on it, since the server is off.
        expect([...rowOf(root, 'computer-use').querySelectorAll('td.int-mcp__agents button')].map((b) => b.textContent!.includes('Assign'))).toEqual([false]);
        expect(chipOf(root, 'contenttrail', 'Cleo').hasAttribute('title')).toBe(false);
      });

      it('warns when a Claude server is failed, or off in this project', async () => {
        const claude = snap('claude-code', { servers: [row('broken', { scope: 'user', status: 'failed' }), row('muted', { scope: 'project', inProject: 'off' }), row('fine', { scope: 'user' })] });
        const mine = (serverName: string) => assignment('leo', { id: serverName, provider: 'claude-code', serverName });
        const root = await open('mcp-claude-code', assigning({ 'claude-code': claude }, team, [mine('broken'), mine('muted'), mine('fine')]));
        expect(chipOf(root, 'broken', 'Leo').getAttribute('title')).toBe('Not passed to runs until it is connected again');
        expect(chipOf(root, 'muted', 'Leo').getAttribute('title')).toBe('Not passed to runs until it is connected again');
        expect(chipOf(root, 'fine', 'Leo').hasAttribute('title')).toBe(false);
      });

      it('warns on a chip whose Claude server is in no config file, as a run leaves it out', async () => {
        const claude = snap('claude-code', { servers: [row('nowhere', { status: 'not_configured' }), row('listed-only', { status: 'connected' }), row('fine', { scope: 'user' })] });
        const mine = (serverName: string) => assignment('leo', { id: serverName, provider: 'claude-code', serverName });
        const root = await open('mcp-claude-code', assigning({ 'claude-code': claude }, team, [mine('nowhere'), mine('listed-only'), mine('fine')]));
        expect(chipOf(root, 'nowhere', 'Leo').getAttribute('title')).toBe('Not passed to runs until it is connected again');
        expect(chipOf(root, 'listed-only', 'Leo').getAttribute('title')).toBe('Not passed to runs until it is connected again');
        expect(chipOf(root, 'fine', 'Leo').hasAttribute('title')).toBe(false);
      });

      it('warns when an Antigravity server has no grant', async () => {
        const antigravity = snap('antigravity', { servers: [row('puppeteer', { status: 'on', grant: null }), row('context7', { status: 'on', grant: ['search'] }), row('blender', { status: 'on', grant: 'all' })] });
        const mine = (serverName: string) => assignment('ada', { id: serverName, provider: 'antigravity', serverName });
        const ada = agent('ada', 'Ada', 'antigravity');
        const root = await open('mcp-antigravity', assigning({ antigravity }, [ada], [mine('puppeteer'), mine('context7'), mine('blender')]));
        expect(chipOf(root, 'puppeteer', 'Ada').getAttribute('title')).toBe('Needs a grant in Antigravity: not passed to runs until then');
        expect(chipOf(root, 'context7', 'Ada').hasAttribute('title')).toBe(false);
        expect(chipOf(root, 'blender', 'Ada').hasAttribute('title')).toBe(false);
      });

      it('names the agent problem before the server problem, since turning the server on would not help', async () => {
        const root = await open('mcp-codex', assigning({ codex: codexList }, team, [assignment('leo', { serverName: 'Adobe' })]));
        expect(chipOf(root, 'Adobe', 'Leo').getAttribute('title')).toBe('Leo now runs on Claude Code; this assignment is ignored');
      });

      it('offers only the agents that do not have the server yet', async () => {
        const root = await open('mcp-codex', assigning({ codex: codexList }, team, [mayaFreshdesk, assignment('maya', { id: 'other', serverName: 'Adobe' })]));
        assignButton(root, 'freshdesk')!.click();
        // Maya has freshdesk; Leo runs on Claude Code and Ned is turned off.
        expect([...dialogOf().querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Cleo · Technical writer (Codex)']);
        buttonOf(dialogOf(), 'Cancel')!.click();
        // What an agent has on another server does not count.
        assignButton(root, 'contenttrail')!.click();
        expect([...dialogOf().querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Maya · Technical writer (Codex)', 'Cleo · Technical writer (Codex)']);
      });

      it('hides "+ Assign agent", with no extra text, once every agent of the CLI has the server', async () => {
        const root = await open('mcp-codex', assigning({ codex: codexList }, team, [mayaFreshdesk, assignment('cleo')]));
        const cell = rowOf(root, 'freshdesk').querySelector('td.int-mcp__agents')!;
        expect([...cell.querySelectorAll('.int-mcp__chip-name')].map((e) => e.textContent)).toEqual(['Maya', 'Cleo']);
        expect(cell.querySelectorAll('button')).toHaveLength(2);
        expect(assignButton(root, 'freshdesk')).toBeUndefined();
        expect(cell.textContent).not.toContain('No agent');
        expect(assignButton(root, 'contenttrail')).toBeDefined();
      });

      it('offers the button again once an assignment is removed', async () => {
        const client = assigning({ codex: codexList }, team, [mayaFreshdesk, assignment('cleo')]);
        const root = await open('mcp-codex', client);
        chipOf(root, 'freshdesk', 'Cleo').click();
        buttonOf(dialogOf(), 'Remove')!.click();
        await tick();
        assignButton(root, 'freshdesk')!.click();
        expect([...dialogOf().querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Cleo · Technical writer (Codex)']);
      });

      describe('assignments whose server is no longer listed', () => {
        const gone = (root: HTMLElement) => root.querySelector('.int-mcp__card:has(.int-mcp__gone)');
        const goneChip = (root: HTMLElement, agentName: string) => [...root.querySelectorAll<HTMLElement>('.int-mcp__gone .int-mcp__chip')].find((c) => c.textContent?.includes(agentName))!;
        const notConnected = 'Not passed to runs until it is connected again';

        it('keeps them in a card with the warning, and Remove takes them out', async () => {
          const client = assigning({ codex: codexList }, team, [mayaFreshdesk, assignment('cleo', { id: 'g1', serverName: 'gone-server' })]);
          const root = await open('mcp-codex', client);
          const card = gone(root)!;
          expect(card.querySelector('.int-mcp__group-title')!.textContent).toBe('No longer listed1');
          expect([...card.querySelectorAll('.int-mcp__gone-name')].map((e) => e.textContent)).toEqual(['gone-server']);
          expect(goneChip(root, 'Cleo').getAttribute('title')).toBe(notConnected);
          expect(goneChip(root, 'Cleo').classList.contains('is-warn')).toBe(true);
          // No "+ Assign agent" for a server that is gone, and the listed servers keep their rows.
          expect(card.querySelector('.int-mcp__add')).toBeNull();
          expect(root.querySelectorAll('tbody tr')).toHaveLength(4);
          expect(card.textContent).not.toContain('Maya');

          goneChip(root, 'Cleo').click();
          expect(dialogOf().querySelector('h2')!.textContent).toBe("Edit Cleo's instruction for gone-server");
          buttonOf(dialogOf(), 'Remove')!.click();
          await tick();
          expect(client.removeMcpAssignment).toHaveBeenCalledWith('p1', 'g1');
          expect(gone(root)).toBeNull();
          expect(chipOf(root, 'freshdesk', 'Maya')).toBeDefined();
        });

        it('edits the instruction from the card too', async () => {
          const client = assigning({ codex: codexList }, team, [assignment('cleo', { id: 'g1', serverName: 'gone-server' })]);
          const root = await open('mcp-codex', client);
          goneChip(root, 'Cleo').click();
          expect(dialogOf().querySelector('textarea')!.value).toBe('Read tickets');
          type(dialogOf(), 'Only read.');
          buttonOf(dialogOf(), 'Save')!.click();
          await tick();
          expect(client.updateMcpAssignment).toHaveBeenCalledWith('p1', 'g1', 'Only read.');
          expect(goneChip(root, 'Cleo')).toBeDefined();
        });

        it('groups the agents of one gone server and lists the servers by name', async () => {
          const root = await open('mcp-codex', assigning({ codex: codexList }, team, [
            assignment('maya', { id: 'a', serverName: 'zeta' }), assignment('cleo', { id: 'b', serverName: 'alpha' }), assignment('cleo', { id: 'c', serverName: 'zeta' }),
          ]));
          expect(root.querySelector('.int-mcp__group-title')!.textContent).toBe('No longer listed2');
          const items = [...root.querySelectorAll('.int-mcp__gone li')];
          expect(items.map((li) => li.querySelector('.int-mcp__gone-name')!.textContent)).toEqual(['alpha', 'zeta']);
          expect([...items[1]!.querySelectorAll('.int-mcp__chip-name')].map((e) => e.textContent)).toEqual(['Maya', 'Cleo']);
        });

        it('names the agent problem first on a gone server too', async () => {
          const root = await open('mcp-codex', assigning({ codex: codexList }, team, [assignment('leo', { serverName: 'gone-server' }), assignment('ned', { id: 'n', serverName: 'gone-server' })]));
          expect(goneChip(root, 'Leo').getAttribute('title')).toBe('Leo now runs on Claude Code; this assignment is ignored');
          expect(goneChip(root, 'Ned').getAttribute('title')).toBe('Ned is turned off; this assignment is ignored');
        });

        it('shows them when the list is empty, and when the CLI cannot be listed', async () => {
          const mine = [assignment('cleo', { serverName: 'gone-server' })];
          const empty = await open('mcp-codex', assigning({ codex: snap('codex') }, team, mine));
          expect(goneChip(empty, 'Cleo')).toBeDefined();
          expect(empty.querySelector('table')).toBeNull();
          // The CLI was not asked, so the page has no rows at all and every assignment of it is listed here, even for a server of the last list.
          const signedOut = await open('mcp-codex', assigning({ codex: snap('codex', { cli: 'not_signed_in', servers: [row('freshdesk', { status: 'on' })] }) }, team, [mayaFreshdesk]));
          expect(signedOut.querySelector('table')).toBeNull();
          expect([...signedOut.querySelectorAll('.int-mcp__gone-name')].map((e) => e.textContent)).toEqual(['freshdesk']);
          expect(goneChip(signedOut, 'Maya').getAttribute('title')).toBe(notConnected);
        });

        it('shows them under the groups of the Claude page, and only for Claude assignments', async () => {
          const claude = snap('claude-code', { servers: [row('google-ads-mcp', { scope: 'user' })] });
          const root = await open('mcp-claude-code', assigning({ 'claude-code': claude }, team, [
            assignment('leo', { id: 'l1', provider: 'claude-code', serverName: 'removed-from-config' }),
            assignment('cleo', { id: 'x1', serverName: 'gone-server' }),
          ]));
          const sections = [...root.querySelectorAll('.int-mcp__card .int-mcp__group-title')].map((e) => e.textContent);
          expect(sections).toEqual(['Your servers1', 'No longer listed1']);
          expect([...root.querySelectorAll('.int-mcp__gone-name')].map((e) => e.textContent)).toEqual(['removed-from-config']);
        });

        it('has no card when every assignment has its row, or the team is unknown', async () => {
          const withRows = await open('mcp-codex', assigning({ codex: codexList }, team, [mayaFreshdesk]));
          expect(gone(withRows)).toBeNull();
          const noTeam = await open('mcp-codex', { ...assigning({ codex: codexList }, team, [assignment('cleo', { serverName: 'gone-server' })]), team: async () => { throw new ApiError(500, 'internal', 'Disk full', undefined); } });
          expect(gone(noTeam)).toBeNull();
        });
      });

      it('draws the page again from what the runtime answers, so a Refresh keeps the new chip', async () => {
        const client = { ...assigning({ codex: codexList }), refreshMcp: vi.fn(async () => codexList) };
        const root = await open('mcp-codex', client);
        assignButton(root, 'freshdesk')!.click();
        type(dialogOf(), 'Read tickets only.');
        buttonOf(dialogOf(), 'Save')!.click();
        await tick();
        (root.querySelector('button.int-mcp__refresh') as HTMLButtonElement).click();
        await tick();
        expect(chipOf(root, 'freshdesk', 'Maya')).toBeDefined();
      });
    });

    it('integrationName names the three pages', () => {
      expect(integrationName('mcp-codex')).toBe('Codex');
      expect(integrationName(MCP_PAGES['claude-code'])).toBe('Claude Code');
      expect(integrationName(MCP_PAGES.antigravity)).toBe('Antigravity');
      expect(integrationName('sentry')).toBe('Sentry');
      expect(integrationName('other')).toBe('other');
    });
  });
});

describe('mcpTileSummary', () => {
  const row = (status: McpServerRow['status']): McpServerRow => ({ name: status, kind: 'own', transport: 'stdio', host: null, status, inProject: 'all' });
  const snapshot = (provider: McpSnapshot['provider'], statuses: Array<McpServerRow['status']>, over: Partial<McpSnapshot> = {}): McpSnapshot => ({
    provider, cli: 'ok', checkedAt: '2026-10-19T10:00:00.000Z', servers: statuses.map(row), error: null, ...over,
  });
  const agent = (id: string, name: string) => ({ id, name } as ServerAgent);
  const assigned = (provider: McpAssignment['provider'], agentId: string): McpAssignment => ({ id: agentId, projectId: 'p1', provider, serverName: 's', agentId, instruction: 'x', createdBy: 'p', createdAt: '', updatedAt: '' });

  it('leads with the servers that need a sign-in, then with the failed ones, and says all is well only when every server is up', () => {
    const lead = (provider: McpSnapshot['provider'], statuses: Array<McpServerRow['status']>) => mcpTileSummary(snapshot(provider, statuses), [], []).pill;
    expect(lead('claude-code', ['connected', 'needs_sign_in', 'failed', 'failed'])).toEqual({ text: '1 needs sign-in', tone: 'amber' });
    expect(lead('claude-code', ['needs_sign_in', 'needs_sign_in', 'failed'])).toEqual({ text: '2 need sign-in', tone: 'amber' });
    expect(lead('claude-code', ['connected', 'failed', 'failed', 'not_configured'])).toEqual({ text: '2 failed', tone: 'red' });
    expect(lead('codex', ['on', 'needs_sign_in', 'off'])).toEqual({ text: '1 needs sign-in', tone: 'amber' });
    expect(lead('claude-code', ['connected', 'connected'])).toEqual({ text: 'All connected', tone: 'green' });
    expect(lead('codex', ['on', 'on_signed_in'])).toEqual({ text: 'Enabled', tone: 'green' });
    expect(lead('antigravity', ['on'])).toEqual({ text: 'Enabled', tone: 'green' });
  });

  it('is not green while a server is off or not configured, and says how many', () => {
    const lead = (provider: McpSnapshot['provider'], statuses: Array<McpServerRow['status']>) => mcpTileSummary(snapshot(provider, statuses), [], []).pill;
    expect(lead('claude-code', ['connected', 'not_configured'])).toEqual({ text: '1 not configured', tone: 'gray' });
    expect(lead('claude-code', ['connected', 'connected', 'not_configured', 'unknown'])).toEqual({ text: '2 not configured', tone: 'gray' });
    expect(lead('codex', ['on', 'on_signed_in', 'off'])).toEqual({ text: '1 off', tone: 'gray' });
    expect(lead('antigravity', ['on', 'off', 'off', 'unknown'])).toEqual({ text: '3 off', tone: 'gray' });
    // Only what is neither up nor counted by an earlier pill: the failed one is not "not configured".
    expect(lead('claude-code', ['connected', 'failed', 'not_configured'])).toEqual({ text: '1 failed', tone: 'red' });
  });

  it('counts connected servers for Claude Code and switched-on ones for Codex and Antigravity', () => {
    const count = (provider: McpSnapshot['provider'], statuses: Array<McpServerRow['status']>) => mcpTileSummary(snapshot(provider, statuses), [], []).count;
    expect(count('claude-code', ['connected', 'connected', 'failed', 'needs_sign_in'])).toBe('2 of 4 connected · 1 failed');
    expect(count('claude-code', ['connected', 'needs_sign_in'])).toBe('1 of 2 connected');
    expect(count('codex', ['on', 'on_signed_in', 'needs_sign_in', 'off'])).toBe('2 of 4 on');
    expect(count('antigravity', ['on', 'off', 'unknown'])).toBe('1 of 3 on');
  });

  it('names the agents assigned on that CLI, or says there are none', () => {
    const team = [agent('a', 'Ada'), agent('b', 'Bo')];
    const agents = (provider: McpSnapshot['provider'], list: McpAssignment[]) => mcpTileSummary(snapshot(provider, ['on']), list, team).agents;
    expect(agents('codex', [assigned('codex', 'b'), assigned('codex', 'a'), assigned('codex', 'b'), assigned('claude-code', 'a')])).toBe('Bo, Ada');
    expect(agents('antigravity', [assigned('codex', 'a')])).toBe('No agent assigned');
  });

  it('shows a CLI that cannot be asked as a gray pill with no counts, and an empty list as what it is', () => {
    expect(mcpTileSummary(snapshot('codex', ['on'], { cli: 'not_installed' }), [assigned('codex', 'a')], [agent('a', 'Ada')])).toEqual({ pill: { text: 'Not installed', tone: 'gray' }, count: '', agents: '' });
    expect(mcpTileSummary(snapshot('codex', ['on'], { cli: 'not_signed_in' }), [], []).pill).toEqual({ text: 'Not signed in', tone: 'gray' });
    expect(mcpTileSummary(snapshot('codex', [], { checkedAt: null }), [], [])).toMatchObject({ pill: { text: 'Not checked yet', tone: 'gray' }, count: '' });
    expect(mcpTileSummary(snapshot('codex', []), [], [])).toMatchObject({ pill: { text: 'No servers listed', tone: 'gray' }, count: '' });
  });

  it('says the listing failed when it gave nothing, and goes by the last good list when it gave something', () => {
    expect(mcpTileSummary(snapshot('codex', [], { error: 'codex mcp list timed out' }), [], [])).toMatchObject({ pill: { text: "Couldn't list servers", tone: 'gray' }, count: '' });
    expect(mcpTileSummary(snapshot('codex', [], { checkedAt: null, error: 'x' }), [], []).pill).toEqual({ text: 'Not checked yet', tone: 'gray' });
    expect(mcpTileSummary(snapshot('codex', ['on', 'off'], { error: 'part of it could not be read' }), [], []).pill).toEqual({ text: '1 off', tone: 'gray' });
  });

  it('opens each CLI on its own Details page', () => {
    expect(MCP_PAGES).toEqual({ 'claude-code': 'mcp-claude-code', codex: 'mcp-codex', antigravity: 'mcp-antigravity' });
  });
});

describe('Board cards in phase 4', () => {
  const server: ServerCard = {
    id: 'w1', title: 'Fix', type: 'bug', priority: 'high', state: 'running', phase: 'Diagnosis', parent: null, lead: null, reviewers: [], commentCount: 0,
    subtasks: [], workingAgent: null, reviewVerdict: null, dependsOn: [], runState: 'active', blockedReason: null, pendingApprovalId: null, progress: null,
    staleDocuments: 0, sentry: null,
  };

  it('shows stale-knowledge and Sentry chips and keeps them current from events', () => {
    const mapper = new EventMapper([server], []);
    const ev = (type: string, payload: Record<string, unknown>) => ({ id: 1, projectId: 'p1', projectSeq: 1, type, payload: { workItemId: 'w1', ...payload }, actor: 'orchestrator', createdAt: '' });
    expect(mapper.map(ev('knowledge.stale_flagged', { documentId: 'd1' }))).toHaveLength(1);
    expect(mapper.map(ev('knowledge.stale_flagged', { documentId: 'd1' }))).toHaveLength(0);
    mapper.map(ev('sentry.issue_linked', { shortId: 'APP-7' }));
    const card = toBoardCard(mapper.cards.get('w1')!);
    expect(card).toMatchObject({ staleDocuments: 1, sentryShortId: 'APP-7' });
    const ctx = { messages: en, stateColor: () => '#000' };
    const el = renderCard(card, ctx);
    expect(el.querySelector('.chip--stale')!.textContent).toBe('KB changed');
    expect(el.querySelector('.chip--sentry')!.textContent).toBe('Sentry APP-7');
    mapper.map(ev('knowledge.stale_resolved', { documentId: 'd1', by: 'newer revision used' }));
    expect(toBoardCard(mapper.cards.get('w1')!).staleDocuments).toBe(0);
    expect(renderCard(toBoardCard(mapper.cards.get('w1')!), ctx).querySelector('.chip--stale')).toBeNull();
  });
});
