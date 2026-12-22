/**
 * Contrastive Recovery-to-Skill background distillation: when a work item merges (`integration.completed`)
 * after surviving multi-attempt review revisions, test failures or recovery restarts, one background
 * read-only turn on a free provider slot (backgroundTurn) contrasts the failed attempts with the final
 * green artifact and with what the work changed after it was last sent back (the commits of the attempts,
 * which the turn can read further in the repository). When the resolution captures a reusable multi-step procedure, it
 * drafts a non-executable, project-scoped `untrusted` skill (`origin: 'learned'`) and posts a
 * `skill_drafted` note to the linked Agent Hub conversation. When a skill that was in force in the work
 * sent back missed what the recovery needed, the draft is a revision of that skill instead (the turn
 * names it from the ones offered): trusted, it stands in for that skill in this project (skills.ts select).
 * Smooth 1-pass runs make zero LLM calls.
 * A turn that gave no usable answer says why (`learning.turn_skipped`).
 */
import { z } from 'zod';
import type { Agent } from '../agents.ts';
import type { TaskNote } from '../chatTasks.ts';
import type { Db } from '../db.ts';
import type { EventStore } from '../events.ts';
import type { ExecutionBackend } from '../execution/backend.ts';
import { git } from '../git.ts';
import type { ProjectRegistry } from '../projects.ts';
import type { ProviderMonitor } from '../providerMonitor.ts';
import type { SkillRegistry } from '../skills.ts';
import { parseModelOutput } from '../workflow/modelOutput.ts';
import { data } from '../workflow/prompts.ts';
import { backgroundTurn, recordSkippedTurn } from './backgroundTurn.ts';
import { CORTEX_AUTHOR } from './briefAuthor.ts';
import { guardLearned, recordGuarded, type GuardNote } from './memoryGuard.ts';

export const SKILL_DISTILL_FENCE = 'orqestria-skill-distill';

const DISTILL_TIMEOUT_MS = 3 * 60_000;
const MAX_PENDING_DRAFTS_PER_PROJECT = 10;
const MAX_SECTION_CHARS = 3_000;
const MAX_PATCH_CHARS = 8_000;
const COMMIT_ID = /^[0-9a-f]{7,64}$/; // keyword-ok: a commit id from the attempts table

const distillSchema = z.discriminatedUnion('worthSkill', [
  z.object({
    worthSkill: z.literal(false),
    reason: z.string().max(400).optional(),
  }),
  z.object({
    worthSkill: z.literal(true),
    name: z.string().trim().min(2).max(64),
    title: z.string().trim().min(2).max(140).optional(),
    description: z.string().trim().min(4).max(280),
    body: z.string().trim().min(16).max(16_000),
    /** One of SKILLS IN FORCE: the draft is the whole revised text of that skill. */
    revisesSkillId: z.string().trim().max(120).nullable().optional(),
  }),
]);

export type DistillDecision = z.infer<typeof distillSchema>;

export interface IntegrationCompletedSignal {
  projectId: string;
  workItemId: string;
  integrationId?: string | null;
  mergeSha?: string | null;
}

export interface TrajectorySkillDistillerDeps {
  db: Db;
  events: EventStore;
  projects: ProjectRegistry;
  skills: SkillRegistry;
  backend: ExecutionBackend;
  monitor: ProviderMonitor;
  authorAgent: (projectId: string, author: string) => Promise<Agent | null>;
  note: (workItemId: string, note: Extract<TaskNote, { kind: 'skill_drafted' }>) => void;
  /** How long the turn waits for a free slot; absent: SLOT_WAIT_MS. */
  slotWaitMs?: number;
}

interface ContrastiveEvidence {
  workItemTitle: string;
  workItemDescription: string;
  leadAgentId: string | null;
  friction: string;
  resolution: string;
  /** The states of the work that were sent back or failed, oldest first, each a commit other than the verified one. */
  sentBack: Array<{ label: string; sha: string }>;
  /** The commit of the attempt that passed. */
  verified: string | null;
  /** What the work changed after it was sent back (changesAfterSentBack); absent when the commits do not show it. */
  changes?: string;
  /** The hashes of the skills loaded into the attempts that were sent back or failed (creditAssignment.ts). */
  skillHashes: string[];
}

