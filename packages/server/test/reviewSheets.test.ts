/** A reviewer reads a few labelled contact sheets instead of every full-size image a change adds (owner, 2026-11-06). */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findChrome } from '../src/preview.ts';
import { buildReviewSheets, sheetGroups } from '../src/workflow/reviewSheets.ts';
import { cleanup, scratchDir } from './helpers.ts';

// A 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

describe('review contact sheets', () => {
  it('groups images by the width their names give, else by folder, nine to a sheet', () => {
    const shots = ['1440', '1024', '390'].flatMap((w) => ['mai', 'iratok'].map((v) => `kepek/${v}-${w}.png`));
    expect(sheetGroups([...shots, 'docs/a.md']).map((g) => [g.label, g.paths.length])).toEqual([['1024 px', 2], ['1440 px', 2], ['390 px', 2]]);
    const many = Array.from({ length: 11 }, (_, i) => `art/pic${String.fromCharCode(97 + i)}.png`);
    expect(sheetGroups(many).map((g) => [g.label, g.paths.length])).toEqual([['art (1)', 9], ['art (2)', 2]]);
  });

  it.skipIf(!findChrome())('builds one small JPEG sheet per group, and none for a change with few images', async () => {
    const dir = scratchDir();
    try {
      mkdirSync(join(dir, 'kepek'));
      const shots = ['1440', '390'].flatMap((w) => ['mai', 'iratok'].map((v) => `kepek/${v}-${w}.png`));
      for (const shot of shots) writeFileSync(join(dir, shot), PNG);
      const sheets = await buildReviewSheets(dir, shots, join(dir, 'sheets'));
      expect(sheets?.images).toBe(4);
      expect(sheets?.files).toHaveLength(2);
      expect(readFileSync(sheets!.files[0]!.path).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
      expect(await buildReviewSheets(dir, shots.slice(0, 3), join(dir, 'sheets'))).toBeNull();
    } finally { cleanup(dir); }
  });
});

describe.skipIf(!findChrome())('review contact sheets in a run', () => {
  it('gives every reviewer of a change that adds images the sheets, with the prompt and as readable files', async () => {
    const { ScriptedBackend } = await import('../src/execution/backend.ts');
    const { makeRepo, makeRuntime } = await import('./helpers.ts');
    const dir = scratchDir();
    const approve = JSON.stringify({ verdict: 'approved', summary: 'fine', findings: [] });
    const backend = new ScriptedBackend({ script: async (req) => {
      if (req.role === 'reviewer') return { answer: approve };
      if (req.mode === 'workspace_write') {
        mkdirSync(join(req.cwd, 'kepek'), { recursive: true });
        for (const w of ['1440', '390']) for (const v of ['mai', 'iratok']) writeFileSync(join(req.cwd, `kepek/${v}-${w}.png`), PNG);
      }
      return { answer: 'done' };
    } });
    const rt = makeRuntime(dir, {}, { backend });
    try {
      const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
      rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code', preferredModel: null, fallbackModels: [] } as never, 'test');
      rt.agents.create({ name: 'Pixel', role: 'Visual reviewer', provider: 'claude-code', preferredModel: null, fallbackModels: [] } as never, 'test');
      const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Screens' }, 't');
      await rt.orchestrator.start(item.id, 't');
      await rt.orchestrator.waitForIdle();
      const reviews = backend.calls.filter((c) => c.role === 'reviewer' && c.phase === 'implementation');
      expect(reviews.length).toBeGreaterThan(0);
      for (const review of reviews) {
        expect(review.prompt).toContain('Contact sheets of the 4 images this change adds');
        expect(review.attachments?.filter((file) => file.path.includes('review-sheets'))).toHaveLength(2);
      }
    } finally { rt.close(); cleanup(dir); }
  });
});
