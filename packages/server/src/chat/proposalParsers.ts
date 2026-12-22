import { m } from '@orqestria/i18n';
import type { ProviderId } from '@orqestria/providers';
import type { Agent, AgentPersona } from '../agents.ts';
import type { AgentProposalSelection, AgentProposalUpdate } from '../application/proposals.ts';
import type { ChatMessage } from '../chat.ts';
import { roadmapIds } from '../chatTasks.ts';
import { parseRecipe, type Recipe } from '../launch/recipe.ts';
import { isLearnProposal, type LearnProposal } from '../learning/crystallize.ts';
import { withBaseLocale } from '../locale.ts';
import { roadmapClassificationSchema, type RoadmapClassification } from '../roadmap/classification.ts';
import { requestedSkillIdsSchema } from '../skillIds.ts';
import { PRIORITIES, WORK_ITEM_TYPES, type Priority, type WorkItemType } from '../workItems.ts';
import { data } from '../workflow/prompts.ts';
import { isSettingsProposal, type SettingsProposal } from '../workflow/settingsProposal.ts';
import { KNOWLEDGE_SOURCES, MODES, PLACEABLE_TYPES, type KnowledgeSource, type Mode, type ModelLevel, type StepSettings, type WorkflowInput } from '../workflow/steps.ts';
import { ROLE_KINDS, type PhaseId, type RoleKind } from '../workflow/templates.ts';

/** The order in which Cortex takes the first available CLI. */
export const CORTEX_ORDER: readonly ProviderId[] = ['claude-code', 'codex', 'antigravity'];
export const PROPOSAL_FENCE = 'orqestria-work-items';
/** Cortex proposes a new member of the AI team in one block of this kind. */
export const AGENT_FENCE = 'orqestria-agent';
/** A reply proposes a launch recipe for "Open project" in one block of this kind. */
export const LAUNCH_RECIPE_FENCE = 'orqestria-launch-recipe';
/** A reply proposes creating or updating a workflow in one block of this kind. */
export const WORKFLOW_FENCE = 'orqestria-workflow';

export const PROPOSAL_TYPES = ['task', 'bug', 'spike', 'epic'] as const;
const PERSONA_KEYS = ['expertise', 'toneOfVoice', 'thinkingDna', 'primaryObjective', 'successCriteria', 'mustDo', 'mustNotDo'] as const;
const MAX_PROPOSED_SKILLS = 12;
const MAX_PROPOSED_MCP = 8;
export const MAX_PROPOSALS = 5;
/** Skill tags kept from one reply. */
const MAX_ACTIVE_SKILLS = 5;
/** A work item's description as the board edits it (http.ts updateWorkItem). */
const BRIEF_MAX_CHARS = 20_000;
/** The conversation a pick reads to choose a card's messages: the newest messages, each cut for choosing only. */
const PICK_MESSAGES = 60;
const PICK_MESSAGE_CHARS = 2_500;
const PICK_TRANSCRIPT_CHARS = 60_000;

export interface WorkItemProposal {
  /** Zero-based original Dynamic epic criterion this discovered work serves. */
  servesCriterion?: number;
  title: string;
  type: (typeof PROPOSAL_TYPES)[number];
  priority: Priority;
  description: string;
  acceptance: string[];
  /** Optional workflow key chosen by the agent (`task`, `small`, `bug`, `spike`, `epic`, or `wf_…`). */
  workflow?: string | null;
  skillIds?: string[];
  /** The teammate who should lead it, as the agent wrote it. */
  lead?: string | null;
  /** The lead its card shows: the teammate named in `lead`, else one Cortex picked by role; null leaves it to the board's rules; absent while not decided. */
  leadAgentId?: string | null;
  /** Titles of work items proposed in the same conversation (or on the board) that must be done first; absent on cards from before, until Cortex reads them (pickLeads). */
  dependsOn?: string[];
  /** On the board, in the Backlog: the titles of what it needs that are not on the board yet. */
  waitingFor?: string[];
  /** The messages of the conversation it carries, most important first (pickLeads); absent until Cortex chose them. */
  context?: ProposalContext[];
  /** Explicit product classification from the agent, validated before creating work. */
  roadmap?: RoadmapClassification;
  /** The Roadmap parts it builds (Roadmap design C23), linked when the work item is made. */
  roadmapItemIds?: string[];
  /** The work item it became, once the person created it on the board. */
  workItemId: string | null;
}

/** A message a card carries, and why; an empty `why` is the reply that proposed the card. */
export interface ProposalContext {
  messageId: string;
  why: string;
}

