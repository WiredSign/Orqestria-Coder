/**
 * The production environment in security monitoring: the runtime versions the code declares, what the live
 * servers report (publish/production.ts), and end-of-life data from endoflife.date. Turns them into findings
 * deterministically (0 LLM tokens).
 */
import { getLocale, m } from '@orqestria/i18n';
import type { ProductionServer } from './publish/production.ts';
import type { SshRuntime } from './publish/ssh/connection.ts';
import type { SecuritySeverity } from './security.ts';

export type RuntimeName = SshRuntime;
/** endoflife.date product ids. */
export type EolProduct = 'php' | 'nodejs' | 'python' | 'debian' | 'ubuntu';
export interface EolCycle { cycle: string; eol: string | boolean; latest?: string }
/** A product missing here could not be read; nothing is concluded about it. */
export type EolData = Partial<Record<EolProduct, EolCycle[]>>;

/** `exact` versions name the release to run (Dockerfile, .nvmrc); the others are constraints (composer.json, engines). */
export interface DeclaredRuntime { runtime: RuntimeName; version: string; exact: boolean; sourceFile: string }

export type EnvironmentIssueKind = 'runtime_eol' | 'runtime_patch' | 'drift' | 'os_eol' | 'os_updates' | 'os_reboot';
/** What a finding says, kept as parameters so it reads in the language of whoever opens it. */
export interface EnvironmentMessage { kind: EnvironmentIssueKind; params: Record<string, string> }
export interface EnvironmentIssue {
  kind: EnvironmentIssueKind;
  advisoryId: string;
  packageName: string;
  installedVersion: string;
  fixedVersion: string | null;
  severity: SecuritySeverity;
  message: EnvironmentMessage;
}

/** Runtime issues can be fixed in the code (the version it builds on); server issues need the server itself. */
export const CODE_FIXABLE_ISSUES: ReadonlySet<EnvironmentIssueKind> = new Set(['runtime_eol', 'runtime_patch', 'drift']);
export const RUNTIME_FILES = ['Dockerfile', '.nvmrc', '.php-version', '.python-version'] as const;

const RUNTIME_PRODUCT: Record<RuntimeName, EolProduct> = { php: 'php', node: 'nodejs', python: 'python' };
const RUNTIME_LABEL: Record<RuntimeName, string> = { php: 'PHP', node: 'Node.js', python: 'Python' }; // i18n-ignore
const OS_LABEL: Record<string, string> = { ubuntu: 'Ubuntu', debian: 'Debian' }; // i18n-ignore
const VERSION = /^v?(\d+(?:\.\d+){0,2})/;

export function eolProducts(declared: DeclaredRuntime[], servers: ProductionServer[]): EolProduct[] {
  const products = new Set<EolProduct>();
  for (const entry of declared) products.add(RUNTIME_PRODUCT[entry.runtime]);
  for (const server of servers) {
    for (const runtime of Object.keys(server.environment?.runtimes ?? {}) as RuntimeName[]) products.add(RUNTIME_PRODUCT[runtime]);
    if (server.os && (server.os.id === 'debian' || server.os.id === 'ubuntu')) products.add(server.os.id);
  }
  return [...products];
}

export function declaredRuntimes(files: Array<{ path: string; content: string }>): DeclaredRuntime[] {
  const found: DeclaredRuntime[] = [];
  for (const file of files) {
    const base = file.path.split('/').pop() ?? file.path;
    const add = (runtime: RuntimeName, version: string, exact: boolean) => found.push({ runtime, version, exact, sourceFile: file.path });
    if (base === 'composer.json' || base === 'package.json') {
      try {
        const parsed = JSON.parse(file.content) as { require?: Record<string, unknown>; engines?: Record<string, unknown> };
        const constraint = base === 'composer.json' ? parsed.require?.['php'] : parsed.engines?.['node'];
        if (typeof constraint === 'string' && constraint.trim()) add(base === 'composer.json' ? 'php' : 'node', constraint.trim(), false);
      } catch {
        // Not JSON: nothing declared.
      }
    } else if (base === 'Dockerfile') {
      // The last FROM of each runtime is the image it runs on; build stages of another runtime keep theirs.
      const last = new Map<RuntimeName, string>();
      for (const line of file.content.split('\n')) {
        const image = /^\s*FROM\s+(?:--\S+\s+)*(\S+)/i.exec(line)?.[1];
        const match = image && /(?:^|\/)(php|node|python):v?(\d+(?:\.\d+){0,2})/.exec(image);
        if (match) last.set(match[1] as RuntimeName, match[2]!);
      }
      for (const [runtime, version] of last) add(runtime, version, true);
    } else if (base === '.nvmrc' || base === '.php-version' || base === '.python-version') {
      const version = VERSION.exec(file.content.trim())?.[1];
      if (version) add(base === '.nvmrc' ? 'node' : base === '.php-version' ? 'php' : 'python', version, true);
    }
  }
  return found;
}

