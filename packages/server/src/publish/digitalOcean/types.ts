import type { DeploymentTarget, Json } from '../types.ts';

export type DoPermission = 'ask' | 'allow' | 'deny';
export interface DoPolicy { version: number; publish: DoPermission; createResources: DoPermission; databaseChanges: DoPermission; rollback: DoPermission }
export interface DoAccount { id: string; name: string }
export interface DoRegion { slug: string; name: string }
export interface DoSize { slug: string; name: string; monthlyUsd: number; memoryBytes: number }
export interface DoRegistry { name: string; region: string; tier: string }
export interface DoRegistryTier { slug: string; monthlyUsd: number; eligible: boolean }
export interface DoDatabase { id: string; name: string; engine: 'PG' | 'MYSQL'; region: string; status: string }
export interface DoSelection {
  appName: string; region: string; instanceSize: string;
  registryName: string; registryRegion: string; registryTier: string; createRegistry: boolean;
  database: { mode: 'none' | 'existing' | 'development'; id?: string; name?: string; engine?: 'PG' | 'MYSQL' };
}
export interface DoQuote { appMonthlyUsd: number; registryMonthlyUsd: number; totalMonthlyUsd: number; databaseBilledSeparately: boolean; checkedAt: string; specHash: string }
export interface DoSettings {
  auth?: { ref: string; grantId: string }; account?: DoAccount; selection?: DoSelection;
  policy: DoPolicy; policyConfirmed?: boolean; ready?: boolean; quote?: DoQuote;
  check?: { state: 'unchecked' | 'connected' | 'authentication_failed' | 'unreachable' | 'docker_required' | 'ready'; checkedAt: string | null };
  pendingLogin?: { id: string; expiresAt: string };
}
export interface DoSetupView {
  targetId: string; stage: 'account' | 'resources' | 'permissions' | 'ready'; account: DoAccount | null;
  selection: DoSelection | null; policy: DoPolicy; quote: DoQuote | null;
  check: NonNullable<DoSettings['check']>; docker: { ready: boolean };
  options: { regions: DoRegion[]; sizes: DoSize[]; registries: DoRegistry[]; registryRegions: string[]; registryTiers: DoRegistryTier[]; databases: DoDatabase[] };
  databaseRequired: 'PG' | 'MYSQL' | null; staticSite: boolean;
  pendingLogin?: { id: string; expiresAt: string };
  login?: { id: string; url: string; expiresAt: string };
  reloadRequired?: boolean; ownerSessionPath?: string;
}
export type DoSetupAction = { action: 'oauth_start' | 'check' | 'disconnect' }
  | { action: 'credential'; token: string }
  | { action: 'configure'; selection: DoSelection }
  | { action: 'policy'; policy: DoPolicy };
export interface DoApi {
  request<T = Record<string, unknown>>(token: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, signal?: AbortSignal): Promise<T>;
}
export interface DoGrant { accessToken: string; refreshToken?: string; expiresAt?: string; clientId?: string; scopes?: string }
export interface DoOAuthService {
  start(targetId: string, onGrant: (id: string, grant: DoGrant) => Promise<void>, options?: { database?: boolean }): Promise<{ id: string; url: string; expiresAt: string }>;
  refresh(grant: DoGrant): Promise<DoGrant>;
  cancel(targetId: string): void;
  close(): void;
}
export interface DoImageBuilder {
  available(): Promise<boolean>;
  build(input: { source: string; workDir: string; recipe: Record<string, Json>; tag: string; signal: AbortSignal; recordProcess: (pid: number) => void }): Promise<{ imageId: string }>;
  push(input: { workDir: string; tag: string; imageId: string; dockerConfig: unknown; signal: AbortSignal; recordProcess: (pid: number) => void }): Promise<void>;
}
export interface DoAdapterDeps {
  api: DoApi; images: DoImageBuilder; home: string; token(target: DeploymentTarget): Promise<string>;
  fetch?: typeof fetch;
}