interface SkillInForce { id: string; name: string; body: string }

function clip(text: string, max = MAX_SECTION_CHARS): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function sanitizeSkillSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 62);
  return slug.length >= 2 ? slug : `learned-playbook-${Date.now().toString(36).slice(-4)}`;
}

export function extractDistillDecision(text: string): { value: DistillDecision } | { problem: string } {
  const fenceRe = new RegExp('```' + SKILL_DISTILL_FENCE + '[ \\t]*\\r?\\n([\\s\\S]*?)```'); // keyword-ok: structural fence extraction
  const match = fenceRe.exec(text);
  const rawText = match ? match[1]!.trim() : text.trim();
  let json: unknown;
  try {
    json = JSON.parse(rawText);
  } catch (error) {
    return { problem: error instanceof Error ? error.message : 'invalid json' }; // i18n-ignore: internal parse diagnostics
  }
  const parsed = parseModelOutput(distillSchema, json);
  if (!parsed.success) return { problem: parsed.error.message };
  return { value: parsed.data };
}

export function distillPrompt(evidence: ContrastiveEvidence, existingSkills: Array<{ name: string; description: string }>, inForce: SkillInForce[] = []): string {
  const existing = existingSkills.length
    ? existingSkills.slice(0, 40).map((s) => `- ${s.name}: ${s.description || '(no description)'}`).join('\n')
    : '(none)';
  return [
    'You are reviewing a completed task that hit real friction (review rejections, failed checks or recovery restarts) before reaching a verified green merge.',
    'Decide whether the contrast between what failed and what finally succeeded reveals a reusable, non-obvious multi-step playbook/procedure worth saving as a project skill (`SKILL.md` draft for human trust review).',
    'Strict bar:',
    '- Return `{"worthSkill": false}` for typos, one-off task requirements, simple missing imports, or anything already covered by EXISTING PROJECT SKILLS.',
    '- Return `{"worthSkill": true, ...}` ONLY when another agent working on a future task in this project would save an entire failed attempt by knowing this multi-step procedure.',
    '- Never include shell hooks, executable scripts, secrets, credentials or unverified claims. Write concise Markdown instructions (`## Problem`, `## Playbook` / `## Steps`).',
    ...(inForce.length ? [
      '- SKILLS IN FORCE were loaded into the attempts that failed. When one of them was wrong or missed the step the resolution needed, revise that skill instead of drafting a new one: set `"revisesSkillId"` to its id and write its whole improved text as `body` (keep what still holds; change only what the evidence shows). A person reviews the revision before it replaces the skill in this project.',
      data('SKILLS IN FORCE (id, name, text)', inForce.map((skill) => `### ${skill.id} — ${skill.name}\n${clip(skill.body)}`).join('\n\n')),
    ] : []),
    ...(evidence.changes ? ['You run read-only in the project\'s repository. When the excerpts below are not enough to see how the failure was resolved, read the commits they name (`git diff <from> <to>`, `git show <commit>`) before you decide.'] : []),
    data('TASK', `${evidence.workItemTitle}\n${evidence.workItemDescription}`.trim()),
    data('EARLIER FRICTION (WHAT FAILED)', evidence.friction),
    data('VERIFIED GREEN RESOLUTION (WHAT WORKED)', evidence.resolution),
    ...(evidence.changes ? [data('WHAT THE WORK CHANGED AFTER IT WAS SENT BACK', evidence.changes)] : []),
    data('EXISTING PROJECT SKILLS (DO NOT DUPLICATE)', existing),
    `Answer with a single \`\`\`${SKILL_DISTILL_FENCE}\`\`\` JSON block:\n` +
      `\`\`\`${SKILL_DISTILL_FENCE}\n` +
      `{"worthSkill": false, "reason": "One-off typo fix"}\n` +
      `\`\`\`\n` +
      `or:\n` +
      `\`\`\`${SKILL_DISTILL_FENCE}\n` +
      `{"worthSkill": true, "name": "kebab-case-skill-name", "title": "Human-readable skill title", "description": "When and why to apply this playbook (1-2 sentences)", "body": "## Problem\\n...\\n\\n## Playbook\\n1. ..."${inForce.length ? ', "revisesSkillId": null' : ''}}\n` +
      `\`\`\``,
  ].join('\n\n');
}