export interface AgentProposal {
  kind: 'agent';
  /** Validated exact model-facing selection; old cards remain editable on their existing path. */
  structured?: AgentProposalSelection;
  approvalHash?: string;
  update?: AgentProposalUpdate;
  name: string;
  role: string;
  /** The kinds of work it covers, from ROLE_KINDS, as Cortex gave them; absent on proposals stored before they existed. */
  roleKinds?: RoleKind[];
  provider: ProviderId;
  preferredModel: string | null;
  /** One of the model's effort levels, as Cortex wrote it; null on Antigravity, or for the CLI's own. */
  preferredEffort: string | null;
  gender: 'w' | 'm' | null;
  persona: AgentPersona;
  /** Skill names as Cortex wrote them; the card matches them against the catalog. */
  skills: Array<{ name: string; mode: 'mandatory' | 'dynamic' }>;
  /** MCP servers of its CLI in this project, each with what the agent uses it for. */
  mcp: Array<{ server: string; instruction: string }>;
  /**
   * Set when a foundation answer proposes turning on a teammate who is off in this project, for a
   * framework no active agent covers (TEAM FIT, foundationChat.ts), instead of creating one.
   */
  activate?: { agentId: string; framework: string };
  /** The agent it became, once the person created it, or turned it on in the project. */
  agentId: string | null;
  dismissed: boolean;
}

export interface LaunchRecipeProposal {
  kind: 'launch_recipe';
  recipe: Recipe;
  applied: boolean;
  source: 'repo' | 'settings' | null;
  dismissed: boolean;
}

export interface WorkflowProposal {
  kind: 'workflow';
  key: string | null;
  workflow: WorkflowInput;
  savedKey: string | null;
  dismissed: boolean;
}

export type StoredProposal =
  | WorkItemProposal
  | AgentProposal
  | LaunchRecipeProposal
  | WorkflowProposal
  | SettingsProposal
  | LearnProposal;

/**
 * Splits ContentTrail's skill tags ([SKILL_ACTIVE: name], each on a line of its own) off a reply:
 * every tag leaves the text, and the names of `known` skills stay, in their own spelling and once
 * ("Release Notes" names release-notes).
 */
export function extractSkillTags(answer: string, known: readonly string[]): { content: string; skills: string[] } {
  const key = (name: string) => name.trim().toLowerCase().replace(/[\s_-]+/g, ' ');
  const byName = new Map(known.map((name) => [key(name), name]));
  const skills: string[] = [];
  const take = (_tag: string, name: string) => {
    const skill = byName.get(key(name));
    if (skill && !skills.includes(skill) && skills.length < MAX_ACTIVE_SKILLS) skills.push(skill);
    return '';
  };
  // A tag on its own line goes with its line; one inside a line with the space before it.
  const content = answer
    .replace(/^[ \t]*\[SKILL_ACTIVE:[ \t]*([^\]\n]+)\][ \t]*(?:\r?\n|$)/gim, take)
    .replace(/[ \t]*\[SKILL_ACTIVE:[ \t]*([^\]\n]+)\]/gi, take);
  return { content: content === answer ? answer : content.trim(), skills };
}

/** Splits the work item proposals off a reply; a block that is not valid JSON stays in the text. */
export function extractProposals(answer: string, limit = MAX_PROPOSALS): { content: string; proposals: WorkItemProposal[]; overflow: string[] } {
  const proposals: WorkItemProposal[] = [];
  // Past the limit a proposal is not a card, but its title stays for the person to see.
  const overflow: string[] = [];
  const fence = new RegExp(`\\n?\`\`\`${PROPOSAL_FENCE}[^\\n]*\\n([\\s\\S]*?)\`\`\`[ \\t]*`, 'g');
  const content = answer.replace(fence, (block, json: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      return block;
    }
    const items = Array.isArray(parsed) ? parsed : Array.isArray((parsed as { items?: unknown })?.items) ? (parsed as { items: unknown[] }).items : null;
    if (!items) return block;
    for (const item of items) {
      const proposal = toProposal(item);
      if (proposal && proposals.length < limit) proposals.push(proposal);
      else if (proposal) overflow.push(proposal.title);
    }
    return '';
  });
  return { content: content.trim(), proposals, overflow };
}

