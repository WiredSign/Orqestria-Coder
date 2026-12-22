import { mkdirSync, writeFileSync, readFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import type { Runtime } from "../src/runtime.ts";
import { git } from "../src/git.ts";
import type { Kind } from "../src/catalog/bundle.ts";
import { makeRepo } from "./helpers.ts";
export const catalogMetadata = (kind: Kind) => ({
  id: `portable-${kind}`,
  version: "1.2.3",
  name: "Portable extension",
  description: "Fixture",
  readme: "# Example",
  requirements: ["Node.js"],
});
export async function createCatalogFixture(rt: Runtime, d: string) {
  const repo = await makeRepo(d);
  writeFileSync(join(repo, "index.js"), 'console.log("portable")\n');
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify({ scripts: { start: "node index.js" } }),
  );
  writeFileSync(join(repo, ".env"), "SECRET=never");
  writeFileSync(join(repo, ".env.production"), "SECRET=also-never");
  writeFileSync(join(repo, ".env.example"), "TOKEN=");
  await git(repo, ["add", "."]);
  await git(repo, [
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@localhost",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "fixture",
  ]);
  const project = await rt.projects.register({ repoPath: repo }, "test");
  const root = join(d, "support");
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "assets"));
  writeFileSync(
    join(root, "SKILL.md"),
    "---\nname: shared\ndescription: portable skill\n---\nUse scripts/run.sh and assets/data.txt.",
  );
  writeFileSync(
    join(root, "scripts/run.sh"),
    "#!/bin/sh\ncat ../assets/data.txt\n",
  );
  chmodSync(join(root, "scripts/run.sh"), 0o700);
  writeFileSync(join(root, "assets/data.txt"), "portable bytes");
  const skill = rt.skills.importSkill(
    { content: readFileSync(join(root, "SKILL.md"), "utf8"), name: "Shared" },
    "test",
  );
  rt.db
    .prepare("UPDATE skills SET origin_path=? WHERE id=?")
    .run(join(root, "SKILL.md"), skill.id);
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
    "base64",
  );
  const avatar = await rt.avatars.save(png);
  const agents = ["First", "Second"].map((name) =>
    rt.agents.create(
      {
        name,
        role: "Developer",
        provider: "codex",
        avatarUrl: avatar.url,
        persona: {
          expertise: "Software engineering",
          toneOfVoice: "Direct",
          thinkingDna: "Evidence first",
          primaryObjective: "Ship working software",
          successCriteria: "Tests pass",
          mustDo: "Read the repository",
          mustNotDo: "Expose secrets",
        },
        preferredModel: "astra",
        preferredEffort: "high",
        fallbackModels: ["gpt-6-astra"],
        fallbackEngines: [
          { provider: "claude-code", model: "opus", effort: "high" },
        ],
      },
      "test",
    ),
  );
  for (const a of agents)
    rt.skills.assign(
      { skillId: skill.id, agentId: a.id, mode: "mandatory" },
      "test",
    );
  const team = rt.catalog.createTeam({
    name: "Portable team",
    description: "Two people",
    agentIds: agents.map((a) => a.id),
  });
  const workflow = rt.workflows.upsert(
    null,
    {
      name: "Portable workflow",
      defaultFor: [],
      steps: [
        { type: "implementation", lead: agents[0]!.id, skillIds: [skill.id] },
      ],
      automatic: {
        preview: { type: "preview", lead: agents[1]!.id, skillIds: [skill.id] },
      },
    },
    "test",
  );
  return { rt, d, project, skill, agents, team, workflow, png };
}
