/**
 * The development log: a Knowledge Base document Orqestria writes when a work item is integrated
 * (integration.ts, a `completed` integration; Task Manager and Agent Hub merges alike). Its top is
 * for people: where and when it was integrated, what it was for, what was done, who worked on it
 * with what tokens, and links into the app. Below "For agents": the changed files, the decisions,
 * the commits and the tests.
 *
 * Assembled from what Orqestria already has, deterministically: no model runs for it. Tokens and
 * costs are the CLIs' reports as GitAttribution sums them (the Git page card's figures), with how
 * many runs reported; nothing is estimated. The text is English, like every document agents read
 * (it is model input); titles, descriptions and summaries people and agents wrote stay as written.
 *
 * Canonical key `devlog:<workItemId>`: integrating the item again writes a new revision of the
 * same document, and once a person edited it, the new text is a pending proposal (KnowledgeStore).
 */
import type { Db } from './db.ts';
import type { DevelopmentCard, GitAttribution, TokenTotals } from './gitAttribution.ts';
import { diffStat, readRange, type FileStat, type LogCommit } from './gitLog.ts';
import type { Integration } from './integration.ts';
import { DEVLOG_AGENTS_HEADING, type KnowledgeStore, type WriteResult } from './knowledge.ts';
import { recordIntegrationRepoLessons } from './learning/repoLessons.ts';
import type { ProjectRegistry } from './projects.ts';
import { PHASES, type PhaseId } from './workflow/templates.ts';
import type { WorkItemStore } from './workItems.ts';

export interface DevelopmentLogDeps {
  db: Db;
  knowledge: KnowledgeStore;
  projects: ProjectRegistry;
  workItems: WorkItemStore;
  attribution: GitAttribution;
}

/** What the integration knew that the log reports: the test command it ran on the merge, if any. */
export interface DevelopmentLogInput {
  testCommand: string[] | null;
  actor: string;
}

/** Everything the log says, read before it is written (`devlogMarkdown`). */
export interface DevelopmentLogFacts {
  workItem: { id: string; title: string; description: string };
  integration: Pick<Integration, 'targetBranch' | 'baseSha' | 'branchSha' | 'mergeSha' | 'createdAt'>;
  /** Where the development's range starts: the base of its first completed integration into the branch. */
  since: string;
  /** The lead's summary of each change phase that completed, in order. */
  done: Array<{ phase: string; summary: string }>;
  card: Pick<DevelopmentCard, 'byAgent' | 'tokens' | 'chat' | 'chatTokens' | 'chatShared'>;
  files: FileStat[];
  /** git's output went past its bound: the list ends early. */
  filesTruncated: boolean;
  decisions: Array<{ documentId: string; title: string; docType: string }>;
  commits: Array<{ commit: LogCommit; kind: 'checkpoint' | 'merge' | 'manual' | 'foreign'; agent: string | null; tokens: TokenTotals | null }>;
  /** More commits than `MAX_COMMITS`: only the newest are listed. */
  commitsMore: boolean;
  testCommand: string[] | null;
}

/** The app's routes the Knowledge Base renderer links (packages/ui/app/appLinks.ts and gitLinks.ts). */
const href = {
  task: (id: string) => `#/board/item/${encodeURIComponent(id)}`,
  chat: (id: string) => `#/hub/chat/${encodeURIComponent(id)}`,
  development: (id: string) => `#/git/item/${encodeURIComponent(id)}`,
  commit: (sha: string) => `#/git/commit/${encodeURIComponent(sha)}`,
  document: (id: string) => `#/knowledge/doc/${encodeURIComponent(id)}`,
};

const CLI: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };
const DECISION_TYPES: Record<string, string> = { architecture: 'design', adr: 'ADR', ux: 'UX notes' };
/** A summary of what a phase did is cut at about this many characters. */
const SUMMARY_CHARS = 500;
const MAX_FILES = 100;
const MAX_COMMITS = 100;

