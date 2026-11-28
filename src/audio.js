/**
 * KifuDrill — Web Audio API Procedural Kaya-Wood Stone Clack Synthesizer
 * Zero external audio assets. Synthesizes crisp slate/clamshell impact on kaya wood.
 */

export class StoneAudio {
  constructor() {
    this.muted = false;
    this._ctx = null;
  }

  _ensureCtx() {
    if (this.muted) return null;
    if (typeof window === 'undefined') return null;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this._ctx) {
      this._ctx = new AudioCtx();
    }
    if (this._ctx.state === 'suspended') {
      this._ctx.resume().catch(() => {});
    }
    return this._ctx;
  }

  _triggerClack(ctx, startTime, gainScale = 1.0, pitchShift = 1.0) {
    // 1. Short crisp noise transient (stone-on-wood slap)
    const sampleRate = ctx.sampleRate;
    const dur = 0.028;
    const bufferSize = Math.max(1, Math.floor(sampleRate * dur));
    const buffer = ctx.createBuffer(1, bufferSize, sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < bufferSize; i++) {
      const env = Math.exp((-i / bufferSize) * 7.5);
      data[i] = (Math.random() * 2 - 1) * env;
    }

    const noise = ctx.createBufferSource();
    noise.buffer = buffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(2150 * pitchShift, startTime);
    filter.Q.setValueAtTime(1.8, startTime);

    const noiseGain = ctx.createGain();
    noiseGain.gain.setValueAtTime(0.42 * gainScale, startTime);
    noiseGain.gain.exponentialRampToValueAtTime(0.001, startTime + dur);

    noise.connect(filter);
    filter.connect(noiseGain);
    noiseGain.connect(ctx.destination);
    noise.start(startTime);

    // 2. Warm kaya-wood body resonance thud
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(245 * pitchShift, startTime);
    osc.frequency.exponentialRampToValueAtTime(105 * pitchShift, startTime + 0.048);

    const oscGain = ctx.createGain();
    oscGain.gain.setValueAtTime(0.24 * gainScale, startTime);
    oscGain.gain.exponentialRampToValueAtTime(0.001, startTime + 0.052);

    osc.connect(oscGain);
    oscGain.connect(ctx.destination);
    osc.start(startTime);
    osc.stop(startTime + 0.055);
  }

  playStone(isCapture = false) {
    const ctx = this._ensureCtx();
    if (!ctx) return;
    const now = ctx.currentTime;
    const jitter = 0.94 + Math.random() * 0.12;
    this._triggerClack(ctx, now, 1.0, jitter);
    if (isCapture) {
      // Subtle secondary stone-in-bowl clink when stones are captured
      this._triggerClack(ctx, now + 0.068, 0.55, jitter * 1.28);
    }
  }

  playSolved() {
    const ctx = this._ensureCtx();
    if (!ctx) return;
    const now = ctx.currentTime;
    const freqs = [523.25, 659.25]; // Gentle C5 -> E5 wood-chime
    freqs.forEach((f, idx) => {
      const t = now + idx * 0.085;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(f, t);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.08, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.24);
    });
  }

  playBlunder() {
    const ctx = this._ensureCtx();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(210, now);
    osc.frequency.exponentialRampToValueAtTime(145, now + 0.16);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.11, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.19);
  }
}
