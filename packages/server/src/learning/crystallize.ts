/**
 * Epistemic Crystallization (`orqestria-learn`): turns human corrections, domain constraints,
 * overridden assumptions, and verified multi-step workflows from Agent Hub conversations into
 * structured, versioned, project-scoped institutional memory — governed by a human approval card
 * with a cryptographic `approvalHash`.
 *
 * Four memory targets:
 * - `repo_rule`: module-scoped execution rule in `lessons:repo` (`replaceRuleId` updates in place).
 * - `decision`: confirmed project ADR in `KnowledgeDecisions` (`supersedes` retires an assumption).
 * - `author_rule`: brief-writing rule in `lessons:<author>` (`byPerson: true`).
 * - `skill`: reusable non-executable `SKILL.md` in `SkillRegistry` (`source: 'agent'`, `origin: 'learned'`,
 *   isolated to `projectId` by default unless promoted to the team skill library).
 */
import { createHash } from 'node:crypto';
import { m, type Locale } from '@orqestria/i18n';
import { z } from 'zod';
import type { AgentRegistry } from '../agents.ts';
import { DomainError } from '../errors.ts';
import type { KnowledgeStore } from '../knowledge.ts';
import { DECISION_CLASSES } from '../knowledgeDecisions.ts';
import { parseSkillFile, type SkillRegistry } from '../skills.ts';
import { data } from '../workflow/prompts.ts';
import { hubDecisionRecordKey, recordHubDecisions } from '../workflow/reviewDecisions.ts';
import { BRIEF_KINDS, type BriefKind } from '../workflow/reviews.ts';
import { CORTEX_AUTHOR } from './briefAuthor.ts';
import { readLessons, writeLessons, type LessonRule } from './lessons.ts';
import { readRepoLessons, upsertPersonRepoRule, writeRepoLessons } from './repoLessons.ts';

export const LEARN_FENCE = 'orqestria-learn';

const QUESTION_ID_RE = /^[a-z0-9][a-z0-9-]{2,79}$/; // keyword-ok: machine slug syntax for decision questionId

const repoRuleTargetSchema = z.object({
  kind: z.literal('repo_rule'),
  title: z.string().trim().min(3).max(160),
  why: z.string().trim().max(600).default(''),
  modulePath: z.string().trim().min(1).max(160).default('root'),
  rule: z.string().trim().min(8).max(400),
  files: z.array(z.string().trim().min(1).max(240)).max(6).default([]),
  replaceRuleId: z.string().trim().min(1).max(32).nullable().optional(),
});

const decisionTargetSchema = z.object({
  kind: z.literal('decision'),
  title: z.string().trim().min(3).max(160),
  why: z.string().trim().max(600).default(''),
  questionId: z.string().trim().regex(QUESTION_ID_RE),
  decisionClass: z.enum(DECISION_CLASSES),
  choice: z.string().trim().min(4).max(600),
  supersedes: z
    .object({
      decisionId: z.string().trim().min(1).max(120),
      version: z.number().int().positive(),
    })
    .nullable()
    .optional(),
});

const authorRuleTargetSchema = z.object({
  kind: z.literal('author_rule'),
  title: z.string().trim().min(3).max(160),
  why: z.string().trim().max(600).default(''),
  author: z.string().trim().min(1).max(120).default(CORTEX_AUTHOR),
  briefKind: z.enum(BRIEF_KINDS).default('task_spec'),
  rule: z.string().trim().min(8).max(400),
  example: z.string().trim().max(300).nullable().optional(),
});

const skillTargetSchema = z.object({
  kind: z.literal('skill'),
  title: z.string().trim().min(3).max(160),
  why: z.string().trim().max(600).default(''),
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().min(4).max(400),
  body: z.string().min(12).max(64_000),
  agents: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
  updateSkillId: z.string().trim().min(1).max(120).nullable().optional(),
});

export const learnTargetSchema = z.discriminatedUnion('kind', [
  repoRuleTargetSchema,
  decisionTargetSchema,
  authorRuleTargetSchema,
  skillTargetSchema,
]);

export type LearnTarget = z.infer<typeof learnTargetSchema>;