export class DevelopmentLog {
  private readonly d: DevelopmentLogDeps;

  constructor(deps: DevelopmentLogDeps) {
    this.d = deps;
  }

  /** Writes the log of a completed integration. Throws on failure; the integration decides what that means. */
  async write(integration: Integration, input: DevelopmentLogInput): Promise<WriteResult> {
    const item = this.d.workItems.get(integration.workItemId);
    const project = this.d.projects.get(integration.projectId);
    const card = this.d.attribution.card(item.id);
    // The whole development, also when it is integrated again: the later integrations' base holds
    // the first merge, so the range starts where the branch left the first one's base.
    const since = this.firstBase(integration);
    const { files, truncated } = await diffStat(project.repoPath, since, integration.branchSha);
    const range = await readRange(project.repoPath, since, integration.branchSha, MAX_COMMITS);
    const attributed = this.d.attribution.commits(project.id, range.commits);
    const facts: DevelopmentLogFacts = {
      workItem: { id: item.id, title: item.title, description: item.description },
      integration,
      since,
      done: this.phaseSummaries(item.id),
      card,
      files,
      filesTruncated: truncated,
      decisions: this.decisions(project.id, item.id, item.parentId),
      // Oldest first: a log reads in the order the work was done.
      commits: range.commits.toReversed().map((commit) => {
        const attribution = attributed[commit.sha];
        const kind = attribution?.kind ?? 'manual';
        const lead = attribution?.executions.find((e) => e.role === 'lead') ?? attribution?.executions[0];
        return { commit, kind, agent: kind === 'manual' ? commit.author : lead?.agent.name ?? null, tokens: attribution?.tokens ?? null };
      }),
      commitsMore: range.hasMore,
      testCommand: input.testCommand,
    };
    const lead = card.byAgent.find((entry) => entry.role === 'lead')?.agent.id ?? null;
    recordIntegrationRepoLessons(this.d.knowledge, {
      projectId: project.id,
      workItemId: item.id,
      commitSha: integration.mergeSha ?? integration.branchSha,
      files: files.map((f) => f.path),
      actor: input.actor,
    });
    return this.d.knowledge.writeRevision({
      projectId: project.id,
      canonicalKey: `devlog:${item.id}`,
      docType: 'devlog',
      title: `Development log: ${flatten(item.title)}`,
      content: devlogMarkdown(facts),
      provenance: {
        source: 'integration', integrationId: integration.id, workItemId: item.id, commitSha: integration.mergeSha, targetBranch: integration.targetBranch, leadAgentId: lead,
      },
      actor: input.actor,
      workItemId: item.id,
    });
  }

  /**
   * The base of the item's first completed integration into the same branch (this one when it is
   * the first): where the development's range starts.
   */
  private firstBase(integration: Integration): string {
    const row = this.d.db.prepare(`
      SELECT base_sha AS baseSha FROM integrations
      WHERE work_item_id = ? AND project_id = ? AND target_branch = ? AND state = 'completed'
      ORDER BY created_at, rowid LIMIT 1
    `).get(integration.workItemId, integration.projectId, integration.targetBranch) as { baseSha: string } | undefined;
    return row?.baseSha ?? integration.baseSha;
  }

  /** The lead's answer of every completed attempt of a change phase of the item's runs, in order. */
  private phaseSummaries(workItemId: string): DevelopmentLogFacts['done'] {
    const rows = this.d.db.prepare(`
      SELECT pa.phase, (
        SELECT e.answer FROM executions e WHERE e.attempt_id = pa.id AND e.role = 'lead' AND e.state = 'succeeded' ORDER BY e.started_at DESC, e.rowid DESC LIMIT 1
      ) AS answer
      FROM phase_attempts pa JOIN runs r ON r.id = pa.run_id
      WHERE r.work_item_id = ? AND pa.state = 'complete'
      ORDER BY pa.created_at, pa.rowid
    `).all(workItemId) as Array<{ phase: string; answer: string | null }>;
    return rows.flatMap((row) => {
      const phase = Object.hasOwn(PHASES, row.phase) ? PHASES[row.phase as PhaseId] : null;
      const summary = row.answer ? excerpt(row.answer, SUMMARY_CHARS) : '';
      return phase?.kind === 'change' && summary ? [{ phase: phase.title, summary }] : [];
    });
  }

