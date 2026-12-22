/**
 * Providers retire model families. An agent that names one ("the newest Astra") would then leave its CLI for another
 * engine, whatever quota the CLI has left. This service sees a family in use vanish from the CLI's own live list, asks
 * that CLI which of its listed families took over, and keeps the answer: the family runs on its successor for as long
 * as the CLI does not list it. Nobody's setting is rewritten, an exact version is never replaced, and the person is told.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { familiesOf, resolveFamily, type ProviderId } from '@orqestria/providers';
import type { Agent } from './agents.ts';
import { DEFAULT_ENGINE } from './engines.ts';
import type { ExecutionBackend } from './execution/backend.ts';
import type { ProviderMonitor } from './providerMonitor.ts';
import type { ProviderModels } from './providerHealth.ts';

/** A question without a usable answer is asked again after this long; until then the engine walk's own fallbacks hold. */
const RETRY_MS = 6 * 60 * 60_000;

const ASK_TIMEOUT_MS = 5 * 60_000;

type Successors = Record<string, string>;

export interface ModelSuccessorDeps {
  stateFile: string;
  /** The models the agents, the levels and the shipped defaults name on this CLI. */
  named(provider: ProviderId): string[];
  /** One read-only question to this CLI; null when it could not answer. */
  ask(provider: ProviderId, prompt: string): Promise<string | null>;
  /** Hands a CLI's successors to its model list. */
  apply(provider: ProviderId, successors: Successors): void;
  notify(provider: ProviderId, from: string, to: string): void;
  now?: () => number;
}

/** A family as an agent names it, without a level it may carry (`flash-high`); null for an exact version. */
const familyNamed = (model: string): string | null => /^([a-z]+)(?:-[a-z]+)?$/.exec(model)?.[1] ?? null;

export const familyTitle = (family: string): string => `${family.charAt(0).toUpperCase()}${family.slice(1)}`;

/** Every model the active agents, the levels and the shipped default name on one CLI. */
export function enginesNamed(provider: ProviderId, agents: Agent[], levels: Record<ProviderId, Record<string, string>>): string[] {
  const named = agents.filter((agent) => agent.active).flatMap((agent) => [
    ...(agent.provider === provider ? [agent.preferredModel, ...agent.fallbackModels] : []),
    ...(agent.fallbackEngines ?? []).filter((engine) => engine.provider === provider).map((engine) => engine.model),
  ]);
  return [...named, ...Object.values(levels[provider]), DEFAULT_ENGINE[provider].model].filter((model): model is string => Boolean(model));
}

export function successorPrompt(family: string, catalog: Pick<ProviderModels, 'provider' | 'models' | 'options'>, families: string[]): string {
  const options = (catalog.options ?? []).map((o) => `- ${o.id}: ${o.label}${o.description ? `, ${o.description}` : ''}`);
  return [
    `The model family "${family}" is no longer offered by this CLI. Agents that plan, write and review software were set to it.`,
    `The models the CLI lists now:\n${(options.length ? options : catalog.models.map((id) => `- ${id}`)).join('\n')}`,
    `Which one of these families took over its place: ${families.join(', ')}?`,
    'Take the one its provider names as the replacement. Where none is named, take the one for the same kind of work at the same class of quality, for everyday demanding work rather than the slowest or the cheapest. Look it up in the provider\'s own documentation when you can, and do not guess from a name alone.',
    'End your answer with one line of JSON and nothing after it: {"successor":"<one family from the list>"}',
  ].join('\n\n');
}

function successorIn(answer: string | null, families: string[]): string | null {
  for (const [text] of [...(answer ?? '').matchAll(/\{[^{}]*\}/g)].reverse()) {
    try {
      const named = (JSON.parse(text) as { successor?: unknown }).successor;
      if (typeof named === 'string' && families.includes(named)) return named;
    } catch { /* not the answer's JSON */ }
  }
  return null;
}