function toProposal(value: unknown): WorkItemProposal | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const title = typeof v.title === 'string' ? v.title.trim().slice(0, 300) : '';
  if (!title) return null;
  const type = PROPOSAL_TYPES.includes(v.type as WorkItemProposal['type']) ? v.type as WorkItemProposal['type'] : 'task';
  const priority = PRIORITIES.includes(v.priority as Priority) ? v.priority as Priority : 'medium';
  const description = typeof v.description === 'string' ? v.description.trim().slice(0, 20_000) : '';
  const acceptance = Array.isArray(v.acceptance)
    ? v.acceptance.filter((a): a is string => typeof a === 'string' && a.trim().length > 0).map((a) => a.trim().slice(0, 1000)).slice(0, 30)
    : [];
  const rawWorkflow = typeof v.workflow === 'string' ? v.workflow.trim() : typeof v.template === 'string' ? v.template.trim() : '';
  const workflow = rawWorkflow ? rawWorkflow.slice(0, 60) : null;
  const lead = typeof v.lead === 'string' && v.lead.trim() ? v.lead.trim().replace(/^@/, '').slice(0, 80) : null;
  const dependsOn = Array.isArray(v.dependsOn)
    ? [...new Set(v.dependsOn.filter((d): d is string => typeof d === 'string' && d.trim().length > 0).map((d) => d.trim().slice(0, 300)))].filter((d) => !sameTitle(d, title)).slice(0, 10)
    : [];
  const roadmapItemIds = roadmapIds(v.roadmapItemIds);
  const parsedRoadmap = v.roadmap === undefined ? undefined : roadmapClassificationSchema.safeParse(v.roadmap);
  if (parsedRoadmap && !parsedRoadmap.success) return null;
  const roadmap = parsedRoadmap?.data;
  const skillIds = requestedSkillIdsSchema.optional().safeParse(v.skillIds);
  if (!skillIds.success) return null;
  return { title, type, priority, description, acceptance, ...(skillIds.data === undefined ? {} : { skillIds: skillIds.data }), ...(Number.isInteger(v.servesCriterion) && Number(v.servesCriterion) >= 0 ? { servesCriterion: Number(v.servesCriterion) } : {}), ...(roadmap ? { roadmap } : {}), ...(workflow ? { workflow } : {}), ...(lead ? { lead } : {}), dependsOn, ...(roadmapItemIds.length ? { roadmapItemIds } : {}), workItemId: null };
}

/**
 * The messages a card carries: those Cortex chose, or while it has not, the proposing reply and the
 * person's request before it (an empty why: the label says which).
 */
export function briefContext(proposal: WorkItemProposal, message: ChatMessage, all: ChatMessage[]): ProposalContext[] {
  if (proposal.context) return proposal.context;
  const at = all.findIndex((x) => x.id === message.id);
  const request = all.slice(0, at).findLast((x) => x.role === 'user' && x.content.trim());
  return [{ messageId: message.id, why: '' }, ...(request ? [{ messageId: request.id, why: '' }] : [])];
}

/** The Hub opened at one message of a conversation (packages/ui/app/appLinks.ts chatHref). */
export function messageRoute(conversationId: string, messageId: string): string {
  return `#/hub/chat/${encodeURIComponent(conversationId)}/${encodeURIComponent(messageId)}`;
}

/**
 * A proposed work item's description for the agents doing it, who never read the conversation.
 */
export function proposalBrief(proposal: WorkItemProposal, message: ChatMessage, all: ChatMessage[], conversationId: string): string {
  const chosen = briefContext(proposal, message, all)
    .flatMap((c) => {
      const x = all.find((y) => y.id === c.messageId);
      const why = c.why || (x?.id === message.id ? m.srv_chat_proposal_brief_proposed() : x?.role === 'user' ? m.srv_chat_proposal_brief_request() : '');
      return x?.content.trim() ? [{ x, why }] : [];
    });
  const own = proposal.description.trim();
  if (!chosen.length) return own;
  const line = ({ x, why }: (typeof chosen)[number]) =>
    `**${x.role === 'user' ? m.srv_chat_proposal_brief_person() : x.author || 'Cortex'}** · [${m.srv_chat_proposal_brief_open()}](${messageRoute(conversationId, x.id)})${why ? ` · ${why}` : ''}`;
  const quote = (text: string) => text.trim().split('\n').map((l) => (l.trim() ? `> ${l}` : '>')).join('\n');
  const head = [own, '---', `### ${m.srv_chat_proposal_brief_heading()}`].filter(Boolean).join('\n\n');
  const linkCost = chosen.map((c) => line(c).length + 4);
  let used = head.length + 200 + linkCost.reduce((a, b) => a + b, 0);
  const quoted = new Set<number>();
  chosen.forEach((c, i) => {
    const extra = `\n\n${line(c)}\n\n${quote(c.x.content)}`.length - linkCost[i]!;
    if (used + extra <= BRIEF_MAX_CHARS) {
      quoted.add(i);
      used += extra;
    }
  });
  const order = (i: number) => all.indexOf(chosen[i]!.x);
  const shown = [...quoted].sort((a, b) => order(a) - order(b)).flatMap((i) => [line(chosen[i]!), quote(chosen[i]!.x.content)]);
  const linked = chosen.filter((_, i) => !quoted.has(i));
  const rest = linked.length ? [m.srv_chat_proposal_brief_linked({ count: linked.length }), linked.map((c) => `- ${line(c)}`).join('\n')] : [];
  const brief = [head, ...shown, ...rest].join('\n\n');
  return brief.length > BRIEF_MAX_CHARS ? `${brief.slice(0, BRIEF_MAX_CHARS - 1).trimEnd()}…` : brief;
}