export class TrajectorySkillDistiller {
  private readonly d: TrajectorySkillDistillerDeps;
  private readonly queues = new Map<string, Promise<void>>();
  private readonly runs = new Set<AbortController>();
  private readonly distilledWorkItems = new Set<string>();
  private stopped = false;
  private generation = 0;

  constructor(deps: TrajectorySkillDistillerDeps) {
    this.d = deps;
  }

  afterIntegration(signal: IntegrationCompletedSignal): Promise<void> {
    if (this.stopped || !this.d.db.isOpen) return Promise.resolve();
    return this.queued(signal.projectId, () => this.distill(signal));
  }

  pause(): void {
    this.generation++;
    for (const controller of this.runs) controller.abort('person');
  }

  stop(): void {
    this.stopped = true;
    for (const controller of this.runs) controller.abort('shutdown');
  }

  private queued(key: string, work: () => Promise<void>): Promise<void> {
    const next = (this.queues.get(key) ?? Promise.resolve()).then(work, work).catch((error) => {
      console.error('trajectory skill distillation step failed', error); // i18n-ignore: log line
    });
    this.queues.set(key, next);
    return next.finally(() => {
      if (this.queues.get(key) === next) this.queues.delete(key);
    });
  }

  private alreadyDistilled(projectId: string, workItemId: string): boolean {
    if (this.distilledWorkItems.has(workItemId)) return true;
    const row = this.d.db
      .prepare(
        `SELECT 1 FROM events WHERE project_id = ? AND type = 'learning.trajectory_distilled' AND json_extract(payload, '$.workItemId') = ? LIMIT 1`,
      )
      .get(projectId, workItemId);
    if (row) {
      this.distilledWorkItems.add(workItemId);
      return true;
    }
    return false;
  }

