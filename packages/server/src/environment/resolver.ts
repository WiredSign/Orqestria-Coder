/**
 * Resolution (spec section 6.0): each need is asked of the sources in order (the machine first);
 * the first that has it without installing wins. Only the gap is offered, by the first source that
 * can supply it, and what nothing can supply is named. Resolving never installs anything.
 */
import { createHash } from 'node:crypto';
import { requirementKey, type EnvironmentRequirements, type ToolRequirement } from './requirements.ts';
import { isMatch, type MissReason, type Offer, type ToolMatch, type ToolSource } from './source.ts';

/** `unverified`: a source could look it up only once it is installed itself. */
export interface Unsatisfiable { need: ToolRequirement; reason: MissReason | 'unverified' }

export interface Resolution {
  /** Changes with the needs and with what satisfies them (a machine tool's version or path). */
  key: string;
  matches: ToolMatch[];
  gap: ToolRequirement[];
  offer: Offer | null;
  unsatisfiable: Unsatisfiable[];
}

const TELLING: Record<MissReason, number> = { not_found: 0, version: 1, extension: 2 };

/** The tools a set of needs comes to: its tools, then the programs of its services (Valkey), once each. */
export function toolNeeds(needs: EnvironmentRequirements): ToolRequirement[] {
  const tools = [...needs.tools];
  for (const service of needs.services) {
    if (!tools.some((tool) => tool.name === service.type)) tools.push({ name: service.type, ...(service.version ? { version: service.version } : {}) });
  }
  return tools;
}

export async function resolve(needs: EnvironmentRequirements, sources: ToolSource[]): Promise<Resolution> {
  const matches: ToolMatch[] = [];
  const gap: ToolRequirement[] = [];
  const misses = new Map<string, MissReason>();
  for (const need of toolNeeds(needs)) {
    let match: ToolMatch | null = null;
    for (const source of sources) {
      const found = await source.find(need);
      if (isMatch(found)) {
        match = found;
        break;
      }
      const before = misses.get(need.name);
      if (!before || TELLING[found.miss] > TELLING[before]) misses.set(need.name, found.miss);
    }
    if (match) matches.push(match);
    else gap.push(need);
  }

  let offer: Offer | null = null;
  const unverified = new Set<string>();
  if (gap.length) {
    let partial: Offer | null = null;
    for (const source of sources) {
      const offered = await source.offer(gap);
      for (const name of offered?.unverified ?? []) unverified.add(name);
      if (!offered || !offered.covers.length) continue;
      if (offered.covers.length === gap.length) {
        offer = offered;
        break;
      }
      partial ??= offered;
    }
    offer ??= partial;
  }
  const covered = new Set(offer?.covers ?? []);
  const unsatisfiable: Unsatisfiable[] = gap.filter((need) => !covered.has(need.name))
    .map((need) => ({ need, reason: unverified.has(need.name) ? 'unverified' : misses.get(need.name) ?? 'not_found' }));

  const resolved = matches.map((m) => ({ name: m.name, source: m.source, version: m.version, binaries: Object.entries(m.binaries).sort(([a], [b]) => a.localeCompare(b)) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const key = createHash('sha256').update(requirementKey(needs)).update(JSON.stringify(resolved)).digest('hex');
  return { key, matches, gap, offer, unsatisfiable };
}