export interface LearnProposal {
  kind: 'learn';
  target: LearnTarget;
  approvalHash: string;
  applied: boolean;
  dismissed: boolean;
  savedDocumentId: string | null;
  savedSkillId: string | null;
}

export function isLearnProposal(value: unknown): value is LearnProposal {
  return Boolean(value && typeof value === 'object' && (value as { kind?: unknown }).kind === 'learn');
}

/** Canonicalizes a `LearnTarget` with fixed key order so Node and Browser SHA-256 hashes match identically. */
export function canonicalLearnTarget(target: LearnTarget): Record<string, unknown> {
  switch (target.kind) {
    case 'repo_rule':
      return {
        kind: 'repo_rule',
        title: target.title.trim(),
        why: target.why.trim(),
        modulePath: target.modulePath.trim() || 'root',
        rule: target.rule.trim(),
        files: (target.files ?? []).map((f) => f.trim()).filter(Boolean),
        replaceRuleId: target.replaceRuleId?.trim() || null,
      };
    case 'decision':
      return {
        kind: 'decision',
        title: target.title.trim(),
        why: target.why.trim(),
        questionId: target.questionId.trim(),
        decisionClass: target.decisionClass,
        choice: target.choice.trim(),
        supersedes: target.supersedes
          ? { decisionId: target.supersedes.decisionId.trim(), version: target.supersedes.version }
          : null,
      };
    case 'author_rule':
      return {
        kind: 'author_rule',
        title: target.title.trim(),
        why: target.why.trim(),
        author: target.author.trim() || CORTEX_AUTHOR,
        briefKind: target.briefKind,
        rule: target.rule.trim(),
        example: target.example?.trim() || null,
      };
    case 'skill':
      return {
        kind: 'skill',
        title: target.title.trim(),
        why: target.why.trim(),
        name: target.name.trim(),
        description: target.description.trim(),
        body: target.body,
        agents: (target.agents ?? []).map((a) => a.trim()).filter(Boolean),
        updateSkillId: target.updateSkillId?.trim() || null,
      };
  }
}

export function learnProposalApprovalHash(target: LearnTarget): string {
  return createHash('sha256').update(JSON.stringify(canonicalLearnTarget(target)), 'utf8').digest('hex');
}

function validateSafeLearnTarget(raw: unknown): LearnTarget | null {
  const parsed = learnTargetSchema.safeParse(raw);
  if (!parsed.success) return null;
  const target = parsed.data;
  if (target.kind === 'skill') {
    const { frontmatter, body } = parseSkillFile(target.body);
    if ('hooks' in frontmatter || !body.trim()) return null;
  }
  return target;
}

/** Extracts at most one valid `orqestria-learn` block from a chat reply and strips the fence from `content`. */
export function extractLearnProposal(answer: string): { content: string; proposal: LearnProposal | null } {
  let proposal: LearnProposal | null = null;
  const fenceRe = new RegExp('```' + LEARN_FENCE + '[ \\t]*\\r?\\n([\\s\\S]*?)```', 'g');
  const content = answer.replace(fenceRe, (full, inner: string) => {
    if (proposal) return '';
    let json: unknown;
    try {
      json = JSON.parse(inner.trim());
    } catch {
      return full;
    }
    const target = validateSafeLearnTarget(json);
    if (!target) return '';
    proposal = {
      kind: 'learn',
      target,
      approvalHash: learnProposalApprovalHash(target),
      applied: false,
      dismissed: false,
      savedDocumentId: null,
      savedSkillId: null,
    };
    return '';
  });
  return { content: content.trim(), proposal };
}

