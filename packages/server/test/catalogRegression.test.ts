import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeRuntime, scratchDir, cleanup } from "./helpers.ts";
import { createCatalogFixture, catalogMetadata } from "./catalogFixture.ts";
import { validateBundle, digest, type Bundle } from "../src/catalog/bundle.ts";
import { git } from "../src/git.ts";
import type { Runtime } from "../src/runtime.ts";

const dirs: string[] = [], runtimes: Runtime[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const rt of runtimes.splice(0)) rt.close();
  for (const dir of dirs.splice(0)) cleanup(dir);
});
function setup() {
  const d = scratchDir(); dirs.push(d);
  const rt = makeRuntime(d); runtimes.push(rt);
  return { rt, d };
}
async function fixture() { const f = setup(); return createCatalogFixture(f.rt, f.d); }
async function projectBundle() {
  const f = await fixture();
  const bundle = await f.rt.catalog.export({ kind: "project", id: f.project.id, package: catalogMetadata("project"), agentIds: f.agents.map((a) => a.id), workflowIds: [f.workflow.key] });
  return { f, bundle };
}

it("keeps committed project and skill files when an event subscriber throws after COMMIT", async () => {
  const { bundle } = await projectBundle(), t = setup();
  const preview = await t.rt.catalog.preview({ bundle });
  const unsubscribe = t.rt.events.subscribe(() => { throw new Error("subscriber failure after commit"); });
  const request = { previewId: preview.previewId, confirm: true, project: { name: "committed", parentPath: t.d } };
  const receipt = await t.rt.catalog.install(request, "test");
  unsubscribe();
  expect(t.rt.catalog.library().installations).toHaveLength(1);
  expect(readFileSync(join(t.rt.projects.get(receipt.root).repoPath, "index.js"), "utf8")).toContain("portable");
  const skill = t.rt.skills.get(Object.values(receipt.mappedIds.skills)[0]!);
  expect(readFileSync(join(dirname(skill.originPath!), "assets/data.txt"), "utf8")).toBe("portable bytes");
  expect((await t.rt.catalog.install(request, "test")).id).toBe(receipt.id);
  expect(t.rt.catalog.library().templates).toHaveLength(1);
});

it("ignores excluded dependency symlinks while rejecting symlinks in tracked source", async () => {
  const f = await fixture();
  mkdirSync(join(f.project.repoPath, "node_modules"));
  symlinkSync(f.d, join(f.project.repoPath, "node_modules/dependency"));
  const input = { kind: "project" as const, id: f.project.id, package: catalogMetadata("project") };
  const bundle = await f.rt.catalog.export(input);
  expect(bundle.entities.projects[0]!.files.every((file) => !file.path.includes("node_modules"))).toBe(true);
  symlinkSync(join(f.project.repoPath, "index.js"), join(f.project.repoPath, "source-link.js"));
  await git(f.project.repoPath, ["add", "source-link.js"]);
  await expect(f.rt.catalog.export(input)).rejects.toThrow();
});

it("exports shared normal and automatic agents once when several workflows traverse portraits concurrently", async () => {
  const f = await fixture();
  const second = f.rt.workflows.upsert(null, { name: "Second", defaultFor: [], steps: f.workflow.steps, automatic: f.workflow.automatic }, "test");
  const bundle = await f.rt.catalog.export({ kind: "project", id: f.project.id, package: catalogMetadata("project"), workflowIds: [f.workflow.key, second.key] });
  expect(bundle.entities.agents).toHaveLength(2);
  expect(bundle.entities.skills).toHaveLength(1);
  expect(bundle.entities.workflows).toHaveLength(2);
  expect(new Set(bundle.entities.agents.map((agent) => agent.id)).size).toBe(2);
  expect(validateBundle(bundle)).toEqual(bundle);
});

it("creates a reviewable skill snapshot after native editing and still revokes trust on later support tampering", async () => {
  const f = await fixture(), t = setup();
  const bundle = await f.rt.catalog.export({ kind: "skill", id: f.skill.id, package: catalogMetadata("skill") });
  const preview = await t.rt.catalog.preview({ bundle });
  const receipt = await t.rt.catalog.install({ previewId: preview.previewId, confirm: true }, "test");
  const original = t.rt.skills.get(receipt.root);
  t.rt.skills.setTrust(receipt.root, "trusted", "test", { acknowledgeExecutable: true });
  const body = original.body + "\nLocally reviewed addition.";
  const edited = t.rt.skills.update(receipt.root, { body }, "test");
  expect(edited.origin).toBe("import");
  expect(edited.originPath).not.toBe(original.originPath);
  expect(edited.trust).toBe("untrusted");
  expect(readFileSync(original.originPath!, "utf8")).toBe(original.body);
  expect(readFileSync(edited.originPath!, "utf8")).toBe(body);
  expect(t.rt.skills.setTrust(receipt.root, "trusted", "test", { acknowledgeExecutable: true }).usable).toBe(true);
  writeFileSync(join(dirname(edited.originPath!), "assets/data.txt"), "out-of-band change");
  expect(t.rt.skills.get(receipt.root).usable).toBe(false);
  expect(t.rt.skills.setTrust(receipt.root, "trusted", "test", { acknowledgeExecutable: true }).usable).toBe(false);
  expect(() => t.rt.skills.update(receipt.root, { body: body + "unsafe" }, "test")).toThrow();
});

