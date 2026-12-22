/**
 * Causal Blast Radius & Git Co-Evolution Topology Graph (Moonshot #2 + Phase 4B).
 *
 * Combines two zero-LLM signals, persisted in SQLite per `(project_id, head_sha)` so repeated
 * lookups on the same commit execute in O(1) without spawning `git` or re-lexing source files:
 * 1. Temporal Git Co-Change Matrix: Newman-weighted, recency-decayed conditional
 *    probability P(Δf_j | Δf_i) computed from recent repository history.
 * 2. Polyglot Static Import Cone: resolved relative module edges extracted via
 *    `sourceTopology.ts`'s string/comment-masking `lex()` scanner (scaled up to 2,000 files).
 * 3. Roadmap Blast Radius: maps direct and coupled (imported / co-evolving) files onto live
 *    Roadmap parts so shared module edits surface every affected capability.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { now, type Db } from '../db.ts';
import { git } from '../git.ts';
import { claimsOf } from '../roadmap/coverage.ts';
import type { RoadmapStore } from '../roadmap/store.ts';
import { isTopologySource, lex } from '../sourceTopology.ts';

export const CO_CHANGE_HISTORY_COMMITS = 250;
export const CO_CHANGE_MAX_FILES_PER_COMMIT = 25;
export const CO_CHANGE_MIN_COUNT = 3;
export const CO_CHANGE_ALERT_THRESHOLD = 0.75;
export const TOPOLOGY_SCAN_MAX_FILES = 2_000;
const HALF_LIFE_DAYS = 90;
const DECAY_LAMBDA = Math.LN2 / HALF_LIFE_DAYS;
const LAPLACE_ALPHA = 0.5;

const IGNORED_PATH = /(?:^|\/)(?:node_modules|vendor|dist|build|target|coverage|\.git|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|go\.sum)(?:\/|$)/i; // keyword-ok: build and lockfile paths

export interface CoChangePartner {
  sourceFile: string;
  partnerFile: string;
  probability: number;
  coChanges: number;
}

export interface TemporalCoChangeMatrix {
  probability: (changedFile: string, candidatePartner: string) => number;
  partnersOf: (changedFile: string, minProbability?: number, minCount?: number) => CoChangePartner[];
}

export interface RoadmapBlastRadiusHit {
  itemId: string;
  title: string;
  relation: 'direct' | 'coupled';
  matchedFiles: string[];
  viaFiles: string[];
}

export interface DiffCouplingAnalysis {
  missingPartners: CoChangePartner[];
  highCentralityTouched: Array<{ file: string; fanIn: number }>;
  affectedRoadmapItems?: RoadmapBlastRadiusHit[];
  fromCache?: boolean;
  headSha?: string | null;
}

interface SerializedCoChange {
  selfWeight: Array<[string, number]>;
  pairs: Array<[string, string, number, number]>;
}

interface CachedCouplingPayload {
  coChange: TemporalCoChangeMatrix;
  outgoing: Map<string, Set<string>>;
  incoming: Map<string, Set<string>>;
  fromCache: boolean;
  headSha: string | null;
}

const RESOLVABLE_EXTS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.php', '.java', '.cs', '/index.ts', '/index.js', '/__init__.py'] as const;

function buildCoChangeMatrix(
  selfWeight: Map<string, number>,
  pairWeight: Map<string, Map<string, number>>,
  pairRawCount: Map<string, Map<string, number>>,
): TemporalCoChangeMatrix {
  const probability = (changedFile: string, candidatePartner: string): number => {
    const denom = selfWeight.get(changedFile);
    const num = pairWeight.get(changedFile)?.get(candidatePartner);
    if (!denom || !num) return 0;
    return Math.min(1, num / (denom + LAPLACE_ALPHA));
  };

  const partnersOf = (
    changedFile: string,
    minProbability: number = CO_CHANGE_ALERT_THRESHOLD,
    minCount: number = CO_CHANGE_MIN_COUNT,
  ): CoChangePartner[] => {
    const weights = pairWeight.get(changedFile);
    const counts = pairRawCount.get(changedFile);
    if (!weights || !counts) return [];
    const results: CoChangePartner[] = [];
    for (const [partner] of weights.entries()) {
      const count = counts.get(partner) ?? 0;
      if (count < minCount) continue;
      const prob = probability(changedFile, partner);
      if (prob >= minProbability) {
        results.push({ sourceFile: changedFile, partnerFile: partner, probability: prob, coChanges: count });
      }
    }
    return results.sort((a, b) => b.probability - a.probability || b.coChanges - a.coChanges || a.partnerFile.localeCompare(b.partnerFile));
  };

  return { probability, partnersOf };
}

async function computeRawCoChangeData(
  repoPath: string,
  options: { maxCommits?: number; nowUnixSec?: number } = {},
): Promise<{
  matrix: TemporalCoChangeMatrix;
  serialized: SerializedCoChange;
}> {
  const maxCommits = options.maxCommits ?? CO_CHANGE_HISTORY_COMMITS;
  const emptyMatrix: TemporalCoChangeMatrix = { probability: () => 0, partnersOf: () => [] };
  const emptySerialized: SerializedCoChange = { selfWeight: [], pairs: [] };

  const log = await git(
    repoPath,
    ['log', `-n`, String(maxCommits), '--no-merges', '--format=COMMIT:%ct', '--name-only'],
    { allowFailure: true, timeoutMs: 5_000, maxBytes: 2_000_000 },
  ).catch(() => null);

  if (!log || log.exitCode !== 0 || !log.stdout.trim()) {
    return { matrix: emptyMatrix, serialized: emptySerialized };
  }

  const commits: Array<{ ts: number; files: string[] }> = [];
  let currentTs = 0;
  let currentFiles: string[] = [];

  const flush = () => {
    const unique = [...new Set(currentFiles.filter((f) => f && !IGNORED_PATH.test(f)))];
    if (unique.length >= 2 && unique.length <= CO_CHANGE_MAX_FILES_PER_COMMIT) {
      commits.push({ ts: currentTs, files: unique });
    }
    currentFiles = [];
  };

  for (const raw of log.stdout.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('COMMIT:')) {
      flush();
      currentTs = Number.parseInt(line.slice(7), 10) || 0;
    } else {
      currentFiles.push(line);
    }
  }
  flush();

  if (!commits.length) return { matrix: emptyMatrix, serialized: emptySerialized };

  const referenceSec = options.nowUnixSec ?? Math.max(...commits.map((c) => c.ts), Math.floor(Date.now() / 1000));
  const selfWeight = new Map<string, number>();
  const pairWeight = new Map<string, Map<string, number>>();
  const pairRawCount = new Map<string, Map<string, number>>();

  for (const commit of commits) {
    const ageDays = Math.max(0, (referenceSec - commit.ts) / 86_400);
    const decay = Math.exp(-DECAY_LAMBDA * ageDays);
    const hyperFactor = 1 / Math.sqrt(commit.files.length - 1);
    const wPair = decay * hyperFactor;

    for (const f of commit.files) {
      selfWeight.set(f, (selfWeight.get(f) ?? 0) + decay);
    }
    for (let i = 0; i < commit.files.length; i++) {
      const a = commit.files[i]!;
      for (let j = i + 1; j < commit.files.length; j++) {
        const b = commit.files[j]!;
        let mapA = pairWeight.get(a);
        if (!mapA) { mapA = new Map(); pairWeight.set(a, mapA); }
        mapA.set(b, (mapA.get(b) ?? 0) + wPair);

        let mapB = pairWeight.get(b);
        if (!mapB) { mapB = new Map(); pairWeight.set(b, mapB); }
        mapB.set(a, (mapB.get(a) ?? 0) + wPair);

        let countA = pairRawCount.get(a);
        if (!countA) { countA = new Map(); pairRawCount.set(a, countA); }
        countA.set(b, (countA.get(b) ?? 0) + 1);

        let countB = pairRawCount.get(b);
        if (!countB) { countB = new Map(); pairRawCount.set(b, countB); }
        countB.set(a, (countB.get(a) ?? 0) + 1);
      }
    }
  }

  const pairs: Array<[string, string, number, number]> = [];
  for (const [a, mapA] of pairWeight.entries()) {
    for (const [b, w] of mapA.entries()) {
      if (a < b) {
        pairs.push([a, b, w, pairRawCount.get(a)?.get(b) ?? 0]);
      }
    }
  }

  return {
    matrix: buildCoChangeMatrix(selfWeight, pairWeight, pairRawCount),
    serialized: { selfWeight: [...selfWeight.entries()], pairs },
  };
}

function hydrateCoChange(serialized: SerializedCoChange): TemporalCoChangeMatrix {
  const selfWeight = new Map<string, number>(serialized.selfWeight);
  const pairWeight = new Map<string, Map<string, number>>();
  const pairRawCount = new Map<string, Map<string, number>>();
  for (const [a, b, w, c] of serialized.pairs) {
    let mapA = pairWeight.get(a);
    if (!mapA) { mapA = new Map(); pairWeight.set(a, mapA); }
    mapA.set(b, w);
    let mapB = pairWeight.get(b);
    if (!mapB) { mapB = new Map(); pairWeight.set(b, mapB); }
    mapB.set(a, w);

    let countA = pairRawCount.get(a);
    if (!countA) { countA = new Map(); pairRawCount.set(a, countA); }
    countA.set(b, c);
    let countB = pairRawCount.get(b);
    if (!countB) { countB = new Map(); pairRawCount.set(b, countB); }
    countB.set(a, c);
  }
  return buildCoChangeMatrix(selfWeight, pairWeight, pairRawCount);
}

export async function computeTemporalCoChange(
  repoPath: string,
  options: { maxCommits?: number; nowUnixSec?: number } = {},
): Promise<TemporalCoChangeMatrix> {
  const { matrix } = await computeRawCoChangeData(repoPath, options);
  return matrix;
}

function resolveImportSpecifier(fromFile: string, spec: string, knownSet: ReadonlySet<string>, repoPath?: string): string | null {
  const fromDir = posix.dirname(fromFile);
  let candidateBase: string | null = null;

  if (spec.startsWith('./') || spec.startsWith('../')) {
    candidateBase = posix.normalize(posix.join(fromDir, spec));
  } else if (!spec.includes(':') && spec.includes('/')) {
    candidateBase = posix.normalize(spec.replace(/^\/+/, ''));
  }
  if (!candidateBase || candidateBase.startsWith('..')) return null;

  const strippedJsExt = candidateBase.replace(/\.(?:[cm]?js|jsx)$/i, ''); // keyword-ok: ESM TS-as-JS specifier mapping
  const bases = strippedJsExt !== candidateBase ? [candidateBase, strippedJsExt] : [candidateBase];

  for (const base of bases) {
    for (const ext of RESOLVABLE_EXTS) {
      const path = `${base}${ext}`;
      if (knownSet.has(path)) return path;
      if (repoPath && existsSync(join(repoPath, path))) return path;
    }
  }
  return null;
}

/** Extracts outgoing and incoming relative module import edges from source contents using `lex()`. */
export function extractStaticImportGraph(
  files: ReadonlyMap<string, string>,
  repoPath?: string,
): { outgoing: Map<string, Set<string>>; incoming: Map<string, Set<string>> } {
  const known = new Set(files.keys());
  const outgoing = new Map<string, Set<string>>();
  const incoming = new Map<string, Set<string>>();

  const addEdge = (from: string, to: string) => {
    if (from === to) return;
    let out = outgoing.get(from);
    if (!out) { out = new Set(); outgoing.set(from, out); }
    out.add(to);
    let inc = incoming.get(to);
    if (!inc) { inc = new Set(); incoming.set(to, inc); }
    inc.add(from);
  };

  for (const [path, content] of files.entries()) {
    if (!isTopologySource(path) || !content) continue;
    const isPython = path.endsWith('.py');
    const parsed = lex(content, isPython);

    for (const [at, literal] of parsed.strings.entries()) {
      const prefix = parsed.code.slice(Math.max(0, at - 160), at);
      if (/\b(?:import|export|from|require|include|use)\b/.test(prefix)) { // keyword-ok: polyglot module import syntax
        const resolved = resolveImportSpecifier(path, literal, known, repoPath);
        if (resolved) addEdge(path, resolved);
      }
    }

    if (isPython) {
      for (const match of parsed.code.matchAll(/\bfrom\s+(\.+[A-Za-z0-9_.]*|[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)\s+import\b/g)) { // keyword-ok: Python relative/module import syntax
        const rawMod = match[1]!;
        if (rawMod.startsWith('.')) {
          const dots = /^(\.+)(.*)$/.exec(rawMod);
          if (dots) {
            const up = '../'.repeat(Math.max(0, dots[1]!.length - 1)) || './';
            const rel = up + dots[2]!.replace(/\./g, '/');
            const resolved = resolveImportSpecifier(path, rel, known, repoPath);
            if (resolved) addEdge(path, resolved);
          }
        } else {
          const resolved = resolveImportSpecifier(path, rawMod.replace(/\./g, '/'), known, repoPath);
          if (resolved) addEdge(path, resolved);
        }
      }
    }
  }

  return { outgoing, incoming };
}

async function loadOrComputeCouplingGraph(
  repoPath: string,
  cacheOpts?: { db?: Db; projectId?: string },
): Promise<CachedCouplingPayload> {
  const rev = await git(repoPath, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true, timeoutMs: 2_000 }).catch(() => null);
  const headSha = rev && rev.exitCode === 0 ? rev.stdout.trim() : null;

  if (cacheOpts?.db && cacheOpts.projectId && headSha) {
    const cachedRow = cacheOpts.db.prepare(
      'SELECT co_change_json, import_edges_json FROM coupling_graph_cache WHERE project_id = ? AND head_sha = ?',
    ).get(cacheOpts.projectId, headSha) as { co_change_json: string; import_edges_json: string } | undefined;

    if (cachedRow) {
      const coChange = hydrateCoChange(JSON.parse(cachedRow.co_change_json) as SerializedCoChange);
      const rawEdges = JSON.parse(cachedRow.import_edges_json) as Array<[string, string[]]>;
      const outgoing = new Map<string, Set<string>>();
      const incoming = new Map<string, Set<string>>();
      for (const [from, targets] of rawEdges) {
        outgoing.set(from, new Set(targets));
        for (const to of targets) {
          let inc = incoming.get(to);
          if (!inc) { inc = new Set(); incoming.set(to, inc); }
          inc.add(from);
        }
      }
      return { coChange, outgoing, incoming, fromCache: true, headSha };
    }
  }

  const { matrix: coChange, serialized: serializedCoChange } = await computeRawCoChangeData(repoPath);

  const ls = await git(repoPath, ['ls-files', '-z'], { allowFailure: true, timeoutMs: 5_000, maxBytes: 2_000_000 }).catch(() => null);
  const files = new Map<string, string>();
  if (ls && ls.exitCode === 0) {
    for (const path of ls.stdout.split('\0').filter(isTopologySource).slice(0, TOPOLOGY_SCAN_MAX_FILES)) {
      try {
        const text = readFileSync(join(repoPath, path), 'utf8');
        if (text.length <= 160_000 && !text.includes('\0')) files.set(path, text);
      } catch {
        // Ignore unreadable file.
      }
    }
  }
  const { outgoing, incoming } = extractStaticImportGraph(files, repoPath);

  if (cacheOpts?.db && cacheOpts.projectId && headSha) {
    const serializedEdges: Array<[string, string[]]> = [...outgoing.entries()].map(([from, targets]) => [from, [...targets]]);
    cacheOpts.db.prepare(`
      INSERT INTO coupling_graph_cache (project_id, head_sha, co_change_json, import_edges_json, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (project_id, head_sha)
      DO UPDATE SET co_change_json = excluded.co_change_json, import_edges_json = excluded.import_edges_json, created_at = excluded.created_at
    `).run(cacheOpts.projectId, headSha, JSON.stringify(serializedCoChange), JSON.stringify(serializedEdges), now());

    // Retain at most the 3 newest SHA snapshots per project to keep SQLite compact.
    cacheOpts.db.prepare(`
      DELETE FROM coupling_graph_cache
      WHERE project_id = ? AND head_sha NOT IN (
        SELECT head_sha FROM coupling_graph_cache WHERE project_id = ? ORDER BY created_at DESC LIMIT 3
      )
    `).run(cacheOpts.projectId, cacheOpts.projectId);
  }

  return { coChange, outgoing, incoming, fromCache: false, headSha };
}

