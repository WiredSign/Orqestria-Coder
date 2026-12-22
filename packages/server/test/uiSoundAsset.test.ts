import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';

it('serves the board MP3 as browser audio without owner authentication', async () => {
  // Static delivery needs no runtime database or agent services.
  const endpoint = { listening: () => {} };
  const runtime = {
    publish: { ownerTokenVersion: 0, managedSsh: false, agent: endpoint, hostingAgent: endpoint },
    images: endpoint, documents: endpoint, mediaAccess: endpoint, browser: endpoint,
    dbhub: endpoint, roadmapAgent: endpoint, catalogAgent: endpoint, expert: endpoint,
    dynamicConfig: endpoint, phaseResult: endpoint, scheduledTaskAgent: endpoint, workStatusAgent: endpoint, applicationAgent: endpoint,
  } as unknown as Runtime;
  const uiDir = mkdtempSync(join(tmpdir(), 'orqestria-ui-audio-'));
  const bytes = Buffer.from('ID3-static-audio-fixture');
  writeFileSync(join(uiDir, 'click.mp3'), bytes);
  const server = createHttpServer(runtime, { token: 'test-only', uiDir });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/click.mp3`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('audio/mpeg');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(uiDir, { recursive: true, force: true });
  }
});
