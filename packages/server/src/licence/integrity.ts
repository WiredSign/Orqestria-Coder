/**
 * Runtime integrity self-check (AI reverse-engineering & licence protection, "Anti-tamper és
 * integritásvédelem"). The released Mac app is code-signed and notarized, and its sealed resources
 * cover this bundled runtime (Contents/Resources/runtime): a modified runtime or shell file breaks
 * the signature. From inside the runtime we verify the enclosing `.app` against the OS signature and
 * the company's Developer ID team, and turn the result into a confidence-scored signal the incident
 * system records. We never read file contents, documents or anything personal.
 *
 * This checks only what the platform already seals: a signed release on macOS. A source checkout, an
 * ad-hoc test build, Windows or Linux report `not_applicable` (the Windows installer's Authenticode
 * signature is verified at install time instead, packages/mac/src/wslDistro.ts). A failure to run
 * `codesign` is never read as tampering: a tooling slip must not lock out or accuse a paying person.
 */
import { execFile, type ExecException } from 'node:child_process';
import { resolve } from 'node:path';
import type { RuntimeVersion } from '../version.ts';

export type IntegrityConfidence = 'high' | 'medium' | 'low';
export type IntegritySignal = 'signature_valid' | 'signature_invalid' | 'team_mismatch' | 'not_applicable' | 'check_error';

export interface IntegrityResult {
  /** Whether a real check ran (a signed release on a supported OS). */
  checked: boolean;
  /** True when nothing points to tampering (including when no check was applicable). */
  ok: boolean;
  signal: IntegritySignal;
  confidence: IntegrityConfidence;
  /** A short, non-personal note: an exit code, the team seen, or why no check ran. */
  detail: string;
}

/** The company's Developer ID team the release app is signed by (packages/mac/scripts/signing.ts). */
export const EXPECTED_TEAM = '43X585QJL4';

/** How the check talks to `codesign`; tests pass their own. */
export interface Codesign {
  /** `codesign --verify --strict <app>`: the process exit code (0 is a valid signature). */
  verify(appPath: string): Promise<number>;
  /** The `TeamIdentifier` from `codesign -dv`, or null when it could not be read. */
  team(appPath: string): Promise<string | null>;
}

/**
 * Runs `codesign`. Resolves when the process ran (even with a non-zero exit, which is a verify
 * failure); rejects when it could not be spawned (a string errno such as ENOENT, a signal or a
 * timeout), so checkIntegrity reads that as `check_error`, never as tampering.
 */
function runCodesign(args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile('codesign', args, { timeout: 10_000 }, (error: ExecException | null, _stdout, stderr: string) => {
      if (error && typeof error.code !== 'number') { reject(error); return; }
      resolve({ code: typeof error?.code === 'number' ? error.code : 0, stderr });
    });
  });
}

/** The platform's `codesign`. */
export const realCodesign: Codesign = {
  async verify(appPath) {
    return (await runCodesign(['--verify', '--strict', appPath])).code;
  },
  async team(appPath) {
    const { stderr } = await runCodesign(['-dv', '--verbose=2', appPath]);
    return /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(stderr)?.[1] ?? null;
  },
};

/** The `.app` bundle that contains this runtime directory, or null when it is not inside one. */
export function appBundlePath(runtimeDir: string): string | null {
  let dir = resolve(runtimeDir);
  for (let i = 0; i < 6; i++) {
    if (dir.endsWith('.app')) return dir;
    const parent = resolve(dir, '..');
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const notApplicable = (detail: string): IntegrityResult => ({ checked: false, ok: true, signal: 'not_applicable', confidence: 'low', detail });

/**
 * Verifies the enclosing signed app. Only a signed release on macOS is checked; everything else is
 * `not_applicable`. A broken signature or a foreign team is a high-confidence tampering signal, but
 * it is a technical signal, not a legal conclusion.
 */
export async function checkIntegrity(o: {
  version: RuntimeVersion;
  platform: NodeJS.Platform;
  appPath: string | null;
  expectedTeam?: string;
  codesign?: Codesign;
}): Promise<IntegrityResult> {
  if (o.version.source !== 'release') return notApplicable('not a release build');
  if (o.platform !== 'darwin') return notApplicable(`no runtime signature check on ${o.platform}`);
  if (!o.appPath) return notApplicable('runtime is not inside an app bundle');
  const codesign = o.codesign ?? realCodesign;
  const expectedTeam = o.expectedTeam ?? EXPECTED_TEAM;
  try {
    const code = await codesign.verify(o.appPath);
    if (code !== 0) return { checked: true, ok: false, signal: 'signature_invalid', confidence: 'high', detail: `codesign --verify exit ${code}` };
    const team = await codesign.team(o.appPath);
    if (team !== null && team !== expectedTeam) return { checked: true, ok: false, signal: 'team_mismatch', confidence: 'high', detail: `team ${team}` };
    return { checked: true, ok: true, signal: 'signature_valid', confidence: 'high', detail: team ?? '' };
  } catch (error) {
    return { checked: false, ok: true, signal: 'check_error', confidence: 'low', detail: error instanceof Error ? error.message : String(error) };
  }
}
