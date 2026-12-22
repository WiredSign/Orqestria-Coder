import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ALL_SPECIALISTS } from '../packages/server/src/specialists/index.ts';

/** Compact model-input baselines; UI labels themselves always resolve through @orqestria/i18n. */
export function specialistUiData() {
  return ALL_SPECIALISTS.map((s) => ({
    name: s.name,
    key: s.group === 'game' ? `game_experts_${s.id.replaceAll('-', '_')}` : `specialists_${['crm', 'discovery', 'opensource'].includes(s.group) ? 'crm' : ['education', 'recruitment'].includes(s.group) ? 'domain' : 'engineering'}_${s.id.replaceAll('-', '_')}`,
    role: s.role,
    objective: s.persona.primaryObjective ?? s.description,
    expertise: s.description,
    personaExpertise: s.persona.expertise ?? '',
    provider: s.provider,
    model: s.preferredModel,
    avatarUrl: `/agents/portraits/${s.portrait}`,
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  writeFileSync(resolve(import.meta.dirname, '../packages/ui/src/specialistCatalog.json'), `${JSON.stringify(specialistUiData(), null, 2)}\n`);
}
