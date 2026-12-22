/**
 * Orqestria Security Intelligence:
 * - Orchestratable security data sources (Orqestria Central Feed, OSV.dev, CISA KEV, GitHub
 *   Security Advisories, and custom HTTPS JSON feeds) synchronized hourly.
 * - Zero-binary Project Technology Inventory (SBOM) extracted from committed lockfiles and
 *   manifests (package-lock.json, pnpm-lock.yaml, yarn.lock, composer.lock, requirements.txt,
 *   pyproject.toml, Cargo.lock).
 * - Deterministic component + version matching (0 LLM tokens) and CISA KEV correlation.
 * - Supervised agent remediation workflow (monitor, auto_investigate, auto_fix) wired into
 *   WorkItemStore and Orchestrator, with untrusted advisory content fenced as data.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, openSync, closeSync, constants, fstatSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import type { NoticeService } from './notices.ts';
import { buildAppSurface, type AppSurfaceView } from './appSurface.ts';
import { isCodeManifest, isTopologySource, SOURCE_FILE_LIMIT, SOURCE_BYTE_LIMIT, SOURCE_TOTAL_LIMIT } from './sourceTopology.ts';
import { composeReferences } from './composeProject.ts';
import { extractAppTopology, isComposeFile, topologySurface, type AppTopology, type TopologyIssue } from './appTopology.ts';
import { now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import { git } from './git.ts';
import { withBaseLocale } from './locale.ts';
import type { Orchestrator } from './orchestrator.ts';
import type { Project, ProjectRegistry } from './projects.ts';
import type { WorkItem, WorkItemStore } from './workItems.ts';
import type { ProductionServer } from './publish/production.ts';
import {
  CODE_FIXABLE_ISSUES, RUNTIME_FILES, declaredRuntimes, environmentIssues, environmentText, eolProducts,
  type DeclaredRuntime, type EnvironmentMessage, type EnvironmentIssue, type EolCycle, type EolData, type EolProduct,
} from './securityEnvironment.ts';

export type SecurityMode = 'monitor' | 'auto_investigate' | 'auto_fix';
export const SECURITY_MODES: readonly SecurityMode[] = ['monitor', 'auto_investigate', 'auto_fix'];
export type SecuritySeverity = 'critical' | 'high' | 'medium' | 'low';
export type SecuritySourceKind = 'orqestria' | 'osv' | 'kev' | 'ghsa' | 'custom';
export type SecurityEcosystem = 'npm' | 'composer' | 'pypi' | 'cargo' | 'go';
/** A finding is about a package of an ecosystem, or about the production environment (securityEnvironment.ts). */
export type SecurityFindingEcosystem = SecurityEcosystem | 'environment';
export type SecurityFindingStatus = 'open' | 'investigating' | 'waiting_approval' | 'fixing' | 'resolved' | 'dismissed';
export type SecurityReachability = 'unknown' | 'reachable' | 'not_reachable' | 'verified_safe';

export type SecurityFetch = (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

const ACTOR = 'security';
const MODE_SETTING_KEY = 'security.mode';
const EOL_URL = 'https://endoflife.date/api/'; // i18n-ignore
/** Findings about the production environment rather than a package; they are not resolved by a package scan. */
const ENVIRONMENT = 'environment';
export const SECURITY_SYNC_INTERVAL_MS = 60 * 60_000;

export interface SecuritySourceView {
  id: string;
  name: string;
  kind: SecuritySourceKind;
  url: string;
  enabled: boolean;
  builtin: boolean;
  lastSyncedAt: string | null;
  lastError: string | null;
  advisoryCount: number;
}

export interface SecurityAdvisoryRecord {
  id: string;
  aliases: string[];
  sourceId: string;
  ecosystem: SecurityEcosystem;
  packageName: string;
  title: string;
  summary: string;
  severity: SecuritySeverity;
  vulnerableRange: string;
  fixedVersion: string | null;
  exploitedKev: boolean;
  publishedAt: string;
}

export interface SecurityFeedPayload {
  generatedAt: string;
  sources: string[];
  advisories: SecurityAdvisoryRecord[];
}

export interface ProjectComponent {
  ecosystem: SecurityEcosystem;
  name: string;
  version: string;
  sourceFile: string;
  /** Set when the project names the package itself (manifest or lockfile root), not only pulls it in. */
  direct?: true;
  /** Set when only development pulls the package in (devDependencies, require-dev): it does not ship. */
  dev?: true;
}

export interface SecurityFindingView {
  id: string;
  projectId: string;
  projectName: string;
  advisoryId: string;
  ecosystem: SecurityFindingEcosystem;
  packageName: string;
  installedVersion: string;
  fixedVersion: string | null;
  severity: SecuritySeverity;
  exploitedKev: boolean;
  title: string;
  summary: string;
  status: SecurityFindingStatus;
  reachability: SecurityReachability;
  evidence: string | null;
  workItemId: string | null;
  leadAgentName: string | null;
  detectedCommit: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Only development uses the package: it does not reach the running application. */
  devOnly: boolean;
  /** Needs someone: the package ships and the problem is critical, high or exploited. Others are notices. */
  urgent: boolean;
}

export interface ProjectSecurityInventoryView {
  projectId: string;
  projectName: string;
  commitSha: string | null;
  scannedAt: string | null;
  packageCount: number;
  ecosystems: SecurityEcosystem[];
  lockfiles: string[];
  activeFindings: number;
}

/** The production environment of a project: what the code declares and what its live servers report. */
export interface ProjectEnvironmentView {
  projectId: string;
  checkedAt: string;
  declared: DeclaredRuntime[];
  servers: ProductionServer[];
}

export interface SecurityOverview {
  active: boolean;
  mode: SecurityMode;
  projectModes: Record<string, SecurityMode>;
  lastSyncedAt: string | null;
  summary: {
    monitoredProjects: number;
    actionRequired: number;
    resolvedCount: number;
  };
  findings: SecurityFindingView[];
  sources: SecuritySourceView[];
  inventory: ProjectSecurityInventoryView[];
  /** One application structure map per project. */
  attackSurface: AppSurfaceView[];
  environments: ProjectEnvironmentView[];
}

// ------------------------------------------------------------------ Semver & range evaluation

function parseSemver(raw: string): [number, number, number] | null {
  const cleaned = raw.trim().replace(/^[vV=]+/, '');
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(cleaned);
  if (!match) return null;
  return [Number(match[1] ?? 0), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

export function compareSemver(a: string, b: string): number {
  const va = parseSemver(a);
  const vb = parseSemver(b);
  if (!va || !vb) return a.localeCompare(b);
  for (let i = 0; i < 3; i++) {
    if (va[i]! !== vb[i]!) return va[i]! < vb[i]! ? -1 : 1;
  }
  return 0;
}

function satisfiesToken(version: string, token: string): boolean {
  const t = token.trim();
  if (!t || t === '*') return true;
  const match = /^(<=|>=|<|>|=)?\s*(.+)$/.exec(t);
  if (!match) return false;
  const op = match[1] ?? '=';
  const target = match[2]!.trim();
  if (!parseSemver(version) || !parseSemver(target)) return false;
  const cmp = compareSemver(version, target);
  if (op === '<') return cmp < 0;
  if (op === '<=') return cmp <= 0;
  if (op === '>') return cmp > 0;
  if (op === '>=') return cmp >= 0;
  return cmp === 0;
}

/** Evaluates whether `version` falls inside a vulnerability range such as `>=14.0.0 <15.2.3 || <13.5.0`. */
export function satisfiesVulnerableRange(version: string, range: string): boolean {
  if (!parseSemver(version) || !range.trim()) return false;
  const branches = range.split('||').map((part) => part.trim()).filter(Boolean);
  for (const branch of branches) {
    const tokens = branch
      .replace(/,/g, ' ')
      .replace(/(<=|>=|<|>|=)\s+/g, '$1')
      .split(/\s+/)
      .filter(Boolean);
    if (tokens.length > 0 && tokens.every((tok) => satisfiesToken(version, tok))) {
      return true;
    }
  }
  return false;
}

/** Packages a project only develops with: every copy of them is a development dependency. */
export function devOnlyPackages(components: readonly ProjectComponent[]): Set<string> {
  const shipped = new Set<string>();
  const dev = new Set<string>();
  for (const c of components) (c.dev ? dev : shipped).add(`${c.ecosystem}:${c.name.toLowerCase()}`);
  return new Set([...dev].filter((key) => !shipped.has(key)));
}

/** The fixed version a range names for `version`: the `<X` bound of the branch that holds it. */
export function fixedVersionFor(version: string, range: string): string | null {
  for (const branch of range.split('||')) {
    if (!satisfiesVulnerableRange(version, branch)) continue;
    const bound = /(?:^|\s)<\s*([^=\s][^\s]*)/.exec(branch.trim());
    if (bound) return bound[1]!;
  }
  return null;
}

// ------------------------------------------------------------------ OSV.dev records

const OSV_ECOSYSTEM: Record<SecurityEcosystem, string> = { npm: 'npm', composer: 'Packagist', pypi: 'PyPI', cargo: 'crates.io', go: 'Go' }; // i18n-ignore
const OSV_BATCH = 1000;
const OSV_PARALLEL = 8;

interface OsvVuln {
  id?: unknown;
  aliases?: unknown;
  summary?: unknown;
  details?: unknown;
  published?: unknown;
  withdrawn?: unknown;
  severity?: Array<{ type?: unknown; score?: unknown }>;
  database_specific?: { severity?: unknown };
  affected?: Array<{
    package?: { ecosystem?: unknown; name?: unknown };
    ranges?: Array<{ type?: unknown; events?: Array<Record<string, unknown>> }>;
    versions?: unknown;
    ecosystem_specific?: { severity?: unknown };
  }>;
}

function severityWord(raw: unknown): SecuritySeverity | null {
  const word = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (word === 'critical' || word === 'high' || word === 'low') return word;
  if (word === 'moderate' || word === 'medium') return 'medium';
  return null;
}

/** CVSS v3.x base score from its vector, as the specification computes it. */
export function cvss3Score(vector: string): number | null {
  const metrics = new Map(vector.split('/').map((part) => part.split(':') as [string, string]));
  const changed = metrics.get('S') === 'C';
  const weights: Record<string, Record<string, number>> = {
    AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
    AC: { L: 0.77, H: 0.44 },
    PR: { N: 0.85, L: changed ? 0.68 : 0.62, H: changed ? 0.5 : 0.27 },
    UI: { N: 0.85, R: 0.62 },
    C: { H: 0.56, L: 0.22, N: 0 },
    I: { H: 0.56, L: 0.22, N: 0 },
    A: { H: 0.56, L: 0.22, N: 0 },
  };
  const w: Record<string, number> = {};
  for (const [key, table] of Object.entries(weights)) {
    const value = table[metrics.get(key) ?? ''];
    if (value === undefined) return null;
    w[key] = value;
  }
  const iss = 1 - (1 - w.C!) * (1 - w.I!) * (1 - w.A!);
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15 : 6.42 * iss;
  if (impact <= 0) return 0;
  const exploitability = 8.22 * w.AV! * w.AC! * w.PR! * w.UI!;
  const roundUp = (x: number) => Math.ceil(Math.round(x * 100000) / 10000) / 10;
  return roundUp(Math.min((changed ? 1.08 : 1) * (impact + exploitability), 10));
}

function osvSeverity(vuln: OsvVuln): SecuritySeverity {
  const named = severityWord(vuln.database_specific?.severity)
    ?? (vuln.affected ?? []).map((a) => severityWord(a.ecosystem_specific?.severity)).find(Boolean);
  if (named) return named;
  for (const entry of vuln.severity ?? []) {
    if (entry.type !== 'CVSS_V3' || typeof entry.score !== 'string') continue;
    const score = cvss3Score(entry.score);
    if (score === null) continue;
    return score >= 9 ? 'critical' : score >= 7 ? 'high' : score >= 4 ? 'medium' : 'low';
  }
  // Unrated: kept high, so it is not quietly ranked below rated ones.
  return 'high';
}

/** The affected ranges an OSV record gives for one package, in this module's range syntax. */
function osvRanges(vuln: OsvVuln, ecosystem: SecurityEcosystem, name: string): string[] {
  const branches: string[] = [];
  for (const affected of vuln.affected ?? []) {
    if (affected.package?.ecosystem !== OSV_ECOSYSTEM[ecosystem]) continue;
    if (typeof affected.package?.name !== 'string' || affected.package.name.toLowerCase() !== name.toLowerCase()) continue;
    for (const range of affected.ranges ?? []) {
      if (range.type !== 'SEMVER' && range.type !== 'ECOSYSTEM') continue;
      let from: string | null = null;
      let open = false;
      for (const event of range.events ?? []) {
        const lower = from && from !== '0' ? `>=${from}` : '';
        if (typeof event.introduced === 'string') {
          from = event.introduced;
          open = true;
        } else if (typeof event.fixed === 'string' && open) {
          branches.push(`${lower} <${event.fixed}`.trim());
          open = false;
        } else if (typeof event.last_affected === 'string' && open) {
          branches.push(`${lower} <=${event.last_affected}`.trim());
          open = false;
        }
      }
      if (open) branches.push(from && from !== '0' ? `>=${from}` : '*');
    }
    if (Array.isArray(affected.versions)) {
      for (const v of affected.versions) if (typeof v === 'string') branches.push(`=${v}`);
    }
  }
  return branches;
}

async function eachLimited<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await work(items[next++]!);
  });
  await Promise.all(lanes);
}

