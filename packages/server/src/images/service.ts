/**
 * Built-in Images: agents make pictures through the person's ChatGPT plan, with a tool of Orqestria's
 * own MCP server (`orqestria_images`). This service keeps what the person decides, says whether
 * Codex can make pictures now, and makes and keeps them for a run.
 *
 * - The person's choice is one boolean in the settings store, `images.enabled`, on by default.
 *   `images.changed` says what they chose, nothing else.
 * - The pictures come from Codex's built-in image tool (engine.ts), which needs Codex installed and
 *   signed in with a ChatGPT account, never an API key. `ImagesState` names what is missing, and the
 *   Images page shows it.
 * - Two ways to read it: view() asks for a probe (providers.get(), cached for its own 60 s), while
 *   availableFor() only reads what the last probe found, so starting a run never waits for one.
 * - A run reaches the tool with a token of its own (mint), which names what the run is for: its
 *   owner (a work item, or a Hub reply), its project, its agent, its working folder and whether it
 *   may write. A token reaches nothing else, and the run's end releases it. The tool itself is the
 *   MCP server of mcpServer.ts, at mcpUrl() on the server's own port; runAccess() gives a run the
 *   server with its token, as Claude Code and Codex take it, or as the bridge Orqestria set up in
 *   Antigravity reads it (agy.ts, agyBridge.ts; McpService adds it to the run), and a
 *   folder of its own its CLI may read from the start: Claude Code reads only the folders it was
 *   given when it started, and a new picture's attachment folder is made later. Each picture the
 *   run makes appears there under a second name, and the run's end removes the folder.
 * - Every picture is an ordinary attachment of its owner, so the person finds it beside the task or
 *   under the reply whatever the agent says; `generated_images` marks it as made, by whom and from
 *   which prompt, and `images.generated` tells the pages. A full work item refuses, never drops one.
 * - A run takes references only from its owner's files and its working folder, and only a writing
 *   run saves a picture into its folder (save), never anywhere outside it.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { m, verbatim, type LocalizedString } from '@orqestria/i18n';
import { isChatGptAuth, type ProviderId, type TaskMode } from '@orqestria/providers';
import { now, transaction, type Db } from '../db.ts';
import { MAX_WORK_ITEM_ATTACHMENTS, type Attachment, type AttachmentStore } from '../attachments.ts';
import type { Agent } from '../agents.ts';
import type { EngineBlock, EngineGate } from '../engines.ts';
import { DomainError } from '../errors.ts';
import type { EventStore } from '../events.ts';
import type { RunMcp } from '../execution/backend.ts';
import type { AssignedServer } from '../mcp.ts';
import type { ProviderHealth, ProviderHealthService } from '../providerHealth.ts';
import type { SettingsStore } from '../settings.ts';
import type { WorkItemStore } from '../workItems.ts';
import type { ImagesAgyView, ImagesAntigravity } from './agy.ts';
import { imageMime, SHAPE_SIZES, type ImageEngine, type ImageJobResult, type ImageShape } from './engine.ts';
import { IMAGES_MCP_PATH } from './mcpServer.ts';
import { IMAGES_NAME, IMAGES_TOKEN_ENV, IMAGES_URL_ENV, imageToolNames, SAVE_IMAGE } from './tools.ts';

// The server's name and the run's variables (tools.ts): a Codex run reads its token from the process's
// environment, never the argv, and the adapter blanks it in the model's shell (codexDefinitions); the bridge
// an Antigravity run starts (agyBridge.ts) reads it too, with the tool's address beside it.
export { IMAGES_NAME, IMAGES_TOKEN_ENV, IMAGES_URL_ENV };

/** How long Codex waits for one call of the tool: a job's 5 minutes, as long again waiting for a place, and a minute to spare. */
export const IMAGES_TOOL_TIMEOUT_SEC = 660;

/**
 * How long an Antigravity run with the tool may take in all: agy's limit covers the whole turn, and one call
 * can take IMAGES_TOOL_TIMEOUT_SEC; four minutes more for the rest of the turn, within the backend's 20.
 */
export const IMAGES_AGY_TURN_TIMEOUT_SEC = 900;

