import { message } from '@orqestria/i18n';
import type { ServerAgent } from './client/api';
import catalog from './specialistCatalog.json';

type Profile = Pick<ServerAgent, 'name' | 'role'> & { persona?: ServerAgent['persona'] };
const byName = new Map(catalog.map((entry) => [entry.name, entry]));

/** Translate only unchanged built-in copy; a user's edited profile remains their own content. */
export function specialistRole(agent: Profile): string {
  const entry = byName.get(agent.name);
  return entry && agent.role === entry.role ? message(`${entry.key}_role`) ?? agent.role : agent.role;
}

export function specialistDescription(agent: Profile): string {
  const value = agent.persona?.primaryObjective || agent.persona?.expertise || '';
  const entry = byName.get(agent.name);
  return entry && agent.role === entry.role && (value === entry.objective || value === entry.expertise)
    ? message(`${entry.key}_description`) ?? value : value;
}

/** Long editable model instructions are not a second untranslated card description. */
export function specialistExtraExpertise(agent: Profile): string | null {
  const objective = agent.persona?.primaryObjective?.trim();
  const expertise = agent.persona?.expertise?.trim();
  const entry = byName.get(agent.name);
  if (entry && agent.role === entry.role && (expertise === entry.personaExpertise || expertise === entry.expertise)) return null;
  return objective && expertise && objective !== expertise ? expertise : null;
}

/** Setup's preview uses the same portrait/model and canonical role as the actual seed. */
export const SPECIALIST_SEED_CATALOG: ServerAgent[] = catalog.map((entry) => ({
  id: entry.name.toLowerCase(),
  name: entry.name,
  role: entry.role,
  provider: entry.provider as ServerAgent['provider'],
  preferredModel: entry.model,
  preferredEffort: 'high',
  fallbackModels: [],
  avatarUrl: entry.avatarUrl,
  active: true,
  persona: { primaryObjective: entry.objective, expertise: entry.expertise },
}));