/** Prompt rule teaching Agent Hub speakers when and how to offer an `orqestria-learn` card. */
export function learnProposalRule(): string {
  return [
    'Institutional memory (`orqestria-learn`): when the person states a standing project convention or correction ("from now on", "always/never in this module"), overrides a prior assumption, or asks to save a verified multi-step procedure as a reusable skill (including `/learn`), offer at most one `orqestria-learn` JSON block at the end of your reply so they can review and save it with one click. Never emit it for one-off task instructions or routine Q&A.',
    'Choose the matching target `kind`:',
    '- `"repo_rule"`: module or repository execution rule (`{"kind":"repo_rule","title":"Short title","why":"Reason","modulePath":"folder/subpath or root","rule":"Imperative rule","files":["optional/path.ext"],"replaceRuleId":null}`). Set `"replaceRuleId"` when updating an existing rule.',
    '- `"decision"`: settled project or domain decision (`{"kind":"decision","title":"Short title","why":"Reason","questionId":"kebab-slug","decisionClass":"direction","choice":"What was decided","supersedes":null}`). Set `"supersedes":{"decisionId":"...","version":1}` when replacing an assumption.',
    '- `"author_rule"`: brief-writing rule for specs/documents (`{"kind":"author_rule","title":"Short title","why":"Reason","author":"cortex","briefKind":"task_spec","rule":"Imperative brief rule","example":"Optional short case"}`).',
    '- `"skill"`: reusable multi-step procedure (`{"kind":"skill","title":"Short title","why":"Reason","name":"kebab-skill-name","description":"When to use and what it achieves","body":"# Title\\n\\nStep-by-step instructions...","agents":["OptionalTeammateName"],"updateSkillId":null}`). Never put secrets, tokens, or `hooks:` in a skill.',
    `Wrap the JSON object in \`\`\`${LEARN_FENCE} ... \`\`\`.`,
  ].join('\n');
}

/**
 * Snapshot of existing rules, active decisions, and project learned skills injected when the person
 * triggers `/learn` (`learnIntent: true`), so updates replace in place (`replaceRuleId`, `supersedes`,
 * `updateSkillId`) instead of creating contradictory duplicates.
 */
export function buildLearnIntentPrompt(
  deps: {
    knowledge?: KnowledgeStore;
    skills: SkillRegistry;
  },
  projectId: string,
): string {
  const sections: string[] = [
    'The person explicitly invoked `/learn` (institutional learning). Review the conversation and existing project memory below, and end your reply with one `orqestria-learn` block capturing the rule, decision, or reusable skill. Prefer updating an existing entry (`replaceRuleId`, `supersedes`, or `updateSkillId`) over creating a duplicate.',
  ];

  if (deps.knowledge) {
    const repo = readRepoLessons(deps.knowledge, projectId).record.rules;
    if (repo.length) {
      sections.push(
        data(
          'EXISTING MODULE & REPOSITORY RULES (use replaceRuleId to update one in place)',
          repo.map((r) => `- [${r.id}] (${r.modulePath}) ${r.rule}`).join('\n'),
        ),
      );
    }
    const decisions = deps.knowledge.decisions
      .list(projectId)
      .filter((d) => d.currentLifecycle === 'current' || d.currentLifecycle === 'proposed')
      .slice(0, 20);
    if (decisions.length) {
      sections.push(
        data(
          'EXISTING ACTIVE & PROPOSED DECISIONS (use supersedes {decisionId, version} when replacing one)',
          decisions
            .map((d) => `- [id=${d.id}, version=${d.version}, questionId=${d.questionId}, lifecycle=${d.currentLifecycle}, authority=${d.authority}] ${d.choice}`)
            .join('\n'),
        ),
      );
    }
  }

  const learnedSkills = deps.skills
    .list({ projectId })
    .filter((s) => s.origin === 'learned' || s.origin === 'manual')
    .slice(0, 30);
  if (learnedSkills.length) {
    sections.push(
      data(
        'EXISTING LEARNED & MANUAL SKILLS IN THIS PROJECT (use updateSkillId to update one in place)',
        learnedSkills.map((s) => `- [id=${s.id}, name=${s.name}] ${s.description}`).join('\n'),
      ),
    );
  }

  return sections.join('\n\n');
}

function resolveAuthorKey(agents: AgentRegistry, projectId: string, rawAuthor: string): { key: string; name: string } {
  const clean = rawAuthor.trim();
  if (!clean || clean.toLowerCase() === CORTEX_AUTHOR) return { key: CORTEX_AUTHOR, name: 'Cortex' };
  const team = agents.listForProject(projectId);
  const matched =
    team.find((a) => a.id === clean) ??
    team.find((a) => a.name.toLowerCase() === clean.toLowerCase());
  return matched ? { key: matched.id, name: matched.name } : { key: CORTEX_AUTHOR, name: 'Cortex' };
}

