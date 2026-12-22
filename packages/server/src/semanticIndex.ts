/**
 * Zero-quota local multilingual semantic & n-gram vector index + Reciprocal Rank Fusion (RRF).
 *
 * Projects arbitrary text (any language) into a compact L2-normalized Float32Array(256) using
 * signed feature hashing over:
 *   1. Multilingual domain concept synsets loaded from pure JSON data (`multilingualConcepts.json`),
 *   2. Accent-folded word tokens and morphological prefixes,
 *   3. Character 4-grams (handling compounds, inflections, and minor typos).
 *
 * Embeddings are cached in SQLite (`semantic_embeddings`) keyed by `(project_id, entity_kind, entity_id)`
 * and content hash, requiring zero network access and zero LLM quota.
 */
import { createHash } from 'node:crypto';
import { now, type Db } from './db.ts';
import rawConcepts from './knowledge/multilingualConcepts.json' with { type: 'json' };

interface ConceptDefinition {
  id: string;
  stems: string[];
}

const CONCEPT_DATA = rawConcepts as {
  concepts: ConceptDefinition[];
};

export const VECTOR_DIM = 256;
export const DEFAULT_MIN_SEMANTIC_SIMILARITY = 0.16;

export type SemanticEntityKind = 'knowledge_document' | 'roadmap_item';

const CONCEPTS: ReadonlyArray<{ id: string; stems: readonly string[] }> = CONCEPT_DATA.concepts.map((c) => ({
  id: c.id,
  stems: c.stems.map((s) => foldSemanticText(s)).filter((s) => s.length >= 3),
}));

/** Accent-folded lowercase normalization across Latin scripts (EN, HU, DE, etc.). */
export function foldSemanticText(text: string): string {
  return (text || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/ß/g, 'ss')
    .toLowerCase();
}

function tokenize(folded: string): string[] {
  return folded.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2);
}

/** Deterministic FNV-1a 32-bit hash for signed feature hashing (Weinberger et al.). */
function fnv1a32(feature: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < feature.length; i++) {
    h ^= feature.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function accumulateFeature(vec: Float32Array, feature: string, weight: number): void {
  const h = fnv1a32(feature);
  const idx = h & (VECTOR_DIM - 1);
  const sign = (h & 0x100) === 0 ? 1 : -1;
  vec[idx] = (vec[idx] ?? 0) + sign * weight;
}

/** Projects text into an L2-normalized `Float32Array(256)`. */
export function embedText(rawText: string): Float32Array {
  const vec = new Float32Array(VECTOR_DIM);
  const folded = foldSemanticText(rawText).slice(0, 24_000);
  const tokens = tokenize(folded);
  if (!tokens.length) return vec;

  const matchedConcepts = new Map<string, number>();

  for (const token of tokens) {
    accumulateFeature(vec, `w:${token}`, 1.1);
    if (token.length >= 5) {
      accumulateFeature(vec, `p5:${token.slice(0, 5)}`, 0.9);
    }
    if (token.length >= 7) {
      accumulateFeature(vec, `p7:${token.slice(0, 7)}`, 0.7);
    }

    // Character 4-grams capture compound nouns (DE) and agglutinative suffixes (HU).
    const padded = `^${token}$`;
    if (padded.length >= 4) {
      const gramWeight = 0.3 / Math.sqrt(Math.max(1, padded.length - 3));
      for (let i = 0; i <= padded.length - 4; i++) {
        accumulateFeature(vec, `g4:${padded.slice(i, i + 4)}`, gramWeight);
      }
    }

    // Cross-lingual concept synset activation (data-driven from JSON).
    for (const concept of CONCEPTS) {
      for (const stem of concept.stems) {
        if (
          token === stem
          || (stem.length >= 4 && token.startsWith(stem))
          || (stem.length >= 5 && token.includes(stem))
        ) {
          matchedConcepts.set(concept.id, (matchedConcepts.get(concept.id) ?? 0) + 1);
          break;
        }
      }
    }
  }

  // Project activated concept clusters onto two orthogonal hashed coordinates so hash collisions cannot cancel them.
  for (const [conceptId, hits] of matchedConcepts.entries()) {
    const boost = 3.2 * (1 + Math.log1p(hits) * 0.35);
    accumulateFeature(vec, `c1:${conceptId}`, boost);
    accumulateFeature(vec, `c2:${conceptId}`, boost);
  }

  let normSq = 0;
  for (let i = 0; i < VECTOR_DIM; i++) normSq += vec[i]! * vec[i]!;
  if (normSq > 0) {
    const invNorm = 1 / Math.sqrt(normSq);
    for (let i = 0; i < VECTOR_DIM; i++) vec[i] = vec[i]! * invNorm;
  }
  return vec;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) dot += a[i]! * b[i]!;
  return dot;
}

