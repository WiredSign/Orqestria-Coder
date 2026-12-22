import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderSecurityPage, renderSecuritySettingsPage } from '../app/security';
import type { OrqestriaClient, SecurityAppSurface, SecurityOverview } from '../src/client/api';

afterEach(() => {
  localStorage.removeItem('orqestria.locale');
});

function sampleOverview(): SecurityOverview {
  return {
    active: true,
    mode: 'auto_investigate',
    projectModes: { 'proj-1': 'monitor' },
    lastSyncedAt: '2026-10-27T22:00:00.000Z',
    summary: {
      monitoredProjects: 12,
      actionRequired: 2,
      resolvedCount: 8,
    },
    findings: [
      {
        id: 'find-1',
        projectId: 'proj-1',
        projectName: 'Ügyfélportál',
        advisoryId: 'GHSA-f82v-jwr5-mffw',
        ecosystem: 'npm',
        packageName: 'next',
        installedVersion: '15.1.0',
        fixedVersion: '15.2.3',
        severity: 'critical',
        exploitedKev: true,
        title: 'Next.js Middleware Authorization Bypass',
        summary: 'Critical authorization bypass in Next.js middleware.',
        status: 'waiting_approval',
        reachability: 'reachable',
        evidence: 'middleware.ts uses NextResponse.next()',
        workItemId: 'wi-1',
        leadAgentName: 'Patch',
        detectedCommit: 'abc1234',
        resolvedAt: null,
        createdAt: '2026-10-27T21:00:00.000Z',
        updatedAt: '2026-10-27T21:30:00.000Z',
        devOnly: false,
        urgent: true,
      },
    ],
    sources: [
      {
        id: 'orqestria-feed',
        name: 'Orqestria Security Feed',
        kind: 'orqestria',
        url: 'https://orqestria.com/api/security/feed.json',
        enabled: true,
        builtin: true,
        lastSyncedAt: '2026-10-27T22:00:00.000Z',
        lastError: null,
        advisoryCount: 5,
      },
      {
        id: 'osv',
        name: 'OSV.dev Vulnerability Database',
        kind: 'osv',
        url: 'https://api.osv.dev/v1/querybatch',
        enabled: true,
        builtin: true,
        lastSyncedAt: '2026-10-27T22:00:00.000Z',
        lastError: null,
        advisoryCount: 14,
      },
    ],
    inventory: [
      {
        projectId: 'proj-1',
        projectName: 'Ügyfélportál',
        commitSha: 'abc1234',
        scannedAt: '2026-10-27T22:00:00.000Z',
        packageCount: 42,
        ecosystems: ['npm'],
        lockfiles: ['package-lock.json'],
        activeFindings: 1,
      },
    ],
    attackSurface: [],
  };
}

