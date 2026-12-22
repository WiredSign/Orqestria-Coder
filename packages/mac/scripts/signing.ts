/**
 * How a release signs the Mac app (Mac app design, "Building and releasing"): with the company's
 * Developer ID when this Mac's keychain holds it, notarized by Apple and stapled, so macOS opens it
 * naming the publisher; otherwise as before, an ad hoc signed test build.
 *
 * One-time setup on the releasing Mac, once the membership is active:
 *   - the "Developer ID Application" certificate with its private key in the login keychain;
 *   - an App Store Connect API key for the notary service: its .p8 file outside the repository and
 *     `~/.appstoreconnect/orqestria-notary.json` naming it ({ "key": path, "keyId", "issuer" }). notarytool
 *     then signs in with the file itself, which also works while the Mac's screen is locked;
 *   - or `xcrun notarytool store-credentials orqestria-notary`. That profile cannot be read while the screen
 *     is locked (notarytool answers "No Keychain password item found for profile"), so a release that runs
 *     with nobody at the Mac needs the key file.
 * ORQESTRIA_MAC_IDENTITY (the team id or the full name), ORQESTRIA_NOTARY_PROFILE, and ORQESTRIA_NOTARY_KEY
 * with ORQESTRIA_NOTARY_KEY_ID and ORQESTRIA_NOTARY_ISSUER override the choice.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** An App Store Connect API key for notarytool: the .p8 file, its key id and the team's issuer id. */
export interface NotaryKey { path: string; keyId: string; issuer: string }

export type MacSigning =
  | { kind: 'test' }
  | { kind: 'developer-id'; identity: string; team: string; notaryProfile: string; notaryKey?: NotaryKey };

export const ENTITLEMENTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'entitlements.mac.plist');
const DEFAULT_NOTARY_PROFILE = 'orqestria-notary';

/** Picks the signing from `security find-identity -v -p codesigning`; never guesses between two Developer IDs. */
export function chooseSigning(identities: string, env: NodeJS.ProcessEnv): MacSigning {
  const ids = [...identities.matchAll(/"(Developer ID Application: .+ \(([A-Z0-9]{10})\))"/g)].map(([, identity, team]) => ({ identity: identity!, team: team! }));
  const wanted = env.ORQESTRIA_MAC_IDENTITY?.trim();
  const matching = wanted ? ids.filter((id) => id.team === wanted || id.identity === wanted) : ids;
  if (wanted && !matching.length) throw new Error(`no Developer ID Application certificate for ${wanted} in the keychain`);
  if (!matching.length) return { kind: 'test' };
  if (matching.length > 1) throw new Error(`several Developer ID certificates in the keychain; name one in ORQESTRIA_MAC_IDENTITY: ${matching.map((id) => id.team).join(', ')}`);
  const [path, keyId, issuer] = [env.ORQESTRIA_NOTARY_KEY, env.ORQESTRIA_NOTARY_KEY_ID, env.ORQESTRIA_NOTARY_ISSUER].map((value) => value?.trim());
  // Half a key is a setup mistake: falling back to the profile would fail later, with nobody at the Mac.
  if ((path || keyId || issuer) && !(path && keyId && issuer)) throw new Error('the notary API key needs all of ORQESTRIA_NOTARY_KEY, ORQESTRIA_NOTARY_KEY_ID and ORQESTRIA_NOTARY_ISSUER');
  return { kind: 'developer-id', ...matching[0]!, notaryProfile: env.ORQESTRIA_NOTARY_PROFILE?.trim() || DEFAULT_NOTARY_PROFILE,
    ...(path && keyId && issuer ? { notaryKey: { path, keyId, issuer } } : {}) };
}

/** The notary API key this Mac's releases saved (see above), as the environment would name it; nothing when there is none. */
export function savedNotaryKey(home: string = homedir()): NodeJS.ProcessEnv {
  try {
    const saved = JSON.parse(readFileSync(join(home, '.appstoreconnect', 'orqestria-notary.json'), 'utf8')) as Record<string, unknown>;
    return typeof saved.key === 'string' && typeof saved.keyId === 'string' && typeof saved.issuer === 'string'
      ? { ORQESTRIA_NOTARY_KEY: saved.key, ORQESTRIA_NOTARY_KEY_ID: saved.keyId, ORQESTRIA_NOTARY_ISSUER: saved.issuer } : {};
  } catch {
    return {};
  }
}