  /** The item's (and its parent's) approved design, ADR and UX documents, oldest first. */
  private decisions(projectId: string, workItemId: string, parentId: string | null): DevelopmentLogFacts['decisions'] {
    return this.d.db.prepare(`
      SELECT id AS documentId, title, doc_type AS docType FROM knowledge_documents
      WHERE project_id = ? AND work_item_id IN (?, ?) AND doc_type IN ('architecture', 'adr', 'ux') AND status = 'approved'
      ORDER BY CASE doc_type WHEN 'architecture' THEN 0 WHEN 'adr' THEN 1 ELSE 2 END, created_at, rowid
    `).all(projectId, workItemId, parentId) as DevelopmentLogFacts['decisions'];
  }
}

// ---------------------------------------------------------------- the markdown

/** The log's text. Pure: the same facts always give the same text. */
export function devlogMarkdown(facts: DevelopmentLogFacts): string {
  const { workItem, integration, card } = facts;
  const out: string[] = [];
  const merge = integration.mergeSha ?? integration.branchSha;
  const when = integration.createdAt;
  out.push(
    `# Development log: ${flatten(workItem.title)}`,
    '',
    `Integrated into ${code(integration.targetBranch)} on ${when.slice(0, 10)} at ${when.slice(11, 16)} UTC, merge commit ${commitLink(merge)}.`,
    '',
    '## Integration outcome',
    '',
    'The changes below were integrated locally. This record does not establish push, deployment or active software.',
    '',
    '### Original requested goal (historical)',
    '',
    paragraph(firstParagraph(workItem.description)) || 'No description.',
    '',
    '### What was done',
    '',
    ...(facts.done.length ? facts.done.map((d) => `- **${d.phase}:** ${d.summary}`) : ['No change phase left a summary.']),
    '',
    '## Who worked on it',
    '',
    ...people(card),
    '',
    '## Links',
    '',
    `- Task: [${inline(workItem.title)}](${href.task(workItem.id)})`,
    ...(card.chat ? [`- Conversation: [${inline(card.chat.title)}](${href.chat(card.chat.conversationId)})`] : []),
    `- Development on the Git page: [${inline(workItem.title)}](${href.development(workItem.id)})`,
    '',
    DEVLOG_AGENTS_HEADING,
    '',
    '### Changed files',
    '',
    ...changedFiles(facts),
    '',
    '### Decisions',
    '',
    ...(facts.decisions.length
      ? facts.decisions.map((d) => `- [${inline(d.title)}](${href.document(d.documentId)}) (${DECISION_TYPES[d.docType] ?? d.docType})`)
      : ['No ADR or design documents.']),
    '',
    '### Commits',
    '',
    ...(facts.commits.length ? facts.commits.map(commitLine) : ['No commits.']),
    ...(facts.commitsMore ? ['', `Only the newest ${MAX_COMMITS} commits are listed; the Git page has all of them.`] : []),
    '',
    '### Tests',
    '',
    facts.testCommand
      ? `${code(facts.testCommand.join(' '))} passed on the merge result at integration.`
      : 'No tests ran at integration: the project has no automated tests that run here.',
  );
  return `${out.join('\n')}\n`;
}

/**
 * The agents table: one row per agent, role, CLI and model as on the Git page card, the planning in
 * chat when the conversation's replies are known, and the card's total (which counts the chat).
 */
