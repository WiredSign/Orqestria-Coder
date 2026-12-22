import { afterEach, describe, expect, it } from 'vitest';
import { message, setLocale } from '@orqestria/i18n';
import { specialistDescription, specialistRole, SPECIALIST_SEED_CATALOG } from '../src/specialistLabels';
import catalog from '../src/specialistCatalog.json';
import { DEFAULT_TEAM_CATALOG, PROJECT_TEAM_PRESETS, recommendPresetIds, resolvePresetAgentIds } from '../app/projectTeamPicker';
import { GALLERY } from '../app/agentSuggest';

afterEach(() => { localStorage.removeItem('orqestria.locale'); setLocale('en', { reload: false }); });

describe('specialist presentation', () => {
  it.each(['en', 'hu', 'de'] as const)('renders every new role and description from the %s catalog', (locale) => {
    localStorage.setItem('orqestria.locale', locale);
    expect(SPECIALIST_SEED_CATALOG).toHaveLength(catalog.length);
    for (const agent of SPECIALIST_SEED_CATALOG) {
      const entry = catalog.find((item) => item.name === agent.name)!;
      expect(specialistRole(agent)).toBe(message(`${entry.key}_role`));
      expect(specialistDescription(agent)).toBe(message(`${entry.key}_description`));
      expect(specialistRole(agent)).toBeTruthy();
      if (locale !== 'en') expect(specialistRole(agent)).not.toBe(entry.role);
      expect(specialistDescription(agent)).toBeTruthy();
      expect(GALLERY.some((portrait) => portrait.url === agent.avatarUrl)).toBe(true);
    }
  });

  it('preserves customized and renamed profiles instead of replacing user content', () => {
    setLocale('hu', { reload: false });
    const original = SPECIALIST_SEED_CATALOG[0]!;
    expect(specialistRole({ ...original, role: 'My own role' })).toBe('My own role');
    expect(specialistRole({ ...original, name: 'My own name' })).toBe(original.role);
    expect(specialistDescription({ ...original, persona: { primaryObjective: 'My own objective' } })).toBe('My own objective');
  });

  it('offers complete specialist groups before first setup and recommends them from the project kinds', () => {
    expect(DEFAULT_TEAM_CATALOG).toHaveLength(45 + catalog.length);
    for (const id of ['crm', 'discovery', 'opensource', 'frontend', 'ai', 'recovery'] as const) {
      const preset = PROJECT_TEAM_PRESETS.find((p) => p.id === id)!;
      expect(resolvePresetAgentIds([id], DEFAULT_TEAM_CATALOG)).toHaveLength(preset.agentNames.length);
    }
    expect(recommendPresetIds({ templateIds: ['crm', 'ui-design'] })).toEqual(['crm', 'frontend']);
    expect(recommendPresetIds({ templateIds: ['react-native'] })).toEqual(['mobile']);
    // The brief's words are not read: the lead and the intake plan staff what the work turns out to need.
    expect(recommendPresetIds({ description: 'CRM with AI automation and backup recovery', templateIds: [] })).toEqual(['webapp']);
  });
});
