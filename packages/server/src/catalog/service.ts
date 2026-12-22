import { catalogTeamLead } from './teamLead.ts';
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  lstatSync,
  readdirSync,
  chmodSync,
  rmSync,
  renameSync,
} from "node:fs";
import { dirname, join, resolve, basename } from "node:path";
import { m } from "@orqestria/i18n";
import { DomainError } from "../errors.ts";
import { transaction, afterCommit, now } from "../db.ts";
import { git } from "../git.ts";
import { layout } from "../layout.ts";
import { readPortrait } from "../agentPortrait.ts";
import { KeyedMutex } from "../locks.ts";
import { realDirectory, assertAllowedLocation, isInside } from "../paths.ts";
import type { Runtime } from "../runtime.ts";
import { DEFAULT_TEAM, type SkillRule } from "../defaultTeam.ts";
import { ANTISLOP_SKILL_NAMES, ANTISLOP_SKILL_RULES, DESIGN_SKILL_NAMES, DESIGN_SKILL_RULES, SCROLL_CRAFT_SKILL_NAMES, SCROLL_CRAFT_SKILL_RULES } from '../designSkills.ts';
import { GAME_STUDIO_SKILL_NAMES, GAME_STUDIO_SKILL_RULES } from '../gameStudioSkills.ts';
import { buildBuiltinCatalog, curatedJson } from "./curated.ts";
import { buildProjectFoundations } from "./projectFoundations.ts";
import { buildTechnologyStarters } from "./technologyStarters.ts";
import { readCatalogRemote } from "./remote.ts";
import { PackageDirectory, type packageDirectoryInput } from './packageDirectory.ts';
import type { z } from 'zod';
import { BuiltinInventory, verifiedBuiltinEntities, builtinAgentSlug, type BuiltinIdentity, type CatalogPackageStatus } from "./builtins.ts";
import type { WorkflowInput, StepSettings } from "../workflow/steps.ts";
import {
  digest,
  invalid,
  validateBundle,
  safeSource,
  safePath,
  LIMITS,
  SEMVER,
  type Bundle,
  type Kind,
  type PackageMetadata,
  type FileRef,
} from "./bundle.ts";
export interface CatalogTeam {
  leadAgentId?: string | null;
  id: string;
  name: string;
  description: string;
  agentIds: string[];
}
export type Mapping = Record<
  "skills" | "agents" | "teams" | "workflows" | "projects",
  Record<string, string>
>;
export interface Receipt {
  id: string;
  origin: string;
  version: string;
  kind: Kind;
  root: string;
  mappedIds: Mapping;
  installedAt: string;
}
export interface Preview {
  source: 'catalog' | 'local';
  previewId: string;
  package: PackageMetadata;
  counts: Record<
    | "skills"
    | "agents"
    | "teams"
    | "workflows"
    | "projects"
    | "files"
    | "bytes",
    number
  >;
  files: Array<{
    entityId: string;
    path: string;
    bytes: number;
    executable: boolean;
  }>;
  warnings: string[];
  installed: boolean;
  teamMembers?: Array<{ id?: string; name: string; role: string; available: boolean; enabled: boolean | null }>;
  existing?: { installed: number; total: number; attention: number };
  assets: Array<{
    entityId: string;
    mediaType: "image/png" | "image/jpeg" | "image/webp";
    base64: string;
  }>;
}
export interface ExportInput {
  kind: Kind;
  id: string;
  package: Omit<PackageMetadata, "kind" | "root">;
  agentIds?: string[];
  workflowIds?: string[];
}
type Dependencies = Pick<
  Runtime,
  "config" | "db" | "skills" | "agents" | "projects" | "workflows" | "avatars" | "events" | "projectLead"
