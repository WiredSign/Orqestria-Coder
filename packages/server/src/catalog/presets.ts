/** Shared built-in team membership for project selection and portable catalog packages. */
export const BUILTIN_TEAM_PRESETS = [
  { id: 'gamedev', templateIds: ['unity'], agentNames: ['Max', 'Jett', 'Lumi', 'Soren', 'Niko', 'Vega', 'Riff', 'Tessa', 'Orion', 'Atlas', 'Maya', 'Cleo'] }, // i18n-ignore: agent names are not translated.
  { id: 'crm', templateIds: ['crm'], agentNames: ['Iris', 'Oren', 'Keir', 'Milan', 'Nila', 'Hugo', 'Celia', 'Bastian', 'Edda', 'Rami', 'Elin', 'Cedric', 'Maren', 'Axel', 'Orion', 'Aria', 'Permit', 'Atlas', 'Proof'] }, // i18n-ignore: agent names are not translated.
  { id: 'erp', templateIds: ['erp'], agentNames: ['Axel', 'Orion', 'Leo', 'Lara', 'Blake', 'Tenant', 'Permit', 'Flow', 'Graph', 'Meter', 'Sync', 'Proof', 'Atlas', 'Maya', 'Cleo'] }, // i18n-ignore: agent names are not translated.
  { id: 'website', templateIds: ['website', 'landing-page', 'wordpress'], agentNames: ['Aria', 'Pixel', 'Clara', 'A11y', 'Prism', 'Leo', 'Lara', 'Vera', 'Focus', 'Lexa', 'Atlas', 'Nova', 'Cleo'] }, // i18n-ignore: agent names are not translated.
  { id: 'webapp', templateIds: ['saas', 'pwa', 'webshop', 'shopify', 'woocommerce', 'laravel', 'codeigniter', 'nextjs'], agentNames: ['Orion', 'Leo', 'Aria', 'Lara', 'Vera', 'Ada', 'Pixel', 'Prism', 'A11y', 'Blake', 'Tenant', 'Permit', 'Sync', 'Otto', 'Atlas', 'Maya', 'Nova', 'Cleo'] }, // i18n-ignore: agent names are not translated.
  { id: 'mobile', templateIds: ['mobile-app', 'react-native', 'flutter', 'native-mobile', 'mobile'], agentNames: ['Finn', 'Mira', 'Orion', 'Leo', 'Aria', 'Sync', 'Permit', 'Blake', 'Pulse', 'Atlas', 'Nova', 'Maya', 'Cleo'] }, // i18n-ignore: agent names are not translated.
  { id: 'internal', agentNames: ['Orion', 'Leo', 'Aria', 'Axel', 'Flow', 'Graph', 'Craft', 'Permit', 'Sync', 'Echo', 'Otto', 'Proof', 'Atlas', 'Maya', 'Cleo'] }, // i18n-ignore: agent names are not translated.
  { id: 'desktop', templateIds: ['desktop-app'], agentNames: ['Dex', 'Orion', 'Leo', 'Aria', 'Pixel', 'Otto', 'Pulse', 'Patch', 'Quinn', 'Atlas', 'Repro', 'Maya', 'Cleo'] }, // i18n-ignore: agent names are not translated.
  { id: 'discovery', titleKey: 'specialist_team_discovery_title', descriptionKey: 'specialist_team_discovery_description', agentNames: ['Iris', 'Oren', 'Sable', 'Keir', 'Inno'] }, // i18n-ignore: agent names are not translated.
  { id: 'opensource', titleKey: 'specialist_team_opensource_title', descriptionKey: 'specialist_team_opensource_description', agentNames: ['Yara', 'Bram', 'Keir', 'Atlas'] }, // i18n-ignore: agent names are not translated.
  { id: 'frontend', templateIds: ['ui-design'], titleKey: 'specialist_team_frontend_title', descriptionKey: 'specialist_team_frontend_description', agentNames: ['Basil', 'Cora', 'Dorian', 'Elara', 'Henrik', 'Iona', 'Leif', 'Maeve', 'Remy', 'Aria'] }, // i18n-ignore: agent names are not translated.
  { id: 'ai', titleKey: 'specialist_team_ai_title', descriptionKey: 'specialist_team_ai_description', agentNames: ['Selene', 'Cato', 'Nia', 'Oswin', 'Alina', 'Ellis', 'Freya', 'Noel', 'Zora'] }, // i18n-ignore: agent names are not translated.
  { id: 'recovery', titleKey: 'specialist_team_recovery_title', descriptionKey: 'specialist_team_recovery_description', agentNames: ['Bruno', 'Eira', 'Ivo', 'Lyra', 'Stellan', 'Thea'] }, // i18n-ignore: agent names are not translated.
] as const;

export type BuiltinTeamPresetId = (typeof BUILTIN_TEAM_PRESETS)[number]['id'];

/**
 * The presets a project's kinds call for: the kinds the person chose, or the ones its code shows (skills.ts detection).
 * Without one, the general web team starts. The name and brief are not read for meaning: the intake plan and the
 * project's lead staff what the work turns out to need (AGENTS.md, "Universal mechanisms, not cases").
 */
export function recommendBuiltinTeamPresetIds(context: { templateIds?: readonly string[] }): BuiltinTeamPresetId[] {
  const kinds = new Set((context.templateIds ?? []).map((id) => id.toLowerCase()));
  const matched = BUILTIN_TEAM_PRESETS.filter((preset) => 'templateIds' in preset && preset.templateIds.some((id) => kinds.has(id))).map((preset) => preset.id);
  return matched.length ? matched : ['webapp'];
}
