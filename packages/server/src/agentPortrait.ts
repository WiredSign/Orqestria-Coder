/**
 * Reads an agent's portrait from its `avatarUrl`: an uploaded avatar (`/avatars/<sha>.<ext>`) from
 * the avatar store, a built-in one (`/agents/...`) from the UI files. Pages cannot load these from
 * the runtime's origin, so the browser overlay gets them as data URLs.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AvatarStore } from './avatars.ts';

export interface PortraitDeps {
  avatars: Pick<AvatarStore, 'read'>;
  /** The built UI, where built-in portraits are served from. */
  uiDir: string;
  /** The repository root, for a checkout whose UI is not built. */
  root: string;
}

/** A file in the UI's agents folder or in one of its subfolders (portraits, characters). */
const BUILT_IN = /^\/agents\/(?:[a-zA-Z0-9_-]+\/)?[a-zA-Z0-9._-]+$/;

export async function readPortrait(avatarUrl: string | null, deps: PortraitDeps): Promise<{ bytes: Buffer; mime: string } | null> {
  if (!avatarUrl) return null;
  if (avatarUrl.startsWith('/avatars/')) return deps.avatars.read(avatarUrl.slice('/avatars/'.length));
  if (!BUILT_IN.test(avatarUrl) || avatarUrl.includes('..')) return null;
  const built = join(deps.uiDir, avatarUrl);
  const file = existsSync(built) ? built : join(deps.root, 'packages/ui/assets', avatarUrl);
  const bytes = await readFile(file).catch(() => null);
  if (!bytes) return null;
  const mime = avatarUrl.endsWith('.jpg') ? 'image/jpeg' : avatarUrl.endsWith('.webp') ? 'image/webp' : 'image/png';
  return { bytes, mime };
}

export async function portraitDataUrl(avatarUrl: string | null, deps: PortraitDeps): Promise<string | null> {
  const image = await readPortrait(avatarUrl, deps);
  return image ? `data:${image.mime};base64,${image.bytes.toString('base64')}` : null;
}
