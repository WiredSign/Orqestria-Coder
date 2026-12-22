/** Owner-only credentials; agents receive status and generated files, never keys. */
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { z } from 'zod';
import { DomainError } from '../errors.ts';
import type { AppendInput } from '../events.ts';
import type { SecretStore } from '../secrets.ts';
import type { MediaContext } from './access.ts';

export const GEMINI_TTS_MODEL = 'gemini-3.8-flash-tts';
const GOOGLE = 'https://generativelanguage.googleapis.com/v1beta';
export type MediaProvider = 'gemini' | 'flow' | 'flow-music';
export interface MediaView { gemini: { configured: boolean; testedAt: string | null }; flow: { enabled: boolean }; flowMusic: { enabled: boolean } }
type Owner = MediaContext['owner'];
export interface MediaRequest { id: string; provider: MediaProvider; owner: Owner; createdAt: string; configured: boolean }
const saved = z.object({ geminiRef: z.string().regex(/^file:[a-f0-9-]{36}$/).nullable(), testedAt: z.string().nullable(), flow: z.boolean(), flowMusic: z.boolean() }).strict();
type Saved = z.infer<typeof saved>;
const blank = (): Saved => ({ geminiRef: null, testedAt: null, flow: false, flowMusic: false });
const keySchema = z.string().trim().min(16).max(500).regex(/^[A-Za-z0-9_-]+$/);
const speechSchema = z.object({ text: z.string().trim().min(1).max(20000), voice: z.string().regex(/^[A-Za-z0-9_/-]{1,120}$/).default('Charon'), style: z.string().max(1000).optional(), languageCode: z.string().regex(/^[a-zA-Z-]{2,20}$/).optional() }).strict();
interface Deps {
  home: string; secrets: SecretStore;
  projects: { get(id: string): { status: string; repoPath: string } };
  events: { append(input: AppendInput): unknown; matching(projectId: string, type: string, field: string, value: string): Array<{ payload: Record<string, unknown> }> };
  fetch?: typeof fetch;
}
const invalid = () => new DomainError('validation_error', m.srv_media_invalid());

