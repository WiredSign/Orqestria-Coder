/**
 * Small text helpers shared by Knowledge Base search, context assembly, consistency checks and
 * dynamic skill selection. Hungarian and English stopwords, because both are used in projects.
 */

const STOPWORDS = new Set([
  // English
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'do', 'does', 'for', 'from', 'has', 'have', 'how', 'if', 'in',
  'into', 'is', 'it', 'its', 'must', 'not', 'of', 'on', 'or', 'should', 'so', 'that', 'the', 'their', 'then', 'there',
  'these', 'this', 'to', 'use', 'used', 'using', 'was', 'we', 'when', 'which', 'will', 'with', 'you', 'your', 'all',
  'any', 'add', 'make', 'new', 'one', 'also', 'only', 'more', 'other', 'than', 'each', 'out', 'about',
  // Hungarian
  'az', 'egy', 'és', 'es', 'hogy', 'nem', 'is', 'de', 'meg', 'ha', 'mint', 'van', 'vagy', 'kell', 'ez', 'ezt', 'azt',
  'csak', 'már', 'mar', 'még', 'meg', 'minden', 'amely', 'ami', 'aki', 'akkor', 'itt', 'ott', 'lesz', 'lehet', 'nincs',
]);

function fold(word: string): string {
  return word.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

/** Distinct significant words, diacritics folded, in order of first appearance. */
export function keywords(text: string, max = 24): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}_-]*/gu)) {
    const word = fold(match[0]).replace(/[-_]+$/g, '');
    if (word.length < 3 || STOPWORDS.has(word) || /^\d+$/.test(word) || seen.has(word)) continue;
    seen.add(word);
    out.push(word);
    if (out.length >= max) break;
  }
  return out;
}

/** Occurrences of every significant word (diacritics folded), in order of first appearance; URLs are skipped. */
export function termCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const match of text.replace(/\bhttps?:\/\/\S+/g, ' ').matchAll(/[\p{L}\p{N}][\p{L}\p{N}_-]*/gu)) {
    const word = fold(match[0]).replace(/[-_]+$/g, '');
    if (word.length < 3 || STOPWORDS.has(word) || /^\d+$/.test(word)) continue;
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return counts;
}

/**
 * An FTS5 MATCH expression built from free text. User input never reaches FTS5 syntax directly:
 * every token is quoted, so operators and column filters in the input are inert.
 */
export function ftsQuery(text: string, mode: 'all' | 'any', max = 12): string | null {
  const tokens = keywords(text, max).map((t) => `"${t.replace(/"/g, '')}"*`);
  if (!tokens.length) return null;
  return tokens.join(mode === 'all' ? ' ' : ' OR ');
}

/** Word shingles of a text (the first 20 000 characters), for repeated similarity checks. */
export function shingles(text: string, size = 4): Set<string> {
  text = text.slice(0, 20_000);
  const words = text.split(/\s+/).map(fold).filter(Boolean);
  const out = new Set<string>();
  if (words.length <= size) {
    if (words.length) out.add(words.join(' '));
    return out;
  }
  for (let i = 0; i + size <= words.length; i++) out.add(words.slice(i, i + size).join(' '));
  return out;
}

/** Jaccard similarity of two shingle sets. */
export function jaccard(sa: Set<string>, sb: Set<string>): number {
  if (!sa.size && !sb.size) return 1;
  const [small, large] = sa.size <= sb.size ? [sa, sb] : [sb, sa];
  let common = 0;
  for (const s of small) if (large.has(s)) common++;
  return common / (sa.size + sb.size - common);
}

/**
 * `jaccard(sa, sb) >= threshold`, stopping as soon as the shingles still to compare could no
 * longer reach it: two unlike texts are told apart after a few misses instead of a full pass.
 */
export function jaccardAtLeast(sa: Set<string>, sb: Set<string>, threshold: number): boolean {
  if (!sa.size && !sb.size) return 1 >= threshold;
  const [small, large] = sa.size <= sb.size ? [sa, sb] : [sb, sa];
  const total = sa.size + sb.size;
  let common = 0;
  let missed = 0;
  for (const s of small) {
    if (large.has(s)) common++;
    else {
      missed++;
      // The similarity grows with the shingles in common; even all the rest in common falls short.
      const best = small.size - missed;
      if (best / (total - best) < threshold) return false;
    }
  }
  return common / (total - common) >= threshold;
}

/** Jaccard similarity of word shingles; 1 means the same text up to whitespace and case. */
export function similarity(a: string, b: string, size = 4): number {
  return jaccard(shingles(a, size), shingles(b, size));
}

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n\n[… truncated, ${text.length - max} more characters]` : text;
}
