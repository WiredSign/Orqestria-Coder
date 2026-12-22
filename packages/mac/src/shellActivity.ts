export interface ShellRemoteActivity {
  enabled: boolean;
  connectedClients: number;
  keepAwake: boolean;
}

export interface ShellActivity {
  projects: { id: string; name: string }[];
  running: ShellTask[];
  waiting: ShellTask[];
  browsers: { id: string; projectId: string; agentName: string; title: string }[];
  remote?: ShellRemoteActivity;
}
export interface ShellTask { id: string; title: string; projectId: string; projectName: string; reason: string | null }

export function parseShellActivity(body: unknown): ShellActivity | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  const rows = (value: unknown, keys: string[], reason = false) => Array.isArray(value) && value.every(row =>
    row && typeof row === 'object' && keys.every(key => typeof row[key] === 'string') && (!reason || row.reason === null || typeof row.reason === 'string'));
  if (!rows(b.projects, ['id', 'name']) || !rows(b.running, ['id', 'title', 'projectId', 'projectName'], true)
    || !rows(b.waiting, ['id', 'title', 'projectId', 'projectName'], true) || !rows(b.browsers, ['id', 'projectId', 'agentName', 'title'])) return null;
  if (b.remote !== undefined) {
    if (!b.remote || typeof b.remote !== 'object') return null;
    const r = b.remote as Record<string, unknown>;
    if (typeof r.enabled !== 'boolean' || typeof r.connectedClients !== 'number' || typeof r.keepAwake !== 'boolean') return null;
  }
  return body as ShellActivity;
}
