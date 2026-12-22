import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { playStartSound, START_SOUND_MS } from '../src/startSound.ts';

const pkg = join(import.meta.dirname, '..');

/** A Web Audio stand-in that keeps every oscillator and gain the sound schedules. */
function fakeAudio() {
  const oscillators: { type: string; frequency: number; start: number; stop: number }[] = [];
  const peaks: number[] = [];
  const param = (onSet?: (value: number) => void) => ({
    value: 0,
    setValueAtTime(v: number) { this.value = v; },
    exponentialRampToValueAtTime(v: number) { onSet?.(v); },
    linearRampToValueAtTime() {},
  });
  const node = () => ({ connect() {} });
  class AudioContext {
    currentTime = 0;
    destination = node();
    createOscillator() {
      const o = { ...node(), type: 'sine', frequency: param(), start(at: number) { o.at = at; }, stop(at: number) { oscillators.push({ type: o.type, frequency: o.frequency.value, start: o.at, stop: at }); }, at: 0 };
      return o;
    }
    createGain() { return { ...node(), gain: param((v) => peaks.push(v)) }; }
    createDelay() { return { ...node(), delayTime: param() }; }
    createBiquadFilter() { return { ...node(), type: '', frequency: param() }; }
    createStereoPanner() { return { ...node(), pan: param() }; }
    createChannelMerger() { return node(); }
    createDynamicsCompressor() { return node(); }
  }
  return { AudioContext, oscillators, peaks };
}

function play() {
  const audio = fakeAudio();
  runInNewContext(readFileSync(join(pkg, 'assets', 'startSound.js'), 'utf8'), { AudioContext: audio.AudioContext });
  return audio;
}

describe('the start sound', () => {
  it('is a low D core with its overtones blooming out of it', () => {
    const { oscillators } = play();
    const core = oscillators.find((o) => Math.abs(o.frequency - 73.42) < 0.01);
    expect(core?.type).toBe('sine');
    const overtones = oscillators.filter((o) => o !== core).map((o) => Math.round(o.frequency / 73.42));
    expect(overtones).toEqual([2, 3, 4, 5, 6, 8]);
  });

  it('stays short and quiet', () => {
    const audio = play();
    expect(Math.max(...audio.oscillators.map((o) => o.stop))).toBeLessThanOrEqual(2);
    expect(Math.max(...audio.peaks)).toBeLessThanOrEqual(0.25);
    expect(START_SOUND_MS).toBeGreaterThanOrEqual(2000);
  });

  it('plays in a hidden window of its own, so the start screen giving way to the page does not cut it off', () => {
    expect(readFileSync(join(pkg, 'assets', 'splash.html'), 'utf8')).not.toContain('startSound.js');
    expect(readFileSync(join(pkg, 'assets', 'startSound.html'), 'utf8')).toContain('<script src="startSound.js"></script>');
    const loaded: string[] = [];
    const timers: { fn: () => void; ms: number }[] = [];
    let destroyed = false;
    playStartSound(
      () => ({ loadFile: (page) => { loaded.push(page); return Promise.resolve(); }, isDestroyed: () => destroyed, destroy: () => { destroyed = true; } }),
      '/app/assets/startSound.html',
      (fn, ms) => timers.push({ fn, ms }),
    );
    expect(loaded).toEqual(['/app/assets/startSound.html']);
    expect(destroyed).toBe(false);
    expect(timers.map((t) => t.ms)).toEqual([START_SOUND_MS]);
    timers[0]?.fn();
    expect(destroyed).toBe(true);
  });
});
