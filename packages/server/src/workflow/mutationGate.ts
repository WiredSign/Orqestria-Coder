/**
 * A bounded differential probe for review, using the selected command's actual scope.
 * A surviving mutation does not establish missing tests: the command may cover another
 * component, another existing check may cover it, or the mutation may be equivalent.
 * The normal test and review paths decide acceptance from the collected evidence.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { runProcess } from '@orqestria/providers';
import { git } from '../git.ts';
import { maskKeys } from '../execution/backend.ts';
import { isTopologySource, lex } from '../sourceTopology.ts';
import { testEnv } from '../testCommand.ts';
import { placePackages, placeProvenOutputs } from '../testPackages.ts';

type SpawnedProcessResult = Awaited<ReturnType<typeof runProcess>>;

export const MAX_MUTANTS = 3;
export const MAX_BASELINE_TEST_MS = 15_000;

export interface BehavioralMutant {
  file: string;
  line: number;
  offset: number;
  length: number;
  originalOp: string;
  mutatedOp: string;
  snippet: string;
}

export interface SurvivingMutant {
  file: string;
  line: number;
  originalOp: string;
  mutatedOp: string;
  snippet: string;
}

export interface DifferentialMutationResult {
  skipped: boolean;
  probed: number;
  killed: number;
  killRate: number | null;
  survivors: SurvivingMutant[];
  inconclusive: number;
  command: string[];
  scope: string | null;
  checkedCommit: string;
  baseline: MutationExecution | null;
  observations: Array<SurvivingMutant & { outcome: 'survived' | 'killed' | 'inconclusive'; execution: MutationExecution; control: MutationExecution | null }>;
}

interface MutationExecution extends Pick<SpawnedProcessResult, 'exitCode' | 'signal' | 'timedOut' | 'cancelled' | 'pgid' | 'durationMs' | 'stdout' | 'stderr' | 'truncated'> {
  state: 'completed' | 'not_started' | 'unavailable' | 'uncertain';
}

const NON_BEHAVIORAL_LINE = /^\s*(?:import\b|export\s+type\b|type\s+[A-Za-z_$][\w$]*\s*=|interface\s+[A-Za-z_$])/; // keyword-ok: TypeScript declaration syntax

const OPERATOR_RULES: ReadonlyArray<{
  pattern: RegExp;
  group?: number;
  flip: (op: string) => string;
}> = [
  { pattern: /===/g, flip: () => '!==' },
  { pattern: /!==/g, flip: () => '===' },
  { pattern: /<=/g, flip: () => '<' },
  { pattern: />=/g, flip: () => '>' },
  { pattern: /(?<![=!<>])==(?!=)/g, flip: () => '!=' },
  { pattern: /(?<!=)!=(?!=)/g, flip: () => '==' },
  // Require surrounding whitespace so generic type parameters (`Array<T>`) and arrows (`=>`) are never touched.
  { pattern: /\s(<)\s/g, group: 1, flip: () => '<=' },
  { pattern: /\s(>)\s/g, group: 1, flip: () => '>=' },
  { pattern: /&&/g, flip: () => '||' },
  { pattern: /\|\|/g, flip: () => '&&' },
];

/** Parses unified diff hunks and returns 1-based added line numbers per production file. */
export function parseAddedProductionLines(patch: string): Map<string, number[]> {
  const byFile = new Map<string, number[]>();
  let currentFile: string | null = null;
  let newLine = 0;
  let inHunk = false;

  for (const rawLine of patch.split('\n')) {
    if (rawLine.startsWith('diff --git ')) {
      currentFile = null;
      inHunk = false;
      continue;
    }
    if (rawLine.startsWith('+++ ')) {
      const target = rawLine.slice(4).trim();
      if (target === '/dev/null') {
        currentFile = null;
      } else {
        const normalized = target.startsWith('b/') ? target.slice(2) : target;
        currentFile = isTopologySource(normalized) ? normalized : null;
      }
      inHunk = false;
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine); // keyword-ok: unified diff hunk header
    if (hunk) {
      newLine = Number.parseInt(hunk[1]!, 10);
      inHunk = currentFile !== null;
      continue;
    }
    if (!inHunk || !currentFile) continue;
    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      const list = byFile.get(currentFile) ?? [];
      list.push(newLine);
      byFile.set(currentFile, list);
      newLine++;
    } else if (rawLine.startsWith('-') && !rawLine.startsWith('---')) {
      // Removed line does not advance new-file line counter.
    } else if (!rawLine.startsWith('\\')) {
      newLine++;
    }
  }
  return byFile;
}