/**
 * The tool for one run: the server as its prompt names it, its Claude definition (for the run's private
 * file), its Codex definition with the token in the environment, the address and the token in agy's
 * environment (for the bridge it starts) with a longer turn for agy, and the run's own folder for its CLI
 * to read from the start.
 * release() ends the token and removes the folder.
 */
export interface ImageRunAccess {
  server: AssignedServer;
  claude: Record<string, unknown>;
  codex: Pick<RunMcp, 'define' | 'env'>;
  antigravity: Pick<RunMcp, 'env' | 'turnTimeoutSec'>;
  readDirs: string[];
  release(): void;
}

/** The tool's line in a run's prompt (model input, in English); a run that may write also hears of save_image. */
export function imagesPromptLine(mode: TaskMode): string {
  // The agent decides what imagery the result needs, as its designer would; a tool that waits to be called for is never called.
  const line = 'When the result is something people look at, decide as its designer what imagery it needs to feel made for this project (a key visual, illustrations, empty-state art, backgrounds, icons). Give every image a job where it appears, plan the set in one style, palette and light, and make each with generate_image (about 30 seconds an image); an image without a job is decoration, so leave it out, and say in a line when the result needs none. A concept image or a sample of a look is made the same way. Every image you make is shown to the person beside this work by itself: describe what you made, do not paste it. If an image is refused, you may rephrase a genuine request once; then say what happened.';
  return mode === 'workspace_write' ? `${line} To use an image in the project, save it with save_image to a path inside your working folder.` : line;
}

/** Whether Codex can make pictures now, or what keeps it from it. */
export type ImagesState = 'ready' | 'not_installed' | 'not_signed_in' | 'check_failed' | 'api_key' | 'unknown';

export interface ImagesView {
  enabled: boolean;
  state: ImagesState;
  /** Whether Orqestria has the tool set up in Antigravity (agy.ts), whose runs then get it too. */
  antigravity: ImagesAgyView;
}

/** What a run's pictures belong to: the work item of a task step, or the Hub reply being written. */
export type ImageOwner = { type: 'work_item'; workItemId: string } | { type: 'chat_reply'; conversationId: string; messageId: string };

export interface ImageRunScope {
  mode: TaskMode;
  owner: ImageOwner;
}

/** Who asks through a token: the run's owner and mode, its project, its agent and its working folder. */
export interface ImageRunContext extends ImageRunScope {
  projectId: string;
  agentId: string;
  agentName: string;
  cwd: string;
  /**
   * The run's own folder (runAccess), which its CLI may read: each picture it makes appears there as
   * `<attachment id>/<name>`. A run minted without one is given the attachment's own path.
   */
  folder?: string;
}

/** What an agent asks for; it comes over the wire, so every field is checked. */
export interface GenerateInput {
  prompt: string;
  shape?: ImageShape;
  transparent?: boolean;
  count?: number;
  /** Attachment ids of the run's owner, or paths inside its working folder. */
  references?: string[];
}

export interface GeneratedOutput {
  /** Each picture's attachment id, its file name, and a path the agent can read it from. */
  images: { attachmentId: string; name: string; path: string }[];
  /** Pictures asked for that did not come back. */
  missing: number;
}

export interface ImageServiceDeps {
  db: Db;
  events: EventStore;
  settings: SettingsStore;
  attachments: AttachmentStore;
  workItems: WorkItemStore;
  providers: Pick<ProviderHealthService, 'get' | 'cached'>;
  engines: Pick<EngineGate, 'blockOf'>;
  engine: ImageEngine;
  /** Where each run that gets the tool has its own folder (`<home>/images/runs`). */
  runsDir: string;
  /** How long the token of a run stays valid (tests shorten it). */
  tokenTtlMs?: number;
  /** The tool's setup in Antigravity (agy.ts); without it Antigravity is shown as off and its runs never get the tool. */
  antigravity?: Pick<ImagesAntigravity, 'view' | 'ready' | 'needsSync' | 'sync'>;
}

/** The CLIs that take the tool as a server of the run's own; Antigravity takes none, and reaches it through its bridge (agy.ts). */
const CLIS_WITH_TOOL: readonly ProviderId[] = ['claude-code', 'codex'];

