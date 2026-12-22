/**
 * The Git page (ai-dev-spec/GIT-VIEW-DESIGN.md): the project's commit graph as in SourceTree, with
 * the uncommitted changes of the project folder and of each task worktree on top. Compact mode is
 * the default: a development's commits fold into one row. One that came back into the default
 * branch is a loop out of the default lane in its colour, the heads of its agents on it; its merge
 * point (▸ / ▾), a button, or Enter on the row opens and closes it. One still on its own lane has
 * the heads in place of its dot and the toggle above them.
 *
 * The rows come from `buildRows` (gitRows.ts), their lanes from `layoutGraph` (gitLayout.ts) and
 * each row's small SVG from `graphCell` (gitGraphSvg.ts). All loaded pages are laid out together,
 * since folding a development can join commits of different pages. `select()` is the one place a
 * selection changes; the bottom panel (card, files, diff; gitPanel.ts) and the commit form hang
 * off it, and every row has a hover card with the short form of its card. The rows are a tree grid:
 * a development is a parent row, the row Tab reaches holds the only tab stops among the rows' own
 * controls (its merge point, its document chips).
 *
 * The toolbar's branch filter reads the graph from one local branch (remembered per project), and
 * its search marks the loaded rows that match and dims the others, leaving the graph whole.
 *
 * Deep links (gitLinks.ts) open the page on a development or a commit: the Knowledge Base's
 * "Developments", development logs and the task modal's Git tab link here. What the branch filter
 * hides, a link finds on all branches, which the filter then shows.
 */
import { m } from '@orqestria/i18n';
import {
  ApiError, GIT_GRAPH_PAGE_SIZE, type GitAgentHead, type GitBranchHead, type GitCommitAttribution, type GitDevelopmentSummary, type GitGraphPage,
  type GitLogCommit, type GitTokenTotals, type GitWorkingChanges, type OrqestriaClient, type ServerEvent,
} from '../src/client/api';
import { append, h, icon, normalizeText } from '../src/dom';
import { renderAvatar } from '../src/render/card';
import { errorText } from './attachments';
import { formatTokens, timeAgo } from './dashboard';
import { activityText, taskEnded } from './gitCommitForm';
import { openGitConnectDialog, type GitConnectDialog } from './gitConnectDialog';
import { bottomEdge, DEVELOPMENT_ROW_HEIGHT, graphCell, headsRight, headsX, LANE_WIDTH, loopColumn, type DotKind } from './gitGraphSvg';
import { layoutGraph, type GraphNode, type LayoutRow } from './gitLayout';
import { attachHoverCard, closeHoverCards, focusQuietly } from './gitHoverCard';
import type { GitFocus } from './gitLinks';
import { developmentOf, developmentTitle, GitPanel, stateLabel } from './gitPanel';
import { buildRows, developmentColor, firstParentChain, type GitRow } from './gitRows';
import { STATUS } from './taskModal';

/** The default branch's colour. */
export const ACCENT = 'var(--cai-accent)';
/** The default branch's label: white text on the accent itself falls just short of 4.5:1. */
const ACCENT_LABEL = 'var(--cai-accent-strong)';
/** A commit that belongs to no development and is not on the default branch's first-parent chain. */
const NEUTRAL = 'var(--cai-text-muted)';

const STATUS_INTERVAL_MS = 10_000;
const REFRESH_DELAY_MS = 500;
/** The most commits one graph request returns (the server's `limit` bound). */
const MAX_GRAPH_LIMIT = 1000;
const MAX_HEADS = 4;
/** How many more pages a link looks through for what it points at. */
const LINK_PAGES = 3;
/** What a link may name a commit by: its id or the start of it, lower case. The search finds commits by it too. */
const COMMIT_ID = /^[0-9a-f]{4,40}$/;
/** Knowledge Base documents named on a folded development's row, and on an open one's header; the others are counted ("+1"). */
const ROW_DOCUMENTS = 1;
const HEADER_DOCUMENTS = 2;
/** Branch pills shown on one commit row before summarizing the rest as "+n". */
const MAX_REF_PILLS = 2;
const LAYOUT_STORAGE_KEY = 'orqestria.git.layout'; // i18n-ignore: storage key
/** Room right of the heads on a development's line, so they never touch the description. */
const GRAPH_MARGIN = 8;
/** Orqestria's mark (the sidebar logo's), before "Orqestria" in the Who column of its merges. */
const ORQESTRIA_MARK = '/brand/orqestria-mark.png'; // i18n-ignore: asset path

/**
 * Live events after which the commits, the worktrees or the runs may differ: checkpoints and
 * dependency merges (worktrees.ts), integrations (integration.ts), run states (orchestrator.ts;
 * `approval.requested` puts a run in waiting_approval without a run event), the work item's state
 * a development row shows, an artifact frozen at its commit, a person's commit (gitView.ts), and a
 * document written (knowledge.ts), such as the development log an integration writes after its
 * own event, which the row's document chips show.
 */
const REFRESH_PREFIXES = ['worktree.', 'integration.', 'run.', 'golive.', 'publish.']; // i18n-ignore: event types
const REFRESH_TYPES = new Set(['git.committed', 'git.pushed', 'git.pulled', 'artifact.frozen', 'approval.requested', 'work_item.state_changed', 'knowledge.revised']);

/** Numbers the branch filters' listboxes, for their ids. */
let branchMenus = 0;

export interface GitPageDeps {
  client: OrqestriaClient;
  openWorkItem: (id: string) => void;
  openConversation: (conversationId: string) => void;
  openDocument: (documentId: string) => void;
  openAgent: (agentId: string) => void;
}

type GraphContext = Pick<GitGraphPage, 'commits' | 'defaultBranch' | 'defaultTip'>;
type DevelopmentRow = Extract<GitRow, { kind: 'development' }>;

/** Lookups the rows of one rendering share. */
interface RowContext {
  projectId: string;
  graph: GitGraphPage;
  /** The development whose task branch a ref names. */
  branchOf: Map<string, GitDevelopmentSummary>;
  /** Uncommitted files per work item. */
  uncommitted: Map<string, number>;
}

/** A development's colour, the default branch's accent, or the neutral colour of other commits. */
function rowColor(row: GitRow, chain: ReadonlySet<string>, defaultBranch: string): string {
  if (row.kind === 'development') return developmentColor(row.development.workItemId);
  if (row.kind === 'commit') return row.developmentId !== null ? developmentColor(row.developmentId) : chain.has(row.commit.sha) ? ACCENT : NEUTRAL;
  if (row.changes.workItemId !== null) return developmentColor(row.changes.workItemId);
  return row.changes.branch === defaultBranch ? ACCENT : NEUTRAL;
}

/**
 * The lane layout's nodes for the rows with a dot. A row on the default branch's first-parent
 * chain continues the default lane: the row the chain goes on to is its first parent, and that
 * lane stays in the accent while the lanes to its other parents take the row's colour (a
 * development's loop), or the neutral colour when the row is the default branch's own (a person's
 * merge), so the accent marks the default chain only.
 *
 * A collapsed development that came back into the default branch (`loop`) drops its other parents
 * on the default chain (and those not loaded): its loop is drawn inside its row (gitGraphSvg.ts),
 * not as a lane down to where its branch started. It keeps a lane to each parent off the chain (a
 * dependency's task branch it started on, a side commit it merged in). The order of the rows
 * (`buildRows`) still knows all its parents.
 */
export function graphNodes(rows: GitRow[], graph: GraphContext): GraphNode[] {
  const chain = firstParentChain(graph.commits, graph.defaultTip);
  const foldedInto = new Map<string, string>();
  for (const row of rows) {
    if (row.kind === 'development' && !row.expanded) for (const commit of row.commits) foldedInto.set(commit.sha, row.id);
  }
  const visible = (sha: string) => foldedInto.get(sha) ?? sha;
  const byId = new Map(rows.map((row) => [row.id, row]));
  /** Whether a loop leaves the lane to `parent` to its loop: a row on the default chain, or a commit not loaded. */
  const loopsTo = (parent: string): boolean => {
    const row = byId.get(parent);
    if (!row) return true;
    if (row.kind === 'commit') return chain.has(row.commit.sha);
    return row.kind === 'development' && row.commits.some((commit) => chain.has(commit.sha));
  };

  /** The row the default chain goes on to from `row`, when `row` is on it. */
  const chainNext = (row: GitRow): string | null => {
    const onChain = row.kind === 'commit' ? [row.commit] : row.kind === 'development' ? row.commits.filter((commit) => chain.has(commit.sha)) : [];
    for (const commit of onChain) {
      const parent = commit.parents[0];
      if (chain.has(commit.sha) && parent !== undefined && visible(parent) !== row.id) return visible(parent);
    }
    return null;
  };

  return rows.filter((row) => row.node).map((row) => {
    const color = rowColor(row, chain, graph.defaultBranch);
    const next = chainNext(row);
    if (next === null || !row.parents.includes(next)) return { id: row.id, parents: row.parents, color };
    const loop = row.kind === 'development' && row.loop;
    const parents = [next, ...row.parents.filter((parent) => parent !== next && !(loop && loopsTo(parent)))];
    const side = color === ACCENT ? NEUTRAL : color;
    return { id: row.id, parents, color, laneColors: parents.map((_, index) => (index === 0 ? ACCENT : side)) };
  });
}

/**
 * The row that takes column 0, the first visible row on the default chain: the project folder's
 * uncommitted changes when the folder is on the default branch, else the row that holds the
 * default branch's tip (a folded development's row, or the commit). Null when none is loaded.
 */
