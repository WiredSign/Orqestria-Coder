/** Isolated visual-test harness. It never connects to providers or the runtime API. Not in the app build. */
import '../src/styles.css';
import 'boxicons/css/boxicons.min.css';
import { m } from '@orqestria/i18n';
import { ProjectStatusPage } from '../app/projectStatus/page';
import type { MetricReading, ProjectStatus, StatusSource, StatusTarget } from '../app/projectStatus/types';
import type { OrqestriaClient } from '../src/client/api';

const style = document.createElement('style');
style.textContent = '.ps-fixture { max-width:1320px; margin:0 auto; padding:30px 36px; } #fixture-label { background:#fff7ed; color:#9a3412; padding:10px 14px; border:1px solid #fed7aa; border-radius:6px; font-size:12px; } .ps-fixture .cai-page-header { padding:16px 0 22px; } @media(max-width:760px) { .ps-fixture{padding:14px;} }';
document.head.append(style);
document.getElementById('fixture-label')!.textContent = m.status_fixture();
document.getElementById('fixture-title')!.textContent = m.status_title_project({ project: 'Studio website' });
const mode = new URLSearchParams(location.search).get('state') ?? 'working';
const now = Date.now();
const GB = 1024 ** 3;
const values = [19, 24, 22, 36, 42, 31, 27, 25, 39, 44, 38, 29, 32, 37, 34];
const metric = (key: MetricReading['key'], value: number, scope: MetricReading['scope'], unit: MetricReading['unit']): MetricReading => ({ key, value, scope, unit });
const samples = (application: boolean, diskOnly = false) => values.flatMap((value, index) => {
  if (index === 6 || index === 7) return [];
  const at = new Date(now - (14 - index) * 60_000 - (mode === 'stale' ? 240_000 : 0)).toISOString();
  const readings = application ? [metric('http.requests', 4 + value / 4, 'process', 'per_second'), metric('http.duration', 52 + value, 'process', 'ms'), metric('http.errors', index % 4 / 10, 'process', 'percent'), metric('db.calls', 12 + value, 'process', 'per_second'), metric('db.duration', 8 + value / 8, 'process', 'ms'), metric('db.slow', index % 3, 'process', 'count')]
    : [metric('disk.used', (mode === 'stale' ? 92 : 37) * GB + index * GB / 100, 'filesystem', 'bytes'), metric('disk.available', (mode === 'stale' ? 6 : 61) * GB - index * GB / 100, 'filesystem', 'bytes'), metric('disk.total', 100 * GB, 'filesystem', 'bytes'), ...(diskOnly ? [] : [metric('cpu.percent', 10 + value / 2, 'host', 'percent'), metric('memory.used', (1.7 + value / 100) * GB, 'host', 'bytes'), metric('memory.limit', 8 * GB, 'host', 'bytes'), metric('cpu.percent', value, 'container', 'percent'), metric('memory.used', (420 + value) * 1024 ** 2, 'container', 'bytes'), metric('memory.limit', GB, 'container', 'bytes')])];
  return [{ at, readings }];
});
const diskOnly = mode === 'partial';
const hostSamples = samples(false, diskOnly);
const host: StatusSource = { kind: diskOnly ? 'sftp' : 'ssh', state: mode === 'stale' ? 'stale' : 'ready', reason: mode === 'stale' ? 'connection' : null, lastAttemptAt: new Date(now).toISOString(), lastSuccessAt: hostSamples.at(-1)!.at, samples: hostSamples };
const appSamples = samples(true);
const app: StatusSource = diskOnly ? { kind: 'application', state: 'unsupported', reason: 'not_configured', lastAttemptAt: null, lastSuccessAt: null, samples: [] } : { kind: 'application', state: mode === 'stale' ? 'error' : 'ready', reason: mode === 'stale' ? 'credentials' : null, lastAttemptAt: new Date(now).toISOString(), lastSuccessAt: appSamples.at(-1)!.at, samples: appSamples };
const live: StatusTarget = { id: 'website-live', configured: true, destination: 'app.example.org', monitoring: true, environment: 'live', component: 'website', provider: diskOnly ? 'sftp' : 'ssh_docker', sources: [host, app], application: { configured: !diskOnly, endpoint: diskOnly ? null : 'https://example.org/_orqestria/metrics' } };
const test: StatusTarget = { ...live, id: 'website-test', destination: 'test.example.org', environment: 'test', monitoring: false, sources: [] };
const draft = (target: StatusTarget): StatusTarget => ({ ...target, configured: false, monitoring: false, sources: [], application: { configured: false, endpoint: null } });
const targets: StatusTarget[] = mode === 'empty' ? []
  : mode === 'unconfigured' ? [draft(live), draft(test)]
  : mode === 'single-live' ? [live, draft(test)]
  : mode === 'single-test' ? [draft(live), { ...test, monitoring: true, sources: [host, app] }]
  : [live, test];
const state: ProjectStatus = { projectId: 'fixture', collectedAt: new Date(now).toISOString(), intervalMs: 60_000, retentionMs: 1_800_000, targets };
const client = {
  projectStatus: async () => state, refreshProjectStatus: async () => state,
  setProjectStatusMonitoring: async (_project: string, id: string, enabled: boolean) => { state.targets.find((target) => target.id === id)!.monitoring = enabled; return state; },
  configureProjectStatusApplication: async () => state, disconnectProjectStatusApplication: async () => state,
  addProjectStatusApplicationTask: async () => ({ id: 'fixture-task' }),
} as unknown as OrqestriaClient;
const page = new ProjectStatusPage(document.getElementById('fixture-root')!, client);
const show = () => page.show('fixture', location.hash.split('/')[2] ? decodeURIComponent(location.hash.split('/')[2]!) : null);
window.addEventListener('hashchange', () => void show());
void show();
