/**
 * Skills catalog (MASTER-PRD "Skills"; CONTENTTRAIL-AUDIT.md item 15).
 *
 * - Discovery: SKILL.md files in the CLIs' skill directories, configured paths and the project
 *   repositories. The catalog records origin, version, content hash, trust and the executable
 *   files a skill ships.
 * - Trust: discovered and imported skills start untrusted and never reach a prompt until a person
 *   trusts them. Trust is bound to the content hash: an edited skill falls back to untrusted.
 *   Trusting a skill that ships scripts or hooks needs an explicit acknowledgement.
 * - Modes: assignments by agent, phase and project make a skill mandatory, dynamic or disabled;
 *   disabled always wins. Trusted skills without an assignment are dynamic candidates.
 * - Assigned agents (ContentTrail's skill editor): a skill can be limited to the agents that have
 *   an agent-level rule (agent_scope 'assigned'); with no agent chosen, every agent may use it.
 * - Active: an inactive skill is blocked; activating a manual skill trusts its author's version,
 *   while a discovered or imported one goes back to review.
 * - Prompt use: selected skills are inlined as fenced reference data (agent CLIs run with their
 *   own skill loading switched off, so this policy is the only path a skill takes into a run).
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, lstatSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path';
import { m, verbatim } from '@orqestria/i18n';
import { now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import { layout } from './layout.ts';
import type { ProjectRegistry } from './projects.ts';
import { clip, jaccardAtLeast, shingles } from './text.ts';
import { LIMITS as CATALOG_LIMITS, safePath as safeCatalogPath, invalid as invalidCatalog } from './catalog/bundle.ts';
import { BUSINESS_FOUNDATIONS_SKILL } from './businessFoundations.ts';
import { DYNAMIC_COVERS, type PhaseId } from './workflow/templates.ts';

export type SkillTrust = 'untrusted' | 'trusted' | 'blocked';
export type SkillMode = 'mandatory' | 'dynamic' | 'disabled';
export type SkillSource = 'discovered' | 'manual' | 'agent';

export interface Skill {
  id: string;
  name: string;
  description: string;
  source: SkillSource;
  /** builtin (shipped with Orqestria), claude-code, codex, shared, antigravity, configured, project, manual or import. */
  origin: string;
  originPath: string | null;
  projectId: string | null;
  version: string | null;
  contentHash: string;
  frontmatter: Record<string, unknown>;
  /** Scripts, binaries and hooks shipped with the skill (paths relative to its directory). */
  executable: string[];
  trust: SkillTrust;
  trustedHash: string | null;
  status: 'available' | 'missing';
  /** Trusted, present and unchanged since it was trusted: only these reach prompts. */
  usable: boolean;
  /** 'assigned': only agents with an agent-level rule may use it. */
  agentScope: 'all' | 'assigned';
  /** The skill this learned project skill is a revision of: once trusted, it stands in for that skill in its project. */
  revisesSkillId: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SkillWithBody extends Skill {
  body: string;
}

export interface SkillAssignment {
  id: string;
  skillId: string;
  agentId: string | null;
  phase: string | null;
  projectId: string | null;
  mode: SkillMode;
  createdAt: string;
}

export interface DiscoverySource {
  origin: string;
  dir: string;
  projectId: string | null;
}

/** What makes a repository look like a template's kind of project, or use a skill's stack. Any one match is enough. */
export interface SkillTemplateDetect {
  /** Paths relative to the repository root; a trailing slash means a folder; * in the last part matches any name (*.xcodeproj/). */
  files?: string[];
  /** Packages in package.json dependencies or devDependencies. */
  npm?: string[];
  /** Packages in composer.json require or require-dev. */
  composer?: string[];
}

/**
 * A skill of a template: a shipped one (by name), or a SKILL.md behind a link (GitHub), fetched
 * when the template is installed, trusted as the template brings it and refreshed by every scan.
 */
export interface SkillTemplateSkill {
  name: string;
  url?: string;
  /** A stack-dependent skill (Filament, Supabase …): offered pre-checked only where the repository uses it. */
  detect?: SkillTemplateDetect;
  /** Where a linked skill comes from ("expo/skills"), its license and what it is for, shown before it is fetched. */
  source?: string;
  license?: string;
  description?: string;
}

/** A kind of project (Laravel, mobile app …) and the skills it brings. */
export interface SkillTemplate {
  id: string;
  name: string;
  description: string;
  /** A Boxicons class (bx-…, bxl-…). */
  icon: string;
  skills: SkillTemplateSkill[];
  detect?: SkillTemplateDetect;
}

/** A link templates used to bring whose substance now ships as a skill of its own. */
export interface SkillReplacement {
  /** The raw SKILL.md link, as the fetched copy records it (skillFileUrl of the link). */
  url: string;
  /** The shipped skill that replaced it. */
  by: string;
}

/** packages/server/skills/templates.json: the shipped skills every project starts with, the templates, and the links shipped skills replaced. */
export interface SkillCatalog {
  defaults: string[];
  /** Shipped specialist skills that only agents with their own assignment may use. */
  assignedOnly?: string[];
  templates: SkillTemplate[];
  replaced: SkillReplacement[];
}

/** Why a skill is in a project, and whether it is on there. */
export interface SkillActivation {
  /** default: shipped and on in every project; repository: from the project's own skill folders. */
  kind: 'default' | 'repository' | 'template' | 'added';
  templateId: string | null;
  on: boolean;
}

export interface ProjectSkill extends Skill {
  assignments?: SkillAssignment[];
  activation: SkillActivation;
}

export interface ProjectSkillTemplate extends Omit<SkillTemplate, 'skills' | 'detect'> {
  /**
   * skillId is null for a linked skill not fetched yet, or a shipped one that is missing. detected:
   * null for a skill any project of the kind needs; for a stack-dependent one, what shows the
   * repository uses it (empty: it does not, so it is not pre-checked).
   */
  skills: Array<{ name: string; skillId: string | null; description: string; on: boolean; usable: boolean; url: string | null; source: string | null; license: string | null; detected: string[] | null }>;
  /** What makes the repository look like this kind of project ("artisan" …); empty when nothing does. */
  detected: string[];
}

export interface ProjectSkills {
  skills: ProjectSkill[];
  templates: ProjectSkillTemplate[];
}

export interface DiscoveryReport {
  sources: Array<{ origin: string; dir: string; exists: boolean; found: number }>;
  added: number;
  changed: number;
  unchanged: number;
  missing: number;
  trustRevoked: number;
  /** Shipped skills found in another folder than before, whose rows followed them there. */
  moved: number;
  /** Second rows of shipped skills from earlier versions whose rules, switches and pins moved to the row in use. */
  merged: number;
  skipped: Array<{ path: string; reason: string }>;
  /** Linked template skills fetched again: changed since the last fetch, and links that failed. */
  linked?: { updated: number; failed: number };
}

export interface SelectedSkill {
  /** Exact UTF-16 source coverage; excludes support hints and truncation notices. */
  sourceChars?: number;
  deliveredChars?: number;
  skillId: string;
  name: string;
  /** 'pinned': a person pinned it to the work item. */
  mode: 'mandatory' | 'pinned' | 'dynamic';
  reason: string;
  contentHash: string;
  body: string;
  truncated?: true;
}

export interface SkillSelection {
  selected: SelectedSkill[];
  /** Skills that applied but were left out, with the reason (shown in the run's selection). */
  skipped: Array<{ skillId: string; name: string; reason: string }>;
}

export type SkillUnavailableReason = 'not_available' | 'inactive' | 'scope_denied' | 'untrusted' | 'source_changed';

/** teamSkillIds: skills the work requested from the whole team (RunPolicy.skillsFromTeam), usable whoever they belong to. */
export interface SkillScope { projectId: string; agentId: string; phase: string; teamSkillIds?: readonly string[] }

/** The skills a work item takes from the whole team: its requested ones in the Hub's quick work mode, none otherwise. */
export function teamSkillIdsOf(policy: { skillsFromTeam?: true; skillIds?: string[] }): string[] {
  return policy.skillsFromTeam ? policy.skillIds ?? [] : [];
}
export type SkillDescriptor = Pick<Skill, 'id' | 'name' | 'description' | 'contentHash'>;
export interface TeamSkillDescriptor extends SkillDescriptor {
  agentIds: string[];
  /** A null include means every phase except the exclusions. */
  phasesByAgent: Record<string, { include: string[] | null; exclude: string[] }>;
}
export interface SkillPageRequest { offset?: number; limit?: number }
export interface SkillListPage<T extends SkillDescriptor = SkillDescriptor> {
  skills: T[];
  nextOffset: number | null;
}
export interface SkillReadRequest extends SkillPageRequest { skillId: string; contentHash?: string }
export interface SkillBodyPage {
  id: string;
  name: string;
  contentHash: string;
  offset: number;
  nextOffset: number | null;
  totalChars: number;
  body: string;
  supportFilesRoot?: string;
}
export const SKILL_LIST_DEFAULT = 20;
export const SKILL_LIST_MAX = 50;
export const SKILL_READ_MAX = 8_000;


interface SkillRow {
  id: string;
  name: string;
  description: string;
  source: SkillSource;
  origin: string;
  origin_path: string | null;
  project_id: string | null;
  version: string | null;
  content_hash: string;
  body: string;
  frontmatter: string;
  executable: string;
  trust: SkillTrust;
  trusted_hash: string | null;
  status: 'available' | 'missing';
  agent_scope: 'all' | 'assigned';
  revises_skill_id: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  created_at: string;
  updated_at: string;
}

interface AssignmentRow {
  id: string;
  skill_id: string;
  agent_id: string | null;
  phase: string | null;
  project_id: string | null;
  mode: SkillMode;
  created_at: string;
}

/** The skills and project templates that ship with Orqestria. */
export const BUILTIN_SKILL_DIR = layout.builtinSkillDir;
const MAX_SKILL_BYTES = 256 * 1024;
const EXEC_EXT = new Set(['.sh', '.bash', '.zsh', '.fish', '.py', '.js', '.mjs', '.cjs', '.ts', '.rb', '.pl', '.php', '.ps1', '.bat', '.cmd', '.exe', '.bin']);
const EXEC_DIRS = new Set(['scripts', 'bin', 'hooks']);

/** Whether a path relative to a skill (either separator) lies inside a folder that holds scripts. */
export function insideExecDir(rel: string): boolean {
  return rel.split(/[\\/]/).slice(0, -1).some((part) => EXEC_DIRS.has(part));
}
/** A run's skill text: each mandatory or pinned skill is clipped to 8,000 characters, each dynamic one to 5,000, all together to 20,000. */
export const MANDATORY_CHARS = 8_000;
export const DYNAMIC_CHARS = 5_000;
export const TOTAL_CHARS = 20_000;
/** A Dynamic run does the work of several classic steps (DYNAMIC_COVERS), each of which had TOTAL_CHARS. */
export const DYNAMIC_RUN_CHARS = 40_000;
const MAX_DYNAMIC = 3;
/** Why a skill named by a workflow step is given (the start of its skip reasons too). */
const STEP_REASON = 'set on this step in the workflow';
const SETTINGS_KEY = 'skills.paths';
/** The replaced links whose fetched copies were already turned off (turnOffReplacedLinks). */
const REPLACED_KEY = 'skills.replacedLinksTurnedOff';

/** Skill directories of the three CLIs (checked on this Mac 2026-10-16) and the shared one. */
export function providerSkillDirs(home: string): DiscoverySource[] {
  return [
    { origin: 'claude-code', dir: join(home, '.claude', 'skills'), projectId: null },
    { origin: 'codex', dir: join(home, '.codex', 'skills'), projectId: null },
    { origin: 'shared', dir: join(home, '.agents', 'skills'), projectId: null },
    { origin: 'antigravity', dir: join(home, '.gemini', 'config', 'skills'), projectId: null },
  ];
}

const REPO_SKILL_DIRS = ['.claude/skills', '.agents/skills', '.codex/skills', '.gemini/skills'];

/** Whether each CLI's own skill loading is off during Orqestria runs (checked 2026-10-16). */
export const NATIVE_SKILL_CONTROL: Record<string, { off: boolean; how: string }> = {
  'claude-code': { off: true, how: '--safe-mode: the CLI loads no skills, plugins, hooks or CLAUDE.md of its own' },
  codex: { off: true, how: '-c skills.include_instructions=false -c skills.bundled.enabled=false: the model sees no skill list' },
  antigravity: { off: false, how: 'agy 1.3.6 has no switch; its own skills (~/.gemini/config/skills and built-ins) stay visible. The prompt asks it to use only the skills Orqestria provides.' },
};

/** Minimal YAML front matter: scalars, quoted strings, block scalars, lists and nested maps (kept as text). */
export function parseSkillFile(text: string): { frontmatter: Record<string, unknown>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { frontmatter: {}, body: text };
  const lines = m[1]!.split(/\r?\n/);
  const out: Record<string, unknown> = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!;
    const raw = kv[2]!.trim();
    const block: string[] = [];
    while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]!) || lines[i + 1] === '')) block.push(lines[++i]!);
    if (raw === '|' || raw === '>' || raw === '|-' || raw === '>-') {
      const text = block.map((l) => l.trim());
      out[key] = raw.startsWith('|') ? text.join('\n').trim() : text.join(' ').replace(/\s+/g, ' ').trim();
    } else if (raw === '' && block.some((l) => /^\s*-\s/.test(l))) {
      out[key] = block.filter((l) => /^\s*-\s/.test(l)).map((l) => unquote(l.replace(/^\s*-\s*/, '')));
    } else if (raw === '' && block.length) {
      out[key] = block.map((l) => l.trim()).filter(Boolean).join('\n');
    } else if (raw.startsWith('[') && raw.endsWith(']')) {
      out[key] = raw.slice(1, -1).split(',').map((s) => unquote(s.trim())).filter(Boolean);
    } else {
      out[key] = unquote([raw, ...block.map((l) => l.trim())].join(' ').trim());
    }
  }
  return { frontmatter: out, body: text.slice(m[0].length) };
}