export async function analyzeRoadmapBlastRadius(input: {
  db?: Db;
  roadmap: Pick<RoadmapStore, 'items'>;
  projectId: string;
  repoPath: string;
  changedFiles: readonly string[];
}): Promise<{ affectedItems: RoadmapBlastRadiusHit[]; fromCache: boolean; headSha: string | null }> {
  const uniqueChanged = [...new Set(input.changedFiles.filter(Boolean))];
  if (!uniqueChanged.length) return { affectedItems: [], fromCache: false, headSha: null };

  const graph = await loadOrComputeCouplingGraph(input.repoPath, {
    ...(input.db ? { db: input.db } : {}),
    projectId: input.projectId,
  });
  const changedSet = new Set(uniqueChanged);

  // Coupled files: 1-hop incoming dependents (modules importing a changed file) + high-probability co-change partners.
  const coupledVia = new Map<string, Set<string>>();
  const noteCoupled = (coupledFile: string, triggerFile: string) => {
    if (changedSet.has(coupledFile)) return;
    let set = coupledVia.get(coupledFile);
    if (!set) { set = new Set(); coupledVia.set(coupledFile, set); }
    set.add(triggerFile);
  };

  for (const changed of uniqueChanged) {
    for (const importer of graph.incoming.get(changed) ?? []) {
      noteCoupled(importer, changed);
    }
    for (const partner of graph.coChange.partnersOf(changed, CO_CHANGE_ALERT_THRESHOLD, CO_CHANGE_MIN_COUNT)) {
      noteCoupled(partner.partnerFile, changed);
    }
  }

  const liveItems = input.roadmap.items(input.projectId);
  const affectedItems: RoadmapBlastRadiusHit[] = [];

  for (const item of liveItems) {
    const codeEntries = item.sources.flatMap((s) => (s.kind === 'code' ? [s.path] : []));
    if (!codeEntries.length) continue;
    const owns = claimsOf(codeEntries);

    const directMatches = uniqueChanged.filter((f) => owns(f));
    if (directMatches.length > 0) {
      affectedItems.push({
        itemId: item.id,
        title: item.title,
        relation: 'direct',
        matchedFiles: directMatches,
        viaFiles: [],
      });
      continue;
    }

    const coupledMatches: string[] = [];
    const viaSet = new Set<string>();
    for (const [coupledFile, triggers] of coupledVia.entries()) {
      if (owns(coupledFile)) {
        coupledMatches.push(coupledFile);
        for (const t of triggers) viaSet.add(t);
      }
    }
    if (coupledMatches.length > 0) {
      affectedItems.push({
        itemId: item.id,
        title: item.title,
        relation: 'coupled',
        matchedFiles: coupledMatches,
        viaFiles: [...viaSet],
      });
    }
  }

  return { affectedItems, fromCache: graph.fromCache, headSha: graph.headSha };
}

