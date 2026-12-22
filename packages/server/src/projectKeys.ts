/**
 * Project keys: named values a person stores once per project (an API key, a database URL) for the
 * project's own programs. The values stay in the secret store; this table maps a project's key name
 * to its reference, and the API only ever sees names. Writing runs, the test step and the preview get
 * them as environment variables (docs/superpowers/specs/2026-10-30-project-keys-design.md).
 */
import { m } from '@orqestria/i18n';
import { allowedProjectKey } from '@orqestria/providers';
import type { Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { SecretStore } from './secrets.ts';

export const MAX_KEY_VALUE = 10_000;

/** A name a project key may have: one that changes how programs start is refused (providers isolation.ts). */
export const allowedKeyName = allowedProjectKey;

const now = () => new Date().toISOString();

export class ProjectKeys {
  private readonly db: Db;
  private readonly store: SecretStore;

  constructor(o: { db: Db; store: SecretStore }) {
    this.db = o.db;
    this.store = o.store;
  }

  names(projectId: string): string[] {
    return (this.db.prepare('SELECT name FROM project_keys WHERE project_id = ? ORDER BY name').all(projectId) as Array<{ name: string }>).map((r) => r.name);
  }

  set(projectId: string, name: string, value: string): void {
    if (!allowedKeyName(name)) throw new DomainError('validation_error', m.srv_core_project_key_bad_name({ name }));
    if (!value || value.length > MAX_KEY_VALUE) throw new DomainError('validation_error', m.srv_core_project_key_empty());
    const old = this.ref(projectId, name);
    // The new value is written first: a failed write leaves the old one in place.
    const ref = this.store.put(value);
    const at = now();
    this.db.prepare(`INSERT INTO project_keys (project_id, name, secret_ref, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (project_id, name) DO UPDATE SET secret_ref = excluded.secret_ref, updated_at = excluded.updated_at`).run(projectId, name, ref, at, at);
    this.store.delete(old);
  }

  remove(projectId: string, name: string): void {
    const old = this.ref(projectId, name);
    if (!old) return;
    this.db.prepare('DELETE FROM project_keys WHERE project_id = ? AND name = ?').run(projectId, name);
    this.store.delete(old);
  }

  /** The project's keys as variables; a key whose stored value is gone is left out. */
  environment(projectId: string): Record<string, string> {
    const rows = this.db.prepare('SELECT name, secret_ref FROM project_keys WHERE project_id = ? ORDER BY name').all(projectId) as Array<{ name: string; secret_ref: string }>;
    const env: Record<string, string> = {};
    for (const row of rows) {
      const value = this.store.get(row.secret_ref);
      if (value !== null) env[row.name] = value;
    }
    return env;
  }

  private ref(projectId: string, name: string): string | null {
    return (this.db.prepare('SELECT secret_ref FROM project_keys WHERE project_id = ? AND name = ?').get(projectId, name) as { secret_ref: string } | undefined)?.secret_ref ?? null;
  }
}