function serializeVector(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

function deserializeVector(buf: Buffer | Uint8Array): Float32Array {
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return new Float32Array(copy.buffer);
}

export function hashSemanticContent(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

/**
 * Reciprocal Rank Fusion (Cormack et al., SIGIR 2009): combines arbitrary ranked ID lists
 * (e.g. FTS5 BM25 lexical hits + semantic cosine hits) without fragile score-scale tuning.
 */
export function reciprocalRankFusion(
  rankedLists: ReadonlyArray<{ ids: readonly string[]; weight?: number }>,
  k = 60,
): Array<{ id: string; rrfScore: number }> {
  const scores = new Map<string, number>();
  for (const list of rankedLists) {
    const weight = list.weight ?? 1;
    list.ids.forEach((id, index) => {
      scores.set(id, (scores.get(id) ?? 0) + weight / (k + index + 1));
    });
  }
  return [...scores.entries()]
    .map(([id, rrfScore]) => ({ id, rrfScore }))
    .sort((a, b) => b.rrfScore - a.rrfScore);
}

/** Picks a short readable snippet from `content` most semantically aligned with `query`. */
export function bestSemanticSnippet(content: string, query: string, maxChars = 140): string {
  const flat = content.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  if (flat.length <= maxChars) return flat;

  const qVec = embedText(query);
  const chunks = flat.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  let best = chunks[0] ?? flat;
  let bestScore = -1;
  for (const chunk of chunks.slice(0, 30)) {
    const sim = cosineSimilarity(qVec, embedText(chunk));
    if (sim > bestScore) {
      bestScore = sim;
      best = chunk;
    }
  }
  return best.length <= maxChars ? best : `${best.slice(0, maxChars - 1).trimEnd()}…`;
}

export interface SemanticCandidate {
  id: string;
  text: string;
  contentHash?: string;
}

export class SemanticIndex {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  upsert(projectId: string, kind: SemanticEntityKind, entityId: string, text: string, precomputedHash?: string): Float32Array {
    const hash = precomputedHash ?? hashSemanticContent(text);
    const existing = this.db.prepare(
      'SELECT content_hash, vector FROM semantic_embeddings WHERE project_id = ? AND entity_kind = ? AND entity_id = ?',
    ).get(projectId, kind, entityId) as { content_hash: string; vector: Buffer } | undefined;

    if (existing && existing.content_hash === hash && existing.vector.byteLength === VECTOR_DIM * 4) {
      return deserializeVector(existing.vector);
    }

    const vec = embedText(text);
    this.db.prepare(`
      INSERT INTO semantic_embeddings (project_id, entity_kind, entity_id, content_hash, vector, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (project_id, entity_kind, entity_id)
      DO UPDATE SET content_hash = excluded.content_hash, vector = excluded.vector, updated_at = excluded.updated_at
    `).run(projectId, kind, entityId, hash, serializeVector(vec), now());
    return vec;
  }

  remove(projectId: string, kind: SemanticEntityKind, entityId: string): void {
    this.db.prepare(
      'DELETE FROM semantic_embeddings WHERE project_id = ? AND entity_kind = ? AND entity_id = ?',
    ).run(projectId, kind, entityId);
  }

  rankCandidates(
    projectId: string,
    kind: SemanticEntityKind,
    query: string,
    candidates: readonly SemanticCandidate[],
    minSimilarity = DEFAULT_MIN_SEMANTIC_SIMILARITY,
  ): Array<{ id: string; similarity: number }> {
    if (!candidates.length || !query.trim()) return [];
    const qVec = embedText(query);
    let qNorm = 0;
    for (let i = 0; i < qVec.length; i++) qNorm += qVec[i]! * qVec[i]!;
    if (qNorm === 0) return [];

    const rows = this.db.prepare(
      'SELECT entity_id, content_hash, vector FROM semantic_embeddings WHERE project_id = ? AND entity_kind = ?',
    ).all(projectId, kind) as Array<{ entity_id: string; content_hash: string; vector: Buffer }>;
    const stored = new Map(rows.map((r) => [r.entity_id, r]));

    const scored: Array<{ id: string; similarity: number }> = [];
    for (const candidate of candidates) {
      const expectedHash = candidate.contentHash ?? hashSemanticContent(candidate.text);
      const cached = stored.get(candidate.id);
      const vec = cached && cached.content_hash === expectedHash && cached.vector.byteLength === VECTOR_DIM * 4
        ? deserializeVector(cached.vector)
        : this.upsert(projectId, kind, candidate.id, candidate.text, expectedHash);
      const similarity = cosineSimilarity(qVec, vec);
      if (similarity >= minSimilarity) {
        scored.push({ id: candidate.id, similarity });
      }
    }
    return scored.sort((a, b) => b.similarity - a.similarity);
  }
}