// ------------------------------------------------------------------ Lockfile & manifest parsing

const MANIFEST_FILES = [
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'package.json',
  'composer.lock',
  'composer.json',
  'requirements.txt',
  'pyproject.toml',
  'Cargo.lock',
  ...RUNTIME_FILES,
] as const;

function cleanVersion(raw: string): string | null {
  const trimmed = raw.trim().replace(/^[vV^~>=<]+/, '').trim();
  const match = /^(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)/.exec(trimmed);
  return match ? match[1]! : null;
}

export function parseProjectComponents(files: ReadonlyArray<{ path: string; content: string }>): ProjectComponent[] {
  // Every locked version counts: a nested copy of a package can be the vulnerable one.
  const seen = new Map<string, ProjectComponent>();
  const add = (ecosystem: SecurityEcosystem, name: string, rawVersion: string, sourceFile: string, dev = false) => {
    const version = cleanVersion(rawVersion);
    const pkg = name.trim();
    if (!pkg || !version) return;
    const key = `${ecosystem}:${pkg}@${version}`;
    const known = seen.get(key);
    // Shipped anywhere is shipped.
    if (known) {
      if (known.dev && !dev) delete known.dev;
      return;
    }
    seen.set(key, dev ? { ecosystem, name: pkg, version, sourceFile, dev: true } : { ecosystem, name: pkg, version, sourceFile });
  };
  // A manifest range (package.json, composer.json) stands in only for a package no lockfile pins.
  const ranged: Array<[SecurityEcosystem, string, string, string, boolean]> = [];
  const addRange = (ecosystem: SecurityEcosystem, name: string, rawVersion: string, sourceFile: string, dev: boolean) => {
    ranged.push([ecosystem, name, rawVersion, sourceFile, dev]);
  };
  const directKeys = new Set<string>();
  const markDirect = (ecosystem: SecurityEcosystem, names: Iterable<string>) => {
    for (const name of names) directKeys.add(`${ecosystem}:${name.trim()}`);
  };

  for (const file of files) {
    const base = file.path.split('/').at(-1) ?? file.path;
    try {
      if (base === 'package-lock.json') {
        const parsed = JSON.parse(file.content) as {
          packages?: Record<string, { name?: string; version?: string; dev?: boolean; devOptional?: boolean; dependencies?: Record<string, string>; devDependencies?: Record<string, string> }>;
          dependencies?: Record<string, { version?: string }>;
        };
        const root = parsed.packages?.[''];
        if (root) markDirect('npm', [...Object.keys(root.dependencies ?? {}), ...Object.keys(root.devDependencies ?? {})]);
        if (parsed.packages && typeof parsed.packages === 'object') {
          for (const [key, val] of Object.entries(parsed.packages)) {
            if (!key || !val || typeof val.version !== 'string') continue;
            const idx = key.lastIndexOf('node_modules/');
            const pkgName = val.name ?? (idx >= 0 ? key.slice(idx + 'node_modules/'.length) : key);
            if (pkgName) add('npm', pkgName, val.version, file.path, Boolean(val.dev || val.devOptional));
          }
        }
        if (parsed.dependencies && typeof parsed.dependencies === 'object') {
          for (const [pkgName, val] of Object.entries(parsed.dependencies)) {
            if (val && typeof val.version === 'string') add('npm', pkgName, val.version, file.path);
          }
        }
      } else if (base === 'package.json') {
        const parsed = JSON.parse(file.content) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        for (const [group, dev] of [[parsed.dependencies, false], [parsed.devDependencies, true]] as const) {
          if (!group || typeof group !== 'object') continue;
          markDirect('npm', Object.keys(group));
          for (const [pkgName, ver] of Object.entries(group)) {
            if (typeof ver === 'string') addRange('npm', pkgName, ver, file.path, dev);
          }
        }
      } else if (base === 'pnpm-lock.yaml') {
        const re = /^\s{2,4}['"]?\/?(@?[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)?)@(\d+\.\d+\.\d+[^('":\s]*)/gm;
        let match: RegExpExecArray | null;
        while ((match = re.exec(file.content)) !== null) {
          add('npm', match[1]!, match[2]!, file.path);
        }
      } else if (base === 'yarn.lock') {
        const blocks = file.content.split(/\n{2,}/);
        for (const block of blocks) {
          const head = /^"?(@?[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)?)@[^:\n]+:/m.exec(block);
          const ver = /^\s+version\s+"?(\d+\.\d+\.\d+[^"\s]*)"?/m.exec(block);
          if (head && ver) add('npm', head[1]!, ver[1]!, file.path);
        }
      } else if (base === 'composer.lock') {
        const parsed = JSON.parse(file.content) as {
          packages?: Array<{ name?: string; version?: string }>;
          'packages-dev'?: Array<{ name?: string; version?: string }>;
        };
        for (const [list, dev] of [[parsed.packages, false], [parsed['packages-dev'], true]] as const) {
          if (!Array.isArray(list)) continue;
          for (const item of list) {
            if (item && typeof item.name === 'string' && typeof item.version === 'string') {
              add('composer', item.name, item.version, file.path, dev);
            }
          }
        }
      } else if (base === 'composer.json') {
        const parsed = JSON.parse(file.content) as {
          require?: Record<string, string>;
          'require-dev'?: Record<string, string>;
        };
        for (const [group, dev] of [[parsed.require, false], [parsed['require-dev'], true]] as const) {
          if (!group || typeof group !== 'object') continue;
          markDirect('composer', Object.keys(group));
          for (const [pkgName, ver] of Object.entries(group)) {
            if (pkgName !== 'php' && !pkgName.startsWith('ext-') && typeof ver === 'string') {
              addRange('composer', pkgName, ver, file.path, dev);
            }
          }
        }
      } else if (base === 'requirements.txt') {
        for (const rawLine of file.content.split('\n')) {
          const line = rawLine.split('#')[0]!.trim();
          const match = /^([a-zA-Z0-9._-]+)\s*(?:==|>=|~=)\s*([0-9]+\.[0-9]+(?:\.[0-9]+)?)/.exec(line);
          if (match) {
            add('pypi', match[1]!.toLowerCase(), match[2]!, file.path);
            markDirect('pypi', [match[1]!.toLowerCase()]);
          }
        }
      } else if (base === 'pyproject.toml') {
        const re = /["']?([a-zA-Z0-9._-]+)["']?\s*(?:==|>=|~=|=\s*["']\^?)\s*([0-9]+\.[0-9]+(?:\.[0-9]+)?)/g;
        let match: RegExpExecArray | null;
        while ((match = re.exec(file.content)) !== null) {
          const name = match[1]!.toLowerCase();
          if (name !== 'python' && name !== 'version') {
            add('pypi', name, match[2]!, file.path);
            markDirect('pypi', [name]);
          }
        }
      } else if (base === 'Cargo.lock') {
        const blocks = file.content.split('[[package]]');
        for (const block of blocks) {
          const name = /^\s*name\s*=\s*"([^"]+)"/m.exec(block);
          const ver = /^\s*version\s*=\s*"([^"]+)"/m.exec(block);
          if (name && ver) add('cargo', name[1]!, ver[1]!, file.path);
        }
      }
    } catch {
      // Ignore malformed manifest files during scan
    }
  }
  const pinned = new Set([...seen.values()].map((c) => `${c.ecosystem}:${c.name}`));
  for (const [ecosystem, name, rawVersion, sourceFile, dev] of ranged) {
    if (!pinned.has(`${ecosystem}:${name.trim()}`)) add(ecosystem, name, rawVersion, sourceFile, dev);
  }
  return [...seen.values()].map((c) => (directKeys.has(`${c.ecosystem}:${c.name}`) ? { ...c, direct: true as const } : c));
}

