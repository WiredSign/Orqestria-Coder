import { createHash } from "node:crypto";
import { z } from "zod";
import { ROLE_KINDS } from "../workflow/templates.ts";
import { m } from "@orqestria/i18n";
import { DomainError } from "../errors.ts";
import type { AgentInput } from "../agents.ts";
import type { WorkflowInput } from "../workflow/steps.ts";
export const KINDS = ["skill", "agent", "team", "workflow", "project"] as const;
export type Kind = (typeof KINDS)[number];
export const LIMITS = {
  encoded: 64 * 1024 ** 2,
  decoded: 48 * 1024 ** 2,
  blob: 8 * 1024 ** 2,
  files: 5000,
  entities: 500,
};
// SemVer 2.0, shared contract with the shell and the publication validator.
const NUMBER = "(?:0|[1-9][0-9]*)";
const PRE = "(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)";
export const SEMVER = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-${PRE}(?:\\.${PRE})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?![\\s\\S])`);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/);
const version = z.string().max(100).regex(SEMVER);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const file = z
  .object({ path: z.string(), blob: hash, executable: z.boolean() })
  .strict();
export type FileRef = z.infer<typeof file>;
const base = {
  id,
  version,
  origin: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .max(120)
    .optional(),
};
const profile = z
  .object({
    name: z.string().min(1).max(120),
    role: z.string().min(1),
    // The kinds of work it covers (workflow/templates.ts ROLE_KINDS); absent takes the shipped role's.
    roleKinds: z.array(z.enum(ROLE_KINDS)).max(ROLE_KINDS.length).nullable().optional(),
    persona: z.record(z.string(), z.string()).optional(),
    provider: z.enum(["claude-code", "codex", "antigravity"]),
    preferredModel: z.string().nullable().optional(),
    modelSelection: z.enum(['auto', 'light', 'balanced', 'strong', 'manual']).nullable().optional(),
    fallbackModels: z.array(z.string()).optional(),
    fallbackEngines: z
      .array(
        z
          .object({
            provider: z.enum(["claude-code", "codex", "antigravity"]),
            model: z.string().nullable().optional(),
            effort: z.string().nullable().optional(),
          })
          .strict(),
      )
      .optional(),
    preferredEffort: z.string().nullable().optional(),
  })
  .strict();
const step = z
  .object({
    type: z.string(),
    lead: id.nullable().optional(),
    reviewerIds: z.array(id).optional(),
    skillIds: z.array(id).optional(),
  })
  .passthrough();
const workflow = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    defaultFor: z.array(z.string()),
    steps: z.array(step),
    automatic: z.record(z.string(), step).optional(),
    layout: z
      .record(z.string(), z.object({ x: z.number(), y: z.number() }).strict())
      .optional(),
    budget: z.number().nullable().optional(),
  })
  .strict();
const schema = z
  .object({
    format: z.literal("orqestria.bundle"),
    schemaVersion: z.literal(1),
    package: z
      .object({
        id: z
          .string()
          .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
          .max(80),
        version,
        kind: z.enum(KINDS),
        root: id,
        name: z.string().min(1),
        description: z.string(),
        readme: z.string(),
        requirements: z.array(z.string()),
      })
      .strict(),
    entities: z
      .object({
        skills: z.array(
          z
            .object({
              ...base, name: z.string().min(1), files: z.array(file),
              // Optional and restrictive: older strict clients reject instead of widening access.
              agentScope: z.literal('assigned').optional(),
            })
            .strict(),
        ),
        agents: z.array(
          z
            .object({
              ...base,
              profile,
              avatar: z
                .object({
                  blob: hash,
                  mediaType: z.enum(["image/png", "image/jpeg", "image/webp"]),
                })
                .strict(),
              skills: z.array(
                z
                  .object({
                    skillId: id,
                    mode: z.enum(["mandatory", "dynamic", "disabled"]),
                  })
                  .strict(),
              ),
            })
            .strict(),
        ),
        teams: z.array(
          z
            .object({
              ...base,
              name: z.string().min(1),
              description: z.string(),
              agentIds: z.array(id),
              leadAgentId: id.nullable().optional(),
            })
            .strict(),
        ),
        workflows: z.array(
          z.object({ ...base, definition: workflow }).strict(),
        ),
        projects: z.array(
          z
            .object({
              ...base,
              name: z.string().min(1),
              files: z.array(file),
              agentIds: z.array(id),
              skillIds: z.array(id),
              workflowIds: z.array(id),
              readme: z.string(),
            })
            .strict(),
        ),
      })
      .strict(),
    blobs: z.record(hash, z.string()),
  })
  .strict();
export type Bundle = Omit<z.infer<typeof schema>, "entities"> & {
  entities: {
    skills: z.infer<typeof schema>["entities"]["skills"];
    agents: Array<{
      id: string;
      version: string;
      origin?: string;
      profile: Omit<AgentInput, "avatarUrl" | "active">;
      avatar: {
        blob: string;
        mediaType: "image/png" | "image/jpeg" | "image/webp";
      };
      skills: Array<{
        skillId: string;
        mode: "mandatory" | "dynamic" | "disabled";
      }>;
    }>;
    teams: z.infer<typeof schema>["entities"]["teams"];
    workflows: Array<{
      id: string;
      version: string;
      origin?: string;
      definition: WorkflowInput;
    }>;
    projects: z.infer<typeof schema>["entities"]["projects"];
  };
};
export type PackageMetadata = Bundle["package"];
export function digest(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
export function invalid(): never {
  throw new DomainError("validation_error", m.srv_catalog_invalid_bundle());
}
const reserved = /^(?:\.git|\.orqestria|\.codex|\.claude|\.agents)$/i;
export function safePath(path: string): boolean {
  return (
    path.length > 0 &&
    path === path.normalize("NFC") &&
    !/[. ](?:\/|$)/.test(path) &&
    !/[\\\x00-\x1f\x7f:]/.test(path) &&
    path
      .split("/")
      .every((p) => !!p && p !== "." && p !== ".." && !reserved.test(p)) &&
    !path.startsWith("/")
  );
}
export function safeSource(path: string): boolean {
  return (
    safePath(path) &&
    (!/^(?:storage|logs|tmp|temp|runtime|databases|sessions|cache|dist|build|coverage|target|\.next|\.cache|\.venv|venv)(?:\/|$)/i.test(
      path,
    ) ||
      path.endsWith("/.gitignore")) &&
    (!/^bootstrap\/cache(?:\/|$)/i.test(path) ||
      path.endsWith("/.gitignore")) &&
    !path
      .split("/")
      .some((part) => /^(?:node_modules|vendor|__pycache__)$/i.test(part)) &&
    path
      .split("/")
      .every(
        (p) =>
          !/^(?:\.env(?!\.example$).*|.*\.(?:pem|key|p12|pfx|sqlite|sqlite3|db)|auth\.json|id_rsa|id_ed25519|credentials(?:\.(?:json|ya?ml|toml|ini))?|tokens?(?:\.(?:json|ya?ml|toml|ini))?|secrets?(?:\.(?:json|ya?ml|toml|ini))?|\.npmrc|\.netrc|\.aws|\.ssh)$/i.test(
            p,
          ),
      )
  );
}
export function validateBundle(input: unknown): Bundle {
  if (Buffer.byteLength(JSON.stringify(input) ?? "") > LIMITS.encoded)
    invalid();
  const result = schema.safeParse(input);
  if (!result.success) invalid();
  const b = result.data as Bundle;
  const refs = new Set<string>();
  let decoded = 0,
    files = 0;
  const ids = new Set<string>();
  for (const group of Object.values(b.entities))
    for (const e of group) {
      if (ids.has(e.id)) invalid();
      ids.add(e.id);
    }
  if (ids.size > LIMITS.entities) invalid();
  const has = (kind: Kind, ref: string) =>
    b.entities[`${kind}s`].some((e) => e.id === ref);
  if (!has(b.package.kind, b.package.root)) invalid();
  const check = (kind: Kind, ref: string) => {
    if (!has(kind, ref)) invalid();
  };
  for (const e of [...b.entities.skills, ...b.entities.projects]) {
    const paths = new Set<string>();
    for (const f of e.files) {
      const lower = f.path.toLowerCase();
      if (!safePath(f.path) || paths.has(lower)) invalid();
      if ("agentIds" in e && !safeSource(f.path)) invalid();
      for (const prior of paths)
        if (lower.startsWith(prior + "/") || prior.startsWith(lower + "/"))
          invalid();
      paths.add(lower);
      refs.add(f.blob);
      files++;
    }
    if (
      !("agentIds" in e) &&
      e.files.filter((f) => f.path === "SKILL.md").length !== 1
    )
      invalid();
  }
  for (const a of b.entities.agents) {
    refs.add(a.avatar.blob);
    for (const s of a.skills) check("skill", s.skillId);
  }
  for (const t of b.entities.teams) {
    for (const a of t.agentIds) check("agent", a);
    if (t.leadAgentId && !t.agentIds.includes(t.leadAgentId)) invalid();
  }
  for (const w of b.entities.workflows)
    for (const s of [
      ...w.definition.steps,
      ...Object.values(w.definition.automatic ?? {}),
    ]) {
      if (s.lead) check("agent", s.lead);
      for (const a of s.reviewerIds ?? []) check("agent", a);
      for (const k of s.skillIds ?? []) check("skill", k);
    }
  for (const p of b.entities.projects) {
    for (const a of p.agentIds) check("agent", a);
    for (const s of p.skillIds) check("skill", s);
    for (const w of p.workflowIds) check("workflow", w);
  }
  if (files > LIMITS.files || refs.size !== Object.keys(b.blobs).length)
    invalid();
  for (const [key, value] of Object.entries(b.blobs)) {
    const bytes = Buffer.from(value, "base64");
    decoded += bytes.length;
    if (
      !refs.has(key) ||
      bytes.length > LIMITS.blob ||
      bytes.toString("base64") !== value ||
      digest(bytes) !== key
    )
      invalid();
  }
  if (decoded > LIMITS.decoded) invalid();
  for (const a of b.entities.agents) {
    const data = Buffer.from(b.blobs[a.avatar.blob]!, "base64");
    const valid =
      a.avatar.mediaType === "image/png"
        ? data
            .subarray(0, 8)
            .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : a.avatar.mediaType === "image/jpeg"
          ? data[0] === 255 && data[1] === 216 && data[2] === 255
          : data.toString("ascii", 0, 4) === "RIFF" &&
            data.toString("ascii", 8, 12) === "WEBP";
    if (!valid) invalid();
  }
  return b;
}
