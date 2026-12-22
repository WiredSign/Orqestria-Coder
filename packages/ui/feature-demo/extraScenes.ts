import { m } from '@orqestria/i18n';
import { AgentHub } from '../app/agentHub';
import { renderSkillsPage } from '../app/skills';
import { renderSecurityPage } from '../app/security';
import { PublishPage } from '../app/publish/page';
import { ProjectStatusPage } from '../app/projectStatus/page';
import type { ChatMessage, OrqestriaClient, SecurityOverview, ServerAgent, SkillInfo } from '../src/client/api';
import type { DeploymentPlan, RunView, TargetView } from '../app/publish/types';
import type { MetricReading, ProjectStatus, StatusSource } from '../app/projectStatus/types';
import { mayaPortrait, orionPortrait } from './portraits';
const projectId = 'website-extra-demo';
const at = '2026-11-01T08:00:00Z';
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const clientOf = (client: object) => client as OrqestriaClient;
const agents = (): ServerAgent[] => [
  { id: 'orion', name: 'Orion', role: m.demo_agent_role(), avatarUrl: orionPortrait, provider: 'codex', preferredModel: null, persona: '', fallbackModels: [], active: true }, // i18n-ignore: agent name
  { id: 'maya', name: 'Maya', role: m.demo_reviewer_role(), avatarUrl: mayaPortrait, provider: 'codex', preferredModel: null, persona: '', fallbackModels: [], active: true }, // i18n-ignore: agent name
] as ServerAgent[];

export async function createHubDemo(host: HTMLElement) {
  let page: AgentHub | undefined;
  const show = async (phase: number) => {
    page?.hide();
    const conversation = { id: 'demo-chat', projectId, agentId: 'orion', title: m.demo_feature_booking(), createdBy: 'user', createdAt: at, updatedAt: at, lastMessage: '', running: false };
    const content = [m.demo_hub_prompt(), m.demo_hub_reply(), m.demo_hub_review(), m.demo_hub_plan()];
    const messages: ChatMessage[] = content.slice(0, phase + 1).map((text, i) => ({
      id: `demo-message-${i}`, conversationId: conversation.id, role: i ? 'assistant' : 'user',
      author: i === 2 ? 'Maya' : i ? 'Orion' : 'user', agentId: i === 2 ? 'maya' : i ? 'orion' : null, // i18n-ignore: agent names
      content: text, status: 'done', error: null, provider: i ? 'codex' : null, model: null, skillId: null,
      proposals: i === 3 ? [{ title: m.demo_feature_booking(), type: 'task', priority: 'medium', description: m.demo_hub_plan(), acceptance: [m.demo_hub_review()], workItemId: null }] : [],
      invitedBy: i === 2 ? 'orion' : null, effort: null, createdAt: at, completedAt: at,
    }));
    const client = clientOf({ team: async () => agents(), skills: async () => [], cortex: async () => ({ provider: 'codex', label: 'Codex', candidates: [] }),
      chats: async () => [conversation], chat: async () => ({ conversation, messages, tasks: [] }),
      request: async () => ({ enabled: false }), hubSuggestions: async () => ({ ideas: [], preparing: false, emptyRepo: false, needsGoal: false }),
      providerModels: async () => ({ provider: 'codex', models: [], source: 'cache', checkedAt: at }),
    });
    page = new AgentHub({ client, openWorkItem() {}, workingAgentIds: () => new Set() });
    host.replaceChildren(page.el); page.openConversation(conversation.id);
    await page.show(projectId, m.demo_feature_project()); await settle(); page.hide();
  };
  await show(0); return { show, destroy: () => { page?.hide(); host.replaceChildren(); } };
}