// ------------------------------------------------------------------ Service

export interface SecurityDeps {
  db: Db;
  events: EventStore;
  projects: ProjectRegistry;
  workItems: WorkItemStore;
  orchestrator: Orchestrator;
  notices: NoticeService;
  fetch?: SecurityFetch;
  /** The project's live servers, asked on each scan (publish/production.ts). */
  production?: (projectId: string) => Promise<ProductionServer[]>;
}

interface SourceRow {
  id: string;
  name: string;
  kind: SecuritySourceKind;
  url: string;
  enabled: number;
  builtin: number;
  last_synced_at: string | null;
  last_error: string | null;
  advisory_count: number;
}

interface AdvisoryRow {
  id: string;
  aliases: string;
  source_id: string;
  ecosystem: SecurityEcosystem;
  package_name: string;
  title: string;
  summary: string;
  severity: SecuritySeverity;
  vulnerable_range: string;
  fixed_version: string | null;
  exploited_kev: number;
  published_at: string;
}

interface FindingRow {
  id: string;
  project_id: string;
  advisory_id: string;
  ecosystem: SecurityFindingEcosystem;
  package_name: string;
  installed_version: string;
  fixed_version: string | null;
  severity: SecuritySeverity;
  exploited_kev: number;
  title: string;
  summary: string;
  status: SecurityFindingStatus;
  reachability: SecurityReachability;
  evidence: string | null;
  work_item_id: string | null;
  detected_commit: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
  message_json: string | null;
}

export class SecurityService {
  private readonly d: SecurityDeps;
  private readonly fetchImpl: SecurityFetch;
  private timer: NodeJS.Timeout | null = null;

  constructor(deps: SecurityDeps) {
    this.d = deps;
    this.fetchImpl = deps.fetch ?? ((url, init) => fetch(url, init));
  }

  mode(projectId?: string): SecurityMode {
    if (projectId) {
      const mode = this.d.projects.get(projectId).settings.securityMode;
      if (SECURITY_MODES.includes(mode as SecurityMode)) return mode as SecurityMode;
    }
    const row = this.d.db.prepare('SELECT value FROM settings WHERE key = ?').get(MODE_SETTING_KEY) as { value: string } | undefined;
    if (row) {
      try {
        const parsed = JSON.parse(row.value) as string;
        if (SECURITY_MODES.includes(parsed as SecurityMode)) return parsed as SecurityMode;
      } catch {
        if (SECURITY_MODES.includes(row.value as SecurityMode)) return row.value as SecurityMode;
      }
    }
    return 'auto_investigate';
  }

  setMode(mode: SecurityMode, actor: string): SecurityMode {
    if (!SECURITY_MODES.includes(mode)) {
      throw new DomainError('validation_error', m.srv_security_mode_invalid());
    }
    transaction(this.d.db, () => {
      this.d.db
        .prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
        .run(MODE_SETTING_KEY, JSON.stringify(mode), now());
      this.d.events.append({ projectId: null, type: 'security.mode_updated', payload: { mode }, actor });
    });
    return mode;
  }

  setProjectMode(projectId: string, mode: SecurityMode, actor: string): SecurityMode {
    if (!SECURITY_MODES.includes(mode)) {
      throw new DomainError('validation_error', m.srv_security_mode_invalid());
    }
    const project = this.d.projects.get(projectId);
    this.d.projects.update(projectId, { settings: { ...project.settings, securityMode: mode } }, actor);
    return mode;
  }