export async function analyzeDiffCoupling(
  repoPath: string,
  changedFiles: readonly string[],
  options: { db?: Db; projectId?: string; roadmap?: Pick<RoadmapStore, 'items'> } = {},
): Promise<DiffCouplingAnalysis> {
  const uniqueChanged = [...new Set(changedFiles.filter(Boolean))];
  if (!uniqueChanged.length) return { missingPartners: [], highCentralityTouched: [], fromCache: false, headSha: null };

  const graph = await loadOrComputeCouplingGraph(repoPath, {
    ...(options.db ? { db: options.db } : {}),
    ...(options.projectId ? { projectId: options.projectId } : {}),
  });
  const changedSet = new Set(uniqueChanged);

  const bestByPartner = new Map<string, CoChangePartner>();
  for (const file of uniqueChanged) {
    for (const partner of graph.coChange.partnersOf(file, CO_CHANGE_ALERT_THRESHOLD, CO_CHANGE_MIN_COUNT)) {
      if (changedSet.has(partner.partnerFile)) continue;
      if (!existsSync(join(repoPath, partner.partnerFile))) continue;
      const existing = bestByPartner.get(partner.partnerFile);
      if (!existing || partner.probability > existing.probability) {
        bestByPartner.set(partner.partnerFile, partner);
      }
    }
  }

  const highCentralityTouched: Array<{ file: string; fanIn: number }> = [];
  for (const touched of uniqueChanged) {
    const fanIn = graph.incoming.get(touched)?.size ?? 0;
    if (fanIn >= 6) highCentralityTouched.push({ file: touched, fanIn });
  }
  highCentralityTouched.sort((a, b) => b.fanIn - a.fanIn || a.file.localeCompare(b.file));

  const missingPartners = [...bestByPartner.values()]
    .sort((a, b) => b.probability - a.probability || b.coChanges - a.coChanges)
    .slice(0, 5);

  let affectedRoadmapItems: RoadmapBlastRadiusHit[] | undefined;
  if (options.roadmap && options.projectId) {
    const blast = await analyzeRoadmapBlastRadius({
      ...(options.db ? { db: options.db } : {}),
      roadmap: options.roadmap,
      projectId: options.projectId,
      repoPath,
      changedFiles: uniqueChanged,
    });
    affectedRoadmapItems = blast.affectedItems;
  }

  return {
    missingPartners,
    highCentralityTouched,
    ...(affectedRoadmapItems ? { affectedRoadmapItems } : {}),
    fromCache: graph.fromCache,
    headSha: graph.headSha,
  };
}