function unquote(value: string): string {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) return value.slice(1, -1);
  return value;
}

function firstParagraph(body: string): string {
  for (const block of body.split(/\n\s*\n/)) {
    const text = block.split('\n').filter((l) => !l.startsWith('#')).join(' ').trim();
    if (text) return text.length > 300 ? `${text.slice(0, 297)}…` : text;
  }
  return '';
}

function hash(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * The raw SKILL.md behind a link. GitHub file pages (…/blob/…), skill folder pages (…/tree/…), a
 * repository's front page and gists open as their raw text; other links are fetched as they are.
 */
export function skillFileUrl(link: string): URL {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    throw new DomainError('validation_error', m.srv_chat_skill_link_incomplete());
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new DomainError('validation_error', m.srv_chat_skill_link_protocol());
  const parts = url.pathname.split('/').filter(Boolean);
  if (url.hostname === 'github.com' && parts.length >= 2) {
    const [owner, repo, kind, ...rest] = parts;
    if (!kind) return new URL(`https://raw.githubusercontent.com/${owner}/${repo}/HEAD/SKILL.md`);
    if ((kind === 'blob' || kind === 'raw') && rest.length >= 2) return new URL(`https://raw.githubusercontent.com/${owner}/${repo}/${rest.join('/')}`);
    if (kind === 'tree' && rest.length >= 1) return new URL(`https://raw.githubusercontent.com/${owner}/${repo}/${rest.join('/')}/SKILL.md`);
  }
  if (url.hostname === 'gist.github.com' && parts.length >= 2) return new URL(`https://gist.githubusercontent.com/${parts[0]}/${parts[1]}/raw`);
  return url;
}

/** A name for a SKILL.md without one in its front matter: its folder, or the file's own name. */
export function skillNameFromPath(pathname: string): string | undefined {
  let parts: string[];
  try {
    parts = pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return undefined;
  }
  const file = parts.at(-1);
  if (!file) return undefined;
  if (/^skill\.md$/i.test(file)) return parts.at(-2);
  return /^(.+)\.(md|markdown)$/i.exec(file)?.[1];
}

async function fetchSkillFile(url: URL): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15_000), headers: { accept: 'text/markdown, text/plain;q=0.9, */*;q=0.5' } });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new DomainError('validation_error', timedOut ? m.srv_chat_skill_link_timeout({ host: url.host }) : m.srv_chat_skill_link_unreachable({ host: url.host }));
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new DomainError('validation_error', res.status === 404
      ? m.srv_chat_skill_link_not_found({ url: url.href })
      : m.srv_chat_skill_link_http_error({ host: url.host, status: `${res.status} ${res.statusText}`.trim() }));
  }
  const tooLarge = () => new DomainError('payload_too_large', m.srv_chat_skill_file_too_large());
  if (Number(res.headers.get('content-length')) > MAX_SKILL_BYTES) {
    await res.body?.cancel();
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_SKILL_BYTES) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (/text\/html/i.test(res.headers.get('content-type') ?? '') || /^\s*<(!doctype html|html)/i.test(text)) {
    throw new DomainError('validation_error', m.srv_chat_skill_link_html());
  }
  if (!text.trim()) throw new DomainError('validation_error', m.srv_chat_skill_link_empty());
  return text;
}

