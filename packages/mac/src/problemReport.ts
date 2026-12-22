/**
 * A problem report the person sends to Orqestria's developers with one button (Report a problem):
 * what went wrong, the version and the system, and the end of the app's log (logFile.ts).
 *
 * - Nothing leaves unseen: the page shows the report as it will be sent, and only Send sends it.
 * - Nothing of the person's work goes in: keys, tokens, emails, addresses outside the services
 *   Orqestria talks to, and every folder or file that is not the app's own are taken out of every
 *   line (scrubForReport). The person's note goes through the same scrubbing.
 * - It is sealed for the developers (X25519 + HKDF-SHA256 + AES-256-GCM): orqestria.com stores it
 *   and cannot read it; the private key that opens it never leaves the developer's machine
 *   (scripts/openProblemReport.ts). The version, the system and the newest problem's code travel
 *   beside it in plain, so the reports can be listed.
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto';

/** The developers' public key; its private half is kept outside every repository. */
export const PROBLEM_REPORT_PUBLIC_KEY = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VuAyEABRYFY19z37RkaqAd6s+sE/QTVZ1rl+MSuYV/TxZ/ZhU=\n-----END PUBLIC KEY-----\n'; // i18n-ignore: a key

export const PROBLEM_REPORT_URL = 'https://orqestria.com/api/desktop/problem-reports'; // i18n-ignore: a URL

const ALG = 'X25519-HKDF-SHA256-A256GCM'; // i18n-ignore: an algorithm name
const HKDF_INFO = 'orqestria-problem-report v1'; // i18n-ignore: key derivation context
const MAX_LINE = 400;
const LOG_LINES = 300;
const MAX_PROBLEMS = 20;
const MAX_NOTE = 2000;
const MAX_REPORT_BYTES = 64 * 1024;
const CODE = /^[a-z0-9_.:-]{1,80}$/i;

export type ProblemSource = 'page' | 'shell' | 'runtime';

export interface Problem {
  at: string;
  source: ProblemSource;
  /** Machine text only: an error code, an HTTP status, an exception's type. */
  code: string;
  message: string;
}

export interface Person {
  /** The home folder, which becomes `~`. */
  home: string;
  /** The account name, which never appears in a report. */
  user: string;
}

// ------------------------------------------------------------------ scrubbing

/** Services whose host may stay in a report: they say which connection failed, not whose. */
const KNOWN_HOSTS = /^(?:[a-z0-9-]+\.)*(?:orqestria\.com|claude\.ai|anthropic\.com|chatgpt\.com|openai\.com|google\.com|googleapis\.com|antigravity\.google|github\.com|githubusercontent\.com|bitbucket\.org|npmjs\.org|nodejs\.org|microsoft\.com|localhost)$|^127\.0\.0\.1$/i;

/** Where the app itself lives: these folders say nothing about the person's work. */
const APP_PLACES = [
  /\/Applications\/Orqestria[^/]*\.app\//i,
  /Orqestria\.app\//i,
  /^~\/Library\/(?:Logs|Application Support|Caches)\/Orqestria\b/i,
  /AppData[\\/](?:Local|Roaming)[\\/](?:Programs[\\/])?Orqestria\b/i,
  /[\\/]node_modules[\\/]/,
  /[\\/]\.local[\\/]bin[\\/]/,
  /^\/(?:usr|opt|etc|nix|bin|sbin|lib|lib64|proc|sys|dev|tmp|run|var\/lib|mnt\/wsl)\//,
  // The app's own request paths ("POST /api/engines/codex/check"): routes, not anybody's files.
  /^\/api\//,
  /^\/home\/orqestria\/\.(?:local|cache|config)\//,
];

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The secrets a line can carry (the same patterns as the runtime's redact()). */
function redactSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '<private-key>')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '<jwt>')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/g, '<github-token>')
    .replace(/\bglpat-[A-Za-z0-9_-]{20,}\b/g, '<gitlab-token>')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '<aws-key>')
    .replace(/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, '<slack-token>')
    .replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, '<google-key>')
    .replace(/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, '<stripe-key>')
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, '<secret>')
    .replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 <token>')
    .replace(/\b(password|passwd|secret|token|api[_-]?key)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, '$1$2<secret>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '<token>');
}

