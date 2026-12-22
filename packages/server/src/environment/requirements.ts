/**
 * What a project needs from its development environment, in neutral terms (spec section 5): the
 * program's name as it is called anywhere, a version range, extensions, and optional per-source
 * hints that only their source reads. Nothing here names a provider or a machine.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';

export interface ToolRequirement {
  name: string;
  /** A range: `24`, `8.4`, `>=8.3`, `<9`, combined with a space. */
  version?: string;
  extensions?: string[];
  /** A source's own package name where it differs from `name`: `{ nix: 'ffmpeg-full' }`. */
  hints?: Record<string, string>;
}

export interface ServiceRequirement { id: string; type: 'valkey'; version?: string }

export interface EnvironmentRequirements { tools: ToolRequirement[]; services: ServiceRequirement[] }

const NAME = /^[a-z0-9][a-z0-9._+-]{0,63}$/;
const SOURCE = /^[a-z][a-z0-9-]{0,30}$/;
const PART = /^(>=|<=|>|<|=)?(\d+(?:\.\d+){0,2})$/;

export function validRange(range: string): boolean {
  const parts = range.split(' ');
  return parts.length > 0 && parts.length <= 4 && parts.every((part) => PART.test(part));
}

const numbers = (version: string) => version.split('.').map(Number);

function compare(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** Whether `version` (`24.22.1`) is in `range`; a bare part is a prefix (`8.4` is any 8.4.x). */
export function satisfies(version: string, range: string | undefined): boolean {
  if (!range) return true;
  const have = numbers(version);
  return range.split(' ').every((part) => {
    const match = PART.exec(part);
    if (!match) return false;
    const want = numbers(match[2]!);
    const order = compare(have, want);
    switch (match[1]) {
      case '>=': return order >= 0;
      case '<=': return order <= 0;
      case '>': return order > 0;
      case '<': return order < 0;
      case '=': return order === 0;
      default: return want.every((n, i) => have[i] === n);
    }
  });
}

const name = z.string().regex(NAME);
const range = z.string().max(64).refine(validRange);

export const toolRequirementSchema = z.object({
  name,
  version: range.optional(),
  extensions: z.array(name).max(50).optional(),
  hints: z.record(z.string().regex(SOURCE), name).optional(),
}).strict();

export const environmentSchema = z.object({
  tools: z.array(toolRequirementSchema).max(50).default([]),
  services: z.array(z.object({ id: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/), type: z.literal('valkey'), version: range.optional() }).strict()).max(10).default([]),
}).strict();

function sortedObject(record: Record<string, string> | undefined): Record<string, string> | undefined {
  return record ? Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b))) : undefined;
}

/** The same needs in any order give the same key; any change gives another. */
export function requirementKey(needs: EnvironmentRequirements): string {
  const tools = [...needs.tools]
    .map((tool) => ({ name: tool.name, version: tool.version ?? null, extensions: [...(tool.extensions ?? [])].sort(), hints: sortedObject(tool.hints) ?? null }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const services = [...needs.services].map((s) => ({ id: s.id, type: s.type, version: s.version ?? null })).sort((a, b) => a.id.localeCompare(b.id));
  return createHash('sha256').update(JSON.stringify({ tools, services })).digest('hex');
}
