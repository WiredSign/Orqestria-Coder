/** Curated setup recipes. Reading them never installs software or starts an MCP server. */
import { createHash } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { runProcess, whichBinary, type McpServerSpec, type ProviderId } from '@orqestria/providers';
import { m } from '@orqestria/i18n';
import { DomainError } from './errors.ts';
import { CLOUDFLARE_DOCS, CLOUDFLARE_URL } from './cloudflare.ts';

export type McpPresetId = 'unity' | 'unity-coplay' | 'blender' | 'figma' | 'sentry' | 'github' | 'supabase' | 'cloudflare';
export type UnitySetupStatus = 'not_unity' | 'unsupported' | 'unreadable' | 'cli_missing' | 'pipeline_missing' | 'available';
export interface McpPreset {
  id: McpPresetId; name: string; docsUrl: string; providers: ProviderId[]; spec: McpServerSpec | null;
}
export interface McpPresetView {
  projectPath: string;
  unity: { version: string | null; pipeline: boolean | null; cli: boolean; status: UnitySetupStatus };
  presets: McpPreset[];
}
type Deps = { findBinary?: typeof whichBinary };
const MAX_METADATA = 128 * 1024;
const ALL: ProviderId[] = ['claude-code', 'codex', 'antigravity'];
const SUPABASE_REF = /^[a-z0-9]{20}$/;
const SUPABASE_DIAGNOSTICS = ['database', 'debugging', 'docs'];

/** Public connection recipe only: no credentials, network calls or database changes. */
export function prepareSupabaseMcp(projectRef: string): McpServerSpec {
  const ref = projectRef.trim();
  if (!SUPABASE_REF.test(ref)) throw new DomainError('validation_error', m.srv_mcp_supabase_ref_invalid());
  const params = new URLSearchParams({ project_ref: ref, read_only: 'true', features: SUPABASE_DIAGNOSTICS.join(',') });
  return { name: `supabase-${ref}`, kind: 'remote', url: `https://mcp.supabase.com/mcp?${params}`, claudeScope: 'local' };
}

/** The only query-bearing proposal we allow: a hosted Supabase project's read-only diagnostics. */
export function isSupabaseDiagnosticUrl(value: string): boolean {
  if (/[\s\\#]/.test(value)) return false;
  try {
    const url = new URL(value);
    if (url.origin !== 'https://mcp.supabase.com' || url.pathname !== '/mcp' || url.username || url.password) return false;
    const keys = [...url.searchParams.keys()];
    if (keys.length !== 3 || new Set(keys).size !== 3 || !keys.every(key => ['project_ref', 'read_only', 'features'].includes(key))) return false;
    const features = (url.searchParams.get('features') ?? '').split(',');
    return SUPABASE_REF.test(url.searchParams.get('project_ref') ?? '') && url.searchParams.get('read_only') === 'true'
      && features.length > 0 && new Set(features).size === features.length && features.every(feature => SUPABASE_DIAGNOSTICS.includes(feature));
  } catch { return false; }
}

/** Fixed metadata paths only, bounded reads, and no following project symlinks outside the root. */
async function metadata(root: string, path: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const target = await realpath(join(root, path));
    const rel = relative(root, target);
    if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) throw new Error();
    handle = await open(target, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_METADATA) throw new Error();
    const buffer = Buffer.alloc(MAX_METADATA + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_METADATA) throw new Error();
    return buffer.toString('utf8', 0, bytesRead);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  } finally { await handle?.close(); }
}

