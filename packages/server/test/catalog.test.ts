import { CatalogService } from "../src/catalog/service.ts";
import { createCatalogFixture, catalogMetadata } from "./catalogFixture.ts";
import { afterEach, describe, expect, it } from "vitest";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  chmodSync,
  existsSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { makeRuntime, makeRepo, scratchDir, cleanup } from "./helpers.ts";
import type { Runtime } from "../src/runtime.ts";
import { git } from "../src/git.ts";
import {
  validateBundle,
  digest,
  type Bundle,
  type Kind,
} from "../src/catalog/bundle.ts";
const dirs: string[] = [],
  runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  for (const d of dirs.splice(0)) cleanup(d);
});
function setup() {
  const d = scratchDir();
  dirs.push(d);
  const rt = makeRuntime(d);
  runtimes.push(rt);
  return { d, rt };
}
async function fixture() {
  const { rt, d } = setup();
  return createCatalogFixture(rt, d);
}
const metadata = catalogMetadata;
describe("portable extension catalog", () => {
  it("exports all five roots and installs each in a clean runtime, preserving shared bytes and graph mapping", async () => {
    const f = await fixture();
    const ids = {
      skill: f.skill.id,
      agent: f.agents[0]!.id,
      team: f.team.id,
      workflow: f.workflow.key,
      project: f.project.id,
    };
    for (const kind of Object.keys(ids) as Kind[]) {
      const b = await f.rt.catalog.export({
        kind,
        id: ids[kind],
        package: metadata(kind),
        agentIds: f.agents.map((a) => a.id),
        workflowIds: [f.workflow.key],
      });
      mkdirSync(resolve("../../.scratch/catalog-fixtures"), {
        recursive: true,
      });
      writeFileSync(
        resolve(`../../.scratch/catalog-fixtures/${kind}.orqestria.json`),
        JSON.stringify(b),
      );
      expect(validateBundle(b)).toEqual(b);
      const target = setup();
      const p = await target.rt.catalog.preview({ bundle: b });
      const receipt = await target.rt.catalog.install(
        {
          previewId: p.previewId,
          confirm: true,
          ...(kind === "project"
            ? { project: { name: "imported", parentPath: target.d } }
            : {}),
        },
        "test",
      );
      expect(receipt.root).toBeTruthy();
      expect(
        (
          await target.rt.catalog.install(
            { previewId: p.previewId, confirm: true, ...(kind === "project" ? { project: { name: "imported", parentPath: target.d } } : {}) },
            "test",
          )
        ).id,
      ).toBe(receipt.id);
      if (kind === "team" || kind === "project" || kind === "workflow") {
        expect(b.entities.skills).toHaveLength(1);
        expect(Object.keys(receipt.mappedIds.skills)).toHaveLength(1);
      }
      if (b.entities.skills.length) {
        const s = target.rt.skills.get(
          Object.values(receipt.mappedIds.skills)[0]!,
        );
        expect(s.trust).toBe("untrusted");
        expect(
          readFileSync(join(s.originPath!, "../assets/data.txt"), "utf8"),
        ).toBe("portable bytes");
        target.rt.skills.setTrust(s.id, "trusted", "test", {
          acknowledgeExecutable: true,
        });
        expect(target.rt.skills.get(s.id).usable).toBe(true);
        writeFileSync(join(s.originPath!, "../assets/data.txt"), "tampered");
        expect(target.rt.skills.get(s.id).usable).toBe(false);
        const next = await target.rt.catalog.install(
          {
            previewId: p.previewId,
            confirm: true,
            ...(kind === "project"
              ? { project: { name: "second", parentPath: target.d } }
              : {}),
          },
          "test",
        );
        expect(next.mappedIds.skills).not.toEqual(receipt.mappedIds.skills);
      }
      if (kind === "agent") {
        const a = target.rt.agents.get(receipt.root);
        const image = await target.rt.avatars.read(a.avatarUrl!.slice(9));
        expect(image!.bytes).toEqual(f.png);
        expect(a.persona).toEqual(f.agents[0]!.persona);
        expect(a.preferredModel).toBe(f.agents[0]!.preferredModel);
        expect(a.preferredEffort).toBe(f.agents[0]!.preferredEffort);
        expect(a.fallbackModels).toEqual(f.agents[0]!.fallbackModels);
        expect(a.fallbackEngines).toEqual(f.agents[0]!.fallbackEngines);
      }
      if (kind === "workflow") {
        const w = target.rt.workflows.get(receipt.root);
        expect(w.automatic!.preview!.lead).toBe(
          receipt.mappedIds.agents[
            b.entities.workflows[0]!.definition.automatic!.preview!.lead!
          ],
        );
        expect(w.automatic!.preview!.skillIds).toEqual(
          b.entities.workflows[0]!.definition.automatic!.preview!.skillIds!.map(
            (id) => receipt.mappedIds.skills[id],
          ),
        );
      }
      if (kind === "team") {
        const repo = await makeRepo(target.d);
        const project = await target.rt.projects.register(
          { repoPath: repo },
          "test",
        );
        const outside = target.rt.agents.create({ name: "Outside", role: "Analyst", provider: "codex" }, "test");
        target.rt.catalog.assignTeam(receipt.root, project.id, "test");
        expect(
          target.rt.projects.get(project.id).settings.catalogTeamAgentIds,
        ).toHaveLength(2);
        // A chosen team is the starting team: the lead may still staff whoever it leaves out.
        expect(target.rt.agents.listForProject(project.id).some((a) => a.id === outside.id)).toBe(false);
        expect(target.rt.agents.staffInProject(project.id, [outside.id], "agent:lead").keptOff).toEqual([]);
      }
      if (kind === "project") {
        const project = target.rt.projects.get(receipt.root);
        expect(existsSync(join(project.repoPath, ".env"))).toBe(false);
        expect(existsSync(join(project.repoPath, ".env.production"))).toBe(
          false,
        );
        expect(
          readFileSync(join(project.repoPath, "index.js"), "utf8"),
        ).toContain("portable");
      }
    }
  });
  it("rejects tampering, extra blobs, bad references and unsafe paths", async () => {
    const f = await fixture();
    const b = await f.rt.catalog.export({
      kind: "skill",
      id: f.skill.id,
      package: metadata("skill"),
    });
    for (const path of [
      "../escape",
      "/absolute",
      "x\\y",
      "x//y",
      "node_modules/x",
      "a/../b",
    ]) {
      const copy = structuredClone(b);
      copy.entities.skills[0]!.files[0]!.path = path;
      expect(() => validateBundle(copy)).toThrow();
    }
    const extra = structuredClone(b);
    extra.blobs[digest("extra")] = Buffer.from("extra").toString("base64");
    expect(() => validateBundle(extra)).toThrow();
    const corrupt = structuredClone(b);
    corrupt.blobs[Object.keys(corrupt.blobs)[0]!] = "$invalid";
    expect(() => validateBundle(corrupt)).toThrow();
  });
  it("does not remove an existing destination and rolls back failed workflow installs", async () => {
    const f = await fixture();
    const b = await f.rt.catalog.export({
      kind: "project",
      id: f.project.id,
      package: metadata("project"),
      workflowIds: [f.workflow.key],
    });
    const t = setup();
    mkdirSync(join(t.d, "existing"));
    writeFileSync(join(t.d, "existing", "keep"), "safe");
    const p = await t.rt.catalog.preview({ bundle: b });
    await expect(
      t.rt.catalog.install(
        {
          previewId: p.previewId,
          confirm: true,
          project: { name: "existing", parentPath: t.d },
        },
        "test",
      ),
    ).rejects.toThrow();
    expect(readFileSync(join(t.d, "existing", "keep"), "utf8")).toBe("safe");
    const bad = structuredClone(b);
    bad.entities.workflows[0]!.definition.steps = [];
    const preview = await t.rt.catalog.preview({ bundle: bad });
    await expect(
      t.rt.catalog.install(
        {
          previewId: preview.previewId,
          confirm: true,
          project: { name: "failed", parentPath: t.d },
        },
        "test",
      ),
    ).rejects.toThrow();
    expect(t.rt.catalog.library().installations).toHaveLength(0);
    expect(t.rt.agents.list()).toHaveLength(0);
    expect(existsSync(join(t.d, "failed"))).toBe(false);
  });
  it("reuses unchanged shared dependencies across independent packages and preserves origins on re-export", async () => {
    const f = await fixture(),
      target = setup();
    const first = await f.rt.catalog.export({
      kind: "agent",
      id: f.agents[0]!.id,
      package: metadata("agent"),
    });
    const second = await f.rt.catalog.export({
      kind: "agent",
      id: f.agents[1]!.id,
      package: { ...metadata("agent"), id: "portable-second" },
    });
    const install = async (bundle: Bundle) => {
      const p = await target.rt.catalog.preview({ bundle });
      return target.rt.catalog.install(
        { previewId: p.previewId, confirm: true },
        "test",
      );
    };
    const a = await install(first),
      b = await install(second);
    expect(Object.values(a.mappedIds.skills)).toEqual(
      Object.values(b.mappedIds.skills),
    );
    const team = await f.rt.catalog.export({
      kind: "team",
      id: f.team.id,
      package: metadata("team"),
    });
    const t = await install(team);
    expect(target.rt.agents.list()).toHaveLength(2);
    expect(
      target.rt.skills.list().filter((s) => s.origin === "import"),
    ).toHaveLength(1);
    expect(new Set(Object.values(t.mappedIds.agents))).toEqual(
      new Set([
        ...Object.values(a.mappedIds.agents),
        ...Object.values(b.mappedIds.agents),
      ]),
    );
    const exported = await target.rt.catalog.export({
      kind: "agent",
      id: a.root,
      package: { ...metadata("agent"), id: "reexport" },
    });
    expect(exported.entities.skills[0]!.origin).toBe(
      first.entities.skills[0]!.origin,
    );
    expect(exported.entities.skills[0]!.version).toBe(
      first.entities.skills[0]!.version,
    );
  });
  it("recovers only interrupted operation-owned files and rejects filesystem entity IDs and oversized blobs", async () => {
    const t = setup(),
      root = join(t.rt.config.home, "catalog"),
      operation = "abcdef00-0000-0000-0000-000000000000",
      owned = join(t.d, "owned");
    mkdirSync(owned);
    writeFileSync(join(owned, ".catalog-operation"), operation);
    mkdirSync(join(root, `stage-${operation}`));
    mkdirSync(join(root, `assets-${operation}`));
    writeFileSync(
      join(root, `operation-${operation}.json`),
      JSON.stringify({ id: operation, projectPath: owned }),
    );
    new CatalogService(t.rt);
    expect(existsSync(owned)).toBe(false);
    expect(existsSync(join(root, `assets-${operation}`))).toBe(false);
    const f = await fixture(),
      b = await f.rt.catalog.export({
        kind: "skill",
        id: f.skill.id,
        package: metadata("skill"),
      });
    b.entities.skills[0]!.id = "../escape";
    b.package.root = "../escape";
    expect(() => validateBundle(b)).toThrow();
    b.entities.skills[0]!.id = "safe";
    b.package.root = "safe";
    const bytes = Buffer.alloc(8 * 1024 * 1024 + 1);
    const hash = digest(bytes);
    b.blobs[hash] = bytes.toString("base64");
    b.entities.skills[0]!.files.push({
      path: "large.bin",
      blob: hash,
      executable: false,
    });
    expect(() => validateBundle(b)).toThrow();
  });
  it("passes a trusted portable skill support root into the actual selected model input", async () => {
    const f = await fixture(),
      t = setup();
    const b = await f.rt.catalog.export({
      kind: "agent",
      id: f.agents[0]!.id,
      package: metadata("agent"),
    });
    const p = await t.rt.catalog.preview({ bundle: b });
    const installed = await t.rt.catalog.install(
      { previewId: p.previewId, confirm: true },
      "test",
    );
    const repo = await makeRepo(t.d);
    const project = await t.rt.projects.register({ repoPath: repo }, "test");
    const id = Object.values(installed.mappedIds.skills)[0]!;
    t.rt.skills.activate(project.id, [id], "test");
    t.rt.skills.setTrust(id, "trusted", "test", {
      acknowledgeExecutable: true,
    });
    const selection = t.rt.skills.select({
      agentId: installed.root,
      phase: "implementation",
      projectId: project.id,
      skillIds: [id],
    });
    const page = t.rt.skills.readAvailableSkill({ projectId: project.id, agentId: installed.root, phase: "implementation" }, { skillId: id });
    expect(page).toMatchObject({ body: t.rt.skills.get(id).body, supportFilesRoot: t.rt.skills.get(id).originPath!.replace("/SKILL.md", "") });
    expect(selection.selected[0]!.body).toContain("Support files root:");
    expect(selection.selected[0]!.body).toContain(
      t.rt.skills.get(id).originPath!.replace("/SKILL.md", ""),
    );
  });
});