/** templates.json of a shipped skill folder; a missing or broken file gives an empty catalog. */
export function loadSkillCatalog(dir: string | null): SkillCatalog {
  if (!dir) return { defaults: [], templates: [], replaced: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, 'templates.json'), 'utf8'));
  } catch {
    return { defaults: [], templates: [], replaced: [] };
  }
  const data = (raw ?? {}) as { defaults?: unknown; assignedOnly?: unknown; templates?: unknown; replaced?: unknown };
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '') : []);
  const rules = (raw: unknown): SkillTemplateDetect => {
    const d = (raw ?? {}) as Record<string, unknown>;
    return { files: strings(d.files), npm: strings(d.npm), composer: strings(d.composer) };
  };
  const templates = (Array.isArray(data.templates) ? data.templates : []).flatMap((t: Record<string, unknown>): SkillTemplate[] => {
    if (typeof t?.id !== 'string' || typeof t.name !== 'string') return [];
    return [{
      id: t.id,
      name: t.name,
      description: typeof t.description === 'string' ? t.description : '',
      icon: typeof t.icon === 'string' ? t.icon : 'bx-extension',
      skills: (Array.isArray(t.skills) ? t.skills : []).flatMap((entry: unknown): SkillTemplateSkill[] => {
        if (typeof entry === 'string') return entry.trim() ? [{ name: entry.trim() }] : [];
        const e = (entry ?? {}) as Record<string, unknown>;
        if (typeof e.name !== 'string' || !e.name.trim()) return [];
        const text = (key: string) => (typeof e[key] === 'string' && (e[key] as string).trim() ? { [key]: (e[key] as string).trim() } : {});
        return [{
          name: e.name.trim(),
          ...(typeof e.url === 'string' && /^https?:\/\//.test(e.url) ? { url: e.url } : {}),
          ...text('source'), ...text('license'), ...text('description'),
          ...(e.detect ? { detect: rules(e.detect) } : {}),
        }];
      }),
      detect: rules(t.detect),
    }];
  });
  const replaced = (Array.isArray(data.replaced) ? data.replaced : []).flatMap((entry: unknown): SkillReplacement[] => {
    const e = (entry ?? {}) as Record<string, unknown>;
    if (typeof e.url !== 'string' || typeof e.by !== 'string' || !e.by.trim()) return [];
    try {
      return [{ url: skillFileUrl(e.url).href, by: e.by.trim() }];
    } catch {
      return [];
    }
  });
  const assignedOnly = strings(data.assignedOnly);
  return { defaults: strings(data.defaults), ...(assignedOnly.length ? { assignedOnly } : {}), templates, replaced };
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function pathExists(path: string, folder: boolean): Promise<boolean> {
  try {
    const info = await stat(path);
    return folder ? info.isDirectory() : true;
  } catch {
    return false;
  }
}

/** A repository's packages, read once for every template and skill rule. */
export interface RepoFacts {
  repoPath: string;
  npm: Set<string>;
  composer: Set<string>;
}

export async function repoFacts(repoPath: string): Promise<RepoFacts> {
  const keys = (json: Record<string, unknown> | null, ...fields: string[]) =>
    new Set(fields.flatMap((f) => (json?.[f] && typeof json[f] === 'object' ? Object.keys(json[f] as object) : [])));
  return {
    repoPath,
    npm: keys(await readJson(join(repoPath, 'package.json')), 'dependencies', 'devDependencies'),
    composer: keys(await readJson(join(repoPath, 'composer.json')), 'require', 'require-dev'),
  };
}

/** The file or folder a files rule finds ("artisan", "the MyApp.xcodeproj folder"), or null. */
async function findRuleFile(repoPath: string, pattern: string): Promise<string | null> {
  const folder = pattern.endsWith('/');
  const path = folder ? pattern.slice(0, -1) : pattern;
  const name = (rel: string) => (folder ? `the ${rel} folder` : rel);
  const cut = path.lastIndexOf('/');
  const dir = cut >= 0 ? path.slice(0, cut) : '';
  const last = path.slice(cut + 1);
  if (!last.includes('*')) return (await pathExists(join(repoPath, path), folder)) ? name(path) : null;
  const re = new RegExp(`^${last.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  let entries;
  try {
    entries = await readdir(join(repoPath, dir), { withFileTypes: true });
  } catch {
    return null;
  }
  const hit = entries.find((e) => re.test(e.name) && (!folder || e.isDirectory()));
  return hit ? name(dir ? `${dir}/${hit.name}` : hit.name) : null;
}

/** What in the repository matches a rule ("artisan", "expo in package.json" …); empty when nothing does. */
export async function matchRule(facts: RepoFacts, rule: SkillTemplateDetect | undefined): Promise<string[]> {
  const reasons: string[] = [];
  for (const file of rule?.files ?? []) {
    const found = await findRuleFile(facts.repoPath, file);
    if (found) reasons.push(found);
  }
  for (const name of rule?.npm ?? []) if (facts.npm.has(name)) reasons.push(`${name} in package.json`);
  for (const name of rule?.composer ?? []) if (facts.composer.has(name)) reasons.push(`${name} in composer.json`);
  return reasons;
}

/** What makes a repository look like each template's kind of project (template id → "artisan", "expo in package.json" …). */
export async function detectTemplates(repoPath: string, templates: SkillTemplate[], facts?: RepoFacts): Promise<Map<string, string[]>> {
  const known = facts ?? (await repoFacts(repoPath));
  const out = new Map<string, string[]>();
  for (const template of templates) {
    const reasons = await matchRule(known, template.detect);
    if (reasons.length) out.set(template.id, reasons);
  }
  return out;
}

/** "this agent", "this phase", "this agent/phase" … or "every agent" for a rule with no scope. */
function disabledScope(rule: AssignmentRow): string {
  const parts = [rule.agent_id && 'agent', rule.phase && 'phase', rule.project_id && 'project'].filter(Boolean);
  return parts.length ? `this ${parts.join('/')}` : 'every agent';
}

/**
 * Skill rows in name order, as SQLite's NOCASE sorts them (ASCII letters fold, everything else compares as stored), ties
 * by `tie`. Sorted here and not in SQL: a row carries its whole body, and SQLite sorts whole rows, which spills megabytes
 * to a temporary file on every call (0.2 s for 700 skills). The Hub's ideas tick selects once per agent, so a hundred
 * agents held the runtime's only thread for ten seconds every half hour, and the shell stopped it as not answering.
 */
function byName<T extends { name: string }>(rows: T[], tie: (row: T) => string): T[] {
  const keyed = rows.map((row) => ({ row, key: Buffer.from(row.name.replace(/[A-Z]+/g, (upper) => upper.toLowerCase())), tie: tie(row) }));
  keyed.sort((a, b) => Buffer.compare(a.key, b.key) || (a.tie < b.tie ? -1 : a.tie > b.tie ? 1 : 0));
  return keyed.map((entry) => entry.row);
}

export class SkillRegistry {
  private readonly db: Db;
  private readonly events: EventStore;
  private readonly projects: ProjectRegistry;
  private readonly home: string;
  private readonly builtinDir: string | null;

  /** builtinDir: the shipped skills and templates (null: none, as most tests run). */
  constructor(deps: { db: Db; events: EventStore; projects: ProjectRegistry; homeDir?: string; builtinDir?: string | null }) {
    this.db = deps.db;
    this.events = deps.events;
    this.projects = deps.projects;
    this.home = deps.homeDir ?? homedir();
    this.builtinDir = deps.builtinDir === undefined ? BUILTIN_SKILL_DIR : deps.builtinDir;
  }

  // ------------------------------------------------------------------ sources and discovery

  configuredPaths(): string[] {
    return this.setting<string[]>(SETTINGS_KEY) ?? [];
  }

  setConfiguredPaths(paths: string[], actor: string): string[] {
    const clean = [...new Set(paths.map((p) => p.trim()).filter(Boolean))];
    for (const p of clean) if (!isAbsolute(p)) throw new DomainError('validation_error', m.srv_chat_skill_path_not_absolute({ path: p }));
    transaction(this.db, () => {
      this.saveSetting(SETTINGS_KEY, clean);
      this.events.append({ projectId: null, type: 'skill.paths_changed', payload: { paths: clean }, actor });
    });
    return clean;
  }

  sources(): DiscoverySource[] {
    const out: DiscoverySource[] = this.builtinDir ? [{ origin: 'builtin', dir: this.builtinDir, projectId: null }] : [];
    out.push(...providerSkillDirs(this.home));
    for (const dir of this.configuredPaths()) out.push({ origin: 'configured', dir, projectId: null });
    for (const project of this.projects.list()) {
      for (const rel of REPO_SKILL_DIRS) out.push({ origin: 'project', dir: join(project.repoPath, rel), projectId: project.id });
    }
    return out;
  }

  async discover(actor: string): Promise<DiscoveryReport> {
    const report: DiscoveryReport = { sources: [], added: 0, changed: 0, unchanged: 0, missing: 0, trustRevoked: 0, moved: 0, merged: 0, skipped: [] };
    const assignedOnlyNames = new Set(this.catalog().assignedOnly ?? []);
    const found = new Map<string, { source: DiscoverySource; text: string; executable: string[]; dir: string }>();
    for (const source of this.sources()) {
      const files = await findSkillFiles(source.dir);
      report.sources.push({ origin: source.origin, dir: source.dir, exists: files !== null, found: files?.length ?? 0 });
      for (const file of files ?? []) {
        let real: string;
        try {
          real = await realpath(file);
          const info = await stat(real);
          if (info.size > MAX_SKILL_BYTES) {
            report.skipped.push({ path: file, reason: `larger than ${MAX_SKILL_BYTES / 1024} KiB` });
            continue;
          }
        } catch {
          continue;
        }
        if (found.has(real)) continue; // the same skill linked from two directories
        const text = await readFile(real, 'utf8');
        found.set(real, { source, text, executable: await executableFiles(dirname(real)), dir: dirname(real) });
      }
    }
    transaction(this.db, () => {
      const timestamp = now();
      const followed = new Set<string>();
      for (const [path, entry] of found) {
        const { frontmatter, body } = parseSkillFile(entry.text);
        const name = typeof frontmatter.name === 'string' && frontmatter.name.trim() ? frontmatter.name.trim() : basename(entry.dir);
        const description = typeof frontmatter.description === 'string' ? frontmatter.description.trim() : firstParagraph(body);
        const version = typeof frontmatter.version === 'string' ? frontmatter.version : null;
        const executable = [...entry.executable];
        if ('hooks' in frontmatter) executable.unshift('front matter: hooks');
        const contentHash = hash(`${entry.text}\n${executable.join('\n')}`);
        let existing = this.db.prepare('SELECT * FROM skills WHERE origin_path = ?').get(path) as SkillRow | undefined;
        // Shipped skills come with Orqestria itself: trusted as they ship, in every version.
        const shipped = entry.source.origin === 'builtin';
        // A shipped specialist skill can start closed before its default agent exists. Keep the
        // limit on later scans too; discovery must not expose it while the team is being seeded.
        const assignedOnly = shipped && assignedOnlyNames.has(name);
        // A shipped skill in another folder than before (Orqestria installed elsewhere, a moved
        // checkout, another worktree on the same data folder) is the same skill: its row follows it,
        // with every rule, project switch and pin on it.
        if (!existing && shipped) {
          existing = this.movedShippedRow(name, found, followed);
          if (existing) {
            followed.add(existing.id);
            this.db.prepare('UPDATE skills SET origin_path = ?, updated_at = ? WHERE id = ?').run(path, timestamp, existing.id);
            report.moved++;
          }
        }
        if (!existing) {
          this.db.prepare(`
            INSERT INTO skills (id, name, description, source, origin, origin_path, project_id, version, content_hash, body, frontmatter, executable, trust, trusted_hash, status, agent_scope, reviewed_by, reviewed_at, created_at, updated_at)
            VALUES (?, ?, ?, 'discovered', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', ?, ?, ?, ?, ?)
          `).run(randomUUID(), name, description, entry.source.origin, path, entry.source.projectId, version, contentHash, entry.text, JSON.stringify(frontmatter), JSON.stringify(executable),
            shipped ? 'trusted' : 'untrusted', shipped ? contentHash : null, assignedOnly ? 'assigned' : 'all', shipped ? 'Orqestria' : null, shipped ? timestamp : null, timestamp, timestamp);
          report.added++;
          continue;
        }
        if (assignedOnly && existing.agent_scope !== 'assigned') {
          // Discovery establishes the shipped default, but never undoes the person's explicit
          // sharing choice. setAgents records both opening and restricting access in this event.
          const sharing = this.db.prepare("SELECT payload FROM events WHERE type='skill.agents_changed' AND json_extract(payload, '$.skillId')=? ORDER BY id DESC LIMIT 1").get(existing.id); // i18n-ignore: internal SQL.
          if (!sharing) this.db.prepare("UPDATE skills SET agent_scope = 'assigned', updated_at = ? WHERE id = ?").run(timestamp, existing.id);
        }
        if (existing.content_hash === contentHash && existing.status === 'available') {
          report.unchanged++;
          continue;
        }
        const retrust = shipped && existing.trust !== 'blocked';
        const revoke = !shipped && existing.trust === 'trusted' && existing.trusted_hash !== contentHash;
        this.db.prepare(`
          UPDATE skills SET name = ?, description = ?, version = ?, content_hash = ?, body = ?, frontmatter = ?, executable = ?, status = 'available',
            trust = CASE WHEN ? THEN 'untrusted' WHEN ? THEN 'trusted' ELSE trust END,
            trusted_hash = CASE WHEN ? THEN ? ELSE trusted_hash END, updated_at = ? WHERE id = ?
        `).run(name, description, version, contentHash, entry.text, JSON.stringify(frontmatter), JSON.stringify(executable), revoke ? 1 : 0, retrust ? 1 : 0, retrust ? 1 : 0, contentHash, timestamp, existing.id);
        if (existing.content_hash !== contentHash) report.changed++;
        if (revoke) {
          report.trustRevoked++;
          this.events.append({ projectId: existing.project_id, type: 'skill.trust_changed', payload: { skillId: existing.id, name, trust: 'untrusted', reason: 'content changed since it was trusted' }, actor });
        }
      }
      // Every scan covers every source, so a discovered skill that was not found is gone
      // (deleted, unlinked, or its whole directory removed). It stays in the catalog as missing.
      const known = this.db.prepare("SELECT id, origin_path FROM skills WHERE source = 'discovered' AND status = 'available'").all() as Array<{ id: string; origin_path: string }>;
      for (const row of known) {
        if (found.has(row.origin_path)) continue;
        this.db.prepare("UPDATE skills SET status = 'missing', updated_at = ? WHERE id = ?").run(timestamp, row.id);
        report.missing++;
      }
      report.merged = this.mergeShippedCopies();
      this.events.append({
        projectId: null,
        type: 'skill.discovered',
        payload: { added: report.added, changed: report.changed, missing: report.missing, trustRevoked: report.trustRevoked, moved: report.moved, merged: report.merged, sources: report.sources.filter((s) => s.exists).length },
        actor,
      });
    });
    // Linked template skills follow their source: each scan fetches them again.
    report.linked = await this.refreshLinked(actor);
    return report;
  }

  /**
   * The shipped skill of this name whose file this scan did not find where it was, the one in use
   * until now first. `taken`: rows that already followed another file in this scan.
   */
  private movedShippedRow(name: string, found: Map<string, unknown>, taken: Set<string>): SkillRow | undefined {
    const rows = this.db.prepare("SELECT * FROM skills WHERE origin = 'builtin' AND project_id IS NULL AND name = ? ORDER BY status = 'available' DESC, updated_at DESC")
      .all(name) as unknown as SkillRow[];
    return rows.find((row) => !taken.has(row.id) && !(row.origin_path && found.has(row.origin_path)));
  }

  /**
   * Versions before 2026-10-19 knew a shipped skill by its file's path alone: finding the shipped
   * skills in another folder added a second row of each and left the first one missing, with the
   * rules, project switches, pins and workflow steps still on it. Those move to the row in use (the
   * one available shipped row of that name), and what that row has of its own wins: a rule for the
   * same agent, phase and project, or a switch in the same project, stays and the old one is
   * dropped. A person's block or review of the old row, and its agent limit, carry over while the
   * row in use has none of its own. The old row stays in the catalog as missing with nothing on it,
   * so the next scan moves nothing and a rule taken off the row in use does not come back.
   * Returns how many old rows had something moved.
   */
  private mergeShippedCopies(): number {
    const pairs = this.db.prepare(`
      SELECT old.id AS old_id, cur.id AS cur_id FROM skills old
      JOIN skills cur ON cur.origin = 'builtin' AND cur.project_id IS NULL AND cur.status = 'available' AND cur.name = old.name
      WHERE old.origin = 'builtin' AND old.project_id IS NULL AND old.status = 'missing'
        AND (SELECT COUNT(*) FROM skills one WHERE one.origin = 'builtin' AND one.project_id IS NULL AND one.status = 'available' AND one.name = old.name) = 1
      ORDER BY old.updated_at DESC
    `).all() as Array<{ old_id: string; cur_id: string }>;
    if (!pairs.length) return 0;
    const into = new Map(pairs.map((p) => [p.old_id, p.cur_id]));
    const merged = new Set<string>();
    const agentWide = 'agent_id IS NOT NULL AND phase IS NULL AND project_id IS NULL';
    const sameScope = "COALESCE(own.agent_id, '') = COALESCE(skill_assignments.agent_id, '') AND COALESCE(own.phase, '') = COALESCE(skill_assignments.phase, '') AND COALESCE(own.project_id, '') = COALESCE(skill_assignments.project_id, '')";
    for (const [oldId, curId] of into) {
      const old = this.row(oldId);
      const cur = this.row(curId);
      const limits = (id: string) => (this.db.prepare(`SELECT COUNT(*) AS n FROM skill_assignments WHERE skill_id = ? AND ${agentWide}`).get(id) as { n: number }).n;
      const oldLimits = limits(oldId);
      const curLimits = limits(curId);
      let changes = 0;
      const run = (sql: string, ...params: Array<string | null>) => {
        changes += Number(this.db.prepare(sql).run(...params).changes);
      };
      run(`DELETE FROM skill_assignments WHERE skill_id = ? AND EXISTS (SELECT 1 FROM skill_assignments own WHERE own.skill_id = ? AND ${sameScope})`, oldId, curId);
      run('UPDATE skill_assignments SET skill_id = ? WHERE skill_id = ?', curId, oldId);
      run('DELETE FROM project_skills WHERE skill_id = ? AND project_id IN (SELECT project_id FROM project_skills WHERE skill_id = ?)', oldId, curId);
      run('UPDATE project_skills SET skill_id = ? WHERE skill_id = ?', curId, oldId);
      // Shipped rows are trusted as they ship, so one that is not was blocked or sent to review by a person.
      if (old.trust !== 'trusted' && cur.reviewed_by === 'Orqestria') {
        run('UPDATE skills SET trust = ?, trusted_hash = NULL, reviewed_by = ?, reviewed_at = ? WHERE id = ?', old.trust, old.reviewed_by, old.reviewed_at, curId);
      }
      // Its agents' rules came along above; with none of its own, the row in use takes the limit too.
      if (old.agent_scope === 'assigned' && oldLimits > 0 && cur.agent_scope === 'all' && curLimits === 0) {
        run("UPDATE skills SET agent_scope = 'assigned' WHERE id = ?", curId);
      }
      if (changes) merged.add(oldId);
    }
    const remap = (ids: string[]) => {
      const hits = ids.filter((id) => into.has(id));
      for (const id of hits) merged.add(id);
      return hits.length ? [...new Set(ids.map((id) => into.get(id) ?? id))] : null;
    };
    const items = this.db.prepare("SELECT id, pinned_skill_ids, run_policy FROM work_items WHERE pinned_skill_ids <> '[]' OR json_type(run_policy, '$.skillIds') = 'array'")
      .all() as Array<{ id: string; pinned_skill_ids: string; run_policy: string }>;
    for (const item of items) {
      const pins = remap(JSON.parse(item.pinned_skill_ids) as string[]);
      const policy = JSON.parse(item.run_policy) as { skillIds?: string[] };
      const requested = Array.isArray(policy.skillIds) ? remap(policy.skillIds) : null;
      if (pins) this.db.prepare('UPDATE work_items SET pinned_skill_ids = ? WHERE id = ?').run(JSON.stringify(pins), item.id);
      if (requested) this.db.prepare('UPDATE work_items SET run_policy = ? WHERE id = ?').run(JSON.stringify({ ...policy, skillIds: requested }), item.id);
    }
    // Step settings: a workflow's list, and a run's by step for the runs that can still start one.
    const restep = (table: 'workflows' | 'runs', where: string) => {
      for (const row of this.db.prepare(`SELECT id, steps FROM ${table} WHERE ${where}`).all() as Array<{ id: string; steps: string }>) {
        const steps = JSON.parse(row.steps) as Record<string, { skillIds?: string[] } | null> | null;
        let changed = false;
        for (const step of Object.values(steps ?? {})) {
          const ids = step?.skillIds ? remap(step.skillIds) : null;
          if (!step || !ids) continue;
          step.skillIds = ids;
          changed = true;
        }
        if (changed) this.db.prepare(`UPDATE ${table} SET steps = ? WHERE id = ?`).run(JSON.stringify(steps), row.id);
      }
    };
    restep('workflows', 'steps IS NOT NULL');
    restep('runs', "steps IS NOT NULL AND state NOT IN ('completed', 'cancelled')");
    return merged.size;
  }

  // ------------------------------------------------------------------ catalog

  /** With a project: whether each skill is on there (activeInProject). */
  list(filter: { projectId?: string } = {}): Array<Skill & { duplicates: string[]; assignments: SkillAssignment[]; activeInProject?: boolean }> {
    const rows = byName(this.db.prepare('SELECT * FROM skills WHERE (? IS NULL OR project_id IS NULL OR project_id = ?)')
      .all(filter.projectId ?? null, filter.projectId ?? null) as unknown as SkillRow[], (row) => row.origin);
    for (let i = 0; i < rows.length; i++) rows[i] = this.catalogIntegrity(rows[i]!);
    const assignments = this.assignments();
    const active = filter.projectId ? this.activeSkillIds(filter.projectId) : null;
    const sets = new Map(rows.map((r) => [r.id, shingles(r.body)]));
    // Size ratio bound: Jaccard >= 0.9 is impossible when one set is under 90% of the other.
    const close = (a: SkillRow, b: SkillRow) => {
      const sa = sets.get(a.id)!;
      const sb = sets.get(b.id)!;
      return Math.min(sa.size, sb.size) >= 0.9 * Math.max(sa.size, sb.size) && jaccardAtLeast(sa, sb, 0.9);
    };
    // Each pair once (the relation is symmetric); every list keeps the catalog's order.
    const duplicates = new Map(rows.map((r) => [r.id, [] as string[]]));
    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        const [a, b] = [rows[i]!, rows[j]!];
        if (a.name.toLowerCase() !== b.name.toLowerCase() && a.content_hash !== b.content_hash && !close(a, b)) continue;
        duplicates.get(a.id)!.push(b.id);
        duplicates.get(b.id)!.push(a.id);
      }
    }
    const bySkill = new Map<string, SkillAssignment[]>();
    for (const a of assignments) bySkill.set(a.skillId, [...(bySkill.get(a.skillId) ?? []), a]);
    return rows.map((row) => ({
      ...toSkill(row),
      duplicates: duplicates.get(row.id)!,
      assignments: bySkill.get(row.id) ?? [],
      ...(active ? { activeInProject: active.has(row.id) } : {}),
    }));
  }

  /**
   * The global skills (no project) and whether each is usable, as `list` says: what a workflow
   * check needs on every edit, without the catalog's duplicate detection.
   */
  usableGlobal(): Array<{ id: string; usable: boolean }> {
    const rows = this.db.prepare('SELECT id, trust, trusted_hash, content_hash, status FROM skills WHERE project_id IS NULL').all() as unknown as Array<Pick<SkillRow, 'id' | 'trust' | 'trusted_hash' | 'content_hash' | 'status'>>;
    return rows.map((row) => ({ id: row.id, usable: isUsable(row) }));
  }

  get(id: string): SkillWithBody & { assignments: SkillAssignment[] } {
    const row = this.row(id);
    return { ...toSkill(row), body: row.body, assignments: this.assignments({ skillId: id }) };
  }

  /** A skill a person writes in the UI: trusted, because they are its author. */
  create(input: { name: string; description: string; body: string; agentIds?: string[]; active?: boolean; projectId?: string }, actor: string): SkillWithBody {
    return transaction(this.db, () => {
      const skill = this.insertManual(input.name, input.description, input.body, 'manual', 'trusted', actor);
      if (input.agentIds) this.setAgents(skill.id, input.agentIds, actor);
      if (input.active === false) this.setActive(skill.id, false, actor);
      if (input.projectId) this.activate(input.projectId, [skill.id], actor);
      return this.get(skill.id);
    });
  }

  /**
   * Saves or updates an institutional skill crystallized in Agent Hub or distilled from a verified
   * recovery trajectory (`source: 'agent'`, `origin: 'learned'`, strictly non-executable).
   * Project-scoped by default (`projectId` set) so one project's workflow never leaks into others.
   */
  saveLearnedSkill(
    input: {
      projectId: string | null;
      name: string;
      description: string;
      body: string;
      trust: 'trusted' | 'untrusted';
      agentIds?: string[];
      updateSkillId?: string | null;
      /** A skill visible in the project this one is a revision of (a revision of a revision revises its original). */
      revisesSkillId?: string | null;
    },
    actor: string,
  ): SkillWithBody & { assignments: SkillAssignment[] } {
    if (input.projectId) this.projects.get(input.projectId);
    const name = input.name.trim();
    const description = input.description.trim();
    const body = input.body;
    if (!name || !body.trim() || Buffer.byteLength(body, 'utf8') > MAX_SKILL_BYTES) {
      throw new DomainError('validation_error', m.srv_lessons_proposal_invalid({ reason: !name ? 'name' : 'body' })); // i18n-ignore: field identifier
    }
    const { frontmatter } = parseSkillFile(body);
    if ('hooks' in frontmatter) {
      throw new DomainError('validation_error', m.srv_lessons_skill_executable_forbidden());
    }
    const version = typeof frontmatter.version === 'string' ? frontmatter.version : null;
    const contentHash = hash(body);
    const timestamp = now();

    return transaction(this.db, () => {
      if (input.updateSkillId) {
        const existing = this.row(input.updateSkillId);
        if (
          (existing.origin !== 'learned' && existing.origin !== 'manual') ||
          (existing.project_id !== null && existing.project_id !== input.projectId)
        ) {
          throw new DomainError('conflict', m.srv_lessons_proposal_conflict());
        }
        const trustedHash = input.trust === 'trusted' ? contentHash : null;
        this.db
          .prepare(
            `UPDATE skills
             SET name = ?, description = ?, version = ?, content_hash = ?, body = ?, frontmatter = ?,
                 executable = '[]', trust = ?, trusted_hash = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            name,
            description,
            version,
            contentHash,
            body,
            JSON.stringify(frontmatter),
            input.trust,
            trustedHash,
            input.trust === 'trusted' ? actor : existing.reviewed_by,
            input.trust === 'trusted' ? timestamp : existing.reviewed_at,
            timestamp,
            existing.id,
          );
        if (input.agentIds !== undefined) this.setAgents(existing.id, input.agentIds, actor);
        if (input.projectId) this.activate(input.projectId, [existing.id], actor);
        this.events.append({
          projectId: existing.project_id ?? input.projectId,
          type: 'skill.changed',
          payload: { skillId: existing.id, origin: existing.origin, trust: input.trust },
          actor,
        });
        return this.get(existing.id);
      }

      let revises: string | null = null;
      if (input.revisesSkillId) {
        const original = this.row(input.revisesSkillId);
        if (!input.projectId || (original.project_id !== null && original.project_id !== input.projectId)) {
          throw new DomainError('conflict', m.srv_lessons_proposal_conflict());
        }
        revises = original.revises_skill_id ?? original.id;
      }
      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO skills (id, name, description, source, origin, origin_path, project_id, version, content_hash, body, frontmatter, executable, trust, trusted_hash, status, reviewed_by, reviewed_at, created_at, updated_at, revises_skill_id)
           VALUES (?, ?, ?, 'agent', 'learned', NULL, ?, ?, ?, ?, ?, '[]', ?, ?, 'available', ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          name,
          description,
          input.projectId,
          version,
          contentHash,
          body,
          JSON.stringify(frontmatter),
          input.trust,
          input.trust === 'trusted' ? contentHash : null,
          input.trust === 'trusted' ? actor : null,
          input.trust === 'trusted' ? timestamp : null,
          timestamp,
          timestamp,
          revises,
        );
      this.events.append({
        projectId: input.projectId,
        type: 'skill.added',
        payload: { skillId: id, name, origin: 'learned', trust: input.trust, projectId: input.projectId, revisesSkillId: revises },
        actor,
      });
      if (input.agentIds?.length) this.setAgents(id, input.agentIds, actor);
      if (input.projectId) this.activate(input.projectId, [id], actor);
      return this.get(id);
    });
  }

  /**
   * Promotes a project-scoped learned or manual skill (`project_id = projectId`) into the shared
   * team skill library (`project_id = NULL`), keeping it active in `projectId` and off elsewhere.
   */
  promoteToTeamCatalog(projectId: string, skillId: string, actor: string): SkillWithBody & { assignments: SkillAssignment[] } {
    this.projects.get(projectId);
    return transaction(this.db, () => {
      const row = this.row(skillId);
      if (row.project_id !== projectId || (row.origin !== 'learned' && row.origin !== 'manual')) {
        throw new DomainError('conflict', m.srv_lessons_skill_promote_conflict());
      }
      const wasActive = this.activeSkillIds(projectId).has(skillId);
      this.db.prepare('UPDATE skills SET project_id = NULL, updated_at = ? WHERE id = ?').run(now(), skillId);
      if (wasActive) this.activate(projectId, [skillId], actor);
      this.events.append({
        projectId,
        type: 'skill.promoted',
        payload: { skillId, name: row.name, fromProjectId: projectId },
        actor,
      });
      return this.get(skillId);
    });
  }

  /** A SKILL.md pasted or uploaded by a person: untrusted until reviewed, like a discovered one. */
  /** With a project: also turned on there (the project the person is working in). */
  importSkill(input: { content: string; name?: string; source?: string; projectId?: string }, actor: string): SkillWithBody {
    const { frontmatter, body } = parseSkillFile(input.content);
    const name = input.name?.trim() || (typeof frontmatter.name === 'string' ? frontmatter.name.trim() : '');
    if (!name) throw new DomainError('validation_error', m.srv_chat_skill_import_needs_name());
    const description = typeof frontmatter.description === 'string' ? frontmatter.description.trim() : firstParagraph(body);
    return transaction(this.db, () => {
      const skill = this.insertManual(name, description, input.content, 'import', 'untrusted', actor, frontmatter, input.source);
      if (input.projectId) this.activate(input.projectId, [skill.id], actor);
      return skill;
    });
  }

  /** A SKILL.md fetched from a link; the link is kept in the event log for the trust review. */
  async importFromUrl(input: { url: string; projectId?: string }, actor: string): Promise<SkillWithBody> {
    if (input.projectId) this.projects.get(input.projectId);
    const url = skillFileUrl(input.url);
    const content = await fetchSkillFile(url);
    const { frontmatter } = parseSkillFile(content);
    const named = typeof frontmatter.name === 'string' && frontmatter.name.trim() !== '';
    const fallback = named ? undefined : skillNameFromPath(url.pathname);
    return this.importSkill({ content, source: url.href, ...(fallback ? { name: fallback } : {}), ...(input.projectId ? { projectId: input.projectId } : {}) }, actor);
  }

  // ------------------------------------------------------------------ skills per project

  /** templates.json of the shipped skills. */
  catalog(): SkillCatalog {
    return loadSkillCatalog(this.builtinDir);
  }

  /**
   * Why each skill is in a project. Shipped defaults and the project's own repository skills are
   * on until turned off there; every other skill is on only where it was installed or added.
   */
  private activations(projectId: string): Map<string, SkillActivation> {
    const out = new Map<string, SkillActivation>();
    const defaults = new Set(this.catalog().defaults);
    const implicit = this.db.prepare(`
      SELECT id, name, origin, project_id FROM skills
      WHERE status = 'available' AND ((origin = 'builtin' AND project_id IS NULL) OR project_id = ?)
    `).all(projectId) as Array<{ id: string; name: string; origin: string; project_id: string | null }>;
    for (const row of implicit) {
      if (row.project_id === projectId) out.set(row.id, { kind: row.origin === 'learned' ? 'added' : 'repository', templateId: null, on: true });
      else if (defaults.has(row.name)) out.set(row.id, { kind: 'default', templateId: null, on: true });
    }
    const rows = this.db.prepare('SELECT skill_id, enabled, via FROM project_skills WHERE project_id = ?').all(projectId) as Array<{ skill_id: string; enabled: number; via: string | null }>;
    for (const row of rows) {
      const known = out.get(row.skill_id);
      if (known) known.on = row.enabled === 1;
      else out.set(row.skill_id, { kind: row.via ? 'template' : 'added', templateId: row.via, on: row.enabled === 1 });
    }
    return out;
  }

  /** The skills on in a project: the only ones its agents may get (besides a work item's pins). */
  activeSkillIds(projectId: string): Set<string> {
    return new Set([...this.activations(projectId)].filter(([, a]) => a.on).map(([id]) => id));
  }

  /** A portable project carries its own skills and explicit choices. The receiving
   * installation supplies its own defaults. Agent and workflow references are
   * exported separately by the catalogue graph. */
  exportSkillIds(projectId: string): string[] {
    const chosen = new Set(this.db.prepare('SELECT skill_id FROM project_skills WHERE project_id = ? AND enabled = 1')
      .all(projectId).map(row => row.skill_id));
    return [...this.activations(projectId)]
      .filter(([id, activation]) => activation.on && (activation.kind !== 'default' || chosen.has(id)))
      .map(([id]) => id);
  }

  /** Turns skills on in a project; templateId records the template they were installed from. */
  activate(projectId: string, skillIds: string[], actor: string, templateId?: string): ProjectSkill[] {
    this.projects.get(projectId);
    const ids = [...new Set(skillIds)];
    return transaction(this.db, () => {
      for (const id of ids) this.row(id);
      const timestamp = now();
      for (const id of ids) {
        this.db.prepare(`
          INSERT INTO project_skills (project_id, skill_id, enabled, via, added_by, added_at) VALUES (?, ?, 1, ?, ?, ?)
          ON CONFLICT(project_id, skill_id) DO UPDATE SET enabled = 1, via = COALESCE(project_skills.via, excluded.via)
        `).run(projectId, id, templateId ?? null, actor, timestamp);
      }
      if (ids.length) this.events.append({ projectId, type: 'skill.project_activated', payload: { skillIds: ids, ...(templateId ? { templateId } : {}) }, actor });
      const activations = this.activations(projectId);
      return ids.map((id) => ({ ...toSkill(this.row(id)), activation: activations.get(id)! }));
    });
  }

  /** Turns a skill off in a project; it stays listed there as off, to be turned on again. */
  deactivate(projectId: string, skillId: string, actor: string): void {
    this.projects.get(projectId);
    transaction(this.db, () => {
      const row = this.row(skillId);
      this.db.prepare(`
        INSERT INTO project_skills (project_id, skill_id, enabled, via, added_by, added_at) VALUES (?, ?, 0, NULL, ?, ?)
        ON CONFLICT(project_id, skill_id) DO UPDATE SET enabled = 0
      `).run(projectId, skillId, actor, now());
      this.events.append({ projectId, type: 'skill.project_deactivated', payload: { skillId, name: row.name }, actor });
    });
  }

  /** Takes an installed or added skill off a project's list; defaults and repository skills can only be turned off. */
  removeFromProject(projectId: string, skillId: string, actor: string): void {
    this.projects.get(projectId);
    transaction(this.db, () => {
      const row = this.row(skillId);
      const kind = this.activations(projectId).get(skillId)?.kind;
      if (kind === 'default' || kind === 'repository') throw new DomainError('validation_error', kind === 'default' ? m.srv_chat_skill_default_not_removable({ name: row.name }) : m.srv_chat_skill_repository_not_removable({ name: row.name }));
      this.db.prepare('DELETE FROM project_skills WHERE project_id = ? AND skill_id = ?').run(projectId, skillId);
      this.events.append({ projectId, type: 'skill.project_removed', payload: { skillId, name: row.name }, actor });
    });
  }

  /** A project's skills (on and turned off) and the templates, with what its repository looks like. */
  async projectSkills(projectId: string): Promise<ProjectSkills> {
    const project = this.projects.get(projectId);
    const catalog = this.catalog();
    const activations = this.activations(projectId);
    const rows = activations.size
      ? byName(this.db.prepare(`SELECT * FROM skills WHERE id IN (${[...activations.keys()].map(() => '?').join(', ')})`).all(...activations.keys()) as unknown as SkillRow[], (row) => row.id)
      : [];
    const assignments = this.assignments();
    const shipped = new Map((this.db.prepare("SELECT * FROM skills WHERE origin = 'builtin' AND status = 'available'").all() as unknown as SkillRow[]).map((r) => [r.name, r]));
    const facts = await repoFacts(project.repoPath);
    const detected = await detectTemplates(project.repoPath, catalog.templates, facts);
    const used = new Map<SkillTemplateSkill, string[]>();
    for (const t of catalog.templates) for (const entry of t.skills) if (entry.detect) used.set(entry, await matchRule(facts, entry.detect));
    return {
      skills: rows.map((row) => ({ ...toSkill(row), assignments: assignments.filter((a) => a.skillId === row.id), activation: activations.get(row.id)! })),
      templates: catalog.templates.map((t) => ({
        id: t.id,
        name: t.name,
        description: t.description,
        icon: t.icon,
        skills: t.skills.map((entry) => {
          const row = entry.url ? this.linkedRow(entry.url) : shipped.get(entry.name);
          return {
            name: entry.name,
            skillId: row?.id ?? null,
            description: row?.description || entry.description || '',
            on: row ? activations.get(row.id)?.on === true : false,
            usable: row ? toSkill(row).usable : !!entry.url,
            url: entry.url ?? null,
            source: entry.source ?? null,
            license: entry.license ?? null,
            detected: used.get(entry) ?? null,
          };
        }),
        detected: detected.get(t.id) ?? [],
      })),
    };
  }

  /**
   * Installs skills of a template in a project (all of them, or the ones picked by name). Linked
   * skills are fetched now and trusted as the template brings them; the ones that could not be
   * had are listed in problems while the rest are turned on.
   */
  async installTemplate(projectId: string, templateId: string, names: string[] | undefined, actor: string): Promise<{ skills: ProjectSkill[]; problems: string[] }> {
    this.projects.get(projectId);
    const template = this.catalog().templates.find((t) => t.id === templateId);
    if (!template) throw new DomainError('not_found', m.srv_chat_template_not_found(), { templateId });
    if (names?.some((n) => !template.skills.some((s) => s.name === n))) throw new DomainError('validation_error', m.srv_chat_template_foreign_skill({ template: template.name }));
    const chosen = names ? template.skills.filter((s) => names.includes(s.name)) : template.skills;
    const ids: string[] = [];
    const problems: string[] = [];
    for (const entry of chosen) {
      if (entry.url) {
        try {
          const url = skillFileUrl(entry.url);
          ids.push(this.storeLinked(url.href, await fetchSkillFile(url), entry.name, template.name, actor).id);
        } catch (error) {
          problems.push(`${entry.name}: ${error instanceof Error ? error.message : String(error)}`);
        }
        continue;
      }
      const row = this.db.prepare("SELECT id FROM skills WHERE origin = 'builtin' AND status = 'available' AND name = ?").get(entry.name) as { id: string } | undefined;
      if (row) ids.push(row.id);
      else problems.push(m.srv_chat_template_skill_not_shipped({ name: entry.name }));
    }
    // Each problem is a skill's name with a message already rendered in the request's language.
    if (!ids.length) throw new DomainError('validation_error', problems.length ? verbatim(problems.join('; ')) : m.srv_chat_template_empty({ template: template.name }));
    return { skills: this.activate(projectId, ids, actor, templateId), problems };
  }

  /** The skill fetched from a template link, by its raw link. */
  private linkedRow(link: string): SkillRow | undefined {
    let href: string;
    try {
      href = skillFileUrl(link).href;
    } catch {
      return undefined;
    }
    return this.db.prepare("SELECT * FROM skills WHERE origin = 'remote' AND origin_path = ?").get(href) as SkillRow | undefined;
  }

  /**
   * Stores a SKILL.md fetched from a template link (origin "remote", the raw link as its path):
   * trusted, as the template brings it, in every version fetched; one blocked stays blocked.
   */
  private storeLinked(link: string, content: string, fallbackName: string, via: string, actor: string): Skill {
    const { frontmatter, body } = parseSkillFile(content);
    const name = typeof frontmatter.name === 'string' && frontmatter.name.trim() ? frontmatter.name.trim() : fallbackName;
    const description = typeof frontmatter.description === 'string' ? frontmatter.description.trim() : firstParagraph(body);
    const version = typeof frontmatter.version === 'string' ? frontmatter.version : null;
    const executable = JSON.stringify('hooks' in frontmatter ? ['front matter: hooks'] : []);
    const contentHash = hash(content);
    const timestamp = now();
    return transaction(this.db, () => {
      const existing = this.db.prepare("SELECT * FROM skills WHERE origin = 'remote' AND origin_path = ?").get(link) as SkillRow | undefined;
      if (existing) {
        if (existing.content_hash !== contentHash || existing.status !== 'available') {
          this.db.prepare(`
            UPDATE skills SET name = ?, description = ?, version = ?, content_hash = ?, body = ?, frontmatter = ?, executable = ?, status = 'available',
              trust = CASE WHEN trust = 'blocked' THEN 'blocked' ELSE 'trusted' END,
              trusted_hash = CASE WHEN trust = 'blocked' THEN trusted_hash ELSE ? END, updated_at = ? WHERE id = ?
          `).run(name, description, version, contentHash, content, JSON.stringify(frontmatter), executable, contentHash, timestamp, existing.id);
          this.events.append({ projectId: null, type: 'skill.changed', payload: { skillId: existing.id, source: link }, actor });
        }
        return toSkill(this.row(existing.id));
      }
      const id = randomUUID();
      this.db.prepare(`
        INSERT INTO skills (id, name, description, source, origin, origin_path, project_id, version, content_hash, body, frontmatter, executable, trust, trusted_hash, status, reviewed_by, reviewed_at, created_at, updated_at)
        VALUES (?, ?, ?, 'manual', 'remote', ?, NULL, ?, ?, ?, ?, ?, 'trusted', ?, 'available', ?, ?, ?, ?)
      `).run(id, name, description, link, version, contentHash, content, JSON.stringify(frontmatter), executable, contentHash, `the ${via} template`, timestamp, timestamp, timestamp);
      this.events.append({ projectId: null, type: 'skill.added', payload: { skillId: id, name, origin: 'remote', trust: 'trusted', source: link }, actor });
      return toSkill(this.row(id));
    });
  }

  /** Fetches every linked template skill again, so they follow their source; a link that fails keeps the last version. */
  async refreshLinked(actor: string): Promise<{ updated: number; failed: number }> {
    const rows = this.db.prepare("SELECT id, name, origin_path, content_hash FROM skills WHERE origin = 'remote' AND origin_path IS NOT NULL").all() as Array<{ id: string; name: string; origin_path: string; content_hash: string }>;
    let updated = 0;
    let failed = 0;
    for (const row of rows) {
      try {
        const content = await fetchSkillFile(new URL(row.origin_path));
        if (hash(content) === row.content_hash) continue;
        this.storeLinked(row.origin_path, content, row.name, 'its', actor);
        updated++;
      } catch {
        failed++;
      }
    }
    return { updated, failed };
  }

  update(id: string, patch: { name?: string; description?: string; body?: string; agentIds?: string[]; active?: boolean }, actor: string): SkillWithBody {
    let editedRoot: string | undefined;
    try {
      return transaction(this.db, () => {
        const row = this.row(id);
        const contentChanged = (patch.name !== undefined && patch.name.trim() !== row.name)
          || (patch.description !== undefined && patch.description.trim() !== row.description)
          || (patch.body !== undefined && patch.body !== row.body);
        if (patch.agentIds) this.setAgents(id, patch.agentIds, actor);
        if (patch.active !== undefined) this.setActive(id, patch.active, actor);
        if (!contentChanged) return this.get(id);
        if (row.source === 'discovered') throw new DomainError('conflict', m.srv_chat_skill_discovered_read_only());
        if (row.origin === 'remote') throw new DomainError('conflict', m.srv_chat_skill_remote_read_only({ source: row.origin_path ?? '' }));
        const body = patch.body ?? row.body;
        if (row.origin === 'learned' && 'hooks' in parseSkillFile(body).frontmatter) {
          throw new DomainError('validation_error', m.srv_lessons_skill_executable_forbidden());
        }
        const asset = this.catalogAsset(row.id);
        let contentHash = hash(body);
        if (asset) {
          // The source bundle stays immutable. Editing creates an independent current
          // asset snapshot; unknown support-file changes cannot enter through this edit.
          const files = this.catalogAssetFiles(asset, row.body);
          if (!files) invalidCatalog();
          editedRoot = join(dirname(asset.root), `edit-${randomUUID()}`);
          mkdirSync(editedRoot, { mode: 0o700 });
          let totalBytes = 0;
          const manifest = files.map((file) => {
            const bytes = file.path === 'SKILL.md' ? Buffer.from(body) : readFileSync(join(asset.root, file.path));
            totalBytes += bytes.length;
            if (bytes.length > CATALOG_LIMITS.blob || totalBytes > CATALOG_LIMITS.decoded) invalidCatalog();
            const path = join(editedRoot!, file.path);
            mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
            writeFileSync(path, bytes, { flag: 'wx', mode: file.executable ? 0o700 : 0o600 });
            return { ...file, hash: hash(bytes) };
          });
          contentHash = hash(JSON.stringify(manifest));
          this.db.prepare('UPDATE catalog_skill_assets SET root = ?, manifest = ? WHERE skill_id = ?').run(editedRoot, JSON.stringify(manifest), id); // i18n-ignore: internal SQL, never displayed.
          this.db.prepare('UPDATE skills SET origin_path = ? WHERE id = ?').run(join(editedRoot, 'SKILL.md'), id); // i18n-ignore: internal SQL, never displayed.
        }
        // The person editing a manual or already-trusted learned skill is approving their own edit.
        // Imported copies still require explicit review of the new current manifest.
        const trustedHash = row.trust === 'trusted' && (row.origin === 'manual' || row.origin === 'learned') ? contentHash : row.trusted_hash;
        const trust = row.trust === 'trusted' && trustedHash !== contentHash ? 'untrusted' : row.trust;
        this.db.prepare('UPDATE skills SET name = ?, description = ?, body = ?, content_hash = ?, trusted_hash = ?, trust = ?, updated_at = ? WHERE id = ?')
          .run(patch.name?.trim() || row.name, patch.description?.trim() ?? row.description, body, contentHash, trustedHash, trust, now(), id);
        this.events.append({ projectId: row.project_id, type: 'skill.changed', payload: { skillId: id }, actor });
        return this.get(id);
      });
    } catch (error) {
      if (editedRoot && this.catalogAsset(id)?.root !== editedRoot) rmSync(editedRoot, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * The agents that may use a skill. A non-empty list limits the skill to them (each gets a
   * dynamic agent-level rule, a disabled one is lifted); agent-level rules of agents left out are
   * removed. An empty list opens the skill to every agent again. Phase and project rules stay.
   */
  setAgents(id: string, agentIds: string[], actor: string): SkillWithBody {
    return transaction(this.db, () => {
      const row = this.row(id);
      const wanted = [...new Set(agentIds)];
      for (const agentId of wanted) {
        if (!this.db.prepare('SELECT 1 FROM agents WHERE id = ? AND deleted_at IS NULL').get(agentId)) throw new DomainError('not_found', m.srv_chat_agent_not_found(), { agentId });
      }
      const existing = this.db.prepare('SELECT * FROM skill_assignments WHERE skill_id = ? AND agent_id IS NOT NULL AND phase IS NULL AND project_id IS NULL')
        .all(id) as unknown as AssignmentRow[];
      for (const rule of existing) {
        if (!wanted.includes(rule.agent_id!)) this.db.prepare('DELETE FROM skill_assignments WHERE id = ?').run(rule.id);
        else if (rule.mode === 'disabled') this.db.prepare("UPDATE skill_assignments SET mode = 'dynamic' WHERE id = ?").run(rule.id);
      }
      for (const agentId of wanted) {
        if (existing.some((r) => r.agent_id === agentId)) continue;
        this.db.prepare("INSERT INTO skill_assignments (id, skill_id, agent_id, phase, project_id, mode, created_at) VALUES (?, ?, ?, NULL, NULL, 'dynamic', ?)")
          .run(randomUUID(), id, agentId, now());
      }
      this.db.prepare('UPDATE skills SET agent_scope = ?, updated_at = ? WHERE id = ?').run(wanted.length ? 'assigned' : 'all', now(), id);
      this.events.append({ projectId: row.project_id, type: 'skill.agents_changed', payload: { skillId: id, name: row.name, agentIds: wanted }, actor });
      return this.get(id);
    });
  }

  /** Active is "not blocked". Reactivating trusts a manual skill's own version; others go back to review. */
  setActive(id: string, active: boolean, actor: string): SkillWithBody {
    return transaction(this.db, () => {
      const row = this.row(id);
      if (active === (row.trust !== 'blocked')) return this.get(id);
      const trust: SkillTrust = !active ? 'blocked' : row.origin === 'manual' ? 'trusted' : 'untrusted';
      this.db.prepare('UPDATE skills SET trust = ?, trusted_hash = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?')
        .run(trust, trust === 'trusted' ? row.content_hash : null, actor, now(), now(), id);
      this.events.append({ projectId: row.project_id, type: 'skill.trust_changed', payload: { skillId: id, name: row.name, trust, reason: active ? 'activated' : 'deactivated' }, actor });
      return this.get(id);
    });
  }

  setTrust(id: string, trust: SkillTrust, actor: string, options: { acknowledgeExecutable?: boolean } = {}): SkillWithBody {
    return transaction(this.db, () => {
      const row = this.row(id);
      const executable = JSON.parse(row.executable) as string[];
      if (trust === 'trusted' && executable.length && !options.acknowledgeExecutable) {
        throw new DomainError('requires_approval', m.srv_chat_skill_executable_review({ files: `${executable.slice(0, 5).join(', ')}${executable.length > 5 ? ', …' : ''}` }), { executable });
      }
      this.db.prepare('UPDATE skills SET trust = ?, trusted_hash = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?')
        .run(trust, trust === 'trusted' ? row.content_hash : null, actor, now(), now(), id);
      this.events.append({ projectId: row.project_id, type: 'skill.trust_changed', payload: { skillId: id, name: row.name, trust, executable: executable.length }, actor });
      return this.get(id);
    });
  }

  assignments(filter: { skillId?: string; agentId?: string } = {}): SkillAssignment[] {
    return (this.db.prepare('SELECT * FROM skill_assignments WHERE (? IS NULL OR skill_id = ?) AND (? IS NULL OR agent_id = ?) ORDER BY created_at')
      .all(filter.skillId ?? null, filter.skillId ?? null, filter.agentId ?? null, filter.agentId ?? null) as unknown as AssignmentRow[]).map(toAssignment);
  }

  /** The names of the skills each agent is given in this project, by agent ID (a disabled rule gives none). */
  agentSkillNames(projectId: string): Map<string, string[]> {
    const rows = this.db.prepare(`
      SELECT a.agent_id AS agentId, s.name AS name FROM skill_assignments a JOIN skills s ON s.id = a.skill_id
      WHERE a.agent_id IS NOT NULL AND a.mode <> 'disabled' AND (a.project_id IS NULL OR a.project_id = ?) ORDER BY a.created_at
    `).all(projectId) as Array<{ agentId: string; name: string }>;
    const names = new Map<string, string[]>();
    for (const row of rows) names.set(row.agentId, [...(names.get(row.agentId) ?? []), row.name]);
    return names;
  }

  /** Sets the mode for one scope (agent, phase, project; any may be empty = all). */
  assign(input: { skillId: string; agentId?: string | null; phase?: string | null; projectId?: string | null; mode: SkillMode }, actor: string): SkillAssignment {
    return transaction(this.db, () => {
      const skill = this.row(input.skillId);
      if (input.agentId && !this.db.prepare('SELECT 1 FROM agents WHERE id = ? AND deleted_at IS NULL').get(input.agentId)) throw new DomainError('not_found', m.srv_chat_agent_not_found());
      if (input.projectId) this.projects.get(input.projectId);
      const existing = this.db.prepare(`
        SELECT * FROM skill_assignments WHERE skill_id = ? AND COALESCE(agent_id, '') = ? AND COALESCE(phase, '') = ? AND COALESCE(project_id, '') = ?
      `).get(input.skillId, input.agentId ?? '', input.phase ?? '', input.projectId ?? '') as AssignmentRow | undefined;
      let id: string;
      if (existing) {
        id = existing.id;
        this.db.prepare('UPDATE skill_assignments SET mode = ? WHERE id = ?').run(input.mode, id);
      } else {
        id = randomUUID();
        this.db.prepare('INSERT INTO skill_assignments (id, skill_id, agent_id, phase, project_id, mode, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(id, input.skillId, input.agentId ?? null, input.phase ?? null, input.projectId ?? null, input.mode, now());
      }
      this.events.append({ projectId: input.projectId ?? null, type: 'skill.assignment_changed', payload: { skillId: input.skillId, name: skill.name, agentId: input.agentId ?? null, phase: input.phase ?? null, mode: input.mode }, actor });
      // A rule for one project uses the skill there, so it is turned on in that project.
      if (input.projectId && input.mode !== 'disabled' && !this.activeSkillIds(input.projectId).has(input.skillId)) this.activate(input.projectId, [input.skillId], actor);
      return toAssignment(this.db.prepare('SELECT * FROM skill_assignments WHERE id = ?').get(id) as unknown as AssignmentRow);
    });
  }

  unassign(assignmentId: string, actor: string): void {
    transaction(this.db, () => {
      const row = this.db.prepare('SELECT * FROM skill_assignments WHERE id = ?').get(assignmentId) as AssignmentRow | undefined;
      if (!row) throw new DomainError('not_found', m.srv_chat_assignment_not_found());
      this.db.prepare('DELETE FROM skill_assignments WHERE id = ?').run(assignmentId);
      this.events.append({ projectId: row.project_id, type: 'skill.assignment_changed', payload: { skillId: row.skill_id, agentId: row.agent_id, phase: row.phase, mode: null }, actor });
    });
  }

  /** The shipped skill with this name (a person's own skill of the same name is not it), or null. */
  builtinIdByName(name: string): string | null {
    const row = this.db.prepare("SELECT id FROM skills WHERE origin = 'builtin' AND name = ? AND status = 'available' ORDER BY id LIMIT 1").get(name) as { id: string } | undefined;
    return row?.id ?? null;
  }

  // ------------------------------------------------------------------ selection for one execution

  private scopedRows(projectId: string, wanted?: ReadonlySet<string>): SkillRow[] {
    const ids = wanted ? JSON.stringify([...wanted]) : null;
    return byName(this.db.prepare("SELECT * FROM skills WHERE status = 'available' AND trust <> 'blocked' AND (project_id IS NULL OR project_id = ?) AND (? IS NULL OR id IN (SELECT value FROM json_each(?)))")
      .all(projectId, ids, ids) as unknown as SkillRow[], (row) => row.id);
  }

  private rulesForProject(projectId: string): Map<string, AssignmentRow[]> {
    const bySkill = new Map<string, AssignmentRow[]>();
    const rows = this.db.prepare('SELECT * FROM skill_assignments WHERE project_id IS NULL OR project_id = ? ORDER BY created_at').all(projectId) as unknown as AssignmentRow[];
    for (const row of rows) {
      const rules = bySkill.get(row.skill_id);
      if (rules) rules.push(row);
      else bySkill.set(row.skill_id, [row]);
    }
    return bySkill;
  }

  private trustedRows(projectId: string, wanted?: ReadonlySet<string>): SkillRow[] {
    const active = this.activeSkillIds(projectId);
    return this.scopedRows(projectId, wanted).filter(row => active.has(row.id) && isUsable(row))
      .map(row => this.catalogIntegrity(row)).filter(isUsable);
  }

  listAvailableSkills(scope: SkillScope, page: SkillPageRequest = {}): SkillListPage {
    const rules = this.rulesForProject(scope.projectId);
    const descriptors = this.trustedRows(scope.projectId).filter(row => skillMode(row, rules.get(row.id) ?? [], scope.agentId, scope.phase).allowed).map(skillDescriptor);
    return skillListPage(descriptors, page);
  }

  /** Team metadata alone conveys no permission to read another agent's skill. */
  listTeamSkills(projectId: string, activeAgentIds: readonly string[], page: SkillPageRequest = {}): SkillListPage<TeamSkillDescriptor> {
    const rules = this.rulesForProject(projectId);
    const descriptors: TeamSkillDescriptor[] = [];
    for (const row of this.trustedRows(projectId)) {
      const skillRules = rules.get(row.id) ?? [];
      const phases = [...new Set(skillRules.flatMap(rule => rule.phase ? [rule.phase] : []))].sort();
      const entries: Array<[string, TeamSkillDescriptor['phasesByAgent'][string]]> = [];
      for (const agentId of activeAgentIds) {
        const allowed = phases.filter(phase => skillMode(row, skillRules, agentId, phase).allowed);
        if (skillMode(row, skillRules, agentId, null).allowed) {
          entries.push([agentId, { include: null, exclude: phases.filter(phase => !allowed.includes(phase)) }]);
        } else if (allowed.length) {
          entries.push([agentId, { include: allowed, exclude: [] }]);
        }
      }
      if (entries.length) descriptors.push({ ...skillDescriptor(row), agentIds: entries.map(([id]) => id), phasesByAgent: Object.fromEntries(entries) });
    }
    return skillListPage(descriptors, page);
  }

  /** Host evidence of current permission, shared with body reads; no reviewer can grant access. */
  availability(scope: SkillScope, skillId: string, contentHash?: string, pinnedSkillIds: readonly string[] = []):
    { available: true; contentHash: string } | { available: false; reason: SkillUnavailableReason } {
    const access = this.availableRow(scope, skillId, contentHash, pinnedSkillIds);
    return access.available ? { available: true, contentHash: access.row.content_hash } : access;
  }

  /** Captured prompt bodies must still have their exact authority/version at dispatch. */
  assertInitialSources(scope: SkillScope, sources: readonly { skillId: string; contentHash: string }[] | undefined, pinnedSkillIds: readonly string[] = []): void {
    // Absence is legacy/unknown evidence, never proof that the prompt contains no sources.
    if (!Array.isArray(sources)) throw new DomainError('conflict', m.srv_catalog_agent_skill_changed());
    for (const source of sources) {
      if (!source || typeof source.skillId !== 'string' || !source.skillId || typeof source.contentHash !== 'string' || !source.contentHash) {
        throw new DomainError('conflict', m.srv_catalog_agent_skill_changed());
      }
      const access = this.availability(scope, source.skillId, source.contentHash, pinnedSkillIds);
      if (!access.available) throw new DomainError(access.reason === 'source_changed' ? 'conflict' : 'forbidden',
        access.reason === 'source_changed' ? m.srv_catalog_agent_skill_changed() : m.srv_catalog_agent_skill_unavailable());
    }
  }

  private availableRow(scope: SkillScope, skillId: string, contentHash: string | undefined, pinnedSkillIds: readonly string[]):
    { available: true; row: SkillRow } | { available: false; reason: SkillUnavailableReason } {
    const row = this.db.prepare('SELECT * FROM skills WHERE id = ?').get(skillId) as SkillRow | undefined;
    if (!row || row.status !== 'available' || (row.project_id !== null && row.project_id !== scope.projectId)) return { available: false, reason: 'not_available' };
    const active = this.activations(scope.projectId).get(skillId);
    if (!(active?.on || (!active && pinnedSkillIds.includes(skillId)))) return { available: false, reason: 'inactive' };
    if (!skillMode(row, this.rulesForProject(scope.projectId).get(skillId) ?? [], scope.agentId, scope.phase, scope.teamSkillIds?.includes(skillId) === true).allowed) return { available: false, reason: 'scope_denied' };
    if (!isUsable(row) || !isUsable(this.catalogIntegrity(row))) return { available: false, reason: 'untrusted' };
    if (contentHash !== undefined && contentHash !== row.content_hash) return { available: false, reason: 'source_changed' };
    return { available: true, row };
  }

  /** Full trusted source, independent of the initial prompt budget. */
  readAvailableSkill(scope: SkillScope, input: SkillReadRequest, pinnedSkillIds: readonly string[] = []): SkillBodyPage {
    const { offset, limit } = skillPageBounds(input, SKILL_READ_MAX, SKILL_READ_MAX);
    const access = this.availableRow(scope, input.skillId, input.contentHash, pinnedSkillIds);
    if (!access.available) throw new DomainError(access.reason === 'source_changed' ? 'conflict' : 'forbidden',
      access.reason === 'source_changed' ? m.srv_catalog_agent_skill_changed() : m.srv_catalog_agent_skill_unavailable());
    const row = access.row;
    const totalChars = row.body.length;
    if (offset >= totalChars && offset !== 0) throw invalidSkillPage();
    const end = Math.min(offset + limit, totalChars);
    const supportFilesRoot = this.supportFilesRoot(row);
    return { id: row.id, name: row.name, contentHash: row.content_hash, offset, nextOffset: end < totalChars ? end : null,
      totalChars, body: row.body.slice(offset, end), ...(supportFilesRoot ? { supportFilesRoot } : {}) };
  }

  /** Explicit requests can only influence staffing for active trusted project skills. */
  calledFor(input: { projectId: string; skillIds?: readonly string[] }): ReadonlySet<string> {
    if (!input.skillIds?.length) return new Set();
    return new Set(this.trustedRows(input.projectId, new Set(input.skillIds)).map(row => row.id));
  }

  /** Count the requested skills this agent holds and can use in the actual phase. */
  heldBy(scope: SkillScope, called: ReadonlySet<string>): number {
    if (!called.size) return 0;
    const rules = this.rulesForProject(scope.projectId);
    return this.scopedRows(scope.projectId, called).filter(row => {
      const skillRules = rules.get(row.id) ?? [];
      return skillMode(row, skillRules, scope.agentId, scope.phase).allowed
        && skillRules.some(rule => rule.agent_id === scope.agentId && rule.mode !== 'disabled' && holdsIn(rule.phase, scope.phase));
    }).length;
  }

  private quarantinedSkillHashes(projectId: string): Set<string> {
    const row = this.db.prepare(`
      SELECT kr.content AS content
      FROM knowledge_documents kd
      JOIN knowledge_revisions kr ON kr.document_id = kd.id AND kr.version = kd.current_version
      WHERE kd.project_id = ? AND kd.canonical_key = 'lessons:quarantine'
    `).get(projectId) as { content: string } | undefined;
    if (!row) return new Set();
    try {
      const parsed = JSON.parse(row.content) as { entries?: Array<{ kind?: string; id?: string }> };
      return new Set(
        (parsed.entries ?? [])
          .filter((e) => e.kind === 'skill_hash' && typeof e.id === 'string')
          .map((e) => e.id!),
      );
    } catch {
      return new Set();
    }
  }

  /** Explicit IDs require project activation; a person's pin can bring an unattached skill. */
  /**
   * anyOwner: the work takes its requested skills from the whole team (the Hub's quick work mode, where one
   * agent covers every role), so a requested skill limited to other teammates reaches this agent too. A rule
   * disabling it for this agent or phase, the project's switch and trust still apply.
   */
  select(input: SkillScope & { pinnedSkillIds?: readonly string[]; stepSkillIds?: readonly string[]; skillIds?: readonly string[]; anyOwner?: boolean }): SkillSelection {
    const active = this.activations(input.projectId);
    const quarantined = this.quarantinedSkillHashes(input.projectId);
    const shown = this.revisedIn(input.projectId, active, quarantined);
    const pins = new Set(input.pinnedSkillIds ?? []);
    const steps = new Set((input.stepSkillIds ?? []).filter(id => !pins.has(id)));
    const explicit = new Set(input.skillIds ?? []);
    // Only the rows this selection can use are read: every row carries its whole body, and a round over all agents selects hundreds of times.
    const wanted = new Set([...pins, ...steps]);
    for (const [id, activation] of active) if (activation.on) wanted.add(id);
    const rows = this.scopedRows(input.projectId, wanted);
    const assignments = this.rulesForProject(input.projectId);
    const pinned: SelectedSkill[] = [];
    const selected: SelectedSkill[] = [];
    const skipped: SkillSelection['skipped'] = [];
    const dynamic: SkillRow[] = [];
    const skipForced = (row: SkillRow, why: string) => skipped.push({ skillId: row.id, name: row.name, reason: `${pins.has(row.id) ? 'pinned to this work item' : STEP_REASON}, but ${why}` });
    for (const storedRow of rows) {
      // A revision acts only through the skill it revises (revisedIn).
      if (storedRow.revises_skill_id) continue;
      if (storedRow.origin !== 'builtin' && quarantined.has(storedRow.content_hash)) {
        skipped.push({ skillId: storedRow.id, name: storedRow.name, reason: 'muted by counterfactual negative-transfer quarantine' });
        continue;
      }
      const isStep = steps.has(storedRow.id);
      const isPinned = pins.has(storedRow.id) || isStep;
      const activation = active.get(storedRow.id);
      if ((isStep && !activation?.on) || (pins.has(storedRow.id) && activation?.on === false)) {
        skipForced(storedRow, 'off in this project');
        continue;
      }
      const access = skillMode(storedRow, assignments.get(storedRow.id) ?? [], input.agentId, input.phase, input.anyOwner === true && explicit.has(storedRow.id));
      if (!access.allowed) {
        if (isPinned) skipForced(storedRow, access.disabled ? `disabled for ${disabledScope(access.disabled)}` : 'limited to its assigned agents');
        continue;
      }
      const mode = access.mode;
      if (!isPinned && mode !== 'mandatory' && !explicit.has(storedRow.id)) continue;
      const row = this.catalogIntegrity(storedRow);
      const usable = isUsable(row);
      if (isPinned) {
        if (!usable) skipForced(row, 'not trusted in its current version');
        else pinned.push({ skillId: row.id, name: row.name, mode: 'pinned', reason: isStep ? STEP_REASON : mode === 'mandatory' ? 'pinned to this work item (also mandatory)' : 'pinned to this work item', ...this.loaded(shown(row)) });
      } else if (mode === 'mandatory') {
        if (!usable) skipped.push({ skillId: row.id, name: row.name, reason: 'mandatory, but not trusted in its current version' });
        else selected.push({ skillId: row.id, name: row.name, mode, reason: 'mandatory for this agent/phase/project', ...this.loaded(shown(row)) });
      } else if (usable) dynamic.push(row);
    }
    const explicitOrder = new Map([...explicit].map((id, index) => [id, index]));
    dynamic.sort((a, b) => explicitOrder.get(a.id)! - explicitOrder.get(b.id)!);
    // One copy of a skill per run. Two skills with one name, or a skill fetched from a link and the
    // shipped skill that replaced it, are the same skill: a pin (a person's choice) goes first,
    // then the shipped one, then a mandatory one before a dynamic one.
    const replacedBy = new Map(this.catalog().replaced.map((r) => [r.url, r.by.toLowerCase()]));
    const rowOf = new Map(rows.map((r) => [r.id, r]));
    const identity = (id: string) => {
      const row = rowOf.get(id)!;
      return (row.origin === 'remote' && row.origin_path && replacedBy.get(row.origin_path)) || row.name.toLowerCase();
    };
    const rank = (id: string, mode: string) => (mode === 'pinned' ? 0 : rowOf.get(id)!.origin === 'builtin' ? 1 : mode === 'mandatory' ? 2 : 3);
    const candidates = [...pinned, ...selected, ...dynamic.map(row => ({ skillId: row.id, name: row.name, mode: 'dynamic' }))];
    const kept = new Map<string, { skillId: string; name: string; mode: string }>();
    for (const c of candidates) {
      const best = kept.get(identity(c.skillId));
      if (!best || rank(c.skillId, c.mode) < rank(best.skillId, best.mode)) kept.set(identity(c.skillId), c);
    }
    const doubles = new Set<string>();
    for (const c of candidates) {
      const winner = kept.get(identity(c.skillId))!;
      if (winner.skillId === c.skillId) continue;
      doubles.add(c.skillId);
      skipped.push({ skillId: c.skillId, name: c.name, reason: `the same skill as ${winner.name} (${rowOf.get(winner.skillId)!.origin}), which is loaded instead` });
    }
    for (const list of [pinned, selected]) list.splice(0, list.length, ...list.filter((s) => !doubles.has(s.skillId)));
    for (const [index, row] of dynamic.filter(row => !doubles.has(row.id)).entries()) {
      const deferred = index >= MAX_DYNAMIC;
      const body = this.loaded(shown(row));
      selected.push({ skillId: row.id, name: row.name, mode: 'dynamic', reason: m.srv_catalog_agent_skill_explicit(),
        ...body, ...(deferred ? { body: '', truncated: true } : {}) });
    }
    // Pins and step skills that are blocked, missing or another project's: not among the rows at all.
    const gone = (skillId: string, because: string) => {
      if (rows.some((r) => r.id === skillId)) return;
      const row = this.db.prepare('SELECT name FROM skills WHERE id = ?').get(skillId) as { name: string } | undefined;
      skipped.push({ skillId, name: row?.name ?? 'removed skill', reason: `${because}, but blocked or no longer available` });
    };
    for (const skillId of pins) gone(skillId, 'pinned to this work item');
    for (const skillId of steps) gone(skillId, STEP_REASON);
    // Keep the short foundations decision guide usable even when added after an older team's
    // longer mandatory skills. Pins still win; this never bypasses trust, scope or disabled rules.
    selected.sort((a, b) => Number(b.name === BUSINESS_FOUNDATIONS_SKILL && b.mode === 'mandatory') - Number(a.name === BUSINESS_FOUNDATIONS_SKILL && a.mode === 'mandatory'));
    // Owner pins and workflow steps win. Reserve the explicitly requested task methods next;
    // ambient mandatory context remains available through its complete read_catalog_skill pointer.
    let budget = input.phase === 'dynamic' ? DYNAMIC_RUN_CHARS : TOTAL_CHARS;
    const all = [...pinned, ...selected];
    const requested = selected.filter(skill => explicit.has(skill.skillId));
    requested.sort((a, b) => explicitOrder.get(a.skillId)! - explicitOrder.get(b.skillId)!);
    const allocationOrder = [...pinned, ...requested, ...selected.filter(skill => !explicit.has(skill.skillId))];
    for (const skill of allocationOrder) {
      // Resource locations are indivisible metadata, not part of the source-text cap. Both still
      // count toward the shared budget. Never hand a model half an absolute file path.
      const source = shown(rowOf.get(skill.skillId)!).body;
      const metadata = skill.body ? skill.body.slice(source.length) : '';
      const limit = Math.max(0, Math.min(skill.mode === 'dynamic' ? DYNAMIC_CHARS : MANDATORY_CHARS, budget - metadata.length));
      const suffix = '\n\n[… truncated]'; // i18n-ignore: model input.
      const delivered = !skill.body ? '' : source.length <= limit ? source
        : limit <= suffix.length ? '' : source.slice(0, limit - suffix.length) + suffix;
      skill.deliveredChars = delivered === source ? source.length : Math.max(0, delivered.length - suffix.length);
      if (skill.deliveredChars < source.length) skill.truncated = true;
      skill.body = delivered ? delivered + metadata : '';
      budget -= skill.body.length;
    }
    return { selected: all, skipped };
  }

  // ------------------------------------------------------------------ upgrades of earlier data

  /**
   * Runs an upgrade of skill data once: unless the key records that it ran, `fn` runs and the key
   * is recorded with it, in one transaction. undefined when it ran before.
   */
  runOnce<T>(key: string, fn: () => T): T | undefined {
    return transaction(this.db, () => {
      if (this.setting(key) !== undefined) return undefined;
      const result = fn();
      this.saveSetting(key, now());
      return result;
    });
  }

  /**
   * "skillId agentId" for every agent that has or ever had a rule for a skill, from the event log;
   * a rule that is gone was taken away by a person.
   */
  agentRuleHistory(): Set<string> {
    const rows = this.db.prepare("SELECT payload FROM events WHERE type IN ('skill.assignment_changed', 'skill.agents_changed')").all() as Array<{ payload: string }>;
    const out = new Set<string>();
    for (const row of rows) {
      const p = JSON.parse(row.payload) as { skillId?: string; agentId?: string | null; agentIds?: string[] };
      if (!p.skillId) continue;
      for (const agentId of [p.agentId, ...(p.agentIds ?? [])]) if (agentId) out.add(`${p.skillId} ${agentId}`);
    }
    return out;
  }

  /** Skills whose entire allowed-agent list a person has explicitly chosen. */
  agentScopeHistory(): Set<string> {
    const rows = this.db.prepare("SELECT json_extract(payload, '$.skillId') AS id FROM events WHERE type = 'skill.agents_changed'").all() as Array<{ id: string | null }>; // i18n-ignore: internal SQL.
    return new Set(rows.flatMap((row) => row.id ? [row.id] : []));
  }

  /**
   * Turns off a skill fetched from a template link a shipped skill has since replaced (catalog
   * "replaced") in each project where the shipped one is on, so a project has one copy. Each link
   * is handled once, so a copy a person turns on again stays on; it stays on the project's list.
   */
  turnOffReplacedLinks(actor: string): Array<{ projectId: string; skillId: string; name: string }> {
    return transaction(this.db, () => {
      const done = new Set(this.setting<string[]>(REPLACED_KEY) ?? []);
      const handled: string[] = [];
      const out: Array<{ projectId: string; skillId: string; name: string }> = [];
      for (const { url, by } of this.catalog().replaced) {
        if (done.has(url)) continue;
        const shipped = this.db.prepare("SELECT id FROM skills WHERE origin = 'builtin' AND status = 'available' AND name = ?").get(by) as { id: string } | undefined;
        if (!shipped) continue; // not found by a scan yet: the next scan tries again
        handled.push(url);
        const linked = this.db.prepare("SELECT id, name FROM skills WHERE origin = 'remote' AND origin_path = ?").get(url) as { id: string; name: string } | undefined;
        if (!linked) continue;
        for (const project of this.projects.list({ includeArchived: true })) {
          const active = this.activeSkillIds(project.id);
          if (!active.has(linked.id) || !active.has(shipped.id)) continue;
          this.deactivate(project.id, linked.id, actor);
          out.push({ projectId: project.id, skillId: linked.id, name: linked.name });
        }
      }
      if (handled.length) this.saveSetting(REPLACED_KEY, [...done, ...handled]);
      return out;
    });
  }

  // ------------------------------------------------------------------ internals

  private setting<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : undefined;
  }

  private saveSetting(key: string, value: unknown): void {
    this.db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .run(key, JSON.stringify(value), now());
  }

  private insertManual(name: string, description: string, body: string, origin: string, trust: SkillTrust, actor: string, frontmatter: Record<string, unknown> = {}, source?: string): SkillWithBody {
    return transaction(this.db, () => {
      const id = randomUUID();
      const timestamp = now();
      const contentHash = hash(body);
      this.db.prepare(`
        INSERT INTO skills (id, name, description, source, origin, origin_path, project_id, version, content_hash, body, frontmatter, executable, trust, trusted_hash, status, reviewed_by, reviewed_at, created_at, updated_at)
        VALUES (?, ?, ?, 'manual', ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, 'available', ?, ?, ?, ?)
      `).run(
        id, name.trim(), description.trim(), origin,
        typeof frontmatter.version === 'string' ? frontmatter.version : null,
        contentHash, body, JSON.stringify(frontmatter), JSON.stringify('hooks' in frontmatter ? ['front matter: hooks'] : []),
        trust, trust === 'trusted' ? contentHash : null,
        trust === 'trusted' ? actor : null, trust === 'trusted' ? timestamp : null,
        timestamp, timestamp,
      );
      this.events.append({ projectId: null, type: 'skill.added', payload: { skillId: id, name, origin, trust, ...(source ? { source } : {}) }, actor });
      return this.get(id);
    });
  }

  private catalogAsset(id: string): { root: string; manifest: string } | undefined {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'catalog_skill_assets'").get()) return undefined; // i18n-ignore: internal SQL, never displayed.
    return this.db.prepare('SELECT root, manifest FROM catalog_skill_assets WHERE skill_id = ?').get(id) as { root: string; manifest: string } | undefined; // i18n-ignore: internal SQL, never displayed.
  }

  /** Catalog presence probes never revoke trust or publish events. Execution still checks integrity. */
  catalogPresence(id: string): { present: boolean; usable: boolean } {
    const row = this.db.prepare('SELECT * FROM skills WHERE id=?').get(id) as SkillRow | undefined; // i18n-ignore: internal SQL.
    if (!row || row.status !== 'available') return { present: false, usable: false };
    try {
      if (row.origin_path && (!lstatSync(row.origin_path).isFile() || lstatSync(row.origin_path).isSymbolicLink())) return { present: false, usable: false };
      const asset = this.catalogAsset(id);
      if (!asset) return { present: true, usable: isUsable(row) };
      if (lstatSync(asset.root).isSymbolicLink()) return { present: false, usable: false };
      for (const entry of JSON.parse(asset.manifest) as Array<{ path: string }>) {
        if (!safeCatalogPath(entry.path)) return { present: false, usable: false };
        let path = asset.root;
        for (const segment of entry.path.split('/')) {
          path = join(path, segment);
          if (lstatSync(path).isSymbolicLink()) return { present: false, usable: false };
        }
        if (!lstatSync(path).isFile()) return { present: false, usable: false };
      }
      return { present: true, usable: isUsable(row) && this.catalogAssetFiles(asset, row.body) !== null };
    } catch { return { present: false, usable: false }; }
  }

  private catalogAssetFiles(asset: { root: string; manifest: string }, body: string): Array<{ path: string; hash: string; executable: boolean }> | null {
    try {
      const actual: Array<{ path: string; hash: string; executable: boolean }> = [];
      let totalBytes = 0;
      const visit = (dir: string, prefix = '') => {
        for (const name of readdirSync(dir).sort()) {
          const path = prefix + name, absolute = join(dir, name), stat = lstatSync(absolute);
          if (!safeCatalogPath(path) || stat.isSymbolicLink()) throw new Error();
          if (stat.isDirectory()) visit(absolute, path + '/');
          else if (stat.isFile()) {
            totalBytes += stat.size;
            if (stat.size > CATALOG_LIMITS.blob || totalBytes > CATALOG_LIMITS.decoded || actual.length >= CATALOG_LIMITS.files) throw new Error();
            actual.push({ path, hash: hash(readFileSync(absolute)), executable: !!(stat.mode & 0o111) });
          } else throw new Error();
        }
      };
      visit(asset.root);
      const expected = JSON.parse(asset.manifest) as typeof actual;
      return actual.length === expected.length && expected.every((e) => actual.some((a) => a.path === e.path && a.executable === e.executable && a.hash === e.hash)) && readFileSync(join(asset.root, 'SKILL.md'), 'utf8') === body ? actual : null;
    } catch { return null; }
  }

  private catalogIntegrity(row: SkillRow): SkillRow {
    const asset = this.catalogAsset(row.id);
    if (!asset || this.catalogAssetFiles(asset, row.body)) return row;
    this.db.prepare("UPDATE skills SET trust = 'untrusted', trusted_hash = NULL WHERE id = ?").run(row.id); // i18n-ignore: internal SQL, never displayed.
    return { ...row, trust: 'untrusted', trusted_hash: null };
  }

  /** An imported skill's folder, or a shipped one's when it ships folders beside SKILL.md (references, scripts). */
  private supportFilesRoot(row: SkillRow): string | undefined {
    if (!row.origin_path || (row.origin !== 'import' && row.origin !== 'builtin')) return undefined;
    const root = dirname(row.origin_path);
    if (row.origin === 'builtin' && !shipsSupportFolders(root)) return undefined;
    return root;
  }

  private loaded(row: SkillRow): { contentHash: string; body: string; sourceChars: number } {
    return { contentHash: row.content_hash, body: this.promptBody(row), sourceChars: row.body.length };
  }

  /**
   * The skills a project learned a trusted revision of (learning/trajectorySkills.ts): each stands in with the
   * revision's text and hash, keeping the skill's place, rules and name; the latest usable one wins. A revision
   * muted by the quarantine or turned off in the project steps aside and the skill loads as it is.
   */
  private revisedIn(projectId: string, active: Map<string, SkillActivation>, quarantined: ReadonlySet<string>): (row: SkillRow) => SkillRow {
    const revisions = new Map<string, SkillRow>();
    const rows = this.db.prepare("SELECT * FROM skills WHERE project_id = ? AND revises_skill_id IS NOT NULL AND status = 'available' ORDER BY updated_at DESC, rowid DESC")
      .all(projectId) as unknown as SkillRow[];
    for (const row of rows) {
      if (revisions.has(row.revises_skill_id!) || !isUsable(row) || active.get(row.id)?.on === false || quarantined.has(row.content_hash)) continue;
      revisions.set(row.revises_skill_id!, row);
    }
    return (row) => {
      const revision = revisions.get(row.id);
      return revision ? { ...row, body: revision.body, content_hash: revision.content_hash } : row;
    };
  }

  private promptBody(row: SkillRow): string {
    const root = this.supportFilesRoot(row);
    return root
      ? `${row.body}\n\nSupport files root: ${root}\nResolve relative paths here.` // i18n-ignore: model input.
      : row.body;
  }

  private row(id: string): SkillRow {
    const row = this.db.prepare('SELECT * FROM skills WHERE id = ?').get(id) as SkillRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_chat_skill_not_found(), { skillId: id });
    return this.catalogIntegrity(row);
  }
}

const supportFolders = new Map<string, boolean>();
/** Whether a shipped skill's folder holds folders (references, scripts); shipped files do not change while running. */
function shipsSupportFolders(root: string): boolean {
  let found = supportFolders.get(root);
  if (found === undefined) {
    try { found = readdirSync(root, { withFileTypes: true }).some((entry) => entry.isDirectory()); } catch { found = false; }
    supportFolders.set(root, found);
  }
  return found;
}

/** SKILL.md files at <dir>/<skill>/SKILL.md and one level deeper (grouped skills). */
async function findSkillFiles(dir: string): Promise<string[] | null> {
  try {
    if (!(await stat(dir)).isDirectory()) return null;
  } catch {
    return null;
  }
  const out: string[] = [];
  const visit = async (current: string, depth: number) => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const path = join(current, entry.name);
      let isDir = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try {
          isDir = (await stat(path)).isDirectory();
        } catch {
          continue;
        }
      }
      if (!isDir) continue;
      const skillFile = join(path, 'SKILL.md');
      try {
        if ((await stat(skillFile)).isFile()) {
          out.push(skillFile);
          continue;
        }
      } catch {
        // not a skill directory; look one level deeper
      }
      if (depth < 1) await visit(path, depth + 1);
    }
  };
  await visit(dir, 0);
  return out.sort();
}

