import type { ServerAgent } from '../../src/client/api';

export const CORTEX = 'Cortex'; // i18n-ignore

/**
 * Every @-mention of a team member in a text, as the server reads them (chat.ts mentionedAgents):
 * at a word start, whole names, longer names first where they overlap.
 */
export function findMentions<T extends { name: string }>(text: string, agents: T[]): Array<{ start: number; end: number; agent: T }> {
  const hits: Array<{ start: number; end: number; agent: T }> = [];
  for (const agent of [...agents].filter((a) => a.name.trim()).sort((a, b) => b.name.length - a.name.length)) {
    const name = agent.name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(^|[^\\p{L}\\p{N}_@])(@${name})(?![\\p{L}\\p{N}_])`, 'giu');
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const start = m.index + m[1]!.length;
      const end = start + m[2]!.length;
      if (!hits.some((hit) => start < hit.end && end > hit.start)) hits.push({ start, end, agent });
    }
  }
  return hits.sort((a, b) => a.start - b.start);
}

/** References in displayed prose; the composer's @ picker keeps its own matching rules. */
export function findAgentReferences(text: string, agents: ServerAgent[]): Array<{ start: number; end: number; agent: ServerAgent }> {
  const protectedRanges: Array<{ start: number; end: number }> = [];
  // User messages are plain text, so protect their literal code spans as well as rendered code nodes.
  for (const hit of text.matchAll(/```[\s\S]*?(?:```|$)|`[^`\n]*(?:`|$)/g)) {
    protectedRanges.push({ start: hit.index, end: hit.index + hit[0].length });
  }
  for (const token of text.matchAll(/\S+/g)) {
    if (/[/\\]|[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+|[\p{L}\p{N}_-]+\.[\p{L}\p{N}_-]+|^(?:https?|ftp|file|mailto|tel|urn|data):/iu.test(token[0])) {
      protectedRanges.push({ start: token.index, end: token.index + token[0].length });
    }
  }
  const names = new Map<string, Set<string>>();
  for (const agent of agents) {
    const key = agent.name.trim().toLowerCase();
    const ids = names.get(key) ?? new Set<string>();
    ids.add(agent.id);
    names.set(key, ids);
  }
  const hits: Array<{ start: number; end: number; agent: ServerAgent }> = [];
  const claimed: Array<{ start: number; end: number }> = [];
  for (const agent of [...agents].filter(a => a.name.trim()).sort((a, b) => b.name.trim().length - a.name.trim().length)) {
    const name = agent.name.trim();
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const expression = new RegExp(`(^|[^\\p{L}\\p{N}\\p{M}_@])(@?${escaped})(?![\\p{L}\\p{N}\\p{M}_])`, 'giu');
    for (const match of text.matchAll(expression)) {
      const visible = match[2]!;
      if (!visible.startsWith('@') && visible !== name) continue;
      const start = match.index + match[1]!.length, end = start + visible.length;
      if ([...protectedRanges, ...claimed].some(range => start < range.end && end > range.start)) continue;
      // An ambiguous full name also reserves its span, so a shorter known name cannot replace it.
      claimed.push({ start, end });
      if (name.toLowerCase() === CORTEX.toLowerCase() || names.get(name.toLowerCase())!.size !== 1) continue;
      hits.push({ start, end, agent });
    }
  }
  return hits.sort((a, b) => a.start - b.start);
}

/** The agent or skill query being typed right before the caret, or null. */
export function mentionQuery(text: string, caret: number, trigger: '@' | '/' = '@'): { start: number; query: string } | null {
  const pattern = trigger === '@' ? /(^|[\s(])@([\p{L}\p{N}_ .-]{0,30})$/u : /(^|[\s(])\/([\p{L}\p{N}_ .:-]*)$/u;
  const m = pattern.exec(text.slice(0, caret));
  if (!m) return null;
  // A finished name followed by a space ends the mention; one space inside a name ("Maya Lin") is fine.
  if (/\s{2}|[.]$/.test(m[2]!)) return null;
  return { start: m.index + m[1]!.length, query: m[2]! };
}
