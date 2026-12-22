/**
 * "Latest" model families: an agent names a family (`opus`, `astra`, `argon`) instead of a pinned
 * version, and a run takes the newest version the installed CLI lists.
 */
import { antigravity } from './adapters/antigravity.ts';
import { claudeCode } from './adapters/claude.ts';
import { codex } from './adapters/codex.ts';
import { EFFORT_ORDER, type ModelList, type ProviderId } from './types.ts';

const VERSION = '\\d+(?:\\.\\d+)*';

/**
 * How each CLI names a version of a family: groups are the version-less base id, the version and the
 * family. Antigravity lists one id per effort (`gemini-4-argon-high`); the base id leaves the level off.
 * Claude Code needs none: its aliases (`opus`) always mean the newest.
 */
const NAMES: Partial<Record<ProviderId, RegExp>> = {
  codex: new RegExp(`^(gpt-(${VERSION})-(.+))$`),
  antigravity: new RegExp(`^(gemini-(${VERSION})-(.+?))(?:-(?:${EFFORT_ORDER.join('|')}))?$`),
};

function parse(provider: ProviderId, id: string): { base: string; version: string; family: string } | null {
  const m = NAMES[provider]?.exec(id);
  return m ? { base: m[1]!, version: m[2]!, family: m[3]! } : null;
}

/** Dotted numeric versions: "10" is above "9.5", "6" above "5.6". Negative, zero, positive like a sort comparator. */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

/** The families a CLI offers, in the order its models list them. */
export function familiesOf(provider: ProviderId, models: readonly string[]): string[] {
  if (provider === 'claude-code') return [...(claudeCode.modelAliases ?? [])];
  return [...new Set(models.flatMap((id) => parse(provider, id)?.family ?? []))];
}

/** The newest version of a family as a `--model` value (Antigravity: without the effort level); null when the CLI has none. */
export function resolveFamily(provider: ProviderId, family: string, models: readonly string[]): string | null {
  if (provider === 'claude-code') return claudeCode.modelAliases?.includes(family) ? family : null;
  let best: { base: string; version: string } | null = null;
  for (const id of models) {
    const parsed = parse(provider, id);
    if (parsed?.family === family && (!best || compareVersions(parsed.version, best.version) > 0)) best = parsed;
  }
  return best?.base ?? null;
}

/** As resolveFamily, or the successor the list names for a family its CLI retired. */
function familyOrSuccessor(provider: ProviderId, family: string, list: Pick<ModelList, 'models' | 'successors'>): string | null {
  const successor = list.successors?.[family];
  return resolveFamily(provider, family, list.models) ?? (successor ? resolveFamily(provider, successor, list.models) : null);
}

/**
 * What a run passes to its CLI for an agent's model (a family or a model id) and effort. Null: this
 * engine cannot use that model. Antigravity takes the effort as part of the model name.
 */
export function resolveEngineModel(
  provider: ProviderId,
  model: string | null,
  effort: string | null,
  list: Pick<ModelList, 'models' | 'options' | 'successors'>,
): { model: string | null; effort: string | null } | null {
  if (model === null) return { model: null, effort: provider === 'antigravity' ? null : effort };
  if (provider === 'claude-code') return { model, effort };
  const optionOf = (id: string) => list.options?.find((o) => o.id === id);
  if (provider === 'codex') {
    const id = list.models.includes(model) ? model : familyOrSuccessor(provider, model, list);
    if (!id) return null;
    const efforts = optionOf(id)?.efforts;
    return { model: id, effort: effort && (!efforts || efforts.includes(effort)) ? effort : null };
  }
  if (list.models.includes(model)) return { model, effort: null };
  // A family may carry its level (`argon-high`): the newest version at that level, like a pinned id.
  const written = /^([a-z]+)-([a-z]+)$/.exec(model);
  const encoded = written && (EFFORT_ORDER as readonly string[]).includes(written[2]!) ? { family: written[1]!, effort: written[2]! } : null;
  const base = optionOf(model) ? model : familyOrSuccessor(provider, encoded?.family ?? model, list);
  if (!base) return null;
  const option = optionOf(base);
  const wanted = encoded?.effort ?? effort;
  const level = wanted && option?.efforts.includes(wanted) ? wanted : option?.defaultEffort;
  return { model: level ? `${base}-${level}` : base, effort: null };
}

/** The existing workflow levels, also used for task-dependent agent selection. */
export type ModelIntelligenceLevel = 'light' | 'balanced' | 'strong';
export interface ModelRequirements {
  /** An actual minimum, not a prompt-length estimate. Unknown capacity cannot satisfy it. */
  contextTokens?: number;
  /** A host estimate may reject known insufficient capacity; it never verifies an unknown window. */
  estimatedContextTokens?: number;
  images?: boolean;
  /** Verified quality escalation at the strong tier: request xhigh reasoning effort when supported, falling back to high. */
  boost?: boolean;
}
export type ModelSelectionFailure = 'catalog_unavailable' | 'model_unsupported' | 'context_unknown' | 'context_insufficient' | 'images_unknown' | 'images_unsupported';
export interface ModelSelectionDecision {
  provider: ProviderId;
  level: ModelIntelligenceLevel;
  requestedModel: string;
  model: string;
  effort: string | null;
  /** An alias is documented, but its account entitlement is only established when the CLI runs. */
  source: 'live' | 'documented_alias';
}

