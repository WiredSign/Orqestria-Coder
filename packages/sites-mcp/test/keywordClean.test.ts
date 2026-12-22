import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { scanKeywords } from '../../server/test/keywordScan.ts';

const SITES_MCP_SRC = fileURLToPath(new URL('../src/', import.meta.url));
const DEPLOY_SITES = fileURLToPath(new URL('../../../deploy/orqestria-sites/', import.meta.url));

describe('sites-mcp & deploy/orqestria-sites keyword guard', () => {
  function check(dir: string) {
    const files = readdirSync(dir).filter(f => f.endsWith('.ts')).map(f => join(dir, f));
    expect(files.length).toBeGreaterThan(0);
    const violations = files.flatMap((file) =>
      scanKeywords(readFileSync(file, 'utf8')).map((hit) => `${file}: ${hit.body}`),
    );
    expect(violations).toEqual([]);
  }
  it('checks the client for unmarked word-list regexes', () => check(SITES_MCP_SRC));
  // The separately deployed Sites server is absent from desktop source distributions.
  it.skipIf(!existsSync(DEPLOY_SITES))('checks the Sites deployment code', () => check(DEPLOY_SITES));
});
