/**
 * The rows of the Git page's commit list. Pure (no DOM); the page draws them and feeds the rows
 * with `node: true`, in this order, to the lane layout (`layoutGraph` in `gitLayout.ts`) with their
 * `id` and `parents`, so the rows come in the order the layout needs: child before parent, every
 * `parents` entry naming a row of this list (below its child) or, for a commit that is not loaded,
 * its sha. The page (`graphNodes` in `gitPage.ts`) adds the colours, and for a row on the default
 * branch's first-parent chain puts the parent the chain goes on to first and gives the lanes to its
 * parents their own colours (`laneColors`); the set of parents stays the same.
 *
 * Compact mode (the default) folds a development, all the loaded commits of one work item, into a
 * single `development` row, standing for the whole group on the graph: its parents are the folded
 * commits' parents that are not folded themselves. Expanding it lists the commits again, indented,
 * each in its own slot, under a `development` header row that has no dot. Commits are grouped by
 * their work item alone, whoever made them: a person's commit in a task worktree folds into its
 * development like the others. Commits without a development (a person's commit with no work
 * item trailer) are always rows of their own.
 */

import type { GitDevelopmentSummary, GitLogCommit, GitWorkingChanges } from '../src/client/api';

interface RowBase {
  /** The commit sha, `dev:<workItemId>` or `wip:<scope>`. */
  id: string;
  /**
   * Ids of the rows this one continues to, first parent first, for the lane layout: a parent that
   * is folded into a collapsed development row is that row's id, a parent that is not loaded stays
   * its sha. Never lists the row itself, nothing twice.
   */
  parents: string[];
  /** Whether the row is a node of the graph, with a dot. The only row without one is the header of an expanded development. */
  node: boolean;
}

export type GitRow =
  | (RowBase & { kind: 'wip'; changes: GitWorkingChanges })
  | (RowBase & {
      kind: 'commit';
      commit: GitLogCommit;
      /** The development the commit belongs to, if the page knows it; colours its dot. */
      developmentId: string | null;
      /** Shown under the header of its expanded development. */
      indent: boolean;
    })
  | (RowBase & {
      kind: 'development';
      development: GitDevelopmentSummary;
      /** All the loaded commits of the work item, newest first (the row's date is `commits[0]`'s), whether the row is expanded or not. */
      commits: GitLogCommit[];
      /** Its newest integration merge among them, if one is loaded: the row is integrated when there is one. */
      merge: GitLogCommit | null;
      /**
       * Collapsed (`false`): one row with a dot. Expanded (`true`): the header, `node: false` and
       * no parents; the commits follow in their own slots. A development whose commits cannot be
       * folded without breaking the order (another development's commits sit between them, as
       * when a dependent branch was integrated in the middle) is shown expanded, whatever was asked.
       */
      expanded: boolean;
      /**
       * An expanded development that asking to fold would leave open (see `expanded`): folding it
       * changes nothing, so the page offers no toggle. False for a collapsed row.
       */
      forced: boolean;
      /**
       * Collapsed, and one of its folded commits is an integration merge on the default branch's
       * first-parent chain (read from `page.defaultTip`): it came back into the default branch, so
       * the page draws it as a loop off the default lane, and its layout node drops its other
       * parents on the default chain (`graphNodes` in gitPage.ts). `parents` still lists them all,
       * for the order. False for an expanded development and for one still on its own lane.
       */
      loop: boolean;
    });

/**
 * Colours of the developments. Each carries white text (contrast of at least 4.5:1) and stays
 * visible as a 2 px line on white; none is close to the indigo accent (`--cai-accent`,
 * `#6366f1`), which belongs to the default branch.
 */
export const DEVELOPMENT_PALETTE: readonly string[] = [
  '#0f766e', // teal
  '#c2410c', // orange
  '#be185d', // pink
  '#0369a1', // sky
  '#15803d', // green
  '#a21caf', // fuchsia
  '#a16207', // amber
  '#7c2d12', // brown
];

/** A development's colour, the same for the same work item everywhere (FNV-1a over its id). */
export function developmentColor(workItemId: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < workItemId.length; i++) {
    hash = Math.imul(hash ^ workItemId.charCodeAt(i), 0x01000193);
  }
  return DEVELOPMENT_PALETTE[(hash >>> 0) % DEVELOPMENT_PALETTE.length]!;
}

/** The shas on the first-parent chain from `tip` through the loaded `commits`; empty when the tip is not loaded. */
export function firstParentChain(commits: GitLogCommit[], tip: string | null): Set<string> {
  const bySha = new Map(commits.map((commit) => [commit.sha, commit]));
  const chain = new Set<string>();
  let next = tip === null ? undefined : bySha.get(tip);
  while (next && !chain.has(next.sha)) {
    chain.add(next.sha);
    const parent = next.parents[0];
    next = parent === undefined ? undefined : bySha.get(parent);
  }
  return chain;
}