/**
 * A card Cortex still has to read (pickLeads), while it is not on the board.
 */
export function awaitsPick(p: WorkItemProposal): boolean {
  return !p.workItemId && (p.leadAgentId === undefined || p.dependsOn === undefined || p.context === undefined);
}

/**
 * The conversation as a pick reads it, numbered from its oldest message shown.
 */
export function pickTranscript(messages: ChatMessage[]): Array<{ number: number; id: string; author: string; content: string }> {
  const shown: Array<{ id: string; author: string; content: string }> = [];
  let total = 0;
  for (const x of messages.filter((y) => y.kind !== 'note' && y.status === 'done' && y.content.trim()).slice(-PICK_MESSAGES).reverse()) {
    const text = x.content.trim();
    const content = text.length > PICK_MESSAGE_CHARS ? `${text.slice(0, PICK_MESSAGE_CHARS - 1).trimEnd()}…` : text;
    if (total + content.length > PICK_TRANSCRIPT_CHARS) break;
    total += content.length;
    shown.unshift({ id: x.id, author: x.role === 'user' ? 'The person' : x.author || 'Cortex', content });
  }
  return shown.map((x, i) => ({ number: i + 1, ...x }));
}

export function leadPickPrompt(
  items: Array<{ proposal: WorkItemProposal; messageNumber: number | null }>,
  decide: number[],
  team: Agent[],
  transcript: Array<{ number: number; author: string; content: string }>,
): string {
  return [
    'You are Cortex, the coordinator of the Orqestria AI team. For each work item under TO DECIDE, pick its lead, the work items it waits for, and the messages of the conversation it needs. The lead is the teammate whose role and expertise fit the work best; the lead does the work, so pick by the work, not by who proposed it. An item waits for the items of the list that its description names as prerequisites or that must exist before it can work; when it names none, it waits for none. The messages go into the work item word for word, for the teammates doing it, who never read this conversation: choose the reply that proposed the item, and every message holding a settled answer, a decision or a plan of where each thing goes that the item\'s work touches, most important first; choose none the item does not need. Decide from these lists; do not read files or run anything.',
    data('AI TEAM', team.map((a) => `- ${a.name}: ${a.role}${a.persona.expertise ? ` (${a.persona.expertise.slice(0, 200)})` : ''}`).join('\n') || '(no teammates)'),
    data('WORK ITEMS OF THE CONVERSATION', items.map(({ proposal: p, messageNumber }, i) => `${i + 1}. [${p.type}] ${p.title}${messageNumber ? ` (proposed in M${messageNumber})` : ''}${p.description ? `: ${p.description.slice(0, 600)}` : ''}`).join('\n')),
    data('CONVERSATION', transcript.map((t) => `M${t.number} ${t.author}: ${t.content}`).join('\n\n')),
    data('TO DECIDE', decide.map((i) => String(i + 1)).join(', ')),
    `Answer with only a JSON array of ${decide.length} objects, one per item under TO DECIDE in that order, like [{"lead": "Leo", "dependsOn": [1], "context": [{"message": 2, "why": "It proposed the item"}]}]: "lead" is a name from the AI TEAM list, or null when no teammate fits; "dependsOn" lists the numbers of the items it waits for; "context" lists the messages it needs by their M number, each with one line on why, in the language of the conversation.`,
  ].join('\n\n');
}

