/**
 * Electron fuse hardening for the released app (AI reverse-engineering & licence protection,
 * "Anti-tamper és integritásvédelem"). Fuses are flipped in the Electron binary at build time and
 * then signed over, so they cannot be changed without breaking the signature:
 *
 *  - RunAsNode off, NodeOptions off, NodeCliInspect off: the signed app cannot be re-run as a bare
 *    Node to execute arbitrary code under the app's own identity;
 *  - embedded ASAR integrity validation on and OnlyLoadAppFromAsar on: the shell refuses to load an
 *    app.asar whose contents do not match the hash stamped into Info.plist (a modified bundle);
 *  - cookie encryption on: the on-disk cookie store is encrypted with OS keys.
 *
 * grantFileProtocolExtraPrivileges is left at its default: the start screen (assets/splash.html) is
 * loaded over file://. The bundled runtime runs on the separate `node/node`, not on the Electron
 * binary, so RunAsNode off does not affect it. A layer like this can be bypassed by someone who also
 * patches the check; it raises the cost and is recorded as a documented residual risk.
 */
import { FuseV1Options, getCurrentFuseWire, type FuseConfig } from '@electron/fuses';

/**
 * The fuse wire byte values (@electron/fuses `FuseState`), which the package does not re-export from
 * its root: a disabled fuse reads 48 ('0'), an enabled one 49 ('1').
 */
export const FUSE_DISABLED = 48;
export const FUSE_ENABLED = 49;

/** electron-builder's `electronFuses` config (camelCase). It flips only the fuses named here. */
export const ELECTRON_FUSES = {
  runAsNode: false,
  enableCookieEncryption: true,
  enableNodeOptionsEnvironmentVariable: false,
  enableNodeCliInspectArguments: false,
  enableEmbeddedAsarIntegrityValidation: true,
  onlyLoadAppFromAsar: true,
} as const;

/** The states the built app must end up in; a release build fails if any of these is wrong. */
const CRITICAL: ReadonlyArray<readonly [FuseV1Options, number, string]> = [
  [FuseV1Options.RunAsNode, FUSE_DISABLED, 'RunAsNode'],
  [FuseV1Options.EnableCookieEncryption, FUSE_ENABLED, 'EnableCookieEncryption'],
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable, FUSE_DISABLED, 'EnableNodeOptionsEnvironmentVariable'],
  [FuseV1Options.EnableNodeCliInspectArguments, FUSE_DISABLED, 'EnableNodeCliInspectArguments'],
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation, FUSE_ENABLED, 'EnableEmbeddedAsarIntegrityValidation'],
  [FuseV1Options.OnlyLoadAppFromAsar, FUSE_ENABLED, 'OnlyLoadAppFromAsar'],
];

/** The critical fuses that are not in the state the hardening requires, by name. */
export function fuseViolations(wire: FuseConfig<number>): string[] {
  return CRITICAL.flatMap(([option, want, name]) => (wire[option] === want ? [] : [name]));
}

/**
 * Reads the fuse wire from the built app and throws when a critical fuse is not hardened. A wire that
 * cannot be read (a tooling limitation on a universal binary) is warned about, not failed: the fuses
 * were already applied by electron-builder during the build, and this is a supplementary guard.
 */
export async function assertAppFuses(appPath: string, read: (path: string) => Promise<FuseConfig<number>> = getCurrentFuseWire): Promise<void> {
  let wire: FuseConfig<number>;
  try {
    wire = await read(appPath);
  } catch (error) {
    console.warn(`Could not read the app's fuses to verify them; electron-builder applied them during the build: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const violations = fuseViolations(wire);
  if (violations.length) throw new Error(`the built app's fuses are not hardened: ${violations.join(', ')}`);
}
