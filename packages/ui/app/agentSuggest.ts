/**
 * The built-in agent portraits (ContentTrail's, packages/ui/assets/agents) and the name and portrait
 * a new agent starts with — ContentTrail's AgentController::create: a name nobody on the team has
 * and a portrait nobody wears, a woman's name for a woman's portrait. A character portrait comes
 * with its own name, which it keeps while that name is free.
 */
export type Gender = 'w' | 'm';

export interface Portrait {
  url: string;
  gender: Gender;
  /** The name a character portrait comes with. */
  name?: string;
}

/** ContentTrail's name pools; names are never translated. */
export const FEMALE_NAMES = ['Mia', 'Zoe', 'Ava', 'Emma', 'Lily', 'Ella', 'Chloe', 'Ruby', 'Sara', 'Lucy', 'Lia', 'Eve', 'Ivy', 'Joy', 'Fay', 'Rose', 'Nia', 'Amy', 'Liv', 'May', 'Hope', 'Jade', 'Luna', 'Kira', 'Tara', 'Cleo']; // i18n-ignore: names are never translated
export const MALE_NAMES = ['Max', 'Leo', 'Finn', 'Jack', 'Noah', 'Alex', 'Tom', 'Sam', 'Ben', 'Luke', 'Dan', 'Ray', 'Eli', 'Ian', 'Zack', 'Owen', 'Cody', 'Rex', 'Jay', 'Roy', 'Kai', 'Cole', 'Zane', 'Beau', 'Gage', 'Seth']; // i18n-ignore: names are never translated

/** The named agents' own portraits: shown in the gallery, never suggested for someone else. */
const NAMED: Array<[string, Gender]> = [
  ['ava', 'w'], ['cleo', 'w'], ['gabe', 'm'], ['hugo', 'm'], ['ivy', 'w'], ['jade', 'w'],
  ['leo', 'm'], ['maya', 'w'], ['nova', 'w'], ['orion', 'm'], ['zane', 'm'], ['zoe', 'w'],
];
/** Unnamed portraits; a "-w" file is a woman's. */
const PORTRAITS = [
  '1', '2-w', '3', '4', '5-w', '6-w', '7', '8', '9-w', '10', '11', '12-w', '13-w', '14', '15-w', '16-w', '17', '18', '19', '20', '21-w', '22',
  '23', '24-w', '25', '26-w', '27', '28-w', '29', '30-w', '31', '32-w', '33', '34-w', '35', '36-w', '37', '38-w', '39', '40-w', '41', '42-w', '43', '44-w', '45', '46-w', '47', '48-w', '49', '50-w', '51', '52-w',
  '53', '54-w', '55', '56-w', '57', '58-w', '59', '60-w', '61', '62-w', '63', '64-w', '65', '66-w', '67', '68-w', '69', '70-w', '71', '72-w', '73', '74-w', '75', '76-w', '77', '78-w', '79', '80-w', '81', '82-w',
  '83', '84-w', '85', '86-w', '87', '88-w', '89', '90-w', '91', '92-w', '93', '94-w', '95', '96-w', '97', '98-w', '99', '100-w', '101', '102-w', '103', '104-w', '105', '106-w', '107', '108-w', '109', '110-w', '111', '112-w',
];
/** ContentTrail's more5 and more6 portraits, kept in their original PNG format. */
const PNG_PORTRAITS = [
  '113', '114-w', '115', '116-w', '117', '118-w', '119', '120-w', '121', '122-w', '123', '124-w', '125', '126-w', '127', '128-w', '129', '130-w', '131', '132-w', '133', '134-w', '135', '136-w', '137', '138-w', '139', '140-w', '141', '142-w',
  '143', '144-w', '145', '146-w', '147', '148-w', '149', '150-w', '151', '152-w', '153', '154-w', '155', '156-w', '157', '158-w', '159', '160-w', '161', '162-w', '163', '164-w', '165', '166-w', '167', '168-w', '169', '170-w', '171', '172-w', '173', '174-w', '175', '176-w', '177', '178-w', '179', '180-w', '181', '182-w',
];
/** Character portraits named after their person ("lina-2-w" is a second Lina, a woman). */
const CHARACTERS = [
  'dax', 'lina-w', 'milo', 'sora-w', 'rex', 'nova-2-w', 'dax-2', 'lina-2-w', 'rina-w', 'zek', 'skye-w', 'kai', 'morgan-w',
  'ezra', 'quinn-w', 'juno', 'faye-w', 'leo-2', 'aria-w', 'jayden', 'noah', 'zoey-w', 'jayson', 'hazel-w', 'maverick', 'sage-w',
];

const genderOf = (file: string): Gender => (file.endsWith('-w') ? 'w' : 'm');
const nameOf = (file: string) => {
  const base = file.replace(/(-\d+)?(-w)?$/, '');
  return base.charAt(0).toUpperCase() + base.slice(1);
};

const SUGGESTED: Portrait[] = [
  ...PORTRAITS.map((f) => ({ url: `/agents/portraits/${f}.jpg`, gender: genderOf(f) })),
  ...PNG_PORTRAITS.map((f) => ({ url: `/agents/portraits/${f}.png`, gender: genderOf(f) })),
  ...CHARACTERS.map((f) => ({ url: `/agents/characters/${f}.webp`, gender: genderOf(f), name: nameOf(f) })),
];

/** Every built-in portrait, in the order the Avatar tab shows them. */
export const GALLERY: Portrait[] = [...NAMED.map(([n, gender]) => ({ url: `/agents/${n}.webp`, gender, name: nameOf(n) })),
  { url: '/agents/portraits/liora.png', gender: 'w', name: 'Liora' }, // i18n-ignore: agent identity.
  { url: '/agents/portraits/silas.png', gender: 'm', name: 'Silas' }, // i18n-ignore: agent identity.
  ...SUGGESTED];

/**
 * The portrait for an agent Cortex proposed: the character portrait of its name while nobody wears
 * it, else a free one of its gender. `seed` (the message id) keeps the pick the same on every render.
 */
export function proposalPortrait(agent: { name: string; gender: Gender | null; takenUrls: Array<string | null> }, seed: string): string | null {
  const taken = new Set(agent.takenUrls);
  const free = SUGGESTED.filter((p) => !taken.has(p.url));
  const named = free.find((p) => p.name?.toLowerCase() === agent.name.trim().toLowerCase());
  if (named) return named.url;
  const fitting = agent.gender ? free.filter((p) => p.gender === agent.gender) : free;
  const pool = fitting.length ? fitting : free;
  if (!pool.length) return null;
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return pool[hash % pool.length]!.url;
}

export function suggestAgent(
  taken: { names: string[]; avatarUrls: Array<string | null> },
  random: () => number = Math.random,
): { name: string; avatarUrl: string } | null {
  const usedNames = new Set(taken.names.map((n) => n.trim().toLowerCase()));
  const usedUrls = new Set(taken.avatarUrls);
  const pick = <T>(list: T[]): T | undefined => list[Math.floor(random() * list.length)];
  const portrait = pick(SUGGESTED.filter((p) => !usedUrls.has(p.url)));
  if (!portrait) return null;
  const pool = portrait.gender === 'w' ? FEMALE_NAMES : MALE_NAMES;
  const freeName = (n: string) => !usedNames.has(n.toLowerCase());
  const name = portrait.name && freeName(portrait.name) ? portrait.name : pick(pool.filter(freeName)) ?? portrait.name ?? pool[0]!;
  return { name, avatarUrl: portrait.url };
}
