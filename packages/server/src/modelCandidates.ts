/** Fresh catalog evidence for a lead's model decision. No identity, price or version ranking. */
import { adapters, resolveModelSelection, type ModelRequirements, type ProviderId } from '@orqestria/providers';
import type { Db } from './db.ts';
import type { ProviderHealthService } from './providerHealth.ts';

export interface ObservedRange { min: number; max: number }
export interface LocalModelEvidence {
  source: 'local_executions';
  /** Matches the persisted phase exactly; null explicitly means all workloads. */
  taskClass: string | null;
  sampleCount: number;
  runtimeSucceeded: number;
  runtimeFailed: number;
  runtimeCancelled: number;
  runtimeInterrupted: number;
  observedFrom: string | null;
  observedTo: string | null;
  durationMs: ObservedRange | null;
  reportedCostUsd: ObservedRange | null;
  costSampleCount: number;
  /** A CLI exit status is not a verified task outcome or a benchmark. */
  verifiedQuality: null;
}
export interface ModelCandidate {
  provider: ProviderId;
  /** Exact CLI model ID, or a documented Claude alias whose entitlement remains unverified. */
  model: string;
  label: string;
  description: string | null;
  efforts: string[];
  defaultEffort: string | null;
  capabilityEvidence: { source: 'live' | 'unknown'; contextWindow: number | null; inputModalities: string[] | null };
  catalog: { source: 'live' | 'documented_alias'; checkedAt: string; observedAt: string | null; command: string | null };
  localEvidence: LocalModelEvidence;
}

export class ModelCandidateService {
  private readonly providers: Pick<ProviderHealthService, 'models'>;
  private readonly db?: Db;
  private readonly projectId?: string;
  constructor(options: { providers: Pick<ProviderHealthService, 'models'>; db?: Db; projectId?: string }) {
    this.providers = options.providers;
    this.db = options.db;
    this.projectId = options.projectId;
  }

  /** Current eligible choices in CLI order, without a menu limit or invented capability scores. */
  async modelCandidates(provider: ProviderId, requirements: ModelRequirements = {}, taskClass?: string): Promise<ModelCandidate[]> {
    const list = await this.providers.models(provider);
    // No account listing exists for Claude Code. Aliases may resolve future versions, but never
    // establish a live model list, a new family, or account entitlement without an actual run.
    const ids = list.source === 'live' ? list.models : provider === 'claude-code' ? [...(adapters[provider].modelAliases ?? [])] : [];
    return [...new Set(ids)].flatMap(model => {
      const resolved = resolveModelSelection(provider, 'balanced', model, list, requirements);
      if (!resolved.ok) return [];
      const option = list.options?.find(option => option.id === model
        || (provider === 'antigravity' && option.efforts.some(effort => `${option.id}-${effort}` === model)));
      const live = list.source === 'live';
      const observedEfforts = live && option?.effortsSource !== 'fallback';
      const encodedEffort = provider === 'antigravity' ? option?.efforts.find(effort => `${option.id}-${effort}` === model) : undefined;
      return [{ provider, model, label: option?.label ?? model, description: live ? option?.description ?? null : null,
        efforts: encodedEffort ? [encodedEffort] : observedEfforts ? [...(option?.efforts ?? [])] : [],
        defaultEffort: encodedEffort ?? (observedEfforts ? option?.defaultEffort ?? null : null),
        capabilityEvidence: { source: live ? 'live' as const : 'unknown' as const,
          contextWindow: live ? option?.contextWindow ?? null : null, inputModalities: live ? option?.inputModalities ?? null : null },
        catalog: { source: resolved.decision.source, checkedAt: list.checkedAt, observedAt: live ? list.observedAt ?? list.checkedAt : null, command: list.command ?? null },
        localEvidence: this.localEvidence(provider, model, taskClass) }];
    });
  }

  private localEvidence(provider: ProviderId, model: string, taskClass?: string): LocalModelEvidence {
    const empty: LocalModelEvidence = { source: 'local_executions', taskClass: taskClass ?? null, sampleCount: 0,
      runtimeSucceeded: 0, runtimeFailed: 0, runtimeCancelled: 0, runtimeInterrupted: 0,
      observedFrom: null, observedTo: null, durationMs: null, reportedCostUsd: null, costSampleCount: 0, verifiedQuality: null };
    if (!this.db || !this.projectId) return empty;
    // Exact model observations only: aliases, other projects and different workloads cannot borrow
    // each other's results. Reviewer executions are not task-quality judgements either.
    const row = this.db.prepare(`SELECT count(*) n,
      sum(e.state = 'succeeded') succeeded, sum(e.state = 'failed') failed,
      sum(e.state = 'cancelled') cancelled, sum(e.state = 'interrupted') interrupted,
      min(e.finished_at) first_observed, max(e.finished_at) last_observed,
      min(CASE WHEN julianday(e.finished_at) >= julianday(e.started_at) THEN round((julianday(e.finished_at) - julianday(e.started_at)) * 86400000) END) min_duration,
      max(CASE WHEN julianday(e.finished_at) >= julianday(e.started_at) THEN round((julianday(e.finished_at) - julianday(e.started_at)) * 86400000) END) max_duration,
      min(CASE WHEN json_valid(e.usage) AND json_type(e.usage, '$.costUsd') IN ('integer','real') AND json_extract(e.usage, '$.costUsd') >= 0 THEN json_extract(e.usage, '$.costUsd') END) min_cost,
      max(CASE WHEN json_valid(e.usage) AND json_type(e.usage, '$.costUsd') IN ('integer','real') AND json_extract(e.usage, '$.costUsd') >= 0 THEN json_extract(e.usage, '$.costUsd') END) max_cost,
      count(CASE WHEN json_valid(e.usage) AND json_type(e.usage, '$.costUsd') IN ('integer','real') AND json_extract(e.usage, '$.costUsd') >= 0 THEN 1 END) priced
      FROM executions e JOIN phase_attempts a ON a.id = e.attempt_id
      WHERE e.project_id = ? AND e.provider = ? AND e.model = ? AND e.finished_at IS NOT NULL
        AND e.state IN ('succeeded','failed','cancelled','interrupted') AND (? IS NULL OR a.phase = ?)`)
      .get(this.projectId, provider, model, taskClass ?? null, taskClass ?? null) as Record<string, number | string | null>;
    const range = (min: unknown, max: unknown): ObservedRange | null => typeof min === 'number' && Number.isFinite(min)
      && typeof max === 'number' && Number.isFinite(max) ? { min, max } : null;
    return { ...empty, sampleCount: Number(row.n), runtimeSucceeded: Number(row.succeeded ?? 0), runtimeFailed: Number(row.failed ?? 0),
      runtimeCancelled: Number(row.cancelled ?? 0), runtimeInterrupted: Number(row.interrupted ?? 0),
      observedFrom: typeof row.first_observed === 'string' ? row.first_observed : null,
      observedTo: typeof row.last_observed === 'string' ? row.last_observed : null,
      durationMs: range(row.min_duration, row.max_duration), reportedCostUsd: range(row.min_cost, row.max_cost), costSampleCount: Number(row.priced) };
  }
}
