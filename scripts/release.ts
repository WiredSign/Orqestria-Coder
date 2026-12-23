/**
 * Makes a release from a fresh clone of GitHub's main, never from this checkout (Mac app design,
 * "Making a release"): release/orqestria-<version>.tar.gz plus a .sha256 file.
 *
 * The version is MAJOR.MINOR from package.json and the clone's commit count; the runtime ships as one
 * minified bundle (scripts/bundle.ts) with nothing to install. Install:
 *   tar -xzf orqestria-<version>.tar.gz && cd orqestria-<version>
 *   node bin/orqestria.mjs doctor && node bin/orqestria.mjs start
 *
 * Also written: release/sourcemaps/<version>/ (kept, never shipped) and release/<version>/commits.txt,
 * the commits since the release orqestria.com offers now, to draft the release notes from.
 *
 * --mac also builds the Mac app around the same runtime (packages/mac/scripts/build.ts), which
 * scripts/publish.ts then publishes with the notes: release/<version>/Orqestria-<version>.dmg, signed
 * with the company's Developer ID and notarized, when this Mac's keychain holds it
 * (packages/mac/scripts/signing.ts), otherwise the unsigned Orqestria-<version>-test.dmg.
 *
 * --windows builds the two Windows installers (packages/mac/scripts/buildWindows.ts), --linux the two
 * Linux AppImages (packages/mac/scripts/buildLinux.ts) with release/<version>/linux-manifest.json.
 *
 * --from-head clones this checkout at its HEAD instead, to try a branch before it lands; such a
 * release is for checking only and is never published.
 *
 * --verify extracts the tarball under .scratch, runs `version` and `doctor`, starts the runtime on a
 * free port and checks the health endpoint, the app page, the version it reports and, through a
 * throwaway project, that the shipped skills and templates load; then that no TypeScript, source maps or product documents shipped.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { m } from '@orqestria/i18n';
import { printAutonomy } from './autonomy.ts';
import { bundleRuntime, RELEASE_NOTICES } from './bundle.ts';
import { prepareSource } from './correspondingSource.ts';
import { thirdPartyNotices } from './thirdPartyNotices.ts';
import { addLinuxSandbox } from './linuxSandbox.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LATEST_URL = 'https://orqestria.com/updates/latest.json';
/** Sentences from the source's doc comments: none may survive in the bundle. */
const COMMENT_SAMPLES = ['Starts the Orqestria runtime on 127.0.0.1.', 'Looks for a newer Orqestria on orqestria.com'];

const run = (cmd: string, args: string[], cwd = ROOT, env: NodeJS.ProcessEnv = process.env) => execFileSync(cmd, args, { cwd, env, stdio: 'inherit' });
const read = (cmd: string, args: string[], cwd = ROOT) => execFileSync(cmd, args, { cwd, encoding: 'utf8' }).trim();

const stamp = new Date().toISOString().replace(/[-:.]/g, '');
const work = join(ROOT, '.scratch', `release-${stamp}`);
const fromHead = process.argv.includes('--from-head');
const source = fromHead ? ROOT : read('git', ['remote', 'get-url', 'origin']);
const branch = fromHead ? read('git', ['rev-parse', '--abbrev-ref', 'HEAD']) : 'main';