  private collectContrastiveEvidence(projectId: string, workItemId: string): ContrastiveEvidence | null {
    const item = this.d.db
      .prepare('SELECT id, title, description FROM work_items WHERE id = ? AND project_id = ? AND deleted_at IS NULL')
      .get(workItemId, projectId) as { id: string; title: string; description: string } | undefined;
    if (!item) return null;

    const runs = this.d.db
      .prepare('SELECT id, state, lead_agent_id, budget FROM runs WHERE work_item_id = ? AND project_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(workItemId, projectId) as Array<{ id: string; state: string; lead_agent_id: string | null; budget: string }>;
    const latestRun = runs.at(-1);
    if (!latestRun || latestRun.state !== 'completed') return null;

    const attempts = this.d.db
      .prepare(
        `SELECT a.id, a.run_id, a.phase, a.attempt, a.state, a.lead_agent_id, a.selection, art.content AS artifact_content, art.commit_sha, a.created_at
         FROM phase_attempts a
         JOIN runs r ON r.id = a.run_id
         LEFT JOIN artifacts art ON art.id = a.artifact_id
         WHERE r.work_item_id = ? AND r.project_id = ?
         ORDER BY r.created_at ASC, a.attempt ASC, a.rowid ASC`,
      )
      .all(workItemId, projectId) as Array<{
      id: string;
      run_id: string;
      phase: string;
      attempt: number;
      state: string;
      lead_agent_id: string | null;
      selection: string;
      artifact_content: string | null;
      commit_sha: string | null;
      created_at: string;
    }>;

    const restartsUsed = runs.reduce((sum, r) => {
      try {
        return sum + Number((JSON.parse(r.budget) as { restartsUsed?: number }).restartsUsed ?? 0);
      } catch {
        return sum;
      }
    }, 0);
    const recoveryEvents = this.d.db
      .prepare(
        `SELECT type, payload FROM events
         WHERE project_id = ? AND type IN ('recovery.decision_recorded', 'run.restarted')
           AND json_extract(payload, '$.workItemId') = ?
         ORDER BY id ASC LIMIT 10`,
      )
      .all(projectId, workItemId) as Array<{ type: string; payload: string }>;

    const multiAttempt =
      runs.length >= 2 ||
      this.d.db.prepare("SELECT 1 FROM comments WHERE work_item_id = ? AND kind = 'change_request' AND generated = 0 LIMIT 1").get(workItemId) !== undefined ||
      restartsUsed > 0 ||
      recoveryEvents.length > 0 ||
      attempts.some((a) => a.attempt >= 2 || a.state === 'revision_requested' || a.state === 'failed');
    if (!multiAttempt) return null;

    const reviewRows = this.d.db
      .prepare(
        `SELECT rv.verdict, rv.summary, rv.findings, a.phase, a.attempt
         FROM reviews rv
         JOIN phase_attempts a ON a.id = rv.attempt_id
         JOIN runs r ON r.id = a.run_id
         WHERE r.work_item_id = ? AND r.project_id = ? AND rv.verdict IN ('changes_requested', 'rejected')
         ORDER BY rv.created_at ASC, rv.rowid ASC LIMIT 12`,
      )
      .all(workItemId, projectId) as Array<{ verdict: string; summary: string; findings: string; phase: string; attempt: number }>;

    const frictionLines: string[] = [];
    for (const rv of reviewRows) {
      let parsedFindings: Array<{ severity?: string; location?: string; evidence?: string }> = [];
      try {
        parsedFindings = JSON.parse(rv.findings) as Array<{ severity?: string; location?: string; evidence?: string }>;
      } catch {
        parsedFindings = [];
      }
      const details = parsedFindings
        .slice(0, 5)
        .map((f) => `${f.location ? `[${f.location}] ` : ''}${f.evidence ?? ''}`.trim())
        .filter(Boolean)
        .join('; ');
      frictionLines.push(`- ${rv.phase} attempt ${rv.attempt} (${rv.verdict}): ${[rv.summary, details].filter(Boolean).join(' — ')}`);
    }

    for (const ev of recoveryEvents) {
      try {
        const p = JSON.parse(ev.payload) as { why?: string; reason?: string };
        const text = p.why ?? p.reason;
        if (text) frictionLines.push(`- ${ev.type}: ${text}`);
      } catch {
        // ignore malformed payload
      }
    }

    // What the person said when they sent the work back: the correction the skills in force did not foresee.
    const sentBackByPerson = this.d.db
      .prepare("SELECT body FROM comments WHERE work_item_id = ? AND kind = 'change_request' AND generated = 0 ORDER BY created_at LIMIT 5")
      .all(workItemId) as Array<{ body: string }>;
    for (const comment of sentBackByPerson) frictionLines.push(`- The person sent the work back: ${clip(comment.body, 600)}`);

    const failedAttempts = attempts.filter((a) => a.state === 'revision_requested' || a.state === 'failed');
    for (const fa of failedAttempts.slice(0, 4)) {
      if (fa.artifact_content) {
        frictionLines.push(`- ${fa.phase} attempt ${fa.attempt} draft: ${clip(fa.artifact_content, 500)}`);
      }
    }

    const finalArtifacts = attempts
      .filter((a) => a.run_id === latestRun.id && (a.state === 'complete' || a.state === 'approved') && a.artifact_content)
      .map((a) => `[${a.phase} attempt ${a.attempt}]\n${clip(a.artifact_content!, 1200)}`);

    const leadAgentId =
      latestRun.lead_agent_id ??
      attempts.findLast((a) => Boolean(a.lead_agent_id))?.lead_agent_id ??
      null;

    const commitOf = (a: { commit_sha: string | null }) => (a.commit_sha && COMMIT_ID.test(a.commit_sha) ? a.commit_sha : null);
    // By time: the attempts above come by their number within each step, which mixes the steps.
    const inTime = [...attempts].sort((a, b) => a.created_at.localeCompare(b.created_at));
    const verified = inTime.filter((a) => a.run_id === latestRun.id && (a.state === 'complete' || a.state === 'approved')).map(commitOf).findLast(Boolean) ?? null;
    const sentBack: ContrastiveEvidence['sentBack'] = [];
    for (const a of inTime.filter((attempt) => attempt.state === 'revision_requested' || attempt.state === 'failed')) {
      const sha = commitOf(a);
      if (sha && sha !== verified && sentBack.at(-1)?.sha !== sha) sentBack.push({ label: `${a.phase} attempt ${a.attempt}`, sha });
    }

    const skillHashes = new Set<string>();
    for (const a of failedAttempts) {
      try {
        for (const h of (JSON.parse(a.selection) as { injectedMemory?: { skillHashes?: string[] } }).injectedMemory?.skillHashes ?? []) skillHashes.add(h);
      } catch {
        // a selection that does not parse names no skills
      }
    }

    return {
      skillHashes: [...skillHashes],
      workItemTitle: item.title,
      workItemDescription: clip(item.description, 1000),
      leadAgentId,
      friction: clip(frictionLines.join('\n') || 'Multiple attempts were required before verification passed.'),
      resolution: clip(finalArtifacts.join('\n\n') || 'Completed and verified on merge.'),
      sentBack,
      verified,
    };
  }

  /**
   * What the work changed between the states that were sent back and the one that passed, from the repository:
   * the commits, the files from the first of them and the start of the patch from the last. null when the
   * attempts name no such commits or the repository no longer has them.
   */
  private async changesAfterSentBack(repoPath: string, evidence: ContrastiveEvidence): Promise<string | null> {
    const { sentBack, verified } = evidence;
    const first = sentBack[0], last = sentBack.at(-1);
    if (!verified || !first || !last) return null;
    const short = (sha: string) => sha.slice(0, 12);
    const diff = async (from: string, ...flags: string[]) => {
      const result = await git(repoPath, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', ...flags, from, verified, '--'], { allowFailure: true, timeoutMs: 20_000 }).catch(() => null);
      return result?.exitCode === 0 ? result.stdout.trim() : '';
    };
    const [files, patch] = await Promise.all([diff(first.sha, '--stat'), diff(last.sha)]);
    if (!files && !patch) return null;
    return [
      'Commits, oldest first:',
      ...sentBack.map((state) => `- ${state.label}, sent back or failed: ${short(state.sha)}`),
      `- verified: ${short(verified)}`,
      ...(files ? [`Files changed ${short(first.sha)} → ${short(verified)}:`, files] : []),
      ...(patch ? [`Patch ${short(last.sha)} → ${short(verified)}:`, clip(patch, MAX_PATCH_CHARS)] : []),
    ].join('\n');
  }

  private async distill(signal: IntegrationCompletedSignal): Promise<void> {
    const generation = this.generation;
    const live = () => !this.stopped && this.generation === generation && this.d.db.isOpen;
    if (!live()) return;
    if (this.alreadyDistilled(signal.projectId, signal.workItemId)) return;

    const projectSkills = this.d.skills.list({ projectId: signal.projectId });
    const pendingLearned = projectSkills.filter((s) => s.origin === 'learned' && s.trust === 'untrusted').length;
    if (pendingLearned >= MAX_PENDING_DRAFTS_PER_PROJECT) return;

    const evidence = this.collectContrastiveEvidence(signal.projectId, signal.workItemId);
    if (!evidence || !live()) return;

    const agent =
      (evidence.leadAgentId ? await this.d.authorAgent(signal.projectId, evidence.leadAgentId) : null) ??
      (await this.d.authorAgent(signal.projectId, CORTEX_AUTHOR));
    if (!agent || !live()) return;

    const cwd = this.d.projects.get(signal.projectId).repoPath;
    const changes = await this.changesAfterSentBack(cwd, evidence);
    if (!live()) return;
    // A revision loaded in a skill's place carries the revision's hash: the turn revises the skill it stands in for.
    const inForce = new Map<string, SkillInForce>();
    for (const s of projectSkills) {
      if (!evidence.skillHashes.includes(s.contentHash)) continue;
      const original = s.revisesSkillId ? projectSkills.find((o) => o.id === s.revisesSkillId) : s;
      if (original && !inForce.has(original.id)) inForce.set(original.id, { id: original.id, name: original.name, body: s.revisesSkillId ? this.d.skills.get(s.id).body : this.d.skills.get(original.id).body });
    }
    const prompt = distillPrompt(
      changes ? { ...evidence, changes } : evidence,
      projectSkills.filter((s) => !s.revisesSkillId).map((s) => ({ name: s.name, description: s.description })),
      [...inForce.values()],
    );
    const skipped = (reason: Parameters<typeof recordSkippedTurn>[1]['reason'], more: Record<string, string> = {}) =>
      recordSkippedTurn(this.d.events, { projectId: signal.projectId, kind: 'skill_distillation', reason, actor: agent.name, detail: { workItemId: signal.workItemId, ...more } });
    const turn = await backgroundTurn(this.d, { agent, cwd, prompt, timeoutMs: DISTILL_TIMEOUT_MS, slotWaitMs: this.d.slotWaitMs, runs: this.runs });
    if (!live()) return;
    if (turn.skip) return skipped(turn.skip, turn.errorClass ? { errorClass: turn.errorClass } : {});

    const parsed = extractDistillDecision(turn.answer);
    if ('problem' in parsed) return skipped('invalid_answer', { problem: parsed.problem });

    this.distilledWorkItems.add(signal.workItemId);
    if (!parsed.value.worthSkill) {
      this.d.events.append({
        projectId: signal.projectId,
        type: 'learning.trajectory_distilled',
        payload: { workItemId: signal.workItemId, outcome: 'skipped', reason: parsed.value.reason ?? null },
        actor: agent.name,
      });
      return;
    }

    const revises = parsed.value.revisesSkillId ? inForce.get(parsed.value.revisesSkillId) ?? null : null;
    let baseName = revises ? revises.name : sanitizeSkillSlug(parsed.value.name);
    const takenNames = new Set(
      this.d.skills
        .list({ projectId: signal.projectId })
        .filter((s) => s.origin !== 'learned' || s.projectId !== signal.projectId)
        .map((s) => s.name.toLowerCase()),
    );
    if (!revises && takenNames.has(baseName.toLowerCase())) {
      baseName = `${baseName.slice(0, 55)}-${signal.workItemId.slice(0, 6).toLowerCase()}`;
    }

    // A draft is read by later agents once a person trusts it, or once it has proved itself: what a model drafted from
    // a trajectory is guarded like any learned rule, with the code fences a playbook needs.
    const safe = { description: guardLearned(parsed.value.description, 'skill'), body: guardLearned(parsed.value.body, 'skill') };
    const notes: GuardNote[] = Object.values(safe).flatMap((part): GuardNote[] => part.refused ? [{ surface: 'skill', kinds: part.kinds, action: 'refused' }] : part.kinds.length ? [{ surface: 'skill', kinds: part.kinds, action: 'masked' }] : []);
    recordGuarded(this.d.events, signal.projectId, notes, agent.name);
    if (safe.description.refused || safe.body.refused) {
      this.d.events.append({ projectId: signal.projectId, type: 'learning.trajectory_distilled', payload: { workItemId: signal.workItemId, outcome: 'skipped', reason: 'guarded' }, actor: agent.name });
      return;
    }

    try {
      const saved = this.d.skills.saveLearnedSkill(
        {
          projectId: signal.projectId,
          name: baseName,
          description: safe.description.text,
          body: safe.body.text,
          trust: 'untrusted',
          revisesSkillId: revises?.id ?? null,
        },
        agent.name,
      );
      this.d.events.append({
        projectId: signal.projectId,
        type: 'learning.trajectory_distilled',
        payload: { workItemId: signal.workItemId, outcome: revises ? 'revised' : 'drafted', skillId: saved.id, name: saved.name, revisesSkillId: revises?.id ?? null },
        actor: agent.name,
      });
      this.d.note(signal.workItemId, {
        kind: 'skill_drafted',
        skillId: saved.id,
        name: saved.name,
        title: parsed.value.title ?? saved.name,
        ...(revises ? { revises: true } : {}),
      });
    } catch (error) {
      console.warn('trajectory skill save skipped:', error); // i18n-ignore: log line
    }
  }
}
