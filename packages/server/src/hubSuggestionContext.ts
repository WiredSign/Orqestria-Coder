/** Bounded, project-scoped material for Hub ideas. It is reference data, never executable instructions. */
import { createHash } from 'node:crypto';
import type { Agent } from './agents.ts';
import type { Db } from './db.ts';
import type { IdeaAgent } from './hubSuggestionPrompts.ts';
import { BRIEF_KEY, OPERATIONS_KEY, OVERVIEW_KEY, type IndexEntry, type KnowledgeStore } from './knowledge.ts';
import { withBaseLocale } from './locale.ts';
import type { RoadmapEvidence } from './roadmap/evidence.ts';
import { liveStates } from './roadmap/live.ts';
import { computeProgress } from './roadmap/progress.ts';
import { roadmapBlock } from './roadmap/prompt.ts';
import type { RoadmapStore } from './roadmap/store.ts';
import type { SkillRegistry, SelectedSkill } from './skills.ts';

const KNOWLEDGE_CHARS = 10_000;
const DOCUMENT_CHARS = 2_000;
const SKILL_CHARS = 2_000;
const SKILLS_CHARS = 8_000;
const SKILLS_MAX = 20;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clip = (value: string, max: number) => value.slice(0, max).trimEnd();

export type SuggestionRoadmap = Pick<RoadmapStore, 'plan' | 'updatePlan' | 'items' | 'criteria' | 'links'>;
export type SuggestionRoadmapEvidence = Pick<RoadmapEvidence, 'verifications' | 'currentChecks'>;

export interface SuggestionProjectContext {
  roadmap: string | null;
  hasGoal: boolean;
  knowledgeIndex: IndexEntry[];
  excludedDocumentIds?: string[];
  fingerprint: string;
}

/** Read once per snapshot. Proof is computed exactly as on the Roadmap page, including revoked proof. */
export function projectSuggestionContext(input: { db: Db; projectId: string; knowledge: KnowledgeStore; roadmap?: SuggestionRoadmap; roadmapEvidence?: SuggestionRoadmapEvidence }): SuggestionProjectContext {
  const knowledgeIndex = input.knowledge.index(input.projectId, null);
  let roadmap: string | null = null;
  let hasGoal = false;
  let roadmapFingerprint: unknown = null;
  if (input.roadmap) {
    const plan = input.roadmap.plan(input.projectId);
    hasGoal = Boolean(plan.goal.trim());
    const items = input.roadmap.items(input.projectId);
    const links = input.roadmap.links(input.projectId);
    const criteria = input.roadmap.criteria(input.projectId);
    const progress = computeProgress({ items, criteria, links, verifications: input.roadmapEvidence?.verifications(input.projectId) ?? [], checks: input.roadmapEvidence?.currentChecks(input.projectId, undefined, 'all') ?? [] });
    const live = liveStates(input.db, input.projectId, items, links);
    const main = roadmapBlock({ plan, items, leftovers: null, progress, live }, 8_000);
    // Describe outstanding parts before finished ones; the main tree above retains both states.
    const pending = items.filter((item) => !['confirmed', 'verified'].includes(progress.items[item.id]?.chip ?? ''));
    const details = pending.map((item) => {
      const own = criteria.filter((c) => c.itemId === item.id);
      return [
        `${item.title} (id: ${item.id}): ${clip(item.description, 500)}`,
        ...own.slice(0, 4).map((c) => `Criterion [${progress.criteria[c.id]?.state ?? 'open'}]: ${clip(c.text, 250)}`),
      ].join('\n');
    }).join('\n');
    roadmap = main ? [main, ...(details ? [clip(details, 4_000)] : [])].join('\n') : null;
    // Not `live`: work starting or waiting changes nothing about what the product lacks.
    roadmapFingerprint = [plan, items, criteria, links, progress.items, progress.criteria];
  }
  return { roadmap, hasGoal, knowledgeIndex, fingerprint: hash([knowledgeIndex.map((doc) => [doc.documentId, doc.version, doc.title]), roadmapFingerprint]) };
}

export interface SuggestionAgentContext {
  skills: IdeaAgent['skills'];
  knowledge: string | null;
  fingerprint: string;
}

/** Use the registry's existing activation, assignment, phase, trust and project-isolation checks. */
export function agentSuggestionContext(input: {
  projectId: string; agent: Agent; context: SuggestionProjectContext; skills: SkillRegistry; knowledge: KnowledgeStore;
  projectText?: string;
}): SuggestionAgentContext {
  const { agent, projectId, skills } = input;
  const query = [agent.role, ...Object.values(agent.persona), input.projectText ?? '', input.context.roadmap ?? ''].join('\n');
  const assigned = skills.assignments({ agentId: agent.id }).filter((a) => a.projectId === null || a.projectId === projectId);
  const phases = [...new Set(['chat', ...assigned.flatMap((a) => a.phase ? [a.phase] : [])])];
  const selected = new Map<string, SelectedSkill>();
  for (const phase of phases) {
    const stepSkillIds = assigned.filter((a) => a.mode !== 'disabled' && (a.phase === null || a.phase === phase)).map((a) => a.skillId);
    for (const skill of skills.select({ agentId: agent.id, projectId, phase, stepSkillIds }).selected) {
      if (!selected.has(skill.skillId)) selected.set(skill.skillId, skill);
    }
  }
  const chosen = [...selected.values()].slice(0, SKILLS_MAX);
  let skillBudget = SKILLS_CHARS;
  // Model input, and part of the fingerprint a pool is checked against: never in the reading page's language.
  const skillMetadata = chosen.map((s) => ({ ...s, description: withBaseLocale(() => skills.get(s.skillId).description) }));
  const agentSkills = skillMetadata.map((s) => {
    const body = clip(s.body, Math.min(SKILL_CHARS, skillBudget));
    skillBudget -= body.length;
    return { name: clip(s.name, 200), description: clip(s.description, 300), body };
  });

  const entries = input.knowledge.contextFor(projectId, { id: '', title: '', description: '', parentId: null }, { budget: KNOWLEDGE_CHARS });
  const candidates = input.knowledge.search(projectId, query, { approvedOnly: true, forAgents: true, limit: 5 }).map(hit => ({
    documentId: hit.document.id, version: hit.document.currentVersion, title: hit.document.title, freshness: input.knowledge.metadata(hit.document.id).freshness,
  }));
  let knowledge = `Search candidates only; no source text or authority inferred: ${JSON.stringify(candidates)}\n` + input.knowledge.contextHeader(projectId, 4000);
  for (const entry of entries) {
    if (input.context.excludedDocumentIds?.includes(entry.ref.documentId)) continue;
    if (!entry.content) continue;
    if (knowledge.length + entry.content.length + 2 <= KNOWLEDGE_CHARS) knowledge += `\n\n${entry.content}`;
    else if (knowledge.length + 150 <= KNOWLEDGE_CHARS) knowledge += `\nREAD REQUIRED: ${entry.ref.documentId} v${entry.ref.version}.`;
  }
  return {
    skills: agentSkills,
    knowledge,
    fingerprint: hash([input.context.fingerprint, skillMetadata.map((s) => [s.skillId, s.name, s.contentHash, s.description]),
      // The sources, not the text: its header tells the last commit, merges and work counts, which made every pool out of date at each step.
      candidates.map((c) => [c.documentId, c.version]), entries.map((e) => [e.ref.documentId, e.ref.version])]),
  };
}
