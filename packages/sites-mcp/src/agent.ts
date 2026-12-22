import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statfsSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';

const SITE_ID_RE = /^site_[0-9a-z]{26}$/;
const SAFE_HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const REPLAY_WINDOW_SECONDS = 60;
const DEFAULT_MAX_PREVIOUS_VERSIONS = 2;
const DEFAULT_BACKUP_KEEP_DAYS = 7;
const BACKUP_ID_RE = /^\d{4}-\d{2}-\d{2}$/;

// keyword-ok: file names
const FORBIDDEN_FILENAMES = new Set([
  '.user.ini',
  'php.ini',
  '.htaccess',
  '.htpasswd',
  '.env',
  '.env.local',
  '.env.production',
]);

// keyword-ok: file names
const SCRIPT_EXTENSIONS = new Set([
  'php',
  'php3',
  'php4',
  'php5',
  'php7',
  'php8',
  'phtml',
  'phar',
  'phps',
  'inc',
  'cgi',
  'pl',
  'py',
  'sh',
  'bash',
  'rb',
  'so',
  'dll',
  'exe',
]);

// keyword-ok: file names
const ALWAYS_BLOCKED_EXTENSIONS = new Set([
  'cgi',
  'pl',
  'py',
  'sh',
  'bash',
  'rb',
  'so',
  'dll',
  'exe',
  'phar',
]);

export interface SiteCaddyRenderInput {
  siteId: string;
  hostname: string | null;
  customDomain: string | null;
  phpEnabled: boolean;
  servingAllowed: boolean;
  hasRelease?: boolean;
  sitesRoot: string;
  phpSocketDir: string;
}

export interface PhpFpmPoolRenderInput {
  siteId: string;
  linuxUser: string;
  sitesRoot: string;
  phpSocketDir: string;
}

export interface SitesAgentOptions {
  host?: string;
  port?: number;
  secret: string;
  slotsDir: string;
  caddySitesDir: string;
  phpFpmPoolDir: string;
  phpSocketDir?: string;
  /** Root of the daily per-slot backups: `<backupsDir>/<siteId>/<YYYY-MM-DD>/{files,data,meta.json}`. */
  backupsDir?: string;
  onConfigChanged?: (siteId: string) => Promise<void> | void;
  /**
   * Runs for every new release folder before it goes live, so the host can give the web server and
   * this slot's own user read access to it. Release files are written 0640 in 0750 folders, so other
   * slots' users never read them, whatever PHP itself allows.
   */
  onReleaseReady?: (siteId: string, releaseDir: string, phpEnabled: boolean) => Promise<void> | void;
}

export interface RunningSitesAgent {
  port: number;
  close: () => Promise<void>;
}

/**
 * Checks `X-Sites-Signature-V2`: HMAC-SHA256 over `<timestamp>.<METHOD>.<path with query>.<body>`. The method and
 * path are signed so a captured request cannot be replayed against another route or site.
 */
export function verifyAgentSignature(
  request: { method: string; path: string },
  rawBody: string,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
  secret: string,
  nowEpochSeconds: number = Math.floor(Date.now() / 1000),
): boolean {
  if (!secret || !timestampHeader || !signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false;
  }
  const ts = Number(timestampHeader);
  if (!Number.isInteger(ts) || Math.abs(nowEpochSeconds - ts) > REPLAY_WINDOW_SECONDS) {
    return false;
  }

  const expectedHex = createHmac('sha256', secret).update(`${ts}.${request.method.toUpperCase()}.${request.path}.${rawBody}`).digest('hex');
  const providedHex = signatureHeader.slice('sha256='.length);
  if (providedHex.length !== expectedHex.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(providedHex, 'utf8'), Buffer.from(expectedHex, 'utf8'));
}

export function renderSiteCaddyConfig(input: SiteCaddyRenderInput): string {
  assertValidSiteId(input.siteId);
  const hosts: string[] = [];
  if (input.hostname) {
    assertSafeHostname(input.hostname);
    hosts.push(input.hostname);
  }
  if (input.customDomain) {
    assertSafeHostname(input.customDomain);
    hosts.push(input.customDomain);
  }
  if (hosts.length === 0) {
    return '# Released slot\n';
  }

  const publicDir = `${input.sitesRoot}/${input.siteId}/public`;
  if (!input.servingAllowed) {
    return `${hosts.join(', ')} {\n  tls {\n    on_demand\n  }\n  respond 503\n}\n`;
  }

  if (input.hasRelease === false) {
    return [
      `${hosts.join(', ')} {`,
      '  tls {',
      '    on_demand',
      '  }',
      '  rewrite * /hosting/site-placeholder?host={host}&{query}',
      '  reverse_proxy https://orqestria.com {',
      '    header_up Host {upstream_hostport}',
      '  }',
      '}',
      '',
    ].join('\n');
  }

  const lines: string[] = [
    `${hosts.join(', ')} {`,
    '  tls {',
    '    on_demand',
    '  }',
    `  root * ${publicDir}`,
    '  encode zstd gzip',
    '  header {',
    '    X-Content-Type-Options "nosniff"',
    '    X-Frame-Options "SAMEORIGIN"',
    '    Referrer-Policy "strict-origin-when-cross-origin"',
    '    -Server',
    '    -X-Powered-By',
    '  }',
    '  header Set-Cookie "(?i);\\s*domain\\s*=\\s*\\.?((apps\\.)?orqestria\\.com)" ""',
    '  @dotfiles path /.* */.*',
    '  respond @dotfiles 403',
  ];

  if (input.phpEnabled) {
    lines.push(`  php_fastcgi unix/${input.phpSocketDir}/${input.siteId}.sock {`);
    lines.push('    resolve_root_symlink');
    lines.push('  }');
  } else {
    lines.push('  @blocked_scripts path *.php *.php3 *.php4 *.php5 *.php7 *.php8 *.phtml *.phar *.phps *.inc *.cgi *.pl *.py *.sh');
    lines.push('  respond @blocked_scripts 403');
  }

  lines.push('  file_server');
  lines.push('}');
  return lines.join('\n') + '\n';
}

