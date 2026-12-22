/** Short-lived, target-scoped measurements. Never persisted to the event log. */
export type MetricKey = 'disk.used' | 'disk.available' | 'disk.total' | 'disk.inodesUsed' | 'disk.inodesTotal' | 'cpu.percent' | 'memory.used' | 'memory.limit' | 'http.requests' | 'http.duration' | 'http.errors' | 'db.calls' | 'db.duration' | 'db.slow';
export type MetricScope = 'filesystem' | 'host' | 'container' | 'process';
export interface MetricReading { key: MetricKey; scope: MetricScope; value: number; unit: 'bytes' | 'percent' | 'count' | 'ms' | 'per_second' }
export interface MetricSample { at: string; readings: MetricReading[] }
export type SourceKind = 'ssh' | 'sftp' | 'application' | 'provider';
export type SourceState = 'ready' | 'waiting' | 'stale' | 'error' | 'unsupported' | 'denied';
export type SourceReason = 'not_configured' | 'unsupported' | 'permission' | 'credentials' | 'connection' | 'invalid_response' | 'runner_update' | 'subscription' | 'target_not_ready' | 'limit';
export interface CollectionResult { state: 'ready' | 'unsupported' | 'denied'; reason?: SourceReason; readings: MetricReading[]; measuredAt?: string }
export interface StatusSource { kind: SourceKind; state: SourceState; reason: SourceReason | null; lastAttemptAt: string | null; lastSuccessAt: string | null; samples: MetricSample[] }
export interface StatusTarget { id: string; configured: boolean; monitoring: boolean; destination?: string | null; environment: 'live' | 'test'; component: string; provider: 'vercel' | 'do_app' | 'ssh_docker' | 'sftp'; sources: StatusSource[]; application: { configured: boolean; endpoint: string | null } }
export interface ProjectStatus { projectId: string; collectedAt: string; intervalMs: number; retentionMs: number; targets: StatusTarget[] }