const parts = (version: string): number[] => (VERSION.exec(version.trim())?.[1] ?? '').split('.').filter(Boolean).map(Number);

function compare(a: string, b: string): number {
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff) return Math.sign(diff);
  }
  return 0;
}

/** The release cycle a version belongs to: `8.3` for PHP 8.3.4, `20` for Node 20.11.1, `24.04` for Ubuntu. */
function cycleOf(cycles: EolCycle[], version: string): EolCycle | undefined {
  const own = parts(version);
  return cycles.find((cycle) => {
    const want = parts(cycle.cycle);
    return want.length > 0 && want.every((value, i) => own[i] === value);
  });
}

const ended = (cycle: EolCycle, today: string): boolean => cycle.eol === true || (typeof cycle.eol === 'string' && cycle.eol <= today);

function formatDate(value: string): string {
  if (!value) return '';
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeZone: 'UTC' }).format(date);
}

/** Whether a version meets a composer or npm constraint: `^8.2`, `~8.2`, `>=8.1 <9`, `8.2.*`, `8.2 || 8.3`. */
function meets(version: string, constraint: string): boolean {
  return constraint.split('||').some((branch) => branch.trim().split(/[\s,]+/).filter(Boolean).every((token) => {
    const match = /^(\^|~|>=|<=|>|<|=)?v?(\d+(?:\.\d+){0,2})(?:\.\*)?$/.exec(token);
    if (!match) return true;
    const [, op = '', target = ''] = match;
    const cmp = compare(version, target);
    const want = parts(target);
    const own = parts(version);
    if (op === '^') return cmp >= 0 && own[0] === want[0];
    if (op === '~') return cmp >= 0 && want.slice(0, Math.max(1, want.length - 1)).every((value, i) => own[i] === value);
    if (op === '>=') return cmp >= 0;
    if (op === '<=') return cmp <= 0;
    if (op === '>') return cmp > 0;
    if (op === '<') return cmp < 0;
    return want.every((value, i) => own[i] === value);
  }));
}

/** The newest release of the newest supported cycle: what an ended runtime should move to. */
function newestSupported(cycles: EolCycle[], today: string): string | null {
  const open = cycles.filter((cycle) => !ended(cycle, today)).sort((a, b) => compare(b.cycle, a.cycle));
  return open[0] ? (open[0].latest ?? open[0].cycle) : null;
}

