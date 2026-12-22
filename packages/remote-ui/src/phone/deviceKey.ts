/**
 * The phone's device key: WebCrypto ECDSA P-256 with a non-extractable private key in IndexedDB. Sign-in also
 * needs a signature from it next to the passkey, so a passkey synced to another device is not enough on its own.
 */
const DB = 'orqestria-phone';
const STORE = 'keys';
const ID = 'device';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const r = fn(db.transaction(STORE, mode).objectStore(STORE));
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  } finally {
    db.close();
  }
}

export async function loadDeviceKey(): Promise<CryptoKeyPair | null> {
  return (await tx<CryptoKeyPair | undefined>('readonly', (s) => s.get(ID))) ?? null;
}

/** The existing key, or a new one (while pairing). */
export async function ensureDeviceKey(): Promise<CryptoKeyPair> {
  const existing = await loadDeviceKey();
  if (existing) return existing;
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  await tx('readwrite', (s) => s.put(pair, ID));
  return pair;
}

export async function publicJwk(pair: CryptoKeyPair): Promise<{ kty: string; crv: string; x: string; y: string }> {
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { kty: jwk.kty!, crv: jwk.crv!, x: jwk.x!, y: jwk.y! };
}

const b64url = (buf: ArrayBuffer): string => {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** Signature (r||s, base64url) that the gateway's `verifyDeviceSignature` checks. */
export async function signWithDevice(pair: CryptoKeyPair, data: string): Promise<string> {
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(data));
  return b64url(sig);
}
