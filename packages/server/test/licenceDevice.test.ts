/**
 * This Mac as a licence knows it (perpetual licence design): a random ID kept in `secrets/`, a
 * readable name, and a hash of the platform UUID that never leaves the Mac.
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { describeDevice, loadDevice, takeHostDeviceEnv } from '../src/licence/device.ts';
import { cleanup, scratchDir } from './helpers.ts';

let dir: string | undefined;
afterEach(() => {
  if (dir) cleanup(dir);
  dir = undefined;
});

const probe = { platformUuid: () => '12345678-ABCD-4EF0-9876-0123456789AB', computerName: () => "Gábor's MacBook Pro" };

describe('licence device', () => {
  it('keeps one random ID, names the Mac, and hashes the platform UUID with the orqestria-hw prefix', () => {
    dir = scratchDir();
    const secrets = join(dir, 'secrets');
    const device = loadDevice(secrets, probe);
    expect(device.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(device.name).toBe("Gábor's MacBook Pro");
    expect(device.hw).toBe(createHash('sha256').update('orqestria-hw:12345678-ABCD-4EF0-9876-0123456789AB').digest('base64url'));
    expect(device.hw).not.toContain('12345678');
    const file = join(secrets, 'device.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ id: device.id, hw: device.hw });
    expect(loadDevice(secrets, { ...probe, computerName: () => 'Renamed' })).toEqual({ ...device, name: 'Renamed' });
  });

  it('has no hardware fingerprint where the platform gives no UUID', () => {
    dir = scratchDir();
    expect(loadDevice(join(dir, 'secrets'), { platformUuid: () => null, computerName: () => 'box' }).hw).toBeNull();
  });

  it('gives a data folder copied to another Mac a new device ID', () => {
    dir = scratchDir();
    const secrets = join(dir, 'secrets');
    const first = loadDevice(secrets, probe);
    const copied = loadDevice(secrets, { ...probe, platformUuid: () => 'ANOTHER-MAC-UUID' });
    expect(copied.id).not.toBe(first.id);
    expect(loadDevice(secrets, { ...probe, platformUuid: () => 'ANOTHER-MAC-UUID' }).id).toBe(copied.id);
  });

  it('keeps the ID when the probe gives nothing', () => {
    dir = scratchDir();
    const secrets = join(dir, 'secrets');
    const first = loadDevice(secrets, probe);
    expect(loadDevice(secrets, { ...probe, platformUuid: () => null }).id).toBe(first.id);
  });

  it('still starts when the data folder cannot be written', () => {
    dir = scratchDir();
    writeFileSync(join(dir, 'secrets'), 'a file where the folder should be');
    expect(loadDevice(join(dir, 'secrets'), probe).id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('uses and scrubs the Windows host machine identity passed at WSL runtime startup instead of a cloneable Linux machine-id', () => {
    dir = scratchDir();
    const secrets = join(dir, 'secrets');
    const env: NodeJS.ProcessEnv = {
      ORQESTRIA_HOST_MACHINE_ID: 'WIN-HOST-GUID-1111-2222-333333333333',
      ORQESTRIA_HOST_COMPUTER_NAME: 'Gabor-Surface-ARM64',
    };
    const hostProbe = takeHostDeviceEnv(env);
    expect(env.ORQESTRIA_HOST_MACHINE_ID).toBeUndefined();
    expect(env.ORQESTRIA_HOST_COMPUTER_NAME).toBeUndefined();

    const first = loadDevice(secrets, hostProbe);
    expect(first.name).toBe('Gabor-Surface-ARM64');
    expect(first.hw).toBe(
      createHash('sha256').update('orqestria-hw:WIN-HOST-GUID-1111-2222-333333333333').digest('base64url'),
    );

    // Restarting or updating on the same Windows host preserves device.id and device.hw
    const restartProbe = takeHostDeviceEnv({
      ORQESTRIA_HOST_MACHINE_ID: 'WIN-HOST-GUID-1111-2222-333333333333',
      ORQESTRIA_HOST_COMPUTER_NAME: 'Gabor-Surface-ARM64',
    });
    expect(loadDevice(secrets, restartProbe)).toEqual(first);

    // Copying the WSL distro/data folder to another Windows machine rotates device.id
    const copiedProbe = takeHostDeviceEnv({
      ORQESTRIA_HOST_MACHINE_ID: 'WIN-HOST-GUID-9999-8888-777777777777',
      ORQESTRIA_HOST_COMPUTER_NAME: 'Another-Windows-PC',
    });
    const moved = loadDevice(secrets, copiedProbe);
    expect(moved.id).not.toBe(first.id);
    expect(moved.name).toBe('Another-Windows-PC');
  });
});


describe('descriptive device reports', () => {
  const cached = { id: 'cached-device', name: 'Cached name', hw: 'cached-hash' };

  it('reports genuine probe fields and only bounded external unicast MACs, never network IPs or identity inputs', () => {
    const report = describeDevice(cached, {
      platformUuid: () => { throw new Error('identity must not be probed again'); },
      computerName: () => 'Current name', model: () => 'Mac15,7', osName: () => 'macOS', osVersion: () => '15.2', architecture: () => 'arm64',
      networkInterfaces: () => ({
        en0: [{ mac: '02:aa:bb:cc:dd:01', internal: false, address: '192.0.2.8' }, { mac: '02:aa:bb:cc:dd:01', internal: false }],
        en1: [{ mac: '04-aa-bb-cc-dd-02', internal: false }],
        en2: [{ mac: '02:aa:bb:cc:dd:01', internal: false }],
        en3: [{ mac: '01:AA:BB:CC:DD:03', internal: false }, { mac: '00:00:00:00:00:00', internal: false }, { mac: 'FF:FF:FF:FF:FF:FF', internal: false }, { mac: 'not-a-mac', internal: false }],
        lo0: [{ mac: '02:00:00:00:00:04', internal: false }],
        en4: [{ mac: '02:00:00:00:00:05', internal: true }],
        utun0: [{ mac: '02:00:00:00:00:06', internal: false }],
        docker0: [{ mac: '02:00:00:00:00:07', internal: false }],
        awdl0: [{ mac: '02:00:00:00:00:08', internal: false }],
        bridge0: [{ mac: '02:00:00:00:00:09', internal: false }],
      }),
    });
    expect(report).toEqual({ name: 'Current name', deviceMetadata: {
      model: 'Mac15,7', osName: 'macOS', osVersion: '15.2', architecture: 'arm64',
      macAddresses: [{ interface: 'en0', address: '02:AA:BB:CC:DD:01' }, { interface: 'en1', address: '04:AA:BB:CC:DD:02' }],
    } });
    expect(JSON.stringify(report)).not.toContain('192.0.2.8');
    expect(cached).toEqual({ id: 'cached-device', name: 'Cached name', hw: 'cached-hash' });
  });

  it('keeps legacy fake probes compatible without fabricating absent metadata', () => {
    expect(describeDevice(cached, probe)).toEqual({ name: "Gábor's MacBook Pro" });
  });

  it('fails soft per optional field and omits a fully unavailable report', () => {
    const unavailable = () => { throw new Error('unavailable'); };
    expect(describeDevice(cached, { ...probe, computerName: unavailable, model: unavailable, osName: () => 'macOS', osVersion: unavailable, architecture: unavailable, networkInterfaces: unavailable })).toEqual({
      name: 'Cached name', deviceMetadata: { model: null, osName: 'macOS', osVersion: null, architecture: null },
    });
    expect(describeDevice(cached, { ...probe, computerName: unavailable, model: unavailable, networkInterfaces: unavailable })).toEqual({ name: 'Cached name' });
  });

  it('distinguishes unavailable MAC enumeration from a genuine empty result', () => {
    const base = { ...probe, osName: () => 'macOS' };
    const missing = describeDevice(cached, base);
    const failed = describeDevice(cached, { ...base, networkInterfaces: () => { throw new Error('unavailable'); } });
    const empty = describeDevice(cached, { ...base, networkInterfaces: () => ({}) });
    expect(missing.deviceMetadata).toHaveProperty('osName', 'macOS');
    expect(missing.deviceMetadata).not.toHaveProperty('macAddresses');
    expect(failed.deviceMetadata).not.toHaveProperty('macAddresses');
    expect(empty.deviceMetadata).toHaveProperty('macAddresses', []);
  });

  it('bounds all reported text and interfaces before sending', () => {
    const report = describeDevice(cached, {
      ...probe, computerName: () => 'n'.repeat(300), model: () => 'm'.repeat(140), osName: () => 'o'.repeat(80), osVersion: () => 'v'.repeat(150), architecture: () => 'a'.repeat(40),
      networkInterfaces: () => Object.fromEntries([
        ['x'.repeat(65), [{ internal: false, mac: '02:00:00:00:00:FF' }]],
        ...Array.from({ length: 12 }, (_, index) => [`en${index}`, [{ internal: false, mac: `02:AA:BB:CC:DD:${index.toString(16).padStart(2, '0')}` }]]),
      ]),
    });
    expect(report.name).toHaveLength(255);
    expect(report.deviceMetadata).toMatchObject({ model: 'm'.repeat(120), osName: 'o'.repeat(64), osVersion: 'v'.repeat(120), architecture: 'a'.repeat(32) });
    expect(report.deviceMetadata?.macAddresses).toHaveLength(8);
    expect(report.deviceMetadata?.macAddresses?.every(item => item.interface.length <= 64 && /^[0-9A-F:]+$/.test(item.address))).toBe(true);
  });

  it('refreshes description without modifying the stored identity', () => {
    dir = scratchDir();
    const device = loadDevice(join(dir, 'secrets'), probe);
    const before = readFileSync(join(dir, 'secrets/device.json'), 'utf8');
    let name = 'Before';
    let mac = '02:AA:BB:CC:DD:01';
    const changing = { ...probe, platformUuid: () => { throw new Error('must retain identity'); }, computerName: () => name, networkInterfaces: () => ({ en0: [{ internal: false, mac }] }) };
    expect(describeDevice(device, changing)).toMatchObject({ name: 'Before', deviceMetadata: { macAddresses: [{ interface: 'en0', address: '02:AA:BB:CC:DD:01' }] } });
    name = 'After';
    mac = '02:AA:BB:CC:DD:02';
    expect(describeDevice(device, changing)).toMatchObject({ name: 'After', deviceMetadata: { macAddresses: [{ interface: 'en0', address: '02:AA:BB:CC:DD:02' }] } });
    expect(readFileSync(join(dir, 'secrets/device.json'), 'utf8')).toBe(before);
  });
});