/** Files a skill ships that could run code: scripts, binaries, hooks, or anything marked executable. */
async function executableFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  let seen = 0;
  const visit = async (current: string, depth: number) => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (++seen > 300 || out.length >= 50) return;
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (depth < 3) await visit(path, depth + 1);
        continue;
      }
      const rel = relative(dir, path);
      const inExecDir = insideExecDir(rel);
      let executableBit = false;
      try {
        executableBit = ((await lstat(path)).mode & 0o111) !== 0;
      } catch {
        // unreadable entries are ignored
      }
      if (EXEC_EXT.has(extname(entry.name).toLowerCase()) || inExecDir || executableBit) out.push(rel);
    }
  };
  await visit(dir, 0);
  return out.sort();
}

/** A skill a run can use: trusted in its current version, and its file still there. */
function isUsable(row: Pick<SkillRow, 'trust' | 'trusted_hash' | 'content_hash' | 'status'>): boolean {
  return row.trust === 'trusted' && row.trusted_hash === row.content_hash && row.status === 'available';
}

function toSkill(row: SkillRow): Skill {
  let description = row.description;
  if (row.origin === 'builtin') {
    if (row.name === BUSINESS_FOUNDATIONS_SKILL) description = m.skills_business_foundations_description();
    else if (row.name === 'design-critique') description = m.skills_design_critique_description();
    else if (row.name === 'design-handoff') description = m.skills_design_handoff_description();
    else if (row.name === 'anti-slop') description = m.skills_anti_slop_description();
    else if (row.name === 'scroll-craft') description = m.skills_scroll_craft_description();
    else if (row.name === 'reklamfilm') description = m.skills_reklamfilm_description();
    else if (row.name === 'cinematic-ad-director') description = m.skills_cinematic_ad_director_description();
    else if (row.name === 'media-studio-film') description = m.skills_media_studio_film_description();
    else if (row.name === 'motionmaxxing') description = m.skills_motionmaxxing_description();
    else if (row.name === 'game-studio-systems-gdd') description = m.skills_game_studio_systems_gdd_description();
    else if (row.name === 'game-studio-architecture') description = m.skills_game_studio_architecture_description();
    else if (row.name === 'game-studio-art-ux') description = m.skills_game_studio_art_ux_description();
    else if (row.name === 'game-studio-qa-verification') description = m.skills_game_studio_qa_verification_description();
    else if (row.name === 'game-studio-release-liveops') description = m.skills_game_studio_release_liveops_description();
  }
  return {
    id: row.id,
    name: row.name,
    description,
    source: row.source,
    origin: row.origin,
    originPath: row.origin_path,
    projectId: row.project_id,
    version: row.version,
    contentHash: row.content_hash,
    frontmatter: JSON.parse(row.frontmatter) as Record<string, unknown>,
    executable: JSON.parse(row.executable) as string[],
    trust: row.trust,
    trustedHash: row.trusted_hash,
    status: row.status,
    usable: isUsable(row),
    agentScope: row.agent_scope,
    revisesSkillId: row.revises_skill_id,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toAssignment(row: AssignmentRow): SkillAssignment {
  return { id: row.id, skillId: row.skill_id, agentId: row.agent_id, phase: row.phase, projectId: row.project_id, mode: row.mode, createdAt: row.created_at };
}

/** A rule for `rulePhase` holds in `phase`: every phase, that one, or a step a Dynamic run does itself (a rule disabling it there too). */
function holdsIn(rulePhase: string | null, phase: string | null): boolean {
  return rulePhase === null || rulePhase === phase || (phase === 'dynamic' && DYNAMIC_COVERS.has(rulePhase as PhaseId));
}

function skillMode(row: SkillRow, rules: AssignmentRow[], agentId: string, phase: string | null, anyOwner = false):
  { allowed: true; mode: 'mandatory' | 'dynamic' } | { allowed: false; disabled?: AssignmentRow } {
  const matching = rules.filter(rule => (rule.agent_id === null || rule.agent_id === agentId) && holdsIn(rule.phase, phase));
  if (row.agent_scope === 'assigned' && !anyOwner && !matching.some(rule => rule.agent_id === agentId && rule.mode !== 'disabled')) return { allowed: false };
  const disabled = matching.find(rule => rule.mode === 'disabled');
  if (disabled) return { allowed: false, disabled };
  return { allowed: true, mode: matching.some(rule => rule.mode === 'mandatory') ? 'mandatory' : 'dynamic' };
}

function skillDescriptor(row: SkillRow): SkillDescriptor {
  return { id: row.id, name: row.name, description: row.description, contentHash: row.content_hash };
}

function invalidSkillPage(): DomainError {
  return new DomainError('validation_error', m.srv_catalog_agent_invalid());
}

function skillPageBounds({ offset = 0, limit }: SkillPageRequest, defaultLimit: number, max: number) {
  const size = limit ?? defaultLimit;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(size) || size < 1 || size > max) throw invalidSkillPage();
  return { offset, limit: size };
}

function skillListPage<T extends SkillDescriptor>(descriptors: T[], page: SkillPageRequest): SkillListPage<T> {
  const { offset, limit } = skillPageBounds(page, SKILL_LIST_DEFAULT, SKILL_LIST_MAX);
  if (offset >= descriptors.length && offset !== 0) throw invalidSkillPage();
  return { skills: descriptors.slice(offset, offset + limit), nextOffset: offset + limit < descriptors.length ? offset + limit : null };
}
