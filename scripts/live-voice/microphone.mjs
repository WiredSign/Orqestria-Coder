/** Human-operated terminal controls; not included in the Orqestria application. */
import { createInterface } from 'node:readline/promises';
import { m, overwriteGetLocale } from '@orqestria/i18n';

export async function openTerminal() {
  const locale = process.env.ORQESTRIA_LIVE_LOCALE ?? 'en';
  overwriteGetLocale(() => ['en','hu','de'].includes(locale) ? locale : 'en');
  const terminal = createInterface({input:process.stdin,output:process.stderr});
  const answer = await terminal.question(`${m.live_poc_consent()}\n`);
  if (answer.trim() !== '') { terminal.close(); return null; }
  process.stderr.write(`${m.live_poc_connecting()}\n`);
  let closed = false;
  terminal.on('close', () => { closed = true; });
  return {
    transcript(params) {
      if (params.role !== 'user' && params.role !== 'assistant') return;
      process.stderr.write(`${m.live_poc_transcript({role:params.role === 'user' ? m.live_poc_user() : m.live_poc_assistant(),text:params.text})}\n`);
    },
    async converse(page, failed) {
      process.stderr.write(`${m.live_poc_controls()}\n`);
      let quit = false, micMuted = false, speakerMuted = false;
      let commands = Promise.resolve();
      const onLine = line => {
        const command = line.trim().toLowerCase();
        if (command === 'q') { quit = true; return; }
        commands = commands.then(async () => {
          if (command === 'm') {
            micMuted = !micMuted;
            await page.evaluate(muted => window.microphoneStream.getAudioTracks().forEach(track => {track.enabled = !muted;}), micMuted);
            process.stderr.write(`${micMuted ? m.live_poc_muted() : m.live_poc_unmuted()}\n`);
          } else if (command === 's') {
            speakerMuted = !speakerMuted;
            await page.evaluate(muted => {window.remoteAudio.muted = muted;}, speakerMuted);
            process.stderr.write(`${speakerMuted ? m.live_poc_playback_muted() : m.live_poc_playback_active()}\n`);
          }
        }).catch(() => { quit = true; });
      };
      terminal.on('line', onLine);
      const deadline = Date.now() + 120000;
      try {
        while (!quit && !closed && !failed() && Date.now() < deadline) {
          const state = await page.evaluate(() => window.peer.connectionState);
          if (['closed','failed','disconnected'].includes(state)) break;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        await commands;
      } finally { terminal.off('line', onLine); }
    },
    failed(code) { process.stderr.write(`${m.live_poc_failed({code})}\n`); },
    close() { terminal.close(); process.stderr.write(`${m.live_poc_ended()}\n`); }
  };
}