function people(card: DevelopmentLogFacts['card']): string[] {
  const rows: Array<{ cells: string[]; tokens: TokenTotals }> = card.byAgent.map((entry) => ({
    cells: [inline(entry.agent.name), entry.role, CLI[entry.provider] ?? inline(entry.provider), inline(entry.model ?? 'default')],
    tokens: entry.tokens,
  }));
  if (card.chatTokens) rows.push({ cells: [card.chatShared ? 'Planning in chat (shared)' : 'Planning in chat', '', '', ''], tokens: card.chatTokens });
  if (!rows.length) return ['No agent ran for it.'];
  rows.push({ cells: ['**Total**', '', '', ''], tokens: card.tokens });
  const withCost = rows.some((row) => row.tokens.costReported > 0);
  const head = ['Agent', 'Role', 'CLI', 'Model', 'Runs', 'Tokens in', 'Tokens out', ...(withCost ? ['Cost'] : [])];
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`;
  const table = [
    line(head),
    line(head.map(() => '---')).replaceAll(' ', ''),
    ...rows.map(({ cells, tokens }) => line([
      ...cells,
      runs(tokens),
      tokens.inputReported ? String(tokens.inputTokens) : 'n/a',
      tokens.outputReported ? String(tokens.outputTokens) : 'n/a',
      ...(withCost ? [cost(tokens)] : []),
    ])),
  ];
  return [
    ...table,
    '',
    'Tokens and costs as the CLIs reported them; n/a where no run reported one. Cache tokens are left out: the CLIs count them differently.',
    ...(card.chatTokens && card.chatShared ? ['', 'The planning in chat is shared: its conversation planned more than one development, and the log of each counts it.'] : []),
  ];
}

/** "6", or "6 (4 reported)" when some runs reported nothing. */
function runs(tokens: TokenTotals): string {
  if (tokens.reported === tokens.runs) return String(tokens.runs);
  return `${tokens.runs} (${tokens.reported ? `${tokens.reported} reported` : 'none reported'})`;
}

/** The reported cost, saying of how many runs when not all reported one; n/a when none did. */
function cost(tokens: TokenTotals): string {
  if (!tokens.costReported) return 'n/a';
  const usd = dollars(tokens.costUsd);
  return tokens.costReported < tokens.runs ? `${usd} (${tokens.costReported} of ${tokens.runs} runs)` : usd;
}

/** US dollars as the Git page shows them: two decimals, up to four under a dollar. */
function dollars(usd: number): string {
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  return `$${usd.toFixed(4).replace(/(\.\d\d\d?)0+$/, '$1').replace(/(\.\d\d)0$/, '$1')}`;
}

/** The development's own changes, grouped by top folder, each file with its line counts. */
function changedFiles(facts: DevelopmentLogFacts): string[] {
  const { files, integration } = facts;
  const range = code(`${facts.since.slice(0, 7)}...${integration.branchSha.slice(0, 7)}`);
  if (!files.length) return [`No file changed (${range}).`];
  const sum = (list: FileStat[], key: 'added' | 'deleted') => list.reduce((total, f) => total + (f[key] ?? 0), 0);
  const out = [`${count(files.length, 'file')} changed, +${sum(files, 'added')} −${sum(files, 'deleted')} (${range}).`];
  const groups = new Map<string, FileStat[]>();
  for (const file of files.slice(0, MAX_FILES)) {
    const slash = file.path.indexOf('/');
    const group = slash > 0 ? `${file.path.slice(0, slash)}/` : '';
    groups.set(group, [...(groups.get(group) ?? []), file]);
  }
  const names = [...groups.keys()].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b, 'en')));
  for (const name of names) {
    const list = groups.get(name)!.sort((a, b) => a.path.localeCompare(b.path, 'en'));
    out.push('', `**${name ? inline(name) : 'Top level'}** (${count(list.length, 'file')})`, '', ...list.map(fileLine));
  }
  if (files.length > MAX_FILES) out.push('', `${count(files.length - MAX_FILES, 'more file')} not listed.`);
  if (facts.filesTruncated) out.push('', 'git listed more than it could return; the list ends early.');
  return out;
}

function fileLine(file: FileStat): string {
  const counts = file.added === null || file.deleted === null ? 'binary' : `+${file.added} −${file.deleted}`;
  return `- ${code(file.path)}${file.from !== undefined ? ` (from ${code(file.from)})` : ''} ${counts}`;
}

/** Short sha linked to the Git page, subject, who made it, and its tokens as the Tokens column shows them. */
function commitLine({ commit, kind, agent, tokens }: DevelopmentLogFacts['commits'][number]): string {
  const start = `- ${commitLink(commit.sha)} ${inline(commit.subject)}`;
  switch (kind) {
    case 'checkpoint':
      return `${start} · ${agent ? inline(agent) : 'no agent recorded'} · ${commitTokens(tokens)}`;
    case 'merge':
      return `${start} · merged by Orqestria, no agent ran`;
    case 'manual':
      return `${start} · ${inline(agent ?? commit.author)} (a person) · tokens n/a`;
    case 'foreign':
      return `${start} · made by another Orqestria · tokens n/a`;
  }
}

/** Input + output, with "2 of 3 runs reported" when not every run did; n/a when none did. */
function commitTokens(tokens: TokenTotals | null): string {
  if (!tokens || !tokens.reported || (!tokens.inputReported && !tokens.outputReported)) return 'tokens n/a';
  const figure = `${tokens.inputTokens + tokens.outputTokens} tokens`;
  return tokens.reported < tokens.runs ? `${figure} (${tokens.reported} of ${tokens.runs} runs reported)` : figure;
}

const commitLink = (sha: string) => `[\`${sha.slice(0, 7)}\`](${href.commit(sha)})`;

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** The description's first paragraph, as the Git page card shows it. */
const firstParagraph = (text: string) => text.trim().split(/\n\s*\n/)[0]?.trim() ?? '';

/**
 * A summary on one line, at most about `max` characters, cut at a word: headings (unless there is
 * nothing else), list marks and code fences go, the words stay as written.
 */
export function excerpt(text: string, max: number): string {
  // Machine-readable declarations are persisted separately, not part of the human change summary.
  text = text.replace(/```orqestria-roadmap-changes[^\n]*\n[\s\S]*?```/g, '');
  const oneLine = (s: string) => s
    .replace(/^\s*```[^\n]*$/gm, ' ')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  const heading = /^\s{0,3}#{1,6}\s+.*$/gm;
  const flat = oneLine(text.replace(heading, '')) || oneLine(text.replace(/^\s{0,3}#{1,6}\s+/gm, ''));
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, '')}…`;
}

/** Text on one line: what people and agents wrote can add no line, and so no section, to the log. */
const flatten = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * A paragraph people or agents wrote, on one line, its words as written: a mark at its start that
 * would open a block (a heading, a list, a quote, a code fence, a table, HTML) is escaped.
 */
function paragraph(text: string): string {
  return flatten(text).replace(/^(\d+)([.)])/, '$1\\$2').replace(/^[#>\-+*`~|<=_]/, '\\$&');
}

/** Text in a line, a link or a table cell, with the characters that would make markdown of it escaped. */
function inline(text: string): string {
  return flatten(text).replace(/[\\`*[\]<>|]/g, '\\$&');
}

/** A code span that holds any text, backticks included. */
function code(text: string): string {
  const flat = text.replace(/\s+/g, ' ');
  const ticks = '`'.repeat(Math.max(0, ...[...flat.matchAll(/`+/g)].map((m) => m[0].length)) + 1);
  const pad = ticks.length > 1 || flat.startsWith('`') || flat.endsWith('`') ? ' ' : '';
  return `${ticks}${pad}${flat}${pad}${ticks}`;
}
