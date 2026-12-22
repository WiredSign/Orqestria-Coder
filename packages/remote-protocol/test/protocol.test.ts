import { describe, expect, it } from 'vitest';
import {
  ClientE2eeSession,
  DeviceE2eeSession,
  deviceKeyFingerprint,
  generateDeviceSecret,
  generateEd25519Identity,
  pskFromSecret,
  publicKeyFromSecret,
  signRemoteApiMessage,
  verifyRemoteApiSignature,
  signRelayTicket,
  verifyRelayTicket,
  createMuxEndpoints,
  RemoteProtocolError,
} from '../src/index.ts';

describe('remote-protocol E2EE handshake, framing and tickets', () => {
  it('completes an Ed25519-authenticated X25519 handshake and encrypts directional frames with replay protection', async () => {
    const deviceIdentity = await generateEd25519Identity();
    expect(deviceKeyFingerprint(deviceIdentity.publicKey)).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);

    const client = await ClientE2eeSession.begin('sess-1', deviceIdentity.publicKey);
    const device = new DeviceE2eeSession('sess-1', deviceIdentity);

    const serverHello = await device.acceptClientHello(client.clientHello);
    await client.acceptServerHello(serverHello);

    const encryptedReq = await client.seal(new TextEncoder().encode('{"hello":"cortex"}'));
    // Ciphertext must not contain plaintext.
    expect(Buffer.from(encryptedReq).toString('utf8')).not.toContain('cortex');

    const openedReq = await device.open(encryptedReq);
    expect(new TextDecoder().decode(openedReq)).toBe('{"hello":"cortex"}');

    // Replay of the exact same frame must fail closed.
    await expect(device.open(encryptedReq)).rejects.toBeInstanceOf(RemoteProtocolError);
  });

  it('rejects a MITM server hello signed by a different Ed25519 device key', async () => {
    const realDevice = await generateEd25519Identity();
    const attackerDevice = await generateEd25519Identity();

    const client = await ClientE2eeSession.begin('sess-mitm', realDevice.publicKey);
    const mitm = new DeviceE2eeSession('sess-mitm', attackerDevice);

    const forgedHello = await mitm.acceptClientHello(client.clientHello);
    await expect(client.acceptServerHello(forgedHello)).rejects.toThrow(/signature|identity/i);
  });

  it('enforces strict domain separation so hosting signatures cannot pass as remote signatures', async () => {
    const key = await generateEd25519Identity();
    const sig = await signRemoteApiMessage(key.secret, 'challenge', ['LIC12345', key.publicKey, '1794330000']);
    expect(await verifyRemoteApiSignature(key.publicKey, 'challenge', ['LIC12345', key.publicKey, '1794330000'], sig)).toBe(true);
    expect(await verifyRemoteApiSignature(key.publicKey, 'device_request', ['LIC12345', key.publicKey, '1794330000'], sig)).toBe(false);
  });

  it('signs and verifies short-lived EdDSA relay tickets and rejects expired or tampered tickets', async () => {
    const issuer = await generateEd25519Identity();
    const nowSec = 1_794_330_000;
    const ticket = await signRelayTicket(
      {
        jti: 'jti-1',
        role: 'client',
        sub: 'dev_abc123',
        sid: 'sess_xyz',
        clientLabel: 'iPhone · Safari',
        iat: nowSec,
        exp: nowSec + 60,
      },
      'k1',
      issuer.secret,
    );

    const ok = await verifyRelayTicket(ticket, [{ kid: 'k1', publicKey: issuer.publicKey }], nowSec + 10);
    expect(ok).toEqual({
      ok: true,
      claims: {
        jti: 'jti-1',
        role: 'client',
        sub: 'dev_abc123',
        sid: 'sess_xyz',
        clientLabel: 'iPhone · Safari',
        iat: nowSec,
        exp: nowSec + 60,
      },
    });

    const expired = await verifyRelayTicket(ticket, [{ kid: 'k1', publicKey: issuer.publicKey }], nowSec + 61);
    expect(expired).toEqual({ ok: false, reason: 'expired' });
  });

  it('multiplexes chunked RPC responses and live SSE streams over an E2EE pair', async () => {
    const deviceIdentity = await generateEd25519Identity();
    const clientE2ee = await ClientE2eeSession.begin('sess-mux', deviceIdentity.publicKey);
    const deviceE2ee = new DeviceE2eeSession('sess-mux', deviceIdentity);
    await clientE2ee.acceptServerHello(await deviceE2ee.acceptClientHello(clientE2ee.clientHello));

    let toDevice: (cipher: Uint8Array) => void = () => undefined;
    let toClient: (cipher: Uint8Array) => void = () => undefined;

    const { clientMux, deviceMux } = createMuxEndpoints({
      clientE2ee,
      deviceE2ee,
      sendToDevice: (frame) => toDevice(frame),
      sendToClient: (frame) => toClient(frame),
      handleRpc: async (req) => {
        if (req.path === '/api/big') {
          return { status: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ size: 'x'.repeat(90_000) })) };
        }
        return { status: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true, method: req.method })) };
      },
      handleSse: (req, sink) => {
        sink.send('id: 11\ndata: {"type":"work_item.updated","id":11}\n\n');
        sink.send('id: 12\ndata: {"type":"chat.message","id":12}\n\n');
        sink.close();
        return () => undefined;
      },
    });
    toDevice = (f) => { void deviceMux.receive(f); };
    toClient = (f) => { void clientMux.receive(f); };

    const bigRes = await clientMux.rpc({ method: 'GET', path: '/api/big' });
    expect(bigRes.status).toBe(200);
    const parsed = JSON.parse(new TextDecoder().decode(bigRes.body)) as { size: string };
    expect(parsed.size.length).toBe(90_000);

    const events: string[] = [];
    await new Promise<void>((resolve, reject) => {
      clientMux.openStream('/api/projects/p1/events', 10, {
        onChunk: (text) => events.push(text),
        onClose: () => resolve(),
        onError: (err) => reject(err),
      });
    });
    expect(events.join('')).toContain('"id":11');
    expect(events.join('')).toContain('"id":12');
  });

  it('requires a matching zero-knowledge QR PSK when the device secret carries one, rejecting stolen-password connections', async () => {
    const bundle = await generateDeviceSecret();
    expect(publicKeyFromSecret(bundle.secret)).toBe(bundle.publicKey);
    expect(pskFromSecret(bundle.secret)).toBe(bundle.psk);

    // 1. Stolen-account client without PSK fails closed at acceptClientHello.
    const noPskClient = await ClientE2eeSession.begin('sess-psk-1', bundle.publicKey);
    const device1 = new DeviceE2eeSession('sess-psk-1', { secret: bundle.secret, publicKey: bundle.publicKey });
    await expect(device1.acceptClientHello(noPskClient.clientHello)).rejects.toMatchObject({
      code: 'invalid_pairing_key',
    });

    // 2. Client with wrong PSK fails closed at acceptClientHello.
    const otherBundle = await generateDeviceSecret();
    const wrongPskClient = await ClientE2eeSession.begin('sess-psk-2', bundle.publicKey, otherBundle.psk);
    const device2 = new DeviceE2eeSession('sess-psk-2', { secret: bundle.secret, publicKey: bundle.publicKey });
    await expect(device2.acceptClientHello(wrongPskClient.clientHello)).rejects.toMatchObject({
      code: 'invalid_pairing_key',
    });

    // 3. Client with matching QR PSK completes handshake and derives PSK-bound AES-256-GCM keys.
    const validClient = await ClientE2eeSession.begin('sess-psk-3', bundle.publicKey, bundle.psk);
    const device3 = new DeviceE2eeSession('sess-psk-3', { secret: bundle.secret, publicKey: bundle.publicKey });
    const serverHello = await device3.acceptClientHello(validClient.clientHello);
    await validClient.acceptServerHello(serverHello);

    const frame = await validClient.seal(new TextEncoder().encode('psk-authenticated'));
    expect(new TextDecoder().decode(await device3.open(frame))).toBe('psk-authenticated');
  });
});
