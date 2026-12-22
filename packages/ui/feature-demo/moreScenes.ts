import { getLocale, m } from '@orqestria/i18n';
import { renderTeamPage, openAgentEditor, setTeamProject } from '../app/team';
import { renderIntegrationsPage, openAssignDialog } from '../app/integrations';
import { renderErrorsPage } from '../app/errorTracking';
import { renderCatalogPage, leaveCatalogPage } from '../app/catalog';
import type { CatalogPreview, ErrorTicket, ErrorsView, McpAssignment, McpSnapshot, OrqestriaClient, ServerAgent } from '../src/client/api';
import { mayaPortrait, orionPortrait } from './portraits';
const projectId = 'website-four-demo';
const at = '2026-11-01T08:00:00Z';
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const asClient = (client: object) => client as OrqestriaClient;
const team = (): ServerAgent[] => [
  { id: 'orion', name: 'Orion', avatarUrl: orionPortrait, role: m.demo_agent_role(), provider: 'codex', active: true, preferredModel: null, fallbackModels: [], // i18n-ignore: agent name
    persona: { expertise: m.demo_team_expertise(), toneOfVoice: m.demo_team_tone(), thinkingDna: m.demo_team_rule(), primaryObjective: m.demo_team_objective(), successCriteria: m.demo_team_success(), mustDo: m.demo_team_rule() } },
  { id: 'maya', name: 'Maya', avatarUrl: mayaPortrait, role: m.demo_reviewer_role(), provider: 'codex', active: true, preferredModel: null, fallbackModels: [], // i18n-ignore: agent name
    persona: { expertise: m.demo_skill_desc(), primaryObjective: m.demo_team_objective() } },
];
const emptyMcp = (): McpSnapshot => ({ provider: 'codex', cli: 'ok', checkedAt: at, error: null, servers: [] });

export async function createTeamDemo(host: HTMLElement) {
  let dialog: HTMLDialogElement | null = null;
  const close = () => { dialog?.close(); dialog?.remove(); dialog = null; };
  const client = asClient({ team: async () => team(), skills: async () => [], providerHealth: async () => [],
    identityPreview: async () => ({ text: [m.demo_team_expertise(), m.demo_team_objective(), m.demo_team_rule()].join('\n\n') }),
    providerModels: async () => ({ provider: 'codex', models: [], source: 'cache', checkedAt: at }),
    mcp: async () => ({ snapshots: { codex: emptyMcp() }, assignments: [] }) });
  const show = async (phase: number) => {
    close(); setTeamProject(() => projectId);
    await renderTeamPage(host, client); await settle();
    if (phase) {
      await openAgentEditor(host, client, 'orion'); await settle();
      dialog = document.querySelector<HTMLDialogElement>('dialog.agent-editor');
      if (phase >= 2) dialog?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[phase - 1]?.click();
      // The original modal lives outside the inert app shell; it is a narrated preview too.
      if (dialog) dialog.inert = true;
    }
    window.scrollTo?.(0, 0);
  };
  await show(0); return { show, destroy: () => { close(); setTeamProject(() => null); host.replaceChildren(); } };
}

export async function createIntegrationsDemo(host: HTMLElement) {
  let dialog: HTMLDialogElement | null = null;
  const close = () => { dialog?.close(); dialog?.remove(); dialog = null; };
  const show = async (phase: number) => {
    close();
    const snapshot: McpSnapshot = { ...emptyMcp(), servers: [
      { name: 'booking-docs', kind: 'own', transport: 'http', host: 'docs.example.com', status: 'connected', inProject: 'this' },
      { name: 'project-files', kind: 'own', transport: 'stdio', host: null, status: 'connected', inProject: 'this' },
    ] };
    const assignment: McpAssignment = { id: 'demo-mcp-rule', projectId, provider: 'codex', serverName: 'booking-docs', agentId: 'orion',
      instruction: m.demo_mcp_instruction(), createdBy: 'user', createdAt: at, updatedAt: at };
    const client = asClient({ mcp: async () => ({ snapshots: { codex: snapshot }, assignments: phase === 3 ? [assignment] : [] }), team: async () => team(), mcpInstalls: async () => [] });
    await renderIntegrationsPage(host, { client, projectId, integration: 'mcp-codex', openWorkItem() {} });
    if (phase === 1 || phase === 2) {
      dialog = openAssignDialog({ client, projectId, provider: 'codex', serverName: 'booking-docs', agents: team(), assignments: [], onSaved() {} });
      if (phase === 2) dialog.querySelector<HTMLTextAreaElement>('textarea')!.value = m.demo_mcp_instruction();
      dialog.inert = true;
    }
    await settle(); window.scrollTo?.(0, 0);
  };
  await show(0); return { show, destroy: () => { close(); host.replaceChildren(); } };
}

