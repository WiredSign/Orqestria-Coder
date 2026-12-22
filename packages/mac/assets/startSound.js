// The start sound ("Mag"): a low D core whose overtones bloom out of it, under two seconds and quiet.
// Its hidden window (src/startSound.ts) plays it once on a cold start; the Mac's own volume and mute apply.
function playStartSound() {
  const ctx = new AudioContext();
  const t = ctx.currentTime + 0.05;
  const root = 73.42;

  const master = ctx.createGain();
  master.gain.value = 0.24;
  const compressor = ctx.createDynamicsCompressor();
  master.connect(compressor);
  compressor.connect(ctx.destination);

  // A soft stereo echo gives the room.
  const left = ctx.createDelay();
  const right = ctx.createDelay();
  left.delayTime.value = 0.19;
  right.delayTime.value = 0.26;
  const feedback = ctx.createGain();
  feedback.gain.value = 0.35;
  const damping = ctx.createBiquadFilter();
  damping.type = 'lowpass';
  damping.frequency.value = 3500;
  const merger = ctx.createChannelMerger(2);
  left.connect(damping);
  damping.connect(right);
  right.connect(feedback);
  feedback.connect(left);
  left.connect(merger, 0, 0);
  right.connect(merger, 0, 1);
  const wet = ctx.createGain();
  wet.gain.value = 0.34;
  merger.connect(wet);
  wet.connect(compressor);

  const bus = ctx.createGain();
  bus.connect(master);
  bus.connect(left);

  function tone(frequency, start, attack, end, peak, pan) {
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = frequency;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(peak, start + attack);
    gain.gain.exponentialRampToValueAtTime(0.0001, end);
    osc.connect(gain);
    if (pan) {
      const panner = ctx.createStereoPanner();
      panner.pan.value = pan;
      gain.connect(panner);
      panner.connect(bus);
    } else {
      gain.connect(bus);
    }
    osc.start(start);
    osc.stop(end + 0.05);
  }

  tone(root, t, 0.05, t + 1.8, 0.18, 0);
  [2, 3, 4, 5, 6, 8].forEach((harmonic, i) => {
    tone(root * harmonic, t + 0.15 + i * 0.08, 0.35, t + 1.7, 0.05 / (1 + i * 0.5), i % 2 ? 0.5 : -0.5);
  });
}

playStartSound();