export function reservedRow(rows: GitRow[], graph: GraphContext, changes: GitWorkingChanges[]): string | null {
  const checkout = changes.find((change) => change.scope === 'checkout');
  if (checkout && checkout.branch === graph.defaultBranch && checkout.files.length > 0 && rows.some((row) => row.id === 'wip:checkout')) return 'wip:checkout';
  const tip = graph.defaultTip;
  if (tip === null) return null;
  const holder = rows.find((row) => row.node && (row.id === tip || (row.kind === 'development' && row.commits.some((commit) => commit.sha === tip))));
  return holder?.id ?? null;
}

/** The agents whose heads sit on a collapsed development's line; none for an open one, or one of another Orqestria. */
const lineAgents = (row: DevelopmentRow): GitAgentHead[] => (!row.expanded && row.development.known ? row.development.agents : []);

/**
 * The lanes of `rows`, and the room in pixels their graph column needs: every lane and loop, and
 * beside a folded development's line its heads, with a margin before the description.
 */
function laidOut(rows: GitRow[], graph: GraphContext, changes: GitWorkingChanges[]): { layout: ReturnType<typeof layoutGraph>; lanes: number; px: number } {
  const reserved = reservedRow(rows, graph, changes);
  const layout = layoutGraph(graphNodes(rows, graph), { lanes: [], reserved: reserved ? { awaiting: reserved, color: ACCENT } : null });
  const byId = new Map(layout.rows.map((row) => [row.id, row]));
  let lanes = Math.max(layout.width, 1);
  let px = 0;
  for (const row of rows) {
    const own = byId.get(row.id);
    if (row.kind !== 'development' || row.expanded || !own) continue;
    const column = row.loop ? loopColumn(own) : own.column;
    lanes = Math.max(lanes, column + 1);
    px = Math.max(px, headsRight(headsX(column, row.loop), lineAgents(row).length) + GRAPH_MARGIN);
  }
  return { layout, lanes, px: Math.max(px, lanes * LANE_WIDTH) };
}

const dotKind = (row: GitRow): DotKind =>
  row.kind === 'wip' ? 'wip' : row.kind === 'development' ? 'development' : row.commit.parents.length > 1 ? 'merge' : 'commit';

// ---------------------------------------------------------------- wording

/** The CLIs a manual commit's `Co-Authored-By` trailers name. */
const CO_AUTHOR_CLIS: Array<[RegExp, string]> = [[/claude/i, 'Claude Code'], [/codex/i, 'Codex'], [/gemini/i, 'Gemini']]; // i18n-ignore: CLI names
function coAuthorClis(coAuthors: string[]): string[] {
  return [...new Set(coAuthors.flatMap((name) => CO_AUTHOR_CLIS.filter(([pattern]) => pattern.test(name)).map(([, cli]) => cli)))];
}

/** The Tokens figure: input + output exactly as reported, "n/a" when nothing was reported. */
function tokenCell(totals: GitTokenTotals | null): HTMLElement {
  if (!totals || totals.reported === 0) return h('div', { class: 'git-cell git-cell--tokens', title: m.git_tokens_none() }, m.git_not_available());
  const split = { input: formatTokens(totals.inputTokens), output: formatTokens(totals.outputTokens) };
  const title = totals.reported < totals.runs ? m.git_tokens_split_partial({ ...split, reported: totals.reported, count: totals.runs }) : m.git_tokens_split(split);
  return h('div', { class: 'git-cell git-cell--tokens', title }, formatTokens(totals.inputTokens + totals.outputTokens));
}

function agentAvatar(agent: GitAgentHead): HTMLElement {
  const el = renderAvatar(agent, agent.name, 'git-who__head');
  el.dataset.agentId = agent.id;
  return el;
}

function agentLink(agent: GitAgentHead): HTMLButtonElement {
  return h('button', {
    type: 'button',
    class: 'git-who__name git-who__link',
    tabindex: -1,
    'data-agent-id': agent.id,
    title: m.git_card_open_agent({ name: agent.name }),
  }, agent.name);
}

function heads(agents: GitAgentHead[]): HTMLElement {
  const stack = h('span', { class: 'avatar-stack git-heads' }, ...agents.slice(0, MAX_HEADS).map(agentAvatar));
  const rest = agents.slice(MAX_HEADS);
  if (rest.length) stack.appendChild(h('span', { class: 'git-heads__more', title: rest.map((agent) => agent.name).join(', ') }, `+${rest.length}`));
  return stack;
}

function whoAgents(agents: GitAgentHead[]): HTMLElement {
  if (agents.length === 0) return h('div', { class: 'git-cell git-cell--who' });
  const shown = agents.slice(0, MAX_HEADS);
  const names = h('span', { class: 'git-who__names' },
    ...shown.flatMap((agent, index) => (index === 0 ? [agentLink(agent)] : [', ', agentLink(agent)])));
  return whoCell(agents.map((agent) => agent.name).join(', '), heads(agents), names);
}

function pill(text: string, color: string, extra: Node | null = null): HTMLElement {
  return h('span', { class: 'git-pill', style: `--git-color: ${color}` }, extra, h('span', { class: 'git-pill__text' }, text));
}

/** The Who cell: what it shows, and the whole of it as its title, since a narrow column ends it in an ellipsis. */
const whoCell = (title: string, ...content: Array<Node | string | null>) => h('div', { class: 'git-cell git-cell--who', title }, ...content);
const whoName = (name: string) => h('span', { class: 'git-who__name' }, name);

/** The board state's chip, in the task's own state colours. */
function stateChip(state: string | null): HTMLElement | null {
  const label = stateLabel(state);
  if (state === null || label === null) return null;
  const colors = STATUS[state] ?? STATUS.backlog!;
  return h('span', { class: 'git-state', style: `--status-dot: ${colors.dot}; --status-text: ${colors.text}` }, label);
}

/** Whether a commit matches a search (`query` normalized): its subject, its id from four characters, its author or a co-author. */
function commitMatches(commit: GitLogCommit, query: string): boolean {
  return normalizeText(commit.subject).includes(query)
    || (COMMIT_ID.test(query) && commit.sha.toLowerCase().startsWith(query))
    || [commit.author, ...commit.coAuthors].some((name) => normalizeText(name).includes(query));
}

/** A branch as the filter names it: a task branch by its development's title, any other by its name. */
const branchLabel = (head: GitBranchHead) => (head.workItemId !== null && head.title !== null ? developmentTitle({ title: head.title, parentTitle: head.parentTitle }) : head.name);

// ---------------------------------------------------------------- the page

export class GitPage {
  readonly el: HTMLElement;
  private readonly d: GitPageDeps;
  private readonly syncError: HTMLElement;
  private readonly connectButton: HTMLButtonElement;
  private connectDialog: GitConnectDialog | null = null;
  private readonly pullButton: HTMLButtonElement;
  private readonly pullLabel: HTMLElement;
  private readonly pullCount: HTMLElement;
  private readonly pushButton: HTMLButtonElement;
  private readonly pushLabel: HTMLElement;
  private readonly pushCount: HTMLElement;
  private readonly body: HTMLElement;
  private readonly head: HTMLElement;
  private readonly list: HTMLElement;
  /** Under the rows: "No commits yet" and "Load more". */
  private readonly footer: HTMLElement;
  /** The bottom panel: the selected row's card, files and diff. */
  private readonly panel: HTMLElement;
  private readonly details: GitPanel;
  /** The branch filter: its button and its listbox. */
  private readonly branchButton: HTMLButtonElement;
  private readonly branchMenu: HTMLElement;
  /** The search: its field, what it says about the matches, and its buttons. */
  private readonly searchInput: HTMLInputElement;
  private readonly searchClear: HTMLButtonElement;
  private readonly searchCount: HTMLElement;
  private readonly searchPrevious: HTMLButtonElement;
  private readonly searchNext: HTMLButtonElement;
  private readonly searchNote: HTMLElement;
  /** The ids of the rows the search matches, in the rows' order. */
  private matches: string[] = [];
  /** The local branch the graph is read from; null for all of them. */
  private branch: string | null = null;
  private readonly closeBranchesOutside = (event: Event) => {
    if (!this.branchButton.parentElement?.contains(event.target as Node)) this.closeBranches(false);
  };