export function formatCouplingEvidenceBlock(analysis: DiffCouplingAnalysis | undefined): string | null {
  const coupledRoadmap = analysis?.affectedRoadmapItems?.filter((a) => a.relation === 'coupled') ?? [];
  if (!analysis || (!analysis.missingPartners.length && !analysis.highCentralityTouched.length && !coupledRoadmap.length)) {
    return null;
  }
  const lines: string[] = [];
  if (analysis.missingPartners.length) {
    lines.push('Historical co-evolution signal (untouched partner files that co-changed in >=75% of recent commits):');
    for (const p of analysis.missingPartners) {
      lines.push(`- \`${p.partnerFile}\` co-changed with \`${p.sourceFile}\` in ${Math.round(p.probability * 100)}% of weighted history (${p.coChanges} commits) and was not modified in this diff; verify contract/schema parity.`);
    }
  }
  if (analysis.highCentralityTouched.length) {
    lines.push(
      `High-centrality hub modules modified: ${analysis.highCentralityTouched.map((h) => `\`${h.file}\` (${h.fanIn} dependents)`).join(', ')}.`,
    );
  }
  if (coupledRoadmap.length) {
    lines.push('Coupled Roadmap capabilities depending on modified modules (verify regression safety):');
    for (const item of coupledRoadmap.slice(0, 5)) {
      lines.push(`- "${item.title}" (${item.matchedFiles.map((f) => `\`${f}\``).join(', ')} depends on ${item.viaFiles.map((f) => `\`${f}\``).join(', ')})`);
    }
  }
  return lines.join('\n');
}
