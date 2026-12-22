/**
 * Issues and withdraws Orqestria licence keys (licence keys design, "The issuing tool"). Run on
 * Gábor's Mac, never shipped:
 *
 *   npm run licence -- init
 *   npm run licence -- issue --name "Kiss Péter" --email peter@example.com --channel friend --days 60
 *   npm run licence -- issue --count 50 --channel eszerzodes --until 2026-12-31
 *   npm run licence -- withdraw ORQ-7K2M-9QXP
 *   npm run licence -- list
 *   npm run licence -- publish
 *
 * The issuer's private key lives in the macOS Keychain (service `orqestria-licence-issuer`), with a
 * copy in Gábor's password manager; it never enters the repository or a log. The list of keys is
 * `~/Orqestria licences/keys.csv`; a batch is written next to it for its channel. `publish` uploads
 * the signed status file that withdraws keys to orqestria.com/licences/status.json.
 */
import { execFileSync } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { publicKeyOf } from '../packages/server/src/licence/key.ts';
import { endOf, issue, keychainAddLine, parseCsv, rawSerial, statusFile, toCsv, withdraw, type KeyRow } from './licenceTool.ts';

const SERVICE = 'orqestria-licence-issuer';
const KID = 'orq-1';
const HOST = 'orqestria-publisher';
const PERMS = '--chmod=Du=rwx,Dgo=rx,Fu=rw,Fgo=r';
const FOLDER = join(homedir(), 'Orqestria licences');
const LIST = join(FOLDER, 'keys.csv');
const STATUS = join(FOLDER, 'status.json');

const [command, ...rest] = process.argv.slice(2);

