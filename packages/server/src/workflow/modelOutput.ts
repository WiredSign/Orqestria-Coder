import type { z } from 'zod';

/**
 * Parses a block a model wrote. Text that only runs past its length limit is shortened to fit
 * (ending in "…") and parsed again: a sound answer that says too much never stops a run
 * (owner, 2026-11-06). Every other problem, a wrong value or too many items, still fails.
 */
export function parseModelOutput<T extends z.ZodType>(schema: T, value: unknown): ReturnType<T['safeParse']> {
  const first = schema.safeParse(value) as ReturnType<T['safeParse']>;
  if (first.success || !first.error.issues.every(longText)) return first;
  const copy = structuredClone(value) as Record<PropertyKey, unknown>;
  for (const issue of first.error.issues) {
    const max = Number((issue as { maximum?: number | bigint }).maximum);
    const parent = issue.path.slice(0, -1).reduce<unknown>((at, key) => (at as Record<PropertyKey, unknown>)?.[key as PropertyKey], copy) as Record<PropertyKey, unknown> | undefined;
    const key = issue.path.at(-1) as PropertyKey | undefined;
    if (!parent || key === undefined || typeof parent[key] !== 'string') return first;
    parent[key] = `${(parent[key] as string).slice(0, Math.max(0, max - 1)).trimEnd()}…`;
  }
  return schema.safeParse(copy) as ReturnType<T['safeParse']>;
}

function longText(issue: z.core.$ZodIssue): boolean {
  return issue.code === 'too_big' && (issue as { origin?: string }).origin === 'string' && issue.path.length > 0;
}