export async function inspectMcpPresets(projectPath: string, deps: Deps = {}): Promise<McpPresetView> {
  const root = await realpath(projectPath);
  const findBinary = deps.findBinary ?? whichBinary;
  const [cli, uvx, github] = await Promise.all([findBinary('unity'), findBinary('uvx'), findBinary('github-mcp-server')]);
  const unity: McpPresetView['unity'] = { version: null, pipeline: null, cli: Boolean(cli), status: 'not_unity' };
  try {
    const versionFile = await metadata(root, 'ProjectSettings/ProjectVersion.txt');
    if (versionFile !== null) {
      const version = /^m_EditorVersion:\s*(\d+\.\d+\.\d+[a-z]\d+)\s*$/m.exec(versionFile)?.[1];
      if (!version) throw new Error();
      unity.version = version;
      const manifest = await metadata(root, 'Packages/manifest.json');
      const parsed: unknown = manifest === null ? {} : JSON.parse(manifest);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      const dependencies = (parsed as { dependencies?: unknown }).dependencies;
      if (dependencies !== undefined && (dependencies === null || typeof dependencies !== 'object' || Array.isArray(dependencies))) throw new Error();
      const pipeline = (dependencies as Record<string, unknown> | undefined)?.['com.unity.pipeline'];
      unity.pipeline = typeof pipeline === 'string' && pipeline.trim().length > 0;
      unity.status = Number(version.split('.')[0]) < 6000 ? 'unsupported' : !cli ? 'cli_missing' : !unity.pipeline ? 'pipeline_missing' : 'available';
    }
  } catch { unity.status = 'unreadable'; }
  const suffix = createHash('sha256').update(root).digest('hex').slice(0, 12);
  const remote = (name: string, url: string): McpServerSpec => ({ name, kind: 'remote', url, claudeScope: 'local' });
  return {
    projectPath: root, unity,
    presets: [
      { id: 'unity', name: 'Unity', docsUrl: 'https://docs.unity.com/en-us/unity-cli', providers: ALL,
        spec: unity.status === 'available' ? { name: `unity-${suffix}`, kind: 'local', command: 'unity', args: ['mcp', '--project-path', root].map(value => ({ value })), claudeScope: 'local' } : null },
      { id: 'unity-coplay', name: 'MCP for Unity (Coplay)', docsUrl: 'https://github.com/CoplayDev/unity-mcp/releases/tag/v10.3.0', providers: ALL,
        spec: remote(`unity-coplay-${suffix}`, 'http://localhost:8080/mcp') },
      { id: 'blender', name: 'MCP for Blender', docsUrl: 'https://github.com/ahujasid/mcp-for-blender', providers: ALL,
        spec: uvx ? { name: 'blender', kind: 'local', command: 'uvx', args: [{ value: 'mcp-for-blender==2.2.6' }], claudeScope: 'local' } : null },
      { id: 'figma', name: 'Figma', docsUrl: 'https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/', providers: ['claude-code', 'codex'],
        spec: remote('figma', 'https://mcp.figma.com/mcp') },
      { id: 'sentry', name: 'Sentry', docsUrl: 'https://mcp.sentry.dev/', providers: ALL,
        spec: remote('sentry', 'https://mcp.sentry.dev/mcp') },
      { id: 'github', name: 'GitHub', docsUrl: 'https://github.com/github/github-mcp-server/releases/tag/v2.0.3', providers: ALL,
        spec: github ? { name: 'github', kind: 'local', command: 'github-mcp-server', args: [{ value: 'stdio' }], claudeScope: 'local' } : null },
      { id: 'supabase', name: 'Supabase', docsUrl: 'https://supabase.com/docs/guides/ai-tools/mcp', providers: ['claude-code', 'codex'], spec: null },
      { id: 'cloudflare', name: 'Cloudflare', docsUrl: CLOUDFLARE_DOCS, providers: ['claude-code', 'codex'],
        spec: remote(`orqestria-cloudflare-${suffix}`, CLOUDFLARE_URL) },
    ],
  };
}

export type UnityEditorCheck = { status: 'editor_detected' | 'not_running' | 'unavailable' | 'failed' };
/** Explicit read-only probe. An Editor listing is not proof that a scene, test or build succeeded. */
export async function checkUnityEditor(projectPath: string, deps: Deps & { run?: typeof runProcess } = {}): Promise<UnityEditorCheck> {
  const view = await inspectMcpPresets(projectPath, deps);
  if (view.unity.status !== 'available') return { status: 'unavailable' };
  try {
    const result = await (deps.run ?? runProcess)('unity', ['status', '--format', 'json', '--project-path', view.projectPath], {
      cwd: view.projectPath, timeoutMs: 10_000, maxBytes: MAX_METADATA,
      env: { ...process.env, UNITY_NO_UPDATE_CHECK: '1', UNITY_NO_BANNER: '1', UNITY_NON_INTERACTIVE: '1' },
    });
    if (result.exitCode !== 0 || result.timedOut || result.cancelled || result.truncated) return { status: 'failed' };
    const body = JSON.parse(result.stdout);
    if (body?.success !== true || !Array.isArray(body?.data?.items)) return { status: 'failed' };
    if (!body.data.items.every((item: unknown) => item !== null && typeof item === 'object' && typeof (item as { projectPath?: unknown }).projectPath === 'string')) return { status: 'failed' };
    const match = body.data.items.some((item: { projectPath: string }) => isAbsolute(item.projectPath) && resolve(item.projectPath) === view.projectPath);
    return { status: match ? 'editor_detected' : 'not_running' };
  } catch { return { status: 'failed' }; }
}