/** A URL keeps its host when it is a known service, never its path or query. */
function scrubUrls(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*):\/\/([^\s/'"`<>?#]+)[^\s'"`<>]*/gi, (_url, scheme: string, authority: string) => {
    const host = authority.replace(/^[^@]*@/, '').replace(/:\d+$/, '');
    return KNOWN_HOSTS.test(host) ? `${scheme}://${host}/…` : '<url>';
  });
}

/** A folder or file of the person becomes `<path>`; the app's own places stay, with `~` for home. */
function scrubPaths(text: string, person: Person): string {
  let out = text;
  if (person.home.length > 1) out = out.replace(new RegExp(escape(person.home), 'gi'), '~');
  // Every account folder, whatever its name (another person's, the WSL distribution's).
  out = out.replace(/([A-Za-z]:\\Users\\)[^\\\s'"`]+/g, '$1<user>').replace(/\/(Users|home)\/(?!orqestria\/)[^/\s'"`]+/g, '/$1/<user>');
  // A folder name may hold spaces ("Acme Kft/"): a segment runs on through spaces up to the next slash.
  return out.replace(/(?<![\w:/.\\-])(?:~|[A-Za-z]:)?[\\/](?:[^\s'"`<>|\\/]+(?: [^\s'"`<>|\\/]+)*[\\/])+[^\s'"`<>|\\/]*/g, (path) => {
    if (APP_PLACES.some((place) => place.test(path))) return path;
    const tail = /(:\d+(?::\d+)?)$/.exec(path)?.[1] ?? '';
    return `<path>${tail}`;
  });
}

/** One line or a whole log, ready to leave the machine. */
export function scrubForReport(text: string, person: Person): string {
  return text.split(/\r?\n/).map((line) => {
    let out = scrubUrls(redactSecrets(line));
    out = scrubPaths(out, person);
    if (person.user.length >= 3) out = out.replace(new RegExp(`\\b${escape(person.user)}\\b`, 'gi'), '<user>');
    out = out.replace(/\b(?!127\.0\.0\.1\b)(?:\d{1,3}\.){3}\d{1,3}\b/g, '<ip>');
    return out.length > MAX_LINE ? `${out.slice(0, MAX_LINE)}…` : out;
  }).join('\n');
}

// ------------------------------------------------------------------ problems

/** The problems the app noticed since it started, the last twenty, already scrubbed. */
export class ProblemLog {
  private readonly items: Problem[] = [];
  private readonly person: Person;
  private readonly now: () => Date;

  constructor(o: Person & { now?: () => Date }) {
    this.person = { home: o.home, user: o.user };
    this.now = o.now ?? (() => new Date());
  }

  record(p: { source: ProblemSource; code: string; message: string }): Problem {
    const problem: Problem = {
      at: this.now().toISOString(),
      source: p.source,
      code: CODE.test(p.code) ? p.code : 'unknown',
      message: scrubForReport(p.message.slice(0, 2000), this.person),
    };
    this.items.push(problem);
    if (this.items.length > MAX_PROBLEMS) this.items.splice(0, this.items.length - MAX_PROBLEMS);
    return problem;
  }

  list(): Problem[] {
    return [...this.items];
  }
}

// ------------------------------------------------------------------ the report

/** The last `maxBytes` of the app's log, from a whole line; '' when there is no log. */
export function readLogTail(path: string, maxBytes = 256 * 1024): string {
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const text = buffer.toString('utf8');
    return length < size ? text.slice(text.indexOf('\n') + 1) : text;
  } catch {
    return '';
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export interface ReportMeta {
  version: string;
  platform: 'darwin' | 'win32' | 'linux';
  arch: 'x64' | 'arm64';
  /** The newest problem's code, for listing the reports; null when nothing was noticed. */
  code: string | null;
}

export interface ProblemReport {
  reference: string;
  meta: ReportMeta;
  /** Exactly what is sent, shown to the person first. */
  text: string;
}

export function buildProblemReport(o: Person & {
  reference: string;
  version: string;
  platform: string;
  osVersion: string;
  arch: string;
  locale: string;
  problems: Problem[];
  log: string;
}): ProblemReport {
  const platform: ReportMeta['platform'] = o.platform === 'win32' || o.platform === 'linux' ? o.platform : 'darwin';
  const arch: ReportMeta['arch'] = o.arch === 'arm64' ? 'arm64' : 'x64';
  const lines = scrubForReport(o.log.split(/\r?\n/).filter((line) => line.trim()).slice(-LOG_LINES).join('\n'), o).split('\n');
  // Machine text for the developers: the report is not translated.
  const compose = () => [
    `Orqestria ${o.version}`, // i18n-ignore: the report
    `${platform} ${o.osVersion} (${arch}), ${o.locale}`, // i18n-ignore: the report
    `reference ${o.reference}`, // i18n-ignore: the report
    '',
    '## problems', // i18n-ignore: the report
    ...(o.problems.length ? o.problems.map((p) => `${p.at} [${p.source}] ${p.code}: ${p.message}`) : ['(none noticed)']), // i18n-ignore: the report
    '',
    '## log', // i18n-ignore: the report
    ...lines,
  ].join('\n');
  // orqestria.com takes a sealed report of 96 KB; the oldest log lines go first, leaving room for a note.
  let text = compose();
  while (Buffer.byteLength(text) > MAX_REPORT_BYTES && lines.length) {
    lines.splice(0, Math.max(1, Math.ceil(lines.length / 10)));
    text = compose();
  }
  return { reference: o.reference, meta: { version: o.version.slice(0, 40), platform, arch, code: o.problems.at(-1)?.code ?? null }, text };
}

/** The person's own words, scrubbed like the report and cut to what orqestria.com takes. */
export function cleanNote(note: string, person: Person): string {
  return scrubForReport(note.trim().slice(0, MAX_NOTE), person).slice(0, MAX_NOTE);
}

// ------------------------------------------------------------------ sealing
// Apps before version 2 sealed their reports for the developers; orqestria.com keeps those for a year, and
// scripts/openProblemReport.ts opens them with openSealedReport.

export interface SealedReport {
  v: 1;
  alg: typeof ALG;
  /** The sender's one-time public key (SPKI DER), base64. */
  epk: string;
  iv: string;
  data: string;
  tag: string;
}

function keyFor(shared: Buffer, epk: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', shared, epk, HKDF_INFO, 32));
}

export function sealReport(plaintext: string, recipientPublicKeyPem: string): SealedReport {
  const recipient = createPublicKey(recipientPublicKeyPem);
  const own = generateKeyPairSync('x25519');
  const epk = own.publicKey.export({ type: 'spki', format: 'der' });
  const key = keyFor(diffieHellman({ privateKey: own.privateKey, publicKey: recipient }), epk);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return { v: 1, alg: ALG, epk: epk.toString('base64'), iv: iv.toString('base64'), data: data.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}

/** The developers' side: opens a sealed report with the private key; throws on any other key. */
export function openSealedReport(sealed: SealedReport, privateKeyPem: string): string {
  if (sealed.v !== 1 || sealed.alg !== ALG) throw new Error('unknown report format'); // i18n-ignore
  const epk = Buffer.from(sealed.epk, 'base64');
  const sender = createPublicKey({ key: epk, format: 'der', type: 'spki' });
  const key = keyFor(diffieHellman({ privateKey: createPrivateKey(privateKeyPem), publicKey: sender }), epk);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]).toString('utf8');
}

// ------------------------------------------------------------------ sending

export type ReportFetch = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; credentials: 'omit'; cache: 'no-store'; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

/** What orqestria.com lists a report by, beside the report itself; plain machine text. */
export interface SentMeta extends ReportMeta {
  os: string;
  locale: string;
  /** The anonymous installation id, only while automatic error reports are on; null otherwise. */
  installation: string | null;
}

/**
 * Sends one report and the person's note to orqestria.com, which passes them on to the developers' Sentry.
 * True only when it answered that the report arrived (202); never throws.
 */
export async function sendProblemReport(o: { reference: string; meta: SentMeta; report: string; note: string; fetch?: ReportFetch; url?: string; timeoutMs?: number }): Promise<boolean> {
  const fetch: ReportFetch = o.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), o.timeoutMs ?? 20_000);
  try {
    const res = await fetch(o.url ?? PROBLEM_REPORT_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' }, // i18n-ignore: an HTTP header
      body: JSON.stringify({ v: 2, reference: o.reference, meta: o.meta, report: o.report, note: o.note }),
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    });
    return res.status === 202;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