export async function createErrorsDemo(host: HTMLElement) {
  const show = async (phase: number) => {
    const ticket: ErrorTicket = { id: 'demo-error', projectId, number: 1, status: phase === 3 ? 'resolved' : 'open', kind: 'server', level: 'error',
      type: 'SlotUnavailable', message: m.demo_error_booking(), route: '/api/bookings', method: 'POST', httpStatus: 409, environment: 'production', release: 'demo-v1',
      frames: [], count: phase > 0 ? 12 : 1, firstSeen: at, lastSeen: at, workItemId: phase >= 2 ? 'demo-fix-booking' : null, recurrences: 0 };
    const view: ErrorsView = { settings: { projectId, enabled: true, mode: 'monitor', minLevel: 'error', environments: ['production'], browser: true, sentryInCharge: false },
      reporter: { present: true }, limited: 0, tickets: [ticket, { ...ticket, id: 'demo-browser-error', number: 2, type: 'BookingFormError', kind: 'browser', message: m.demo_error_form(),
        route: '/book', method: null, httpStatus: null, status: 'open', count: 2, workItemId: null }] };
    await renderErrorsPage(host, { client: asClient({ errors: async () => view }), projectId, openWorkItem() {} });
    if (phase === 3) host.querySelectorAll<HTMLButtonElement>('.err-seg__item')[1]?.click();
    window.scrollTo?.(0, 0);
  };
  await show(0); return { show, destroy: () => host.replaceChildren() };
}

export async function createCatalogDemo(host: HTMLElement) {
  const show = async (phase: number) => {
    leaveCatalogPage();
    const packages = [
      { id: 'demo-team', slug: 'demo-team', kind: 'team', name: m.demo_catalog_team(), description: m.demo_catalog_description(), version: '1.0.0', state: 'available', url: 'https://example.com/demo-team' },
      { id: 'demo-agent', slug: 'demo-agent', kind: 'agent', name: 'Orion', description: m.demo_team_expertise(), version: '1.0.0', state: 'available', url: 'https://example.com/demo-agent' }, // i18n-ignore: agent name
      { id: 'demo-skill', slug: 'demo-skill', kind: 'skill', name: m.demo_skill_name(), description: m.demo_skill_desc(), version: '1.0.0', state: 'available', url: 'https://example.com/demo-skill' },
    ];
    const preview: CatalogPreview = { previewId: 'demo-preview', package: { id: 'demo-team', version: '1.0.0', kind: 'team', root: 'demo-team',
      name: m.demo_catalog_team(), description: m.demo_catalog_description(), readme: m.demo_catalog_readme(), requirements: [] },
      counts: { agents: 2, skills: 1, teams: 1 }, files: [], warnings: [], installed: false };
    const client = asClient({
      catalogPackages: async (input: { kind?: string }) => ({ schemaVersion: 1, locale: getLocale(), source: 'online', stale: false, checkedAt: at,
        packages: packages.filter(p => !input.kind || p.kind === input.kind), pagination: { page: 1, perPage: 24, total: input.kind ? 1 : 3, lastPage: 1 }, counts: { agent: 1, team: 1, skill: 1, workflow: 0, project: 0 } }),
      catalogLibrary: async () => ({ teams: phase === 3 ? [{ id: 'demo-team', name: m.demo_catalog_team(), description: m.demo_catalog_description(), agentIds: ['orion', 'maya'] }] : [],
        installations: phase === 3 ? [{ id: 'demo-receipt', origin: m.demo_catalog_team(), version: '1.0.0', kind: 'team', installedAt: at }] : [], templates: [] }),
      agents: async () => team(), skills: async () => [], workflows: async () => [], projects: async () => [{ id: projectId, name: m.demo_feature_project() }], catalogPreview: async () => preview,
    });
    await renderCatalogPage(host, { client, activeProjectId: projectId, route: phase === 2 ? '#/catalog?package=demo-team&version=1.0.0' : phase === 1 ? '#/catalog?kind=team' : '#/catalog' });
    await settle();
    if (phase === 3) host.querySelector<HTMLButtonElement>('[data-catalog-view="library"]')?.click();
    host.querySelectorAll<HTMLDialogElement>('dialog').forEach(d => { d.inert = true; });
    window.scrollTo?.(0, 0);
  };
  await show(0); return { show, destroy: () => { leaveCatalogPage(); host.replaceChildren(); } };
}