export class MediaService {
  private readonly file: string;
  private readonly revisions = new Map<string, number>();
  private readonly http: typeof fetch;
  private readonly d: Deps;
  constructor(d: Deps) { this.d = d; this.file = join(d.home, 'media', 'connections.json'); this.http = d.fetch ?? fetch; }
  private project(id: string): void { if (this.d.projects.get(id).status !== 'active') throw invalid(); }
  private read(): Record<string, Saved> {
    if (!existsSync(this.file)) return {};
    try { return z.record(z.string(), saved).parse(JSON.parse(readFileSync(this.file, 'utf8'))); }
    catch { throw new DomainError('conflict', m.srv_media_storage()); }
  }
  private write(projectId: string, value: Saved): void {
    const state = this.read(); state[projectId] = value;
    try {
      const dir = join(this.d.home, 'media'); mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
      const temp = join(dir, `connections-${randomUUID()}.tmp`);
      writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx' }); renameSync(temp, this.file);
    } catch { throw new DomainError('conflict', m.srv_media_storage()); }
  }
  view(projectId: string): MediaView {
    this.project(projectId); const state = this.read()[projectId] ?? blank();
    const configured = !!this.d.secrets.get(state.geminiRef);
    return { gemini: { configured, testedAt: configured ? state.testedAt : null }, flow: { enabled: state.flow }, flowMusic: { enabled: state.flowMusic } };
  }
  private next(projectId: string): number { const revision = (this.revisions.get(projectId) ?? 0) + 1; this.revisions.set(projectId, revision); return revision; }
  private current(projectId: string, revision: number): void { this.project(projectId); if (this.revisions.get(projectId) !== revision) throw new DomainError('conflict', m.srv_media_changed()); }
  private changed(projectId: string): MediaView {
    const view = this.view(projectId);
    this.d.events.append({ projectId, type: 'media.connection_changed', actor: 'user', payload: { projectId, ...view } });
    return view;
  }
  private async json(path: string, key: string, init: RequestInit, maxBytes: number): Promise<unknown> {
    const response = await this.http(GOOGLE + path, { ...init, redirect: 'error', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, signal: init.signal ?? AbortSignal.timeout(15000) });
    if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error('provider'); } // i18n-ignore: private sentinel, never surfaced.
    const reader = response.body.getReader(); let size = 0; const chunks: Uint8Array[] = [];
    try {
      for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.length; if (size > maxBytes) throw new Error('size'); chunks.push(part.value); } // i18n-ignore: private sentinel.
    } catch (error) { await reader.cancel().catch(() => {}); throw error; }
    finally { reader.releaseLock(); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  private async checkKey(key: string): Promise<void> {
    try { const result = await this.json(`/models/${GEMINI_TTS_MODEL}`, key, { method: 'GET' }, 256 * 1024) as { name?: string }; if (result.name !== `models/${GEMINI_TTS_MODEL}`) throw new Error(); }
    catch { throw new DomainError('validation_error', m.srv_media_test_failed()); }
  }
  async saveGemini(projectId: string, input: unknown): Promise<MediaView> {
    this.project(projectId); const key = keySchema.safeParse(input); if (!key.success) throw invalid();
    const revision = this.next(projectId); await this.checkKey(key.data); this.current(projectId, revision);
    const state = this.read()[projectId] ?? blank(), previous = state.geminiRef;
    const ref = this.d.secrets.put(key.data);
    try { this.write(projectId, { ...state, geminiRef: ref, testedAt: new Date().toISOString() }); }
    catch (error) { this.d.secrets.delete(ref); throw error; }
    this.d.secrets.delete(previous); return this.changed(projectId);
  }
  async testGemini(projectId: string): Promise<MediaView> {
    this.project(projectId); const state = this.read()[projectId] ?? blank(), key = this.d.secrets.get(state.geminiRef);
    if (!key) throw new DomainError('conflict', m.srv_media_missing());
    const revision = this.next(projectId); await this.checkKey(key); this.current(projectId, revision);
    this.write(projectId, { ...(this.read()[projectId] ?? blank()), testedAt: new Date().toISOString() }); return this.changed(projectId);
  }
  removeGemini(projectId: string): MediaView {
    this.project(projectId); this.next(projectId); const state = this.read()[projectId] ?? blank();
    this.write(projectId, { ...state, geminiRef: null, testedAt: null }); this.d.secrets.delete(state.geminiRef); return this.changed(projectId);
  }
  setFlow(projectId: string, provider: 'flow' | 'flow-music', enabled: boolean): MediaView {
    this.project(projectId); if (!['flow', 'flow-music'].includes(provider) || typeof enabled !== 'boolean') throw invalid();
    const state = this.read()[projectId] ?? blank(); this.write(projectId, { ...state, [provider === 'flow' ? 'flow' : 'flowMusic']: enabled }); return this.changed(projectId);
  }
  flowEnabled(projectId: string, provider: 'video' | 'music'): boolean {
    const view = this.view(projectId); return provider === 'video' ? view.flow.enabled : view.flowMusic.enabled;
  }
  requests(projectId: string, owner: Owner): MediaRequest[] {
    this.project(projectId); if (!['conversation', 'work_item'].includes(owner.type) || !owner.id || owner.id.length > 200) throw invalid();
    const result = this.d.events.matching(projectId, 'media.connection_requested', 'ownerKey', `${owner.type}:${owner.id}`);
    return result.map(event => { const p = event.payload; return { id: String(p.id), provider: p.provider as MediaProvider, owner, createdAt: String(p.createdAt), configured: this.connected(projectId, p.provider as MediaProvider) }; });
  }
  private connected(projectId: string, provider: MediaProvider): boolean {
    const view = this.view(projectId); return provider === 'gemini' ? view.gemini.configured : provider === 'flow' ? view.flow.enabled : view.flowMusic.enabled;
  }
  requestConnection(ctx: MediaContext, provider: MediaProvider): MediaRequest {
    if (!['gemini', 'flow', 'flow-music'].includes(provider)) throw invalid();
    const previous = this.requests(ctx.projectId, ctx.owner).find(request => request.provider === provider);
    if (previous) return previous;
    const request = { id: randomUUID(), provider, owner: ctx.owner, createdAt: new Date().toISOString(), configured: this.connected(ctx.projectId, provider) };
    if (!request.configured) this.d.events.append({ projectId: ctx.projectId, type: 'media.connection_requested', actor: `agent:${ctx.agentId}`, payload: { ...request, projectId: ctx.projectId, ownerKey: `${ctx.owner.type}:${ctx.owner.id}` } });
    return request;
  }
  async speechGenerate(ctx: MediaContext, input: unknown, options: { signal?: AbortSignal; assertActive?: () => void } = {}): Promise<{ path: string; mimeType: string; model: string; bytes: number }> {
    this.project(ctx.projectId);
    if (ctx.readOnly || (ctx.mode === 'read_only' && !ctx.scopedExternalOperations)) throw new DomainError('forbidden', m.srv_media_readonly());
    const parsed = speechSchema.safeParse(input); if (!parsed.success) throw invalid();
    const state = this.read()[ctx.projectId] ?? blank(), key = this.d.secrets.get(state.geminiRef);
    if (!key) throw new DomainError('conflict', m.srv_media_missing());
    const { text, voice, style, languageCode } = parsed.data;
    const speechStyle = [style, languageCode ? `Speak in ${languageCode}.` : ''].filter(Boolean).join(' '); // i18n-ignore: model input.
    let bytes: Buffer;
    try {
      options.assertActive?.();
      const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(180000)]) : AbortSignal.timeout(180000);
      const result = await this.json('/interactions', key, { method: 'POST', signal, body: JSON.stringify({ model: GEMINI_TTS_MODEL, store: false,
        input: [{ type: 'user_input', content: [{ type: 'text', text, ...(speechStyle ? { annotations: [{ type: 'speech_metadata', style: speechStyle }] } : {}) }] }],
        response_format: { type: 'audio' }, generation_config: { speech_config: [{ voice }] } }) }, 48 * 1024 * 1024);
      const block = z.object({ steps: z.array(z.object({ type: z.string(), content: z.array(z.unknown()).optional() })) }).parse(result).steps
        .filter(step => step.type === 'model_output').flatMap(step => step.content ?? []).map(item => z.object({ type: z.literal('audio'), data: z.string().max(45 * 1024 * 1024) }).safeParse(item)).filter(item => item.success).at(-1);
      if (!block?.success || !/^[A-Za-z0-9+/]+={0,2}$/.test(block.data.data)) throw new Error();
      bytes = Buffer.from(block.data.data, 'base64');
      if (bytes.length <= 44 || bytes.subarray(0, 4).toString() !== 'RIFF' || bytes.subarray(8, 12).toString() !== 'WAVE' || bytes.readUInt32LE(4) + 8 > bytes.length) throw new Error();
    } catch { throw new DomainError('conflict', m.srv_media_generation_failed()); }
    options.assertActive?.(); options.signal?.throwIfAborted();
    // Revocation while the provider was running must not publish a stale result.
    if (this.read()[ctx.projectId]?.geminiRef !== state.geminiRef) throw new DomainError('conflict', m.srv_media_changed());
    const dir = mkdtempSync(join(realpathSync(ctx.cwd), 'media-output-')), path = join(dir, 'narration.wav');
    writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
    return { path, mimeType: 'audio/wav', model: GEMINI_TTS_MODEL, bytes: bytes.length };
  }
}