export async function createSkillsDemo(host: HTMLElement) {
  const show = async (phase: number) => {
    const skill: SkillInfo = { id: 'demo-booking-review', name: m.demo_skill_name(), description: m.demo_skill_desc(), source: 'manual', origin: 'project',
      originPath: '.agents/skills/booking-review/SKILL.md', projectId, version: '1.0.0', contentHash: 'demo0123456789abcdef', executable: [],
      trust: phase >= 2 ? 'trusted' : 'untrusted', status: 'available', usable: phase >= 2, reviewedBy: phase >= 2 ? m.demo_reviewer_role() : null,
      reviewedAt: phase >= 2 ? at : null, updatedAt: at, activeInProject: phase === 3,
      assignments: phase === 3 ? [{ id: 'demo-assignment', skillId: 'demo-booking-review', agentId: 'maya', projectId, phase: 'implementation', mode: 'mandatory' }] : [] };
    await renderSkillsPage(host, { projectId, client: clientOf({ skills: async () => [skill], team: async () => agents(),
      skillSources: async () => ({ sources: [], configuredPaths: [], nativeSkillControl: {} }), skill: async () => ({ ...skill, body: m.demo_skill_body() }) }) });
    const toggle = host.querySelector<HTMLButtonElement>('.kb-link')!;
    if ((toggle.getAttribute('aria-expanded') === 'true') !== (phase > 0)) toggle.click();
    await settle();
    if (phase === 3) host.querySelector('.assign-list')?.scrollIntoView({ block: 'center' });
    else if (phase > 0) host.querySelector('.skill-detail')?.scrollIntoView({ block: 'center' });
    else window.scrollTo?.(0, 0);
  };
  await show(0); return { show, destroy: () => host.replaceChildren() };
}

export async function createSecurityDemo(host: HTMLElement) {
  const show = async (phase: number) => {
    const overview: SecurityOverview = { active: true, mode: 'monitor', projectModes: { [projectId]: 'monitor' }, lastSyncedAt: at,
      summary: { monitoredProjects: 1, actionRequired: phase === 3 ? 0 : 1, resolvedCount: phase === 3 ? 1 : 0 }, sources: [], attackSurface: [],
      inventory: [{ projectId, projectName: m.demo_feature_project(), commitSha: 'abc1234', scannedAt: at, packageCount: 24, ecosystems: ['npm'], lockfiles: ['package-lock.json'], activeFindings: phase === 3 ? 0 : 1 }],
      findings: [{ id: 'demo-finding', projectId, projectName: m.demo_feature_project(), advisoryId: 'DEMO-001', ecosystem: 'npm', packageName: 'demo-booking-kit',
        installedVersion: '1.0.0', fixedVersion: '1.0.1', severity: 'high', exploitedKev: false, title: m.demo_security_title(), summary: m.demo_security_summary(),
        status: phase === 3 ? 'resolved' : phase === 2 ? 'waiting_approval' : 'open', reachability: 'reachable', evidence: m.demo_security_evidence(),
        workItemId: phase >= 2 ? 'demo-fix' : null, leadAgentName: 'Orion', detectedCommit: 'abc1234', resolvedAt: phase === 3 ? at : null, createdAt: at, updatedAt: at, devOnly: false, urgent: true }], // i18n-ignore: agent name
    };
    overview.findings.push({ ...overview.findings[0]!, id: 'demo-finding-2', advisoryId: 'DEMO-002', title: m.demo_security_second() });
    await renderSecurityPage(host, { projectId, titleAside: document.createElement('div'), openWorkItem() {}, openAgent() {},
      client: clientOf({ security: async () => overview, setProjectSecurityMode: async (_projectId: string, mode: SecurityOverview['mode']) => { overview.projectModes[projectId] = mode; return overview; }, projectAgents: async () => agents().map(a => ({ ...a, activeInProject: true })), securityAgents: async () => ({ agentIds: ['orion'] }) }) });
    if (phase > 0) {
      host.querySelectorAll<HTMLDetailsElement>('.sec-finding-group').forEach(d => { d.open = true; });
      host.querySelector('.sec-finding-group')?.scrollIntoView({ block: 'center' });
    } else window.scrollTo?.(0, 0);
  };
  await show(0); return { show, destroy: () => host.replaceChildren() };
}