export class ModelSuccessorService {
  private readonly d: ModelSuccessorDeps;
  private readonly known: Partial<Record<ProviderId, Successors>>;
  private readonly asked = new Map<string, number>();

  constructor(deps: ModelSuccessorDeps) {
    this.d = deps;
    this.known = this.read();
    for (const [provider, successors] of Object.entries(this.known)) deps.apply(provider as ProviderId, successors);
  }

  /** A CLI's model list was read. Never throws. */
  async observe(catalog: ProviderModels): Promise<void> {
    const { provider, models } = catalog;
    const families = familiesOf(provider, models);
    if (catalog.source !== 'live' || !families.length) return;
    const used = new Set(this.d.named(provider).map(familyNamed).filter((family): family is string => family !== null));
    for (const family of used) {
      const successor = this.known[provider]?.[family];
      if (resolveFamily(provider, family, models) || (successor && families.includes(successor))) continue;
      const key = `${provider}:${family}:${successor ?? ''}`;
      const now = (this.d.now ?? Date.now)();
      if (now - (this.asked.get(key) ?? -Infinity) < RETRY_MS) continue;
      this.asked.set(key, now);
      try {
        const next = successorIn(await this.d.ask(provider, successorPrompt(family, catalog, families)), families);
        if (!next) continue;
        this.known[provider] = { ...this.known[provider], [family]: next };
        this.write();
        this.d.apply(provider, this.known[provider]!);
        this.d.notify(provider, family, next);
      } catch (error) {
        console.warn(`[models] no successor for ${key}: ${(error as Error).message}`); // i18n-ignore: the log
      }
    }
  }

  private read(): Partial<Record<ProviderId, Successors>> {
    try {
      return JSON.parse(readFileSync(this.d.stateFile, 'utf8')) as Partial<Record<ProviderId, Successors>>;
    } catch {
      return {};
    }
  }

  private write(): void {
    mkdirSync(dirname(this.d.stateFile), { recursive: true });
    writeFileSync(`${this.d.stateFile}.new`, JSON.stringify(this.known));
    renameSync(`${this.d.stateFile}.new`, this.d.stateFile);
  }
}

/** Asks a CLI on its own default model, in an empty folder; null when it is held, signed out or fails. */
export function askCli(deps: { backend: ExecutionBackend; monitor: Pick<ProviderMonitor, 'acquire' | 'recordQuota' | 'recordOutcome' | 'isAvailable'>; cwd: string }): ModelSuccessorDeps['ask'] {
  return async (provider, prompt) => {
    if (!deps.monitor.isAvailable(provider)) return null;
    const signal = AbortSignal.timeout(ASK_TIMEOUT_MS);
    const release = await deps.monitor.acquire(provider, signal, { returnIfUnavailable: true });
    if (!release) return null;
    try {
      mkdirSync(deps.cwd, { recursive: true, mode: 0o700 });
      const stamp = new Date(0).toISOString();
      const result = await deps.backend.run({
        agent: { id: `model-successor-${provider}`, name: 'Cortex', role: 'Model catalog', persona: {}, avatarUrl: null, provider, preferredModel: null,
          fallbackModels: [], fallbackEngines: [], preferredEffort: null, active: true, system: 'cortex', createdAt: stamp, updatedAt: stamp },
        model: null, mode: 'read_only', cwd: deps.cwd, prompt, role: 'lead', phase: 'chat', signal,
        timeoutMs: ASK_TIMEOUT_MS, turnTimeoutSec: ASK_TIMEOUT_MS / 1000, webSearch: true,
      });
      deps.monitor.recordQuota(result.quota, null);
      deps.monitor.recordOutcome(provider, { ok: result.ok, cancelled: result.cancelled || signal.aborted, errorClass: result.errorClass }, 'cortex');
      return result.ok ? result.answer ?? null : null;
    } finally {
      release();
    }
  };
}
