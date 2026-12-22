import { createHash } from 'node:crypto';
import { m } from '@orqestria/i18n';
import { DENIED_FOLDERS } from './config.ts';
import { DomainError } from './errors.ts';
import { gitSync } from './git.ts';
import { isPrivateSourcePart } from './sourceExclusions.ts';
import type { KnowledgeSourceRef } from './knowledgeReliability.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
export interface KnowledgeSection {
  id: string; headingPath: string[]; contentHash: string; startLine: number; endLine: number; length: number;
  content: string;
}

/** Syntax-only Markdown segmentation. Fenced examples cannot create headings or instructions. */
export function knowledgeSections(content: string): KnowledgeSection[] {
  const lines = content.match(/[^\n]*\n|[^\n]+$/g) ?? []; // keyword-ok: lossless text line syntax
  const starts: Array<{ index: number; headings: string[] }> = [{ index: 0, headings: [] }];
  const headings: string[] = [];
  let fence: { char: string; length: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line); // keyword-ok: Markdown fence syntax
    if (marker) {
      if (!fence) fence = { char: marker[1]![0]!, length: marker[1]!.length };
      else if (marker[1]![0] === fence.char && marker[1]!.length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line); // keyword-ok: Markdown ATX heading syntax
    if (!heading) continue;
    const depth = heading[1]!.length;
    headings.length = depth - 1; headings.push(heading[2]!);
    const next = { index: i, headings: headings.filter(Boolean) };
    if (i === 0) starts[0] = next; else starts.push(next);
  }
  const duplicates = new Map<string, number>();
  return starts.map((start, i) => {
    const end = starts[i + 1]?.index ?? lines.length;
    const text = lines.slice(start.index, end).join('');
    const contentHash = hash(text), key = hash(JSON.stringify([start.headings, contentHash]));
    const occurrence = duplicates.get(key) ?? 0; duplicates.set(key, occurrence + 1);
    return { id: `${key.slice(0, 24)}:${occurrence}`, headingPath: start.headings, contentHash, startLine: start.index + 1, endLine: end, length: text.length, content: text };
  });
}

/** Reads one explicitly registered regular Git blob, never the working copy or a URL. */
export function repositoryKnowledgeSource(repoPath: string, commit: string | null, path: string): { content: string; source: KnowledgeSourceRef } {
  const invalid = () => new DomainError('validation_error', m.srv_knowledge_source_invalid());
  const parts = path.split('/');
  if (!commit || !path || path.length > 1024 || path.startsWith('/') || path.includes('\\') || path.includes('\0')
    || parts.some(part => !part || part === '.' || part === '..' || isPrivateSourcePart(part) || [...DENIED_FOLDERS, '.git', '.ssh', '.aws', 'node_modules'].includes(part))) throw invalid();
  const tree = gitSync(repoPath, ['ls-tree', '-z', commit, '--', path]);
  const entry = tree ? /^(100644|100755) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/.exec(tree) : null; // keyword-ok: machine Git tree mode, object ID and path
  if (!entry || entry[3] !== path) throw invalid();
  const content = gitSync(repoPath, ['cat-file', 'blob', entry[2]!], { maxBuffer: 1024 * 1024 });
  if (content === null || content.includes('\0')) throw invalid();
  return { content, source: { kind: 'repository', commit, path, blob: entry[2]! } };
}
