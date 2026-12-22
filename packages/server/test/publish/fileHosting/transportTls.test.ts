import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Socket } from 'node:net';
import { createSecureContext, getCACertificates, setDefaultCACertificates, TLSSocket } from 'node:tls';
import { NodeFileTransport } from '../../../src/publish/fileHosting/transport.ts';
import type { FileConnection } from '../../../src/publish/fileHosting/types.ts';

// Public test-only self-signed identity; not an application credential.
const key = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCP3yRD5VmJd2YT\ncW3faps3HTWbTp3EJh62EAbw7V8xnpo+jtuXAsflnc7Me7dR1Q6e8Limaee5xYAu\n7pAjBFa4m5HG0TTKHakHIXhXw6MKFKOksUwmdvXr3C7yDP0xpFHVXr6iw8rSMvde\nL7g6k9YCb/DEfhBNUWb6BmkctNkz9U7fT6jhpasLzW0shyEcOiAyg6V/GUUONirx\nUWOgmznH/WZOzxmP45s2Xwu6E9m0+mcHisVjcVPteiQqtilGRpGXQBgH0YS1UK5U\nSg7VdXbeYCO79wLZ9yUeigm6/cn/Xx10EgMnwiS5G3rW1Kg7tzy5lu5elM+vv1E3\n/0Xny1zpAgMBAAECggEAAjSc17WdCRsdeNAqVlx0rgRH8sONGO6vVdcqZBMffHaT\n+BWJ5Dy/V75y5yDrudjBn/TMv9sBGbtKBcN+eNWeMWJLz80b5A/5rAmlUKMdIrsX\nmcoQrXOcEtY4mgP89aqGiUt/MfuSZmUwSZoDAag2ham1pS18OSiK+EDqPO3Azqe+\n0v2PWucTf3Y0dZAblfZODj6SB4QIICyTFioWlnuZxVgu0PMS0jR3w0fF6nAQS4Ga\nsABiKOCRgEpDfhXGup7dTBmFLrmUvsJdBsaZPGfTbcmEDBwgOD+kW8wKTk0MKS6b\nXD1LhCs1ptxAHoo+5GAx+fedy2iUGcg4+LbeQzskCQKBgQDLOIHfu4qr9+yYlS8b\nHTAHOgJnVBrrUCO43xswK1RRwEyhjtrnxy8dYFvXspnHyBuonnegsZzzXluxg+Ey\nteEu0y7KwLoPi0QPdKU0knFXze0G5PoU5Kk8rK1c1RzP695YlMA9t6X6uA0cg2qq\n6SUTryWdYnXvHMe/SQYBKwmpawKBgQC1PLRi785H/ILpCQPQIN9I57KbPKUWlv4U\nSEWjQm/IBdVrngHXw8o+XgenqNy//FqzzxDk1y+sRiISEw7aQ4v31uKZfRY71H14\ns5KA0nV4LUHkMoGEXwBKb2HUj79k3k6EnT3J0kg1BzJNTpCGl5o5eidP39OUCfdg\nxWU6sIID+wKBgQCL0Ur5xax4+NCdgjawrvo2XqD8uo7yy2ZocYfhMk6HGIkgtorB\n4Pb3fS5zTvwiyfjNoImp08mqX4cysQuluiE9+Co/cS4SN70R7S0k6IR25sVncu7k\npRYTGrMEJdP28c8+nslNLSdTQoIy1e/zuwi5bE2y5OVDKEf9wZ4R+6xgFQKBgHHw\n0i+JOBTFyb+cLUuB/x6knANAo0GKd/5kWXOEZyZHlJ9t3Ra7PsDq+MENRotkqdl1\nitdz+cLC7NSUKrhJ0wtji16X54yB0Mg7jRV0Ouns+gnvPsHrwBEL6WNrZBaUNKTm\n/luN2luMRLGZfP9A/HK6O1DaFPhzM5UhRL0bDwJVAoGADTEoi6bnWiwgWP6/AiOc\n4j7v0KqUeSTFc9I4QcqepVLc10apxo0nCwNJQi2pCQf+hYfrJblwzD3kRzglT3bK\n3sp8sJeEUVZ8WwfgnRm8Yth8xq8ZiEBEmy0EMT/dpZM0Sk2BcBajXJiBoJXDFGGs\nE7BYfG3GamfuzYbKm4hXams=\n-----END PRIVATE KEY-----\n";
const cert = "-----BEGIN CERTIFICATE-----\nMIIC/jCCAeagAwIBAgIUazyTDxgZ6cE/ciLFkzqTFh+9TqcwDQYJKoZIhvcNAQEL\nBQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTAyNTAwMDM0OVoXDTM2MTAy\nMjAwMDM0OVowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF\nAAOCAQ8AMIIBCgKCAQEAj98kQ+VZiXdmE3Ft32qbNx01m06dxCYethAG8O1fMZ6a\nPo7blwLH5Z3OzHu3UdUOnvC4pmnnucWALu6QIwRWuJuRxtE0yh2pByF4V8OjChSj\npLFMJnb169wu8gz9MaRR1V6+osPK0jL3Xi+4OpPWAm/wxH4QTVFm+gZpHLTZM/VO\n30+o4aWrC81tLIchHDogMoOlfxlFDjYq8VFjoJs5x/1mTs8Zj+ObNl8LuhPZtPpn\nB4rFY3FT7XokKrYpRkaRl0AYB9GEtVCuVEoO1XV23mAju/cC2fclHooJuv3J/18d\ndBIDJ8IkuRt61tSoO7c8uZbuXpTPr79RN/9F58tc6QIDAQABo0gwRjAdBgNVHQ4E\nFgQUzHvXmqR4t6NrH48yKVsZWPMdJ2cwDwYDVR0TAQH/BAUwAwEB/zAUBgNVHREE\nDTALgglsb2NhbGhvc3QwDQYJKoZIhvcNAQELBQADggEBADqV6rXUD2mlnNZtHizE\nsBivQHRGO6sQVz3IekfDyxxZBLWKx9MwFImrFY3BWKig5f3Rh6pKs5rcmrUJusYP\naiWCfd+9ZkbNe96w6aAOfD+HR5gwjdwKt1XuDATmL5oRXbB+hyWTcXFtmByfHbRm\n7mD5qWomclGlYDjGnS093gMtdsBylXXKcE2n1nXHHuXdROxZZFFNo5BNRLqKObvK\npUuH/EHNcY50QNVC2rNYRBjQQrfhqmdtw+UCp9VSy9yhFTGLHA3ATp8M0vqpWPZX\n7VAKGUT+eheKJJW1IQeueQhxA+PKlf6sI8sxTLFuAUjdw+AAiJZO68pYMdr8PzJ1\nAEc=\n-----END CERTIFICATE-----\n";
const roots = getCACertificates('default');
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { setDefaultCACertificates(roots); for (const close of cleanup.splice(0)) await close(); });