function upsertPersonAuthorRule(
  knowledge: KnowledgeStore,
  input: {
    projectId: string;
    authorKey: string;
    authorName: string;
    briefKind: BriefKind;
    rule: string;
    example?: string | null;
    locale?: Locale;
    actor: string;
  },
): string {
  const current = readLessons(knowledge, input.projectId, input.authorKey);
  const at = new Date().toISOString();
  const cleanRule = input.rule.replace(/\s+/g, ' ').trim();
  const norm = cleanRule.toLowerCase();
  const cleanExample = input.example?.trim() || undefined;
  let nextId = current.state.nextId || 1;
  const existing = current.state.rules.find((r) => r.kind === input.briefKind && r.text.trim().toLowerCase() === norm);

  let rules: LessonRule[];
  if (existing) {
    rules = current.state.rules.map((r) =>
      r.id === existing.id
        ? {
            ...r,
            text: cleanRule,
            ...(cleanExample ? { example: cleanExample } : {}),
            lastHitAt: at,
            byPerson: true,
          }
        : r,
    );
  } else {
    rules = [
      ...current.state.rules,
      {
        id: `L${nextId++}`,
        text: cleanRule,
        kind: input.briefKind,
        hits: 1,
        lastHitAt: at,
        ...(cleanExample ? { example: cleanExample } : {}),
        byPerson: true,
      },
    ];
  }

  const removedByPerson = current.state.removedByPerson.filter((removed) => removed !== norm);
  const written = writeLessons(knowledge, {
    projectId: input.projectId,
    author: input.authorKey,
    authorName: input.authorName,
    state: {
      ...current.state,
      rules,
      nextId,
      removedByPerson,
    },
    ...(input.locale ? { locale: input.locale } : {}),
    actor: input.actor,
  });
  return written.documentId;
}

/**
 * Verifies `approvalHash` against the effective `LearnTarget` (either the stored proposal's target
 * or the human-edited `targetOverride`) and persists it into the target store.
 */
