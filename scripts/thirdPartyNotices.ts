import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

type LockedPackage = { version?: string; license?: string; link?: boolean; dev?: boolean; optional?: boolean };

// Bundling removes comments. Keep the upstream texts separately, including fonts
// and UI dependencies, even when only part of a package enters the bundle.
export function thirdPartyNotices(repo: string): string {
  const { packages } = JSON.parse(readFileSync(join(repo, 'package-lock.json'), 'utf8')) as {
    packages: Record<string, LockedPackage>;
  };
  const sections = ['Orqestria · npm dependency notices', 'Installed production dependencies at build time. Some packages may be unused.'];
  for (const path of Object.keys(packages).sort()) {
    const pkg = packages[path]!;
    if (!path.includes('node_modules/') || pkg.link || pkg.dev) continue;
    if (path.startsWith('/') || path.includes('\\') || path.split('/').includes('..')) throw new Error(`Invalid dependency path: ${path}`);
    const dir = join(repo, path);
    if (pkg.optional && !existsSync(dir)) continue;
    const name = path.split('node_modules/').pop();
    const files = readdirSync(dir, { withFileTypes: true })
      .filter(f => f.isFile() && /^(licen[cs]e|copying|notice|ofl|third.party.licen[cs]es?)([.-].*)?$/i.test(f.name))
      .map(f => f.name).sort();
    if (!pkg.license && !files.some(f => /^(licen[cs]e|copying|ofl)/i.test(f))) throw new Error(`Missing licence for ${path}`);
    sections.push(`--- ${name}@${pkg.version} (${pkg.license ?? 'see licence below'}) ---`);
    for (const file of files) sections.push(readFileSync(join(dir, file), 'utf8'));
    if (!files.length) {
      // Some older packages only carry the permission notice in their README.
      const readme = join(dir, 'README.md');
      if (existsSync(readme)) {
        const text = readFileSync(readme, 'utf8');
        const start = text.search(/^#+\s+licen[cs]e\s*$/im);
        if (start >= 0) sections.push(text.slice(start));
      }
    }
  }
  return sections.join('\n\n') + '\n';
}
