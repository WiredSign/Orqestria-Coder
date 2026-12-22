/**
 * The topbar search (ContentTrail's GlobalSearchController): the active project's work items,
 * Agent Hub conversations and Knowledge Base documents, the skills the project can use and the
 * AI team, at most RESULTS_PER_KIND of each. The menu items are matched in the UI, which owns the
 * navigation.
 *
 * Names and titles are matched every time, accent- and case-insensitively, every word of the
 * query anywhere in them. As in ContentTrail, the long texts (a work item's description, the
 * messages of a conversation) are read only when the names alone found fewer than
 * DEEP_SCAN_THRESHOLD results, or when the caller asks for a deep search. Documents are matched
 * on their text through the full-text index, which costs nothing extra.
 *
 * Deliberately uncached, as in ContentTrail: a work item made or renamed a moment ago must be
 * findable, and a typeahead asks a different question per keystroke anyway.
 */
import type { Db } from './db.ts';
import type { KnowledgeStore } from './knowledge.ts';
import type { ProjectRegistry } from './projects.ts';

export const RESULTS_PER_KIND = 5;
export const DEEP_SCAN_THRESHOLD = 3;
export const MIN_QUERY_LENGTH = 2;
const MAX_QUERY_LENGTH = 200;
const SNIPPET_CHARS = 90;
/** Messages read per deep search: the newest ones that contain the query. */
const MESSAGE_SCAN_LIMIT = 300;

export interface AgentFace {
  id: string;
  name: string;
  avatarUrl: string | null;
}

interface Hit {
  id: string;
  title: string;
  /** Where the long text matched, when the title did not. */
  snippet: string | null;
}

export interface WorkItemHit extends Hit {
  type: string;
  state: string;
  priority: string;
}

export interface ConversationHit extends Hit {
  /** Who answers in it; null is Cortex. */
  agent: AgentFace | null;
  updatedAt: string;
  running: boolean;
}

export interface DocumentHit extends Hit {
  docType: string;
  status: string;
}

export interface SkillHit extends Hit {
  description: string;
  origin: string;
  usable: boolean;
}

export interface AgentHit extends Hit {
  role: string;
  avatarUrl: string | null;
  active: boolean;
}

export interface SearchResults {
  query: string;
  workItems: WorkItemHit[];
  conversations: ConversationHit[];
  documents: DocumentHit[];
  skills: SkillHit[];
  agents: AgentHit[];
}

export interface SearchOptions {
  projectId?: string | null;
  deep?: boolean;
}