export function applyLearnProposal(
  deps: {
    knowledge?: KnowledgeStore;
    skills: SkillRegistry;
    agents: AgentRegistry;
  },
  input: {
    projectId: string;
    conversationId: string;
    conversationTitle: string;
    proposal: LearnProposal;
    targetOverride?: unknown;
    scope?: 'project' | 'team';
    approvalHash: string;
    locale?: Locale;
    actor: string;
  },
): { proposal: LearnProposal; documentId: string | null; skillId: string | null } {
  const effectiveTarget =
    input.targetOverride !== undefined ? validateSafeLearnTarget(input.targetOverride) : input.proposal.target;
  if (!effectiveTarget) {
    if (
      input.targetOverride &&
      typeof input.targetOverride === 'object' &&
      (input.targetOverride as { kind?: unknown }).kind === 'skill' &&
      typeof (input.targetOverride as { body?: unknown }).body === 'string' &&
      'hooks' in parseSkillFile((input.targetOverride as { body: string }).body).frontmatter
    ) {
      throw new DomainError('validation_error', m.srv_lessons_skill_executable_forbidden());
    }
    const reason =
      input.targetOverride !== undefined
        ? learnTargetSchema.safeParse(input.targetOverride).error?.issues[0]?.message ?? 'target' // i18n-ignore: schema diagnostic token
        : 'target'; // i18n-ignore
    throw new DomainError('validation_error', m.srv_lessons_proposal_invalid({ reason }));
  }

  const expectedHash = learnProposalApprovalHash(effectiveTarget);
  if (expectedHash !== input.approvalHash) {
    throw new DomainError('version_conflict', m.srv_lessons_proposal_conflict());
  }

  let documentId: string | null = null;
  let skillId: string | null = null;
  const at = new Date().toISOString();

  switch (effectiveTarget.kind) {
    case 'repo_rule': {
      if (!deps.knowledge) throw new DomainError('conflict', m.srv_lessons_proposal_conflict());
      const current = readRepoLessons(deps.knowledge, input.projectId);
      const { record } = upsertPersonRepoRule(
        current.record,
        {
          modulePath: effectiveTarget.modulePath,
          rule: effectiveTarget.rule,
          files: effectiveTarget.files,
          replaceRuleId: effectiveTarget.replaceRuleId ?? null,
        },
        at,
      );
      const written = writeRepoLessons(deps.knowledge, {
        projectId: input.projectId,
        record,
        ...(input.locale ? { locale: input.locale } : {}),
        actor: input.actor,
      });
      documentId = written.documentId;
      break;
    }
    case 'decision': {
      if (!deps.knowledge) throw new DomainError('conflict', m.srv_lessons_proposal_conflict());
      const openHubDecisions = deps.knowledge.decisions
        .list(input.projectId)
        .filter((d) => d.workItemId === null && (d.currentLifecycle === 'current' || d.currentLifecycle === 'proposed'));
      const explicitSupersede = effectiveTarget.supersedes
        ? openHubDecisions.find(
            (d) =>
              d.id === effectiveTarget.supersedes!.decisionId &&
              d.version === effectiveTarget.supersedes!.version,
          )
        : undefined;
      const fallbackSameQuestion = !explicitSupersede
        ? openHubDecisions.find((d) => d.questionId === effectiveTarget.questionId)
        : undefined;
      const toReplace = explicitSupersede ?? fallbackSameQuestion;

      if (toReplace && toReplace.currentLifecycle === 'proposed') {
        deps.knowledge.decisions.withdraw(input.projectId, toReplace.id, toReplace.version, input.actor, true);
      }

      recordHubDecisions(deps.knowledge, {
        projectId: input.projectId,
        conversationId: input.conversationId,
        title: input.conversationTitle || 'Agent Hub',
        decidedBy: input.actor,
        fromPerson: true,
        decisions: [
          {
            questionId: effectiveTarget.questionId,
            class: effectiveTarget.decisionClass,
            basis: 'person',
            choice: effectiveTarget.choice,
            why: effectiveTarget.why,
            reversible: true,
            ...(toReplace && toReplace.currentLifecycle === 'current'
              ? { supersedes: { decisionId: toReplace.id, version: toReplace.version } }
              : {}),
          },
        ],
      });
      documentId = deps.knowledge.documentByKey(input.projectId, hubDecisionRecordKey(input.conversationId))?.id ?? null;
      break;
    }
    case 'author_rule': {
      if (!deps.knowledge) throw new DomainError('conflict', m.srv_lessons_proposal_conflict());
      const resolved = resolveAuthorKey(deps.agents, input.projectId, effectiveTarget.author);
      documentId = upsertPersonAuthorRule(deps.knowledge, {
        projectId: input.projectId,
        authorKey: resolved.key,
        authorName: resolved.name,
        briefKind: effectiveTarget.briefKind,
        rule: effectiveTarget.rule,
        example: effectiveTarget.example ?? null,
        ...(input.locale ? { locale: input.locale } : {}),
        actor: input.actor,
      });
      break;
    }
    case 'skill': {
      const allAgents = deps.agents.list();
      const agentIds = (effectiveTarget.agents ?? [])
        .map((ref) => {
          const clean = ref.trim();
          return (
            allAgents.find((a) => a.id === clean)?.id ??
            allAgents.find((a) => a.name.toLowerCase() === clean.toLowerCase())?.id ??
            null
          );
        })
        .filter((id): id is string => Boolean(id));
      const targetProjectId = input.scope === 'team' ? null : input.projectId;
      const saved = deps.skills.saveLearnedSkill(
        {
          projectId: targetProjectId,
          name: effectiveTarget.name,
          description: effectiveTarget.description,
          body: effectiveTarget.body,
          trust: 'trusted',
          agentIds,
          updateSkillId: effectiveTarget.updateSkillId ?? null,
        },
        input.actor,
      );
      if (targetProjectId === null) {
        deps.skills.activate(input.projectId, [saved.id], input.actor);
      }
      skillId = saved.id;
      break;
    }
  }

  const nextProposal: LearnProposal = {
    kind: 'learn',
    target: effectiveTarget,
    approvalHash: expectedHash,
    applied: true,
    dismissed: false,
    savedDocumentId: documentId,
    savedSkillId: skillId,
  };
  return { proposal: nextProposal, documentId, skillId };
}