export async function createPublishDemo(host: HTMLElement) {
  let page: PublishPage | undefined;
  const show = async (phase: number) => {
    page?.hide();
    const release = { id: 'demo-release', targetId: 'demo-live', runId: 'demo-run', revision: 'abc123456789', providerReleaseId: 'demo', url: 'https://booking.example.com', state: 'live' as const, createdAt: at };
    const target: TargetView = { id: 'demo-live', environment: 'live', component: 'app', provider: 'vercel', state: 'ready', account: { name: m.demo_feature_project() },
      secrets: [], liveRelease: phase === 3 ? release : null, activeRun: null, lastRun: null, rollback: 'none', rules: [], region: null,
      lastPublish: phase === 3 ? { runId: 'demo-run', at, sha: release.revision, subject: m.demo_feature_booking(), approval: 'plan' } : null };
    const plan: DeploymentPlan = { id: 'demo-plan', targetId: target.id, kind: 'publish', sourceRevision: { sha: release.revision, subject: m.demo_feature_booking(), date: at },
      planHash: 'a'.repeat(64), state: 'awaiting_approval', expiresAt: '2099-01-01T00:00:00Z', createdAt: at,
      steps: [{ key: 'vercel.preflight', kind: 'preflight', effect: 'none', retry: 'safe', abortable: true },
        { key: 'vercel.release', kind: 'release', effect: 'remote', retry: 'reconcile', abortable: false },
        { key: 'vercel.verify', kind: 'verify_app', effect: 'none', retry: 'safe', abortable: true }],
      resourceDiff: [], dnsDiff: [], cost: [{ kind: 'usage_based', item: 'vercel_usage' }], migrationPlan: null,
      rollbackPlan: { capability: 'none', previousReleaseId: null }, downtime: 'none', warnings: [], blockers: [] };
    const run: RunView = { id: 'demo-run', planId: plan.id, targetId: target.id, state: 'running', currentStep: 'vercel.verify', previousReleaseId: null, releaseId: null,
      verification: null, leftBehind: [], notices: [], startedAt: at, finishedAt: null,
      steps: plan.steps.map((s, i) => ({ ...s, runId: 'demo-run', position: i, state: i === 2 ? 'running' : 'succeeded', attempt: 1, error: null, startedAt: at, finishedAt: i === 2 ? null : at })) };
    page = new PublishPage(host, { go() {}, client: clientOf({ publishOverview: async () => ({ projectId, targets: [target] }), goLiveStatus: async () => null,
      publishPlan: async () => plan, publishRun: async () => run, publishRunLog: async () => ({ lines: [], next: 0 }), }) });
    await page.show(projectId, phase === 1 ? 'plans/demo-plan' : phase === 2 ? 'runs/demo-run' : null);
    await settle(); page.hide();
  };
  await show(0); return { show, destroy: () => { page?.hide(); host.replaceChildren(); } };
}

export async function createStatusDemo(host: HTMLElement) {
  let page: ProjectStatusPage | undefined;
  const show = async (phase: number) => {
    page?.hide();
    const now = Date.now();
    const metric = (key: MetricReading['key'], value: number, scope: MetricReading['scope'], unit: MetricReading['unit']): MetricReading => ({ key, value, scope, unit });
    const source = (application: boolean): StatusSource => ({ kind: application ? 'application' : 'ssh', state: 'ready', reason: null,
      lastAttemptAt: new Date(now).toISOString(), lastSuccessAt: new Date(now).toISOString(),
      samples: Array.from({ length: 12 }, (_, i) => ({ at: new Date(now - (11 - i) * 60000).toISOString(), readings: application
        ? [metric('http.requests', 14 + i, 'process', 'per_second'), metric('http.duration', phase === 2 ? 640 + i * 20 : phase === 3 ? 65 + i : 90 + i, 'process', 'ms'), metric('http.errors', phase === 2 ? 8 : 0, 'process', 'percent')]
        : [metric('cpu.percent', phase === 2 ? 85 + i : 20 + i, 'host', 'percent'), metric('memory.used', 2 * 1024 ** 3, 'host', 'bytes'), metric('memory.limit', 8 * 1024 ** 3, 'host', 'bytes'), metric('disk.used', 30 * 1024 ** 3, 'filesystem', 'bytes'), metric('disk.total', 100 * 1024 ** 3, 'filesystem', 'bytes')] })) });
    const state: ProjectStatus = { projectId, collectedAt: new Date(now).toISOString(), intervalMs: 60000, retentionMs: 1800000,
      targets: [{ id: 'demo-live', configured: true, monitoring: true, destination: 'booking.example.com', environment: 'live', component: 'app', provider: 'ssh_docker',
        sources: [source(false), ...(phase ? [source(true)] : [])], application: { configured: phase > 0, endpoint: phase > 0 ? 'https://booking.example.com/_orqestria/metrics' : null } }] };
    page = new ProjectStatusPage(host, clientOf({ projectStatus: async () => state }));
    await page.show(projectId); page.hide();
    if (phase > 0) host.querySelector('[data-source="application"]')?.scrollIntoView({ block: 'start' });
    else window.scrollTo?.(0, 0);
  };
  await show(0); return { show, destroy: () => { page?.hide(); host.replaceChildren(); } };
}
