/**
 * The logic of the licence issuing tool (scripts/licence.ts, licence keys design "The issuing
 * tool"): issuing a key or a channel's batch, the end date, withdrawing, the signed status file and
 * the list of keys as a CSV Gábor can open. No Keychain and no network here, so it is tested on its
 * own; the account server takes the same list over later.
 */
import type { KeyObject } from 'node:crypto';
import { displaySerial, newSerial as randomSerial, signJws, signKey, type LicencePlan } from '../packages/server/src/licence/key.ts';

/** One issued key in the list. `serial` as people see it (`ORQ-7K2M-9QXP`); dates are ISO; `withdrawn` is '' or when. */
export interface KeyRow {
  serial: string;
  name: string;
  email: string;
  channel: string;
  plan: string;
  issued: string;
  ends: string;
  withdrawn: string;
}

const COLUMNS: Array<keyof KeyRow> = ['serial', 'name', 'email', 'channel', 'plan', 'issued', 'ends', 'withdrawn'];
const DAY_MS = 86_400_000;

/** The serial a key carries (`7K2M9QXP`) from either form. */
export function rawSerial(serial: string): string {
  return serial.toUpperCase().replace(/^ORQ-/, '').replace(/-/g, '');
}

/** How far Budapest is ahead of UTC at `at`, in milliseconds. */
function budapestOffsetMs(at: number): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Budapest', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(at)).map((p) => [p.type, p.value]));
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second)) - at;
}

/** When a key ends: `days` from now, or the last second of `until` (YYYY-MM-DD) in Budapest. */
export function endOf(input: { days?: number; until?: string }, now: Date): Date {
  if (input.days !== undefined && input.until === undefined) {
    if (!Number.isFinite(input.days) || input.days <= 0) throw new Error('--days must be a positive number.');
    return new Date(now.getTime() + input.days * DAY_MS);
  }
  if (input.until !== undefined && input.days === undefined) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.until);
    if (!match) throw new Error('--until must be a date like 2026-12-31.');
    const local = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 23, 59, 59);
    return new Date(local - budapestOffsetMs(local - budapestOffsetMs(local)));
  }
  throw new Error('Give exactly one of --days or --until.');
}

/** Issues `count` keys; a batch (count > 1) carries no name and no email. Serials never repeat one in `rows`. */
export function issue(o: {
  rows: KeyRow[];
  count: number;
  name?: string;
  email?: string;
  channel: string;
  /** A key this tool signs works until `ends`: a legacy key or a trial (perpetual licences come from the account server). */
  plan?: Exclude<LicencePlan, 'perpetual'>;
  ends: Date;
  now: Date;
  kid: string;
  privateKey: KeyObject;
  newSerial?: () => string;
}): { rows: KeyRow[]; keys: Array<{ serial: string; key: string }> } {
  const make = o.newSerial ?? (() => randomSerial());
  const taken = new Set(o.rows.map((row) => rawSerial(row.serial)));
  const rows = [...o.rows];
  const keys: Array<{ serial: string; key: string }> = [];
  const iat = Math.floor(o.now.getTime() / 1000);
  const exp = Math.floor(o.ends.getTime() / 1000);
  const plan = o.plan ?? 'full';
  for (let i = 0; i < o.count; i++) {
    let sn = make();
    while (taken.has(sn)) sn = make();
    taken.add(sn);
    const key = signKey({ sn, ...(o.name ? { name: o.name } : {}), src: o.channel, plan, iat, exp }, o.kid, o.privateKey);
    const serial = displaySerial(sn);
    keys.push({ serial, key });
    rows.push({ serial, name: o.name ?? '', email: o.email ?? '', channel: o.channel, plan, issued: o.now.toISOString(), ends: o.ends.toISOString(), withdrawn: '' });
  }
  return { rows, keys };
}

/** Marks a key withdrawn; an unknown serial is an error. */
export function withdraw(rows: KeyRow[], serial: string, now: Date): KeyRow[] {
  const sn = rawSerial(serial);
  if (!rows.some((row) => rawSerial(row.serial) === sn)) throw new Error(`No key with the serial ${serial} in the list.`);
  return rows.map((row) => (rawSerial(row.serial) === sn && !row.withdrawn ? { ...row, withdrawn: now.toISOString() } : row));
}

/** The status file's body: the withdrawn serials, signed like a key. */
export function statusFile(rows: KeyRow[], now: Date, kid: string, privateKey: KeyObject): string {
  const withdrawn = rows.filter((row) => row.withdrawn).map((row) => rawSerial(row.serial));
  return `${JSON.stringify({ status: signJws({ iat: Math.floor(now.getTime() / 1000), withdrawn }, kid, privateKey) })}\n`;
}

/**
 * The line that stores a secret in the Keychain through `security -i`, read from its standard input:
 * a secret in a command's arguments is visible to every process that lists them. Only values that
 * need no escaping are taken.
 */
export function keychainAddLine(o: { service: string; account: string; label: string; secret: string }): string {
  for (const value of Object.values(o)) {
    if (!value || /["\\\r\n]/.test(value)) throw new Error('A Keychain value may not be empty or hold quotes, backslashes or line breaks.');
  }
  return `add-generic-password -s "${o.service}" -a "${o.account}" -l "${o.label}" -w "${o.secret}"\n`;
}

function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function toCsv(rows: KeyRow[]): string {
  return [COLUMNS.join(','), ...rows.map((row) => COLUMNS.map((column) => csvField(row[column])).join(','))].join('\n') + '\n';
}

/** Reads the list back (RFC 4180: quoted fields may hold commas, quotes and line breaks). */
export function parseCsv(text: string): KeyRow[] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      record.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      record.push(field);
      records.push(record);
      record = [];
      field = '';
    } else field += c;
  }
  if (field || record.length) {
    record.push(field);
    records.push(record);
  }
  const [header, ...body] = records.filter((r) => r.length > 1 || r[0] !== '');
  if (!header) return [];
  return body.map((values) => Object.fromEntries(COLUMNS.map((column) => [column, values[header.indexOf(column)] ?? ''])) as unknown as KeyRow);
}