function option(name: string): string | undefined {
  const at = rest.indexOf(`--${name}`);
  if (at < 0) return undefined;
  const value = rest[at + 1];
  if (value === undefined || value.startsWith('--')) fail(`--${name} needs a value.`);
  return value;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function readIssuer(): { kid: string; privateKey: KeyObject } {
  let stored: string;
  try {
    stored = execFileSync('security', ['find-generic-password', '-s', SERVICE, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    fail(`No issuer key in the Keychain (${SERVICE}). Run: npm run licence -- init`);
  }
  const [kid, der] = stored.split(':');
  if (!kid || !der) fail(`The Keychain item ${SERVICE} is not an issuer key.`);
  return { kid, privateKey: createPrivateKey({ key: Buffer.from(der, 'base64url'), format: 'der', type: 'pkcs8' }) };
}

function readList(): KeyRow[] {
  return existsSync(LIST) ? parseCsv(readFileSync(LIST, 'utf8')) : [];
}

function writeList(rows: KeyRow[]): void {
  mkdirSync(FOLDER, { recursive: true });
  writeFileSync(LIST, toCsv(rows));
}

const dateOnly = (iso: string) => iso.slice(0, 10);

switch (command) {
  case 'init': {
    let exists = true;
    try {
      execFileSync('security', ['find-generic-password', '-s', SERVICE], { stdio: 'ignore' });
    } catch {
      exists = false;
    }
    if (exists) fail(`An issuer key is already in the Keychain (${SERVICE}). Keys it signed stay valid only while it is kept; nothing was changed.`);
    const { privateKey } = generateKeyPairSync('ed25519');
    const der = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url');
    // Through standard input: a secret in the arguments would be visible to every process that lists them.
    execFileSync('security', ['-i'], { input: keychainAddLine({ service: SERVICE, account: KID, label: 'Orqestria licence issuer', secret: `${KID}:${der}` }), stdio: ['pipe', 'ignore', 'ignore'] });
    try {
      execFileSync('security', ['find-generic-password', '-s', SERVICE], { stdio: 'ignore' });
    } catch {
      fail(`The issuer key could not be stored in the Keychain (${SERVICE}); nothing was created.`);
    }
    console.log(`Issuer key ${KID} created in the Keychain (${SERVICE}).`);
    console.log('Add this line to TRUSTED_KEYS in packages/server/src/licence/trusted.ts:');
    console.log(`  { kid: '${KID}', publicKey: '${publicKeyOf(privateKey)}' },`);
    console.log(`Now copy the Keychain item "${SERVICE}" into your password manager: without it, a new Mac cannot issue keys these apps accept.`);
    break;
  }
  case 'issue': {
    const channel = option('channel') ?? fail('--channel is needed (friend, eszerzodes, a partner code).');
    const count = Number(option('count') ?? '1');
    if (!Number.isInteger(count) || count < 1) fail('--count must be a whole number of 1 or more.');
    const name = option('name');
    const email = option('email');
    if (count > 1 && (name || email)) fail('A batch carries no name or email: leave out --name and --email with --count.');
    const days = option('days');
    const until = option('until');
    const now = new Date();
    let ends: Date;
    try {
      ends = endOf({ ...(days !== undefined ? { days: Number(days) } : {}), ...(until !== undefined ? { until } : {}) }, now);
    } catch (error) {
      fail((error as Error).message);
    }
    const { kid, privateKey } = readIssuer();
    const planOption = option('plan');
    if (planOption !== undefined && planOption !== 'full' && planOption !== 'trial') fail('--plan is full or trial; perpetual licences come from the account server.');
    const plan = planOption as 'full' | 'trial' | undefined;
    const { rows, keys } = issue({ rows: readList(), count, ...(name ? { name } : {}), ...(email ? { email } : {}), channel, ...(plan ? { plan } : {}), ends, now, kid, privateKey });
    writeList(rows);
    if (count === 1) {
      console.log(`${keys[0]!.serial} for ${name ?? channel}, until ${dateOnly(ends.toISOString())}:\n`);
      console.log(keys[0]!.key);
    } else {
      const batch = join(FOLDER, `${channel}-${dateOnly(now.toISOString())}.csv`);
      writeFileSync(batch, ['serial,key,ends', ...keys.map((k) => `${k.serial},${k.key},${ends.toISOString()}`)].join('\n') + '\n');
      console.log(`${count} keys for ${channel}, until ${dateOnly(ends.toISOString())}: ${batch}`);
    }
    console.log(`\nThe list: ${LIST}`);
    break;
  }
  case 'withdraw': {
    const serial = rest[0] ?? fail('Which key? npm run licence -- withdraw ORQ-XXXX-XXXX');
    try {
      writeList(withdraw(readList(), serial, new Date()));
    } catch (error) {
      fail((error as Error).message);
    }
    const { kid, privateKey } = readIssuer();
    writeFileSync(STATUS, statusFile(readList(), new Date(), kid, privateKey));
    console.log(`${serial} is withdrawn. Run "npm run licence -- publish" so the apps hear of it.`);
    break;
  }
  case 'list': {
    const rows = readList();
    if (!rows.length) {
      console.log('No keys issued yet.');
      break;
    }
    const now = Date.now();
    for (const row of rows) {
      const left = Math.ceil((Date.parse(row.ends) - now) / 86_400_000);
      const state = row.withdrawn ? `withdrawn ${dateOnly(row.withdrawn)}` : left > 0 ? `${left} days left` : 'ended';
      console.log([row.serial, row.name || '(batch)', row.channel, `ends ${dateOnly(row.ends)}`, state].join('  ·  '));
    }
    break;
  }
  case 'publish': {
    const { kid, privateKey } = readIssuer();
    // rsync makes the folder on the server from a folder of the same name here.
    const outbox = join(FOLDER, 'publish', 'licences');
    mkdirSync(outbox, { recursive: true });
    const body = statusFile(readList(), new Date(), kid, privateKey);
    writeFileSync(STATUS, body);
    writeFileSync(join(outbox, 'status.json'), body);
    execFileSync('rsync', ['-r', PERMS, `${outbox}/`, `${HOST}:licences/`], { stdio: 'inherit' });
    const withdrawn = readList().filter((row) => row.withdrawn).map((row) => rawSerial(row.serial));
    console.log(`Published: ${withdrawn.length} withdrawn key(s). The apps read it within 6 hours.`);
    break;
  }
  default:
    fail('Usage: npm run licence -- init | issue | withdraw <serial> | list | publish');
}