describe('Security Intelligence UI', () => {
  it.each(['resolved', 'dismissed', 'open'] as const)('opens the exact linked %s finding inside folded notices', async status => {
    const overview = sampleOverview();
    overview.findings[0] = { ...overview.findings[0]!, status, urgent: false };
    const root = document.body.appendChild(document.createElement('div'));
    await renderSecurityPage(root, { client: { security: async () => overview } as unknown as OrqestriaClient,
      projectId: 'proj-1', titleAside: document.createElement('div'), openWorkItem: vi.fn(), openAgent: vi.fn(), findingId: 'find-1' });
    const finding = root.querySelector<HTMLElement>('[data-finding-id="find-1"]');
    expect(finding).not.toBeNull();
    expect(document.activeElement).toBe(finding);
    for (let parent = finding!.parentElement; parent; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement) expect(parent.open).toBe(true);
    }
    root.remove();
  });

  it('shows and changes the open project mode without changing the global default', async () => {
    let state = sampleOverview();
    const setProjectSecurityMode = vi.fn(async (projectId: string, mode: SecurityOverview['mode']) => {
      state = { ...state, projectModes: { ...state.projectModes, [projectId]: mode } };
      return state;
    });
    const client = { security: async () => state, setProjectSecurityMode } as unknown as OrqestriaClient;
    const root = document.body.appendChild(document.createElement('div'));
    await renderSecurityPage(root, { client, openWorkItem: vi.fn(), openAgent: vi.fn(), titleAside: document.createElement('div'), projectId: 'proj-1' });
    expect(root.querySelector<HTMLInputElement>('[data-testid="security-mode-monitor"] input')?.checked).toBe(true);
    root.querySelector<HTMLInputElement>('[data-testid="security-mode-auto_fix"] input')!.click();
    await vi.waitFor(() => expect(setProjectSecurityMode).toHaveBeenCalledWith('proj-1', 'auto_fix'));
    expect(state.mode).toBe('auto_investigate');
    expect(root.querySelector<HTMLInputElement>('[data-testid="security-mode-auto_fix"] input')?.checked).toBe(true);
    root.remove();
  });

  it('shows the last sync below its button and refreshes it after syncing', async () => {
    const root = document.createElement('div');
    const synced = '2026-10-31T12:34:00.000Z';
    const client = {
      security: async () => ({ ...sampleOverview(), lastSyncedAt: null }),
      syncSecurity: async () => ({ ...sampleOverview(), lastSyncedAt: synced }),
    } as unknown as OrqestriaClient;
    await renderSecurityPage(root, { client, openWorkItem: vi.fn(), openAgent: vi.fn(), titleAside: document.createElement('div'), projectId: 'proj-1' });
    const meta = () => root.querySelector<HTMLElement>('.sec-hero__sync-meta');
    expect(meta()?.textContent).toBe('Not synced yet');
    root.querySelector<HTMLButtonElement>('#security-sync-btn')!.click();
    await vi.waitFor(() => expect(meta()?.querySelector('time')?.getAttribute('datetime')).toBe(synced));
    expect(meta()!.textContent).toContain(new Intl.DateTimeFormat('en', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(synced)));
    expect(meta()!.parentElement!.querySelector('#security-sync-btn')).not.toBeNull();
  });

  it('shows what runs on the live servers next to what the code declares', async () => {
    const state: SecurityOverview = {
      ...sampleOverview(),
      findings: [{
        ...sampleOverview().findings[0]!, id: 'env-1', ecosystem: 'environment', advisoryId: 'eol:php:8.1@shop.example.com', packageName: 'php',
        installedVersion: '8.1.27', fixedVersion: '8.4.14', exploitedKev: false, status: 'open', severity: 'high',
        title: 'PHP 8.1 no longer gets security fixes', summary: 'PHP 8.1 stopped receiving security fixes; move the app to PHP 8.4.14.',
      }],
      environments: [{
        projectId: 'proj-1', checkedAt: '2026-10-29T01:00:00.000Z',
        declared: [{ runtime: 'php', version: '^8.2', exact: false, sourceFile: 'composer.json' }],
        servers: [
          { targetId: 't1', host: 'shop.example.com', os: { id: 'ubuntu', version: '24.04' }, reachable: true,
            environment: { kernel: '6.8.0', rebootRequired: true, securityUpdates: [{ name: 'libssl3', version: '1' }, { name: 'curl', version: '2' }], runtimes: { php: '8.1.27' } } },
          { targetId: 't2', host: 'old.example.com', os: { id: 'debian', version: '12' }, reachable: true, environment: null },
          { targetId: 't3', host: 'down.example.com', os: null, reachable: false, environment: null },
        ],
      }],
    };
    const root = document.createElement('div');
    await renderSecurityPage(root, { client: { security: vi.fn(async () => state) } as unknown as OrqestriaClient, openWorkItem: vi.fn(), openAgent: vi.fn(), titleAside: document.createElement('div'), projectId: 'proj-1' });

    const section = root.querySelector<HTMLElement>('[data-testid="security-environment"]')!;
    const rows = [...section.querySelectorAll<HTMLElement>('[data-testid="security-environment-server"]')].map((row) => row.textContent);
    expect(rows[0]).toContain('shop.example.com');
    expect(rows[0]).toContain('Ubuntu 24.04');
    expect(rows[0]).toContain('PHP 8.1.27');
    expect(rows[0]).toContain('2 security updates waiting');
    expect(rows[0]).toContain('Waiting for a restart');
    expect(rows[1]).toContain('Set up the server again');
    expect(rows[2]).toContain('did not answer');
    expect(section.querySelector('[data-testid="security-environment-declared"]')!.textContent).toContain('PHP ^8.2 (composer.json)');
    // An environment finding explains itself instead of naming a library.
    const card = root.querySelector<HTMLElement>('[data-testid="security-finding-card"]')!;
    expect(card.textContent).toContain('move the app to PHP 8.4.14');
    expect(card.textContent).not.toContain('library');
  });

  it('says where the versions come from when Orqestria publishes to no server of its own', async () => {
    const state: SecurityOverview = { ...sampleOverview(), environments: [{ projectId: 'proj-1', checkedAt: '2026-10-29T01:00:00.000Z',
      declared: [{ runtime: 'node', version: '20.11.1', exact: true, sourceFile: '.nvmrc' }], servers: [] }] };
    const root = document.createElement('div');
    await renderSecurityPage(root, { client: { security: vi.fn(async () => state) } as unknown as OrqestriaClient, openWorkItem: vi.fn(), openAgent: vi.fn(), titleAside: document.createElement('div'), projectId: 'proj-1' });
    const section = root.querySelector<HTMLElement>('[data-testid="security-environment"]')!;
    expect(section.textContent).toContain('No live server that Orqestria publishes to');
    expect(section.textContent).toContain('Node.js 20.11.1 (.nvmrc)');
  });

  it('renders plain-language Hungarian KPI summary, finding card, 1-click approval, and orchestrated sources', async () => {
    localStorage.setItem('orqestria.locale', 'hu');
    let state = sampleOverview();
    const approveSecurityFinding = vi.fn(async () => {
      state = {
        ...state,
        summary: { monitoredProjects: 12, actionRequired: 1, resolvedCount: 9 },
        findings: [{ ...state.findings[0]!, status: 'resolved' }],
      };
      return state.findings[0]!;
    });
    const toggleSecuritySource = vi.fn(async (id: string, enabled: boolean) => {
      state = {
        ...state,
        sources: state.sources.map((s) => (s.id === id ? { ...s, enabled } : s)),
      };
      return state.sources.find((s) => s.id === id)!;
    });

    const client = {
      security: vi.fn(async () => state),
      approveSecurityFinding,
      toggleSecuritySource,
    } as unknown as OrqestriaClient;

    const root = document.createElement('div');
    await renderSecurityPage(root, { client, openWorkItem: vi.fn(), openAgent: vi.fn(), titleAside: document.createElement('div'), projectId: 'proj-1' });

    expect(root.querySelector('.sec-hero__title')?.textContent).toBe('Biztonsági felügyelet');
    expect(root.querySelector('[data-testid="security-status-pill"]')?.textContent).toBe('Aktív');
    expect(root.querySelector('[data-testid="security-verdict"]')?.textContent).toContain('Figyelmet igényel: 1');
    expect(root.querySelector('[data-testid="security-verdict"]')?.textContent).toContain('Aktívan kihasznált: 1');
    expect(root.querySelector('[data-testid="security-status-waiting_approval"]')?.textContent).toBe('Jóváhagyásra vár1');
    expect(root.querySelector('[data-testid="security-status-resolved"]')?.textContent).toBe('Elhárítva0');

    const card = root.querySelector('[data-testid="security-finding-card"]')!;
    expect(card.textContent).toContain('Ügyfélportál');
    expect(card.textContent).toContain('Kritikus');
    expect(card.textContent).toContain('Jóváhagyásra vár');
    expect(card.textContent).toContain('Az alkalmazás egyik könyvtárának telepített verzióját (next 15.1.0) ismert sérülékenység érinti.');

    const approveBtn = root.querySelector<HTMLButtonElement>('[data-testid="security-approve-find-1"]')!;
    expect(approveBtn.textContent).toBe('Jóváhagyás és javítás');
    approveBtn.click();
    await new Promise((r) => setTimeout(r, 10));

    expect(approveSecurityFinding).toHaveBeenCalledWith('find-1');
    expect(root.querySelector('[data-testid="security-status-resolved"]')?.textContent).toBe('Elhárítva1');
    expect(root.querySelector('[data-testid="security-verdict"]')?.textContent).toContain('Nincs teendő');
  });

  it('shows only the open project: its counts and findings, filtered by status, without global sources', async () => {
    localStorage.setItem('orqestria.locale', 'en');
    const base = sampleOverview();
    const fixed = { ...base.findings[0]!, id: 'find-2', projectId: 'proj-2', projectName: 'Shop', packageName: 'lodash', severity: 'high' as const, exploitedKev: false, status: 'fixing' as const };
    const state: SecurityOverview = {
      ...base,
      findings: [...base.findings, fixed],
      inventory: [...base.inventory, { ...base.inventory[0]!, projectId: 'proj-2', projectName: 'Shop', scannedAt: null, packageCount: 0, activeFindings: 1 }],
    };
    const client = { security: vi.fn(async () => state) } as unknown as OrqestriaClient;

    const root = document.createElement('div');
    await renderSecurityPage(root, { client, openWorkItem: vi.fn(), openAgent: vi.fn(), titleAside: document.createElement('div'), projectId: 'proj-2' });

    for (const gone of ['security-threat-radar', 'security-health-meter', 'security-trend-chart', 'security-agent-flow', 'security-inventory-section', 'security-project-row', 'security-sources-section']) {
      expect(root.querySelector(`[data-testid="${gone}"]`)).toBeNull();
    }
    let cards = root.querySelectorAll('[data-testid="security-finding-card"]');
    expect(cards.length).toBe(1);
    expect(cards[0]!.textContent).toContain('lodash');
    expect(root.querySelector('[data-testid="security-verdict"]')?.textContent).toContain('Not scanned yet');
    expect(root.querySelector('[data-testid="security-status-fixing"]')?.textContent).toBe('Fixing & testing1');
    expect(root.querySelector('[data-testid="security-status-waiting_approval"]')?.textContent).toBe('Waiting for approval0');
    expect(root.querySelector<HTMLAnchorElement>('[data-testid="security-settings-link"]')?.getAttribute('href')).toBe('#/security');

    root.querySelector<HTMLButtonElement>('[data-testid="security-status-waiting_approval"]')!.click();
    cards = root.querySelectorAll('[data-testid="security-finding-card"]');
    expect(cards.length).toBe(0);
    expect(root.querySelector('[data-testid="security-status-waiting_approval"]')?.getAttribute('aria-pressed')).toBe('true');
  });

  it('lists what needs action per package and folds medium, low and development-only findings into notices', async () => {
    localStorage.setItem('orqestria.locale', 'hu');
    const base = sampleOverview();
    const next = base.findings[0]!;
    const finding = (id: string, packageName: string, extra: Partial<typeof next>) => ({ ...next, id, packageName, status: 'open' as const, exploitedKev: false, workItemId: null, ...extra });
    const state: SecurityOverview = {
      ...base,
      findings: [
        next,
        finding('find-2', 'next', { advisoryId: 'GHSA-second', severity: 'high' }),
        finding('find-3', 'qs', { severity: 'medium', urgent: false }),
        finding('find-4', 'postcss', { severity: 'critical', devOnly: true, urgent: false }),
      ],
    };
    const root = document.createElement('div');
    await renderSecurityPage(root, { client: { security: vi.fn(async () => state) } as unknown as OrqestriaClient, openWorkItem: vi.fn(), openAgent: vi.fn(), titleAside: document.createElement('div'), projectId: 'proj-1' });

    expect(root.querySelector('[data-testid="security-verdict"]')?.textContent).toContain('Figyelmet igényel: 1');
    const findings = root.querySelector('[data-testid="security-findings-section"]')!;
    const notices = findings.querySelector<HTMLDetailsElement>('[data-testid="security-notices"]')!;
    expect(notices.open).toBe(false);
    expect(notices.querySelector('summary')?.textContent).toContain('Tudnivalók: 2 csomag');
    expect([...notices.querySelectorAll('.sec-finding-card__meta code')].map((el) => el.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining('qs 15.1.0'), expect.stringContaining('postcss 15.1.0')]),
    );
    expect(notices.textContent).toContain('Csak fejlesztéshez');
    const urgent = [...findings.querySelectorAll('[data-testid="security-finding-group"], [data-testid="security-finding-card"]')].filter((el) => !notices.contains(el) && !el.closest('[data-testid="security-finding-group"] .sec-finding-group__items'));
    expect(urgent).toHaveLength(1);
  });

  it('shows the security agents beside the title, adds them from a list and offers the catalog one when there are none', async () => {
    localStorage.setItem('orqestria.locale', 'en');
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
    const agent = (id: string, role: string, activeInProject = true) =>
      ({ id, name: id, role, persona: {} as { expertise?: string }, avatarUrl: null, provider: 'codex', preferredModel: null, fallbackModels: [], active: true, activeInProject });
    let team: Array<ReturnType<typeof agent>> = [{ ...agent('Ben', 'Backend developer'), persona: { expertise: 'dependency injection, security boundaries' } }];
    let securityIds: string[] = [];
    const catalogPackages = vi.fn(async () => ({
      packages: [{ id: 'orqestria-agent-patch', slug: 'orqestria-agent-patch', kind: 'agent', name: 'Patch', description: 'I upgrade dependencies.', version: '1.0.0+abc', url: '', state: 'available' }],
    }));
    const setSecurityAgents = vi.fn(async (_projectId: string, ids: string[]) => {
      team = team.map((a) => (ids.includes(a.id) ? { ...a, activeInProject: true } : a));
      securityIds = ids;
      return { agentIds: ids };
    });
    const client = {
      security: vi.fn(async () => sampleOverview()),
      projectAgents: vi.fn(async () => team),
      securityAgents: vi.fn(async () => ({ agentIds: securityIds })),
      catalogPackages,
      setSecurityAgents,
    } as unknown as OrqestriaClient;
    const openAgent = vi.fn();
    const settle = () => new Promise((r) => setTimeout(r, 10));
    const root = document.body.appendChild(document.createElement('div'));
    const aside = document.body.appendChild(document.createElement('div'));
    const render = () => renderSecurityPage(root, { client, openWorkItem: vi.fn(), openAgent, titleAside: aside, projectId: 'proj-1' });
    const avatars = () => [...aside.querySelectorAll<HTMLElement>('[data-testid="security-agent"]')].map((el) => el.dataset.agentId);

    // A persona that mentions security does not make a security agent.
    await render();
    let gap = root.querySelector('[data-testid="security-agent-gap"]')!;
    expect(gap.textContent).toContain('This project has no active security agent');
    const install = gap.querySelector<HTMLAnchorElement>('[data-testid="security-agent-suggest"]')!;
    expect(install.textContent).toContain('Install Patch');
    expect(install.getAttribute('href')).toBe('#/catalog?package=orqestria-agent-patch&version=1.0.0%2Babc');
    expect(avatars()).toEqual([]);

    // Installed in the library but off in this project: one click makes it the security agent.
    team = [...team, agent('Sid', 'Security reviewer', false)];
    await render();
    gap = root.querySelector('[data-testid="security-agent-gap"]')!;
    const choose = gap.querySelector<HTMLButtonElement>('[data-testid="security-agents-choose"]');
    expect(choose).not.toBeNull();
    choose!.click();
    const picker = document.querySelector<HTMLDialogElement>('dialog.sec-agents-modal')!;
    const values = () => [...picker.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map((box) => box.value);
    expect(values()).toEqual(['Sid']);
    picker.querySelector<HTMLInputElement>('input[value="Sid"]')!.click();
    const search = picker.querySelector<HTMLInputElement>('input[type="search"]')!;
    search.value = 'Ben';
    search.dispatchEvent(new Event('input'));
    expect(values()).toEqual([]);
    picker.querySelector<HTMLButtonElement>('[data-testid="security-agents-filter"]')!.click();
    expect(values()).toEqual(['Ben']);
    search.value = '';
    search.dispatchEvent(new Event('input'));
    expect(picker.querySelector<HTMLInputElement>('input[value="Sid"]')!.checked).toBe(true);
    picker.querySelector<HTMLInputElement>('input[value="Ben"]')!.click();
    picker.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(avatars()).toEqual(['Sid', 'Ben']);
    securityIds = [];
    await render();
    gap = root.querySelector('[data-testid="security-agent-gap"]')!;
    const turnOn = gap.querySelector<HTMLButtonElement>('[data-testid="security-agent-suggest"]')!;
    expect(turnOn.textContent).toContain('Turn on Sid');
    turnOn.click();
    await settle();
    expect(setSecurityAgents).toHaveBeenCalledWith('proj-1', ['Sid']);
    expect(root.querySelector('[data-testid="security-agent-gap"]')).toBeNull();
    expect(avatars()).toEqual(['Sid']);

    // The avatar opens the agent; the dashed circle adds others from a list.
    aside.querySelector<HTMLElement>('[data-testid="security-agent"] .sec-agents__open')!.click();
    expect(openAgent).toHaveBeenCalledWith('Sid');
    aside.querySelector<HTMLButtonElement>('[data-testid="security-agents-add"]')!.click();
    await settle();
    const dialog = document.querySelector<HTMLDialogElement>('dialog.sec-agents-modal')!;
    expect(dialog.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
    dialog.querySelector<HTMLButtonElement>('[data-testid="security-agents-filter"]')!.click();
    expect([...dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map((box) => box.value)).toEqual(['Ben']);
    dialog.querySelector<HTMLInputElement>('input[value="Ben"]')!.click();
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(setSecurityAgents).toHaveBeenLastCalledWith('proj-1', ['Sid', 'Ben']);
    expect(avatars()).toEqual(['Sid', 'Ben']);

    // The red x takes one off the list; with none left the warning is back.
    for (const id of ['Ben', 'Sid']) {
      aside.querySelector<HTMLButtonElement>(`[data-agent-id="${id}"] [data-testid="security-agent-remove"]`)!.click();
      await settle();
    }
    expect(setSecurityAgents).toHaveBeenLastCalledWith('proj-1', []);
    expect(avatars()).toEqual([]);
    expect(root.querySelector('[data-testid="security-agent-gap"]')).not.toBeNull();
    // The avatars sit beside the page title, not in the page itself.
    expect(root.querySelector('[data-testid="security-agents"]')).toBeNull();
    expect(aside.querySelector('[data-testid="security-agents"]')).not.toBeNull();
    root.remove();
    aside.remove();
  });

  it('asks for a project when none is open', async () => {
    localStorage.setItem('orqestria.locale', 'en');
    const client = { security: vi.fn(async () => sampleOverview()) } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderSecurityPage(root, { client, openWorkItem: vi.fn(), openAgent: vi.fn(), titleAside: document.createElement('div'), projectId: null });
    expect(root.textContent).toContain('Open a project to see its security.');
    expect(root.querySelector('[data-testid="security-finding-card"]')).toBeNull();
  });

  it('keeps the automation mode and the sources, for every project, in the settings page', async () => {
    localStorage.setItem('orqestria.locale', 'hu');
    let state = sampleOverview();
    state = { ...state, sources: state.sources.map((src) => (src.id === 'osv' ? { ...src, lastError: 'unreachable' } : src)) };
    const setSecurityMode = vi.fn(async (mode: SecurityOverview['mode']) => {
      state = { ...state, mode };
      return state;
    });
    const client = { security: vi.fn(async () => state), setSecurityMode } as unknown as OrqestriaClient;
    const root = document.body.appendChild(document.createElement('div'));
    await renderSecuritySettingsPage(root, { client });

    expect(root.querySelector('.sec-hero__title')?.textContent).toBe('Biztonsági beállítások');
    expect(root.querySelector('[data-testid="security-mode-section"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="security-sources-section"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="security-source-osv"]')?.textContent).toContain('OSV.dev');
    expect(root.querySelector('[data-testid="security-source-osv"] .sec-source-row__error')?.textContent).toBe('Nem válaszolt a legutóbbi szinkronizáláskor');
    expect(root.querySelectorAll('.sec-source-row__error')).toHaveLength(1);
    for (const gone of ['security-finding-card', 'security-surface-map', 'security-status-block']) {
      expect(root.querySelector(`[data-testid="${gone}"]`)).toBeNull();
    }

    root.querySelector<HTMLInputElement>('[data-testid="security-mode-monitor"] input')!.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(setSecurityMode).toHaveBeenCalledWith('monitor');
    root.remove();
  });

  it('draws the application structure, lights up the affected part and explains it on click', async () => {
    const surface: SecurityAppSurface = {
      projectId: 'proj-1',
      projectName: 'Ügyfélportál',
      nodes: [
        { id: 'internet', kind: 'internet', tech: null, packages: [], exposure: 'public', findingIds: [], severity: null },
        { id: 'frontend', kind: 'frontend', tech: 'Next.js · React', packages: ['next', 'react'], exposure: 'public', findingIds: ['find-1'], severity: 'critical' },
        { id: 'backend', kind: 'backend', tech: 'Next.js', packages: ['next'], exposure: 'public', findingIds: [], severity: null },
        { id: 'database', kind: 'database', tech: 'PostgreSQL', packages: ['pg'], exposure: 'internal', findingIds: [], severity: null },
      ],
      edges: [
        { from: 'internet', to: 'frontend', kind: 'flow', atRisk: true },
        { from: 'internet', to: 'backend', kind: 'flow', atRisk: false },
        { from: 'frontend', to: 'backend', kind: 'flow', atRisk: true },
        { from: 'backend', to: 'database', kind: 'flow', atRisk: false },
      ],
    };
    const state: SecurityOverview = {
      ...sampleOverview(),
      attackSurface: [surface],
    };
    const client = { security: vi.fn(async () => state) } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderSecurityPage(root, { client, openWorkItem: vi.fn(), openAgent: vi.fn(), titleAside: document.createElement('div'), projectId: 'proj-1' });

    const map = root.querySelector('[data-testid="security-surface-map"]')!;
    expect(map.querySelector('.sec-map__title')?.textContent).toBe('Application structure');
    const nodes = [...map.querySelectorAll<HTMLButtonElement>('.sec-map-node')];
    expect(nodes.map((n) => n.dataset.kind)).toEqual(['internet', 'frontend', 'backend', 'database']);
    expect(nodes[1]!.classList.contains('is-affected')).toBe(true);
    expect(nodes[3]!.classList.contains('is-affected')).toBe(false);
    expect(map.querySelectorAll('.sec-map-edge.is-at-risk').length).toBe(2);

    // The most severe part opens on its own, so the answer needs no click.
    const panel = () => map.querySelector('[data-testid="security-surface-panel"]')!;
    expect(panel().textContent).toContain('Frontend');
    expect(panel().textContent).toContain('Next.js Middleware Authorization Bypass');
    expect(panel().textContent).toContain('Backend API');
    expect(panel().textContent).toContain('Yes. Anyone on the internet can reach this part');
    expect(panel().textContent).toContain('Update next from 15.1.0 to 15.2.3.');

    nodes[3]!.click();
    expect(map.querySelector('.sec-map-node.is-selected')?.getAttribute('data-kind')).toBe('database');
    expect(panel().textContent).toContain('No alert is assigned to this part. This does not establish that it is safe.');
    expect(panel().textContent).toContain('No. Only other parts of the application reach it');
    expect(panel().textContent).toContain('pg');
  });

  it('keeps a part with many findings short: three cards, a count of the rest, one fix per package', async () => {
    const base = sampleOverview();
    const many = ['15.1.1', '15.2.3', '15.1.9', '15.0.4', '15.2.0'].map((fixed, i) => ({
      ...base.findings[0]!,
      id: `find-${i}`,
      advisoryId: `GHSA-${i}`,
      title: `Advisory ${i}`,
      fixedVersion: fixed,
      severity: i === 4 ? ('critical' as const) : ('high' as const),
    }));
    const state: SecurityOverview = {
      ...base,
      findings: many,
      attackSurface: [
        {
          projectId: 'proj-1',
          projectName: 'Ügyfélportál',
          nodes: [{ id: 'frontend', kind: 'frontend', tech: 'Next.js', packages: ['next'], exposure: 'public', findingIds: many.map((f) => f.id), severity: 'critical' }],
          edges: [],
        },
      ],
    };
    const root = document.createElement('div');
    await renderSecurityPage(root, { client: { security: vi.fn(async () => state) } as unknown as OrqestriaClient, openWorkItem: vi.fn(), openAgent: vi.fn(), titleAside: document.createElement('div'), projectId: 'proj-1' });

    const panel = root.querySelector('[data-testid="security-surface-panel"]')!;
    const cards = [...panel.querySelectorAll('[data-testid="security-finding-card"]')];
    expect(cards.length).toBe(3);
    expect(cards[0]!.textContent).toContain('Advisory 4');
    expect(panel.textContent).toContain('2 more vulnerabilities in this part');
    expect([...panel.querySelectorAll('.sec-map__fixes li')].map((li) => li.textContent)).toEqual(['Update next from 15.1.0 to 15.2.3.']);
  });

  it('folds findings of the same package into one expandable row', async () => {
    localStorage.setItem('orqestria.locale', 'hu');
    const base = sampleOverview();
    const first = base.findings[0]!;
    const second = { ...first, id: 'find-2', advisoryId: 'GHSA-2', severity: 'high' as const, exploitedKev: false, status: 'investigating' as const };
    const other = { ...first, id: 'find-3', packageName: 'lodash', installedVersion: '4.17.20', exploitedKev: false };
    const state: SecurityOverview = { ...base, findings: [first, second, other] };
    const client = { security: vi.fn(async () => state) } as unknown as OrqestriaClient;

    const root = document.createElement('div');
    await renderSecurityPage(root, { client, openWorkItem: vi.fn(), openAgent: vi.fn(), titleAside: document.createElement('div'), projectId: 'proj-1' });

    const groups = root.querySelectorAll<HTMLDetailsElement>('[data-testid="security-finding-group"]');
    expect(groups.length).toBe(1);
    const summary = groups[0]!.querySelector('summary')!;
    expect(summary.textContent).toContain('next 15.1.0 → 15.2.3');
    expect(summary.textContent).toContain('2 sérülékenység');
    expect(summary.textContent).toContain('Kritikus');
    expect(groups[0]!.open).toBe(false);
    expect(groups[0]!.querySelectorAll('[data-testid="security-finding-card"]').length).toBe(2);
    expect(root.querySelectorAll('[data-testid="security-finding-card"]').length).toBe(3);
  });
});
