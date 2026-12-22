import { Worker } from 'node:worker_threads';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { m, verbatim } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import { layout } from '../layout.ts';

export const DOCUMENT_ASSETS = layout.bundled ? join(layout.root, 'runtime/document-assets') : join(layout.root, 'packages/server/src/documents/assets');
const WORKER = layout.bundled ? join(layout.root, 'runtime/document-worker.mjs') : join(layout.root, 'packages/server/src/documents/compilerWorker.ts');
export const COMPILER_VERSION = 'typst.ts 0.7.0';
export interface DocumentInput { entry: string; sources: Record<string, string>; assets?: Record<string, Uint8Array> }
export interface CompilerDiagnostic { severity: string; message: string; path?: string; range?: string }
export interface CompiledDocument { pdf: Buffer; diagnostics: CompilerDiagnostic[] }

export function validDocumentPath(value: string): boolean {
  return typeof value === 'string' && value.length <= 180 && /^[A-Za-z0-9_][A-Za-z0-9_. /-]*$/.test(value)
    && value.split('/').every(part => part !== '' && !['.', '..', '__proto__', 'constructor', 'prototype'].includes(part));
}

export function validateDocument(input: DocumentInput): void {
  const invalid = () => new DomainError('validation_error', m.srv_documents_invalid());
  if (!input || !validDocumentPath(input.entry) || !input.entry.endsWith('.typ') || !input.sources || Array.isArray(input.sources)
    || !Object.hasOwn(input.sources, input.entry) || Object.keys(input.sources).length > 80) throw invalid();
  let sourceBytes = 0; let assetBytes = 0;
  for (const [name, value] of Object.entries(input.sources)) {
    if (!validDocumentPath(name) || typeof value !== 'string' || value.includes('\0')) throw invalid();
    sourceBytes += Buffer.byteLength(value);
  }
  if (input.assets && Object.keys(input.assets).length > 40) throw invalid();
  for (const [name, value] of Object.entries(input.assets ?? {})) {
    if (!validDocumentPath(name) || Object.hasOwn(input.sources, name) || !(value instanceof Uint8Array)) throw invalid();
    assetBytes += value.byteLength;
  }
  if (sourceBytes > 2_000_000 || assetBytes > 20 * 1024 * 1024) throw invalid();
}

export const compilerAvailable = () => existsSync(WORKER) && existsSync(join(DOCUMENT_ASSETS, 'manifest.json'));
let active = 0;

/** A fresh WASM world for each revision: no host filesystem, package downloads or shared mutable compiler state. */
export async function compileDocument(input: DocumentInput, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<CompiledDocument> {
  validateDocument(input);
  if (options.signal?.aborted) throw new DomainError('conflict', m.srv_documents_timeout());
  if (!compilerAvailable()) throw new DomainError('conflict', m.srv_documents_unavailable());
  if (active >= 2) throw new DomainError('conflict', m.srv_documents_busy());
  active++;
  try {
    return await new Promise<CompiledDocument>((resolve, reject) => {
      const worker = new Worker(WORKER, { workerData: { input, assetsDir: DOCUMENT_ASSETS }, execArgv: ['--disable-warning=ExperimentalWarning'], resourceLimits: { maxOldGenerationSizeMb: 256 }, env: {} });
      let settled = false;
      const finish = (error?: Error, result?: CompiledDocument) => {
        if (settled) return;
        settled = true; clearTimeout(timer); options.signal?.removeEventListener('abort', abort);
        void worker.terminate().finally(() => error ? reject(error) : resolve(result!));
      };
      const abort = () => finish(new DomainError('conflict', m.srv_documents_timeout()));
      const timer = setTimeout(abort, Math.min(options.timeoutMs ?? 45_000, 60_000));
      options.signal?.addEventListener('abort', abort, { once: true });
      worker.once('error', error => finish(new DomainError('validation_error', m.srv_documents_compile({ details: verbatim((error instanceof Error ? error.message : String(error)).slice(0, 3000)) }))));
      worker.once('exit', code => { if (!settled) finish(new DomainError('validation_error', m.srv_documents_compile({ details: verbatim(`worker exit ${code}`) }))); });
      worker.once('message', (result: { pdf?: Uint8Array; diagnostics?: CompilerDiagnostic[]; error?: string }) => {
        if (!result.pdf || result.pdf.length > 25 * 1024 * 1024) {
          finish(new DomainError('validation_error', m.srv_documents_compile({ details: verbatim((result.error ?? JSON.stringify(result.diagnostics ?? [])).slice(0, 6000)) })));
        } else finish(undefined, { pdf: Buffer.from(result.pdf), diagnostics: result.diagnostics ?? [] });
      });
    });
  } finally { active--; }
}