/**
 * Extracts up to `maxMutants` diverse behavioral operator mutations from newly added lines
 * of production source files, masking all comments, strings, and regex literals via `lex()`.
 */
export function extractAddedBehavioralMutants(
  patch: string,
  readFile: (repoRelativePath: string) => string | null,
  maxMutants: number = MAX_MUTANTS,
): BehavioralMutant[] {
  const addedByFile = parseAddedProductionLines(patch);
  if (!addedByFile.size || maxMutants <= 0) return [];

  const perFileMutants: BehavioralMutant[][] = [];

  for (const [file, addedLines] of addedByFile.entries()) {
    const source = readFile(file);
    if (!source || source.includes('\0')) continue;
    const lexed = lex(source, file.endsWith('.py'));
    const rawLines = source.split('\n');
    const lexedLines = lexed.code.split('\n');

    // Compute exact UTF-16 start offset for each 1-based line.
    const lineOffsets: number[] = [0];
    for (let i = 0; i < rawLines.length - 1; i++) {
      lineOffsets.push(lineOffsets[i]! + rawLines[i]!.length + 1);
    }

    const fileMutants: BehavioralMutant[] = [];
    for (const lineNum of addedLines) {
      const idx = lineNum - 1;
      if (idx < 0 || idx >= rawLines.length) continue;
      const rawLine = rawLines[idx]!;
      const maskedLine = lexedLines[idx] ?? '';
      if (!maskedLine.trim() || NON_BEHAVIORAL_LINE.test(maskedLine)) continue;

      let chosen: BehavioralMutant | null = null;
      for (const rule of OPERATOR_RULES) {
        rule.pattern.lastIndex = 0;
        const match = rule.pattern.exec(maskedLine);
        if (!match) continue;
        const op = rule.group ? match[rule.group]! : match[0]!;
        const withinMatch = rule.group ? match[0]!.indexOf(op) : 0;
        const col = match.index + withinMatch;
        const offset = lineOffsets[idx]! + col;
        if (source.slice(offset, offset + op.length) !== op) continue;
        chosen = {
          file,
          line: lineNum,
          offset,
          length: op.length,
          originalOp: op,
          mutatedOp: rule.flip(op),
          snippet: rawLine.trim().slice(0, 140),
        };
        break;
      }
      if (chosen) fileMutants.push(chosen);
    }
    if (fileMutants.length) perFileMutants.push(fileMutants);
  }

  // Round-robin across touched files and spread evenly within each file for maximum structural coverage.
  const selected: BehavioralMutant[] = [];
  let cursor = 0;
  while (selected.length < maxMutants && perFileMutants.some((list) => cursor < list.length)) {
    for (const list of perFileMutants) {
      if (selected.length >= maxMutants) break;
      if (cursor < list.length) selected.push(list[cursor]!);
    }
    cursor++;
  }
  return selected;
}

function remapArgvToCheckWorktree(argv: readonly string[], sourceRoots: readonly string[], checkDir: string): string[] {
  const roots = sourceRoots.filter(Boolean).map((r) => resolve(r));
  return argv.map((arg) => {
    for (const root of roots) {
      if (arg === root) return checkDir;
      if (arg.startsWith(root + '/') || arg.startsWith(root + '\\')) {
        return join(checkDir, relative(root, arg));
      }
    }
    return arg;
  });
}