export function renderPhpFpmPoolConfig(input: PhpFpmPoolRenderInput): string {
  assertValidSiteId(input.siteId);
  if (!/^site_[a-z0-9_]{3,32}$/.test(input.linuxUser)) {
    throw new Error('Invalid Linux user identifier.');
  }
  const siteBase = `${input.sitesRoot}/${input.siteId}`;
  const publicDir = `${siteBase}/public`;
  const releasesDir = `${siteBase}/releases`;
  const dataDir = `${siteBase}/data`;
  const tmpDir = `${siteBase}/tmp`;

  return [
    `[${input.siteId}]`,
    `user = ${input.linuxUser}`,
    `group = ${input.linuxUser}`,
    `listen = ${input.phpSocketDir}/${input.siteId}.sock`,
    'listen.owner = caddy',
    'listen.group = caddy',
    'listen.mode = 0660',
    'pm = ondemand',
    'pm.max_children = 2',
    'pm.process_idle_timeout = 10s',
    'pm.max_requests = 200',
    'request_terminate_timeout = 10s',
    `env[ORQ_DATA_DIR] = ${dataDir}`,
    `env[TMPDIR] = ${tmpDir}`,
    // The host /tmp is shared by every slot, so each slot keeps uploads, sessions and temp files in its own 0700 folder.
    `php_admin_value[open_basedir] = ${publicDir}:${releasesDir}:${dataDir}:${tmpDir}`,
    `php_admin_value[upload_tmp_dir] = ${tmpDir}`,
    `php_admin_value[sys_temp_dir] = ${tmpDir}`,
    `php_admin_value[session.save_path] = ${tmpDir}`,
    'php_admin_value[memory_limit] = 64M',
    'php_admin_value[max_execution_time] = 10',
    'php_admin_value[post_max_size] = 8M',
    'php_admin_value[upload_max_filesize] = 8M',
    'php_admin_value[user_ini.filename] = ""',
    'php_admin_flag[opcache.revalidate_path] = on',
    'php_admin_value[opcache.revalidate_freq] = 0',
    'php_admin_value[realpath_cache_ttl] = 0',
    'php_admin_flag[allow_url_include] = off',
    'php_admin_flag[expose_php] = off',
    'php_admin_value[disable_functions] = exec,passthru,shell_exec,system,proc_open,popen,pcntl_exec,pcntl_fork,posix_kill,posix_mkfifo,posix_setpgid,posix_setsid,posix_setuid,dl,putenv,apache_setenv,symlink,link,chgrp,chown,chmod,mail,fsockopen,pfsockopen,stream_socket_server,stream_socket_client,mb_send_mail,opcache_get_status,opcache_get_configuration,opcache_reset,opcache_invalidate,opcache_compile_file,opcache_is_script_cached',
    '',
  ].join('\n');
}

export const DEFAULT_BACKUPS_DIR = '/var/backups/orqestria-sites/slots';

export interface SlotBackupSummary {
  id: string;
  createdAt: string;
  releaseVersion: number | null;
  bytes: number;
  hasData: boolean;
}

/**
 * Copies every slot's live release and data folder into `<backupsDir>/<siteId>/<YYYY-MM-DD>`
 * once a day (UTC) and keeps the newest `keepDays` copies per slot. A copy is written to a
 * temporary folder and renamed, so a half-written backup never shows up in the list.
 */
export function runDailySlotBackups(options: {
  slotsDir: string;
  backupsDir?: string;
  keepDays?: number;
  now?: Date;
}): { created: string[]; pruned: string[] } {
  const backupsDir = options.backupsDir ?? DEFAULT_BACKUPS_DIR;
  const keepDays = Math.max(1, Math.trunc(options.keepDays ?? DEFAULT_BACKUP_KEEP_DAYS));
  const now = options.now ?? new Date();
  const backupId = now.toISOString().slice(0, 10);
  const created: string[] = [];
  const pruned: string[] = [];

  mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  chmodSync(backupsDir, 0o700);
  if (!existsSync(options.slotsDir)) {
    return { created, pruned };
  }

  for (const siteId of readdirSync(options.slotsDir).sort()) {
    if (!SITE_ID_RE.test(siteId)) continue;
    const siteDir = join(options.slotsDir, siteId);
    const version = readActiveVersion(siteDir);
    const slotBackups = join(backupsDir, siteId);
    const target = join(slotBackups, backupId);

    if (version !== null && !existsSync(target)) {
      mkdirSync(slotBackups, { recursive: true, mode: 0o700 });
      const staging = join(slotBackups, `.staging-${backupId}-${process.pid}`);
      rmSync(staging, { recursive: true, force: true });
      try {
        cpSync(join(siteDir, 'releases', `v${version}`), join(staging, 'files'), { recursive: true });
        const dataDir = join(siteDir, 'data');
        const hasData = existsSync(dataDir) && readdirSync(dataDir).length > 0;
        if (hasData) {
          // The SQLite file and its WAL travel together with the rest of the data folder.
          cpSync(dataDir, join(staging, 'data'), { recursive: true });
        }
        const meta: SlotBackupSummary = {
          id: backupId,
          createdAt: now.toISOString(),
          releaseVersion: version,
          bytes: computeDirectoryBytes(staging),
          hasData,
        };
        writeFileSync(join(staging, 'meta.json'), JSON.stringify(meta), { mode: 0o600 });
        chmodSync(staging, 0o700);
        renameSync(staging, target);
        created.push(siteId);
      } catch (err) {
        rmSync(staging, { recursive: true, force: true });
        throw err;
      }
    }

    if (existsSync(slotBackups)) {
      const ids = readdirSync(slotBackups).filter((d) => BACKUP_ID_RE.test(d)).sort().reverse();
      for (const old of ids.slice(keepDays)) {
        rmSync(join(slotBackups, old), { recursive: true, force: true });
        pruned.push(`${siteId}/${old}`);
      }
    }
  }

  // A deleted slot's copies stay as the operator's recovery path and age out after keepDays.
  const cutoff = new Date(now.getTime() - keepDays * 86_400_000).toISOString().slice(0, 10);
  for (const siteId of readdirSync(backupsDir)) {
    if (!SITE_ID_RE.test(siteId) || existsSync(join(options.slotsDir, siteId))) continue;
    const slotBackups = join(backupsDir, siteId);
    for (const id of readdirSync(slotBackups).filter((d) => BACKUP_ID_RE.test(d) && d < cutoff)) {
      rmSync(join(slotBackups, id), { recursive: true, force: true });
      pruned.push(`${siteId}/${id}`);
    }
    if (readdirSync(slotBackups).length === 0) {
      rmSync(slotBackups, { recursive: true, force: true });
    }
  }

  return { created, pruned };
}

