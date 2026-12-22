/**
 * Deep links to a task (`#/board/item/<workItemId>`), an Agent Hub conversation
 * (`#/hub/chat/<conversationId>`, or at one of its messages `#/hub/chat/<conversationId>/<messageId>`,
 * which a work item made from a Hub card links: server chat.ts messageRoute) and a Knowledge Base
 * document (`#/knowledge/doc/<documentId>`).
 * A development log links them (server devlog.ts writes the same routes, and the reading view keeps
 * them: src/markdown.ts `isAppRoute`); main.ts opens what they name. The Git page's own links are
 * in gitLinks.ts.
 */

export const taskHref = (workItemId: string): string => `#/board/item/${encodeURIComponent(workItemId)}`;
export const chatHref = (conversationId: string, messageId?: string): string =>
  `#/hub/chat/${encodeURIComponent(conversationId)}${messageId ? `/${encodeURIComponent(messageId)}` : ''}`;
export const documentHref = (documentId: string, version?: number): string => `#/knowledge/doc/${encodeURIComponent(documentId)}${version ? `/v/${version}` : ''}`;
export const roadmapHref = (itemId: string): string => `#/roadmap/item/${encodeURIComponent(itemId)}`;
export const errorTicketHref = (ticketId: string): string => `#/errors/ticket/${encodeURIComponent(ticketId)}`;
export const securityFindingHref = (findingId: string): string => `#/project-security/finding/${encodeURIComponent(findingId)}`;

/** The id a hash `#/<page>/<kind>/<id>` names (`at`: 3, the segment after it); undefined for anything else. */
function focus(hash: string, page: string, kind: string, at = 2, parts = at + 1): string | undefined {
  const segments = hash.replace(/^#\/?/, '').split('/');
  if (segments.length !== parts || segments[0] !== page || segments[1] !== kind || !segments[at]) return undefined;
  try {
    return decodeURIComponent(segments[at]);
  } catch {
    return undefined;
  }
}

export const taskFocus = (hash: string): string | undefined => focus(hash, 'board', 'item');
export const chatFocus = (hash: string): string | undefined => focus(hash, 'hub', 'chat') ?? focus(hash, 'hub', 'chat', 2, 4);
/** The message a conversation link opens at, when it names one. */
export const chatMessageFocus = (hash: string): string | undefined => focus(hash, 'hub', 'chat', 3);
export const documentVersionFocus = (hash: string): number | undefined => {
  const parts=hash.replace(/^#\/?/, '').split('/');
  return parts.length===5 && parts[0]==='knowledge' && parts[1]==='doc' && parts[3]==='v' && /^[1-9][0-9]*$/.test(parts[4]!) && Number.isSafeInteger(Number(parts[4])) ? Number(parts[4]) : undefined;
};
export const documentFocus = (hash: string): string | undefined => focus(hash, 'knowledge', 'doc') ?? (documentVersionFocus(hash) ? focus(hash,'knowledge','doc',2,5) : undefined);
export const roadmapFocus = (hash: string): string | undefined => focus(hash, 'roadmap', 'item');
export const errorTicketFocus = (hash: string): string | undefined => focus(hash, 'errors', 'ticket');
export const securityFindingFocus = (hash: string): string | undefined => focus(hash, 'project-security', 'finding');

export function shellFocus(hash: string): { kind: 'task'; projectId: string; taskId: string } | { kind: 'voice'; projectId: string } | null {
  const projectId = focus(hash, 'board', 'shell', 2, 4);
  const taskId = focus(hash, 'board', 'shell', 3, 4);
  if (projectId && taskId) return { kind: 'task', projectId, taskId };
  const voiceProject = focus(hash, 'hub', 'voice');
  return voiceProject ? { kind: 'voice', projectId: voiceProject } : null;
}