export async function runDifferentialMutationProbe(input: {
  repoPath: string;
  liveWorktreePath?: string;
  worktreeRoot: string;
  projectId: string;
  checkedCommit: string;
  patch: string;
  testArgv: readonly string[];
  scope?: string;
  baselineDurationMs: number;
  projectKeys?: Record<string, string>;
  signal?: AbortSignal;
  runProgram?: (
    cmd: string,
    args: string[],
    opts: { cwd: string; env: NodeJS.ProcessEnv; projectKeys?: Record<string, string>; timeoutMs: number; signal?: AbortSignal; allowBatch?: boolean; reachesOwnServers?: boolean },
  ) => Promise<SpawnedProcessResult>;
}): Promise<DifferentialMutationResult> {
  const safe = (text: string) => maskKeys(text, Object.values(input.projectKeys ?? {}));
  const empty: DifferentialMutationResult = {
    skipped: true,
    probed: 0,
    killed: 0,
    killRate: null,
    survivors: [],
    inconclusive: 0,
    command: input.testArgv.map(safe),
    scope: input.scope ?? null,
    checkedCommit: input.checkedCommit,
    baseline: null,
    observations: [],
  };

  if (
    !input.testArgv.length
    || !input.patch.trim()
    || input.baselineDurationMs > MAX_BASELINE_TEST_MS
    || input.signal?.aborted
  ) {
    return empty;
  }

  // Quick pre-scan before creating a detached worktree: if no production lines were added, skip in <1ms.
  if (parseAddedProductionLines(input.patch).size === 0) return empty;

  const checkDir = join(input.worktreeRoot, input.projectId, `_mutation-check-${randomUUID().slice(0, 8)}`);
  const runner = input.runProgram
    ?? ((cmd, args, opts) => runProcess(cmd, args, { cwd: opts.cwd, env: { ...opts.env, ...(opts.projectKeys ?? {}) }, timeoutMs: opts.timeoutMs, signal: opts.signal }));

  try {
    await git(input.repoPath, ['worktree', 'prune'], { allowFailure: true });
    const added = await git(input.repoPath, ['worktree', 'add', '--detach', '--quiet', checkDir, input.checkedCommit], { allowFailure: true });
    if (added.exitCode !== 0 || input.signal?.aborted) return empty;

    await placePackages(input.repoPath, checkDir, { signal: input.signal }).catch(() => undefined);
    // Reproduce the successful check's generated tools/assets through the existing data-excluding path.
    await placeProvenOutputs(input.liveWorktreePath ?? input.repoPath, checkDir).catch(() => undefined);
    if (input.signal?.aborted) return empty;

    const fileCache = new Map<string, string>();
    const mutants = extractAddedBehavioralMutants(input.patch, (relPath) => {
      if (fileCache.has(relPath)) return fileCache.get(relPath)!;
      const full = join(checkDir, relPath);
      if (!existsSync(full)) return null;
      try {
        const text = readFileSync(full, 'utf8');
        fileCache.set(relPath, text);
        return text;
      } catch {
        return null;
      }
    });

    if (!mutants.length) return empty;

    const mappedArgv = remapArgvToCheckWorktree(
      input.testArgv,
      [input.liveWorktreePath ?? '', input.repoPath],
      checkDir,
    );
    const timeoutMs = Math.max(3_000, Math.min(20_000, Math.ceil(Math.max(250, input.baselineDurationMs) * 2.5)));
    const env = testEnv(checkDir, mappedArgv);

    const execute = async (): Promise<MutationExecution> => {
      try {
        const result = await runner(mappedArgv[0]!, mappedArgv.slice(1), { cwd: checkDir, env,
          projectKeys: input.projectKeys, timeoutMs, signal: input.signal, allowBatch: true, reachesOwnServers: true });
        const state = result.cancelled || result.timedOut || result.signal !== null ? 'uncertain'
          : result.pgid === undefined || result.exitCode === null ? 'not_started'
            : result.exitCode === 126 || result.exitCode === 127 ? 'unavailable' : 'completed';
        const stdout = safe(result.stdout), stderr = safe(result.stderr);
        return { ...result, state, stdout: stdout.slice(-2000), stderr: stderr.slice(-2000),
          truncated: result.truncated || stdout.length > 2000 || stderr.length > 2000 };
      } catch (error) {
        const stderr = safe(error instanceof Error ? error.message : String(error));
        return { state: 'uncertain', exitCode: null, signal: null, timedOut: false, cancelled: input.signal?.aborted ?? false,
          durationMs: 0, stdout: '', stderr: stderr.slice(-2000), truncated: stderr.length > 2000 };
      }
    };
    // The fast test ran in another folder. Establish that the unchanged code also works here.
    const baseline = await execute();
    const passed = (receipt: MutationExecution) => receipt.state === 'completed' && receipt.exitCode === 0;
    if (!passed(baseline)) return { ...empty, skipped: false, baseline };
    const observations: DifferentialMutationResult['observations'] = [];

    for (const mutant of mutants) {
      if (input.signal?.aborted) break;
      const original = fileCache.get(mutant.file);
      if (!original) continue;
      const targetPath = join(checkDir, mutant.file);
      const mutated = original.slice(0, mutant.offset) + mutant.mutatedOp + original.slice(mutant.offset + mutant.length);
      let execution: MutationExecution;
      try {
        writeFileSync(targetPath, mutated, 'utf8');
        execution = await execute();
      } finally {
        writeFileSync(targetPath, original, 'utf8');
      }
      // A nonzero exit is a candidate only. Recheck restored source to distinguish it from
      // a broken or stateful test environment; timeouts and unavailable runners prove nothing.
      const control = execution.state === 'completed' && execution.exitCode !== 0 ? await execute() : null;
      const outcome = passed(execution) ? 'survived'
        : control && passed(control) ? 'killed' : 'inconclusive';
      observations.push({ file: mutant.file, line: mutant.line, originalOp: mutant.originalOp, mutatedOp: mutant.mutatedOp,
        snippet: safe(mutant.snippet), outcome, execution, control });
      if (execution.state !== 'completed' || (control && !passed(control))) break;
    }

    const killed = observations.filter(observation => observation.outcome === 'killed').length;
    const survivors = observations.filter(observation => observation.outcome === 'survived')
      .map(({ file, line, originalOp, mutatedOp, snippet }) => ({ file, line, originalOp, mutatedOp, snippet }));
    const probed = killed + survivors.length;
    return {
      ...empty,
      skipped: false,
      probed,
      killed,
      killRate: probed ? killed / probed : null,
      survivors,
      inconclusive: observations.filter(observation => observation.outcome === 'inconclusive').length,
      baseline,
      observations,
    };
  } finally {
    try {
      if (process.env.ORQESTRIA_KEEP_TEST_FIXTURES !== '1') rmSync(checkDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup race.
    }
    await git(input.repoPath, ['worktree', 'prune'], { allowFailure: true }).catch(() => undefined);
  }
}

export function formatMutationEvidenceBlock(result: DifferentialMutationResult | undefined): string | null {
  if (!result || result.skipped) return null;
  const comparable = result.baseline?.state === 'completed' && result.baseline.exitCode === 0;
  const receipt = (value: MutationExecution | null) => value
    ? `${value.state}, exit ${value.exitCode ?? 'none'}${value.signal ? `, signal ${value.signal}` : ''}${value.timedOut ? ', timed out' : ''}${value.cancelled ? ', cancelled' : ''}`
    : 'not run';
  const reason = (value: MutationExecution | null) => value ? (value.stderr || value.stdout).trim().slice(0, 180) : '';
  return [
    `Scoped differential mutation probe: ${comparable ? `${result.killed}/${result.probed} comparable mutations rejected by the command; ${result.inconclusive} inconclusive.` : 'inconclusive: the unchanged isolated baseline did not pass.'}`,
    `Scope: ${result.scope ?? 'selected command'}; commit: ${result.checkedCommit}; command: ${JSON.stringify(result.command)}.`,
    `Unchanged isolated baseline: ${receipt(result.baseline)}${!comparable && reason(result.baseline) ? `; ${reason(result.baseline)}` : ''}.`,
    ...result.observations.map(observation => `- ${observation.file}:${observation.line} (${observation.originalOp} -> ${observation.mutatedOp}): ${observation.outcome}; execution: ${receipt(observation.execution)}${observation.control ? `; restored control: ${receipt(observation.control)}` : ''}${observation.outcome === 'inconclusive' && reason(observation.control ?? observation.execution) ? `; ${reason(observation.control ?? observation.execution)}` : ''}.`),
    'Killed means a completed command rejected the mutation and passed on restored source, not complete coverage. Survival can reflect command scope, another existing test, an equivalent mutation or a real test gap. Account for every survived mutation in your summary: name the existing test that fails on it, or say why it changes nothing a user or caller can observe. When neither holds and the line decides what the product promises (an acceptance criterion, money, access, stored data), raise a major finding that asks for the missing test. Normal required tests and acceptance still apply.',
    'Detailed host receipts and diagnostics are retained in this attempt’s mutationProbe evidence.',
  ].join('\n');
}
