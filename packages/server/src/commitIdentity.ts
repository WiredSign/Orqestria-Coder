/**
 * Who Orqestria's own commits are by. The linked address belongs to Orqestria's account on the Git
 * hosts, so its name there leads to Orqestria; with the setting `commits.linkAuthor` off, commits
 * carry a local address no host can link.
 */
import type { Db } from './db.ts';

const LINKED_EMAIL = 'noreply@orqestria.com';
const LOCAL_EMAIL = 'orqestria@localhost';

/** Every address Orqestria has signed its commits with; the last is from before its rename. */
export const RUNTIME_EMAILS: ReadonlySet<string> = new Set([LINKED_EMAIL, LOCAL_EMAIL, 'codersai@localhost']);

/** The `-c` options that sign a commit as Orqestria, as the person's setting says now (on by default). */
export function commitIdentity(db?: Db): string[] {
  const row = db?.prepare("SELECT value FROM settings WHERE key = 'commits.linkAuthor'").get() as { value: string } | undefined;
  return ['-c', 'user.name=Orqestria', '-c', `user.email=${row?.value === 'false' ? LOCAL_EMAIL : LINKED_EMAIL}`];
}
