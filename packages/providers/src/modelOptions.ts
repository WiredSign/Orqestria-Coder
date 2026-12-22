/**
 * Model versions and effort levels as the Agent Hub's model drop-up offers them (ContentTrail's
 * Thinking drop-up): one entry per version, its effort levels lowest first.
 */
import { EFFORT_ORDER, type ModelOption } from './types.ts';

/** Effort levels in EFFORT_ORDER, unknown ones last, without duplicates. */
export function orderEfforts(levels: Iterable<string>): string[] {
  const rank = (level: string) => {
    const i = (EFFORT_ORDER as readonly string[]).indexOf(level);
    return i < 0 ? EFFORT_ORDER.length : i;
  };
  return [...new Set(levels)].sort((a, b) => rank(a) - rank(b));
}

/** "claude-opus-5-5" -> "Claude Opus 5.5", "gemini-3.8-flash" -> "Gemini 3.8 Flash", "gpt-oss-120b" -> "GPT OSS 120B". */
export function modelLabel(id: string): string {
  const words = id.replace(/(\d+)-(\d+)(?=$|-)/g, '$1.$2').split('-').filter(Boolean);
  return words.map((w) => (/^(gpt|oss)$/i.test(w) ? w.toUpperCase() : /^\d+b$/i.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
}

const SUFFIX = new RegExp(`^(.+)-(${EFFORT_ORDER.join('|')})$`);

/** Antigravity-style lists with one model per effort ("…-low", "…-high"), folded per version. */
export function foldEffortVariants(models: string[], preferred = 'medium'): ModelOption[] {
  const groups = new Map<string, string[]>();
  for (const model of models) {
    const m = SUFFIX.exec(model);
    const base = m ? m[1]! : model;
    const levels = groups.get(base) ?? [];
    if (m) levels.push(m[2]!);
    groups.set(base, levels);
  }
  return [...groups].map(([id, levels]) => {
    const efforts = orderEfforts(levels);
    return { id, label: modelLabel(id), efforts, defaultEffort: efforts.length ? (efforts.includes(preferred) ? preferred : efforts[0]!) : null };
  });
}
