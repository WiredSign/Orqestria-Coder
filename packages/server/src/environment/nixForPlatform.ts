/**
 * The machine's development-environment provider and the folder of its Nix programs, which the Nix
 * tool source calls: multi-user Nix on macOS, the account's single-user Nix on Linux (the Windows
 * app's own WSL distribution). Native Windows has none; there the machine's own tools are all.
 */
import { NixDarwinProvider } from './nixDarwin.ts';
import { linuxNixBin, NixLinuxProvider } from './nixLinux.ts';
import type { EnvironmentProvider } from './provider.ts';

export function nixForPlatform(platform: NodeJS.Platform, workDir: string): { provider: EnvironmentProvider; nixBin: string } | null {
  if (platform === 'darwin') return { provider: new NixDarwinProvider({ workDir }), nixBin: '/nix/var/nix/profiles/default/bin' };
  if (platform === 'linux') {
    const nixBin = linuxNixBin();
    return { provider: new NixLinuxProvider({ workDir, nixBin }), nixBin };
  }
  return null;
}
