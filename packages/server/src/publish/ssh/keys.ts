/** Ed25519 OpenSSH keys generated locally without a shell or any SSH agent. */
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';

function word(value: Buffer | string): Buffer {
  const data = typeof value === 'string' ? Buffer.from(value) : value;
  const size = Buffer.alloc(4); size.writeUInt32BE(data.length); return Buffer.concat([size, data]);
}
function number(value: number): Buffer { const data = Buffer.alloc(4); data.writeUInt32BE(value); return data; }
export function generateSshKey(targetId: string): { privateKey: string; publicKey: string; fingerprint: string } {
  const pair = generateKeyPairSync('ed25519');
  const pub = pair.publicKey.export({ format: 'jwk' });
  const priv = pair.privateKey.export({ format: 'jwk' });
  const publicBytes = Buffer.from(pub.x!, 'base64url');
  const secret = Buffer.concat([Buffer.from(priv.d!, 'base64url'), publicBytes]);
  const publicBlob = Buffer.concat([word('ssh-ed25519'), word(publicBytes)]);
  const check = randomBytes(4);
  const comment = `orqestria-${createHash('sha256').update(targetId).digest('hex').slice(0, 12)}`;
  const plain = Buffer.concat([check, check, word('ssh-ed25519'), word(publicBytes), word(secret), word(comment)]);
  const padding = Buffer.from(Array.from({ length: 8 - plain.length % 8 }, (_, i) => i + 1));
  const encoded = Buffer.concat([Buffer.from('openssh-key-v1\0'), word('none'), word('none'), word(''), number(1), word(publicBlob), word(Buffer.concat([plain, padding]))]).toString('base64');
  return {
    privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${encoded.match(/.{1,70}/g)!.join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`,
    publicKey: `ssh-ed25519 ${publicBlob.toString('base64')} ${comment}`,
    fingerprint: fingerprintOf(publicBlob),
  };
}
export function fingerprintOf(key: Buffer): string { return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`; }