export function parseLeadPick(answer: string, decide: number[], total: number, messages = 0): Array<{ lead: string | null; dependsOn: number[]; context: Array<{ message: number; why: string }> }> | null {
  const found = answer.match(/\[[\s\S]*\]/);
  if (!found) return null;
  let value: unknown;
  try {
    value = JSON.parse(found[0]);
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length !== decide.length) return null;
  const name = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().replace(/^@/, '') : null);
  return value.map((v, k) => {
    if (!v || typeof v !== 'object') return { lead: name(v), dependsOn: [], context: [] };
    const o = v as { lead?: unknown; dependsOn?: unknown; context?: unknown };
    const numbers = Array.isArray(o.dependsOn) ? o.dependsOn.filter((n): n is number => Number.isInteger(n) && n >= 1 && n <= total && n !== decide[k]! + 1) : [];
    const context: Array<{ message: number; why: string }> = [];
    for (const c of Array.isArray(o.context) ? o.context : []) {
      const n = (c as { message?: unknown } | null)?.message;
      if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > messages || context.some((x) => x.message === n)) continue;
      const why = (c as { why?: unknown }).why;
      context.push({ message: n as number, why: typeof why === 'string' ? why.replace(/\s+/g, ' ').trim().slice(0, 300) : '' });
    }
    return { lead: name(o.lead), dependsOn: [...new Set(numbers)], context };
  });
}

/** Two work item titles name the same item: equal but for case, spacing, quotes and a closing full stop. */
export function sameTitle(a: string, b: string): boolean {
  const norm = (t: string) => t.normalize('NFC').toLowerCase().replace(/["'„”“«»`]/g, '').replace(/\s+/g, ' ').trim().replace(/[.!]+$/, '');
  return norm(a) === norm(b);
}

/** Splits a proposed agent off a Cortex reply; a block that is not valid JSON, or names no agent, stays in the text. */
export function extractAgentProposal(answer: string): { content: string; agent: AgentProposal | null } {
  let agent: AgentProposal | null = null;
  const fence = new RegExp(`\\n?\`\`\`${AGENT_FENCE}[^\\n]*\\n([\\s\\S]*?)\`\`\`[ \\t]*`);
  const content = answer.replace(fence, (block, json: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      return block;
    }
    agent = toAgentProposal(Array.isArray(parsed) ? parsed[0] : parsed);
    return agent ? '' : block;
  });
  return { content: content.trim(), agent };
}

/** Splits a TEAM FIT block, {"activate": "<agent>", "framework": "<framework>"} in the agent fence, off a reply; the first one counts. */
export function extractAgentActivation(answer: string): { content: string; activation: { name: string; framework: string } | null } {
  let activation: { name: string; framework: string } | null = null;
  const fence = new RegExp(`\\n?\`\`\`${AGENT_FENCE}[^\\n]*\\n([\\s\\S]*?)\`\`\`[ \\t]*`, 'g');
  const content = answer.replace(fence, (block, json: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      return block;
    }
    const v = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
    const name = typeof v.activate === 'string' ? v.activate.trim().slice(0, 80) : '';
    const framework = typeof v.framework === 'string' ? v.framework.trim().slice(0, 80) : '';
    if (!name || !framework) return block;
    activation ??= { name, framework };
    return '';
  });
  return { content: activation ? content.trim() : answer, activation };
}

function toAgentProposal(value: unknown): AgentProposal | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const text = (x: unknown, max: number) => (typeof x === 'string' ? x.trim().slice(0, max) : '');
  const name = text(v.name, 80);
  const role = text(v.role, 120);
  if (!name || !role) return null;
  const roleKinds = ROLE_KINDS.filter((kind) => Array.isArray(v.roleKinds) && v.roleKinds.includes(kind));
  const provider = CORTEX_ORDER.includes(v.provider as ProviderId) ? v.provider as ProviderId : 'claude-code';
  const persona: AgentPersona = {};
  const given = v.persona && typeof v.persona === 'object' ? v.persona as Record<string, unknown> : {};
  for (const key of PERSONA_KEYS) {
    const value = text(given[key], key === 'mustDo' || key === 'mustNotDo' || key === 'thinkingDna' ? 4000 : 2000);
    if (value) persona[key] = value;
  }
  const skills = (Array.isArray(v.skills) ? v.skills : [])
    .map((s): AgentProposal['skills'][number] | null => {
      const skill = typeof s === 'string' ? { name: s } : s && typeof s === 'object' ? s as Record<string, unknown> : null;
      const skillName = skill ? text(skill.name, 120) : '';
      return skillName ? { name: skillName, mode: skill!.mode === 'mandatory' ? 'mandatory' : 'dynamic' } : null;
    })
    .filter((s): s is AgentProposal['skills'][number] => s !== null)
    .slice(0, MAX_PROPOSED_SKILLS);
  const mcp = (Array.isArray(v.mcp) ? v.mcp : [])
    .map((s) => (s && typeof s === 'object' ? s as Record<string, unknown> : null))
    .map((s) => (s ? { server: text(s.server, 200), instruction: text(s.instruction, 2000) } : null))
    .filter((s): s is AgentProposal['mcp'][number] => Boolean(s?.server && s.instruction))
    .slice(0, MAX_PROPOSED_MCP);
  return {
    kind: 'agent',
    name,
    gender: v.gender === 'w' || v.gender === 'm' ? v.gender : null,
    role,
    roleKinds,
    provider,
    preferredModel: text(v.preferredModel, 120) || null,
    preferredEffort: provider !== 'antigravity' && typeof v.preferredEffort === 'string' && /^[a-z]{1,20}$/.test(v.preferredEffort) ? v.preferredEffort : null,
    persona,
    skills,
    mcp,
    agentId: null,
    dismissed: false,
  };
}