/** A backstop for a run that never released its token: no run takes this long. */
const TOKEN_TTL_MS = 12 * 3_600_000;
const MAX_PROMPT_CHARS = 4000;
const MAX_IMAGES = 4;
const MAX_REFERENCES = 8;
/**
 * The calls being made at once, waiting ones included; one more is refused at once. Codex makes two
 * at a time, and a call takes about a minute (four images about three): with four waiting, the last
 * of them still ends within about nine minutes, before Codex's tool timeout (IMAGES_TOOL_TIMEOUT_SEC)
 * gives up on it while the job goes on.
 */
const MAX_CALLS = 6;
/** How far up a work item's parents a run sees their files, as the orchestrator gives them to a run (attachmentsOf). */
const PARENT_DEPTH = 5;
/** A picture's file name: the prompt's first words in plain ASCII. */
const NAME_WORDS = 6;
const NAME_CHARS = 48;
/** Letters that are no accented ASCII letter, as they are written in ASCII. */
const SPELLED: Record<string, string> = { ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', ł: 'l', đ: 'd', þ: 'th' };
/** The file extensions of each picture type; the first is the one a name gets. */
const EXTENSIONS: Record<string, string[]> = { 'image/png': ['png'], 'image/jpeg': ['jpg', 'jpeg'], 'image/webp': ['webp'], 'image/gif': ['gif'] };

/** What a probe of Codex says about making pictures; null before the first probe ended. */
function stateOf(codex: ProviderHealth | null | undefined): ImagesState {
  if (!codex) return 'unknown';
  if (!codex.installed) return 'not_installed';
  if (isChatGptAuth(codex.auth)) return 'ready';
  if (codex.auth.state === 'logged_out') return 'not_signed_in';
  if (codex.auth.state === 'error') return 'check_failed';
  // Signed in with an API key instead of a ChatGPT account; any other way, or none named, is not known.
  return codex.auth.state === 'logged_in' && /\bapi key\b/i.test(codex.auth.method ?? '') ? 'api_key' : 'unknown';
}

/** Why Codex cannot run now, in words (the task page's names for the same reasons). */
function blockReason(block: EngineBlock): LocalizedString {
  switch (block) {
    case 'not_installed': return m.task_block_engine_not_installed();
    case 'signed_out': return m.task_block_engine_signed_out();
    case 'check_failed': return m.task_block_engine_check_failed();
    case 'held': return m.task_block_engine_held();
    case 'paused': return m.task_block_engine_paused();
    case 'degraded': return m.task_block_engine_degraded();
  }
}

/** Why no picture came back, in words the agent can act on, with Codex's last message when it wrote one (its own words, as they are). */
function failureText({ failure, message }: Pick<ImageJobResult, 'failure' | 'message'>): LocalizedString {
  const reason = failure === 'refused' ? m.srv_mcp_images_refused()
    : failure === 'limit' ? m.srv_mcp_images_limit()
    : failure === 'timeout' ? m.srv_mcp_images_timeout()
    : m.srv_mcp_images_failed();
  return message ? m.srv_mcp_images_codex_said({ reason, message: verbatim(message) }) : reason;
}

/** The prompt's first words in plain ASCII, joined by hyphens; `image` when no letter or digit is left. */
function nameOf(prompt: string): string {
  const words = prompt.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
    .replace(/[ßæœøłđþ]/g, (letter) => SPELLED[letter]!)
    .split(/[^a-z0-9]+/).filter(Boolean).slice(0, NAME_WORDS);
  let name = words[0]?.slice(0, NAME_CHARS) ?? '';
  for (const word of words.slice(1)) {
    if (name.length + 1 + word.length > NAME_CHARS) break;
    name += `-${word}`;
  }
  return name || 'image';
}

/** True when `path` is `root` or inside it (both real paths). */
function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** True for a plain file whose first bytes are a picture's. */
async function isImageFile(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    const file = await open(path, 'r');
    try {
      const head = Buffer.alloc(12);
      const { bytesRead } = await file.read(head, 0, head.length, 0);
      return imageMime(head.subarray(0, bytesRead)) !== null;
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}

/**
 * The picture under a second name in a run's own folder, `<folder>/<attachment id>/<name>` (a copy
 * where no second name can be made, such as on another disk); null when neither can be written.
 */
async function inFolder(folder: string, attachment: Attachment, source: string): Promise<string | null> {
  const path = join(folder, attachment.id, attachment.name);
  try {
    await mkdir(dirname(path), { mode: 0o700 });
    await link(source, path).catch(() => copyFile(source, path));
    return path;
  } catch {
    return null;
  }
}

/** A request as the engine takes it, or the refusal an agent can act on. */
function jobOf(input: GenerateInput): { prompt: string; shape: ImageShape; transparent: boolean; count: number; references: unknown[] } {
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (!prompt || prompt.length > MAX_PROMPT_CHARS) throw new DomainError('validation_error', m.srv_mcp_images_prompt());
  const count = input.count ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > MAX_IMAGES) throw new DomainError('validation_error', m.srv_mcp_images_count());
  const shape = input.shape ?? 'landscape';
  if (!Object.hasOwn(SHAPE_SIZES, shape)) throw new DomainError('validation_error', m.srv_mcp_images_shape());
  const references: unknown = input.references ?? [];
  if (!Array.isArray(references) || references.length > MAX_REFERENCES) throw new DomainError('validation_error', m.srv_mcp_images_references());
  return { prompt, shape, transparent: input.transparent === true, count, references };
}

export class ImageService {
  private readonly d: ImageServiceDeps;
  /** The live run tokens; a run's end releases its token, and the time limit catches one that never did. */
  private readonly tokens = new Map<string, { ctx: ImageRunContext; expires: number }>();
  /** The port the HTTP server listens on; null until it does. */
  private port: number | null = null;
  /** The folders of runs that have not ended: a sweep leaves them alone. */
  private readonly folders = new Set<string>();
  /** generate() calls under way, the ones waiting for Codex included (MAX_CALLS). */
  private calls = 0;

  constructor(d: ImageServiceDeps) {
    this.d = d;
  }

  /** The switch, Codex as a fresh probe finds it, and the setup in Antigravity. */
  async view(): Promise<ImagesView> {
    const health = await this.d.providers.get();
    return {
      enabled: this.d.settings.get('images.enabled'),
      state: stateOf(health.find((h) => h.provider === 'codex')),
      antigravity: this.d.antigravity?.view() ?? { state: 'off' },
    };
  }

  /** Whether the setup in Antigravity is not what the switch asks for (agy.ts); the route and the server's start then sync. */
  needsAntigravitySync(): boolean {
    return this.d.antigravity?.needsSync() ?? false;
  }

  /** Sets the tool up in Antigravity, or takes back what Orqestria added there; never throws. */
  async syncAntigravity(actor: string): Promise<ImagesAgyView> {
    return this.d.antigravity ? this.d.antigravity.sync(actor) : { state: 'off' };
  }

  /** Changes the switch. It touches no CLI: when Antigravity then needs a sync (needsAntigravitySync), the caller awaits it. */
  async update(input: { enabled?: boolean }, actor: string): Promise<ImagesView> {
    const { enabled } = input;
    if (enabled !== undefined) {
      transaction(this.d.db, () => {
        this.d.settings.update({ 'images.enabled': enabled }, actor);
        this.d.events.append({ projectId: null, type: 'images.changed', payload: { enabled }, actor });
      });
    }
    return this.view();
  }

  /**
   * Whether the tool goes into this CLI's runs now: the switch is on, Codex is ready as the last probe found
   * it, and the CLI takes it: Claude Code and Codex in each run, Antigravity once its bridge is set up there.
   */
  availableFor(provider: ProviderId): boolean {
    const takes = provider === 'antigravity' ? this.agyReady() : CLIS_WITH_TOOL.includes(provider);
    return takes && this.d.settings.get('images.enabled') && stateOf(this.d.providers.cached('codex')) === 'ready';
  }

  /** The HTTP server listens on `port`: from now on the tool has an address (http.ts). */
  listening(port: number): void {
    this.port = port;
  }

  /** Where a run reaches the tool on this machine, once the server listens. */
  mcpUrl(): string | null {
    return this.port === null ? null : `http://127.0.0.1:${this.port}${IMAGES_MCP_PATH}`;
  }

  /** A fresh token for one run; the run's end calls release(). */
  mint(ctx: ImageRunContext): { token: string; release(): void } {
    const at = Date.now();
    for (const [token, entry] of this.tokens) if (entry.expires <= at) this.tokens.delete(token);
    const token = randomBytes(32).toString('base64url');
    this.tokens.set(token, { ctx: Object.freeze({ ...ctx, owner: Object.freeze({ ...ctx.owner }) }), expires: at + (this.d.tokenTtlMs ?? TOKEN_TTL_MS) });
    return { token, release: () => void this.tokens.delete(token) };
  }

  /**
   * The tool for one run of `agent` (on the CLI it runs on now), with a fresh token and a folder of its
   * own; null while the tool goes into no run of that CLI (availableFor), the server does not listen
   * yet, or the folder cannot be made (the tool is an extra, it never fails a run). A Codex run that
   * writes may call save_image without the approval its policy ("never") cannot give; the service still
   * checks the run's mode and path on every call. An Antigravity run is told which tools it may call (agy
   * ends a run at a call of another), and its bridge reads the address and the token from its environment.
   */
  runAccess(agent: Agent, projectId: string, cwd: string, scope: ImageRunScope): ImageRunAccess | null {
    const url = this.mcpUrl();
    if (!url || !this.availableFor(agent.provider)) return null;
    const folder = join(this.d.runsDir, randomUUID());
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
    } catch {
      return null;
    }
    this.folders.add(folder);
    const minted = this.mint({ mode: scope.mode, owner: scope.owner, projectId, agentId: agent.id, agentName: agent.name, cwd, folder });
    const release = () => {
      minted.release();
      this.folders.delete(folder);
      try {
        rmSync(folder, { recursive: true, force: true });
      } catch {
        // Left for the sweep at the next start.
      }
    };
    return {
      // Named for every CLI: a Claude run that may also publish allows only server/tool entries.
      server: { name: IMAGES_NAME, instruction: imagesPromptLine(scope.mode), builtin: true, tools: imageToolNames(scope.mode) },
      claude: { type: 'http', url, headers: { Authorization: `Bearer ${minted.token}` } }, // i18n-ignore: an HTTP header
      codex: {
        define: { [IMAGES_NAME]: { url, bearerTokenEnvVar: IMAGES_TOKEN_ENV, toolTimeoutSec: IMAGES_TOOL_TIMEOUT_SEC, ...(scope.mode === 'workspace_write' ? { approveTools: [SAVE_IMAGE.name] } : {}) } },
        env: { [IMAGES_TOKEN_ENV]: minted.token },
      },
      antigravity: { env: { [IMAGES_URL_ENV]: url, [IMAGES_TOKEN_ENV]: minted.token }, turnTimeoutSec: IMAGES_AGY_TURN_TIMEOUT_SEC },
      readDirs: [folder],
      release,
    };
  }

  /**
   * Removes the run folders no run of this process still has: the ones an earlier process left
   * behind (a crash), which hold second names of a person's pictures.
   */
  async sweep(): Promise<void> {
    const entries = await readdir(this.d.runsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(this.d.runsDir, entry.name);
      if (entry.isDirectory() && !this.folders.has(path)) await rm(path, { recursive: true, force: true });
    }
  }

  /** The run a token was minted for; null for any other string, a released token and an expired one. */
  contextFor(token: string): ImageRunContext | null {
    const entry = this.tokens.get(token);
    if (!entry) return null;
    if (entry.expires <= Date.now()) {
      this.tokens.delete(token);
      return null;
    }
    return entry.ctx;
  }

  /**
   * Makes pictures for a run and gives them to its owner. Nothing is made when Images is off or
   * Codex cannot make them now, or when the work item has no room for all of them; a picture is
   * kept only when its owner is still there once it is made.
   */
  async generate(ctx: ImageRunContext, input: GenerateInput, options: { signal?: AbortSignal; assertActive?: () => void } = {}): Promise<GeneratedOutput> {
    const assertActive = () => {
      options.assertActive?.();
      if (options.signal?.aborted) throw new DomainError('conflict', m.srv_mcp_images_timeout());
    };
    assertActive();
    const job = jobOf(input);
    this.checkReady();
    this.checkOwner(ctx, job.count);
    // A call that could not end before its caller gives up is refused before it waits.
    if (this.calls >= MAX_CALLS) throw new DomainError('conflict', m.srv_mcp_images_busy());
    this.calls += 1;
    try {
      const references = await this.references(ctx, job.references);
      assertActive();
      const result = await this.d.engine.generate({ prompt: job.prompt, shape: job.shape, transparent: job.transparent, count: job.count, references, ...(options.signal ? { signal: options.signal } : {}) });
      try {
        assertActive();
        if (!result.images.length) throw new DomainError('conflict', failureText(result));
        const stored = await this.store(ctx, job.prompt, result.images, assertActive);
        const files = this.d.attachments.files(stored);
        const images = [];
        for (const [i, a] of stored.entries()) {
          const path = (ctx.folder && await inFolder(ctx.folder, a, files[i]!.path)) || files[i]!.path;
          images.push({ attachmentId: a.id, name: a.name, path });
        }
        return { images, missing: result.missing };
      } finally {
        // The job folder holds the person's references and pictures; a sweep removes one left behind.
        await result.dispose().catch(() => undefined);
      }
    } finally {
      this.calls -= 1;
    }
  }

  /**
   * Copies a picture the run can see (by its attachment id, or by a path `listed` takes) into its
   * working folder at a relative path, for a run that may write. A path without an extension gets
   * the picture's. The file is written beside its target and renamed over it, so an existing link or
   * second name of an outside file is replaced, never written through.
   */
  async save(ctx: ImageRunContext, input: { attachmentId: string; path: string }): Promise<{ path: string }> {
    if (ctx.mode !== 'workspace_write') throw new DomainError('forbidden', m.srv_mcp_images_save_read_only());
    // By its id, or by the path generate_image returned or the prompt lists it with.
    const visible = this.visible(ctx);
    const named = input.attachmentId;
    const image = visible.find((a) => a.id === named && a.kind === 'image')
      ?? (typeof named === 'string' && isAbsolute(named) ? await this.listed(ctx, named, visible) : null);
    if (!image) throw new DomainError('not_found', m.srv_mcp_images_unknown({ id: String(named) }));
    const given = input.path;
    const refuse = () => new DomainError('validation_error', m.srv_mcp_images_save_path({ path: String(given) }));
    if (typeof given !== 'string' || !given || isAbsolute(given) || /[/\\]$/.test(given)) throw refuse();
    const root = await realpath(ctx.cwd).catch(() => null);
    if (!root) throw refuse();
    let target = resolve(root, given);
    // The repository's own files are no place for a picture.
    if (target === root || !within(root, target) || relative(root, target).split(sep).some((part) => part.toLowerCase() === '.git')) throw refuse();
    const extensions = EXTENSIONS[image.mime] ?? [];
    const ext = extname(target).slice(1).toLowerCase();
    if (!ext) target += `.${extensions[0]}`;
    else if (!extensions.includes(ext)) throw new DomainError('validation_error', m.srv_mcp_images_save_extension({ path: given, ext: extensions[0] ?? '' }));

    // The folder must stay inside, through every link on the way, before and after it is made.
    const folder = dirname(target);
    const real = async (path: string) => realpath(path).catch(() => null);
    let existing = folder;
    let found = await real(existing);
    while (!found && existing !== root) {
      existing = dirname(existing);
      found = await real(existing);
    }
    if (!found || !within(root, found)) throw refuse();
    await mkdir(folder, { recursive: true }).catch(() => {
      throw refuse();
    });
    const madeFolder = await real(folder);
    if (!madeFolder || !within(root, madeFolder)) throw refuse();
    const there = await lstat(target).catch(() => null);
    if (there && (there.isSymbolicLink() || there.isDirectory())) throw refuse();

    const { bytes } = await this.d.attachments.content(image.id);
    const temp = join(folder, `.${basename(target)}.${randomUUID()}.tmp`);
    await writeFile(temp, bytes, { flag: 'wx' });
    try {
      await rename(temp, target);
    } catch {
      await rm(temp, { force: true });
      throw refuse();
    }
    return { path: relative(root, target) };
  }

  /** Which of these attachments an agent made (the rest are the person's own files or screenshots). */
  generatedIds(attachmentIds: string[]): Set<string> {
    if (!attachmentIds.length) return new Set();
    const rows = this.d.db.prepare(`SELECT attachment_id FROM generated_images WHERE attachment_id IN (${attachmentIds.map(() => '?').join(', ')})`)
      .all(...attachmentIds) as Array<{ attachment_id: string }>;
    return new Set(rows.map((row) => row.attachment_id));
  }

  /** Whether agy has the bridge as the last sync left it; anything that cannot be read counts as no (the tool never fails a run). */
  private agyReady(): boolean {
    try {
      return this.d.antigravity?.ready() ?? false;
    } catch {
      return false;
    }
  }

  /** Images is on, Codex is signed in with ChatGPT as the last probe found it, and nothing holds Codex now. */
  private checkReady(): void {
    if (!this.d.settings.get('images.enabled')) throw new DomainError('conflict', m.srv_mcp_images_off());
    if (stateOf(this.d.providers.cached('codex')) !== 'ready') throw new DomainError('conflict', m.srv_mcp_images_unavailable());
    const block = this.d.engines.blockOf('codex');
    if (block) throw new DomainError('conflict', m.srv_mcp_images_blocked({ reason: blockReason(block) }));
  }

  /** The owner is still there, in the run's project, and a work item has room for `count` more files. */
  private checkOwner(ctx: ImageRunContext, count: number): void {
    const { owner } = ctx;
    const alive = owner.type === 'work_item'
      ? this.d.db.prepare('SELECT 1 FROM work_items WHERE id = ? AND project_id = ? AND deleted_at IS NULL').get(owner.workItemId, ctx.projectId)
      : this.d.db.prepare('SELECT 1 FROM chat_messages msg JOIN chat_conversations c ON c.id = msg.conversation_id WHERE msg.id = ? AND msg.conversation_id = ? AND c.project_id = ?')
        .get(owner.messageId, owner.conversationId, ctx.projectId);
    if (!alive) throw new DomainError('not_found', m.srv_mcp_images_owner_gone());
    if (owner.type !== 'work_item') return;
    const room = MAX_WORK_ITEM_ATTACHMENTS - this.d.attachments.forOwner('work_item', owner.workItemId).length;
    if (room < count) throw new DomainError('validation_error', m.srv_mcp_images_work_item_full({ room: Math.max(0, room) }));
  }

  /**
   * The files a run may use: those of its work item and its parents, as its prompt lists them, or
   * those of its conversation's messages. Only files of the run's project.
   */
  private visible(ctx: ImageRunContext): Attachment[] {
    const { owner } = ctx;
    let files: Attachment[] = [];
    if (owner.type === 'work_item') {
      let id: string | null = owner.workItemId;
      for (let depth = 0; id && depth < PARENT_DEPTH; depth++) {
        files.push(...this.d.attachments.forOwner('work_item', id));
        id = (this.d.db.prepare('SELECT parent_id FROM work_items WHERE id = ?').get(id) as { parent_id: string | null } | undefined)?.parent_id ?? null;
      }
    } else {
      const messages = (this.d.db.prepare('SELECT id FROM chat_messages WHERE conversation_id = ?').all(owner.conversationId) as Array<{ id: string }>).map((row) => row.id);
      files = [...this.d.attachments.forOwners('chat_message', messages).values()].flat();
    }
    return [...new Map(files.filter((a) => a.projectId === ctx.projectId).map((a) => [a.id, a])).values()];
  }

  /**
   * Each reference as a file the engine can copy: a picture the run can see, by its id or by the
   * path its prompt lists it with, or one inside its working folder (followed to where it really is).
   */
  private async references(ctx: ImageRunContext, refs: unknown[]): Promise<string[]> {
    if (!refs.length) return [];
    const seen = this.visible(ctx);
    const visible = new Map(seen.map((a) => [a.id, a]));
    const root = await realpath(ctx.cwd).catch(() => null);
    const paths: string[] = [];
    for (const ref of refs) {
      const refuse = () => new DomainError('validation_error', m.srv_mcp_images_reference({ ref: String(ref) }));
      if (typeof ref !== 'string' || !ref) throw refuse();
      const attachment = visible.get(ref);
      if (attachment) {
        if (attachment.kind !== 'image') throw refuse();
        paths.push(this.d.attachments.files([attachment])[0]!.path);
        continue;
      }
      if (isAbsolute(ref)) {
        // A picture's listed path is outside the working folder: only the file of one the run can see.
        const listed = await this.listed(ctx, ref, seen);
        if (!listed) throw refuse();
        paths.push(this.d.attachments.files([listed])[0]!.path);
        continue;
      }
      if (!root) throw refuse();
      const real = await realpath(resolve(root, ref)).catch(() => null);
      if (!real || real === root || !within(root, real) || !(await isImageFile(real))) throw refuse();
      paths.push(real);
    }
    return paths;
  }

  /**
   * The picture the run can see that `path` names, compared where both really are: its attachment's
   * file (as a prompt lists it), or its second name in this run's own folder (as generate returned it,
   * `<attachment id>/<name>`); null for any other path, another run's folder included.
   */
  private async listed(ctx: ImageRunContext, path: string, visible: Attachment[]): Promise<Attachment | null> {
    const real = await realpath(path).catch(() => null);
    if (!real) return null;
    const images = visible.filter((a) => a.kind === 'image');
    const own = ctx.folder ? await realpath(ctx.folder).catch(() => null) : null;
    if (own && within(own, real)) {
      const [id, name, ...rest] = relative(own, real).split(sep);
      return rest.length ? null : images.find((a) => a.id === id && a.name === name) ?? null;
    }
    const files = this.d.attachments.files(images);
    for (const [i, file] of files.entries()) {
      if ((await realpath(file.path).catch(() => null)) === real) return images[i]!;
    }
    return null;
  }

  /**
   * Stores the pictures as attachments, then in one transaction gives them to the owner (if it is
   * still there), marks them as made and tells the pages. When that fails, the stored files go.
   */
  private async store(ctx: ImageRunContext, prompt: string, images: ImageJobResult['images'], assertActive: () => void): Promise<Attachment[]> {
    const name = nameOf(prompt);
    const stored: Attachment[] = [];
    try {
      for (const [i, image] of images.entries()) {
        const bytes = await readFile(image.path);
        assertActive();
        stored.push(await this.d.attachments.upload(ctx.projectId, { name: `${name}-${i + 1}.${EXTENSIONS[image.mime]![0]}`, mime: image.mime, bytes, forWorkItem: true }, ctx.agentName));
      }
      const ids = stored.map((a) => a.id);
      const { owner } = ctx;
      transaction(this.d.db, () => {
        assertActive();
        this.checkOwner(ctx, ids.length);
        if (owner.type === 'work_item') this.d.attachments.attachToWorkItem(owner.workItemId, ids, ctx.agentName);
        else this.d.attachments.link(ids, 'chat_message', owner.messageId);
        const insert = this.d.db.prepare(`
          INSERT INTO generated_images (attachment_id, project_id, agent_id, agent_name, prompt, work_item_id, conversation_id, message_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        const timestamp = now();
        const where: { workItemId?: string; conversationId?: string; messageId?: string } = owner.type === 'work_item'
          ? { workItemId: owner.workItemId }
          : { conversationId: owner.conversationId, messageId: owner.messageId };
        for (const id of ids) {
          insert.run(id, ctx.projectId, ctx.agentId, ctx.agentName, prompt, where.workItemId ?? null, where.conversationId ?? null, where.messageId ?? null, timestamp);
        }
        this.d.events.append({ projectId: ctx.projectId, type: 'images.generated', payload: { ...where, attachmentIds: ids, agentId: ctx.agentId, agentName: ctx.agentName }, actor: ctx.agentName });
      });
      return stored;
    } catch (error) {
      for (const attachment of stored) await this.d.attachments.discard(attachment.id).catch(() => undefined);
      throw error;
    }
  }
}