export function signingFromKeychain(env: NodeJS.ProcessEnv = process.env): MacSigning {
  return chooseSigning(execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' }), { ...savedNotaryKey(), ...env });
}

/** How notarytool signs in: with the API key file when one is set, else with the keychain profile. */
export function notaryAuth(signing: Extract<MacSigning, { kind: 'developer-id' }>): string[] {
  return signing.notaryKey
    ? ['--key', signing.notaryKey.path, '--key-id', signing.notaryKey.keyId, '--issuer', signing.notaryKey.issuer]
    : ['--keychain-profile', signing.notaryProfile];
}

/** What the build log says it notarizes with. */
export function notaryLabel(signing: Extract<MacSigning, { kind: 'developer-id' }>): string {
  return signing.notaryKey ? `API key ${signing.notaryKey.keyId}` : `profile ${signing.notaryProfile}`;
}

/** Only an unsigned build is labelled a test build. */
export function dmgName(version: string, signing: MacSigning): string {
  return signing.kind === 'test' ? `Orqestria-${version}-test.dmg` : `Orqestria-${version}.dmg`;
}

/** `notarytool submit --output-format json`: anything but Accepted, or no answer at all, is a failure. */
export function notaryOutcome(output: string): { id: string | null; accepted: boolean; status: string } {
  try {
    const answer = JSON.parse(output) as { id?: unknown; status?: unknown };
    const status = typeof answer.status === 'string' ? answer.status : output.trim();
    return { id: typeof answer.id === 'string' ? answer.id : null, accepted: status === 'Accepted', status };
  } catch {
    return { id: null, accepted: false, status: output.trim() };
  }
}

/** Fails before a long build when the notary sign-in is missing, cannot be read or is refused. */
export function checkNotaryProfile(signing: Extract<MacSigning, { kind: 'developer-id' }>): void {
  try {
    execFileSync('xcrun', ['notarytool', 'history', ...notaryAuth(signing), '--output-format', 'json'], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (error) {
    const fix = signing.notaryKey
      ? `check the key file ${signing.notaryKey.path} and ~/.appstoreconnect/orqestria-notary.json`
      : `a keychain profile cannot be read while the screen is locked; unlock the Mac, set it up again with: xcrun notarytool store-credentials ${signing.notaryProfile}, or use an API key file (see signing.ts)`;
    throw new Error(`notarizing with ${notaryLabel(signing)} does not work; ${fix}\n${(error as { stderr?: Buffer }).stderr?.toString().trim() ?? ''}`);
  }
}

/** Sends an app (zipped with ditto) or a dmg to Apple, waits, and staples the ticket to it. */
export function notarizeAndStaple(path: string, signing: Extract<MacSigning, { kind: 'developer-id' }>): void {
  const isApp = path.endsWith('.app');
  const upload = isApp ? `${path}.zip` : path;
  if (isApp) execFileSync('ditto', ['-c', '-k', '--keepParent', path, upload]);
  try {
    let output: string;
    try {
      output = execFileSync('xcrun', ['notarytool', 'submit', upload, ...notaryAuth(signing), '--wait', '--output-format', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      output = (error as { stdout?: string }).stdout ?? String(error);
    }
    const outcome = notaryOutcome(output);
    if (!outcome.accepted) {
      const log = outcome.id ? execFileSync('xcrun', ['notarytool', 'log', outcome.id, ...notaryAuth(signing)], { encoding: 'utf8' }) : '';
      throw new Error(`Apple did not notarize ${path}: ${outcome.status}${log ? `\n${log}` : ''}`);
    }
  } finally {
    if (isApp) rmSync(upload, { force: true });
  }
  execFileSync('xcrun', ['stapler', 'staple', path], { stdio: 'inherit' });
  execFileSync('xcrun', ['stapler', 'validate', path], { stdio: 'inherit' });
}