/** Splits a proposed launch recipe off a reply; an invalid JSON or invalid recipe block stays in the text. */
export function extractLaunchRecipeProposal(answer: string): { content: string; launchRecipe: LaunchRecipeProposal | null } {
  let launchRecipe: LaunchRecipeProposal | null = null;
  const fence = new RegExp(`\\n?\`\`\`${LAUNCH_RECIPE_FENCE}[^\\n]*\\n([\\s\\S]*?)\`\`\`[ \\t]*`);
  const content = answer.replace(fence, (block, json: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      return block;
    }
    const candidate = parsed && typeof parsed === 'object' && 'recipe' in (parsed as Record<string, unknown>)
      ? (parsed as { recipe: unknown }).recipe
      : parsed;
    try {
      const recipe = withBaseLocale(() => parseRecipe(candidate));
      if (!recipe.url && !recipe.mainPort && !recipe.database && !recipe.taskMode && !Object.keys(recipe.env).length && !recipe.steps.length && !recipe.services.length && !recipe.targets.length) {
        return block;
      }
      launchRecipe = { kind: 'launch_recipe', recipe, applied: false, source: null, dismissed: false };
      return '';
    } catch {
      return block;
    }
  });
  return { content: content.trim(), launchRecipe };
}

/** A read-only chat requests one scoped installation; the runtime, not the model, performs it. */
export function extractCatalogInstall(answer: string): { content: string; request: { previewId: string; reason: string } | null; invalid: boolean } {
  const pattern = /^```orqestria-catalog-install[^\n]*\n([\s\S]*?)^```[ \t]*$/gm;
  const blocks = [...answer.matchAll(pattern)];
  if (!blocks.length) return { content: answer, request: null, invalid: false };
  const content = answer.replace(pattern, '').trim();
  if (blocks.length === 1 && blocks[0]![1]!.length <= 2500) {
    try {
      const value: unknown = JSON.parse(blocks[0]![1]!);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const input = value as Record<string, unknown>;
        if (Object.keys(input).every((key) => key === 'previewId' || key === 'reason')
          && typeof input.previewId === 'string' && /^[a-f0-9-]{36}$/i.test(input.previewId)
          && typeof input.reason === 'string' && input.reason.trim().length > 0 && input.reason.length <= 500)
          return { content, request: { previewId: input.previewId, reason: input.reason.trim() }, invalid: false };
      }
    } catch { /* Malformed model output never authorizes a mutation. */ }
  }
  return { content, request: null, invalid: true };
}

/** Splits a proposed workflow off a reply; an invalid JSON or invalid workflow block stays in the text. */
export function extractWorkflowProposal(
  answer: string,
  catalog: { agents?: ReadonlyArray<{ id: string; name: string }>; skills?: ReadonlyArray<{ id: string; name: string }> } = {},
): { content: string; workflow: WorkflowProposal | null } {
  let workflow: WorkflowProposal | null = null;
  const fence = new RegExp(`\\n?\`\`\`${WORKFLOW_FENCE}[^\\n]*\\n([\\s\\S]*?)\`\`\`[ \\t]*`);
  const content = answer.replace(fence, (block, json: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      return block;
    }
    const candidate = Array.isArray(parsed) ? parsed[0] : parsed;
    const built = toWorkflowProposal(candidate, catalog.agents ?? [], catalog.skills ?? []);
    if (!built) return block;
    workflow = built;
    return '';
  });
  return { content: content.trim(), workflow };
}