console.log(`Cloning ${source} (${branch}) into ${work}`);
run('git', ['clone', '--quiet', '--branch', branch, source, work]);
try {
  if (!fromHead && read('git', ['rev-parse', 'HEAD'], work) !== read('git', ['rev-parse', 'origin/main'], work)) throw new Error('the clone is not at origin/main');
  run('npm', ['ci', '--no-audit', '--no-fund'], work);
  // Hosted services and signed status checks need a trusted issuer.
  // (licence keys design). A --from-head build is for checking only and may lack one.
  const trusted = (await import(pathToFileURL(join(work, 'packages', 'server', 'src', 'licence', 'trusted.ts')).href) as { TRUSTED_KEYS: unknown[] }).TRUSTED_KEYS;
  if (!fromHead && !trusted.length) throw new Error('no licence key issuer is trusted (packages/server/src/licence/trusted.ts); run npm run licence -- init and add its line');
  run('npm', ['run', 'build', '-w', '@orqestria/ui'], work);
  // The phone app the desktop serves on its own hostname (packages/server/src/remote/phone).
  run('npm', ['run', 'build:phone', '-w', '@orqestria/remote-ui'], work);

  const declared = (JSON.parse(readFileSync(join(work, 'package.json'), 'utf8')) as { version: string }).version;
  const [major, minor] = declared.split('.');
  const version = `${major}.${minor}.${read('git', ['rev-list', '--count', 'HEAD'], work)}`;
  const commit = read('git', ['rev-parse', '--short=7', 'HEAD'], work);
  // The release's day, stamped into the runtime and kept for publishing (scripts/publish.ts).
  const built = new Date().toISOString().slice(0, 10);
  const name = `orqestria-${version}`;
  const out = join(ROOT, 'release');
  const stage = join(out, name);
  console.log(`Building ${name} (${commit})`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(join(stage, 'bin'), { recursive: true });

  await bundleRuntime({ repo: work, outDir: join(stage, 'runtime'), sourcemapDir: join(out, 'sourcemaps', version), version: { version, commit, date: built } });
  // The agent sandbox launcher for Linux, built ahead: the Windows app's WSL distribution has no compiler (scripts/linuxSandbox.ts).
  await addLinuxSandbox(join(stage, 'runtime'), work);
  cpSync(join(work, 'bin', 'orqestria.mjs'), join(stage, 'bin', 'orqestria.mjs'));
  // ai-dev-spec/ is not shipped (product documents no code reads), so no line may point at it.
  const readme = readFileSync(join(work, 'README.md'), 'utf8').split('\n').filter((line) => !line.includes('ai-dev-spec/')).join('\n');
  writeFileSync(join(stage, 'README.md'), readme);
  cpSync(join(work, 'img', 'readme'), join(stage, 'img', 'readme'), { recursive: true });
  for (const notice of [...RELEASE_NOTICES, 'THIRD-PARTY-NOTICES.txt']) cpSync(join(stage, 'runtime', notice), join(stage, notice));
  writeFileSync(join(stage, 'package.json'), `${JSON.stringify({ name: 'orqestria', version, private: true, type: 'module', bin: { orqestria: 'bin/orqestria.mjs' }, engines: { node: '>=24' } }, null, 2)}\n`);

  const tarball = join(out, `${name}.tar.gz`);
  rmSync(tarball, { force: true });
  run('tar', ['-czf', tarball, '-C', out, name]);
  const sha = createHash('sha256').update(readFileSync(tarball)).digest('hex');
  writeFileSync(`${tarball}.sha256`, `${sha}  ${name}.tar.gz\n`);

  const previous = await fetch(LATEST_URL, { cache: 'no-store' })
    .then(async (res) => (res.ok ? ((await res.json()) as { commit?: string }).commit ?? null : null))
    .catch(() => null);
  let known = false;
  try {
    if (previous !== null) known = execFileSync('git', ['cat-file', '-e', `${previous}^{commit}`], { cwd: work, stdio: 'ignore' }) !== undefined;
  } catch {
    // The release orqestria.com offers is not in this history: list everything.
  }
  const commits = read('git', ['log', '--format=%h %s', ...(known ? [`${previous}..HEAD`] : ['HEAD'])], work);
  mkdirSync(join(out, version), { recursive: true });
  writeFileSync(join(out, version, 'commits.txt'), `${commits}\n`);
  prepareSource(work, join(out, version), version, commit);
  // scripts/publish.ts publishes only what was built from origin/main.
  writeFileSync(join(out, version, 'source.json'), `${JSON.stringify({ source: fromHead ? 'head' : 'origin/main', commit, date: built })}\n`);
  console.log(`\n${tarball}\nsha256 ${sha}\nversion ${version} (${commit})\ncommits for the notes: ${join(out, version, 'commits.txt')}`);

  if (process.argv.includes('--verify')) {
    await verify({ tarball, name, version, commit });
    // How the last weeks' real work went on this machine, before anyone publishes; a machine without one has nothing to show.
    try { printAutonomy(join(homedir(), '.orqestria')); } catch (error) { console.log(`No autonomy numbers: ${(error as Error).message}`); }
  }
  // The Mac app around the same runtime, built by the clone's own builder (packages/mac/scripts/build.ts),
  // so the dmg is made the way that commit says; the Node it downloads stays in this checkout's .scratch.
  if (process.argv.includes('--mac')) {
    const builder = pathToFileURL(join(work, 'packages', 'mac', 'scripts', 'build.ts')).href;
    const { buildDmg } = (await import(builder)) as typeof import('../packages/mac/scripts/build.ts');
    console.log(`\n${await buildDmg({ version, commit, runtimeDir: join(stage, 'runtime'), out: join(out, version), repo: work, scratch: join(ROOT, '.scratch') })}`);
  }
  if (process.argv.includes('--windows')) {
    const winBuilder = pathToFileURL(join(work, 'packages', 'mac', 'scripts', 'buildWindows.ts')).href;
    const { buildWindowsRelease } = (await import(winBuilder)) as typeof import('../packages/mac/scripts/buildWindows.ts');
    const builtWin = await buildWindowsRelease({
      version,
      commit,
      runtimeDir: join(stage, 'runtime'),
      runtimeArchivePath: tarball,
      out: join(out, version),
      repo: work,
      scratch: join(ROOT, '.scratch'),
    });
    console.log(`\n${builtWin.x64Installer}\n${builtWin.arm64Installer}\n${builtWin.manifestPath}`);
  }
  // The Linux app: one AppImage per processor around the same runtime, built here on the Mac (packages/mac/scripts/buildLinux.ts).
  if (process.argv.includes('--linux')) {
    const linuxBuilder = pathToFileURL(join(work, 'packages', 'mac', 'scripts', 'buildLinux.ts')).href;
    const { buildLinuxRelease } = (await import(linuxBuilder)) as typeof import('../packages/mac/scripts/buildLinux.ts');
    const builtLinux = await buildLinuxRelease({ version, commit, runtimeDir: join(stage, 'runtime'), out: join(out, version), repo: work, scratch: join(ROOT, '.scratch') });
    console.log(`\n${builtLinux.x64}\n${builtLinux.arm64}\n${builtLinux.manifestPath}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

async function verify(o: { tarball: string; name: string; version: string; commit: string }): Promise<void> {
  const check = join(ROOT, '.scratch', `release-check-${Date.now()}`);
  mkdirSync(check, { recursive: true });
  run('tar', ['-xzf', o.tarball, '-C', check]);
  const dir = join(check, o.name);
  for (const notice of [...RELEASE_NOTICES, 'THIRD-PARTY-NOTICES.txt']) {
    const source = notice === 'THIRD-PARTY-NOTICES.txt' ? Buffer.from(thirdPartyNotices(work)) : readFileSync(join(work, notice));
    for (const folder of [dir, join(dir, 'runtime')]) {
      if (!readFileSync(join(folder, notice)).equals(source)) throw new Error(`Release notice differs from source: ${notice}`);
    }
  }
  // Never the real ~/.orqestria, and never orqestria.com: its own data folder, port and update address.
  const home = join(check, 'home');
  const env = { ...process.env, ORQESTRIA_HOME: home, ORQESTRIA_PORT: '0', ORQESTRIA_UPDATE_URL: 'http://127.0.0.1:9/latest.json' };
  const printed = read('node', ['bin/orqestria.mjs', 'version'], dir);
  if (!printed.startsWith(`Orqestria ${o.version} (${o.commit})`)) throw new Error(`version printed "${printed}", expected Orqestria ${o.version} (${o.commit})`);
  run('node', ['bin/orqestria.mjs', 'doctor', '--skip-providers'], dir, env);
  const port = await new Promise<number>((done) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => done(p));
    });
  });
  const child = spawn('node', ['bin/orqestria.mjs', 'start', '--port', String(port), '--scripted'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    let healthy = false;
    for (let i = 0; i < 40 && !healthy; i++) {
      await new Promise((r) => setTimeout(r, 250));
      healthy = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false);
    }
    if (!healthy) throw new Error('the released runtime did not become healthy');
    const page = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
    if (!page.includes('Orqestria')) throw new Error('the released runtime did not serve the app page');
    const token = readFileSync(join(home, 'token'), 'utf8').trim();
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
      return res.json();
    };
    const system = await api('GET', '/api/system') as { version: string };
    if (system.version !== o.version) throw new Error(`the released runtime reports ${system.version}, expected ${o.version}`);
    // Shipped skills and templates: register a throwaway repository and read its skill templates.
    const repo = join(check, 'repo');
    mkdirSync(repo);
    run('git', ['init', '-q', '-b', 'main'], repo);
    run('git', ['-c', 'user.name=Orqestria', '-c', 'user.email=release@orqestria.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], repo);
    // Discovery also runs at startup; running it here waits for it.
    await api('POST', '/api/skills/discover');
    const project = await api('POST', '/api/projects', { repoPath: repo }) as { id: string };
    const { templates } = await api('GET', `/api/projects/${project.id}/skills`) as { templates: Array<{ id: string; skills: Array<{ skillId: string | null }> }> };
    const shipped = templates.filter((t) => t.skills.some((s) => s.skillId));
    if (!shipped.length) throw new Error(`the released runtime has no shipped skill templates (${templates.length} templates, none with a shipped skill)`);

    // No TypeScript or source maps outside third-party modules, no product
    // documents, and none of the source's doc comments in the bundle.
    const shippedFiles = walk(dir).filter((file) => !file.includes(`${join('runtime', 'node_modules')}`));
    const readable = shippedFiles.filter((file) => file.endsWith('.ts') || file.endsWith('.map') || file.includes('ai-dev-spec'));
    if (readable.length) throw new Error(`readable source shipped: ${readable.slice(0, 5).join(', ')}`);
    const bundle = readdirSync(join(dir, 'runtime')).filter((f) => f.endsWith('.mjs')).map((f) => readFileSync(join(dir, 'runtime', f), 'utf8')).join('\n');
    const comment = COMMENT_SAMPLES.find((sentence) => bundle.includes(sentence));
    if (comment) throw new Error(`a source comment shipped: "${comment}"`);
    console.log(`\nVerified: ${o.name} (${o.commit}) runs from the tarball with nothing installed, doctor passed, runtime healthy on port ${port}, app page served, version reported, ${templates.length} skill templates loaded with their shipped skills, no TypeScript, source maps or product documents shipped.`);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
    // Verification can create a real database. Keep it for recovery, on success and failure.
    console.log(m.srv_core_release_verification_data_preserved({ path: home }));
  }
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