export function environmentIssues(input: { declared: DeclaredRuntime[]; servers: ProductionServer[]; eol: EolData; today: string }): EnvironmentIssue[] {
  const { declared, servers, eol, today } = input;
  const issues: EnvironmentIssue[] = [];
  const liveRuntimes = new Set<RuntimeName>();

  const runtimeEol = (runtime: RuntimeName, version: string, where: string, suffix: string): boolean => {
    const cycles = eol[RUNTIME_PRODUCT[runtime]];
    const cycle = cycles && cycleOf(cycles, version);
    if (!cycles || !cycle || !ended(cycle, today)) return false;
    const target = newestSupported(cycles, today);
    issues.push({
      kind: 'runtime_eol', advisoryId: `eol:${runtime}:${cycle.cycle}${suffix}`, packageName: runtime, installedVersion: version, fixedVersion: target, severity: 'high',
      message: { kind: 'runtime_eol', params: { runtime: RUNTIME_LABEL[runtime], cycle: cycle.cycle, date: typeof cycle.eol === 'string' ? cycle.eol : '', where, target: target ?? '' } },
    });
    return true;
  };

  for (const server of servers) {
    const suffix = `@${server.host}`;
    for (const [runtime, version] of Object.entries(server.environment?.runtimes ?? {}) as Array<[RuntimeName, string]>) {
      liveRuntimes.add(runtime);
      const label = RUNTIME_LABEL[runtime];
      if (!runtimeEol(runtime, version, server.host, suffix)) {
        const cycle = eol[RUNTIME_PRODUCT[runtime]] && cycleOf(eol[RUNTIME_PRODUCT[runtime]]!, version);
        if (cycle?.latest && parts(version).length >= 3 && compare(version, cycle.latest) < 0) {
          issues.push({
            kind: 'runtime_patch', advisoryId: `patch:${runtime}:${cycle.latest}${suffix}`, packageName: runtime, installedVersion: version, fixedVersion: cycle.latest, severity: 'medium',
            message: { kind: 'runtime_patch', params: { host: server.host, runtime: label, version, latest: cycle.latest, cycle: cycle.cycle } },
          });
        }
      }
      const wanted = declared.filter((entry) => entry.runtime === runtime);
      const differs = wanted.find((entry) => !meets(version, entry.version));
      if (differs) {
        issues.push({
          kind: 'drift', advisoryId: `drift:${runtime}${suffix}`, packageName: runtime, installedVersion: version, fixedVersion: differs.version, severity: 'medium',
          message: { kind: 'drift', params: { host: server.host, runtime: label, version, file: differs.sourceFile, declared: differs.version } },
        });
      }
    }

    const os = server.os;
    if (os && (os.id === 'debian' || os.id === 'ubuntu')) {
      const label = OS_LABEL[os.id]!;
      const cycle = eol[os.id] && cycleOf(eol[os.id]!, os.version);
      if (cycle && ended(cycle, today)) {
        issues.push({
          kind: 'os_eol', advisoryId: `eol:${os.id}:${cycle.cycle}${suffix}`, packageName: os.id, installedVersion: os.version, fixedVersion: newestSupported(eol[os.id]!, today), severity: 'high',
          message: { kind: 'os_eol', params: { host: server.host, os: label, version: os.version, date: typeof cycle.eol === 'string' ? cycle.eol : '' } },
        });
      }
      const updates = server.environment?.securityUpdates ?? [];
      if (updates.length) {
        const shown = updates.slice(0, 20).map((update) => update.name).join(', ') + (updates.length > 20 ? ', …' : ''); // i18n-ignore
        issues.push({
          kind: 'os_updates', advisoryId: `updates${suffix}`, packageName: os.id, installedVersion: os.version, fixedVersion: null, severity: 'medium',
          message: { kind: 'os_updates', params: { host: server.host, count: String(updates.length), packages: shown } },
        });
      }
    }
    if (server.environment?.rebootRequired) {
      issues.push({
        kind: 'os_reboot', advisoryId: `reboot${suffix}`, packageName: 'linux', installedVersion: server.environment.kernel ?? '', fixedVersion: null, severity: 'low', // i18n-ignore
        message: { kind: 'os_reboot', params: { host: server.host } },
      });
    }
  }

  // With no server telling what runs, the version the code builds on is the best knowledge.
  for (const entry of declared) {
    if (entry.exact && !liveRuntimes.has(entry.runtime)) runtimeEol(entry.runtime, entry.version, entry.sourceFile, '');
  }
  return issues;
}

/** The title and summary of an environment finding, in the language of the current request. */
export function environmentText(message: EnvironmentMessage): { title: string; summary: string } {
  const p = message.params;
  const v = (key: string): string => p[key] ?? '';
  switch (message.kind) {
    case 'runtime_eol':
      return {
        title: m.srv_security_env_runtime_eol_title({ runtime: v('runtime'), cycle: v('cycle') }),
        summary: m.srv_security_env_runtime_eol_summary({ runtime: v('runtime'), cycle: v('cycle'), date: formatDate(v('date')), where: v('where'), target: v('target') }),
      };
    case 'runtime_patch':
      return {
        title: m.srv_security_env_runtime_patch_title({ runtime: v('runtime'), version: v('version'), latest: v('latest') }),
        summary: m.srv_security_env_runtime_patch_summary({ host: v('host'), runtime: v('runtime'), version: v('version'), latest: v('latest'), cycle: v('cycle') }),
      };
    case 'drift':
      return {
        title: m.srv_security_env_drift_title({ runtime: v('runtime'), version: v('version'), declared: v('declared') }),
        summary: m.srv_security_env_drift_summary({ host: v('host'), runtime: v('runtime'), version: v('version'), file: v('file'), declared: v('declared') }),
      };
    case 'os_eol':
      return {
        title: m.srv_security_env_os_eol_title({ os: v('os'), version: v('version') }),
        summary: m.srv_security_env_os_eol_summary({ host: v('host'), os: v('os'), version: v('version'), date: formatDate(v('date')) }),
      };
    case 'os_updates':
      return {
        title: m.srv_security_env_updates_title({ host: v('host'), count: Number(v('count')).toLocaleString(getLocale()) }),
        summary: m.srv_security_env_updates_summary({ packages: v('packages') }),
      };
    case 'os_reboot':
      return { title: m.srv_security_env_reboot_title({ host: v('host') }), summary: m.srv_security_env_reboot_summary() };
  }
}
