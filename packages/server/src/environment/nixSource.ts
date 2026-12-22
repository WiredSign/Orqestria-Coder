/**
 * Nix as a tool source for the gap (spec sections 6.0–6.2): it finds only what Orqestria already
 * built, prices a gap with a dry run (download size, thin joins versus real builds), and builds
 * exactly the gap into Orqestria's own store folder. While Nix itself is missing or broken it
 * offers its own install or repair first (the Mac base's EnvironmentProvider); it never runs then.
 */
import { createHash } from 'node:crypto';
import { accessSync, constants, readdirSync, readFileSync } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { basename, join, sep } from 'node:path';
import { runProcess } from '@orqestria/providers';
import { entryOf, probeTool } from './catalog.ts';
import type { CommandResult } from './nixDarwin.ts';
import { knownWithoutLookup, lookupExpression, nixExpression } from './nixMap.ts';
import { EnvironmentFailure, type EnvironmentProvider } from './provider.ts';
import { satisfies, type ToolRequirement } from './requirements.ts';
import type { Offer, ToolFound, ToolSource } from './source.ts';
import { COLLECT_GRACE_MS, madeBefore } from './store.ts';

const BUILD_TIMEOUT_MS = 30 * 60_000;
/** Derivations that only join or wrap what was fetched. */
const THIN = /(-env|-environment|-with-extensions-[^/]*|\.ini|builder\.pl)\.drv$/; // keyword-ok: Nix derivation file names, machine text

export interface NixSourceDeps {
  provider: Pick<EnvironmentProvider, 'status'>;
  /** The folder of `nix`, `nix-build` and `nix-instantiate`. */
  nixBin: string;
  /** Orqestria's own folder of built environments (their out-links are GC roots) and their manifests. */
  store: string;
  run: (binary: string, args: string[], timeoutMs: number, signal?: AbortSignal) => Promise<CommandResult>;
  /** A build made this recently is never collected (store.ts COLLECT_GRACE_MS). */
  graceMs?: number;
}

/** A dry run is slow (it may fetch the pinned nixpkgs): the same question is answered once in this long. */
const OFFER_TTL_MS = 10 * 60_000;

const defaultRun: NixSourceDeps['run'] = async (binary, args, timeoutMs, signal) => {
  try {
    const result = await runProcess(binary, args, { cwd: '/', timeoutMs, maxBytes: 16 * 1024 * 1024, ...(signal ? { signal } : {}) });
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    return { exitCode: null, stdout: '', stderr: (error as Error).message };
  }
};

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const UNIT = { KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 } as const;

export class NixSource implements ToolSource {
  readonly id = 'nix';
  private readonly deps: NixSourceDeps;
  private readonly offers = new Map<string, { offer: Offer | null; at: number }>();

  constructor(deps: Omit<NixSourceDeps, 'run'> & Partial<Pick<NixSourceDeps, 'run'>>) {
    this.deps = { run: defaultRun, ...deps };
  }

  private bin(name: string): string {
    return join(this.deps.nixBin, name);
  }

  /** The built environments Orqestria keeps: out folder, the tool names it was built for, and the versions nixpkgs gave the ones no probe can tell. */
  private built(): Array<{ out: string; tools: string[]; versions: Record<string, string> }> {
    let files: string[];
    try {
      files = readdirSync(this.deps.store).filter((file) => file.endsWith('.json'));
    } catch {
      return [];
    }
    return files.flatMap((file) => {
      try {
        const manifest = JSON.parse(readFileSync(join(this.deps.store, file), 'utf8')) as { tools?: unknown; versions?: unknown };
        const versions = manifest.versions && typeof manifest.versions === 'object' ? Object.fromEntries(Object.entries(manifest.versions).filter((e): e is [string, string] => typeof e[1] === 'string')) : {};
        return Array.isArray(manifest.tools) ? [{ out: join(this.deps.store, file.slice(0, -'.json'.length)), tools: manifest.tools.filter((t): t is string => typeof t === 'string'), versions }] : [];
      } catch {
        return [];
      }
    });
  }

  async find(need: ToolRequirement): Promise<ToolFound> {
    let best: ToolFound = { miss: 'not_found' };
    // A program no probe can ask for its version is held to the version nixpkgs gave it when built.
    const unprobed = !entryOf(need.name).version;
    for (const { out, tools, versions } of this.built()) {
      if (!tools.includes(need.name)) continue;
      const bin = join(out, 'bin');
      const primary = join(bin, entryOf(need.name).binaries[0]!);
      if (!executable(primary)) continue;
      const known = unprobed ? versions[need.name] ?? null : null;
      if (unprobed && need.version && !(known && satisfies(known, need.version))) {
        best = { miss: 'version' };
        continue;
      }
      const found = await probeTool(unprobed ? { ...need, version: undefined } : need, this.id, primary, this.deps.run, (binary) => (executable(join(bin, binary)) ? join(bin, binary) : null));
      if (!('miss' in found)) return unprobed ? { ...found, version: known } : found;
      best = found;
    }
    return best;
  }

  /** The needs the pinned set can supply, after looking up the ones without a table, and the versions those lookups gave. */
  private async coverable(needs: ToolRequirement[], signal?: AbortSignal): Promise<{ covered: ToolRequirement[]; versions: Record<string, string> }> {
    const mapping = nixExpression(needs);
    let looked: Record<string, string | boolean> = {};
    if (Object.keys(mapping.lookups).length) {
      const answer = await this.deps.run(this.bin('nix-instantiate'), ['--eval', '--json', '--strict', '-E', lookupExpression(mapping.lookups)], 120_000, signal);
      try {
        looked = answer.exitCode === 0 ? JSON.parse(answer.stdout) as Record<string, string | boolean> : {};
      } catch {
        looked = {};
      }
    }
    const covered = needs.filter((need) => {
      if (mapping.unsupported.includes(need.name) || !mapping.attrs[need.name]) return false;
      if (!(need.name in mapping.lookups)) return true;
      const found = looked[need.name];
      if (found === false || found === undefined) return false;
      return !need.version || (typeof found === 'string' && satisfies(found, need.version));
    });
    const versions = Object.fromEntries(covered.flatMap((need) => (typeof looked[need.name] === 'string' ? [[need.name, looked[need.name] as string]] : [])));
    return { covered, versions };
  }