it("retains the original template across restart and creates destination-specific project receipts with shared dependencies", async () => {
  const { bundle } = await projectBundle(), t = setup();
  const firstPreview = await t.rt.catalog.preview({ bundle });
  const firstRequest = { previewId: firstPreview.previewId, confirm: true, project: { name: "first", parentPath: t.d } };
  const first = await t.rt.catalog.install(firstRequest, "test");
  const firstPath = t.rt.projects.get(first.root).repoPath;
  writeFileSync(join(firstPath, "index.js"), "user edits survive");
  expect((await t.rt.catalog.install(firstRequest, "test")).id).toBe(first.id);
  const second = await t.rt.catalog.install({ ...firstRequest, project: { name: "second", parentPath: t.d } }, "test");
  expect(second.root).not.toBe(first.root);
  expect(second.mappedIds.skills).toEqual(first.mappedIds.skills);
  expect(second.mappedIds.agents).toEqual(first.mappedIds.agents);
  expect(second.mappedIds.workflows).toEqual(first.mappedIds.workflows);
  expect(t.rt.projects.get(second.root).settings.catalogWorkflowIds).toEqual(Object.values(second.mappedIds.workflows));
  expect(t.rt.projects.get(second.root).settings.catalogAgentIds).toHaveLength(2);
  const nextVersion = structuredClone(bundle); nextVersion.package.version = "1.2.4";
  const nextPreview = await t.rt.catalog.preview({ bundle: nextVersion });
  const third = await t.rt.catalog.install({ previewId: nextPreview.previewId, confirm: true, project: { name: "third", parentPath: t.d } }, "test");
  expect(new Set([first.root, second.root, third.root]).size).toBe(3);
  expect(third.mappedIds.skills).toEqual(first.mappedIds.skills);
  expect(t.rt.projects.get(third.root).repoPath).toBe(join(t.d, "third"));
  expect(t.rt.projects.get(third.root).settings.catalogAgentIds).toHaveLength(2);
  mkdirSync(join(t.d, "third", "node_modules"));
  symlinkSync(t.d, join(t.d, "third", "node_modules", "linked-dependency"));
  const reexported = await t.rt.catalog.export({ kind: "project", id: third.root, package: catalogMetadata("project"), agentIds: Object.values(third.mappedIds.agents), workflowIds: Object.values(third.mappedIds.workflows) });
  expect(reexported.entities.projects[0]!.version).toBe(bundle.entities.projects[0]!.version);
  expect(reexported.entities.projects[0]!.files).toEqual(bundle.entities.projects[0]!.files);
  const template = t.rt.catalog.library().templates.find((item) => item.package.version === "1.2.3")!;
  expect(template.package).toEqual(bundle.package);
  t.rt.close(); runtimes.splice(runtimes.indexOf(t.rt), 1);
  const restarted = makeRuntime(t.d); runtimes.push(restarted);
  const fetch = vi.fn(() => { throw new Error("public version withdrawn"); }); vi.stubGlobal("fetch", fetch);
  const savedPreview = await restarted.catalog.preview({ templateId: template.id });
  expect(savedPreview.installed).toBe(true);
  const fourth = await restarted.catalog.install({ previewId: savedPreview.previewId, confirm: true, project: { name: "fourth", parentPath: t.d } }, "test");
  expect(readFileSync(join(restarted.projects.get(fourth.root).repoPath, "index.js"), "utf8")).toContain("portable");
  expect(readFileSync(join(firstPath, "index.js"), "utf8")).toBe("user edits survive");
  expect(fetch).not.toHaveBeenCalled();
  expect(restarted.catalog.library().installations).toHaveLength(4);
  expect(readdirSync(t.d).filter((name) => ["first", "second", "third", "fourth"].includes(name))).toHaveLength(4);
});

it("applies the shared PHP/runtime schema and exact-version conformance fixtures", async () => {
  const { bundle } = await projectBundle();
  const fixtures = JSON.parse(readFileSync(new URL("./fixtures/catalog-conformance.json", import.meta.url), "utf8")) as {
    validVersions: string[]; invalidVersions: string[];
    validMutations: Array<{ name: string; path: string[]; value: unknown }>;
    invalidMutations: Array<{ name: string; path: string[]; value: unknown }>;
  };
  for (const version of fixtures.validVersions) expect(() => validateBundle({ ...bundle, package: { ...bundle.package, version } }), version).not.toThrow();
  for (const version of fixtures.invalidVersions) expect(() => validateBundle({ ...bundle, package: { ...bundle.package, version } }), version).toThrow();
  const mutate = ({ path, value }: { path: string[]; value: unknown }): Bundle => {
    const result = structuredClone(bundle);
    let parent = result as unknown as Record<string, unknown>;
    for (const part of path.slice(0, -1)) parent = parent[part] as Record<string, unknown>;
    parent[path.at(-1)!] = value;
    return result;
  };
  for (const mutation of fixtures.invalidMutations) expect(() => validateBundle(mutate(mutation)), mutation.name).toThrow();
  for (const mutation of fixtures.validMutations) expect(() => validateBundle(mutate(mutation)), mutation.name).not.toThrow();
});

it("downloads a pinned prerelease with build metadata using encoded path segments", async () => {
  const { bundle } = await projectBundle(), t = setup();
  bundle.package.version = "1.2.3-beta.1+build.1";
  const body = JSON.stringify(bundle);
  const base = `https://orqestria.com/api/catalog/packages/${bundle.package.id}/1.2.3-beta.1%2Bbuild.1`;
  const fetch = vi.fn(async (url: string) => {
    if (url === base) return new Response(JSON.stringify({ sha256: digest(body) }));
    if (url === `${base}/download`) return new Response(body);
    throw new Error("unexpected request");
  });
  vi.stubGlobal("fetch", fetch);
  const preview = await t.rt.catalog.preview({ slug: bundle.package.id, version: bundle.package.version });
  expect(preview.package.version).toBe(bundle.package.version);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([base, `${base}/download`]);
  expect(preview.source).toBe('catalog');
  expect((await t.rt.catalog.preview({bundle})).source).toBe('local');
});