/** Lower case with the accents taken off, so "kereso" finds "Kereső". */
export function fold(text: string): string {
  return (text || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

function terms(query: string): string[] {
  return fold(query).split(/\s+/).filter(Boolean);
}

/**
 * How well a text matches: 0 when it starts with the query, 1 when every word of the query
 * starts a word of the text, 2 when every word is somewhere in it; null when one is missing.
 */
export function matchRank(text: string, query: string): number | null {
  const folded = fold(text);
  const words = terms(query);
  if (!words.length || !words.every((w) => folded.includes(w))) return null;
  if (folded.startsWith(words.join(' '))) return 0;
  const starts = words.every((w) => new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(w)}`, 'u').test(folded));
  return starts ? 1 : 2;
}

/** A short piece of the text around the first word of the query, on one line. */
export function snippetAround(text: string, query: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const first = terms(query)[0] ?? '';
  // Folding keeps one character per character for the accented letters in use (é, ő, ű …).
  const at = Math.max(0, fold(flat).indexOf(first));
  const start = Math.max(0, at - Math.floor(SNIPPET_CHARS / 3));
  const end = Math.min(flat.length, start + SNIPPET_CHARS);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end).trim()}${end < flat.length ? '…' : ''}`;
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function likePattern(word: string): string {
  return `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** The best matches first; equal ranks keep the source order. */
function best<T>(rows: T[], rank: (row: T) => number | null, limit = RESULTS_PER_KIND): T[] {
  return rows
    .map((row, index) => ({ row, index, rank: rank(row) }))
    .filter((r): r is { row: T; index: number; rank: number } => r.rank !== null)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .slice(0, limit)
    .map((r) => r.row);
}

const minRank = (...ranks: Array<number | null>): number | null => {
  const found = ranks.filter((r): r is number => r !== null);
  return found.length ? Math.min(...found) : null;
};

export class SearchService {
  private readonly d: { db: Db; projects: ProjectRegistry; knowledge: KnowledgeStore };

  constructor(deps: SearchService['d']) {
    this.d = deps;
  }

  search(rawQuery: string, options: SearchOptions = {}): SearchResults {
    const query = rawQuery.trim().slice(0, MAX_QUERY_LENGTH);
    const empty: SearchResults = { query, workItems: [], conversations: [], documents: [], skills: [], agents: [] };
    if (query.length < MIN_QUERY_LENGTH || !terms(query).length) return empty;
    const projectId = options.projectId ?? null;
    if (projectId) this.d.projects.get(projectId);

    const results = this.collect(query, projectId, options.deep === true);
    if (!options.deep && count(results) < DEEP_SCAN_THRESHOLD) {
      const deep = this.collect(query, projectId, true);
      if (count(deep) > count(results)) return deep;
    }
    return results;
  }

  private collect(query: string, projectId: string | null, deep: boolean): SearchResults {
    const agents = this.agentRows();
    return {
      query,
      workItems: projectId ? this.workItems(projectId, query, deep) : [],
      conversations: projectId ? this.conversations(projectId, query, deep, agents) : [],
      documents: projectId ? this.documents(projectId, query) : [],
      skills: this.skills(projectId, query),
      agents: best(agents.filter((a) => a.system === null), (a) => minRank(matchRank(a.name, query), matchRank(a.role, query) === null ? null : 3))
        .map((a) => ({ id: a.id, title: a.name, snippet: null, role: a.role, avatarUrl: a.avatar_url, active: a.active === 1 })),
    };
  }

  private agentRows(): AgentRow[] {
    return this.d.db.prepare('SELECT id, name, role, avatar_url, active, system FROM agents WHERE deleted_at IS NULL ORDER BY active DESC, name').all() as unknown as AgentRow[];
  }

  private workItems(projectId: string, query: string, deep: boolean): WorkItemHit[] {
    const rows = this.d.db.prepare(`
      SELECT id, type, title, description, state, priority FROM work_items
      WHERE project_id = ? AND archived_at IS NULL AND deleted_at IS NULL
      ORDER BY updated_at DESC
    `).all(projectId) as unknown as WorkItemRow[];
    // A description match ranks below every title match.
    const rank = (r: WorkItemRow) => minRank(matchRank(r.title, query), deep && matchRank(r.description, query) !== null ? 3 : null);
    return best(rows, rank).map((r) => ({
      id: r.id,
      title: r.title,
      snippet: matchRank(r.title, query) === null ? snippetAround(r.description, query) : null,
      type: r.type,
      state: r.state,
      priority: r.priority,
    }));
  }

  private conversations(projectId: string, query: string, deep: boolean, agents: AgentRow[]): ConversationHit[] {
    const rows = this.d.db.prepare(`
      SELECT c.id, c.agent_id, c.title, c.updated_at,
        EXISTS (SELECT 1 FROM chat_messages m WHERE m.conversation_id = c.id AND m.status = 'running') AS running
      FROM chat_conversations c WHERE c.project_id = ? ORDER BY c.updated_at DESC
    `).all(projectId) as unknown as ConversationRow[];
    // The newest message that holds every word, per conversation. LIKE narrows the rows (it is
    // case-insensitive for ASCII only); the folded match decides.
    const found = new Map<string, string>();
    if (deep) {
      const words = query.trim().split(/\s+/).filter(Boolean);
      const messages = this.d.db.prepare(`
        SELECT m.conversation_id, m.content FROM chat_messages m JOIN chat_conversations c ON c.id = m.conversation_id
        WHERE c.project_id = ? ${words.map(() => "AND m.content LIKE ? ESCAPE '\\'").join(' ')}
        ORDER BY m.created_at DESC LIMIT ${MESSAGE_SCAN_LIMIT}
      `).all(projectId, ...words.map(likePattern)) as Array<{ conversation_id: string; content: string }>;
      for (const m of messages) if (!found.has(m.conversation_id) && matchRank(m.content, query) !== null) found.set(m.conversation_id, m.content);
    }
    const byId = new Map(agents.map((a) => [a.id, a]));
    return best(rows, (r) => minRank(matchRank(r.title, query), found.has(r.id) ? 3 : null)).map((r) => {
      const agent = r.agent_id ? byId.get(r.agent_id) : undefined;
      const message = matchRank(r.title, query) === null ? found.get(r.id) : undefined;
      return {
        id: r.id,
        title: r.title,
        snippet: message ? snippetAround(message, query) : null,
        agent: agent ? { id: agent.id, name: agent.name, avatarUrl: agent.avatar_url } : null,
        updatedAt: r.updated_at,
        running: r.running === 1,
      };
    });
  }

  /** Title matches first, then what the full-text index finds in the documents' text. */
  private documents(projectId: string, query: string): DocumentHit[] {
    const docs = this.d.knowledge.list(projectId);
    const titled = best(docs, (d) => matchRank(d.title, query));
    const out: DocumentHit[] = titled.map((d) => ({ id: d.id, title: d.title, snippet: null, docType: d.docType, status: d.status }));
    if (out.length < RESULTS_PER_KIND) {
      for (const hit of this.d.knowledge.search(projectId, query, { limit: RESULTS_PER_KIND * 2 })) {
        if (out.length >= RESULTS_PER_KIND) break;
        if (out.some((d) => d.id === hit.document.id)) continue;
        const d = hit.document;
        out.push({ id: d.id, title: d.title, snippet: hit.snippet.replace(/\[\[|\]\]/g, '').replace(/\s+/g, ' ').trim(), docType: d.docType, status: d.status });
      }
    }
    return out;
  }

  /** The skills the project can use: global ones and its own. */
  private skills(projectId: string | null, query: string): SkillHit[] {
    const rows = this.d.db.prepare(`
      SELECT id, name, description, origin, trust, trusted_hash, content_hash, status FROM skills
      WHERE (? IS NULL OR project_id IS NULL OR project_id = ?) ORDER BY name COLLATE NOCASE, origin
    `).all(projectId, projectId) as unknown as SkillRow[];
    return best(rows, (s) => minRank(matchRank(s.name, query), matchRank(s.description, query) === null ? null : 3)).map((s) => ({
      id: s.id,
      title: s.name,
      snippet: null,
      description: oneLine(s.description, SNIPPET_CHARS * 2),
      origin: s.origin,
      usable: s.trust === 'trusted' && s.trusted_hash === s.content_hash && s.status === 'available',
    }));
  }
}

function count(r: SearchResults): number {
  return r.workItems.length + r.conversations.length + r.documents.length + r.skills.length + r.agents.length;
}

interface AgentRow {
  id: string;
  name: string;
  role: string;
  avatar_url: string | null;
  active: number;
  system: string | null;
}

interface WorkItemRow {
  id: string;
  type: string;
  title: string;
  description: string;
  state: string;
  priority: string;
}

interface ConversationRow {
  id: string;
  agent_id: string | null;
  title: string;
  updated_at: string;
  running: number;
}

interface SkillRow {
  id: string;
  name: string;
  description: string;
  origin: string;
  trust: string;
  trusted_hash: string | null;
  content_hash: string;
  status: string;
}
