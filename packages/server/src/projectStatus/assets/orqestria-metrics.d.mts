import type { IncomingMessage, ServerResponse } from 'node:http';
export interface ApplicationMetrics {
  handleMetrics(request: IncomingMessage, response: ServerResponse): boolean;
  middleware(request: IncomingMessage, response: ServerResponse, next: () => void): void;
  recordDatabase(durationMs: number): void;
  measureDatabase<T>(operation: () => T | Promise<T>): Promise<T>;
  close(): void;
}
export function createMetrics(options?: { token?: string; slowDatabaseMs?: number }): ApplicationMetrics;
