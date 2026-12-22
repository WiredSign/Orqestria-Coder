/**
 * No source file grows past CEILING lines. The files that were already larger keep their size at the time this guard
 * came as their own ceiling, a list that only goes down: new behaviour goes into its own module, and when part of a
 * file moves out, its ceiling here is lowered to the new size (CHAT-AND-ORCHESTRATOR.md).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const CEILING = 3000;
const LARGER: Record<string, number> = {
  // 9221 before its topics moved to src/chat/*.ts.
  'packages/server/src/chat.ts': 4623,
  // 8822 before its topics moved to src/orchestrator/*.ts.
  'packages/server/src/orchestrator.ts': 5895,
  'packages/ui/src/client/api.ts': 3981,
  // 4098 before its note groups and mentions moved to app/hub/.
  'packages/ui/app/agentHub.ts': 4004,
};

function sourceFiles(): string[] {
  return readdirSync(join(REPO, 'packages'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((pkg) => ['src', 'app'].flatMap((dir) => {
      try {
        return (readdirSync(join(REPO, 'packages', pkg.name, dir), { recursive: true }) as string[])
          .map((file) => `packages/${pkg.name}/${dir}/${file.replaceAll('\\', '/')}`);
      } catch {
        return [];
      }
    }))
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.d.ts') && !file.includes('node_modules/'));
}

describe('source files stay readable', () => {
  it('no file grows past its ceiling', () => {
    const over = sourceFiles().flatMap((file) => {
      const lines = readFileSync(join(REPO, file), 'utf8').split('\n').length - 1;
      const ceiling = LARGER[file] ?? CEILING;
      return lines > ceiling ? [`${file}: ${lines} lines, ceiling ${ceiling}`] : [];
    });
    expect(over, 'Put the new part into its own module instead of growing the file.').toEqual([]);
  });
});
