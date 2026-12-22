/**
 * An agent's own effort level (Agent.preferredEffort, and the effort of each of its fallback
 * engines): the levels its CLI and model take. Claude Code takes it as `--effort`, Codex as
 * model_reasoning_effort; Antigravity carries the level in the model name, which a run builds from
 * it (resolveEngineModel). A work item's choice for the agent (its run policy) comes before all of this.
 */
import { m } from '@orqestria/i18n';
import { adapters, orderEfforts, resolveFamily, type ModelList, type ModelOption, type ProviderId } from '@orqestria/providers';
import type { Engine } from './engines.ts';
import type { AgentModelSelection } from './agents.ts';
import { DomainError } from './errors.ts';

type Listing = Pick<ModelList, 'options'> & Partial<Pick<ModelList, 'models' | 'source'>>;

/**
 * The levels a model takes: its own, or for a model the list does not show (the CLI's default
 * model among them) every level the CLI's models take.
 */
export function effortsFor(list: Listing, model: string | null): string[] {
  const option = model ? list.options?.find((o) => o.id === model) : undefined;
  return option ? option.efforts : orderEfforts((list.options ?? []).flatMap((o) => o.efforts));
}

/**
 * The listed model an engine's model stands for: the model itself, or for a family name (`astra`,
 * `argon`) the newest version of that family the CLI lists. Undefined when the list does not show it.
 */
function optionFor(provider: ProviderId, list: Listing, model: string): ModelOption | undefined {
  const direct = list.options?.find((o) => o.id === model);
  if (direct || !list.models) return direct;
  const id = resolveFamily(provider, model, list.models);
  return id ? list.options?.find((o) => o.id === id) : undefined;
}

/** Refuses an effort level an engine's CLI and model do not take. */
async function checkEngine(engine: Engine, models: (provider: ProviderId) => Promise<Listing>): Promise<void> {
  const effort = engine.effort;
  if (!effort) return;
  const list = await models(engine.provider);
  const model = engine.model;
  const option = model ? optionFor(engine.provider, list, model) : undefined;
  const allowed = effortsFor(list, option?.id ?? model);
  if (allowed.includes(effort)) return;
  const name = option?.label ?? model ?? adapters[engine.provider].displayName;
  throw new DomainError('validation_error', allowed.length
    ? m.srv_chat_effort_unsupported_allowed({ model: name, effort, allowed: allowed.join(', ') })
    : m.srv_chat_effort_unsupported({ model: name, effort }));
}

/** Refuses an effort level the agent's CLI and preferred model do not take, and one of a fallback engine that its CLI and model do not take. */
export async function checkAgentEffort(
  agent: { provider: ProviderId; modelSelection?: AgentModelSelection | null; preferredModel?: string | null; preferredEffort?: string | null; fallbackEngines?: Engine[] },
  models: (provider: ProviderId) => Promise<Listing>,
): Promise<void> {
  // Inactive saved settings survive switching modes. Tier selection supplies its own supported effort.
  if (agent.modelSelection && agent.modelSelection !== 'manual') return;
  if (agent.modelSelection === 'manual') {
    const list = await models(agent.provider);
    const selected = agent.preferredModel;
    if (list.source !== 'live') throw new DomainError('validation_error', m.srv_model_policy_catalog_unavailable({ provider: adapters[agent.provider].displayName }));
    if (!selected || !(list.models?.includes(selected) || list.options?.some((option) => option.id === selected))) {
      throw new DomainError('validation_error', m.srv_model_policy_unsupported({ model: selected ?? '', alternatives: (list.options?.map((option) => option.id) ?? list.models ?? []).slice(0, 5).join(', ') }));
    }
    if (agent.provider === 'antigravity' && agent.preferredEffort) {
      const encodedEffort = list.options?.flatMap(option => option.efforts.filter(effort => `${option.id}-${effort}` === selected))[0];
      if (encodedEffort && agent.preferredEffort !== encodedEffort) {
        throw new DomainError('validation_error', m.srv_chat_effort_unsupported_allowed({ model: selected, effort: agent.preferredEffort, allowed: encodedEffort }));
      }
    }
  }
  await checkEngine({ provider: agent.provider, model: agent.preferredModel ?? null, effort: agent.preferredEffort ?? null }, models);
  if (agent.modelSelection === 'manual') return;
  for (const engine of agent.fallbackEngines ?? []) await checkEngine(engine, models);
}