/** Model input capability checks share the same catalog evidence for tier and exact choices. */
export function modelRequirementsFailure(provider: ProviderId, model: string | null,
  list: Pick<ModelList, 'options' | 'source'>, requirements: ModelRequirements = {}): ModelSelectionFailure | null {
  const option = list.source === 'live' ? list.options?.find((candidate) => candidate.id === model
    || (provider === 'antigravity' && candidate.efforts.some((effort) => `${candidate.id}-${effort}` === model))
    || (provider === 'claude-code' && model && claudeCode.modelAliases?.includes(model) && candidate.id.startsWith(`claude-${model}-`))) : undefined;
  if (requirements.contextTokens !== undefined) {
    if (!Number.isSafeInteger(requirements.contextTokens) || requirements.contextTokens <= 0 || !option?.contextWindow) return 'context_unknown';
    if (option.contextWindow < requirements.contextTokens) return 'context_insufficient';
  }
  if (option?.contextWindow && Number.isFinite(requirements.estimatedContextTokens) && requirements.estimatedContextTokens! > option.contextWindow) return 'context_insufficient';
  if (requirements.images) {
    // An unknown answer refuses only on a CLI that sends the pictures with the prompt; elsewhere the agent opens them as files.
    if (!option?.inputModalities) return { 'claude-code': claudeCode, codex, antigravity }[provider].imagesWithPrompt ? 'images_unknown' : null;
    if (!option.inputModalities.includes('image')) return 'images_unsupported';
  }
  return null;
}

/**
 * Resolve the existing configured tier against CLI evidence. This does not search for a different
 * model by name, price or guessed capability. The engine walk may try the same tier on another CLI.
 * Claude has no listing command; its documented aliases remain usable, explicitly unverified.
 */
export function resolveModelSelection(
  provider: ProviderId,
  level: ModelIntelligenceLevel,
  requestedModel: string,
  list: Pick<ModelList, 'models' | 'options' | 'source'>,
  requirements: ModelRequirements = {},
): { ok: true; decision: ModelSelectionDecision } | { ok: false; reason: ModelSelectionFailure } {
  const alias = provider === 'claude-code' && claudeCode.modelAliases?.includes(requestedModel);
  if (list.source !== 'live' && !alias) return { ok: false, reason: 'catalog_unavailable' };
  const desiredEffort = { light: 'low', balanced: 'medium', strong: 'high' }[level];
  const boostModel = provider === 'antigravity' ? requestedModel.replace(/-high$/, '-xhigh') : requestedModel;
  const boosted = level === 'strong' && requirements.boost
    ? resolveEngineModel(provider, boostModel, 'xhigh', list)
    : null;
  const resolved = (boosted?.effort === 'xhigh' || (provider === 'antigravity' && boosted?.model?.endsWith('-xhigh')))
    ? boosted
    : resolveEngineModel(provider, requestedModel, desiredEffort, list);
  if (!resolved?.model || (provider === 'claude-code' && !alias && !list.models.includes(resolved.model))) {
    return { ok: false, reason: 'model_unsupported' };
  }
  const failure = modelRequirementsFailure(provider, resolved.model, list, requirements);
  if (failure) return { ok: false, reason: failure };
  return { ok: true, decision: { provider, level, requestedModel, ...resolved, model: resolved.model,
    source: list.source === 'live' ? 'live' : 'documented_alias' } };
}

/**
 * The `--model` value of a small job (an idea batch, a summary, a check) for the model someone named
 * for it, a family, an alias or an id: that model as the CLI lists it now, at its lowest effort. Null
 * when its list does not show it, was not read from the CLI, or nothing is named: the job then names
 * no model and the CLI runs its own default, so a model the CLI does not offer never reaches it.
 */
export function lightModel(provider: ProviderId, named: string | null, list: Pick<ModelList, 'models' | 'options' | 'source'>): string | null {
  if (!named) return null;
  const selected = resolveModelSelection(provider, 'light', named, list);
  return selected.ok ? selected.decision.model : null;
}

/** Only runtime-owned defaults may fall back to a live catalog; explicit selections stay exact. */
export function resolveAutomaticModelSelection(
  provider: ProviderId,
  level: ModelIntelligenceLevel,
  requestedModel: string,
  list: Pick<ModelList, 'models' | 'options' | 'source'>,
  requirements: ModelRequirements = {},
): ReturnType<typeof resolveModelSelection> {
  const selected = resolveModelSelection(provider, level, requestedModel, list, requirements);
  if (selected.ok || selected.reason !== 'model_unsupported' || list.source !== 'live') return selected;
  // Preserve provider order and capability checks; never infer quality from a model name.
  const candidates = [...new Set(list.models.map(model => list.options?.find(option => option.id === model
    || (provider === 'antigravity' && option.efforts.some(effort => `${option.id}-${effort}` === model)))?.id ?? model))];
  for (const model of candidates) {
    const candidate = resolveModelSelection(provider, level, model, list, requirements);
    if (candidate.ok) return candidate;
  }
  return selected;
}