export function listSlotBackups(backupsDir: string, siteId: string): SlotBackupSummary[] {
  assertValidSiteId(siteId);
  const slotBackups = join(backupsDir, siteId);
  if (!existsSync(slotBackups)) return [];
  const out: SlotBackupSummary[] = [];
  for (const id of readdirSync(slotBackups).filter((d) => BACKUP_ID_RE.test(d)).sort().reverse()) {
    try {
      const meta = JSON.parse(readFileSync(join(slotBackups, id, 'meta.json'), 'utf8')) as Partial<SlotBackupSummary>;
      out.push({
        id,
        createdAt: String(meta.createdAt ?? ''),
        releaseVersion: typeof meta.releaseVersion === 'number' ? meta.releaseVersion : null,
        bytes: Number(meta.bytes ?? 0),
        hasData: Boolean(meta.hasData),
      });
    } catch {
      // A copy without readable metadata is not offered for restore.
    }
  }
  return out;
}

/**
 * A slot folder must let the web server (another user) pass through to `public/`, while `data/`
 * and `snapshots/` stay private. A recursive mkdir with mode 0700 used to create the slot folder
 * itself as 0700, so every site answered 403; this sets each level explicitly.
 */
function ensureSlotDirs(siteDir: string): void {
  mkdirSync(siteDir, { recursive: true, mode: 0o711 });
  chmodSync(siteDir, 0o711);
  for (const name of ['data', 'snapshots', 'tmp']) {
    const dir = join(siteDir, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  // Passable but not listable: each release folder below carries its own 0750 access.
  const releasesDir = join(siteDir, 'releases');
  mkdirSync(releasesDir, { recursive: true, mode: 0o711 });
  chmodSync(releasesDir, 0o711);
}

/**
 * Brings folders an older agent created to today's modes: the slot root and each slot are
 * passable but not listable, so one slot cannot enumerate the others.
 */
function repairSlotDirModes(slotsDir: string): void {
  chmodSync(slotsDir, 0o711);
  for (const entry of readdirSync(slotsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    chmodSync(join(slotsDir, entry.name), 0o711);
    if (existsSync(join(slotsDir, entry.name, 'releases'))) chmodSync(join(slotsDir, entry.name, 'releases'), 0o711);
  }
}

/** Rewrites every PHP slot's pool with today's template, so older slots also leave the shared /tmp. */
function refreshExistingPools(options: SitesAgentOptions, phpSocketDir: string): void {
  for (const entry of readdirSync(options.phpFpmPoolDir)) {
    const siteId = entry.replace(/\.conf$/, '');
    if (!entry.endsWith('.conf') || !SITE_ID_RE.test(siteId)) continue;
    const siteDir = join(options.slotsDir, siteId);
    if (!existsSync(siteDir)) continue;
    ensureSlotDirs(siteDir);
    writeFileSync(
      join(options.phpFpmPoolDir, entry),
      renderPhpFpmPoolConfig({ siteId, linuxUser: deriveLinuxSlotUser(siteId), sitesRoot: options.slotsDir, phpSocketDir }),
      'utf8',
    );
  }
}

export async function createSitesAgentServer(options: SitesAgentOptions): Promise<RunningSitesAgent> {
  mkdirSync(options.slotsDir, { recursive: true });
  mkdirSync(options.caddySitesDir, { recursive: true });
  mkdirSync(options.phpFpmPoolDir, { recursive: true });
  repairSlotDirModes(options.slotsDir);
  const phpSocketDir = options.phpSocketDir ?? '/run/php';
  refreshExistingPools(options, phpSocketDir);

  const server = createServer(async (req, res) => {
    try {
      await handleAgentRequest(req, res, options, phpSocketDir);
    } catch (err) {
      const msg = err instanceof SafeValidationError ? err.message : 'Agent error';
      const status = err instanceof SafeValidationError ? 422 : 500;
      sendJson(res, status, { ok: false, error: msg });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 9443, options.host ?? '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : (options.port ?? 9443);

  return {
    port: actualPort,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

class SafeValidationError extends Error {}

async function handleAgentRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: SitesAgentOptions,
  phpSocketDir: string,
): Promise<void> {
  const rawBody = await readRequestBody(req, 700 * 1024 * 1024);
  const tsHeader = typeof req.headers['x-sites-timestamp'] === 'string' ? req.headers['x-sites-timestamp'] : undefined;
  const sigHeader = typeof req.headers['x-sites-signature-v2'] === 'string' ? req.headers['x-sites-signature-v2'] : undefined;

  if (!verifyAgentSignature({ method: req.method ?? '', path: req.url ?? '/' }, rawBody, tsHeader, sigHeader, options.secret)) {
    sendJson(res, 401, { ok: false, error: 'invalid_signature' });
    return;
  }

  const url = new URL(req.url ?? '/', 'http://localhost');
  const deployMatch = /^\/v1\/sites\/(site_[0-9a-z]{26})\/deploy$/.exec(url.pathname);
  const rollbackMatch = /^\/v1\/sites\/(site_[0-9a-z]{26})\/rollback$/.exec(url.pathname);
  const syncMatch = /^\/v1\/sites\/(site_[0-9a-z]{26})\/sync$/.exec(url.pathname);
  const deleteMatch = /^\/v1\/sites\/(site_[0-9a-z]{26})$/.exec(url.pathname);
  const backupsMatch = /^\/v1\/sites\/(site_[0-9a-z]{26})\/backups$/.exec(url.pathname);
  const backupRestoreMatch = /^\/v1\/sites\/(site_[0-9a-z]{26})\/backups\/restore$/.exec(url.pathname);
  const backupsDir = options.backupsDir ?? DEFAULT_BACKUPS_DIR;

  if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/v1/status') {
    sendJson(res, 200, collectAgentStatus(options, backupsDir));
    return;
  }

  if (req.method === 'GET' && backupsMatch?.[1]) {
    sendJson(res, 200, { ok: true, backups: listSlotBackups(backupsDir, backupsMatch[1]) });
    return;
  }

  if (req.method === 'POST' && backupRestoreMatch?.[1]) {
    const siteId = backupRestoreMatch[1];
    const body = JSON.parse(rawBody) as {
      siteId: string;
      backupId: string;
      hostname: string | null;
      customDomain: string | null;
      phpEnabled: boolean;
      quotaBytes: number;
      newVersion: number;
      restoreData?: boolean;
      maxPreviousVersions?: number;
    };
    if (body.siteId !== siteId) {
      throw new SafeValidationError('site_id_mismatch');
    }
    const backupId = String(body.backupId ?? '');
    if (!BACKUP_ID_RE.test(backupId)) {
      throw new SafeValidationError('invalid_backup_id');
    }
    const backupDir = join(backupsDir, siteId, backupId);
    if (!existsSync(join(backupDir, 'files'))) {
      sendJson(res, 404, { ok: false, error: 'backup_not_found' });
      return;
    }

    const quotaBytes = Math.max(1024, Number(body.quotaBytes ?? 0));
    const newVersion = Math.max(1, Math.trunc(Number(body.newVersion ?? 0)));
    const maxPrevious = clampMaxPreviousVersions(body.maxPreviousVersions);
    const siteDir = join(options.slotsDir, siteId);
    const releasesDir = join(siteDir, 'releases');
    const snapshotsDir = join(siteDir, 'snapshots');
    const dataDir = join(siteDir, 'data');
    const newReleaseDir = join(releasesDir, `v${newVersion}`);
    if (readActiveVersion(siteDir) === newVersion) {
      throw new SafeValidationError('invalid_rollback_version');
    }

    ensureSlotDirs(siteDir);
    rmSync(newReleaseDir, { recursive: true, force: true });

    try {
      cpSync(join(backupDir, 'files'), newReleaseDir, { recursive: true });

      const restoreData = Boolean(body.restoreData) && existsSync(join(backupDir, 'data'));
      const releaseBytes = computeDirectoryBytes(newReleaseDir);
      const dataBytes = computeDirectoryBytes(restoreData ? join(backupDir, 'data') : dataDir);
      if (releaseBytes + dataBytes > quotaBytes) {
        throw new SafeValidationError('quota_exceeded');
      }

      const prevVersion = readActiveVersion(siteDir);
      if (prevVersion !== null) {
        snapshotSqliteData(dataDir, join(snapshotsDir, `v${prevVersion}`));
      }
      if (restoreData) {
        // Non-destructive recovery rule: the whole live data folder is kept before it is replaced.
        const preRestoreDir = join(snapshotsDir, 'pre-restore');
        rmSync(preRestoreDir, { recursive: true, force: true });
        cpSync(dataDir, preRestoreDir, { recursive: true });
        chmodSync(preRestoreDir, 0o700);
        for (const entry of readdirSync(dataDir)) {
          rmSync(join(dataDir, entry), { recursive: true, force: true });
        }
        cpSync(join(backupDir, 'data'), dataDir, { recursive: true });
        chmodSync(dataDir, 0o700);
      }

      await readyRelease(options, siteId, newReleaseDir, Boolean(body.phpEnabled));
      swapPublicSymlink(siteDir, newVersion);
      const retainedVersions = pruneGenerations(releasesDir, snapshotsDir, newVersion, maxPrevious);
      writeRuntimeConfigs(
        {
          siteId,
          hostname: body.hostname ?? null,
          customDomain: body.customDomain ?? null,
          phpEnabled: Boolean(body.phpEnabled),
          servingAllowed: true,
        },
        options,
        phpSocketDir,
      );
      await options.onConfigChanged?.(siteId);

      sendJson(res, 200, {
        ok: true,
        version: newVersion,
        restoredFromBackup: backupId,
        dataRestored: restoreData,
        totalUsedBytes: releaseBytes + dataBytes,
        retainedVersions,
      });
      return;
    } catch (err) {
      rmSync(newReleaseDir, { recursive: true, force: true });
      throw err;
    }
  }

  if (req.method === 'POST' && deployMatch?.[1]) {
    const siteId = deployMatch[1];
    const body = JSON.parse(rawBody) as {
      siteId: string;
      hostname: string | null;
      customDomain: string | null;
      phpEnabled: boolean;
      quotaBytes: number;
      version: number;
      archiveBase64: string;
      maxPreviousVersions?: number;
    };
    if (body.siteId !== siteId) {
      throw new SafeValidationError('site_id_mismatch');
    }

    const zipBuf = Buffer.from(String(body.archiveBase64 ?? ''), 'base64');
    const quotaBytes = Math.max(1024, Number(body.quotaBytes ?? 0));
    const version = Math.max(1, Math.trunc(Number(body.version ?? 1)));
    const maxPrevious = clampMaxPreviousVersions(body.maxPreviousVersions);

    const siteDir = join(options.slotsDir, siteId);
    const releasesDir = join(siteDir, 'releases');
    const snapshotsDir = join(siteDir, 'snapshots');
    const dataDir = join(siteDir, 'data');
    const releaseDir = join(releasesDir, `v${version}`);

    ensureSlotDirs(siteDir);

    const existingDataBytes = computeDirectoryBytes(dataDir);
    if (existingDataBytes >= quotaBytes) {
      throw new SafeValidationError('quota_exceeded');
    }

    rmSync(releaseDir, { recursive: true, force: true });
    mkdirSync(releaseDir, { recursive: true, mode: 0o750 });

    let extractedBytes = 0;
    try {
      extractedBytes = extractSafeZipBuffer(zipBuf, releaseDir, Boolean(body.phpEnabled), quotaBytes - existingDataBytes);
    } catch (err) {
      rmSync(releaseDir, { recursive: true, force: true });
      throw err;
    }

    const prevVersion = readActiveVersion(siteDir);
    let hasPrevDbSnapshot = false;
    if (prevVersion !== null && prevVersion !== version) {
      hasPrevDbSnapshot = snapshotSqliteData(dataDir, join(snapshotsDir, `v${prevVersion}`));
    }

    await readyRelease(options, siteId, releaseDir, Boolean(body.phpEnabled));
    swapPublicSymlink(siteDir, version);
    const retainedVersions = pruneGenerations(releasesDir, snapshotsDir, version, maxPrevious);

    writeRuntimeConfigs(
      {
        siteId,
        hostname: body.hostname ?? null,
        customDomain: body.customDomain ?? null,
        phpEnabled: Boolean(body.phpEnabled),
        servingAllowed: true,
      },
      options,
      phpSocketDir,
    );
    await options.onConfigChanged?.(siteId);

    sendJson(res, 200, {
      ok: true,
      version,
      totalUsedBytes: extractedBytes + existingDataBytes,
      previousVersionSnapshotted: hasPrevDbSnapshot ? prevVersion : null,
      retainedVersions,
    });
    return;
  }

  if (req.method === 'POST' && rollbackMatch?.[1]) {
    const siteId = rollbackMatch[1];
    const body = JSON.parse(rawBody) as {
      siteId: string;
      hostname: string | null;
      customDomain: string | null;
      phpEnabled: boolean;
      quotaBytes: number;
      targetVersion: number;
      newVersion: number;
      restoreDatabase?: boolean;
      archiveBase64?: string;
      maxPreviousVersions?: number;
    };
    if (body.siteId !== siteId) {
      throw new SafeValidationError('site_id_mismatch');
    }

    const quotaBytes = Math.max(1024, Number(body.quotaBytes ?? 0));
    const targetVersion = Math.max(1, Math.trunc(Number(body.targetVersion ?? 0)));
    const newVersion = Math.max(1, Math.trunc(Number(body.newVersion ?? 0)));
    if (targetVersion === newVersion) {
      throw new SafeValidationError('invalid_rollback_version');
    }
    const maxPrevious = clampMaxPreviousVersions(body.maxPreviousVersions);

    const siteDir = join(options.slotsDir, siteId);
    const releasesDir = join(siteDir, 'releases');
    const snapshotsDir = join(siteDir, 'snapshots');
    const dataDir = join(siteDir, 'data');
    const sourceReleaseDir = join(releasesDir, `v${targetVersion}`);
    const newReleaseDir = join(releasesDir, `v${newVersion}`);

    ensureSlotDirs(siteDir);

    const hasLocalRelease = existsSync(sourceReleaseDir);
    const fallbackBase64 = typeof body.archiveBase64 === 'string' ? body.archiveBase64.trim() : '';
    if (!hasLocalRelease && !fallbackBase64) {
      sendJson(res, 404, { ok: false, error: 'release_not_found' });
      return;
    }

    rmSync(newReleaseDir, { recursive: true, force: true });

    try {
      if (hasLocalRelease) {
        cpSync(sourceReleaseDir, newReleaseDir, { recursive: true });
      } else {
        mkdirSync(newReleaseDir, { recursive: true, mode: 0o750 });
        const zipBuf = Buffer.from(fallbackBase64, 'base64');
        extractSafeZipBuffer(zipBuf, newReleaseDir, Boolean(body.phpEnabled), quotaBytes);
      }

      const prevVersion = readActiveVersion(siteDir);
      if (prevVersion !== null && prevVersion !== newVersion) {
        snapshotSqliteData(dataDir, join(snapshotsDir, `v${prevVersion}`));
      }

      let databaseRestored = false;
      const targetSnapshotDir = join(snapshotsDir, `v${targetVersion}`);
      if (Boolean(body.restoreDatabase) && existsSync(join(targetSnapshotDir, 'app.sqlite'))) {
        // Non-destructive recovery rule: preserve live SQLite state before restoring snapshot
        snapshotSqliteData(dataDir, join(snapshotsDir, 'pre-rollback'));
        rmSync(join(dataDir, 'app.sqlite-shm'), { force: true });
        rmSync(join(dataDir, 'app.sqlite-wal'), { force: true });
        copyFileSync(join(targetSnapshotDir, 'app.sqlite'), join(dataDir, 'app.sqlite'));
        if (existsSync(join(targetSnapshotDir, 'app.sqlite-wal'))) {
          copyFileSync(join(targetSnapshotDir, 'app.sqlite-wal'), join(dataDir, 'app.sqlite-wal'));
        }
        databaseRestored = true;
      }

      const releaseBytes = computeDirectoryBytes(newReleaseDir);
      const liveDataBytes = computeDirectoryBytes(dataDir);
      if (releaseBytes + liveDataBytes > quotaBytes) {
        throw new SafeValidationError('quota_exceeded');
      }

      await readyRelease(options, siteId, newReleaseDir, Boolean(body.phpEnabled));
      swapPublicSymlink(siteDir, newVersion);
      // The restored release now lives on as newVersion. Keeping its old copy would take a
      // retention place and push out the oldest different version, so the copy is dropped.
      rmSync(sourceReleaseDir, { recursive: true, force: true });
      const retainedVersions = pruneGenerations(releasesDir, snapshotsDir, newVersion, maxPrevious);

      writeRuntimeConfigs(
        {
          siteId,
          hostname: body.hostname ?? null,
          customDomain: body.customDomain ?? null,
          phpEnabled: Boolean(body.phpEnabled),
          servingAllowed: true,
        },
        options,
        phpSocketDir,
      );
      await options.onConfigChanged?.(siteId);

      sendJson(res, 200, {
        ok: true,
        version: newVersion,
        restoredFromVersion: targetVersion,
        databaseRestored,
        totalUsedBytes: releaseBytes + liveDataBytes,
        retainedVersions,
      });
      return;
    } catch (err) {
      rmSync(newReleaseDir, { recursive: true, force: true });
      throw err;
    }
  }

  if (req.method === 'POST' && syncMatch?.[1]) {
    const siteId = syncMatch[1];
    const body = JSON.parse(rawBody) as {
      hostname: string | null;
      customDomain: string | null;
      phpEnabled: boolean;
      servingAllowed: boolean;
    };
    const siteDir = join(options.slotsDir, siteId);
    ensureSlotDirs(siteDir);

    writeRuntimeConfigs(
      {
        siteId,
        hostname: body.hostname ?? null,
        customDomain: body.customDomain ?? null,
        phpEnabled: Boolean(body.phpEnabled),
        servingAllowed: Boolean(body.servingAllowed),
      },
      options,
      phpSocketDir,
    );
    await options.onConfigChanged?.(siteId);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'DELETE' && deleteMatch?.[1]) {
    const siteId = deleteMatch[1];
    rmSync(join(options.slotsDir, siteId), { recursive: true, force: true });
    rmSync(join(options.caddySitesDir, `${siteId}.caddy`), { force: true });
    rmSync(join(options.phpFpmPoolDir, `${siteId}.conf`), { force: true });
    await options.onConfigChanged?.(siteId);
    sendJson(res, 200, { ok: true });
    return;
  }

  sendJson(res, 404, { ok: false, error: 'not_found' });
}

/**
 * Closes a release to everyone but its owner and group, whatever modes its source carried (an
 * older release or backup was written 0644), then lets the host grant the web server and slot user.
 */
async function readyRelease(options: SitesAgentOptions, siteId: string, releaseDir: string, phpEnabled: boolean): Promise<void> {
  restrictTreeModes(releaseDir);
  await options.onReleaseReady?.(siteId, releaseDir, phpEnabled);
}

function restrictTreeModes(dir: string): void {
  chmodSync(dir, 0o750);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) restrictTreeModes(full);
    else if (entry.isFile()) chmodSync(full, 0o640);
  }
}

function writeRuntimeConfigs(
  state: {
    siteId: string;
    hostname: string | null;
    customDomain: string | null;
    phpEnabled: boolean;
    servingAllowed: boolean;
  },
  options: SitesAgentOptions,
  phpSocketDir: string,
): void {
  const hasRelease = readActiveVersion(join(options.slotsDir, state.siteId)) !== null;
  const caddyText = renderSiteCaddyConfig({
    ...state,
    hasRelease,
    sitesRoot: options.slotsDir,
    phpSocketDir,
  });
  writeFileSync(join(options.caddySitesDir, `${state.siteId}.caddy`), caddyText, 'utf8');

  const poolPath = join(options.phpFpmPoolDir, `${state.siteId}.conf`);
  if (state.phpEnabled && state.servingAllowed && hasRelease) {
    const linuxUser = deriveLinuxSlotUser(state.siteId);
    const poolText = renderPhpFpmPoolConfig({
      siteId: state.siteId,
      linuxUser,
      sitesRoot: options.slotsDir,
      phpSocketDir,
    });
    writeFileSync(poolPath, poolText, 'utf8');
  } else if (existsSync(poolPath)) {
    rmSync(poolPath, { force: true });
  }
}

export function deriveLinuxSlotUser(siteId: string): string {
  assertValidSiteId(siteId);
  return `site_${siteId.slice(-12)}`;
}

/**
 * Pure-Node safe ZIP extractor reading Central Directory headers to enforce Unix mode checks,
 * path traversal bans, forbidden config bans, static-vs-PHP tier policy, and uncompressed byte limits.
 */
function extractSafeZipBuffer(
  zipBuf: Buffer,
  destDir: string,
  phpEnabled: boolean,
  maxBytes: number,
): number {
  let eocdOffset = -1;
  const minEocd = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minEocd; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new SafeValidationError('invalid_zip');
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const centralOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  if (totalEntries < 1 || totalEntries > 2000) {
    throw new SafeValidationError('invalid_entry_count');
  }

  let cursor = centralOffset;
  let totalWritten = 0;
  let fileCount = 0;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > zipBuf.length || zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new SafeValidationError('corrupt_central_directory');
    }

    const versionMadeBy = zipBuf.readUInt16LE(cursor + 4);
    const method = zipBuf.readUInt16LE(cursor + 10);
    const compressedSize = zipBuf.readUInt32LE(cursor + 20);
    const declaredUncompressed = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const externalAttr = zipBuf.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBuf.readUInt32LE(cursor + 42);

    const rawName = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    // Reject symlinks, FIFOs, sockets, block/char devices when created on Unix (versionMadeBy >>> 8 === 3)
    if ((versionMadeBy >>> 8) === 3) {
      const modeType = (externalAttr >>> 16) & 0o170000;
      if (modeType !== 0 && modeType !== 0o100000 && modeType !== 0o040000) {
        throw new SafeValidationError('unsafe_symlink_or_special_file');
      }
    }

    const cleanRel = validateZipEntryPath(rawName, phpEnabled);
    if (rawName.endsWith('/')) {
      continue;
    }

    if (declaredUncompressed > maxBytes || totalWritten + declaredUncompressed > maxBytes) {
      throw new SafeValidationError('quota_exceeded');
    }

    if (localHeaderOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new SafeValidationError('corrupt_local_header');
    }
    const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuf.length) {
      throw new SafeValidationError('truncated_zip_entry');
    }

    const slice = zipBuf.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (method === 0) {
      content = slice;
    } else if (method === 8) {
      content = inflateRawSync(slice, { maxOutputLength: maxBytes - totalWritten + 1 });
    } else {
      throw new SafeValidationError('unsupported_compression_method');
    }

    totalWritten += content.length;
    if (totalWritten > maxBytes) {
      throw new SafeValidationError('quota_exceeded');
    }

    const outPath = join(destDir, cleanRel);
    mkdirSync(dirname(outPath), { recursive: true, mode: 0o750 });
    writeFileSync(outPath, content, { mode: 0o640 });
    fileCount += 1;
  }

  if (fileCount === 0) {
    throw new SafeValidationError('empty_archive');
  }

  return totalWritten;
}

function validateZipEntryPath(rawName: string, phpEnabled: boolean): string {
  if (!rawName || rawName.length > 512 || /[\x00-\x1f\x7f]/.test(rawName)) {
    throw new SafeValidationError('unsafe_path');
  }
  if (rawName.includes('\\') || rawName.startsWith('/') || /^[A-Za-z]:/.test(rawName)) {
    throw new SafeValidationError('unsafe_path');
  }

  const trimmed = rawName.replace(/\/+$/, '');
  if (!trimmed) {
    return '';
  }

  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg === '.git' || seg === '.svn' || seg === '.hg') {
      throw new SafeValidationError('unsafe_path');
    }
  }

  if (!rawName.endsWith('/')) {
    const base = (segments[segments.length - 1] ?? '').toLowerCase();
    if (FORBIDDEN_FILENAMES.has(base)) {
      throw new SafeValidationError('forbidden_file');
    }
    const extParts = base.split('.').slice(1);
    for (const ext of extParts) {
      if (ALWAYS_BLOCKED_EXTENSIONS.has(ext)) {
        throw new SafeValidationError('forbidden_file');
      }
      if (!phpEnabled && SCRIPT_EXTENSIONS.has(ext)) {
        throw new SafeValidationError('php_plan_required');
      }
    }
  }

  return segments.join('/');
}

function computeDirectoryBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let sum = 0;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      sum += computeDirectoryBytes(full);
    } else if (st.isFile()) {
      sum += st.size;
    }
  }
  return sum;
}

function collectAgentStatus(options: SitesAgentOptions, backupsDir: string): Record<string, unknown> {
  mkdirSync(options.slotsDir, { recursive: true, mode: 0o711 });
  const fsStats = statfsSync(options.slotsDir);
  const blockSize = Number(fsStats.bsize);
  const totalBytes = Math.max(0, Number(fsStats.blocks) * blockSize);
  const freeBytes = Math.max(0, Number(fsStats.bfree) * blockSize);
  const availableBytes = Math.max(0, Number(fsStats.bavail) * blockSize);
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const usedPercent = totalBytes > 0 ? Math.min(100, Math.round((usedBytes * 100) / totalBytes)) : 0;

  const slots: Array<Record<string, unknown>> = [];
  let totalLiveUsedBytes = 0;
  let totalDiskFootprintBytes = 0;

  if (existsSync(options.slotsDir)) {
    for (const entry of readdirSync(options.slotsDir).sort()) {
      if (!SITE_ID_RE.test(entry)) continue;
      const siteDir = join(options.slotsDir, entry);
      if (!lstatSync(siteDir).isDirectory()) continue;

      const activeVersion = readActiveVersion(siteDir);
      const activeReleaseBytes =
        activeVersion !== null ? computeDirectoryBytes(join(siteDir, 'releases', `v${activeVersion}`)) : 0;
      const dataBytes = computeDirectoryBytes(join(siteDir, 'data'));
      const liveUsedBytes = activeReleaseBytes + dataBytes;
      const diskFootprintBytes = computeDirectoryBytes(siteDir);

      totalLiveUsedBytes += liveUsedBytes;
      totalDiskFootprintBytes += diskFootprintBytes;

      slots.push({
        siteId: entry,
        activeVersion,
        liveUsedBytes,
        dataBytes,
        diskFootprintBytes,
        caddyConfigPresent: existsSync(join(options.caddySitesDir, `${entry}.caddy`)),
        phpPoolPresent: existsSync(join(options.phpFpmPoolDir, `${entry}.conf`)),
      });
    }
  }

  let backupBytes = 0;
  let backupSlotCount = 0;
  if (existsSync(backupsDir)) {
    for (const entry of readdirSync(backupsDir)) {
      if (!SITE_ID_RE.test(entry)) continue;
      const slotBackupDir = join(backupsDir, entry);
      if (!lstatSync(slotBackupDir).isDirectory()) continue;
      const bytes = computeDirectoryBytes(slotBackupDir);
      if (bytes > 0) {
        backupSlotCount += 1;
        backupBytes += bytes;
      }
    }
  }

  return {
    ok: true,
    disk: {
      totalBytes,
      freeBytes,
      availableBytes,
      usedBytes,
      usedPercent,
    },
    backups: {
      slotCount: backupSlotCount,
      bytes: backupBytes,
    },
    totals: {
      slotCount: slots.length,
      liveUsedBytes: totalLiveUsedBytes,
      diskFootprintBytes: totalDiskFootprintBytes,
    },
    slots,
  };
}

