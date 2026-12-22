import { it, expect } from "vitest";
import type { AddressInfo } from "node:net";
import { createHttpServer } from "../src/http.ts";
import { digest } from "../src/catalog/bundle.ts";
import { makeRuntime, scratchDir } from "./helpers.ts";
import { createCatalogFixture, catalogMetadata } from "./catalogFixture.ts";
it("authenticates catalog routes and previews/installs a valid bundle larger than the normal JSON body limit", async () => {
  const dir = scratchDir(),
    runtime = makeRuntime(dir),
    server = createHttpServer(runtime, { token: "catalog-http-owner" });
  try {
    const f = await createCatalogFixture(runtime, dir);
    const bundle = await runtime.catalog.export({
      kind: "skill",
      id: f.skill.id,
      package: catalogMetadata("skill"),
    });
    const bytes = Buffer.alloc(1100 * 1024, 65),
      hash = digest(bytes);
    bundle.blobs[hash] = bytes.toString("base64");
    bundle.entities.skills[0]!.files.push({
      path: "data/large.txt",
      blob: hash,
      executable: false,
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    expect((await fetch(base + "/api/catalog/library")).status).toBe(401);
    const post = (path: string, body: unknown) =>
      fetch(base + path, {
        method: "POST",
        headers: {
          Authorization: "Bearer catalog-http-owner",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const previewResponse = await post("/api/catalog/preview", { bundle });
    expect(previewResponse.status).toBe(200);
    const preview = (await previewResponse.json()) as {
      previewId: string;
      counts: { files: number };
    };
    expect(preview.counts.files).toBe(4);
    expect(
      (
        await post("/api/catalog/install", {
          previewId: preview.previewId,
          confirm: false,
        })
      ).status,
    ).toBe(400);
    const installed = await post("/api/catalog/install", {
      previewId: preview.previewId,
      confirm: true,
      projectId: f.project.id,
    });
    expect(installed.status).toBe(200);
    const receipt = await installed.json() as { root: string };
    expect(runtime.skills.activeSkillIds(f.project.id).has(receipt.root)).toBe(true);
    expect(runtime.catalog.library().installations).toHaveLength(1);
  } finally {
    server.closeAllConnections();
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
    runtime.close();
    // Runtime fixture directory is retained for recovery (AGENTS.md).
  }
});