/** The subject prefix of an integration merge (`Integrate: <title>`, packages/server/src/integration.ts). */
const INTEGRATION_MERGE = 'Integrate: '; // i18n-ignore: matched against git commit subjects, never shown

const isIntegrationMerge = (commit: GitLogCommit) => commit.subject.startsWith(INTEGRATION_MERGE);

/** The loaded commits of one work item. */
interface Group {
  development: GitDevelopmentSummary;
  /** Newest first, as on the page. */
  commits: GitLogCommit[];
  merge: GitLogCommit | null;
  /** The page index of its newest commit. */
  top: number;
}

/** A row waiting to be placed; `key` is where it would stand in the page's own order. */
interface Item {
  row: GitRow;
  key: number;
  /** The work item of a commit row whose development is listed open (not folded). */
  openedBy: string | null;
}

/** Ids a row points at: the visible id of each parent, once, and never the row itself. */
const parentIds = (parents: string[], self: string, visible: (sha: string) => string): string[] =>
  [...new Set(parents.map(visible))].filter((id) => id !== self);

/**
 * Puts the items in child-before-parent order, the lowest `key` first among those whose children
 * are all placed, so rows that need no moving stay in the page's order. Items that cannot be
 * placed (they lie on a cycle, or below one) are returned as `stuck`.
 */
function sequence(items: Item[]): { ordered: Item[]; stuck: Item[] } {
  const byId = new Map(items.map((item) => [item.row.id, item]));
  const childrenLeft = new Map(items.map((item) => [item.row.id, 0]));
  for (const item of items) {
    for (const parent of item.row.parents) if (byId.has(parent)) childrenLeft.set(parent, (childrenLeft.get(parent) ?? 0) + 1);
  }

  const ready: Item[] = [];
  const queue = (item: Item) => {
    const at = ready.findIndex((other) => other.key > item.key);
    ready.splice(at === -1 ? ready.length : at, 0, item);
  };
  items.filter((item) => childrenLeft.get(item.row.id) === 0).forEach(queue);

  const ordered: Item[] = [];
  for (let item = ready.shift(); item; item = ready.shift()) {
    ordered.push(item);
    for (const parent of item.row.parents) {
      const next = byId.get(parent);
      if (!next) continue;
      const left = (childrenLeft.get(parent) ?? 0) - 1;
      childrenLeft.set(parent, left);
      if (left === 0) queue(next);
    }
  }
  const placed = new Set(ordered);
  return { ordered, stuck: items.filter((item) => !placed.has(item)) };
}

/** The work item of the topmost collapsed development row that lies on a cycle among the stuck items. */
function developmentOnCycle(stuck: Item[]): string | null {
  const byId = new Map(stuck.map((item) => [item.row.id, item]));
  const reachesItself = (start: Item): boolean => {
    const seen = new Set<string>();
    const todo = [...start.row.parents];
    for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
      if (id === start.row.id) return true;
      const next = byId.get(id);
      if (next && !seen.has(id)) {
        seen.add(id);
        todo.push(...next.row.parents);
      }
    }
    return false;
  };
  for (const item of [...stuck].sort((a, b) => a.key - b.key)) {
    if (item.row.kind === 'development' && reachesItself(item)) return item.row.development.workItemId;
  }
  return null;
}

/**
 * The page's rows, uncommitted changes first (in the order given) and then the commits. `expanded`
 * holds the work item ids of the developments to list open; with `compact` off no development is
 * folded and every commit is a row. `page.defaultTip` is not needed to fold (a development folds
 * wherever its commits are); it tells which folded developments came back into the default branch
 * (`loop`).
 *
 * A collapsed development row stands at the slot of its newest commit, or below the last row that
 * continues to one of its commits (a manual commit on top of its branch, the uncommitted changes
 * of its worktree) if that is lower, and above every row it continues to.
 */