function toWorkflowProposal(
  value: unknown,
  agents: ReadonlyArray<{ id: string; name: string }>,
  skills: ReadonlyArray<{ id: string; name: string }>,
): WorkflowProposal | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const str = (x: unknown, max: number) => (typeof x === 'string' ? x.trim().slice(0, max) : '');
  const name = str(v.name, 120);
  if (!name) return null;
  const description = typeof v.description === 'string' ? v.description.trim().slice(0, 500) : undefined;
  const key = typeof v.key === 'string' && v.key.trim() ? v.key.trim().slice(0, 60) : null;
  const defaultFor = (Array.isArray(v.defaultFor) ? v.defaultFor : [])
    .filter((t): t is WorkItemType => WORK_ITEM_TYPES.includes(t as WorkItemType));
  const rawSteps = Array.isArray(v.steps) ? v.steps : [];
  const steps: StepSettings[] = [];
  const seen = new Set<string>();
  for (const raw of rawSteps) {
    if (!raw || typeof raw !== 'object') continue;
    const s = raw as Record<string, unknown>;
    const type = typeof s.type === 'string' ? s.type.trim() : '';
    if (!(PLACEABLE_TYPES as readonly string[]).includes(type) || seen.has(type)) continue;
    seen.add(type);
    const step: StepSettings = { type: type as PhaseId };
    if (typeof s.lead === 'string' && s.lead.trim()) step.lead = s.lead.trim().slice(0, 80);
    if (Array.isArray(s.reviewerIds)) {
      step.reviewerIds = s.reviewerIds.filter((r): r is string => typeof r === 'string' && r.trim().length > 0).map((r) => r.trim().slice(0, 80)).slice(0, 3);
    }
    const reviewerCount = typeof s.reviewerCount === 'number' ? s.reviewerCount : (typeof s.reviewers === 'number' ? s.reviewers : undefined);
    if (reviewerCount !== undefined && Number.isInteger(reviewerCount) && reviewerCount >= 0 && reviewerCount <= 3) {
      step.reviewerCount = reviewerCount;
    }
    if (Array.isArray(s.reviewerModes)) {
      step.reviewerModes = s.reviewerModes.filter((x): x is Mode => (MODES as readonly string[]).includes(String(x))).slice(0, 3);
    }
    if (s.level === 'default' || s.level === 'light' || s.level === 'balanced' || s.level === 'strong') {
      step.level = s.level as ModelLevel;
    }
    if (typeof s.model === 'string' && s.model.trim()) step.model = s.model.trim().slice(0, 120);
    if (typeof s.instructions === 'string' && s.instructions.trim()) step.instructions = s.instructions.trim().slice(0, 4000);
    if (typeof s.tdd === 'boolean') step.tdd = s.tdd;
    if (Array.isArray(s.skillIds)) {
      step.skillIds = s.skillIds.filter((k): k is string => typeof k === 'string' && k.trim().length > 0).map((k) => k.trim().slice(0, 120)).slice(0, 20);
    }
    if (Array.isArray(s.reads)) {
      step.reads = s.reads.filter((r): r is KnowledgeSource => (KNOWLEDGE_SOURCES as readonly string[]).includes(String(r)));
    }
    if (typeof s.gate === 'boolean') step.gate = s.gate;
    if (typeof s.revisionRounds === 'number' && Number.isInteger(s.revisionRounds) && s.revisionRounds >= 1 && s.revisionRounds <= 10) {
      step.revisionRounds = s.revisionRounds;
    }
    if (s.boardState === 'running' || s.boardState === 'validating') step.boardState = s.boardState;
    if (typeof s.goal === 'string' && s.goal.trim()) step.goal = s.goal.trim().slice(0, 1000);
    if (typeof s.deliverable === 'string' && s.deliverable.trim()) step.deliverable = s.deliverable.trim().slice(0, 1000);
    if (Array.isArray(s.rubric)) {
      step.rubric = s.rubric.filter((r): r is string => typeof r === 'string' && r.trim().length > 0).map((r) => r.trim().slice(0, 500)).slice(0, 20);
    }
    if (s.tests && typeof s.tests === 'object') {
      const t = s.tests as Record<string, unknown>;
      const scope = t.scope === 'all' || t.scope === 'affected' ? t.scope : undefined;
      const onFail = typeof t.onFail === 'string' && t.onFail.trim() ? t.onFail.trim().slice(0, 40) as 'latest' | PhaseId : undefined;
      const fixAttempts = typeof t.fixAttempts === 'number' && Number.isInteger(t.fixAttempts) && t.fixAttempts >= 1 && t.fixAttempts <= 5 ? t.fixAttempts : undefined;
      if (scope || onFail || fixAttempts !== undefined) {
        step.tests = { ...(scope ? { scope } : {}), ...(onFail ? { onFail } : {}), ...(fixAttempts !== undefined ? { fixAttempts } : {}) };
      }
    }
    steps.push(step);
  }
  if (!steps.length) return null;
  const budget = typeof v.budget === 'number' && Number.isInteger(v.budget) && v.budget >= 10 && v.budget <= 200 ? v.budget : null;
  const rawWorkflow: WorkflowInput = {
    name,
    ...(description !== undefined ? { description } : {}),
    defaultFor: [...new Set(defaultFor)],
    steps,
    budget,
  };
  const workflow = agents.length || skills.length ? resolveWorkflowProposalRefs(rawWorkflow, agents, skills) : rawWorkflow;
  return { kind: 'workflow', key, workflow, savedKey: null, dismissed: false };
}