  private projectId: string | null = null;
  private visible = false;
  private graph: GitGraphPage | null = null;
  private changes: GitWorkingChanges[] = [];
  private syncing: 'push' | 'pull' | null = null;
  private expanded = new Set<string>();
  private readonly merging = new Set<string>();
  /** Merge outcomes stay visible above the graph, independently of the selected row's details. */
  private readonly mergeFeedback = h('div', { class: 'git-merge-feedback' });
  private rows: GitRow[] = [];
  private readonly rowEls = new Map<string, HTMLElement>();
  private selected: string | null = null;
  /**
   * Titles of work items with no commit on the page but uncommitted changes or a task branch shown
   * (a task waiting for approval); null while asked for.
   */
  private readonly titles = new Map<string, { title: string; parentTitle: string | null } | null>();
  /** Why the panel is empty while nothing is selected (a link to what the page does not show). */
  private notice: string | null = null;
  /** Numbers the calls to show(), so a link that is still looking gives way to a newer visit. */
  private visits = 0;
  /** A link waiting for the commits to load (the first load failed, or is on its way), with its visit. */
  private link: { focus: GitFocus; visit: number } | null = null;
  /** Bumped by every full reload and project switch, so an answer to an older one is dropped. */
  private generation = 0;
  /** Numbers the requests for the uncommitted changes, so an older answer never replaces a newer one. */
  private changesAsked = 0;
  private changesShown = 0;
  private polling = false;
  /** A commit a person just made from the commit form, and the row they made it from: the next reload selects it. */
  private made: { sha: string; from: string | null } | null = null;
  /** The graph column's room for every state of the rows (`widestGraph`), for the graph and changes it was read for. */
  private widest: { graph: GitGraphPage; key: string; extent: { lanes: number; px: number } } | null = null;
  private layout: { panelHeight?: number; leftRatio?: number } = {};
  private statusTimer: ReturnType<typeof setInterval> | undefined;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(deps: GitPageDeps) {
    this.d = deps;
    this.syncError = h('p', { class: 'git-toolbar__error', role: 'alert' });
    this.connectButton = h('button', { type: 'button', class: 'cai-button', disabled: true }, icon('bx-link'), m.gitconnect_button());
    this.connectButton.addEventListener('click', () => this.openConnection());
    this.pullLabel = h('span', {}, m.git_pull_button());
    this.pullCount = h('span', { class: 'git-toolbar__count', hidden: true });
    this.pullButton = h('button', { type: 'button', class: 'cai-button', disabled: true, title: m.git_pull_no_upstream() }, icon('bx-down-arrow-alt'), this.pullLabel, this.pullCount);
    this.pushLabel = h('span', {}, m.git_push_button());
    this.pushCount = h('span', { class: 'git-toolbar__count', hidden: true });
    this.pushButton = h('button', { type: 'button', class: 'cai-button cai-button--dark', disabled: true, title: m.git_push_no_upstream() }, icon('bx-up-arrow-alt'), this.pushLabel, this.pushCount);
    this.pullButton.addEventListener('click', () => void this.sync('pull'));
    this.pushButton.addEventListener('click', () => void this.sync('push'));

    const columns: Array<[string, string]> = [
      ['graph', m.git_column_graph()],
      ['description', m.git_column_description()],
      ['who', m.git_column_who()],
      ['tokens', m.git_column_tokens()],
      ['date', m.git_column_date()],
      ['sha', m.git_column_commit()],
    ];
    this.head = h('div', { class: 'git-head', 'aria-hidden': 'true' }, ...columns.map(([cell, name]) => h('div', { class: `git-cell git-cell--${cell}` }, name)));
    this.list = h('div', { class: 'git-rows', role: 'treegrid', 'aria-label': m.git_rows_label() });
    this.list.addEventListener('click', (event) => this.onClick(event));
    this.list.addEventListener('keydown', (event) => this.onKey(event));

    // The branch filter (a listbox popover, as the project switcher's).
    const menuId = `git-branches-${++branchMenus}`;
    this.branchButton = h('button', { type: 'button', class: 'cai-button git-branches__button', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-controls': menuId });
    this.branchMenu = h('div', { class: 'git-branches__menu', id: menuId, role: 'listbox', 'aria-label': m.git_branches_label(), hidden: true });
    this.branchButton.addEventListener('click', () => (this.branchMenu.hidden ? this.openBranches() : this.closeBranches(true)));
    this.branchButton.addEventListener('keydown', (event) => {
      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && this.branchMenu.hidden) {
        event.preventDefault();
        this.openBranches();
      }
    });
    this.branchMenu.addEventListener('keydown', (event) => this.onBranchKey(event));
    this.branchMenu.addEventListener('click', (event) => {
      const option = (event.target as Element).closest<HTMLElement>('[role="option"]');
      if (option) this.chooseBranch(option.dataset.branch || null);
    });
    this.labelBranchButton();

    // The search over the loaded rows.
    this.searchInput = h('input', { type: 'search', class: 'git-search__input', placeholder: m.git_search_placeholder(), 'aria-label': m.git_search_placeholder(), autocomplete: 'off', spellcheck: 'false' });
    this.searchClear = h('button', { type: 'button', class: 'git-search__clear', 'aria-label': m.git_search_clear(), title: m.git_search_clear(), hidden: true }, icon('bx-x'));
    this.searchCount = h('span', { class: 'git-search__count', role: 'status' });
    this.searchPrevious = h('button', { type: 'button', class: 'git-search__prev', 'aria-label': m.git_search_previous(), title: m.git_search_previous(), disabled: true, hidden: true }, icon('bx-chevron-up'));
    this.searchNext = h('button', { type: 'button', class: 'git-search__next', 'aria-label': m.git_search_next(), title: m.git_search_next(), disabled: true, hidden: true }, icon('bx-chevron-down'));
    this.searchNote = h('p', { class: 'git-search__note', hidden: true }, m.git_search_loaded_only());
    this.searchInput.addEventListener('input', () => this.applySearch());
    this.searchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        this.nextMatch(event.shiftKey ? -1 : 1);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        this.clearSearch();
      }
    });
    this.searchClear.addEventListener('click', () => {
      this.clearSearch();
      this.searchInput.focus();
    });
    this.searchPrevious.addEventListener('click', () => this.nextMatch(-1));
    this.searchNext.addEventListener('click', () => this.nextMatch(1));
    const search = h('div', { class: 'git-search', role: 'search', 'aria-label': m.git_search_placeholder() },
      icon('bx-search', 'git-search__icon'), this.searchInput, this.searchClear, this.searchCount, this.searchPrevious, this.searchNext);
    this.footer = h('div', { class: 'git-footer' });
    this.body = h('div', { class: 'git-body' }, this.head, this.list, this.footer);
    this.panel = h('section', { class: 'git-panel', 'aria-label': m.git_panel_label() });
    this.details = new GitPanel(this.panel, {
      ...deps,
      selectCommit: (sha) => this.openCommit(sha),
      onCommitted: (sha) => this.committed(sha),
      rereadChanges: () => void this.reloadChanges(),
    });
    this.el = h('div', { class: 'git' },
      h('div', { class: 'git-toolbar' },
        h('div', { class: 'git-branches' }, this.branchButton, this.branchMenu),
        this.syncError,
        h('span', { class: 'git-toolbar__spacer' }),
        search, this.connectButton, this.pullButton, this.pushButton),
      this.mergeFeedback,
      this.searchNote,
      this.body,
      this.panel);
    this.layout = this.readLayout();
    this.applyLayout();
    this.el.addEventListener('pointerdown', (event) => this.onResizeStart(event));
    this.el.addEventListener('dblclick', (event) => this.onResizeReset(event));
  }

  // ---------------------------------------------------------------- lifecycle

  /**
   * Shows the page, reading everything again, with what `focus` links to selected. A link followed
   * while the page shows the project already only moves the selection.
   */
  async show(projectId: string | null, focus?: GitFocus): Promise<void> {
    const onPage = this.visible && projectId === this.projectId && this.graph !== null;
    this.visible = true;
    const visit = ++this.visits;
    this.notice = null;
    this.link = focus && !focus.connect ? { focus, visit } : null;
    if (projectId !== this.projectId) {
      this.connectDialog?.close();
      this.connectDialog = null;
      this.projectId = projectId;
      this.connectButton.disabled = projectId === null;
      // Answers still on their way belong to the other project.
      this.generation += 1;
      this.graph = null;
      this.changes = [];
      this.syncing = null;
      this.syncError.textContent = '';
      this.mergeFeedback.replaceChildren();
      this.rows = [];
      this.made = null;
      this.select(null);
      this.details.reset();
      this.titles.clear();
      this.expanded = this.readExpanded();
      this.branch = this.readBranch();
      this.closeBranches(false);
      this.labelBranchButton();
      this.clearSearch();
      this.renderSync();
    }
    if (!projectId) {
      this.stopTimers();
      this.message(m.git_no_project_title(), m.git_no_project_text());
      return;
    }
    this.statusTimer ??= setInterval(() => void this.reloadChanges(), STATUS_INTERVAL_MS);
    // A reload follows the link once the commits are there; also a later one, after a failed load.
    if (onPage && focus && !focus.connect) await this.follow();
    else await this.reload();
    if (focus?.connect && this.visible && visit === this.visits) this.openConnection();
  }

  private openConnection(): void {
    const projectId = this.projectId;
    if (!projectId || this.connectDialog?.el.isConnected) return;
    this.connectDialog = openGitConnectDialog({
      client: this.d.client,
      projectId,
      onConnected: () => { if (this.projectId === projectId && this.visible) void this.reload(); },
    });
  }

  hide(): void {
    this.connectDialog?.close();
    this.connectDialog = null;
    this.visible = false;
    this.stopTimers();
    closeHoverCards();
    this.closeBranches(false);
  }

  onEvent(event: ServerEvent): void {
    if (!this.visible || !this.projectId || event.projectId !== this.projectId) return;
    if (!REFRESH_TYPES.has(event.type) && !REFRESH_PREFIXES.some((prefix) => event.type.startsWith(prefix))) return;
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => void this.reload(), REFRESH_DELAY_MS);
  }

  /**
   * The one place a selection changes: a row by its id (a sha, also as `commit:<sha>`,
   * `dev:<workItemId>` or `wip:<scope>`), or none with null. A key that names no row is ignored.
   */
  select(rowKey: string | null): void {
    const key = rowKey?.startsWith('commit:') ? rowKey.slice('commit:'.length) : rowKey;
    if (key !== null && !this.rowEls.has(key)) return;
    if (key !== null) this.notice = null;
    this.selected = key;
    this.applySelection();
    this.showDetails();
    if (key !== null) this.rowEls.get(key)?.scrollIntoView?.({ block: 'nearest' });
  }

  /** The bottom panel follows the selected row, and what the page knows of it; with none, the notice. */
  private showDetails(): void {
    const row = this.selected === null ? null : this.rows.find((r) => r.id === this.selected) ?? null;
    if (row === null && this.notice !== null) return this.details.notice(this.notice);
    this.details.show(row, row && this.projectId && this.graph ? { projectId: this.projectId, graph: this.graph } : null);
  }

  private stopTimers(): void {
    clearInterval(this.statusTimer);
    this.statusTimer = undefined;
    clearTimeout(this.refreshTimer);
  }

  // ---------------------------------------------------------------- data

  /**
   * The graph (as many commits as are loaded, within one request; the first page only when `fresh`,
   * for another branch) of the branch filter's branch, and the uncommitted changes.
   */
  private async reload(fresh = false): Promise<void> {
    const projectId = this.projectId;
    if (!projectId) return;
    const generation = ++this.generation;
    const loaded = fresh ? 0 : this.graph?.commits.length ?? 0;
    const asked = ++this.changesAsked;
    const branch = this.branch;
    let graph: GitGraphPage;
    let changes: GitWorkingChanges[];
    try {
      [graph, changes] = await Promise.all([
        this.d.client.gitGraph(projectId, {
          ...(loaded > GIT_GRAPH_PAGE_SIZE ? { limit: Math.min(loaded, MAX_GRAPH_LIMIT) } : {}),
          ...(branch !== null ? { branch } : {}),
        }),
        this.d.client.gitChanges(projectId),
      ]);
    } catch (error) {
      if (generation !== this.generation) return;
      // The branch the filter remembers is gone: show every branch.
      if (branch !== null && error instanceof ApiError && error.status === 404 && (error.details as { branch?: unknown } | null)?.branch !== undefined) {
        this.setBranch(null);
        return this.reload(true);
      }
      // A refresh that fails keeps what is shown; only a first load says so.
      if (!this.graph) this.loadError(error);
      return;
    }
    if (generation !== this.generation) return;
    // "Load more" landed meanwhile: this answer is shorter than what shows, so ask again for as many.
    if (!fresh && (this.graph?.commits.length ?? 0) > loaded) return this.reload();
    this.graph = graph;
    this.labelBranchButton();
    this.takeChanges(changes, asked);
    this.render();
    this.details.rereadDiff();
    if (this.made !== null) this.selectMade(this.made);
    void this.loadTitles();
    await this.follow();
  }

  /** A person committed from the commit form: everything is read again, and the new commit selected. */
  private committed(sha: string): void {
    this.made = { sha, from: this.selected };
    void this.reload();
  }

  /**
   * Selects the commit a person just made, opening its development; nothing when it is not on the
   * page (yet). The focus, which was on the form the selection takes away, goes to the commit's row,
   * else to the row of the changes it was made from while that is still there, else to the list.
   */
  private selectMade({ sha, from }: { sha: string; from: string | null }): void {
    this.made = null;
    const active = document.activeElement;
    const lost = active === null || active === document.body || this.panel.contains(active);
    if (this.graph?.commits.some((commit) => commit.sha === sha)) this.focusOn({ sha });
    else this.select(null);
    if (lost) this.focusRow(this.selected ?? (from !== null && this.rowEls.has(from) ? from : this.reachable()), false);
  }

  /** The uncommitted changes alone, every 10 seconds while the page shows; one request at a time. */
  private async reloadChanges(): Promise<void> {
    const projectId = this.projectId;
    if (!projectId || !this.graph || document.hidden || this.polling) return;
    this.polling = true;
    const generation = this.generation;
    const asked = ++this.changesAsked;
    let changes: GitWorkingChanges[];
    try {
      changes = await this.d.client.gitChanges(projectId);
    } catch {
      return;
    } finally {
      this.polling = false;
    }
    // A reload asked after this poll brings newer changes, with its graph.
    if (generation !== this.generation) return;
    const same = JSON.stringify(changes) === JSON.stringify(this.changes);
    if (!this.takeChanges(changes, asked)) return;
    if (!same) {
      this.render();
      void this.loadTitles();
    }
    // The status stays the same while an agent edits a file it changed already; its diff does not.
    this.details.rereadDiff();
  }

  /** Shows changes unless newer ones (asked later) already show; says whether it did. */
  private takeChanges(changes: GitWorkingChanges[], asked: number): boolean {
    if (asked <= this.changesShown) return false;
    this.changesShown = asked;
    this.changes = changes;
    return true;
  }

  /** "Load more": the next page, or what went wrong next to the button. */
  private async loadMore(button: HTMLButtonElement): Promise<void> {
    button.disabled = true;
    button.parentElement?.querySelector('.git-more__error')?.remove();
    try {
      await this.loadNextPage();
    } catch (error) {
      button.disabled = false;
      button.after(h('span', { class: 'git-more__error', role: 'alert' }, error instanceof Error ? error.message : String(error)));
    }
  }

  /** Appends the next page of commits; false when there is none, or a reload replaced the graph meanwhile. */
  private async loadNextPage(): Promise<boolean> {
    const graph = this.graph;
    const projectId = this.projectId;
    if (!graph || !projectId || !graph.hasMore || graph.tips.length === 0) return false;
    const next = await this.d.client.gitGraph(projectId, { skip: graph.commits.length, tips: graph.tips });
    // A reload (or another project) replaced the graph meanwhile: this page continues the old one.
    if (this.graph !== graph) return false;
    this.graph = {
      ...graph,
      commits: [...graph.commits, ...next.commits],
      hasMore: next.hasMore,
      developments: { ...next.developments, ...graph.developments },
      attribution: { ...graph.attribution, ...next.attribution },
      branches: { ...graph.branches, ...next.branches },
    };
    this.render();
    void this.loadTitles();
    return true;
  }

  /** The work item whose task branch `branch` is; the page's own keys only. A server older than the field sends none. */
  private branchItem(graph: GitGraphPage, branch: string): string | null {
    return Object.hasOwn(graph.branches ?? {}, branch) ? graph.branches[branch] ?? null : null;
  }

  /**
   * A work item with no commit on the page but uncommitted changes, or a task branch the page shows
   * (one with no commit of its own yet): its title from its card, asked for once per project.
   */
  private async loadTitles(): Promise<void> {
    const projectId = this.projectId;
    const graph = this.graph;
    if (!projectId || !graph) return;
    const named = [
      ...this.changes.flatMap((change) => (change.workItemId === null ? [] : [change.workItemId])),
      ...graph.commits.flatMap((commit) => commit.refs.flatMap((ref) => this.branchItem(graph, ref) ?? [])),
    ];
    const missing = [...new Set(named.filter((id) => !Object.hasOwn(graph.developments, id) && !this.titles.has(id)))];
    for (const id of missing) this.titles.set(id, null);
    await Promise.all(missing.map(async (workItemId) => {
      try {
        const card = await this.d.client.gitDevelopment(projectId, workItemId);
        if (projectId === this.projectId) this.titles.set(workItemId, { title: card.title, parentTitle: card.parentTitle });
      } catch {
        // The row keeps its plain wording.
      }
    }));
    if (missing.length && projectId === this.projectId) this.render();
  }

  // ---------------------------------------------------------------- expanded developments

  private storageKey(): string {
    return `orqestria.git.expanded.${this.projectId}`;
  }

  private readExpanded(): Set<string> {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(this.storageKey()) ?? '[]');
      return new Set(Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : []);
    } catch {
      return new Set();
    }
  }

  private saveExpanded(): void {
    try {
      localStorage.setItem(this.storageKey(), JSON.stringify([...this.expanded]));
    } catch {
      // Storage is blocked: the choice lasts until the page reloads.
    }
  }

  // ---------------------------------------------------------------- resizable panel and columns

  private readLayout(): { panelHeight?: number; leftRatio?: number } {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(LAYOUT_STORAGE_KEY) ?? '{}');
      if (!saved || typeof saved !== 'object') return {};
      const { panelHeight, leftRatio } = saved as { panelHeight?: unknown; leftRatio?: unknown };
      return {
        ...(typeof panelHeight === 'number' && panelHeight >= 20 && panelHeight <= 75 ? { panelHeight } : {}),
        ...(typeof leftRatio === 'number' && leftRatio >= 0.2 && leftRatio <= 0.8 ? { leftRatio } : {}),
      };
    } catch {
      return {};
    }
  }

  private saveLayout(): void {
    try {
      localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(this.layout));
    } catch {
      // Storage is blocked: the choice lasts until the page reloads.
    }
  }

  private applyLayout(): void {
    const { panelHeight, leftRatio } = this.layout;
    if (panelHeight !== undefined) this.panel.style.setProperty('--git-panel-height', `${panelHeight}%`); // i18n-ignore: CSS
    else this.panel.style.removeProperty('--git-panel-height'); // i18n-ignore: CSS
    if (leftRatio !== undefined) {
      const left = Math.round(leftRatio * 1000) / 10;
      const right = Math.round((100 - left) * 10) / 10;
      this.panel.style.setProperty('--git-panel-left', `${left}fr`); // i18n-ignore: CSS
      this.panel.style.setProperty('--git-panel-right', `${right}fr`); // i18n-ignore: CSS
      this.panel.style.setProperty('--git-split-ratio', String(Math.round(leftRatio * 1000) / 1000)); // i18n-ignore: CSS
    } else {
      this.panel.style.removeProperty('--git-panel-left'); // i18n-ignore: CSS
      this.panel.style.removeProperty('--git-panel-right'); // i18n-ignore: CSS
      this.panel.style.removeProperty('--git-split-ratio'); // i18n-ignore: CSS
    }
  }

  /** Which resize gap a pointer event hit: 'row' above the panel, 'col' between its columns, or null. */
  private resizeAxis(event: MouseEvent): 'row' | 'col' | null {
    if (this.panel.childElementCount === 0) return null;
    const panelRect = this.panel.getBoundingClientRect();
    if (event.target === this.el) {
      const bodyRect = this.body.getBoundingClientRect();
      if (event.clientY >= bodyRect.bottom - 4 && event.clientY <= panelRect.top + 4) return 'row'; // i18n-ignore: axis
      return null;
    }
    if (event.target !== this.panel) return null;
    if (event.clientY <= panelRect.top + 4) return 'row'; // i18n-ignore: axis
    if (!this.panel.classList.contains('git-panel--wide') && this.panel.querySelector('.git-panel__card')) return 'col'; // i18n-ignore: axis
    return null;
  }

  private onResizeStart(event: MouseEvent): void {
    if (event.button !== 0) return;
    const axis = this.resizeAxis(event);
    if (!axis) return;
    event.preventDefault();
    this.el.dataset.resizing = axis;
    const onMove = (move: MouseEvent) => {
      if (axis === 'row') { // i18n-ignore: axis
        const rect = this.el.getBoundingClientRect();
        const bodyTop = this.body.getBoundingClientRect().top || rect.top;
        const total = rect.bottom - bodyTop;
        if (total <= 0) return;
        const pct = Math.min(75, Math.max(20, Math.round(((rect.bottom - move.clientY) / total) * 1000) / 10));
        this.layout = { ...this.layout, panelHeight: pct };
      } else {
        const rect = this.panel.getBoundingClientRect();
        if (rect.width <= 0) return;
        const ratio = Math.min(0.8, Math.max(0.2, Math.round(((move.clientX - rect.left) / rect.width) * 1000) / 1000));
        this.layout = { ...this.layout, leftRatio: ratio };
      }
      this.applyLayout();
    };
    const onEnd = () => {
      delete this.el.dataset.resizing;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      this.saveLayout();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  }

  private onResizeReset(event: MouseEvent): void {
    const axis = this.resizeAxis(event);
    if (!axis) return;
    if (axis === 'row') delete this.layout.panelHeight; // i18n-ignore: axis
    else delete this.layout.leftRatio;
    this.applyLayout();
    this.saveLayout();
  }

  // ---------------------------------------------------------------- the branch filter

  private branchKey(): string {
    return `orqestria.git.branch.${this.projectId}`;
  }

  /** The branch this browser filtered the project's graph by; null for all of them. */
  private readBranch(): string | null {
    try {
      return localStorage.getItem(this.branchKey()) || null;
    } catch {
      return null;
    }
  }

  /** Filters by `branch` from now on (null: every branch), remembered for the project. */
  private setBranch(branch: string | null): void {
    this.branch = branch;
    try {
      if (branch === null) localStorage.removeItem(this.branchKey());
      else localStorage.setItem(this.branchKey(), branch);
    } catch {
      // Storage is blocked: the choice lasts until the page reloads.
    }
    this.labelBranchButton();
  }

  /** The filter's button names the branch shown: a task branch as its development. */
  private labelBranchButton(): void {
    const head = this.branch === null ? undefined : this.graph?.heads?.find((entry) => entry.name === this.branch);
    const label = this.branch === null ? m.git_branches_all() : head ? branchLabel(head) : this.branch;
    this.branchButton.replaceChildren(
      h('span', { class: 'visually-hidden' }, m.git_branches_prefix()),
      h('span', { class: 'git-branches__current' }, label),
      icon('bx-chevron-down', 'git-branches__chevron'));
  }

  /** "All branches", the default branch, then the other local branches, the one shown selected. */
  private branchOptions(): HTMLElement[] {
    const graph = this.graph;
    const heads = graph?.heads ?? [];
    const own = heads.find((head) => head.name === graph?.defaultBranch);
    const ordered = [...(own ? [own] : []), ...heads.filter((head) => head !== own)];
    const option = (value: string | null, label: string, head: GitBranchHead | null) => {
      const task = head?.workItemId ?? null;
      return h('div', { role: 'option', class: 'git-branches__option', tabindex: -1, 'aria-selected': String(value === this.branch), 'data-branch': value ?? '' },
        task !== null ? h('span', { class: 'git-branches__swatch', style: `--git-color: ${developmentColor(task)}`, 'aria-hidden': 'true' }) : null,
        h('span', { class: 'git-branches__text' },
          h('span', { class: 'git-branches__label' }, label),
          task !== null && head?.title ? ' ' : null,
          task !== null && head?.title ? h('span', { class: 'git-branches__name' }, head.name) : null));
    };
    return [option(null, m.git_branches_all(), null), ...ordered.map((head) => option(head.name, branchLabel(head), head))];
  }

  private openBranches(): void {
    this.branchMenu.replaceChildren(...this.branchOptions());
    this.branchMenu.hidden = false;
    this.branchButton.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', this.closeBranchesOutside);
    const options = this.branchItems();
    (options.find((option) => option.getAttribute('aria-selected') === 'true') ?? options[0])?.focus();
  }

  private closeBranches(returnFocus: boolean): void {
    if (this.branchMenu.hidden) return;
    this.branchMenu.hidden = true;
    this.branchButton.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', this.closeBranchesOutside);
    if (returnFocus) this.branchButton.focus();
  }

  private branchItems(): HTMLElement[] {
    return [...this.branchMenu.querySelectorAll<HTMLElement>('[role="option"]')];
  }

  private onBranchKey(event: KeyboardEvent): void {
    const options = this.branchItems();
    const at = options.indexOf(event.target as HTMLElement);
    let next: number;
    switch (event.key) {
      case 'ArrowDown': next = Math.min(at + 1, options.length - 1); break;
      case 'ArrowUp': next = Math.max(at - 1, 0); break;
      case 'Home': next = 0; break; // i18n-ignore: key names
      case 'End': next = options.length - 1; break; // i18n-ignore
      case 'Enter': // i18n-ignore
      case ' ':
        event.preventDefault();
        if (at !== -1) this.chooseBranch(options[at]!.dataset.branch || null);
        return;
      case 'Escape': // i18n-ignore
        event.preventDefault();
        this.closeBranches(true);
        return;
      case 'Tab': // i18n-ignore
        this.closeBranches(false);
        return;
      default: return;
    }
    event.preventDefault();
    options[next]?.focus();
  }

  /** Reads the graph of `branch` (null: every branch), from its first page. */
  private chooseBranch(branch: string | null): void {
    this.closeBranches(true);
    if (branch === this.branch) return;
    this.setBranch(branch);
    void this.reload(true);
  }

  /**
   * Opens or closes a development's row (a development held open stays as it is), and selects the
   * row. The focus goes to the row, or with `onToggle` (its merge point was pressed) to the merge
   * point drawn again.
   */
  private toggle(rowId: string, onToggle = false): void {
    const row = this.rows.find((r) => r.id === rowId);
    if (row?.kind === 'development' && !row.forced) {
      const id = row.development.workItemId;
      if (row.expanded) this.expanded.delete(id);
      else this.expanded.add(id);
      this.saveExpanded();
      this.render();
    }
    this.select(rowId);
    const toggle = onToggle ? this.rowEls.get(rowId)?.querySelector<HTMLElement>('.git-toggle') : null;
    if (toggle) toggle.focus();
    else this.focusRow(rowId, true);
  }

  /** Pushes or fast-forward pulls the project checkout's branch, then reloads the graph. */
  private async sync(action: 'push' | 'pull'): Promise<void> {
    const projectId = this.projectId;
    if (!projectId || this.syncing !== null) return;
    this.syncing = action;
    this.syncError.textContent = '';
    this.renderSync();
    try {
      const next = action === 'push' ? await this.d.client.gitPush(projectId) : await this.d.client.gitPull(projectId);
      if (projectId !== this.projectId) return;
      if (this.graph) this.graph = { ...this.graph, sync: next };
      this.syncing = null;
      this.renderSync();
      await this.reload();
    } catch (error) {
      if (projectId !== this.projectId) return;
      this.syncing = null;
      this.syncError.textContent = errorText(error);
      this.renderSync();
    }
  }

  /** Updates the Pull and Push buttons and their ahead/behind badges from the checkout's upstream state. */
  private renderSync(): void {
    const sync = this.graph?.sync;
    const upstream = sync?.upstream ?? null;
    const ahead = upstream ? sync?.ahead ?? 0 : 0;
    const behind = upstream ? sync?.behind ?? 0 : 0;

    this.pullLabel.textContent = this.syncing === 'pull' ? m.git_pulling() : m.git_pull_button();
    this.pullCount.hidden = this.syncing === 'pull' || behind <= 0;
    this.pullCount.textContent = !this.pullCount.hidden ? String(behind) : '';
    this.pullButton.disabled = this.syncing !== null || upstream === null;
    this.pullButton.title = upstream === null
      ? m.git_pull_no_upstream()
      : behind > 0
        ? m.git_pull_behind({ count: behind, upstream })
        : m.git_pull_ready({ upstream });

    this.pushLabel.textContent = this.syncing === 'push' ? m.git_pushing() : m.git_push_button();
    this.pushCount.hidden = this.syncing === 'push' || ahead <= 0;
    this.pushCount.textContent = !this.pushCount.hidden ? String(ahead) : '';
    this.pushButton.disabled = this.syncing !== null || upstream === null || ahead <= 0;
    this.pushButton.title = upstream === null
      ? m.git_push_no_upstream()
      : ahead > 0
        ? m.git_push_ahead({ count: ahead, upstream })
        : m.git_push_up_to_date({ upstream });
  }

  /**
   * Selects what a link points at, opening the development it belongs to (one held open stays as it
   * is). A development with no commit on the page selects its uncommitted changes. False when the
   * page shows neither.
   */
  private focusOn(focus: GitFocus): boolean {
    const graph = this.graph;
    if (!graph) return false;
    const { sha } = focus;
    const commit = sha === undefined ? undefined : graph.commits.find((c) => c.sha.startsWith(sha));
    if (sha !== undefined && !commit) return false;
    const workItemId = focus.workItemId ?? commit?.workItemId ?? null;
    const development = workItemId !== null && developmentOf(graph, workItemId) ? workItemId : null;
    if (development !== null && !this.expanded.has(development)) {
      this.expanded.add(development);
      this.saveExpanded();
      this.render();
    }
    if (commit) this.select(commit.sha);
    else if (development !== null) this.select(`dev:${development}`);
    else {
      // Shown only when the branch filter shows its branch.
      const changes = this.changes.find((change) => change.workItemId === focus.workItemId);
      if (!changes || !this.rowEls.has(`wip:${changes.scope}`)) return false;
      this.select(`wip:${changes.scope}`);
    }
    return true;
  }

  /**
   * Follows the waiting link once commits are loaded; until then it keeps waiting. What the loaded
   * commits do not hold is looked for in up to three more pages, as "Load more" reads them; the
   * panel says what is going on and when it is not found. A newer visit, the page hidden, or a row
   * the person chose ends the search. A commit id that cannot name a commit is not looked for.
   *
   * With the branch filter on, what its branch does not show is looked for on every branch: the
   * filter is set to all of them, remembered as a person's choice would be, and the link followed
   * there. Only then is it reported not found.
   */
  private async follow(): Promise<void> {
    const link = this.link;
    if (!link || !this.graph) return;
    this.link = null;
    const { focus, visit } = link;
    if (focus.sha !== undefined && !COMMIT_ID.test(focus.sha)) return this.say(m.git_link_commit_invalid());
    for (let pages = 0; !this.focusOn(focus); pages++) {
      if (this.branch !== null) {
        this.setBranch(null);
        this.link = link;
        return this.reload(true);
      }
      if (!this.graph?.hasMore || pages === LINK_PAGES) return this.say(this.notFound(focus));
      if (pages === 0) this.say(m.git_link_searching());
      try {
        await this.loadNextPage();
      } catch (error) {
        if (visit === this.visits && this.visible && this.selected === null) this.say(m.git_panel_failed({ message: errorText(error) }));
        return;
      }
      if (visit !== this.visits || !this.visible || this.selected !== null) return;
    }
  }

  /** Why a link selects nothing: a commit beyond the pages read, a development with no commit in them. */
  private notFound(focus: GitFocus): string {
    if (focus.sha !== undefined) return m.git_link_commit_not_recent();
    return this.graph?.hasMore ? m.git_link_development_not_recent() : m.git_link_no_commits();
  }

  /** Selects nothing and says why in the panel. */
  private say(notice: string): void {
    this.notice = notice;
    this.select(null);
  }

  /** A commit chosen in a development's panel: its row, with the keyboard focus. */
  private openCommit(sha: string): void {
    this.focusOn({ sha });
    this.focusRow(this.selected, true);
  }

  // ---------------------------------------------------------------- rendering

  private message(title: string, text: string, ...extra: Node[]): void {
    closeHoverCards();
    this.rows = [];
    this.rowEls.clear();
    this.list.replaceChildren();
    this.select(null);
    this.renderSync();
    this.body.replaceChildren(h('div', { class: 'cai-empty-state git-empty' }, h('h2', {}, title), h('p', {}, text), ...extra));
  }

  private loadError(error: unknown): void {
    const retry = h('button', { type: 'button', class: 'cai-button' }, icon('bx-refresh'), m.git_try_again());
    retry.addEventListener('click', () => void this.reload());
    this.message(m.git_load_failed(), error instanceof Error ? error.message : String(error), retry);
  }

  /**
   * Rebuilds the rows. The list keeps its scroll position, and a row that had the keyboard focus
   * passes it on without scrolling: a refresh must not move what the person looks at.
   */
  private render(): void {
    const graph = this.graph;
    const projectId = this.projectId;
    if (!graph || !projectId) return;
    for (const button of this.mergeFeedback.querySelectorAll<HTMLButtonElement>('[data-resolve-merge]')) {
      button.disabled = this.merging.has(button.dataset.resolveMerge!);
    }
    this.renderSync();
    const hadFocus = this.list.contains(document.activeElement);
    closeHoverCards();
    const changes = this.shownChanges();
    const rows = buildRows(graph, changes, this.expanded, true);
    const { layout, lanes, px } = laidOut(rows, graph, changes);
    const byId = new Map(layout.rows.map((row) => [row.id, row]));
    // One width for the whole list, whatever is open: the text columns never move on a toggle.
    const widest = this.widestGraph(graph, changes);
    const width = Math.max(lanes, widest.lanes);
    const reach = Math.max(px, widest.px);

    this.rows = rows;
    this.rowEls.clear();
    const context = this.context(projectId, graph, changes);
    let above: LayoutRow | null = null;
    for (const [index, row] of rows.entries()) {
      const own = row.node ? byId.get(row.id) ?? null : null;
      let cell: HTMLElement;
      if (row.kind === 'development') {
        const marks = { agents: lineAgents(row), toggle: this.toggleButton(row) };
        const options = { height: DEVELOPMENT_ROW_HEIGHT, marks };
        // An expanded development's header puts its merge point on the lane its topmost commit continues.
        const first = rows[index + 1];
        const toggleColumn = first ? byId.get(first.id)?.column : undefined;
        if (!own) cell = graphCell({ passing: above ? bottomEdge(above) : [], ...(toggleColumn === undefined ? {} : { toggleColumn }) }, width, options);
        else cell = graphCell(row.loop ? { row: own, loop: true } : { row: own, dot: 'development' }, width, options);
      } else {
        cell = own ? graphCell({ row: own, dot: dotKind(row) }, width) : graphCell({ passing: above ? bottomEdge(above) : [] }, width);
      }
      if (own) above = own;
      this.rowEls.set(row.id, this.renderRow(row, context, cell));
    }
    this.list.replaceChildren(...this.rowEls.values());
    this.list.hidden = rows.length === 0;
    if (this.list.parentElement !== this.body) this.body.replaceChildren(this.head, this.list, this.footer);
    this.body.style.setProperty('--git-graph-width', `${Math.max(width * LANE_WIDTH, reach)}px`);
    this.applySearch();

    const more = graph.hasMore && graph.tips.length > 0 ? h('button', { type: 'button', class: 'cai-button' }, m.git_load_more()) : null;
    more?.addEventListener('click', () => void this.loadMore(more));
    this.footer.replaceChildren();
    append(this.footer,
      graph.commits.length === 0 ? h('div', { class: 'cai-empty-state git-empty' }, h('h2', {}, m.git_no_commits_title()), h('p', {}, m.git_no_commits_text())) : null,
      more ? h('div', { class: 'git-more' }, more) : null);

    // A selected commit that folded away is selected through its development's row; a row that is gone, not at all.
    const selected = this.selected;
    if (selected === null || this.rowEls.has(selected)) this.applySelection();
    else this.select(rows.find((row) => row.kind === 'development' && !row.expanded && row.commits.some((c) => c.sha === selected))?.id ?? null);
    this.showDetails();
    if (hadFocus) this.focusRow(this.reachable(), false);
  }

  /** The uncommitted changes the rows show: with the branch filter on, only those on its branch. */
  private shownChanges(): GitWorkingChanges[] {
    return this.branch === null ? this.changes : this.changes.filter((change) => change.branch === this.branch);
  }

  private context(projectId: string, graph: GitGraphPage, changes: GitWorkingChanges[]): RowContext {
    const branchOf = new Map<string, GitDevelopmentSummary>();
    for (const development of Object.values(graph.developments)) if (development.branch !== null) branchOf.set(development.branch, development);
    const uncommitted = new Map<string, number>();
    for (const change of changes) if (change.workItemId !== null) uncommitted.set(change.workItemId, (uncommitted.get(change.workItemId) ?? 0) + change.files.length);
    return { projectId, graph, branchOf, uncommitted };
  }

  /**
   * The graph column every state of the loaded rows fits in: every development folded, and every
   * one open. Read again only when the commits or the uncommitted changes the rows show change.
   */
  private widestGraph(graph: GitGraphPage, changes: GitWorkingChanges[]): { lanes: number; px: number } {
    const key = JSON.stringify(changes.map((change) => [change.scope, change.head, change.workItemId]));
    if (this.widest?.graph === graph && this.widest.key === key) return this.widest.extent;
    const extent = [new Set<string>(), new Set(Object.keys(graph.developments))]
      .map((open) => laidOut(buildRows(graph, changes, open, true), graph, changes))
      .reduce((wide, next) => ({ lanes: Math.max(wide.lanes, next.lanes), px: Math.max(wide.px, next.px) }), { lanes: 1, px: 0 });
    this.widest = { graph, key, extent };
    return extent;
  }

  /**
   * A development's toggle: its merge point (▸ closed, ▾ open), a button on its line. Held open,
   * it stays, disabled, saying why. It is in the tab order only on the row Tab reaches.
   */
  private toggleButton(row: DevelopmentRow): HTMLButtonElement {
    const title = developmentTitle(row.development);
    return h('button', {
      type: 'button',
      class: `git-toggle${row.forced ? ' git-toggle--fixed' : ''}`,
      tabindex: -1,
      'aria-expanded': String(row.expanded),
      'aria-label': row.expanded ? m.git_development_close({ title }) : m.git_development_open({ title }),
      'aria-disabled': row.forced ? 'true' : null,
      title: row.forced ? m.git_held_open() : null,
    }, row.expanded ? '▾' : '▸');
  }

  private renderRow(row: GitRow, context: RowContext, graph: HTMLElement): HTMLElement {
    const classes = ['git-row', `git-row--${row.kind}`];
    if (row.kind === 'development' && row.expanded) classes.push('git-row--header');
    if (row.kind === 'commit' && row.indent) classes.push('git-row--indent');
    if (row.kind === 'wip' && row.changes.forgotten) classes.push('git-row--forgotten');
    const cells = row.kind === 'wip' ? this.wipCells(row.changes, context) : row.kind === 'commit' ? this.commitCells(row.commit, row.developmentId, context) : this.developmentCells(row, context);
    const el = h('div', {
      class: classes.join(' '),
      role: 'row',
      'aria-selected': 'false',
      // A tree grid: a development is a parent row, the commits listed under it its children.
      'aria-level': row.kind === 'commit' && row.indent ? 2 : 1,
      'aria-expanded': row.kind === 'development' ? String(row.expanded) : null,
      tabindex: -1,
      'data-row-id': row.id,
      style: row.kind === 'development' ? `--git-color: ${developmentColor(row.development.workItemId)}` : null,
    }, graph, ...cells);
    for (const cell of el.children) cell.setAttribute('role', 'gridcell');
    attachHoverCard(el, () => this.details.hoverCard(row, context));
    return el;
  }

  private wipCells(changes: GitWorkingChanges, context: RowContext): HTMLElement[] {
    const count = changes.files.length;
    const known = changes.workItemId === null ? null : developmentOf(context.graph, changes.workItemId) ?? this.titles.get(changes.workItemId) ?? null;
    const label = changes.workItemId === null ? null : pill(known ? developmentTitle(known) : m.git_task(), developmentColor(changes.workItemId));
    const activity = activityText(changes.activity);
    const description = h('div', { class: 'git-cell git-cell--description' },
      label,
      h('span', { class: 'git-row__text' }, changes.scope === 'checkout' ? m.git_wip_checkout({ count }) : m.git_wip_worktree({ count })),
      changes.forgotten
        ? h('span', { class: 'git-badge git-badge--forgotten', title: taskEnded(changes) ? m.git_leftover_hint() : m.git_forgotten_hint() }, icon('bx-error'), taskEnded(changes) ? m.git_leftover() : m.git_forgotten())
        : activity ? h('span', { class: 'git-row__meta' }, activity) : null);
    const agent = changes.activity?.agent;
    return [
      description,
      agent ? whoAgents([agent]) : h('div', { class: 'git-cell git-cell--who' }),
      h('div', { class: 'git-cell git-cell--tokens' }),
      h('div', { class: 'git-cell git-cell--date' }),
      h('div', { class: 'git-cell git-cell--sha' }),
    ];
  }

  private commitCells(commit: GitLogCommit, developmentId: string | null, context: RowContext): HTMLElement[] {
    const { graph } = context;
    const development = developmentId === null ? null : developmentOf(graph, developmentId);
    const description = h('div', { class: 'git-cell git-cell--description' },
      development ? this.label(development, commit.refs) : null,
      ...this.refPills(commit.refs, development, context),
      h('span', { class: 'git-row__text', title: commit.subject }, commit.subject));
    const attribution = graph.attribution[commit.sha];
    return [
      description,
      this.who(commit, attribution),
      attribution?.kind === 'merge' ? h('div', { class: 'git-cell git-cell--tokens', title: m.git_merge_no_agent() }, '—') : tokenCell(attribution?.kind === 'checkpoint' ? attribution.tokens : null),
      h('div', { class: 'git-cell git-cell--date' }, timeAgo(commit.date)),
      h('div', { class: 'git-cell git-cell--sha' }, h('code', { 'data-volatile': '', title: commit.sha }, commit.sha.slice(0, 7))),
    ];
  }

  /** A development's label; the branch mark says that its task branch ends at one of `refs`. */
  private label(development: GitDevelopmentSummary, refs: string[]): HTMLElement {
    const tip = development.branch !== null && refs.includes(development.branch);
    return pill(developmentTitle(development), developmentColor(development.workItemId), tip ? icon('bx-git-branch') : null);
  }

  /**
   * Branch pills: the default branch by name, a task branch as its development's title (also one
   * with no commit of its own yet, its title read from its card), any other branch by name. The
   * labelled development's own branch is marked on its label instead.
   */
  private refPills(refs: string[], labelled: GitDevelopmentSummary | null, context: RowContext): HTMLElement[] {
    const items = refs.flatMap((ref): Array<{ text: string; color: string }> => {
      if (ref === labelled?.branch) return [];
      if (ref === context.graph.defaultBranch) return [{ text: ref, color: ACCENT_LABEL }];
      const other = context.branchOf.get(ref);
      if (other) return [{ text: developmentTitle(other), color: developmentColor(other.workItemId) }];
      const workItemId = this.branchItem(context.graph, ref);
      if (workItemId === null) return [{ text: ref, color: NEUTRAL }];
      const known = developmentOf(context.graph, workItemId) ?? this.titles.get(workItemId) ?? null;
      return [{ text: known ? developmentTitle(known) : m.git_task(), color: developmentColor(workItemId) }];
    });
    const shown = items.slice(0, MAX_REF_PILLS).map((item) => pill(item.text, item.color, icon('bx-git-branch')));
    const rest = items.slice(MAX_REF_PILLS);
    if (rest.length > 0) shown.push(h('span', { class: 'git-doc-more', title: rest.map((item) => item.text).join(', ') }, `+${rest.length}`));
    return shown;
  }

  /**
   * The lead agent of a checkpoint with its head, Orqestria with its mark for a merge, n/a for a
   * commit of another Orqestria (its agents are not known here), else the git author with a chip
   * for each CLI named as a co-author.
   */
  private who(commit: GitLogCommit, attribution: GitCommitAttribution | undefined): HTMLElement {
    const lead = attribution?.kind === 'checkpoint' ? attribution.executions.find((execution) => execution.role === 'lead')?.agent : undefined;
    if (lead) return whoCell(lead.name, agentAvatar(lead), agentLink(lead));
    if (attribution?.kind === 'merge') return whoCell('Orqestria', h('img', { class: 'git-who__mark', src: ORQESTRIA_MARK, alt: '', width: 16, height: 16 }), whoName('Orqestria'));
    if (attribution?.kind === 'foreign') return whoCell(m.git_not_available(), m.git_not_available());
    const clis = coAuthorClis(commit.coAuthors);
    return whoCell([commit.author, ...clis].join(' · '), whoName(commit.author), ...clis.map((cli) => h('span', { class: 'git-who__cli' }, cli)));
  }

  /**
   * A development's row: its title in bold, its state, its counts, and the Knowledge Base documents
   * it wrote (each opens the document): one when folded, two on an open one's header, which also
   * says "integrated". The branches pointing into it show on its commit rows. Folded, its heads
   * are on its line (and "integrated" is said to a screen reader only); open, in the Who column.
   */
  private developmentCells(row: DevelopmentRow, context: RowContext): HTMLElement[] {
    const { development } = row;
    const files = context.uncommitted.get(development.workItemId) ?? 0;
    const meta = [
      m.git_commit_count({ count: row.commits.length }),
      development.integrated && row.expanded ? m.git_integrated() : null,
      files ? m.git_uncommitted_file_count({ count: files }) : null,
      development.known ? null : m.git_foreign(),
    ].filter((part) => part !== null);
    const documents = development.documents ?? [];
    const shown = row.expanded ? HEADER_DOCUMENTS : ROW_DOCUMENTS;
    const rest = documents.slice(shown);
    // The server names the newest three and says how many there are; "+n" counts them all.
    const others = Math.max(development.documentCount ?? documents.length, documents.length) - Math.min(shown, documents.length);
    const unnamed = others - rest.length;
    const restNames = rest.map((doc) => doc.title).join(', ');
    const title = developmentTitle(development);
    const description = h('div', { class: 'git-cell git-cell--description' },
      h('strong', { class: 'git-row__title', title }, title),
      stateChip(development.state),
      development.live ? h('span', { class: 'git-state', style: `--status-dot: ${STATUS.done!.dot}; --status-text: ${STATUS.done!.text}` }, m.git_live()) : null,
      h('span', { class: 'git-row__meta' }, meta.join(' · ')),
      development.integrated && !row.expanded ? h('span', { class: 'visually-hidden' }, m.git_integrated()) : null,
      ...documents.slice(0, shown).map((doc) => h('button', { type: 'button', class: 'git-doc', tabindex: -1, title: m.git_document_open({ title: doc.title }), 'data-document-id': doc.documentId },
        icon('bx-book'), h('span', { class: 'git-doc__title' }, doc.title))),
      others > 0 ? h('span', { class: 'git-doc-more', title: unnamed > 0 ? m.git_documents_more({ names: restNames, count: unnamed }) : restNames }, `+${others}`) : null);
    const newest = row.commits[0];
    return [
      description,
      !development.known ? h('div', { class: 'git-cell git-cell--who' }, m.git_not_available()) : whoAgents(development.agents),
      tokenCell(development.known ? development.tokens : null),
      h('div', { class: 'git-cell git-cell--date' }, newest ? timeAgo(newest.date) : null),
      h('div', { class: 'git-cell git-cell--sha' },
        development.canMerge && development.known && development.state === 'done' && !development.integrated
          ? h('button', { type: 'button', class: 'cai-button git-merge', 'data-merge-work-item': development.workItemId,
            disabled: this.merging.has(development.workItemId),
            title: m.git_merge_action_title({ branch: this.graph!.defaultBranch }),
            'aria-label': m.git_merge_action_title({ branch: this.graph!.defaultBranch }) },
          this.merging.has(development.workItemId) ? m.git_merge_pending() : m.git_merge_action()) : null),
    ];
  }

  private async mergeDevelopment(workItemId: string): Promise<void> {
    const projectId = this.projectId;
    const visit = this.visits;
    const development = this.graph?.developments[workItemId];
    if (!projectId || !development?.canMerge || development.integrated || this.merging.has(workItemId)) return;
    const current = () => this.projectId === projectId && this.visits === visit && this.visible;
    const title = developmentTitle(development);
    this.reportMerge(workItemId, title, null);
    this.merging.add(workItemId);
    for (const button of this.list.querySelectorAll<HTMLButtonElement>('[data-merge-work-item]')) {
      if (button.dataset.mergeWorkItem === workItemId) { button.disabled = true; button.textContent = m.git_merge_pending(); }
    }
    try {
      const result = await this.d.client.integrate(workItemId);
      if (!current()) return;
      const branch = result.targetBranch;
      const messages = {
        completed: () => m.git_merge_completed({ branch }),
        nothing_to_integrate: () => m.git_merge_nothing({ branch }),
        conflict: m.git_merge_conflict,
        tests_failed: m.git_merge_tests_failed,
        checkout_dirty: m.git_merge_checkout_dirty,
      };
      this.reportMerge(workItemId, title, messages[result.state](), result.state !== 'completed' && result.state !== 'nothing_to_integrate', result.state === 'conflict' ? result.id : undefined);
    } catch (error) {
      if (current()) this.reportMerge(workItemId, title, errorText(error), true);
    } finally {
      try {
        if (current()) await this.reload();
      } finally {
        this.merging.delete(workItemId);
        if (current()) this.render();
      }
    }
  }

  private reportMerge(workItemId: string, title: string, message: string | null, failed = false, conflictId?: string): void {
    for (const entry of this.mergeFeedback.querySelectorAll<HTMLElement>('[data-merge-feedback]')) {
      if (entry.dataset.mergeFeedback === workItemId) entry.remove();
    }
    if (message === null) return;
    const open = h('button', { type: 'button', class: 'cai-button' }, m.git_card_open_task());
    open.addEventListener('click', () => this.d.openWorkItem(workItemId));
    const actions = h('div', { class: 'git-merge-feedback__actions' }, open);
    if (conflictId) {
      const resolve = h('button', { type: 'button', class: 'cai-button cai-button--dark', 'data-resolve-merge': workItemId, disabled: this.merging.has(workItemId) }, m.git_merge_resolve());
      resolve.addEventListener('click', () => void this.resolveMerge(workItemId, title, conflictId, resolve));
      actions.prepend(resolve);
    }
    this.mergeFeedback.append(h('div', {
      class: 'git-merge-feedback__item', 'data-merge-feedback': workItemId,
      'data-failed': String(failed), role: failed ? 'alert' : 'status',
    }, h('div', {}, h('strong', {}, title), h('p', {}, message)), actions));
  }

  private async resolveMerge(workItemId: string, title: string, conflictId: string, button: HTMLButtonElement): Promise<void> {
    if (this.merging.has(workItemId)) return;
    const projectId = this.projectId;
    const visit = this.visits;
    const current = () => this.projectId === projectId && this.visits === visit && this.visible;
    this.merging.add(workItemId);
    button.disabled = true;
    button.textContent = m.git_merge_resolve_pending();
    this.render();
    try {
      await this.d.client.resolveMerge(workItemId, conflictId);
      if (!current()) return;
      this.reportMerge(workItemId, title, m.git_merge_resolution_started());
      this.d.openWorkItem(workItemId);
    } catch (error) {
      if (current()) this.reportMerge(workItemId, title, errorText(error), true, conflictId);
    } finally {
      try { if (current()) await this.reload(); }
      finally {
        this.merging.delete(workItemId);
        if (current()) this.render();
      }
    }
  }

  // ---------------------------------------------------------------- selection and keys

  /** The row Tab reaches: the selected one, else the first. */
  private reachable(): string | null {
    return this.selected ?? this.rows[0]?.id ?? null;
  }

  /**
   * aria-selected on the selected row and the tab stop (the row Tab reaches, and after it its own
   * controls).
   */
  private applySelection(): void {
    const reachable = this.reachable();
    for (const [id, el] of this.rowEls) {
      el.setAttribute('aria-selected', String(id === this.selected));
      el.tabIndex = id === reachable ? 0 : -1;
      for (const control of el.querySelectorAll<HTMLElement>('button')) control.tabIndex = id === reachable ? 0 : -1;
    }
  }

  /**
   * Focuses a row; `scroll` brings it into view and opens its hover card (a person moved there),
   * else the list stays where it is and no card opens (a refresh hands the focus on).
   */
  private focusRow(rowId: string | null, scroll: boolean): void {
    const el = rowId === null ? undefined : this.rowEls.get(rowId);
    if (!el) return;
    if (scroll) el.focus({ preventScroll: false });
    else focusQuietly(el, { preventScroll: true });
  }

  /**
   * The person chose a row: a link still waiting for the commits (a reload failed) must not take the
   * selection later. A document chip opens its document and leaves the row as it is; the merge point
   * opens or closes the development.
   */
  private onClick(event: MouseEvent): void {
    const target = event.target as Element;
    const rowId = target.closest<HTMLElement>('.git-row')?.dataset.rowId;
    if (rowId === undefined) return;
    this.link = null;
    const merge = target.closest<HTMLElement>('[data-merge-work-item]');
    if (merge?.dataset.mergeWorkItem) { void this.mergeDevelopment(merge.dataset.mergeWorkItem); return; }
    const doc = target.closest<HTMLElement>('.git-doc');
    if (doc?.dataset.documentId) return this.d.openDocument(doc.dataset.documentId);
    const agent = target.closest<HTMLElement>('[data-agent-id]');
    if (agent?.dataset.agentId) return this.d.openAgent(agent.dataset.agentId);
    if (target.closest('.git-toggle')) return this.toggle(rowId, true);
    this.select(rowId);
    this.focusRow(rowId, true);
  }

  /**
   * The tree grid's keys (WAI-ARIA APG): Up, Down, Home and End move through the rows; Right opens
   * a folded development, Left closes an open one, or from a commit under it goes to its header;
   * Enter and Space open or close. They work from a row's own buttons too, except Enter and Space,
   * which a button turns into its own click.
   */
  private onKey(event: KeyboardEvent): void {
    const onButton = (event.target as Element).closest('button') !== null;
    if (onButton && (event.key === 'Enter' || event.key === ' ')) return;
    const current = (event.target as Element).closest<HTMLElement>('.git-row')?.dataset.rowId ?? this.selected;
    const index = this.rows.findIndex((row) => row.id === current);
    const row = this.rows[index];
    let next: number;
    switch (event.key) {
      case 'ArrowDown': next = Math.min(index + 1, this.rows.length - 1); break;
      case 'ArrowUp': next = Math.max(index - 1, 0); break;
      case 'Home': next = 0; break; // i18n-ignore: key names
      case 'End': next = this.rows.length - 1; break; // i18n-ignore
      case 'Enter': // i18n-ignore
      case ' ':
        event.preventDefault();
        this.link = null;
        if (current) this.toggle(current);
        return;
      case 'ArrowRight': // i18n-ignore
      case 'ArrowLeft': { // i18n-ignore
        event.preventDefault();
        if (!row) return;
        this.link = null;
        const open = event.key === 'ArrowRight';
        if (row.kind === 'development' && row.expanded !== open && !row.forced) return this.toggle(row.id);
        // Left from a commit listed under its open development: to that development's header.
        const header = !open && row.kind === 'commit' && row.indent && row.developmentId !== null ? `dev:${row.developmentId}` : null;
        if (header === null || !this.rowEls.has(header)) return;
        this.select(header);
        this.focusRow(header, true);
        return;
      }
      default: return;
    }
    event.preventDefault();
    // As a click does (onClick), moving on the list drops a link still waiting.
    this.link = null;
    const target = this.rows[next];
    if (!target) return;
    this.select(target.id);
    this.focusRow(target.id, true);
  }

  // ---------------------------------------------------------------- search

  /**
   * Marks the rows that match the search (`data-match`) and dims the others, which stay in the
   * graph and to assistive technology; says how many match, and that only the loaded commits are
   * searched while more can be loaded. A commit matches by its subject, its id from four
   * characters, its author or a co-author; a folded development by its title or any of its
   * commits, an open one's header by its title (its commits are rows of their own).
   */
  private applySearch(): void {
    const query = normalizeText(this.searchInput.value);
    const searching = query !== '';
    const matches = (row: GitRow): boolean => {
      if (row.kind === 'commit') return commitMatches(row.commit, query);
      if (row.kind === 'development') return normalizeText(developmentTitle(row.development)).includes(query) || (!row.expanded && row.commits.some((commit) => commitMatches(commit, query)));
      return false;
    };
    this.matches = [];
    for (const row of this.rows) {
      const el = this.rowEls.get(row.id);
      if (!el) continue;
      const hit = searching && matches(row);
      el.toggleAttribute('data-match', hit);
      el.classList.toggle('git-row--dim', searching && !hit);
      if (hit) this.matches.push(row.id);
    }
    const count = this.matches.length;
    this.searchCount.textContent = !searching ? '' : count ? m.git_search_count({ count }) : m.git_search_none();
    this.searchClear.hidden = this.searchInput.value === '';
    // The arrows show while searching, usable while something matches.
    for (const button of [this.searchPrevious, this.searchNext]) {
      button.hidden = !searching;
      button.disabled = count === 0;
    }
    this.searchNote.hidden = !(searching && this.graph?.hasMore);
  }

  private clearSearch(): void {
    this.searchInput.value = '';
    this.applySearch();
  }

  /** Selects the next match after the selected row (`step` -1: the one before), wrapping, and scrolls it into view. */
  private nextMatch(step: 1 | -1): void {
    if (this.matches.length === 0) return;
    const at = this.selected === null ? -1 : this.rows.findIndex((row) => row.id === this.selected);
    const indexes = this.matches.map((id) => this.rows.findIndex((row) => row.id === id));
    const target = step === 1
      ? indexes.find((index) => index > at) ?? indexes[0]!
      : [...indexes].reverse().find((index) => at !== -1 && index < at) ?? indexes[indexes.length - 1]!;
    // As choosing a row does, moving through the matches drops a link still waiting.
    this.link = null;
    this.select(this.rows[target]!.id);
  }
}