>;
interface PublicPackage {
  version: string;
  project?: { canonicalHash: string; dependencyIds: string[] };
}
let publicPackages: Map<string, PublicPackage> | undefined;
function knownPublicPackages(): Map<string, PublicPackage> {
  if (publicPackages) return publicPackages;
  // Build once per release process; retain only versions, hashes and dependency IDs, not blobs.
  const builtin = buildBuiltinCatalog();
  const packages = new Map<string, PublicPackage>(builtin.map(({ bundle }) => [bundle.package.id, { version: bundle.package.version }]));
  for (const { bundle } of [...buildProjectFoundations(builtin), ...buildTechnologyStarters(builtin)]) packages.set(bundle.package.id, {
    version: bundle.package.version,
    project: { canonicalHash: digest(curatedJson(bundle)), dependencyIds: [...bundle.entities.agents, ...bundle.entities.skills].map((entity) => entity.id) },
  });
  return publicPackages = packages;
}
const emptyMap = (): Mapping => ({
  skills: {},
  agents: {},
  teams: {},
  workflows: {},
  projects: {},
});
export class CatalogService {
  private readonly previews = new Map<
    string,
    { bundle: Bundle; hash: string; expires: number }
  >();
  private readonly root: string;
  private readonly installLock = new KeyedMutex();
  private readonly runtime: Dependencies;
  private readonly directory: PackageDirectory;
  constructor(runtime: Dependencies) {
    this.runtime = runtime;
    this.root = join(runtime.config.home, "catalog");
    this.directory = new PackageDirectory(this.root, packages => this.status(packages).states);
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    runtime.db.exec(
      `CREATE TABLE IF NOT EXISTS catalog_export_identity (kind TEXT NOT NULL, local_id TEXT NOT NULL, origin TEXT NOT NULL, PRIMARY KEY(kind,local_id)); CREATE TABLE IF NOT EXISTS catalog_skill_assets (skill_id TEXT PRIMARY KEY REFERENCES skills(id) ON DELETE CASCADE, root TEXT NOT NULL, manifest TEXT NOT NULL); CREATE TABLE IF NOT EXISTS catalog_templates (id TEXT PRIMARY KEY, bundle TEXT NOT NULL); CREATE TABLE IF NOT EXISTS catalog_teams (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS catalog_receipts (id TEXT PRIMARY KEY, hash TEXT NOT NULL, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS catalog_builtin_identity (origin TEXT PRIMARY KEY, kind TEXT NOT NULL, local_id TEXT NOT NULL); CREATE TABLE IF NOT EXISTS catalog_entities (origin TEXT NOT NULL, version TEXT NOT NULL, entity_id TEXT NOT NULL, kind TEXT NOT NULL, fingerprint TEXT NOT NULL, local_id TEXT NOT NULL, local_fingerprint TEXT NOT NULL, PRIMARY KEY(origin,version,entity_id,fingerprint));`, // i18n-ignore: internal SQL, never displayed.
    );
    // A directory is operation-owned; a committed receipt is the recovery boundary.
    for (const name of readdirSync(this.root))
      if (/^operation-[0-9a-f-]+\.json$/.test(name)) {
        let journal: { id: string; projectPath?: string };
        try {
          journal = JSON.parse(readFileSync(join(this.root, name), "utf8"));
        } catch {
          journal = { id: name.slice(10, -5) };
        }
        const committed = runtime.db
          .prepare("SELECT 1 FROM catalog_receipts WHERE id=?") // i18n-ignore: internal SQL, never displayed.
          .get(journal.id);
        if (!committed) {
          rmSync(join(this.root, `stage-${journal.id}`), {
            recursive: true,
            force: true,
          });
          rmSync(join(this.root, `assets-${journal.id}`), {
            recursive: true,
            force: true,
          });
          if (journal.projectPath) {
            for (const marker of [
              join(journal.projectPath, ".catalog-operation"),
              join(journal.projectPath, ".git", "catalog-operation"),
            ]) {
              if (
                existsSync(marker) &&
                readFileSync(marker, "utf8") === journal.id
              ) {
                rmSync(journal.projectPath, { recursive: true, force: true });
                break;
              }
            }
          }
        }
        rmSync(join(this.root, name), { force: true });
      }
    for (const name of readdirSync(this.root))
      if (name.startsWith("stage-"))
        rmSync(join(this.root, name), { recursive: true, force: true });
  }
  library(): {
    teams: CatalogTeam[];
    installations: Receipt[];
    templates: Array<{ id: string; package: PackageMetadata }>;
  } {
    return {
      templates: (
        this.runtime.db
          .prepare("SELECT id, json_extract(bundle, '$.package') AS metadata FROM catalog_templates") // i18n-ignore: internal SQL, never displayed.
          .all() as Array<{ id: string; metadata: string }>
      ).map((row) => ({
        id: row.id,
        package: JSON.parse(row.metadata) as PackageMetadata,
      })),
      teams: (
        this.runtime.db
          .prepare("SELECT data FROM catalog_teams") // i18n-ignore: internal SQL, never displayed.
          .all() as Array<{ data: string }>
      ).map((r) => JSON.parse(r.data)),
      installations: (
        this.runtime.db
          .prepare("SELECT data FROM catalog_receipts") // i18n-ignore: internal SQL, never displayed.
          .all() as Array<{ data: string }>
      ).map((r) => JSON.parse(r.data)),
    };
  }
  search(input: z.infer<typeof packageDirectoryInput>) { return this.directory.search(input); }
  status(packages: Array<{ id: string; version: string }>): { protocol: 1; states: CatalogPackageStatus[] } {
    if (!packages.length) return { protocol: 1, states: [] };
    const known = knownPublicPackages();
    const allowed = packages.filter((request) => known.get(request.id)?.version === request.version);
    const inventory = this.builtinInventory();
    const stateKey = ({ id, version }: { id: string; version: string }) => `${id}@${version}`;
    const states = new Map(inventory.status(allowed).map((state) => [stateKey(state), state]));
    for (const { id, version } of allowed) {
      const project = known.get(id)!.project;
      if (!project || states.has(stateKey({ id, version }))) continue;
      // A project package remains reusable after its workspace instance is edited or removed.
      // Only its exact saved template counts; matching public metadata alone proves nothing.
      const templates = this.runtime.db.prepare("SELECT id, bundle FROM catalog_templates WHERE json_valid(bundle) AND json_extract(bundle, '$.package.id') = ? AND json_extract(bundle, '$.package.version') = ?") // i18n-ignore: internal SQL.
        .all(id, version) as Array<{ id: string; bundle: string }>;
      const saved = templates.some((template) => {
        try {
          return digest(template.bundle) === template.id && digest(curatedJson(JSON.parse(template.bundle))) === project.canonicalHash;
        } catch { return false; }
      });
      const dependencies = project.dependencyIds.map((dependency) => inventory.byId.get(dependency)!);
      const installed = Number(saved) + dependencies.filter((dependency) => !!inventory.local(dependency)).length;
      const total = dependencies.length + 1;
      const attention = dependencies.filter((dependency) => dependency.kind === 'skills' && !!inventory.local(dependency) && !inventory.ready(dependency)).length;
      states.set(stateKey({ id, version }), { id, version, state: installed === total ? 'installed' : installed > 0 ? 'partial' : 'available', installed, total, attention });
    }
    // Published packages can be added after this app release. A receipt alone is
    // insufficient: prove that its saved template and mapped entities still exist.
    const receipts = this.runtime.db.prepare('SELECT hash, data FROM catalog_receipts').all() as Array<{ hash: string; data: string }>; // i18n-ignore: internal SQL.
    for (const request of packages) {
      for (const row of receipts) {
        const receipt = JSON.parse(row.data) as Receipt;
        if (receipt.origin !== request.id || receipt.version !== request.version) continue;
        let installed = 0, total = 0, attention = 0;
        for (const [kind, ids] of Object.entries(receipt.mappedIds)) {
          for (const localId of Object.values(ids)) {
            total++;
            const skill = kind === 'skills' ? this.runtime.skills.catalogPresence(localId) : null;
            const present = kind === 'projects' ? this.savedTemplate(row.hash)
              : kind === 'skills' ? skill!.present
              : kind === 'agents' ? !!this.runtime.db.prepare('SELECT 1 FROM agents WHERE id=? AND deleted_at IS NULL').get(localId) // i18n-ignore: internal SQL.
              : kind === 'workflows' ? !!this.runtime.db.prepare('SELECT 1 FROM workflows WHERE key=? AND archived_at IS NULL').get(localId) // i18n-ignore: internal SQL.
              : this.library().teams.some(team => team.id === localId && team.agentIds.every(agent => !!this.runtime.db.prepare('SELECT 1 FROM agents WHERE id=? AND deleted_at IS NULL').get(agent))); // i18n-ignore: internal SQL.
            if (!present) continue;
            installed++;
            if (skill && !skill.usable) attention++;
          }
        }
        const previous = states.get(stateKey(request));
        if (total && (!previous || installed > previous.installed)) states.set(stateKey(request), {
          ...request, state: installed === total ? 'installed' : installed > 0 ? 'partial' : 'available', installed, total, attention,
        });
      }
    }
    return { protocol: 1, states: packages.flatMap(request => states.has(stateKey(request)) ? [states.get(stateKey(request))!] : []) };
  }
  /** A saved template counts only while its bytes still hash to its id. */
  private savedTemplate(hash: string): boolean {
    const row = this.runtime.db.prepare('SELECT bundle FROM catalog_templates WHERE id = ?').get(hash) as { bundle: string } | undefined; // i18n-ignore: internal SQL.
    return !!row && digest(row.bundle) === hash;
  }
  private builtinInventory(): BuiltinInventory {
    return new BuiltinInventory(this.runtime, this.library().teams);
  }
  private verifiedBuiltins(bundle: Bundle): Map<string, BuiltinIdentity> {
    const verified = verifiedBuiltinEntities(bundle);
    // Reserved shipped origins cannot be used to substitute an unrelated local entity.
    for (const entities of Object.values(bundle.entities))
      for (const entity of entities)
        if (entity.origin?.startsWith('orqestria-builtin-') && !verified.has(entity.id))
          throw new DomainError('validation_error', m.srv_catalog_builtin_update_required());
    return verified;
  }
  createTeam(input: Omit<CatalogTeam, "id">): CatalogTeam {
    if (
      !input.name?.trim() ||
      !Array.isArray(input.agentIds) ||
      input.agentIds.length > 500 ||
      typeof input.description !== "string"
    )
      invalid();
    if (input.leadAgentId != null && !input.agentIds.includes(input.leadAgentId)) invalid();
    for (const id of input.agentIds) this.runtime.agents.get(id);
    const team = {
      ...input,
      agentIds: [...new Set(input.agentIds)],
      id: randomUUID(),
    };
    this.runtime.db
      .prepare("INSERT INTO catalog_teams VALUES (?,?)") // i18n-ignore: internal SQL, never displayed.
      .run(team.id, JSON.stringify(team));
    return team;
  }
  assignTeam(id: string, projectId: string, actor: string) {
    const team = this.library().teams.find((t) => t.id === id);
    if (!team) invalid();
    return transaction(this.runtime.db, () => {
      this.runtime.projects.get(projectId);
      this.runtime.projects.update(
        projectId,
        {
          settings: {
            ...this.runtime.projects.get(projectId).settings,
            catalogTeamId: id,
            catalogTeamAgentIds: team.agentIds,
          },
        },
        actor,
      );
      // A team chosen for the project is its starting team: the lead may still staff whoever it leaves out.
      for (const agent of this.runtime.agents.list())
        if (!team.agentIds.includes(agent.id))
          this.runtime.agents.deactivateInProject(projectId, agent.id, actor, { bySystem: true });
      for (const assignment of this.runtime.skills.assignments())
        if (
          assignment.agentId &&
          team.agentIds.includes(assignment.agentId) &&
          assignment.mode !== "disabled"
        )
          this.runtime.skills.activate(projectId, [assignment.skillId], actor);
      return this.runtime.agents.activateInProject(
        projectId,
        team.agentIds,
        actor,
      );
    });
  }
  async export(input: ExportInput): Promise<Bundle> {
    const b: Bundle = {
      format: "orqestria.bundle",
      schemaVersion: 1,
      package: { ...input.package, kind: input.kind, root: "" },
      entities: {
        skills: [],
        agents: [],
        teams: [],
        workflows: [],
        projects: [],
      },
      blobs: {},
    };
    const ids = new Map<string, string>();
    const sources = new Map<
      string,
      { kind: Kind; id: string; origin: string }
    >();
    const originFor = (kind: Kind, id: string) => {
      const imported = this.runtime.db
        .prepare(
          "SELECT origin FROM catalog_entities WHERE kind=? AND local_id=? ORDER BY rowid DESC LIMIT 1", // i18n-ignore: internal SQL, never displayed.
        )
        .get(`${kind}s`, id) as { origin: string } | undefined;
      // A local export is a person's editable snapshot. It must not assert the reserved
      // release identity when its profile, phase rules or files may have changed.
      if (imported && !imported.origin.startsWith('orqestria-builtin-')) return imported.origin;
      let local = this.runtime.db
        .prepare(
          "SELECT origin FROM catalog_export_identity WHERE kind=? AND local_id=?", // i18n-ignore: internal SQL, never displayed.
        )
        .get(kind, id) as { origin: string } | undefined;
      if (!local) {
        local = { origin: `local-${randomUUID()}` };
        this.runtime.db
          .prepare("INSERT INTO catalog_export_identity VALUES (?,?,?)") // i18n-ignore: internal SQL, never displayed.
          .run(kind, id, local.origin);
      }
      return local.origin;
    };
    const identity = (kind: Kind, id: string) => {
      const key = `${kind}:${id}`;
      if (!ids.has(key)) {
        if (ids.size >= LIMITS.entities) invalid();
        const origin = originFor(kind, id);
        const bid = `${kind}-${digest(origin).slice(0, 24)}`;
        ids.set(key, bid);
        sources.set(bid, { kind, id, origin });
      }
      return ids.get(key)!;
    };
    let decodedBytes = 0;
    let totalFiles = 0;
    const blob = (bytes: Buffer) => {
      const key = digest(bytes);
      if (!b.blobs[key]) decodedBytes += bytes.length;
      if (bytes.length > LIMITS.blob || decodedBytes > LIMITS.decoded)
        invalid();
      b.blobs[key] = bytes.toString("base64");
      return key;
    };
    const files = (root: string, project = false): FileRef[] => {
      const out: FileRef[] = [];
      const visit = (dir: string, prefix = "") => {
        for (const name of readdirSync(dir)) {
          const path = prefix + name;
          if (project ? !safeSource(path) : !safePath(path)) continue;
          const absolute = join(dir, name),
            stat = lstatSync(absolute);
          if (stat.isSymbolicLink()) invalid();
          if (stat.isDirectory()) {
            visit(absolute, path + "/");
            continue;
          }
          if (stat.size > LIMITS.blob) invalid();
          if (++totalFiles > LIMITS.files) invalid();
          if (stat.isFile())
            out.push({
              path,
              blob: blob(readFileSync(absolute)),
              executable: !!(stat.mode & 0o111),
            });
          else invalid();
        }
      };
      visit(root);
      return out;
    };
    const skill = (id: string) => {
      const bid = identity("skill", id);
      if (b.entities.skills.some((e) => e.id === bid)) return bid;
      const s = this.runtime.skills.get(id);
      const refs =
        s.originPath && existsSync(s.originPath)
          ? files(dirname(s.originPath))
          : [
              {
                path: "SKILL.md",
                blob: blob(Buffer.from(s.body)),
                executable: false,
              },
            ];
      const main = refs.find((f) => f.path === "SKILL.md");
      if (main) main.blob = blob(Buffer.from(s.body));
      b.entities.skills.push({
        id: bid,
        version: input.package.version,
        name: s.name,
        files: refs,
        ...(s.agentScope === 'assigned' ? { agentScope: 'assigned' as const } : {}),
      });
      return bid;
    };
    const pendingAgents = new Map<string, Promise<string>>();
    const exportAgent = async (id: string) => {
      const bid = identity("agent", id);
      if (b.entities.agents.some((e) => e.id === bid)) return bid;
      const a = this.runtime.agents.get(id);
      const image = await readPortrait(a.avatarUrl, { avatars: this.runtime.avatars, uiDir: layout.uiDir, root: layout.root });
      if (!image) invalid();
      const bytes = image.bytes;
      const mime = image.mime as "image/png" | "image/jpeg" | "image/webp";
      const {
        name,
        role,
        roleKinds,
        persona,
        provider,
        preferredModel,
        modelSelection,
        fallbackModels,
        fallbackEngines,
        preferredEffort,
      } = a;
      b.entities.agents.push({
        id: bid,
        version: input.package.version,
        profile: {
          name,
          role,
          // Only an agent's own kinds travel; without them the shipped role's apply where it lands.
          ...(roleKinds ? { roleKinds } : {}),
          persona,
          provider,
          preferredModel,
          modelSelection,
          fallbackModels,
          fallbackEngines,
          preferredEffort,
        },
        avatar: { blob: blob(bytes), mediaType: mime },
        skills: this.runtime.skills
          .assignments()
          .filter((s) => s.agentId === id && !s.projectId && !s.phase)
          .map((s) => ({ skillId: skill(s.skillId), mode: s.mode })),
      });
      return bid;
    };
    const agent = (id: string): Promise<string> => {
      let pending = pendingAgents.get(id);
      if (!pending) {
        pending = exportAgent(id);
        pendingAgents.set(id, pending);
      }
      return pending;
    };
    const workflow = async (id: string) => {
      const bid = identity("workflow", id);
      if (b.entities.workflows.some((e) => e.id === bid)) return bid;
      const w = this.runtime.workflows.get(id);
      const definition: WorkflowInput = JSON.parse(
        JSON.stringify({
          name: w.name,
          description: w.description,
          defaultFor: [],
          steps: w.steps,
          automatic: w.automatic,
          layout: w.layout,
          budget: w.budget,
        }),
      );
      for (const step of [
        ...definition.steps,
        ...Object.values(definition.automatic ?? {}),
      ]) {
        if (step.lead) step.lead = await agent(step.lead);
        if (step.reviewerIds)
          step.reviewerIds = await Promise.all(step.reviewerIds.map(agent));
        if (step.skillIds) step.skillIds = step.skillIds.map(skill);
      }
      b.entities.workflows.push({
        id: bid,
        version: input.package.version,
        definition,
      });
      return bid;
    };
    let root: string;
    switch (input.kind) {
      case "skill":
        root = skill(input.id);
        break;
      case "agent":
        root = await agent(input.id);
        break;
      case "team": {
        const t = this.library().teams.find((t) => t.id === input.id);
        if (!t) invalid();
        root = identity("team", t.id);
        b.entities.teams.push({
          ...t,
          id: root,
          version: input.package.version,
          agentIds: await Promise.all(t.agentIds.map(agent)),
          ...(t.leadAgentId !== undefined ? {leadAgentId: t.leadAgentId === null ? null : await agent(t.leadAgentId)} : {}),
        });
        break;
      }
      case "workflow":
        root = await workflow(input.id);
        break;
      case "project": {
        const p = this.runtime.projects.get(input.id);
        root = identity("project", p.id);
        const tracked = await git(p.repoPath, ["ls-files", "-z"]);
        if (tracked.truncated) invalid();
        const allowed = new Set(tracked.stdout.split("\0").filter(safeSource));
        if (existsSync(join(p.repoPath, ".env.example")))
          allowed.add(".env.example");
        const sourceFiles: FileRef[] = [];
        for (const path of allowed) {
          const absolute = join(p.repoPath, path);
          const segments = path.split("/");
          let current = p.repoPath;
          if (
            segments.some((segment) => {
              current = join(current, segment);
              return lstatSync(current).isSymbolicLink();
            })
          )
            invalid();
          const stat = lstatSync(absolute);
          if (stat.size > LIMITS.blob) invalid();
          if (++totalFiles > LIMITS.files) invalid();
          if (stat.isFile())
            sourceFiles.push({
              path,
              blob: blob(readFileSync(absolute)),
              executable: !!(stat.mode & 0o111),
            });
        }
        b.entities.projects.push({
          id: root,
          version: input.package.version,
          name: p.name,
          files: sourceFiles,
          agentIds: await Promise.all((input.agentIds ?? []).map(agent)),
          skillIds: this.runtime.skills.exportSkillIds(p.id).map(skill),
          workflowIds: await Promise.all(
            (input.workflowIds ?? []).map(workflow),
          ),
          readme: input.package.readme,
        });
        break;
      }
      default:
        invalid();
    }
    b.package.root = root;
    for (const group of Object.values(b.entities))
      for (const entity of group) {
        const source = sources.get(entity.id)!;
        const candidates = this.runtime.db
          .prepare(
            "SELECT version, local_fingerprint FROM catalog_entities WHERE kind=? AND local_id=? ORDER BY rowid DESC", // i18n-ignore: internal SQL, never displayed.
          )
          .all(`${source.kind}s`, source.id) as Array<{ version: string; local_fingerprint: string }>;
        // Native sources do not need a second filesystem read just to discover
        // that they have no imported identity. Projects use the bounded tracked
        // manifest already selected above, never dependency/runtime trees.
        const current = candidates.length
          ? this.fingerprint(
              `${source.kind}s`, source.id,
              source.kind === "project" && "files" in entity ? entity.files : undefined,
            )
          : undefined;
        const imported = candidates.find(
          (candidate) => candidate.local_fingerprint === current,
        );
        entity.origin = source.origin;
        const payload = { ...entity, version: undefined };
        entity.version =
          imported?.version ??
          `0.0.0+local.${digest(JSON.stringify(payload)).slice(0, 24)}`;
      }
    // Prune blobs excluded by the tracked-source manifest.
    const used = new Set(
      [...b.entities.skills, ...b.entities.projects].flatMap((e) =>
        e.files.map((f) => f.blob),
      ),
    );
    for (const a of b.entities.agents) used.add(a.avatar.blob);
    for (const k of Object.keys(b.blobs)) if (!used.has(k)) delete b.blobs[k];
    return validateBundle(b);
  }
  async preview(input: {
    bundle?: unknown;
    templateId?: string;
    slug?: string;
    version?: string;
  }): Promise<Preview> {
    let bundle: Bundle;
    if (input.bundle !== undefined) bundle = validateBundle(input.bundle);
    else if (input.templateId !== undefined) {
      const stored = this.runtime.db
        .prepare("SELECT bundle FROM catalog_templates WHERE id=?") // i18n-ignore: internal SQL, never displayed.
        .get(input.templateId) as { bundle: string } | undefined;
      if (!stored || digest(stored.bundle) !== input.templateId) invalid();
      bundle = validateBundle(JSON.parse(stored.bundle));
    } else bundle = await this.download(input.slug, input.version);
    const builtin = this.verifiedBuiltins(bundle);
    const inventory = this.builtinInventory();
    const builtinTotal = Object.values(bundle.entities).reduce((total, entities) => total + entities.length, 0);
    const builtinComplete = builtin.size === builtinTotal && builtinTotal > 0;
    const builtinInstalled = [...builtin.values()].filter((identity) => !!inventory.local(identity)).length;
    const builtinAttention = [...builtin.values()].filter((identity) => identity.kind === 'skills' && !!inventory.local(identity) && !inventory.ready(identity)).length;
    const hash = digest(JSON.stringify(bundle));
    const previewId = randomUUID();
    for (const [id, p] of this.previews)
      if (p.expires < Date.now()) this.previews.delete(id);
    if (this.previews.size >= 20)
      this.previews.delete(this.previews.keys().next().value!);
    this.previews.set(previewId, {
      bundle,
      hash,
      expires: Date.now() + 30 * 60_000,
    });
    const files = [
      ...bundle.entities.skills,
      ...bundle.entities.projects,
    ].flatMap((e) =>
      e.files.map((f) => ({
        entityId: e.id,
        path: f.path,
        bytes: Buffer.from(bundle.blobs[f.blob]!, "base64").length,
        executable: f.executable,
      })),
    );
    return {
      source: input.bundle === undefined && input.templateId === undefined ? 'catalog' : 'local',
      previewId,
      package: bundle.package,
      ...(bundle.package.kind === 'team' ? { teamMembers: bundle.entities.teams.find(team => team.id === bundle.package.root)!.agentIds.map(id => {
        const agent = bundle.entities.agents.find(agent => agent.id === id)!;
        const identity = builtin.get(id), localId = identity && inventory.local(identity);
        const local = localId ? this.runtime.agents.get(localId) : undefined;
        return { ...(local ? { id: local.id } : {}), name: local?.name ?? agent.profile.name, role: local?.role ?? agent.profile.role, available: !!local, enabled: local?.active ?? null };
      }) } : {}),
      assets: bundle.entities.agents.map((a) => ({
        entityId: a.id,
        mediaType: a.avatar.mediaType,
        base64: bundle.blobs[a.avatar.blob]!,
      })),
      counts: {
        skills: bundle.entities.skills.length,
        agents: bundle.entities.agents.length,
        teams: bundle.entities.teams.length,
        workflows: bundle.entities.workflows.length,
        projects: bundle.entities.projects.length,
        files: files.length,
        bytes: Object.values(bundle.blobs).reduce(
          (n, b) => n + Buffer.from(b, "base64").length,
          0,
        ),
      },
      files,
      warnings: [m.srv_catalog_untrusted(), ...(bundle.entities.skills.some((skill) => skill.agentScope === 'assigned') ? [m.srv_catalog_skill_scope_restricted()] : [])],
      ...(builtinComplete ? { existing: { installed: builtinInstalled, total: builtinTotal, attention: builtinAttention } } : {}),
      installed: builtinComplete ? builtinInstalled === builtinTotal : bundle.package.kind === "project"
        ? this.library().templates.some((template) => template.id === hash)
        : !!this.existing(hash),
    };
  }
  private existing(hash: string, projectPath?: string, builtin?: Map<string, BuiltinIdentity>): Receipt | undefined {
    const inventory = builtin?.size ? this.builtinInventory() : undefined;
    const rows = this.runtime.db
      .prepare("SELECT data FROM catalog_receipts WHERE hash=?") // i18n-ignore: internal SQL, never displayed.
      .all(hash) as Array<{ data: string }>;
    return rows
      .map((r) => JSON.parse(r.data) as Receipt)
      .find((receipt) => {
        if (receipt.kind === "project") {
          try {
            // Instance replay never overwrites an edited destination. A new explicit
            // destination is another instance, not a reuse of the old project row.
            return projectPath !== undefined &&
              this.runtime.projects.get(receipt.root).repoPath === projectPath;
          } catch {
            return false;
          }
        }
        return Object.entries(receipt.mappedIds).every(([kind, ids]) =>
          Object.entries(ids).every(([entityId, id]) => {
            const identity = builtin?.get(entityId);
            return identity ? inventory!.local(identity) === id : this.unchanged(kind, id);
          }),
        );
      });
  }
  private fingerprint(
    kind: string, id: string, projectFiles?: FileRef[],
  ): string {
    const r = this.runtime;
    switch (kind) {
      case "skills": {
        const s = r.skills.get(id);
        return digest(
          JSON.stringify({
            body: s.body,
            files: s.originPath
              ? this.treeFingerprint(dirname(s.originPath))
              : null,
            name: s.name,
          }),
        );
      }
      case "agents":
        return digest(
          JSON.stringify({
            agent: r.agents.get(id),
            assignments: r.skills.assignments({ agentId: id }),
          }),
        );
      case "teams":
        return digest(
          JSON.stringify(this.library().teams.find((t) => t.id === id)),
        );
      case "workflows":
        return digest(JSON.stringify(r.workflows.get(id)));
      case "projects": {
        const p = r.projects.get(id);
        return digest(
          JSON.stringify({
            project: p,
            files: projectFiles
              ? [...projectFiles].sort((a, b) => a.path.localeCompare(b.path))
              : invalid(),
          }),
        );
      }
      default:
        invalid();
    }
  }
  private treeFingerprint(root: string): string {
    const list: Array<[string, string, number]> = [];
    let bytes = 0;
    const visit = (dir: string, prefix = "") => {
      for (const name of readdirSync(dir).sort()) {
        const path = prefix + name;
        if (!safePath(path)) continue;
        const absolute = join(dir, name),
          s = lstatSync(absolute);
        if (s.isSymbolicLink()) invalid();
        if (s.isDirectory()) visit(absolute, path + "/");
        else if (s.isFile()) {
          bytes += s.size;
          if (s.size > LIMITS.blob || bytes > LIMITS.decoded || list.length >= LIMITS.files)
            invalid();
          list.push([path, digest(readFileSync(absolute)), s.mode & 0o111]);
        }
        else invalid();
      }
    };
    visit(root);
    return digest(JSON.stringify(list));
  }
  private unchanged(kind: string, id: string): boolean {
    try {
      if (kind === 'skills') {
        const skill = this.runtime.skills.get(id);
        if (skill.status !== 'available' || (skill.originPath && !existsSync(skill.originPath))) return false;
      }
      if (kind === 'workflows' && this.runtime.workflows.get(id).archivedAt) return false;
      if (kind === 'teams' && !this.library().teams.some((team) => team.id === id && team.agentIds.every((agentId) => this.runtime.agents.list().some((agent) => agent.id === agentId)))) return false;
      const rows = this.runtime.db
        .prepare(
          "SELECT local_fingerprint FROM catalog_entities WHERE kind=? AND local_id=?", // i18n-ignore: internal SQL, never displayed.
        )
        .all(kind, id) as Array<{ local_fingerprint: string }>;
      return rows.some(
        (r) => r.local_fingerprint === this.fingerprint(kind, id),
      );
    } catch {
      return false;
    }
  }
  install(
    input: {
      previewId: string;
      confirm: boolean;
      project?: { name: string; parentPath: string };
      templateOnly?: boolean;
      projectId?: string;
    },
    actor: string,
    assertCurrent: () => void = () => {},
  ): Promise<Receipt> {
    return this.installLock.run("catalog", () =>
      this.performInstall(input, actor, assertCurrent),
    );
  }
  private async performInstall(
    input: {
      previewId: string;
      confirm: boolean;
      project?: { name: string; parentPath: string };
      templateOnly?: boolean;
      projectId?: string;
    },
    actor: string,
    assertCurrent: () => void,
  ): Promise<Receipt> {
    assertCurrent();
    const p = this.previews.get(input.previewId);
    if (input.confirm !== true || !p || p.expires < Date.now())
      throw new DomainError(
        "validation_error",
        m.srv_catalog_confirm_required(),
      );
    const b = validateBundle(p.bundle);
    if (input.projectId !== undefined) {
      if (typeof input.projectId !== 'string' || !input.projectId.trim() || input.project !== undefined || b.package.kind === 'project') invalid();
      // Resolve the chosen existing project before any package files or entities are written.
      this.runtime.projects.get(input.projectId);
    }
    const builtin = this.verifiedBuiltins(b);
    // Agents can retain a project as a reusable template without creating an unrelated project.
    if (input.templateOnly) {
      if (b.package.kind !== 'project' || input.project) invalid();
      return transaction(this.runtime.db, () => {
        assertCurrent();
        this.runtime.db.prepare('INSERT OR IGNORE INTO catalog_templates VALUES (?,?)').run(p.hash, JSON.stringify(b));
        const existing = this.library().installations.find(receipt => receipt.kind === 'project' && receipt.root === p.hash);
        if (existing) return existing;
        const receipt: Receipt = { id: randomUUID(), origin: b.package.id, version: b.package.version, kind: 'project', root: p.hash, mappedIds: emptyMap(), installedAt: now() };
        this.runtime.db.prepare('INSERT INTO catalog_receipts VALUES (?,?,?)').run(receipt.id, p.hash, JSON.stringify(receipt));
        return receipt;
      });
    }
    const inventory = this.builtinInventory();
    const projectPath = b.entities.projects.length
      ? await this.projectDestination(input.project)
      : undefined;
    assertCurrent();
    const existing = this.existing(p.hash, projectPath, builtin);
    if (existing) {
      if (input.projectId === undefined) return existing;
      let committed = false;
      try {
        return transaction(this.runtime.db, () => {
          // Register before activation events, whose subscribers can throw after the commit.
          afterCommit(this.runtime.db, () => { committed = true; });
          this.activateInProject(existing.mappedIds, input.projectId, actor, b);
          return existing;
        });
      } catch (error) {
        if (committed) return existing;
        throw error;
      }
    }
    if (projectPath && existsSync(projectPath))
      throw new DomainError("conflict", m.srv_catalog_destination());
    const r = this.runtime,
      map = emptyMap(),
      op = randomUUID(),
      stage = join(this.root, `stage-${op}`),
      assets = join(this.root, `assets-${op}`);
    mkdirSync(stage, { mode: 0o700 });
    const journal = join(this.root, `operation-${op}.json`);
    const writeJournal = (data: unknown) => {
      writeFileSync(journal + ".next", JSON.stringify(data), { mode: 0o600 });
      renameSync(journal + ".next", journal);
    };
    writeJournal({ id: op });
    let projectId: string | undefined,
      ownsProject = false;
    const avatarUrls = new Map<string, string>();
    const writeFiles = (root: string, files: FileRef[]) => {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      for (const f of files) {
        const path = join(root, f.path);
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        writeFileSync(path, Buffer.from(b.blobs[f.blob]!, "base64"), {
          flag: "wx",
          mode: f.executable ? 0o700 : 0o600,
        });
      }
    };
    try {
      for (const s of b.entities.skills) writeFiles(join(stage, s.id), s.files);
      for (const a of b.entities.agents)
        avatarUrls.set(
          a.id,
          (await r.avatars.save(Buffer.from(b.blobs[a.avatar.blob]!, "base64")))
            .url,
        );
      assertCurrent();
      if (b.entities.projects.length) {
        if (b.entities.projects.length !== 1 || !projectPath) invalid();
        writeJournal({ id: op, projectPath });
        mkdirSync(projectPath, { mode: 0o700 });
        ownsProject = true;
        writeFileSync(join(projectPath, ".catalog-operation"), op, {
          flag: "wx",
          mode: 0o600,
        });
        writeFiles(projectPath, b.entities.projects[0]!.files);
        await git(projectPath, [
          "init",
          "--template=",
          "--initial-branch=main",
        ]);
        renameSync(
          join(projectPath, ".catalog-operation"),
          join(projectPath, ".git", "catalog-operation"),
        );
        await git(projectPath, ["add", "--all"]);
        await git(projectPath, [
          "-c",
          "user.name=Orqestria",
          "-c",
          "user.email=local@orqestria.invalid",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "--allow-empty",
          "-m",
          m.srv_catalog_project_commit(),
        ]);
        projectId = randomUUID();
      }
      renameSync(stage, assets);
      const receipt = transaction(r.db, () => {
        assertCurrent();
        if (projectId) {
          const timestamp = now();
          r.db
            .prepare(
              "INSERT INTO projects (id,name,repo_path,default_branch,priority,settings,status,created_at,updated_at) VALUES (?,?,?,'main',0,'{}','active',?,?)", // i18n-ignore: internal SQL, never displayed.
            )
            .run(
              projectId,
              input.project!.name,
              projectPath!,
              timestamp,
              timestamp,
            );
        }

        const publish = (
          kind: keyof Mapping,
          e: { id: string; version: string; origin?: string },
          create: () => string,
        ) => {
          const fingerprint = digest(
            JSON.stringify(kind === "projects" ? { ...e, destination: projectPath } : e, (_key, value: unknown) => {
              if (typeof value !== "string") return value;
              for (const refs of Object.values(map))
                if (refs[value]) return refs[value];
              return value;
            }),
          );
          const old = r.db
            .prepare(
              "SELECT local_id FROM catalog_entities WHERE origin=? AND version=? AND entity_id=? AND fingerprint=?", // i18n-ignore: internal SQL, never displayed.
            )
            .get(e.origin ?? b.package.id, e.version, e.id, fingerprint) as
            { local_id: string } | undefined;
          const identity = builtin.get(e.id);
          const recognized = identity ? inventory.local(identity) : undefined;
          const local = recognized ?? (kind !== "projects" && old && this.unchanged(kind, old.local_id) ? old.local_id : create());
          if (identity?.kind === 'teams' && recognized) {
            const team = this.library().teams.find((team) => team.id === recognized)!;
            const repaired = team.agentIds.map((id) => {
              const missing = inventory.dependencies(identity).find((dependency) => dependency.kind === 'agents'
                && inventory.previousLocal(dependency) === id && !inventory.local(dependency));
              return missing ? map.agents[missing.id] ?? id : id;
            });
            if (repaired.some((id, index) => id !== team.agentIds[index]))
              r.db.prepare('UPDATE catalog_teams SET data=? WHERE id=?') // i18n-ignore: internal SQL.
                .run(JSON.stringify({ ...team, agentIds: repaired }), team.id);
          }
          if (identity) r.db.prepare('INSERT OR REPLACE INTO catalog_builtin_identity VALUES (?,?,?)') // i18n-ignore: internal SQL.
            .run(identity.origin, identity.kind, local);
          map[kind][e.id] = local;
          r.db
            .prepare(
              "INSERT OR REPLACE INTO catalog_entities VALUES (?,?,?,?,?,?,?)", // i18n-ignore: internal SQL, never displayed.
            )
            .run(
              e.origin ?? b.package.id,
              e.version,
              e.id,
              kind,
              fingerprint,
              local,
              this.fingerprint(kind, local, kind === "projects" ? b.entities.projects.find((project) => project.id === e.id)!.files : undefined),
            );
          return local;
        };
        for (const s of b.entities.skills)
          publish("skills", s, () => {
            const path = join(assets, s.id, "SKILL.md");
            const identity = builtin.get(s.id), previous = identity && inventory.previousLocal(identity);
            const prior = previous && r.db.prepare('SELECT id, body, origin_path, origin, trust FROM skills WHERE id=?').get(previous) as { id: string; body: string; origin_path: string | null; origin: string; trust: string } | undefined; // i18n-ignore: internal SQL.
            if (prior) {
              // Keep the same identity and every project/agent/workflow reference. Only the
              // missing files come from the bundle; existing authored bytes stay untouched.
              let total = 0, effectiveBody = prior.body;
              const manifest = s.files.map((file) => {
                let bytes = Buffer.from(b.blobs[file.blob]!, 'base64'), executable = file.executable;
                if (file.path === 'SKILL.md') bytes = Buffer.from(prior.body);
                if (prior.origin_path) {
                  const sourceRoot = dirname(prior.origin_path);
                  let source = sourceRoot, regular = existsSync(sourceRoot) && !lstatSync(sourceRoot).isSymbolicLink();
                  for (const segment of file.path.split('/')) {
                    source = join(source, segment);
                    if (!existsSync(source) || lstatSync(source).isSymbolicLink()) { regular = false; break; }
                  }
                  if (regular && lstatSync(source).isFile()) {
                    const stat = lstatSync(source);
                    if (stat.size > LIMITS.blob) invalid();
                    bytes = readFileSync(source); executable = !!(stat.mode & 0o111);
                  }
                }
                if (file.path === 'SKILL.md') {
                  effectiveBody = bytes.toString('utf8');
                  if (!Buffer.from(effectiveBody).equals(bytes)) invalid();
                }
                total += bytes.length;
                if (bytes.length > LIMITS.blob || total > LIMITS.decoded) invalid();
                const destination = join(assets, s.id, file.path);
                writeFileSync(destination, bytes, { mode: executable ? 0o700 : 0o600 });
                chmodSync(destination, executable ? 0o700 : 0o600);
                return { path: file.path, hash: digest(bytes), executable };
              });
              r.db.prepare("UPDATE skills SET origin_path=?, origin=?, source='manual', status='available', trust=?, trusted_hash=NULL, body=?, content_hash=?, executable=?, updated_at=? WHERE id=?") // i18n-ignore: internal SQL.
                .run(path, prior.origin === 'builtin' ? 'import' : prior.origin, prior.trust === 'blocked' ? 'blocked' : 'untrusted', effectiveBody, digest(JSON.stringify(manifest)),
                  JSON.stringify(manifest.filter((file) => file.executable || /(?:^|\/)(?:scripts?|hooks?)(?:\/|$)|\.(?:sh|bash|zsh|py|js|mjs|cjs|ps1|rb)$/i.test(file.path)).map((file) => file.path)), now(), prior.id);
              r.db.prepare('INSERT OR REPLACE INTO catalog_skill_assets VALUES (?,?,?)').run(prior.id, dirname(path), JSON.stringify(manifest)); // i18n-ignore: internal SQL.
              r.events.append({ projectId: null, type: 'skill.changed', payload: { skillId: prior.id, restored: true }, actor });
              return prior.id;
            }
            const skill = r.skills.importSkill(
              { content: readFileSync(path, "utf8"), name: s.name },
              actor,
            );
            // Restrict a new dependency before any assignments or transaction observers can see it.
            if (s.agentScope === 'assigned')
              r.db.prepare("UPDATE skills SET agent_scope='assigned' WHERE id=?").run(skill.id); // i18n-ignore: internal SQL.
            const manifest = s.files.map((f) => ({
              path: f.path,
              hash: f.blob,
              executable: f.executable,
            }));
            r.db
              .prepare(
                "UPDATE skills SET origin_path=?, executable=?, content_hash=? WHERE id=?", // i18n-ignore: internal SQL, never displayed.
              )
              .run(
                path,
                JSON.stringify(
                  s.files
                    .filter(
                      (f) =>
                        f.executable ||
                        /(?:^|\/)(?:scripts?|hooks?)(?:\/|$)|\.(?:sh|bash|zsh|py|js|mjs|cjs|ps1|rb)$/i.test(
                          f.path,
                        ),
                    )
                    .map((f) => f.path),
                ),
                digest(JSON.stringify(manifest)),
                skill.id,
              );
            r.db
              .prepare("INSERT INTO catalog_skill_assets VALUES (?,?,?)") // i18n-ignore: internal SQL, never displayed.
              .run(skill.id, dirname(path), JSON.stringify(manifest));
            if (previous) {
              const prior = r.db.prepare('SELECT agent_scope, trust FROM skills WHERE id=?').get(previous) as { agent_scope: string; trust: string } | undefined; // i18n-ignore: internal SQL.
              let scope = prior?.agent_scope ?? s.agentScope ?? 'all', blocked = prior?.trust === 'blocked';
              if (!prior) {
                const history = r.db.prepare("SELECT type, payload FROM events WHERE type IN ('skill.agents_changed','skill.trust_changed') AND json_extract(payload, '$.skillId')=? ORDER BY id").all(previous) as Array<{ type: string; payload: string }>; // i18n-ignore: internal SQL.
                for (const event of history) {
                  const data = JSON.parse(event.payload) as { agentIds?: string[]; trust?: string };
                  if (event.type === 'skill.agents_changed') scope = data.agentIds?.length ? 'assigned' : 'all';
                  else blocked = data.trust === 'blocked';
                }
              }
              r.db.prepare('UPDATE skills SET agent_scope=?, trust=? WHERE id=?').run(scope, blocked ? 'blocked' : 'untrusted', skill.id); // i18n-ignore: internal SQL.
              this.restoreMissingSkillRules(previous, skill.id, actor);
            }
            return skill.id;
          });
        for (const a of b.entities.agents)
          publish("agents", a, () => {
            let name = a.profile.name,
              n = 2;
            const names = new Set(r.agents.list().map((a) => a.name));
            while (names.has(name)) name = `${a.profile.name} (${n++})`;
            const agent = r.agents.create(
              { ...a.profile, name, avatarUrl: avatarUrls.get(a.id)! },
              actor,
            );
            // Installed into one project, a new agent does not join the others by itself; their leads may staff it.
            if (input.projectId) r.agents.keepToProject(agent.id, input.projectId, actor);
            const identity = builtin.get(a.id);
            const member = identity && DEFAULT_TEAM.find((member) => builtinAgentSlug(member.name) === identity.key);
            if (member) {
              const rules: readonly SkillRule[] = 'skills' in member ? member.skills : [];
              for (const rule of rules)
                for (const phase of rule.phases ?? [null])
                  r.skills.assign({ skillId: map.skills[`skill-${rule.name}`]!, agentId: agent.id, mode: rule.mode, phase }, actor);
            } else for (const s of a.skills)
              r.skills.assign({ skillId: map.skills[s.skillId]!, agentId: agent.id, mode: s.mode }, actor);
            return agent.id;
          });
        // An existing user-edited dependency must not silently widen the package's private scope.
        // Fail the import transaction rather than rewriting the person's own sharing choices.
        for (const skill of b.entities.skills.filter((skill) => skill.agentScope === 'assigned')) {
          const local = r.skills.get(map.skills[skill.id]!);
          const packageOwners = b.entities.agents.filter((agent) => agent.skills.some((rule) => rule.skillId === skill.id && rule.mode !== 'disabled'));
          const owners = new Set(packageOwners.map((agent) => map.agents[agent.id]!));
          const identity = builtin.get(skill.id);
          const sharedRoleRules =
            identity?.kind === 'skills' && DESIGN_SKILL_NAMES.some((name) => name === identity.key)
              ? DESIGN_SKILL_RULES
              : identity?.kind === 'skills' && ANTISLOP_SKILL_NAMES.some((name) => name === identity.key)
                ? ANTISLOP_SKILL_RULES
                : identity?.kind === 'skills' && SCROLL_CRAFT_SKILL_NAMES.some((name) => name === identity.key)
                  ? SCROLL_CRAFT_SKILL_RULES
                  : identity?.kind === 'skills' && GAME_STUDIO_SKILL_NAMES.some((name) => name === identity.key)
                    ? GAME_STUDIO_SKILL_RULES
                    : null;
          if (sharedRoleRules
            && packageOwners.every((agent) => builtin.get(agent.id)?.kind === 'agents'
              && sharedRoleRules[agent.profile.name]?.some((rule) => rule.name === identity!.key && rule.mode !== 'disabled'))) {
            // Shipped role-scoped skills are shared across role packages. Only recognized original
            // agents qualify on both sides; custom package agents keep the private owner fence.
            for (const [name, rules] of Object.entries(sharedRoleRules)) {
              if (!rules.some((rule) => rule.name === identity!.key && rule.mode !== 'disabled')) continue;
              const owner = inventory.byId.get(`agent-${builtinAgentSlug(name)}`);
              const localOwner = owner && inventory.local(owner);
              if (localOwner) owners.add(localOwner);
            }
          }
          if (local.agentScope !== 'assigned' || local.assignments.some((rule) => rule.agentId && rule.mode !== 'disabled' && !owners.has(rule.agentId)))
            throw new DomainError('conflict', m.srv_catalog_skill_scope_conflict({ name: local.name }));
        }
        for (const t of b.entities.teams) {
          const leadAgentId = t.leadAgentId !== undefined ? t.leadAgentId : t.id === b.package.root ? catalogTeamLead(b) : undefined;
          publish(
            "teams",
            t,
            () =>
              this.createTeam({
                name: t.name,
                description: t.description,
                agentIds: t.agentIds.map((id) => map.agents[id]!),
                ...(leadAgentId !== undefined ? {leadAgentId: leadAgentId === null ? null : map.agents[leadAgentId]!} : {}),
              }).id,
          );
        }
        for (const w of b.entities.workflows)
          publish("workflows", w, () => {
            const d: WorkflowInput = JSON.parse(JSON.stringify(w.definition));
            d.defaultFor = [];
            for (const s of [...d.steps, ...Object.values(d.automatic ?? {})]) {
              if (s.lead) s.lead = map.agents[s.lead]!;
              if (s.reviewerIds)
                s.reviewerIds = s.reviewerIds.map((id) => map.agents[id]!);
              if (s.skillIds)
                s.skillIds = s.skillIds.map((id) => map.skills[id]!);
            }
            return r.workflows.upsert(null, d, actor).key;
          });
        for (const proj of b.entities.projects)
          publish("projects", proj, () => {
            r.agents.activateInProject(
              projectId!,
              proj.agentIds.map((id) => map.agents[id]!),
              actor,
            );
            r.skills.activate(
              projectId!,
              proj.skillIds.map((id) => map.skills[id]!),
              actor,
            );
            r.projects.update(
              projectId!,
              {
                settings: {
                  catalogWorkflowIds: proj.workflowIds.map(
                    (id) => map.workflows[id]!,
                  ),
                  catalogAgentIds: proj.agentIds.map((id) => map.agents[id]!),
                },
              },
              actor,
            );
            return projectId!;
          });
        if (b.package.kind === "project")
          r.db.prepare("INSERT OR IGNORE INTO catalog_templates VALUES (?,?)") // i18n-ignore: internal SQL, never displayed.
            .run(p.hash, JSON.stringify(b));
        const receipt: Receipt = {
          id: op,
          origin: b.package.id,
          version: b.package.version,
          kind: b.package.kind,
          root: map[`${b.package.kind}s`][b.package.root]!,
          mappedIds: map,
          installedAt: now(),
        };
        this.activateInProject(map, input.projectId, actor, b);
        r.db
          .prepare("INSERT INTO catalog_receipts VALUES (?,?,?)") // i18n-ignore: internal SQL, never displayed.
          .run(op, p.hash, JSON.stringify(receipt));
        return receipt;
      });
      rmSync(journal, { force: true });
      return receipt;
    } catch (error) {
      // Event subscribers run after COMMIT. A durable receipt owns the files even
      // if notification or journal cleanup throws; retry must return that receipt.
      const committed = r.db
        .prepare("SELECT data FROM catalog_receipts WHERE id=?") // i18n-ignore: internal SQL, never displayed.
        .get(op) as { data: string } | undefined;
      if (committed) {
        try { rmSync(journal, { force: true }); }
        catch { /* Startup recovery retries cleanup. */ }
        return JSON.parse(committed.data) as Receipt;
      }
      if (projectPath && ownsProject)
        rmSync(projectPath, { recursive: true, force: true });
      rmSync(stage, { recursive: true, force: true });
      rmSync(assets, { recursive: true, force: true });
      rmSync(journal, { force: true });
      throw error;
    }
  }
  /** A package stays in the shared library; project activation adds members without replacing its team. */
  private activateInProject(map: Mapping, projectId: string | undefined, actor: string, bundle: Bundle): void {
    if (projectId === undefined) return;
    this.runtime.projects.get(projectId);
    const agentIds = [...new Set(Object.values(map.agents))];
    const skillIds = [...new Set(Object.values(map.skills))];
    if (agentIds.length) this.runtime.agents.activateInProject(projectId, agentIds, actor);
    if (skillIds.length) this.runtime.skills.activate(projectId, skillIds, actor);
    const sourceLead = catalogTeamLead(bundle);
    const agentId = sourceLead && map.agents[sourceLead];
    if (agentId) {
      const current = this.runtime.projectLead.get(projectId);
      if (current.policy.agentId === null) this.runtime.projectLead.update(projectId, {
        ...current.policy, agentId, expectedRevision: current.policy.revision,
      }, actor);
    }
  }
  /** Move proven global rules to a restored dependency without re-enabling project switches. */
  private restoreMissingSkillRules(previous: string, replacement: string, actor: string): void {
    const r = this.runtime;
    type Rule = { agentId: string | null; phase: string | null; mode: 'mandatory' | 'dynamic' | 'disabled' | null };
    const key = (rule: Pick<Rule, 'agentId' | 'phase'>) => JSON.stringify([rule.agentId, rule.phase]);
    const rules = new Map<string, Rule>();
    const exists = r.db.prepare('SELECT 1 FROM skills WHERE id=?').get(previous); // i18n-ignore: internal SQL.
    if (exists) {
      // The row survives a missing file: current assignments are the authoritative user choices.
      for (const rule of r.skills.assignments({ skillId: previous }))
        if (!rule.projectId) rules.set(key(rule), rule);
    } else {
      // Deleted dependency rows lose their rules too. Replay both individual and bulk edits.
      const history = r.db.prepare("SELECT type, payload FROM events WHERE type IN ('skill.assignment_changed','skill.agents_changed') AND project_id IS NULL AND json_extract(payload, '$.skillId')=? ORDER BY id") // i18n-ignore: internal SQL.
        .all(previous) as Array<{ type: string; payload: string }>;
      for (const { type, payload } of history) {
        const data = JSON.parse(payload) as Partial<Rule> & { agentIds?: string[] };
        if (type === 'skill.agents_changed') {
          const wanted = new Set(data.agentIds ?? []);
          for (const [id, rule] of rules)
            if (rule.agentId && rule.phase === null && !wanted.has(rule.agentId)) rules.set(id, { ...rule, mode: null });
          for (const agentId of wanted) {
            const id = key({ agentId, phase: null }), current = rules.get(id)?.mode;
            rules.set(id, { agentId, phase: null, mode: current && current !== 'disabled' ? current : 'dynamic' });
          }
        } else {
          const rule: Rule = { agentId: data.agentId ?? null, phase: data.phase ?? null, mode: data.mode ?? null };
          rules.set(key(rule), rule);
        }
      }
    }
    const live = new Set(r.agents.list().map((agent) => agent.id));
    const current = r.skills.assignments({ skillId: replacement });
    for (const rule of rules.values()) {
      if (!rule.mode || (rule.agentId && !live.has(rule.agentId))) continue;
      if (current.some((entry) => !entry.projectId && entry.agentId === rule.agentId && entry.phase === rule.phase)) continue;
      r.skills.assign({ skillId: replacement, agentId: rule.agentId, phase: rule.phase, mode: rule.mode }, actor);
    }
    r.db.prepare('DELETE FROM skill_assignments WHERE skill_id=? AND project_id IS NULL').run(previous); // i18n-ignore: internal SQL.
    if (!exists) {
      // JSON references can outlive a deleted row. Change only that proven ID, never a
      // person's other selections or a project switch that was intentionally removed.
      const remap = (ids: string[]) => ids.includes(previous) ? [...new Set(ids.map((id) => id === previous ? replacement : id))] : null;
      const items = r.db.prepare("SELECT id, pinned_skill_ids FROM work_items WHERE pinned_skill_ids <> '[]'").all() as Array<{ id: string; pinned_skill_ids: string }>; // i18n-ignore: internal SQL.
      for (const item of items) {
        const ids = remap(JSON.parse(item.pinned_skill_ids) as string[]);
        if (ids) r.db.prepare('UPDATE work_items SET pinned_skill_ids=? WHERE id=?').run(JSON.stringify(ids), item.id); // i18n-ignore: internal SQL.
      }
      const remapSteps = (text: string): string | undefined => {
        const steps = JSON.parse(text) as Record<string, { skillIds?: string[] } | null> | null;
        let changed = false;
        for (const step of Object.values(steps ?? {})) {
          const ids = step?.skillIds && remap(step.skillIds);
          if (step && ids) { step.skillIds = ids; changed = true; }
        }
        return changed ? JSON.stringify(steps) : undefined;
      };
      const workflows = r.db.prepare('SELECT key, steps, automatic FROM workflows').all() as Array<{ key: string; steps: string; automatic: string }>; // i18n-ignore: internal SQL.
      for (const workflow of workflows) {
        const steps = remapSteps(workflow.steps), automatic = remapSteps(workflow.automatic);
        if (!steps && !automatic) continue;
        r.db.prepare('UPDATE workflows SET steps=?, automatic=?, version=version+1, updated_at=? WHERE key=?') // i18n-ignore: internal SQL.
          .run(steps ?? workflow.steps, automatic ?? workflow.automatic, now(), workflow.key);
        r.events.append({ projectId: null, type: 'workflow.changed', payload: { key: workflow.key, version: r.workflows.get(workflow.key).version }, actor });
      }
      const runs = r.db.prepare("SELECT id, steps FROM runs WHERE steps IS NOT NULL AND state NOT IN ('completed','cancelled')").all() as Array<{ id: string; steps: string }>; // i18n-ignore: internal SQL.
      for (const run of runs) {
        const steps = remapSteps(run.steps);
        if (steps) r.db.prepare('UPDATE runs SET steps=? WHERE id=?').run(steps, run.id); // i18n-ignore: internal SQL.
      }
    }
  }
  private async projectDestination(
    project?: { name: string; parentPath: string },
  ): Promise<string> {
    if (!project || !safePath(project.name) || project.name.includes("/"))
      throw new DomainError("validation_error", m.srv_catalog_destination());
    const path = resolve(await realDirectory(project.parentPath), project.name);
    const config = this.runtime.config;
    assertAllowedLocation(
      path, config.forbiddenRoots, m.srv_core_location_project_repository(),
    );
    if (isInside(path, config.home) || isInside(config.home, path) ||
      isInside(path, config.worktreeRoot))
      throw new DomainError("forbidden_path", m.srv_catalog_destination());
    return path;
  }
  private async download(slug?: string, version?: string): Promise<Bundle> {
    if (
      !slug ||
      !version ||
      slug.length > 80 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ||
      version.length > 100 || !SEMVER.test(version)
    )
      invalid();
    const base = `https://orqestria.com/api/catalog/packages/${encodeURIComponent(slug)}/${encodeURIComponent(version)}`;
    try {
      const metadata = JSON.parse((await readCatalogRemote(base, 64 * 1024)).toString());
      const bytes = await readCatalogRemote(`${base}/download`, LIMITS.encoded);
      if (digest(bytes) !== metadata.sha256) invalid();
      const b = validateBundle(JSON.parse(bytes.toString()));
      if (b.package.id !== slug || b.package.version !== version) invalid();
      // Only a checksum-verified first-party download may introduce future
      // shipped content. Its identity remains separate from this release's
      // canonical built-ins, so an update cannot replace customized profiles.
      const verified = verifiedBuiltinEntities(b);
      for (const entities of Object.values(b.entities))
        for (const entity of entities)
          if (entity.origin?.startsWith('orqestria-builtin-') && !verified.has(entity.id))
            entity.origin = `orqestria-online-${digest(entity.origin).slice(0, 48)}`;
      return b;
    } catch {
      throw new DomainError("validation_error", m.srv_catalog_remote_failed());
    }
  }
}
