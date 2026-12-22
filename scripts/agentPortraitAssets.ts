import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface PortraitMember {
  name: string;
  avatarUrl?: string | null;
}

/** Check the actual UI copy that will ship, rather than just the source asset directory. */
export function assertAgentPortraitAssets(options: { repo: string; uiDir: string; members: readonly PortraitMember[] }): void {
  for (const member of options.members) {
    const url = member.avatarUrl;
    if (!url?.startsWith('/agents/')) continue;
    const path = url.slice(1);
    let source: Buffer;
    let shipped: Buffer;
    try {
      source = readFileSync(join(options.repo, 'packages/ui/assets', path));
    } catch (cause) {
      throw new Error(`Default portrait source missing for ${member.name}: ${url}`, { cause });
    }
    try {
      shipped = readFileSync(join(options.uiDir, path));
    } catch (cause) {
      throw new Error(`Shipped UI portrait missing for ${member.name}: ${url}`, { cause });
    }
    if (!source.length || !source.equals(shipped)) {
      throw new Error(`Shipped UI portrait differs from its source for ${member.name}: ${url}`);
    }
  }
}
