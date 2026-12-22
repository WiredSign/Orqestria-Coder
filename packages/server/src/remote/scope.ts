/**
 * Declarative channel capability policy (`remote_owner` scope) for E2EE Remote Control sessions.
 *
 * Even after strong 2FA + Ed25519 + X25519/AES-256-GCM authentication, a companion phone or browser
 * operates inside an explicit workspace capability boundary:
 * - Allowed: inspecting projects, Agent Hub / Cortex chat, board & work items, human approvals and
 *   unblock answers, read-only git status & diffs, attachments, previews, and live SSE events.
 * - Refused (fail-closed `403 forbidden`): host administration, arbitrary folder browsing (`fs`),
 *   registering new host directories, opening Finder/Explorer, raw secrets/API keys/passwords,
 *   MCP/CLI installs, publishing credentials, licence changes, and reconfiguring Remote Control itself.
 */
import type { IncomingMessage } from 'node:http';

const REMOTE_REQUEST = Symbol('orqestria.remote.request');

export function markRemoteRequest(req: IncomingMessage): void {
  (req as IncomingMessage & { [REMOTE_REQUEST]?: boolean })[REMOTE_REQUEST] = true;
}

export function isRemoteRequest(req: IncomingMessage): boolean {
  return (req as IncomingMessage & { [REMOTE_REQUEST]?: boolean })[REMOTE_REQUEST] === true;
}

interface AllowedPattern {
  method: string;
  regex: RegExp;
}

const ALLOWED_SPECS: ReadonlyArray<readonly [string, string]> = [
  // Health, power & overview
  ['GET', '/api/health'],
  ['GET', '/api/power'],
  ['PUT', '/api/power'],
  ['GET', '/api/system/load'],
  ['GET', '/api/project-overview'],
  ['GET', '/api/projects'],
  ['GET', '/api/projects/:projectId'],
  ['POST', '/api/projects/:projectId/pause'],
  ['POST', '/api/projects/:projectId/resume'],

  // Events & live SSE stream
  ['GET', '/api/events'],
  ['GET', '/api/events/stream'],

  // Team & Agent Hub / Cortex
  ['GET', '/api/agents'],
  ['GET', '/api/projects/:projectId/agents'],
  ['GET', '/api/chat/cortex'],
  ['GET', '/api/projects/:projectId/chat'],
  ['POST', '/api/projects/:projectId/chat'],
  ['GET', '/api/chat/:conversationId'],
  ['DELETE', '/api/chat/:conversationId'],
  ['POST', '/api/chat-messages/:messageId/cancel'],
  ['POST', '/api/chat-messages/:messageId/plan'],
  ['POST', '/api/chat-messages/:messageId/proposals'],
  ['POST', '/api/chat-messages/:messageId/proposals/:index'],
  ['POST', '/api/chat-tasks/:taskId/choose'],
  ['POST', '/api/chat-tasks/:taskId/answer'],
  ['POST', '/api/chat-tasks/:taskId/unblock'],
  ['POST', '/api/chat-tasks/:taskId/dismiss'],
  ['POST', '/api/chat-tasks/:taskId/cancel'],
  ['POST', '/api/chat-tasks/:taskId/continue'],
  ['GET', '/api/projects/:projectId/hub/suggestions'],

  // Board, work items, runs, previews, attachments & approvals
  ['GET', '/api/projects/:projectId/board'],
  ['GET', '/api/projects/:projectId/work-items'],
  ['POST', '/api/projects/:projectId/work-items'],
  ['GET', '/api/work-items/:workItemId'],
  ['GET', '/api/work-items/:workItemId/run'],
  ['GET', '/api/work-items/:workItemId/conversation'],
  ['POST', '/api/work-items/:workItemId/comments'],
  ['POST', '/api/work-items/:workItemId/start'],
  ['POST', '/api/work-items/:workItemId/pause'],
  ['POST', '/api/work-items/:workItemId/resume'],
  ['POST', '/api/work-items/:workItemId/cancel'],
  ['POST', '/api/work-items/:workItemId/transition'],
  ['GET', '/api/work-items/:workItemId/attachments'],
  ['GET', '/api/work-items/:workItemId/previews'],
  ['GET', '/api/attachments/:attachmentId'],
  ['GET', '/api/attachments/:attachmentId/content'],
  ['GET', '/api/artifacts/:artifactId'],
  ['GET', '/api/projects/:projectId/approvals'],
  ['POST', '/api/approvals/:approvalId/decision'],

  // Read-only Git & worktree diffs
  ['GET', '/api/projects/:projectId/git/status'],
  ['GET', '/api/projects/:projectId/git/changes'],
  ['GET', '/api/projects/:projectId/git/changes/diff'],
  ['GET', '/api/projects/:projectId/git/graph'],
  ['GET', '/api/projects/:projectId/git/commits/:sha'],
  ['GET', '/api/projects/:projectId/git/commits/:sha/diff'],
  ['GET', '/api/projects/:projectId/git/developments/:workItemId'],
  ['GET', '/api/work-items/:workItemId/worktree'],
  ['GET', '/api/worktrees/:worktreeId'],
  ['GET', '/api/worktrees/:worktreeId/diff'],
  ['GET', '/api/worktrees/:worktreeId/commits'],
  ['GET', '/api/worktrees/:worktreeId/commits/:sha'],

  // Agent portraits
  ['GET', '/avatars/:file'],
];

const COMPILED: readonly AllowedPattern[] = ALLOWED_SPECS.map(([method, pattern]) => ({
  method,
  regex: new RegExp(`^${pattern.replace(/:([a-zA-Z]+)/g, '([^/]+)')}$`),
}));

export function allowRemoteRequest(method: string, pathname: string): boolean {
  const upper = method.toUpperCase();
  for (const entry of COMPILED) {
    if (entry.method === upper && entry.regex.test(pathname)) return true;
  }
  return false;
}

/**
 * Phone access on the computer's own hostname (remote/phone): a device that paired by a code accepted
 * on the computer and signs in with its passkey, over TLS that ends on this computer. It works like the
 * person at the computer (the owner settled this on 2026-12-11), with three things kept closed:
 * - Remote Control and phone access themselves, so a phone cannot widen or hand out access;
 * - minting new owner credentials (a browser owner link, an external-agent token);
 * - the computer's folders (browsing them, choosing one, opening Finder/Explorer).
 */
const DEVICE_DENIED: readonly RegExp[] = [
  /^\/api\/(remote|phone)(\/|$)/,
  /^\/api\/(owner-session|external-access)(\/|$)/,
  /^\/api\/fs(\/|$)/,
  /^\/api\/setup\/(folder|choose-folder)$/,
  /^\/api\/projects\/[^/]+\/open-folder$/,
];

export function allowDeviceRequest(_method: string, pathname: string): boolean {
  // Fail closed on anything that is not a plain path.
  if (!pathname.startsWith('/') || pathname.includes('/..') || pathname.includes('//') || pathname.includes('\\')) return false;
  return !DEVICE_DENIED.some((rule) => rule.test(pathname));
}