function assertValidSiteId(siteId: string): void {
  if (!SITE_ID_RE.test(siteId)) {
    throw new SafeValidationError('invalid_site_id');
  }
}

function assertSafeHostname(host: string): void {
  if (!SAFE_HOSTNAME_RE.test(host) || host.length > 253) {
    throw new SafeValidationError('invalid_hostname');
  }
}

async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let len = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    len += buf.length;
    if (len > maxBytes) {
      throw new SafeValidationError('payload_too_large');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function clampMaxPreviousVersions(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_MAX_PREVIOUS_VERSIONS;
  }
  return Math.max(0, Math.min(10, Math.trunc(raw)));
}

function readActiveVersion(siteDir: string): number | null {
  const pubPath = join(siteDir, 'public');
  try {
    if (!lstatSync(pubPath).isSymbolicLink()) {
      return null;
    }
    const target = readlinkSync(pubPath);
    const match = /(?:^|[/\\])v(\d+)$/.exec(target);
    return match?.[1] ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function swapPublicSymlink(siteDir: string, version: number): void {
  const tmpLink = join(siteDir, `.public_swap_${version}_${process.pid}`);
  try {
    unlinkSync(tmpLink);
  } catch {
    // ignore
  }
  symlinkSync(join('releases', `v${version}`), tmpLink);
  renameSync(tmpLink, join(siteDir, 'public'));
}

function snapshotSqliteData(dataDir: string, snapshotDir: string): boolean {
  const mainDb = join(dataDir, 'app.sqlite');
  if (!existsSync(mainDb)) {
    return false;
  }
  rmSync(snapshotDir, { recursive: true, force: true });
  mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
  copyFileSync(mainDb, join(snapshotDir, 'app.sqlite'));
  const walFile = join(dataDir, 'app.sqlite-wal');
  if (existsSync(walFile)) {
    copyFileSync(walFile, join(snapshotDir, 'app.sqlite-wal'));
  }
  return true;
}

function pruneGenerations(
  releasesDir: string,
  snapshotsDir: string,
  activeVersion: number,
  maxPrevious: number,
): number[] {
  const allVersions: number[] = [];
  if (existsSync(releasesDir)) {
    for (const entry of readdirSync(releasesDir)) {
      const m = /^v(\d+)$/.exec(entry);
      if (m?.[1]) {
        allVersions.push(Number(m[1]));
      }
    }
  }

  const othersDesc = allVersions
    .filter((v) => v !== activeVersion)
    .sort((a, b) => b - a);
  const keepSet = new Set<number>([activeVersion, ...othersDesc.slice(0, maxPrevious)]);

  if (existsSync(releasesDir)) {
    for (const entry of readdirSync(releasesDir)) {
      const m = /^v(\d+)$/.exec(entry);
      if (!m?.[1] || !keepSet.has(Number(m[1]))) {
        rmSync(join(releasesDir, entry), { recursive: true, force: true });
      }
    }
  }

  if (existsSync(snapshotsDir)) {
    for (const entry of readdirSync(snapshotsDir)) {
      if (entry === 'pre-rollback' || entry === 'pre-restore') {
        continue;
      }
      const m = /^v(\d+)$/.exec(entry);
      if (!m?.[1] || !keepSet.has(Number(m[1]))) {
        rmSync(join(snapshotsDir, entry), { recursive: true, force: true });
      }
    }
  }

  return Array.from(keepSet).sort((a, b) => b - a);
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}
