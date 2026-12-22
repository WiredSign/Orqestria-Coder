import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecutionBackend, ExecutionRequest, ExecutionResult } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
});

const APPROVE = '```orqestria-review\n{"verdict":"approved","summary":"Dosage limits hold.","details":"Checked the limit table.","findings":[],"verified":[1]}\n```';
const CHANGES = '```orqestria-review\n{"verdict":"changes_requested","summary":"No upper dose limit.","details":"Doses above the label maximum are accepted.","findings":[{"severity":"major","category":"code","location":"dose.ts:3","evidence":"No maximum check","fix":"Reject doses above maxMg"}],"verified":[]}\n```';

function result(overrides: Partial<ExecutionResult> = {}): ExecutionResult {
  return { ok: true, processStarted: true, exitCode: 0, cancelled: false, timedOut: false, quota: [], log: '', durationMs: 5, answer: 'Done.', model: 'm', ...overrides };
}

/**
 * A reviewer's next round resumes its own CLI session. When the CLI refuses that resume before any
 * work (its command line rejected, or no stored session under that id), the round runs again cold
 * with the full prompt instead of holding the run for a person.
 */
describe('a resumed session the CLI refuses before any work', () => {
  it('runs the round cold, and never resumes a one-off consultation session', async () => {
    const dir = scratchDir();
    const repo = await makeRepo(dir);
    const reviewerRequests: ExecutionRequest[] = [];
    let rt!: Runtime;
    let leadRounds = 0;
    const backend: ExecutionBackend = {
      name: 'resume-refused-test',
      async run(req) {
        if (req.role === 'lead' && req.mode === 'workspace_write') {
          leadRounds += 1;
          if (leadRounds === 2) {
            // A consultation of the reviewer ran in between: its session is never stored by the CLI.
            const last = rt.db.prepare(`SELECT * FROM executions WHERE role = 'reviewer' ORDER BY started_at DESC, rowid DESC LIMIT 1`).get() as { project_id: string; run_id: string; attempt_id: string; agent_id: string; provider: string; model: string };
            rt.db.prepare(`
              INSERT INTO executions (id, project_id, run_id, attempt_id, agent_id, role, provider, model, mode, step_key, state, session_id, started_at, finished_at)
              VALUES (?, ?, ?, ?, ?, 'reviewer', ?, ?, 'read_only', ?, 'succeeded', 'consult-ephemeral', ?, ?)
            `).run(randomUUID(), last.project_id, last.run_id, last.attempt_id, last.agent_id, last.provider, last.model,
              `${last.attempt_id}:consult:${randomUUID()}:${last.agent_id}`, new Date(Date.now() + 1000).toISOString(), new Date(Date.now() + 2000).toISOString());
          }
          writeFileSync(join(req.cwd, 'dose.ts'), `export const round = ${leadRounds};\n`);
          return result({ answer: 'Plain summary: dose guard.\n\nUpdated dose.ts.', sessionId: `lead-${leadRounds}` });
        }
        if (req.role === 'reviewer' && req.phase === 'implementation') {
          reviewerRequests.push(req);
          // The CLI refuses a resumed session before it starts a turn: no events, a usage error. Codex's
          // parser reads a stream with no events as one that reached nothing outside (reachedOutside: false).
          if (req.resumeSessionId) return result({ ok: false, exitCode: 2, rejectedBeforeWork: true, answer: undefined, errorClass: 'unknown', reachedOutside: false, log: "error: unexpected argument 'rev-1' found" });
          return result({ answer: reviewerRequests.length === 1 ? CHANGES : APPROVE, sessionId: 'rev-1' });
        }
        return result({ answer: APPROVE });
      },
    };
    rt = makeRuntime(dir, {}, { backend });
    runtimes.push(rt);
    const project = await rt.projects.register({ name: 'DoseCheck', repoPath: repo, settings: { testCommand: ['node', '-e', 'process.exit(0)'] } }, 't');
    const lead = rt.agents.create({ name: 'Ines', role: 'Developer', provider: 'claude-code' }, 't');
    rt.agents.create({ name: 'Taro', role: 'Code reviewer', provider: 'codex' }, 't');
    const item = rt.workItems.create({
      projectId: project.id, type: 'subtask', title: 'Reject doses above the label maximum',
      description: 'A dose above maxMg must be refused.', acceptance: ['dose.ts rejects doses above maxMg'], preferredLeadAgentId: lead.id,
    }, 't');

    await rt.orchestrator.start(item.id, 't', { template: 'small' });
    await rt.orchestrator.waitForIdle();

    expect(rt.workItems.get(item.id).state).toBe('done');
    const resumed = reviewerRequests.filter((r) => r.resumeSessionId);
    expect(resumed.map((r) => r.resumeSessionId)).toEqual(['rev-1']);
    const cold = reviewerRequests[reviewerRequests.indexOf(resumed[0]!) + 1]!;
    expect(cold.resumeSessionId).toBeUndefined();
    expect(cold.prompt).toBe(resumed[0]!.prompt);
  });
});
