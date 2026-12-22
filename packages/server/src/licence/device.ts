/**
 * This Mac as a licence knows it (perpetual licence design): a random ID made once and kept in the
 * data folder's `secrets/`, a readable name for the account server's list of Macs, and `hw`, a hash
 * of the platform UUID. The UUID itself never leaves the Mac, and no hardware serial number is read.
 * A data folder copied to another Mac (Migration Assistant, Time Machine) keeps the ID but not `hw`,
 * so its licence asks to be activated there.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname, machine, networkInterfaces, release, type as osType } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

export interface Device {
  id: string;
  name: string;
  hw: string | null;
}

export interface DeviceMetadata {
  model: string | null;
  osName: string | null;
  osVersion: string | null;
  architecture: string | null;
  macAddresses?: Array<{ interface: string; address: string }>;
}

export interface DeviceDescription {
  name: string;
  deviceMetadata?: DeviceMetadata;
}

export interface DeviceProbe {
  platformUuid(): string | null;
  computerName(): string;
  model?(): string | null;
  osName?(): string | null;
  osVersion?(): string | null;
  architecture?(): string | null;
  networkInterfaces?(): Record<string, Array<{ mac: string; internal: boolean }> | undefined>;
}

const read = (cmd: string, args: string[], timeout = 5000): string | null => {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout }).trim();
  } catch {
    return null;
  }
};

/** The platform's own answers: macOS's IOPlatformUUID and Computer Name, Linux's (WSL's) machine ID and host name. */
export const realProbe: DeviceProbe = {
  platformUuid() {
    // By absolute path: the runtime's PATH comes from the login shell and may leave /usr/sbin out.
    if (process.platform === 'darwin') return /"IOPlatformUUID" = "([^"]+)"/.exec(read('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']) ?? '')?.[1] ?? null;
    if (process.platform === 'linux') {
      try {
        return readFileSync('/etc/machine-id', 'utf8').trim() || null;
      } catch {
        return null;
      }
    }
    return null;
  },
  computerName() {
    return (process.platform === 'darwin' ? read('/usr/sbin/scutil', ['--get', 'ComputerName'], 1000) : null) || hostname();
  },
  model: () => process.platform === 'darwin' ? read('/usr/sbin/sysctl', ['-n', 'hw.model'], 1000) : null,
  osName: () => process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : osType(),
  // macOS's product version is different from the Darwin kernel release.
  osVersion: () => process.platform === 'darwin' ? read('/usr/bin/sw_vers', ['-productVersion'], 1000) : release(),
  architecture: () => machine(),
  networkInterfaces,
};

/**
 * Captures and immediately removes the Windows host machine identity passed by the Windows desktop
 * shell at WSL runtime startup so child/agent processes cannot inherit it, and so a WSL distribution
 * does not rely on a cloneable Linux `/etc/machine-id` for per-machine licensing.
 */
export function takeHostDeviceEnv(env: NodeJS.ProcessEnv = process.env): DeviceProbe {
  const hostMachineId = env.ORQESTRIA_HOST_MACHINE_ID?.trim() || null;
  const hostComputerName = env.ORQESTRIA_HOST_COMPUTER_NAME?.trim() || null;
  delete env.ORQESTRIA_HOST_MACHINE_ID;
  delete env.ORQESTRIA_HOST_COMPUTER_NAME;
  return {
    ...realProbe,
    platformUuid() {
      return hostMachineId ?? realProbe.platformUuid();
    },
    computerName() {
      return hostComputerName ?? realProbe.computerName();
    },
  };
}

/** Optional display data must never make a licence unavailable. */
function optional<T>(probe: () => T): T | null {
  try { return probe(); } catch { return null; }
}

function text(value: unknown, maximum: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return Array.from(trimmed).slice(0, maximum).join('');
}

// These names identify loopback, tunnel, bridge or host-virtual interfaces, not permanent hardware.
const VIRTUAL_INTERFACE = /^(?:lo\d*|utun\d*|awdl\d*|llw\d*|bridge\d*|gif\d*|stf\d*|veth.*|docker\d*|br-.*|virbr\d*|tun\d*|tap\d*|vmnet\d*|vboxnet\d*|wg\d*)$/i;

/** Current OS-reported addresses only. IP addresses and every other interface field stay local. */
function macAddresses(interfaces: ReturnType<NonNullable<DeviceProbe['networkInterfaces']>> | null | undefined): NonNullable<DeviceMetadata['macAddresses']> {
  const addresses: NonNullable<DeviceMetadata['macAddresses']> = [];
  const seen = new Set<string>();
  for (const [name, entries] of Object.entries(interfaces ?? {})) {
    if (!name.trim() || Array.from(name).length > 64 || /[\u0000-\u001f\u007f]/.test(name) || VIRTUAL_INTERFACE.test(name)) continue;
    for (const entry of entries ?? []) {
      if (entry.internal || typeof entry.mac !== 'string') continue;
      const address = entry.mac.toUpperCase().replaceAll('-', ':');
      if (!/^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(address) || address === '00:00:00:00:00:00' || (Number.parseInt(address.slice(0, 2), 16) & 1) !== 0 || seen.has(address)) continue;
      seen.add(address);
      addresses.push({ interface: name, address });
      if (addresses.length === 8) return addresses;
    }
  }
  return addresses;
}

/** Fresh, optional descriptions at the send boundary; never probes or persists the cached identity. */
export function describeDevice(device: Device, probe: DeviceProbe = realProbe): DeviceDescription {
  const name = text(optional(() => probe.computerName()), 255) ?? device.name;
  const interfaces = optional(() => probe.networkInterfaces?.());
  const metadata: DeviceMetadata = {
    model: text(optional(() => probe.model?.()), 120),
    osName: text(optional(() => probe.osName?.()), 64),
    osVersion: text(optional(() => probe.osVersion?.()), 120),
    architecture: text(optional(() => probe.architecture?.()), 32),
    ...(interfaces != null ? { macAddresses: macAddresses(interfaces) } : {}),
  };
  const reported = metadata.model !== null || metadata.osName !== null || metadata.osVersion !== null || metadata.architecture !== null || interfaces != null;
  return { name, ...(reported ? { deviceMetadata: metadata } : {}) };
}

const deviceFileSchema = z.object({ id: z.string().min(1), hw: z.string().nullish() });

/**
 * This Mac. The ID is kept with the fingerprint it was made on: a data folder copied to another Mac
 * (another fingerprint) gets a new ID there, so the copy cannot share the original's place on the
 * account server. A probe that gives nothing keeps the ID as it is. A folder that cannot be written
 * leaves an ID for this run only; the runtime still starts.
 */
export function loadDevice(secretsDir: string, probe: DeviceProbe = realProbe): Device {
  const file = join(secretsDir, 'device.json');
  const uuid = probe.platformUuid();
  const hw = uuid ? createHash('sha256').update(`orqestria-hw:${uuid}`).digest('base64url') : null;
  let stored: z.infer<typeof deviceFileSchema> | null = null;
  if (existsSync(file)) {
    try {
      stored = deviceFileSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      stored = null;
    }
  }
  const moved = stored !== null && hw !== null && stored.hw != null && stored.hw !== hw;
  const id = stored && !moved ? stored.id : randomUUID();
  if (!stored || moved || (hw !== null && stored.hw == null)) {
    try {
      mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify({ id, hw }), { mode: 0o600 });
      chmodSync(file, 0o600);
    } catch {
      // Not written: this run keeps the ID in memory.
    }
  }
  return { id, name: probe.computerName(), hw };
}