  sources(): SecuritySourceView[] {
    const rows = this.d.db.prepare('SELECT * FROM security_sources ORDER BY builtin DESC, created_at ASC').all() as unknown as SourceRow[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      url: r.url,
      enabled: r.enabled === 1,
      builtin: r.builtin === 1,
      lastSyncedAt: r.last_synced_at,
      lastError: r.last_error,
      advisoryCount: r.advisory_count,
    }));
  }

  toggleSource(id: string, enabled: boolean, actor: string): SecuritySourceView {
    const existing = this.d.db.prepare('SELECT * FROM security_sources WHERE id = ?').get(id) as SourceRow | undefined;
    if (!existing) throw new DomainError('not_found', m.srv_security_source_not_found());
    transaction(this.d.db, () => {
      this.d.db.prepare('UPDATE security_sources SET enabled = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, now(), id);
      this.d.events.append({ projectId: null, type: 'security.source_toggled', payload: { sourceId: id, enabled }, actor });
    });
    return this.sources().find((s) => s.id === id)!;
  }

  addSource(input: { name: string; url: string }, actor: string): SecuritySourceView {
    let parsed: URL;
    try {
      parsed = new URL(input.url.trim());
    } catch {
      throw new DomainError('validation_error', m.srv_security_source_url_invalid());
    }
    if (parsed.protocol !== 'https:') {
      throw new DomainError('validation_error', m.srv_security_source_url_invalid());
    }
    const id = `custom-${randomUUID().slice(0, 8)}`;
    const timestamp = now();
    transaction(this.d.db, () => {
      this.d.db
        .prepare(`
          INSERT INTO security_sources (id, name, kind, url, enabled, builtin, advisory_count, created_at, updated_at)
          VALUES (?, ?, 'custom', ?, 1, 0, 0, ?, ?)
        `)
        .run(id, input.name.trim() || parsed.hostname, parsed.toString(), timestamp, timestamp);
      this.d.events.append({ projectId: null, type: 'security.source_added', payload: { sourceId: id, name: input.name.trim(), url: parsed.toString() }, actor });
    });
    return this.sources().find((s) => s.id === id)!;
  }

  removeSource(id: string, actor: string): void {
    const existing = this.d.db.prepare('SELECT * FROM security_sources WHERE id = ?').get(id) as SourceRow | undefined;
    if (!existing) throw new DomainError('not_found', m.srv_security_source_not_found());
    if (existing.builtin === 1) throw new DomainError('conflict', m.srv_security_source_builtin_delete());
    transaction(this.d.db, () => {
      this.d.db.prepare('DELETE FROM security_sources WHERE id = ?').run(id);
      this.d.events.append({ projectId: null, type: 'security.source_removed', payload: { sourceId: id }, actor });
    });
  }

  /** Normalized JSON feed served at GET /api/security/feed.json. */
  feed(): SecurityFeedPayload {
    const rows = this.d.db.prepare('SELECT * FROM security_advisories ORDER BY exploited_kev DESC, published_at DESC').all() as unknown as AdvisoryRow[];
    const advisories: SecurityAdvisoryRecord[] = rows.map((r) => ({
      id: r.id,
      aliases: JSON.parse(r.aliases) as string[],
      sourceId: r.source_id,
      ecosystem: r.ecosystem,
      packageName: r.package_name,
      title: r.title,
      summary: r.summary,
      severity: r.severity,
      vulnerableRange: r.vulnerable_range,
      fixedVersion: r.fixed_version,
      exploitedKev: r.exploited_kev === 1,
      publishedAt: r.published_at,
    }));
    return {
      generatedAt: now(),
      sources: this.sources().filter((s) => s.enabled).map((s) => s.id),
      advisories,
    };
  }

  /** Cached, project-scoped agent read. It never reconciles work-item state or refreshes a feed. */
  projectSnapshot(projectId: string, section: 'sync' | 'findings' | 'finding', findingId?: string) {
    const project = this.d.projects.get(projectId);
    const scan = this.d.db.prepare(`
      SELECT commit_sha, components_json, scanned_at FROM security_project_scans WHERE project_id = ?
    `).get(projectId) as { commit_sha: string | null; components_json: string; scanned_at: string } | undefined;
    const components = scan ? JSON.parse(scan.components_json) as ProjectComponent[] : [];
    const devOnly = devOnlyPackages(components);
    const rows = section === 'sync' ? [] : this.d.db.prepare(`
      SELECT * FROM security_findings WHERE project_id = ? AND (? IS NULL OR id = ?)
      ORDER BY exploited_kev DESC, CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, updated_at DESC, id
    `).all(projectId, findingId ?? null, findingId ?? null) as unknown as FindingRow[];
    return {
      mode: this.mode(projectId),
      scan: scan ? {
        commitSha: scan.commit_sha,
        scannedAt: scan.scanned_at,
        packageCount: new Set(components.map(c => `${c.ecosystem}:${c.name}`)).size,
        ecosystems: [...new Set(components.map(c => c.ecosystem))].sort(),
        lockfiles: [...new Set(components.map(c => c.sourceFile))].sort(),
      } : null,
      findings: rows.map(row => this.toFindingView(row, project.name, devOnly, false)),
    };
  }

  overview(): SecurityOverview {
    this.reconcileWorkItemStates();
    const projects = this.d.projects.list();
    const projectById = new Map(projects.map((p) => [p.id, p]));
    const sources = this.sources();
    const findingRows = this.d.db
      .prepare('SELECT * FROM security_findings ORDER BY exploited_kev DESC, CASE severity WHEN \'critical\' THEN 0 WHEN \'high\' THEN 1 WHEN \'medium\' THEN 2 ELSE 3 END, updated_at DESC')
      .all() as unknown as FindingRow[];

    const scanRows = this.d.db.prepare('SELECT * FROM security_project_scans').all() as Array<{
      project_id: string;
      commit_sha: string | null;
      components_json: string;
      topology_json: string | null;
      scanned_at: string;
    }>;
    const scanByProject = new Map(scanRows.map((s) => [s.project_id, s]));
    const devOnlyByProject = new Map(scanRows.map((s) => [s.project_id, devOnlyPackages(JSON.parse(s.components_json) as ProjectComponent[])]));

    const findings: SecurityFindingView[] = findingRows
      .filter((f) => projectById.has(f.project_id))
      .map((f) => this.toFindingView(f, projectById.get(f.project_id)!.name, devOnlyByProject.get(f.project_id)));
    const componentsByProject = new Map<string, ProjectComponent[]>();

    const inventory: ProjectSecurityInventoryView[] = projects.map((p) => {
      const scan = scanByProject.get(p.id);
      const components = scan ? (JSON.parse(scan.components_json) as ProjectComponent[]) : [];
      componentsByProject.set(p.id, components);
      const ecosystems = [...new Set(components.map((c) => c.ecosystem))];
      const lockfiles = [...new Set(components.map((c) => c.sourceFile))];
      const activeFindings = findings.filter((f) => f.projectId === p.id && f.status !== 'resolved' && f.status !== 'dismissed').length;
      return {
        projectId: p.id,
        projectName: p.name,
        commitSha: scan?.commit_sha ?? null,
        scannedAt: scan?.scanned_at ?? null,
        packageCount: new Set(components.map((c) => `${c.ecosystem}:${c.name}`)).size,
        ecosystems,
        lockfiles,
        activeFindings,
      };
    });

    // One package to update is one thing to do, however many advisories it has.
    const actionRequired = new Set(findings
      .filter((f) => f.urgent && f.status !== 'resolved' && f.status !== 'dismissed')
      .map((f) => [f.projectId, f.ecosystem, f.packageName, f.installedVersion].join('\u0000'))).size; // i18n-ignore
    const resolvedCount = findings.filter((f) => f.status === 'resolved' || f.status === 'dismissed').length;
    const syncedDates = sources.map((s) => s.lastSyncedAt).filter((d): d is string => Boolean(d)).sort();

    const environments = (this.d.db.prepare('SELECT * FROM security_environments').all() as Array<{
      project_id: string; declared_json: string; servers_json: string; checked_at: string;
    }>)
      .filter((row) => projectById.has(row.project_id))
      .map((row) => ({
        projectId: row.project_id,
        checkedAt: row.checked_at,
        declared: JSON.parse(row.declared_json) as DeclaredRuntime[],
        servers: JSON.parse(row.servers_json) as ProductionServer[],
      }));

    return {
      active: sources.some((s) => s.enabled),
      mode: this.mode(),
      projectModes: Object.fromEntries(projects.map((project) => [project.id, this.mode(project.id)])),
      lastSyncedAt: syncedDates.at(-1) ?? null,
      summary: {
        monitoredProjects: projects.length,
        actionRequired,
        resolvedCount,
      },
      findings,
      sources,
      inventory,
      attackSurface: inventory.map((inv) => {
        const scan = scanByProject.get(inv.projectId);
        const active = findings.filter((f) => f.projectId === inv.projectId && f.urgent);
        if (scan?.topology_json) return topologySurface({
          projectId: inv.projectId, projectName: inv.projectName,
          topology: JSON.parse(scan.topology_json) as AppTopology, findings: active,
        });
        // Old snapshots have no configuration evidence. Never retain invented public exposure.
        const inferred = buildAppSurface({ projectId: inv.projectId, projectName: inv.projectName,
          components: componentsByProject.get(inv.projectId) ?? [], findings: active });
        return { ...inferred,
          nodes: inferred.nodes.filter(n => n.kind !== 'internet').map(n => ({ ...n, exposure: 'unknown' as const, evidence: 'inferred' as const })),
          edges: inferred.edges.filter(e => e.from !== 'internet' && e.kind !== 'hosts').map(e => ({ ...e, evidence: 'inferred' as const })),
          issues: [{ source: '.', code: 'unscanned' as const }],
        };
      }),
      environments,
    };
  }

  /** Synchronizes enabled security data sources and scans all registered projects. */
  async syncAndScan(actor = ACTOR): Promise<SecurityOverview> {
    const projects = this.d.projects.list();
    const projectComponents = new Map<string, { commitSha: string | null; components: ProjectComponent[]; declared: DeclaredRuntime[]; complete: boolean }>();
    for (const project of projects) {
      const scanned = await this.scanProjectComponents(project);
      projectComponents.set(project.id, scanned);
    }

    await this.syncSources(projectComponents);

    const advisories = this.d.db.prepare('SELECT * FROM security_advisories').all() as unknown as AdvisoryRow[];
    for (const project of projects) {
      const scanned = projectComponents.get(project.id)!;
      await this.evaluateProject(project, scanned.commitSha, scanned.components, advisories, actor, scanned.complete);
    }
    await this.checkEnvironments(projects, projectComponents, actor);

    return this.overview();
  }

  async prepareFix(findingId: string, actor: string): Promise<SecurityFindingView> {
    const row = this.d.db.prepare('SELECT * FROM security_findings WHERE id = ?').get(findingId) as FindingRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_security_finding_not_found());
    const project = this.d.projects.get(row.project_id);
    await this.ensureRemediationTask(row, project, 'auto_investigate', actor);
    const updated = this.d.db.prepare('SELECT * FROM security_findings WHERE id = ?').get(findingId) as unknown as FindingRow;
    return this.toFindingView(updated, project.name);
  }

  async approveFinding(findingId: string, actor: string): Promise<SecurityFindingView> {
    const row = this.d.db.prepare('SELECT * FROM security_findings WHERE id = ?').get(findingId) as FindingRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_security_finding_not_found());
    const project = this.d.projects.get(row.project_id);
    if (row.work_item_id && this.d.workItems.onBoard(row.work_item_id)) {
      const item = this.d.workItems.get(row.work_item_id);
      if (item.state === 'waiting_approval') {
        const openRun = this.d.orchestrator.openRun(item.id);
        const pending = openRun ? this.d.orchestrator.approvals(project.id, 'pending').find((a) => a.runId === openRun.id) : undefined;
        if (pending) {
          this.d.orchestrator.decideApproval(pending.id, 'approve', actor, 'Approved security remediation in Security Intelligence');
        }
      } else if (item.state === 'backlog' || item.state === 'ready') {
        this.d.workItems.update(item.id, { approvalPhases: [] }, actor);
        await this.d.orchestrator.startOrQueue(item.id, actor, { template: 'bug' });
      }
      this.d.db.prepare('UPDATE security_findings SET status = ?, updated_at = ? WHERE id = ?').run('fixing', now(), findingId);
    } else {
      await this.ensureRemediationTask(row, project, 'auto_fix', actor);
    }
    this.reconcileWorkItemStates();
    const updated = this.d.db.prepare('SELECT * FROM security_findings WHERE id = ?').get(findingId) as unknown as FindingRow;
    return this.toFindingView(updated, project.name);
  }

  dismissFinding(findingId: string, actor: string): SecurityFindingView {
    const row = this.d.db.prepare('SELECT * FROM security_findings WHERE id = ?').get(findingId) as FindingRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_security_finding_not_found());
    const project = this.d.projects.get(row.project_id);
    transaction(this.d.db, () => {
      this.d.db
        .prepare("UPDATE security_findings SET status = 'dismissed', reachability = 'not_reachable', updated_at = ? WHERE id = ?")
        .run(now(), findingId);
      this.d.events.append({ projectId: project.id, type: 'security.finding_dismissed', payload: { findingId, advisoryId: row.advisory_id }, actor });
    });
    const updated = this.d.db.prepare('SELECT * FROM security_findings WHERE id = ?').get(findingId) as unknown as FindingRow;
    return this.toFindingView(updated, project.name);
  }

  resolveFinding(findingId: string, actor: string): SecurityFindingView {
    const row = this.d.db.prepare('SELECT * FROM security_findings WHERE id = ?').get(findingId) as FindingRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_security_finding_not_found());
    const project = this.d.projects.get(row.project_id);
    const timestamp = now();
    transaction(this.d.db, () => {
      this.d.db
        .prepare("UPDATE security_findings SET status = 'resolved', reachability = 'verified_safe', resolved_at = ?, updated_at = ? WHERE id = ?")
        .run(timestamp, timestamp, findingId);
      this.d.events.append({ projectId: project.id, type: 'security.finding_resolved', payload: { findingId, advisoryId: row.advisory_id }, actor });
    });
    const updated = this.d.db.prepare('SELECT * FROM security_findings WHERE id = ?').get(findingId) as unknown as FindingRow;
    return this.toFindingView(updated, project.name);
  }

  startPolling(intervalMs = SECURITY_SYNC_INTERVAL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.syncAndScan(ACTOR).catch(() => undefined);
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ------------------------------------------------------------------ Internals

  private async scanProjectComponents(project: Project): Promise<{ commitSha: string | null; components: ProjectComponent[]; declared: DeclaredRuntime[]; complete: boolean }> {
    const head = await git(project.repoPath, ['rev-parse', 'HEAD'], { allowFailure: true, timeoutMs: 10_000 });
    let commitSha = head.exitCode === 0 ? head.stdout.trim() : null;
    const files: Array<{ path: string; content: string }> = [];
    const issues: TopologyIssue[] = [];
    const sourceFiles: Array<{ path: string; content: string }> = [];

    if (commitSha) {
      const listed = await git(project.repoPath, ['ls-tree', '-rz', '-l', commitSha], { allowFailure: true, timeoutMs: 15_000 });
      if (listed.exitCode === 0 && !listed.truncated) {
        const entries = listed.stdout.split('\0').flatMap(line => {
          const match = /^(\d+) blob [a-f0-9]+\s+(\d+)\t(.+)$/.exec(line);
          if (!match) return [];
          const [, mode, size, path] = match;
          return [{ mode, size: Number(size), path: path! }];
        });
        const byPath = new Map(entries.map(entry => [entry.path, entry]));
        const pending = entries.filter(entry => MANIFEST_FILES.some(name => entry.path === name || entry.path.endsWith(`/${name}`)) || isComposeFile(entry.path) || isCodeManifest(entry.path));
        const queued = new Set(pending.map(entry => entry.path));
        const composition = new Set(pending.filter(entry => isComposeFile(entry.path)).map(entry => entry.path));
        for (let index = 0; index < pending.length && index < 200; index++) {
          const entry = pending[index]!;
          if (entry.mode === '120000' || entry.size > 1_000_000) { issues.push({ source: entry.path, code: 'limit' }); continue; }
          const shown = await git(project.repoPath, ['show', `${commitSha}:${entry.path}`], { allowFailure: true, timeoutMs: 10_000, maxBytes: 1_000_000 });
          if (shown.exitCode === 0 && !shown.truncated) {
            const file = { path: entry.path, content: shown.stdout };
            files.push(file);
            if (composition.has(entry.path)) for (const path of composeReferences(file)) {
              if (queued.has(path)) continue;
              queued.add(path);
              const target = byPath.get(path);
              if (!target) { issues.push({ source: path, code: 'unsupported' }); continue; }
              composition.add(path);
              pending.push(target);
            }
          } else issues.push({ source: entry.path, code: 'invalid' });
        }
        if (pending.length > 200) issues.push({ source: '.', code: 'limit' });
        const sourceEntries = entries.filter(entry => isTopologySource(entry.path));
        if (sourceEntries.length > SOURCE_FILE_LIMIT) issues.push({ source: '.', code: 'limit' });
        let sourceBytes = 0;
        for (const entry of sourceEntries.slice(0, SOURCE_FILE_LIMIT)) {
          if (entry.mode === '120000' || entry.size > SOURCE_BYTE_LIMIT || sourceBytes + entry.size > SOURCE_TOTAL_LIMIT) {
            issues.push({ source: entry.path, code: 'limit' }); continue;
          }
          sourceBytes += entry.size;
          const shown = await git(project.repoPath, ['show', `${commitSha}:${entry.path}`], { allowFailure: true, timeoutMs: 10_000, maxBytes: SOURCE_BYTE_LIMIT });
          if (shown.exitCode === 0 && !shown.truncated) sourceFiles.push({ path: entry.path, content: shown.stdout });
          else issues.push({ source: entry.path, code: 'invalid' });
        }
      } else issues.push({ source: '.', code: 'limit' });
    }

    if (!files.length && !sourceFiles.length && !issues.length) {
      commitSha = null; // Root fallback is a working-copy snapshot, not evidence from HEAD.
      for (const name of [...MANIFEST_FILES, 'compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml']) {
        const full = join(project.repoPath, name);
        if (existsSync(full)) {
          let fd: number | undefined;
          try {
            fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            const stat = fstatSync(fd);
            if (!stat.isFile()) { issues.push({ source: name, code: 'invalid' }); continue; }
            if (stat.size > 1_000_000) { issues.push({ source: name, code: 'limit' }); continue; }
            const buffer = Buffer.alloc(1_000_001);
            const length = readSync(fd, buffer, 0, buffer.length, 0);
            if (length > 1_000_000) issues.push({ source: name, code: 'limit' });
            else files.push({ path: name, content: buffer.subarray(0, length).toString('utf8') });
          } catch {
            issues.push({ source: name, code: 'invalid' });
          } finally { if (fd !== undefined) closeSync(fd); }
        }
      }
    }

    const components = parseProjectComponents(files);
    const topology = extractAppTopology(files, parseProjectComponents, sourceFiles);
    topology.issues.push(...issues);
    const timestamp = now();
    this.d.db
      .prepare(`
        INSERT INTO security_project_scans (project_id, commit_sha, components_json, scanned_at, topology_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(project_id) DO UPDATE SET commit_sha = excluded.commit_sha, components_json = excluded.components_json, scanned_at = excluded.scanned_at, topology_json = excluded.topology_json
      `)
      .run(project.id, commitSha, JSON.stringify(components), timestamp, JSON.stringify(topology));

    return { commitSha, components, declared: declaredRuntimes(files), complete: !topology.issues.some(i => i.code === 'limit' || i.code === 'invalid') };
  }

  /** The production environment of each project: its live servers asked now, end-of-life data read once for all. */
  private async checkEnvironments(
    projects: Project[],
    scanned: Map<string, { commitSha: string | null; declared: DeclaredRuntime[] }>,
    actor: string,
  ): Promise<void> {
    const servers = new Map<string, ProductionServer[]>();
    for (const project of projects) servers.set(project.id, this.d.production ? await this.d.production(project.id).catch(() => []) : []);
    const products = new Set<EolProduct>();
    for (const project of projects) for (const product of eolProducts(scanned.get(project.id)!.declared, servers.get(project.id)!)) products.add(product);
    const eol: EolData = {};
    for (const product of products) {
      try {
        const res = await this.fetchImpl(`${EOL_URL}${product}.json`, { signal: AbortSignal.timeout(12_000) });
        const body = res.ok ? ((await res.json()) as unknown) : null;
        if (Array.isArray(body)) {
          eol[product] = body.filter((entry): entry is EolCycle =>
            typeof entry === 'object' && entry !== null && typeof (entry as EolCycle).cycle === 'string'
            && (typeof (entry as EolCycle).eol === 'string' || typeof (entry as EolCycle).eol === 'boolean'));
        }
      } catch {
        // Unreadable: nothing is concluded about this product.
      }
    }
    const today = now().slice(0, 10);
    for (const project of projects) {
      const { commitSha, declared } = scanned.get(project.id)!;
      const projectServers = servers.get(project.id)!;
      const timestamp = now();
      this.d.db
        .prepare(`
          INSERT INTO security_environments (project_id, declared_json, servers_json, checked_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(project_id) DO UPDATE SET declared_json = excluded.declared_json, servers_json = excluded.servers_json, checked_at = excluded.checked_at
        `)
        .run(project.id, JSON.stringify(declared), JSON.stringify(projectServers), timestamp);
      // A missing answer is not a clean bill of health: resolve only on a complete picture.
      const complete = projectServers.every((server) => server.reachable && server.environment !== null)
        && eolProducts(declared, projectServers).every((product) => eol[product] !== undefined);
      await this.recordEnvironmentIssues(project, commitSha, environmentIssues({ declared, servers: projectServers, eol, today }), complete, actor);
    }
  }

  private async recordEnvironmentIssues(project: Project, commitSha: string | null, issues: EnvironmentIssue[], complete: boolean, actor: string): Promise<void> {
    const mode = this.mode(project.id);
    const seen = new Set<string>();
    for (const issue of issues) {
      const timestamp = now();
      // Stored in English for the fix task an agent reads; the page renders message_json in the reader's language.
      const text = withBaseLocale(() => environmentText(issue.message));
      const message = JSON.stringify(issue.message);
      const existing = this.d.db
        .prepare('SELECT * FROM security_findings WHERE project_id = ? AND advisory_id = ? AND package_name = ?')
        .get(project.id, issue.advisoryId, issue.packageName) as FindingRow | undefined;
      let id = existing?.id;
      if (!existing) {
        id = randomUUID();
        this.d.db
          .prepare(`
            INSERT INTO security_findings (
              id, project_id, advisory_id, ecosystem, package_name, installed_version, fixed_version,
              severity, exploited_kev, title, summary, status, reachability, evidence,
              work_item_id, detected_commit, resolved_at, created_at, updated_at, message_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'open', 'unknown', NULL, NULL, ?, NULL, ?, ?, ?)
          `)
          .run(id, project.id, issue.advisoryId, ENVIRONMENT, issue.packageName, issue.installedVersion, issue.fixedVersion,
            issue.severity, text.title, text.summary, commitSha, timestamp, timestamp, message);
      } else {
        // Still there after it was marked resolved: it was not fixed, so it opens again. Dismissed stays dismissed.
        const status = existing.status === 'resolved' ? 'open' : existing.status;
        this.d.db
          .prepare(`
            UPDATE security_findings SET installed_version = ?, fixed_version = ?, severity = ?, title = ?, summary = ?, message_json = ?, status = ?,
              resolved_at = CASE WHEN ? = 'open' THEN NULL ELSE resolved_at END, updated_at = ? WHERE id = ?
          `)
          .run(issue.installedVersion, issue.fixedVersion, issue.severity, text.title, text.summary, message, status, status, timestamp, existing.id);
      }
      seen.add(id!);
      const row = this.d.db.prepare('SELECT * FROM security_findings WHERE id = ?').get(id!) as unknown as FindingRow;
      this.notifyCritical(row, project);
      if (mode !== 'monitor' && row.status === 'open' && !row.work_item_id && row.severity === 'high' && CODE_FIXABLE_ISSUES.has(issue.kind)) {
        await this.ensureRemediationTask(row, project, mode, actor);
      }
    }
    if (!complete) return;
    const openRows = this.d.db
      .prepare("SELECT id FROM security_findings WHERE project_id = ? AND ecosystem = ? AND status NOT IN ('resolved', 'dismissed')")
      .all(project.id, ENVIRONMENT) as Array<{ id: string }>;
    for (const row of openRows) {
      if (seen.has(row.id)) continue;
      const ts = now();
      this.d.db
        .prepare("UPDATE security_findings SET status = 'resolved', reachability = 'verified_safe', resolved_at = ?, updated_at = ? WHERE id = ?")
        .run(ts, ts, row.id);
    }
  }

  private async syncSources(projectComponents: Map<string, { commitSha: string | null; components: ProjectComponent[] }>): Promise<void> {
    const sources = this.d.db.prepare('SELECT * FROM security_sources WHERE enabled = 1').all() as unknown as SourceRow[];
    const kevCves = new Set<string>();

    // 1. CISA KEV first so exploited status enriches all advisories
    const kevSource = sources.find((s) => s.kind === 'kev');
    if (kevSource) {
      try {
        const res = await this.fetchImpl(kevSource.url, { signal: AbortSignal.timeout(12_000) });
        if (res.ok) {
          const body = (await res.json()) as { vulnerabilities?: Array<{ cveID?: string }> };
          const list = Array.isArray(body?.vulnerabilities) ? body.vulnerabilities : [];
          for (const item of list) {
            if (typeof item?.cveID === 'string') kevCves.add(item.cveID.trim());
          }
          this.updateSourceSync(kevSource.id, kevCves.size, null);
        } else {
          this.updateSourceSync(kevSource.id, kevSource.advisory_count, 'unreachable');
        }
      } catch {
        this.updateSourceSync(kevSource.id, kevSource.advisory_count, 'unreachable');
      }
    }

    // 2. Orqestria Feed & custom JSON feeds: each is mirrored, so an advisory that left the feed leaves
    //    the catalogue too. Findings keep their own copy of the advisory text.
    for (const source of sources.filter((s) => s.kind === 'orqestria' || s.kind === 'custom')) {
      let list: SecurityAdvisoryRecord[] | null = null;
      try {
        const res = await this.fetchImpl(source.url, { signal: AbortSignal.timeout(12_000) });
        const body = res.ok ? ((await res.json()) as Partial<SecurityFeedPayload>) : null;
        if (Array.isArray(body?.advisories)) list = body.advisories;
      } catch {
        list = null;
      }
      if (list === null) {
        this.updateSourceSync(source.id, source.advisory_count, 'unreachable');
        continue;
      }
      const advisories = list;
      transaction(this.d.db, () => {
        for (const adv of advisories) this.upsertAdvisory(adv, source.id, kevCves);
        const keep = new Set(advisories.map((a) => a.id));
        const stored = this.d.db.prepare('SELECT id FROM security_advisories WHERE source_id = ?').all(source.id) as Array<{ id: string }>;
        const remove = this.d.db.prepare('DELETE FROM security_advisories WHERE id = ?');
        for (const row of stored) if (!keep.has(row.id)) remove.run(row.id);
      });
      this.updateSourceSync(source.id, advisories.length, null);
    }

    // 3. OSV.dev: every locked package is asked about in batches, then each hit is read in full
    //    for its severity, affected ranges and fix.
    const osvSource = sources.find((s) => s.kind === 'osv');
    if (osvSource) {
      const queries = new Map<string, { ecosystem: SecurityEcosystem; name: string; version: string }>();
      for (const { components } of projectComponents.values()) {
        for (const comp of components) queries.set(`${comp.ecosystem}:${comp.name}@${comp.version}`, comp);
      }
      const list = [...queries.values()];
      const hits = new Map<string, Array<{ ecosystem: SecurityEcosystem; name: string; version: string }>>();
      let unreachable = false;
      for (let at = 0; at < list.length; at += OSV_BATCH) {
        const batch = list.slice(at, at + OSV_BATCH);
        try {
          const res = await this.fetchImpl(osvSource.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ queries: batch.map((q) => ({ package: { name: q.name, ecosystem: OSV_ECOSYSTEM[q.ecosystem] }, version: q.version })) }),
            signal: AbortSignal.timeout(20_000),
          });
          if (!res.ok) {
            unreachable = true;
            continue;
          }
          const payload = (await res.json()) as { results?: Array<{ vulns?: Array<{ id?: unknown }> }> };
          (Array.isArray(payload?.results) ? payload.results : []).forEach((entry, idx) => {
            const queried = batch[idx];
            if (!queried || !Array.isArray(entry?.vulns)) return;
            for (const vuln of entry.vulns) {
              if (typeof vuln?.id === 'string') hits.set(vuln.id, [...(hits.get(vuln.id) ?? []), queried]);
            }
          });
        } catch {
          unreachable = true;
        }
      }

      const vulnUrl = osvSource.url.replace(/\/querybatch\/?$/, '/vulns/');
      const records = new Map<string, OsvVuln | null>();
      await eachLimited([...hits.keys()], OSV_PARALLEL, async (id) => {
        try {
          const res = await this.fetchImpl(`${vulnUrl}${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(12_000) });
          records.set(id, res.ok ? ((await res.json()) as OsvVuln) : null);
        } catch {
          records.set(id, null);
        }
      });
      // Databases report one problem under several ids (PYSEC and GHSA): the GHSA record, which rates it, stays.
      const aliasesOf = (id: string) => (Array.isArray(records.get(id)?.aliases) ? (records.get(id)!.aliases as unknown[]) : []);
      // A withdrawn record (often a duplicate) is no longer an advisory.
      const duplicate = (id: string) => Boolean(records.get(id)?.withdrawn) || (!id.startsWith('GHSA-') && [...hits.keys()].some((other) =>
        other.startsWith('GHSA-') && (aliasesOf(id).includes(other) || aliasesOf(other).includes(id))));
      const known = this.d.db.prepare('SELECT 1 FROM security_advisories WHERE id = ?');
      for (const [id, affected] of hits) {
        if (duplicate(id)) continue;
        const record = records.get(id) ?? null;
        if (!record) unreachable = true;
        const packages = [...new Set(affected.map((a) => `${a.ecosystem}:${a.name}`))];
        packages.forEach((key, index) => {
          const versions = affected.filter((a) => `${a.ecosystem}:${a.name}` === key);
          const { ecosystem, name } = versions[0]!;
          // One advisory row per package: a record that affects two packages keeps both.
          const advisoryId = index === 0 ? id : `${id}#${name}`;
          // Unread now but read before: the stored record stays.
          if (!record && known.get(advisoryId)) return;
          const confirmed = [...new Set(versions.map((v) => `=${v.version}`))];
          const range = [...(record ? osvRanges(record, ecosystem, name) : []), ...confirmed].join(' || ');
          const aliases = Array.isArray(record?.aliases) ? record.aliases.filter((a): a is string => typeof a === 'string') : [];
          const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
          const summary = text(record?.summary) ?? text(record?.details) ?? `Known vulnerability in ${name}`;
          this.upsertAdvisory(
            {
              id: advisoryId,
              aliases: advisoryId === id ? aliases : [id, ...aliases],
              sourceId: osvSource.id,
              ecosystem,
              packageName: name,
              title: summary.split('\n')[0]!.slice(0, 140),
              summary,
              severity: record ? osvSeverity(record) : 'high',
              vulnerableRange: range,
              fixedVersion: fixedVersionFor(versions[0]!.version, range),
              exploitedKev: [id, ...aliases].some((a) => kevCves.has(a)),
              publishedAt: text(record?.published) ?? now(),
            },
            osvSource.id,
            kevCves,
          );
        });
      }
      const kept = [...hits.keys()].filter((id) => !duplicate(id));
      if (!unreachable) {
        // A complete answer is mirrored, like the feeds: what OSV no longer reports for these packages leaves.
        const keep = (stored: string) => kept.some((id) => stored === id || stored.startsWith(`${id}#`));
        const stored = this.d.db.prepare('SELECT id FROM security_advisories WHERE source_id = ?').all(osvSource.id) as Array<{ id: string }>;
        const remove = this.d.db.prepare('DELETE FROM security_advisories WHERE id = ?');
        for (const row of stored) if (!keep(row.id)) remove.run(row.id);
      }
      this.updateSourceSync(osvSource.id, unreachable && kept.length === 0 ? osvSource.advisory_count : kept.length, unreachable ? 'unreachable' : null);
    }

    // 4. GitHub Security Advisories
    const ghsaSource = sources.find((s) => s.kind === 'ghsa');
    if (ghsaSource) {
      try {
        const res = await this.fetchImpl(ghsaSource.url, {
          headers: { Accept: 'application/vnd.github+json' },
          signal: AbortSignal.timeout(12_000),
        });
        if (res.ok) {
          const list = (await res.json()) as unknown;
          const items = Array.isArray(list) ? list : [];
          this.updateSourceSync(ghsaSource.id, items.length, null);
        } else {
          this.updateSourceSync(ghsaSource.id, ghsaSource.advisory_count, 'unreachable');
        }
      } catch {
        this.updateSourceSync(ghsaSource.id, ghsaSource.advisory_count, 'unreachable');
      }
    }

    // Enrich any existing advisories whose CVE alias is in CISA KEV
    if (kevCves.size > 0) {
      const all = this.d.db.prepare('SELECT id, aliases FROM security_advisories').all() as Array<{ id: string; aliases: string }>;
      for (const row of all) {
        const aliases = JSON.parse(row.aliases) as string[];
        if (kevCves.has(row.id) || aliases.some((a) => kevCves.has(a))) {
          this.d.db.prepare('UPDATE security_advisories SET exploited_kev = 1 WHERE id = ?').run(row.id);
        }
      }
    }
  }

  private updateSourceSync(sourceId: string, advisoryCount: number, error: string | null): void {
    const timestamp = now();
    this.d.db
      .prepare('UPDATE security_sources SET last_synced_at = ?, advisory_count = ?, last_error = ?, updated_at = ? WHERE id = ?')
      .run(timestamp, advisoryCount, error, timestamp, sourceId);
  }

  private upsertAdvisory(adv: SecurityAdvisoryRecord, sourceId: string, kevCves: Set<string>): void {
    if (!adv.id || !adv.packageName || !adv.vulnerableRange) return;
    const aliases = Array.isArray(adv.aliases) ? adv.aliases : [];
    const exploited = Boolean(adv.exploitedKev) || kevCves.has(adv.id) || aliases.some((a) => kevCves.has(a));
    const severity: SecuritySeverity = ['critical', 'high', 'medium', 'low'].includes(adv.severity) ? adv.severity : 'high';
    const timestamp = now();
    this.d.db
      .prepare(`
        INSERT INTO security_advisories (id, aliases, source_id, ecosystem, package_name, title, summary, severity, vulnerable_range, fixed_version, exploited_kev, published_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          aliases = excluded.aliases,
          title = excluded.title,
          summary = excluded.summary,
          severity = excluded.severity,
          vulnerable_range = excluded.vulnerable_range,
          fixed_version = COALESCE(excluded.fixed_version, security_advisories.fixed_version),
          exploited_kev = MAX(security_advisories.exploited_kev, excluded.exploited_kev),
          updated_at = excluded.updated_at
      `)
      .run(
        adv.id,
        JSON.stringify(aliases),
        sourceId,
        adv.ecosystem,
        adv.packageName,
        adv.title,
        adv.summary,
        severity,
        adv.vulnerableRange,
        adv.fixedVersion ?? null,
        exploited ? 1 : 0,
        adv.publishedAt || timestamp,
        timestamp,
      );
  }

  private async evaluateProject(
    project: Project,
    commitSha: string | null,
    components: ProjectComponent[],
    advisories: AdvisoryRow[],
    actor: string,
    complete = true,
  ): Promise<void> {
    const mode = this.mode(project.id);
    const devOnly = devOnlyPackages(components);
    const byPkg = new Map<string, ProjectComponent[]>();
    for (const c of components) {
      const key = `${c.ecosystem}:${c.name.toLowerCase()}`;
      byPkg.set(key, [...(byPkg.get(key) ?? []), c]);
    }

    const matchedIds = new Set<string>();
    for (const adv of advisories) {
      const comp = (byPkg.get(`${adv.ecosystem}:${adv.package_name.toLowerCase()}`) ?? [])
        .find((c) => satisfiesVulnerableRange(c.version, adv.vulnerable_range));
      if (!comp) continue;
      const fixedVersion = fixedVersionFor(comp.version, adv.vulnerable_range) ?? adv.fixed_version;

      const existing = this.d.db
        .prepare('SELECT * FROM security_findings WHERE project_id = ? AND advisory_id = ? AND package_name = ?')
        .get(project.id, adv.id, comp.name) as FindingRow | undefined;

      const timestamp = now();
      let findingRow: FindingRow;
      if (!existing) {
        const id = randomUUID();
        this.d.db
          .prepare(`
            INSERT INTO security_findings (
              id, project_id, advisory_id, ecosystem, package_name, installed_version, fixed_version,
              severity, exploited_kev, title, summary, status, reachability, evidence,
              work_item_id, detected_commit, resolved_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'unknown', NULL, NULL, ?, NULL, ?, ?)
          `)
          .run(
            id,
            project.id,
            adv.id,
            comp.ecosystem,
            comp.name,
            comp.version,
            fixedVersion,
            adv.severity,
            adv.exploited_kev,
            adv.title,
            adv.summary,
            commitSha,
            timestamp,
            timestamp,
          );
        findingRow = this.d.db.prepare('SELECT * FROM security_findings WHERE id = ?').get(id) as unknown as FindingRow;
      } else {
        const reopen = existing.status === 'resolved' && existing.installed_version !== comp.version;
        this.d.db
          .prepare(`
            UPDATE security_findings
            SET installed_version = ?, fixed_version = COALESCE(?, fixed_version), severity = ?, exploited_kev = ?,
                title = ?, summary = ?, status = ?, detected_commit = COALESCE(?, detected_commit), updated_at = ?
            WHERE id = ?
          `)
          .run(
            comp.version,
            fixedVersion,
            adv.severity,
            adv.exploited_kev,
            adv.title,
            adv.summary,
            reopen ? 'open' : existing.status,
            commitSha,
            timestamp,
            existing.id,
          );
        findingRow = this.d.db.prepare('SELECT * FROM security_findings WHERE id = ?').get(existing.id) as unknown as FindingRow;
      }

      matchedIds.add(findingRow.id);
      // A package only development uses does not ship: it stays a notice in the Security menu, not an alert.
      if (!devOnly.has(`${comp.ecosystem}:${comp.name.toLowerCase()}`)) this.notifyCritical(findingRow, project);

      // Automatically trigger agent reachability & remediation for critical/high/KEV findings when not in monitor mode
      const shouldAutoTrigger =
        mode !== 'monitor' &&
        findingRow.status === 'open' &&
        !findingRow.work_item_id &&
        !devOnly.has(`${comp.ecosystem}:${comp.name.toLowerCase()}`) &&
        (findingRow.severity === 'critical' || findingRow.severity === 'high' || findingRow.exploited_kev === 1);

      if (shouldAutoTrigger) {
        await this.ensureRemediationTask(findingRow, project, mode, actor);
      }
    }

    // Any previously open finding for this project whose package was upgraded out of the vulnerable range is now resolved
    if (complete && components.length > 0) {
      const openRows = this.d.db
        .prepare("SELECT * FROM security_findings WHERE project_id = ? AND ecosystem != ? AND status NOT IN ('resolved', 'dismissed')")
        .all(project.id, ENVIRONMENT) as unknown as FindingRow[];
      for (const row of openRows) {
        if (!matchedIds.has(row.id)) {
          const ts = now();
          this.d.db
            .prepare("UPDATE security_findings SET status = 'resolved', reachability = 'verified_safe', resolved_at = ?, updated_at = ? WHERE id = ?")
            .run(ts, ts, row.id);
        }
      }
    }
  }

  /** The persisted notice receipt keeps repeated scans and runtime restarts quiet. */
  private notifyCritical(row: FindingRow, project: Project): void {
    if (row.severity !== 'critical' || row.status === 'resolved' || row.status === 'dismissed') return;
    this.d.notices.notify({
      type: 'security', advisoryId: row.advisory_id, packageName: row.package_name,
      subject: { kind: 'security', projectId: project.id, findingId: row.id, title: project.name },
    });
  }

  private async ensureRemediationTask(row: FindingRow, project: Project, mode: SecurityMode, actor: string): Promise<WorkItem> {
    if (row.work_item_id && this.d.workItems.onBoard(row.work_item_id)) {
      return this.d.workItems.get(row.work_item_id);
    }

    const fixHint = row.fixed_version ? `Upgrade ${row.package_name} from ${row.installed_version} to ${row.fixed_version} (or later safe version).` : `Mitigate ${row.advisory_id} in ${row.package_name} (${row.installed_version}).`;
    const description = [
      `Security advisory: ${row.advisory_id}`,
      `Package: ${row.package_name} (${row.ecosystem})`,
      `Installed version: ${row.installed_version}`,
      row.fixed_version ? `Fixed version: ${row.fixed_version}` : 'Fixed version: see advisory',
      `Severity: ${row.severity}${row.exploited_kev ? ' (CISA KEV — actively exploited)' : ''}`,
      '',
      row.summary,
    ].join('\n');

    const created = this.d.workItems.create(
      {
        projectId: project.id,
        type: 'bug',
        title: `[Security] ${row.package_name} ${row.installed_version}: ${row.title}`.slice(0, 280),
        description,
        acceptance: row.ecosystem === ENVIRONMENT
          ? [
              `The production runtime moves off ${row.package_name} ${row.installed_version}${row.fixed_version ? ` to ${row.fixed_version}` : ''} where the code sets it (Dockerfile, composer.json, .nvmrc or similar), as the finding describes`,
              'All existing and regression checks pass on the new runtime without breaking application features',
            ]
          : [
              `Verify whether the vulnerable functionality in ${row.package_name} (${row.advisory_id}) is reachable in this repository and document the evidence`,
              fixHint,
              'All existing and regression checks pass without breaking application features',
            ],
        priority: row.severity === 'critical' || row.exploited_kev === 1 ? 'urgent' : 'high',
        template: 'bug',
        approvalPhases: mode === 'auto_investigate' ? ['fix'] : [],
        source: 'security',
        roadmap: { kind: 'not_product', reason: 'Security vulnerability remediation and dependency update.' },
      },
      actor,
    );

    this.d.db
      .prepare("UPDATE security_findings SET work_item_id = ?, status = 'investigating', updated_at = ? WHERE id = ?")
      .run(created.id, now(), row.id);

    try {
      await this.d.orchestrator.startOrQueue(created.id, actor, { template: 'bug' });
    } catch {
      // If no agents or CLI are available yet, the work item stays queued in Ready
    }

    return created;
  }

  private reconcileWorkItemStates(): void {
    const rows = this.d.db
      .prepare("SELECT * FROM security_findings WHERE work_item_id IS NOT NULL AND status NOT IN ('resolved', 'dismissed')")
      .all() as unknown as FindingRow[];

    for (const row of rows) {
      if (!row.work_item_id || !this.d.workItems.onBoard(row.work_item_id)) continue;
      const item = this.d.workItems.get(row.work_item_id);
      let nextStatus: SecurityFindingStatus = row.status;
      let nextReachability: SecurityReachability = row.reachability;
      let resolvedAt = row.resolved_at;

      if (item.state === 'waiting_approval') {
        nextStatus = 'waiting_approval';
        nextReachability = 'reachable';
      } else if (item.state === 'done') {
        nextStatus = 'resolved';
        nextReachability = 'verified_safe';
        resolvedAt = resolvedAt ?? now();
      } else if (item.state === 'running' || item.state === 'validating') {
        nextStatus = row.status === 'waiting_approval' || row.status === 'fixing' ? 'fixing' : 'investigating';
      }

      if (nextStatus !== row.status || nextReachability !== row.reachability) {
        this.d.db
          .prepare('UPDATE security_findings SET status = ?, reachability = ?, resolved_at = ?, updated_at = ? WHERE id = ?')
          .run(nextStatus, nextReachability, resolvedAt, now(), row.id);
      }
    }
  }

  private toFindingView(row: FindingRow, projectName: string, devOnly = this.devOnlyPackages(row.project_id), includeLead = true): SecurityFindingView {
    let leadAgentName: string | null = null;
    if (includeLead && row.work_item_id) {
      const leadRow = this.d.db
        .prepare(`
          SELECT a.name FROM phase_attempts pa
          JOIN runs r ON r.id = pa.run_id
          JOIN agents a ON a.id = pa.lead_agent_id
          WHERE r.work_item_id = ?
          ORDER BY pa.created_at DESC LIMIT 1
        `)
        .get(row.work_item_id) as { name: string } | undefined;
      leadAgentName = leadRow?.name ?? null;
    }
    const text = row.message_json ? environmentText(JSON.parse(row.message_json) as EnvironmentMessage) : { title: row.title, summary: row.summary };
    const isDevOnly = devOnly.has(`${row.ecosystem}:${row.package_name.toLowerCase()}`);

    return {
      id: row.id,
      projectId: row.project_id,
      projectName,
      advisoryId: row.advisory_id,
      ecosystem: row.ecosystem,
      packageName: row.package_name,
      installedVersion: row.installed_version,
      fixedVersion: row.fixed_version,
      severity: row.severity,
      exploitedKev: row.exploited_kev === 1,
      title: text.title,
      summary: text.summary,
      status: row.status,
      reachability: row.reachability,
      evidence: row.evidence,
      workItemId: row.work_item_id,
      leadAgentName,
      detectedCommit: row.detected_commit,
      resolvedAt: row.resolved_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      devOnly: isDevOnly,
      urgent: !isDevOnly && (row.severity === 'critical' || row.severity === 'high' || row.exploited_kev === 1),
    };
  }

  private devOnlyPackages(projectId: string): Set<string> {
    const scan = this.d.db.prepare('SELECT components_json FROM security_project_scans WHERE project_id = ?').get(projectId) as { components_json: string } | undefined;
    return devOnlyPackages(scan ? (JSON.parse(scan.components_json) as ProjectComponent[]) : []);
  }
}