export function buildRows(
  page: { commits: GitLogCommit[]; developments: Record<string, GitDevelopmentSummary>; defaultTip: string | null },
  changes: GitWorkingChanges[],
  expanded: ReadonlySet<string>,
  compact: boolean,
): GitRow[] {
  // Trailers are free text (a clone of someone else's repository can name any work item), so look up own keys only.
  const developmentOf = (commit: GitLogCommit): GitDevelopmentSummary | null =>
    commit.workItemId !== null && Object.hasOwn(page.developments, commit.workItemId) ? page.developments[commit.workItemId] ?? null : null;
  const wipRow = (change: GitWorkingChanges, visible: (sha: string) => string): GitRow => {
    const id = `wip:${change.scope}`;
    return { kind: 'wip', id, parents: parentIds(change.head === null ? [] : [change.head], id, visible), node: true, changes: change };
  };
  const commitRow = (commit: GitLogCommit, visible: (sha: string) => string, indent: boolean): GitRow => ({
    kind: 'commit',
    id: commit.sha,
    parents: parentIds(commit.parents, commit.sha, visible),
    node: true,
    commit,
    developmentId: developmentOf(commit)?.workItemId ?? null,
    indent,
  });

  if (!compact) {
    const same = (sha: string) => sha;
    return [...changes.map((change) => wipRow(change, same)), ...page.commits.map((commit) => commitRow(commit, same, false))];
  }

  const groups = new Map<string, Group>();
  page.commits.forEach((commit, index) => {
    const development = developmentOf(commit);
    if (!development) return;
    const group = groups.get(development.workItemId) ?? { development, commits: [], merge: null, top: index };
    groups.set(development.workItemId, group);
    group.commits.push(commit);
    if (group.merge === null && isIntegrationMerge(commit)) group.merge = commit;
  });
  const chain = firstParentChain(page.commits, page.defaultTip);
  const loops = new Set([...groups].flatMap(([workItemId, group]) => (group.commits.some((c) => chain.has(c.sha) && isIntegrationMerge(c)) ? [workItemId] : [])));

  /** The rows with the given developments folded, in layout order. */
  const arrange = (collapsed: ReadonlySet<string>) => {
    const foldedInto = new Map<string, string>();
    for (const [workItemId, group] of groups) {
      if (collapsed.has(workItemId)) for (const commit of group.commits) foldedInto.set(commit.sha, `dev:${workItemId}`);
    }
    const visible = (sha: string) => foldedInto.get(sha) ?? sha;

    const items: Item[] = changes.map((change, index) => ({ row: wipRow(change, visible), key: index, openedBy: null }));
    page.commits.forEach((commit, index) => {
      if (foldedInto.has(commit.sha)) return;
      const development = developmentOf(commit);
      items.push({ row: commitRow(commit, visible, development !== null), key: changes.length + index, openedBy: development?.workItemId ?? null });
    });
    for (const [workItemId, group] of groups) {
      if (!collapsed.has(workItemId)) continue;
      const id = `dev:${workItemId}`;
      const parents = parentIds(group.commits.flatMap((commit) => commit.parents), id, visible);
      const row: GitRow = {
        kind: 'development', id, parents, node: true, development: group.development, commits: group.commits, merge: group.merge,
        expanded: false, forced: false, loop: loops.has(workItemId),
      };
      items.push({ row, key: changes.length + group.top, openedBy: null });
    }
    return sequence(items);
  };

  // Fold what is asked. Where that breaks the order (a loop through another development's commits),
  // open the topmost development on the loop and try again; every pass opens one more.
  const fold = (asked: Iterable<string>) => {
    const collapsed = new Set(asked);
    let { ordered, stuck } = arrange(collapsed);
    while (stuck.length > 0) {
      const onCycle = developmentOnCycle(stuck);
      if (onCycle === null) break;
      collapsed.delete(onCycle);
      ({ ordered, stuck } = arrange(collapsed));
    }
    return { collapsed, ordered, stuck };
  };
  const notAsked = [...groups.keys()].filter((workItemId) => !expanded.has(workItemId));
  const { collapsed, ordered, stuck } = fold(notAsked);
  const openedAnyway = notAsked.some((workItemId) => !collapsed.has(workItemId));

  /**
   * Whether asking to fold an open development leaves it open: what folding it would give. When
   * nothing had to be opened and its commits stand together in the order, folding them into one
   * row cannot make a loop, so that answer needs no second pass.
   */
  const forced = (workItemId: string): boolean => {
    if (!expanded.has(workItemId)) return true;
    const at = ordered.flatMap((item, index) => (item.openedBy === workItemId ? [index] : []));
    const together = at.length > 0 && at[at.length - 1]! - at[0]! === at.length - 1;
    if (!openedAnyway && stuck.length === 0 && together) return false;
    return !fold([...notAsked, workItemId]).collapsed.has(workItemId);
  };

  // Only a page that is not in child-before-parent order leaves anything stuck here; keep its rows, in the page's order.
  const items = [...ordered, ...stuck.sort((a, b) => a.key - b.key)];

  const rows: GitRow[] = [];
  const headed = new Set<string>();
  for (const item of items) {
    const group = item.openedBy === null ? undefined : groups.get(item.openedBy);
    if (group && item.openedBy !== null && !headed.has(item.openedBy)) {
      headed.add(item.openedBy);
      rows.push({
        kind: 'development', id: `dev:${item.openedBy}`, parents: [], node: false,
        development: group.development, commits: group.commits, merge: group.merge, expanded: true, forced: forced(item.openedBy), loop: false,
      });
    }
    rows.push(item.row);
  }
  return rows;
}
