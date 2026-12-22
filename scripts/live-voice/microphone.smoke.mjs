/** Real Electron permission/control test with a FAKE media device. No backend or real microphone. */
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright-core';
import { safeEnvironment, probeAllowed } from './probe.mjs';
if (!probeAllowed(process.env)) {
  console.log(JSON.stringify({status:'disabled'}));
} else {
  const require = createRequire(import.meta.url);
  const profile = await mkdtemp(join(tmpdir(),'orqestria-live-media-'));
  const app = await _electron.launch({executablePath:require('electron'),env:safeEnvironment(process.env),timeout:15000,
    args:[fileURLToPath(new URL('./rtc-host.cjs',import.meta.url)),`--user-data-dir=${profile}`,'--microphone','--use-fake-device-for-media-stream']});
  try {
    const page = await app.firstWindow();
    const result = await page.evaluate(async () => {
      const stream = await navigator.mediaDevices.getUserMedia({audio:true,video:false});
      const track = stream.getAudioTracks()[0];
      const active = track.readyState === 'live' && track.enabled;
      track.enabled = false;
      const muted = !track.enabled;
      track.enabled = true;
      const unmuted = track.enabled;
      stream.getTracks().forEach(t => t.stop());
      let cameraDenied = false;
      try { const camera = await navigator.mediaDevices.getUserMedia({video:true}); camera.getTracks().forEach(t => t.stop()); }
      catch (error) { cameraDenied = error.name === 'NotAllowedError'; }
      return {active,muted,unmuted,stopped:track.readyState === 'ended',cameraDenied};
    });
    assert.deepEqual(result,{active:true,muted:true,unmuted:true,stopped:true,cameraDenied:true});
    console.log(JSON.stringify({status:'passed',device:'fake',...result}));
  } finally { await app.close(); }
}