async function fixture(reject: 'PBSZ' | 'PROT' = 'PROT') {
  const sockets = new Set<Socket>(); const commands: string[] = [];
  const context = createSecureContext({ key, cert, minVersion: 'TLSv1.2' });
  const server = createServer(socket => {
    sockets.add(socket); socket.on('error', () => {}); socket.on('close', () => sockets.delete(socket));
    socket.write('220 fixture\r\n');
    socket.once('data', chunk => {
      commands.push(chunk.toString().trim().split(' ')[0]!);
      socket.write('234 upgrade\r\n', () => {
        const secure = new TLSSocket(socket, { isServer: true, secureContext: context });
        sockets.add(secure); secure.on('error', () => {}); secure.on('close', () => sockets.delete(secure)); let buffer = '';
        secure.on('data', chunk => {
          buffer += chunk.toString();
          for (;;) {
            const newline = buffer.indexOf('\r\n'); if (newline < 0) break;
            const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 2);
            const command = line.split(' ')[0]!; commands.push(command);
            const reply = command === 'USER' ? '331 password' : command === 'PASS' ? '230 logged in' : command === 'FEAT' ? '211 no features' : command === reject ? '502 refused' : '200 ok';
            secure.write(reply + '\r\n');
          }
        });
      });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '0.0.0.0', resolve));
  cleanup.push(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address(); if (!address || typeof address !== 'object') throw new Error('fixture');
  const connection: FileConnection = { protocol: 'ftps', host: 'localhost', port: address.port, username: 'owner', root: '/', publicUrl: '', auth: 'password', credentialRef: 'fixture', fingerprint: '', allowPlainFtp: false };
  return { connection, commands };
}

describe('strict explicit FTPS', () => {
  it('rejects an untrusted certificate before sending any login', async () => {
    const f = await fixture();
    await expect(new NodeFileTransport().withSession(f.connection, { password: 'private-password' }, async () => {})).rejects.toMatchObject({ reason: 'tls', message: 'file_transport_error' });
    expect(f.commands).toEqual(['AUTH']);
  });
  it.each(['PBSZ', 'PROT'] as const)('requires %s even when the library ignores failure in its default settings', async reject => {
    setDefaultCACertificates([...roots, cert]);
    const f = await fixture(reject);
    await expect(new NodeFileTransport().withSession(f.connection, { password: 'private-password' }, async () => {})).rejects.toMatchObject({ reason: 'tls' });
    expect(f.commands).toContain('PASS'); expect(f.commands.filter(command => command === reject)).toHaveLength(2);
    expect(f.commands).not.toContain('PWD'); expect(f.commands).not.toContain('MLSD'); expect(f.commands).not.toContain('STOR');
  });
  it('checks the peer hostname even when its issuing certificate is trusted', async () => {
    setDefaultCACertificates([...roots, cert]);
    const f = await fixture();
    await expect(new NodeFileTransport().withSession({ ...f.connection, host: '127.0.0.1' }, { password: 'private-password' }, async () => {})).rejects.toMatchObject({ reason: 'tls' });
    expect(f.commands).toEqual(['AUTH']);
  });
});