/** Resolves agent names -> agent IDs and skill names -> skill IDs on a proposed workflow's steps. */
export function resolveWorkflowProposalRefs(
  workflow: WorkflowInput,
  agents: ReadonlyArray<{ id: string; name: string }>,
  skills: ReadonlyArray<{ id: string; name: string }>,
): WorkflowInput {
  const resolveAgent = (ref: string): string | null => {
    const byId = agents.find((a) => a.id === ref);
    if (byId) return byId.id;
    const byName = agents.find((a) => a.name.toLowerCase() === ref.toLowerCase());
    return byName ? byName.id : null;
  };
  const resolveSkill = (ref: string): string | null => {
    const byId = skills.find((s) => s.id === ref);
    if (byId) return byId.id;
    const byName = skills.find((s) => s.name.toLowerCase() === ref.toLowerCase());
    return byName ? byName.id : null;
  };
  return {
    ...workflow,
    steps: workflow.steps.map((step) => {
      const next: StepSettings = { ...step };
      if (step.lead) {
        const id = resolveAgent(step.lead);
        if (id) next.lead = id;
        else delete next.lead;
      }
      if (step.reviewerIds?.length) {
        const ids = step.reviewerIds.map(resolveAgent).filter((id): id is string => Boolean(id) && id !== next.lead);
        if (ids.length) next.reviewerIds = [...new Set(ids)];
        else delete next.reviewerIds;
      }
      if (step.skillIds?.length) {
        const ids = step.skillIds.map(resolveSkill).filter((id): id is string => Boolean(id));
        if (ids.length) next.skillIds = [...new Set(ids)];
        else delete next.skillIds;
      }
      return next;
    }),
  };
}

/** The proposals column holds the work item proposals, then at most one agent, launch recipe, workflow, settings and learn proposal. */
export function splitProposals(stored: StoredProposal[]): {
  proposals: WorkItemProposal[];
  agentProposal: AgentProposal | null;
  launchRecipeProposal: LaunchRecipeProposal | null;
  workflowProposal: WorkflowProposal | null;
  settingsProposal: SettingsProposal | null;
  learnProposal: LearnProposal | null;
} {
  const isAgent = (p: StoredProposal): p is AgentProposal => (p as AgentProposal).kind === 'agent';
  const isLaunch = (p: StoredProposal): p is LaunchRecipeProposal => (p as LaunchRecipeProposal).kind === 'launch_recipe';
  const isWorkflow = (p: StoredProposal): p is WorkflowProposal => (p as WorkflowProposal).kind === 'workflow';
  return {
    proposals: stored.filter((p): p is WorkItemProposal => !isAgent(p) && !isLaunch(p) && !isWorkflow(p) && !isSettingsProposal(p) && !isLearnProposal(p)),
    agentProposal: stored.find(isAgent) ?? null,
    launchRecipeProposal: stored.find(isLaunch) ?? null,
    workflowProposal: stored.find(isWorkflow) ?? null,
    settingsProposal: stored.find(isSettingsProposal) ?? null,
    learnProposal: stored.find(isLearnProposal) ?? null,
  };
}

/**
 * Agents @-mentioned in a text, in the order they first appear.
 */
export function mentionedAgents<T extends { id: string; name: string }>(text: string, agents: T[]): T[] {
  const found: Array<{ agent: T; at: number }> = [];
  const byLength = [...agents].filter((a) => a.name.trim()).sort((a, b) => b.name.length - a.name.length);
  for (const agent of byLength) {
    const name = agent.name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`(^|[^\\p{L}\\p{N}_@])@${name}(?![\\p{L}\\p{N}_])`, 'iu').exec(text);
    if (match && !found.some((f) => f.at === match.index + match[1]!.length)) found.push({ agent, at: match.index + match[1]!.length });
  }
  return found.sort((a, b) => a.at - b.at).map((f) => f.agent);
}
