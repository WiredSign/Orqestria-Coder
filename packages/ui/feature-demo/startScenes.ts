import { m } from '@orqestria/i18n';
import { renderRepositoryProjectPage } from '../app/newRepositoryProject';
import { openLaunchDialog, type LaunchDialog } from '../app/launchDialog';
import type { EnvironmentView, LaunchPlan, OrqestriaClient, RepositoryProjectPreview } from '../src/client/api';
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const projectId = 'website-start-demo';
export async function createRepositoryDemo(host: HTMLElement) {
 let generation = 0;
 const show = async (phase: number) => {
  const current = ++generation;
  const preview: RepositoryProjectPreview = { repository: { id: 'booking-starter', name: m.demo_feature_project(), repoUrl: 'https://github.com/example/booking-starter', categoryId: 'web', kind: 'starter' },
   agents: [{ name: 'Orion', role: m.demo_agent_role(), available: true, enabled: true }, { name: 'Maya', role: m.demo_reviewer_role(), available: true, enabled: true }] }; // i18n-ignore: agent names and literal command output
  let complete: (() => void) | undefined;
  const client = { repositoryProjectPreview: async () => preview,
   createRepositoryProject: () => new Promise(resolve => { complete = () => resolve({ projectId }); }) } as unknown as OrqestriaClient;
  await renderRepositoryProjectPage(host, { client, query: new URLSearchParams({ repository: 'booking-starter' }), isCurrent: () => current === generation });
  if (phase > 0) host.querySelector<HTMLInputElement>('#catalog-repository-parent')!.value = '/Users/demo/Projects';
  if (phase >= 2) host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  if (phase === 3) { complete?.(); await settle(); }
 };
 await show(0); return { show, destroy: () => { generation++; host.replaceChildren(); } };
}
export async function createLaunchDemo(host: HTMLElement) {
 let dialog: LaunchDialog | undefined;
 const show = async (phase: number) => {
  dialog?.close();
  const plan: LaunchPlan & { digest: string } = {
   target: { kind: 'main' }, title: m.demo_feature_project(), cwd: '/Users/demo/Projects/booking-starter', branch: 'main', aheadOfMain: null,
   ports: { app: 4310 }, url: 'http://localhost:4310', recipeSource: 'repo', database: { mode: 'none', migrations: [], copyName: null, recreate: false },
   checks: [], steps: [{ id: 'npm', label: 'npm ci', reason: '', on: true, toggle: true, changedByTask: false, action: { type: 'run', argv: ['npm', 'ci'] } }], // i18n-ignore: agent names and literal command output
   services: [{ id: 'web', label: m.demo_launch_web(), argv: ['npm', 'run', 'dev'], kind: 'web', ready: undefined, on: true, toggle: false, reason: null, changedByTask: false }],
   lines: ['npm ci', 'npm run dev -- --port 4310'], warnings: [], blockers: [], alreadyServing: false, missingPrograms: [], digest: 'demo-only', // i18n-ignore: agent names and literal command output
  };
  const environment: EnvironmentView = { id: 'demo-environment', projectId, workItemId: null, mode: 'main', state: phase === 3 ? 'running' : 'preparing',
   url: phase === 3 ? plan.url : null, ports: plan.ports, steps: [{ id: 'npm', label: 'npm ci', status: phase === 1 ? 'running' : 'done', durationMs: phase === 1 ? null : 1800 }], // i18n-ignore: agent names and literal command output
   services: [{ id: 'web', label: m.demo_launch_web(), status: phase === 3 ? 'ready' : phase === 2 ? 'starting' : 'pending', pid: phase >= 2 ? 43100 : null, url: phase === 3 ? plan.url : null }],
   failedStep: null, error: null, sendBack: null, skippable: false, handedTo: null, database: null, startedAt: '2026-11-01T10:00:00Z' };
  const client = { launchPlan: async () => plan, launchLog: async () => ({ text: phase === 1 ? '$ npm ci\n' + m.demo_launch_install() : '$ npm run dev\n' + (phase === 3 ? 'http://localhost:4310' : m.demo_launch_starting()) }) } as unknown as OrqestriaClient; // i18n-ignore: agent names and literal command output
  dialog = openLaunchDialog({ client, projectId, target: { kind: 'main' }, overview: { targets: [{ kind: 'main', branch: 'main', environmentId: phase ? environment.id : null }], environments: phase ? [environment] : [], recipe: { source: 'repo' }, setup: null }, onEditRecipe() {}, pendingTab: () => null, pendingTabs: { add() {} } });
  await settle(); dialog.el.inert = true;
 };
 await show(0); return { show, destroy: () => { dialog?.close(); host.replaceChildren(); } };
}
