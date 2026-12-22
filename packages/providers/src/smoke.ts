/**
 * Environment check + smoke tests for the three CLI providers (DELIVERY-PLAN phase 0).
 *
 *   node src/smoke.ts --probe-only                 versions and auth, no model calls
 *   node src/smoke.ts --cwd <empty dir> --raw-dir <dir outside the repo> --out <summary.json>
 *   node src/smoke.ts --from-raw <dir> --out <summary.json>   re-parse saved output, no model calls
 *   --only claude-code,codex,antigravity           limit providers
 *
 * A smoke test sends one tool-less prompt ("Reply with exactly the word OK") per provider in
 * read-only/plan mode with the smallest available model. Raw output can contain session ids and
 * account metadata, so it is only written to --raw-dir; the summary is redacted.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { adapters, probe, redact, smokeTest, summarizeRaw, type ProbeResult, type ProviderId, type SmokeResult } from './index.ts';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : undefined;
};

const only = value('--only')?.split(',') as ProviderId[] | undefined;
const selected = (Object.keys(adapters) as ProviderId[]).filter((id) => !only || only.includes(id));
const cwd = resolve(value('--cwd') ?? process.cwd());
const rawDir = value('--raw-dir');
const fromRaw = value('--from-raw');
const out = value('--out');

const probes: ProbeResult[] = [];
const smokes: SmokeResult[] = [];

if (!fromRaw) {
  for (const id of selected) {
    const result = await probe(adapters[id], cwd);
    probes.push(result);
    console.log(`probe ${id}: installed=${result.installed} version=${result.version ?? '-'} auth=${result.auth.state}${result.auth.method ? ` (${result.auth.method})` : ''}`);
  }
}

if (!flag('--probe-only')) {
  for (const id of selected) {
    const adapter = adapters[id];
    if (fromRaw) {
      const dir = join(fromRaw, id);
      const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) as Parameters<typeof summarizeRaw>[3];
      const stdout = await readFile(join(dir, 'stdout.jsonl'), 'utf8');
      const stderr = await readFile(join(dir, 'stderr.txt'), 'utf8').catch(() => '');
      smokes.push(summarizeRaw(adapter, stdout, stderr, meta));
    } else {
      const probed = probes.find((p) => p.provider === id);
      if (!probed?.installed) continue;
      const observedAt = new Date().toISOString();
      let raw: { stdout: string; stderr: string } = { stdout: '', stderr: '' };
      const result = await smokeTest(adapter, {
        cwd,
        onRaw: (stdout, stderr) => {
          raw = { stdout, stderr };
        },
      });
      smokes.push(result);
      if (rawDir) {
        const dir = join(rawDir, id);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'stdout.jsonl'), raw.stdout);
        await writeFile(join(dir, 'stderr.txt'), raw.stderr);
        await writeFile(join(dir, 'meta.json'), JSON.stringify({ exitCode: result.exitCode, durationMs: result.durationMs, timedOut: result.timedOut, observedAt }, null, 2));
      }
    }
    const last = smokes[smokes.length - 1];
    if (last) {
      console.log(`smoke ${id}: ok=${last.ok} exit=${last.exitCode} ${last.durationMs}ms answer=${JSON.stringify(last.answer ?? null)} model=${last.model ?? '-'} quotaObservations=${last.quota.length}${last.errorClass ? ` error=${last.errorClass}` : ''}`);
    }
  }
}

if (out) {
  const summary = {
    generatedAt: new Date().toISOString(),
    host: { platform: process.platform, node: process.version },
    probes: probes.map((p) => ({ ...p, binaryPath: p.binaryPath ? redact(p.binaryPath) : undefined })),
    smokes: smokes.map((s) => ({ ...s, sessionId: s.sessionId ? '<redacted>' : undefined })),
  };
  await writeFile(out, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`summary written to ${out}`);
}
