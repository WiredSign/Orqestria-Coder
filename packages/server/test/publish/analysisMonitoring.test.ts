import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applicationTemplate } from '../../src/projectStatus/application.ts';
import { detectProduction } from '../../src/publish/analysis/detect.ts';
import { createDoSpec, doUnsupportedEnvironment } from '../../src/publish/digitalOcean/spec.ts';
import type { DeploymentTarget, SourceRevision } from '../../src/publish/types.ts';
import type { DoSelection } from '../../src/publish/digitalOcean/types.ts';

const revision: SourceRevision = { sha: 'a'.repeat(40), treeHash: 'b'.repeat(40), subject: 'Metrics integration', date: '2026-10-29T00:00:00.000Z' };
const selection: DoSelection = { appName: 'metrics-app', region: 'fra', instanceSize: 'apps-s-1vcpu-0.5gb', registryName: 'metrics-registry', registryRegion: 'fra1', registryTier: 'starter', createRegistry: true, database: { mode: 'none' } };

describe('real monitoring source environment analysis', () => {
  it.each([false, true])('classifies managed release identity without asking for user secrets (documented in example: %s)', async (example) => {
    // This scratch directory contains only these source files, never a runtime database.
    const dir = mkdtempSync(join(tmpdir(), 'oq-monitoring-analysis-'));
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { start: 'node server.mjs' }, dependencies: { express: '^5.0.0' } }));
      writeFileSync(join(dir, 'package-lock.json'), '{}');
      writeFileSync(join(dir, 'server.mjs'), `${await applicationTemplate()}\nimport { createServer } from 'node:http';\nconst metrics = createMetrics();\ncreateServer((req, res) => { if (!metrics.handleMetrics(req, res)) res.end(); }).listen(3000);\n`);
      if (example) writeFileSync(join(dir, '.env.example'), 'ORQESTRIA_RELEASE_ID=\nORQESTRIA_RELEASE=\nORQESTRIA_METRICS_TOKEN=\n');
      const analysis = detectProduction(dir, revision);
      expect(analysis.runtime.value).toBe('node');
      for (const name of ['ORQESTRIA_RELEASE_ID', 'ORQESTRIA_RELEASE']) expect(analysis.envNames).toContainEqual({ name, required: example, class: 'platform' });
      expect(analysis.envNames).toContainEqual({ name: 'ORQESTRIA_METRICS_TOKEN', required: false, class: 'platform' });
      expect(analysis.envNames.filter(env => env.required && env.class === 'person')).toEqual([]);
      expect(doUnsupportedEnvironment(analysis)).toBe(false);
      const target = { provider: 'do_app', environment: 'test', secretRefs: { ORQESTRIA_METRICS_TOKEN: 'file:managed' } } as unknown as DeploymentTarget;
      const spec = createDoSpec({ target, analysis, selection });
      const component = (spec.services as Array<{ envs?: Array<{ key: string }> }>)[0]!;
      expect(component.envs?.map(env => env.key)).not.toContain('ORQESTRIA_RELEASE_ID');
      expect(component.envs?.map(env => env.key)).not.toContain('ORQESTRIA_RELEASE');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('keeps documented monitoring optional without source integration while retaining real required credentials', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oq-monitoring-analysis-'));
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { start: 'node server.mjs' }, dependencies: { express: '^5.0.0' } }));
      writeFileSync(join(dir, 'server.mjs'), 'import express from "express"; express().listen(3000);');
      writeFileSync(join(dir, '.env.example'), 'ORQESTRIA_METRICS_TOKEN=\nSTRIPE_SECRET_KEY=\n');
      const analysis = detectProduction(dir, revision);
      expect(analysis.envNames).toContainEqual({ name: 'ORQESTRIA_METRICS_TOKEN', required: false, class: 'platform' });
      expect(analysis.envNames).toContainEqual({ name: 'STRIPE_SECRET_KEY', required: true, class: 'person' });
      expect(analysis.envNames.some(env => env.name === 'ORQESTRIA_METRICS_TOKEN' && env.class === 'generated')).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
