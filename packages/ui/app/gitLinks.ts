/**
 * Deep links into the Git page (ai-dev-spec/GIT-VIEW-DESIGN.md "Navigation"): `#/git/item/<workItemId>`
 * opens it on a development, `#/git/commit/<sha>` on a commit. The Knowledge Base and the task modal
 * make them; main.ts reads them back for `GitPage.show`. Kept out of gitPage.ts, so the pages that
 * make a link do not load the Git page.
 */

/** What a deep link selects: a development (`#/git/item/<id>`) or a commit (`#/git/commit/<sha>`). */
export interface GitFocus {
  /** Opens the connection wizard; never authorizes login, creation or upload. */
  connect?: boolean;
  workItemId?: string;
  sha?: string;
}

/** The link that opens the Git page on a work item's development. */
export const gitItemHref = (workItemId: string): string => `#/git/item/${encodeURIComponent(workItemId)}`;

/** The link that opens the Git page on a commit. */
export const gitCommitHref = (sha: string): string => `#/git/commit/${encodeURIComponent(sha)}`;

/**
 * What a hash links to on the Git page; undefined for anything else. A commit id is read in lower
 * case, as git writes it; whether it can name a commit at all is the page's to say.
 */
export function gitFocus(hash: string): GitFocus | undefined {
  if (hash === '#/git/connect') return { connect: true };
  const [page, kind, id] = hash.replace(/^#\/?/, '').split('/');
  if (page !== 'git' || !id) return undefined;
  let value: string;
  try {
    value = decodeURIComponent(id);
  } catch {
    return undefined;
  }
  if (kind === 'item') return { workItemId: value };
  if (kind === 'commit') return { sha: value.toLowerCase() };
  return undefined;
}