  async offer(needs: ToolRequirement[]): Promise<Offer | null> {
    const phase = (await this.deps.provider.status()).phase;
    if (phase === 'missing' || phase === 'needs_repair') {
      // Without Nix only the pinned tables can be trusted: they may make it install, a name it
      // would have to look up (perhaps a typo) never does; it is looked up after the install.
      const mapped = nixExpression(needs);
      const supported = needs.filter((need) => !mapped.unsupported.includes(need.name));
      const covers = supported.filter((need) => knownWithoutLookup(need.name)).map((need) => need.name);
      const unverified = supported.filter((need) => !knownWithoutLookup(need.name)).map((need) => need.name);
      return covers.length || unverified.length ? { source: this.id, covers, provider: phase === 'missing' ? 'install' : 'repair', downloadBytes: null, build: 'none', unverified } : null;
    }
    if (phase !== 'ready') return null;
    const question = JSON.stringify(needs.map((need) => [need.name, need.version ?? null, [...(need.extensions ?? [])].sort(), need.hints ?? null]).sort());
    const cached = this.offers.get(question);
    if (cached && Date.now() - cached.at < OFFER_TTL_MS) return cached.offer;
    const offer = await this.price(needs);
    this.offers.set(question, { offer, at: Date.now() });
    return offer;
  }

  private async price(needs: ToolRequirement[]): Promise<Offer | null> {
    const { covered } = await this.coverable(needs);
    if (!covered.length) return null;
    const dry = await this.deps.run(this.bin('nix-build'), ['--dry-run', '-E', nixExpression(covered).expression], 300_000);
    if (dry.exitCode !== 0) return null;
    const text = `${dry.stdout}\n${dry.stderr}`;
    const size = /\(([\d.]+) (KiB|MiB|GiB) download/.exec(text);
    const downloadBytes = size ? Math.round(Number(size[1]) * UNIT[size[2] as keyof typeof UNIT]) : 0;
    return { source: this.id, covers: covered.map((need) => need.name), provider: 'ready', downloadBytes, build: await this.buildKind(text) };
  }

  /** wrapper when every derivation to build only joins or wraps; compile otherwise. */
  private async buildKind(dryRun: string): Promise<Offer['build']> {
    const section = /derivations? will be built:\n((?:\s+\/nix\/store\/\S+\.drv\n?)+)/.exec(dryRun)?.[1] ?? '';
    const drvs = section.split('\n').map((line) => line.trim()).filter(Boolean);
    if (!drvs.length) return 'none';
    for (const drv of drvs) {
      if (THIN.test(drv)) continue;
      const shown = await this.deps.run(this.bin('nix'), ['--extra-experimental-features', 'nix-command', 'derivation', 'show', drv], 60_000);
      let command = '';
      try {
        const json = JSON.parse(shown.stdout) as Record<string, unknown> & { derivations?: Record<string, unknown> };
        const entry = Object.values(json.derivations ?? json)[0] as { env?: { buildCommand?: string } } | undefined;
        command = entry?.env?.buildCommand ?? '';
      } catch {
        command = '';
      }
      if (!/\blndir\b|\bln -s/.test(command)) return 'compile';
    }
    return 'wrapper';
  }

  /**
   * The builds no kept environment links into lose their out-link (their Nix GC root) and manifest.
   * Only the links in Orqestria's folder go: the Nix store is Nix's to collect, and a path another
   * root still holds stays.
   */
  async collect(inUse: string[]): Promise<string[]> {
    const removed: string[] = [];
    const grace = this.deps.graceMs ?? COLLECT_GRACE_MS;
    const before = Date.now() - grace;
    for (const { out } of this.built()) {
      if (inUse.some((target) => target === out || target.startsWith(`${out}${sep}`))) continue;
      if (grace > 0 && !madeBefore(out, before)) continue;
      await unlink(out).catch(() => undefined);
      await unlink(`${out}.json`).catch(() => undefined);
      removed.push(basename(out));
    }
    return removed.sort();
  }

  async supply(needs: ToolRequirement[], log: (line: string) => void, signal: AbortSignal): Promise<void> {
    if ((await this.deps.provider.status()).phase !== 'ready') throw new EnvironmentFailure('not_now');
    // What it has is about to change: a price from before no longer holds.
    this.offers.clear();
    const { covered, versions } = await this.coverable(needs, signal);
    if (!covered.length) return;
    const { expression } = nixExpression(covered);
    const key = createHash('sha256').update(expression).digest('hex').slice(0, 32);
    await mkdir(this.deps.store, { recursive: true });
    const built = await this.deps.run(this.bin('nix-build'), ['-o', join(this.deps.store, key), '-E', expression], BUILD_TIMEOUT_MS, signal);
    for (const line of `${built.stdout}\n${built.stderr}`.split('\n')) if (line.trim()) log(line);
    if (built.exitCode !== 0) throw new EnvironmentFailure('installer', `nix-build exit ${built.exitCode}`); // i18n-ignore: diagnostic, not shown
    await writeFile(join(this.deps.store, `${key}.json`), JSON.stringify({ tools: covered.map((need) => need.name), versions }));
  }
}
