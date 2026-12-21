// All sounds are synthesised with the Web Audio API (no audio files).
//   paddle  - sharp wooden "tock", brighter and louder the faster the contact
//   table   - shorter, higher "tik" off the hard top
//   net     - dull low thud
//   floor   - soft low bounce
//   point / lose / game / match / beep - short tones for the referee and countdown
// The context is created on the first user gesture (browsers block audio before that).
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export class Sound {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.enabled = true;
    this.volume = 0.8;
    this.noise = null;
    this.listener = null;   // { x, y, z } camera position, for distance falloff
    this._ac = new AbortController();
    const unlock = () => this.unlock();
    for (const ev of ['pointerdown', 'keydown', 'touchstart']) {
      window.addEventListener(ev, unlock, { signal: this._ac.signal, capture: true, passive: true });
    }
  }

  unlock() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.enabled ? this.volume : 0;
      this.master.connect(this.ctx.destination);
      // One second of white noise, reused by every percussive sound.
      const len = this.ctx.sampleRate;
      this.noise = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
  }

  setEnabled(v) { this.enabled = v; this.applyGain(); }
  setVolume(v) { this.volume = clamp(v, 0, 1); this.applyGain(); }
  applyGain() { if (this.master) this.master.gain.value = this.enabled ? this.volume : 0; }

  get ready() { return this.enabled && this.ctx && this.ctx.state === 'running'; }

  /** Quieter with distance from the camera (p: world position). */
  falloff(p) {
    if (!p || !this.listener) return 1;
    const d = Math.hypot(p.x - this.listener.x, p.y - this.listener.y, p.z - this.listener.z);
    return clamp(1.6 / (1 + d), 0.25, 1);
  }

  /** A noise burst through a band-pass filter plus a pitched sine body. */
  knock({ freq, body, q, decay, gain, when = 0 }) {
    const c = this.ctx;
    const t = c.currentTime + Math.max(0, when);
    const out = c.createGain();
    out.gain.setValueAtTime(gain, t);
    out.gain.exponentialRampToValueAtTime(0.0001, t + decay);
    out.connect(this.master);

    const src = c.createBufferSource();
    src.buffer = this.noise;
    const bp = c.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = freq;
    bp.Q.value = q;
    src.connect(bp).connect(out);
    src.start(t, Math.random() * 0.5, decay + 0.02);

    if (body) {
      const osc = c.createOscillator();
      const og = c.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(body, t);
      osc.frequency.exponentialRampToValueAtTime(body * 0.7, t + decay);
      og.gain.setValueAtTime(0.6, t);
      og.gain.exponentialRampToValueAtTime(0.0001, t + decay * 0.9);
      osc.connect(og).connect(out);
      osc.start(t);
      osc.stop(t + decay + 0.02);
    }
  }

  tone(freqs, { dur = 0.12, gap = 0.09, type = 'triangle', gain = 0.25, when = 0 } = {}) {
    const c = this.ctx;
    freqs.forEach((f, i) => {
      const t = c.currentTime + Math.max(0, when) + i * gap;
      const osc = c.createOscillator();
      const g = c.createGain();
      osc.type = type;
      osc.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(gain, t + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(g).connect(this.master);
      osc.start(t);
      osc.stop(t + dur + 0.02);
    });
  }

  // ---- game sounds (speed in m/s, p = world position, when = delay in s) ----
  paddle(speed = 5, p = null, when = 0) {
    if (!this.ready) return;
    const k = clamp(speed / 12, 0.15, 1);
    this.knock({ freq: 1400 + 1800 * k, body: 700 + 500 * k, q: 3, decay: 0.07, gain: (0.35 + 0.65 * k) * this.falloff(p), when });
  }
  table(speed = 4, p = null, when = 0) {
    if (!this.ready) return;
    const k = clamp(speed / 8, 0.1, 1);
    this.knock({ freq: 2600 + 900 * k, body: 1150 + 200 * k, q: 5, decay: 0.05, gain: (0.25 + 0.55 * k) * this.falloff(p), when });
  }
  net(speed = 3, p = null, when = 0) {
    if (!this.ready) return;
    const k = clamp(speed / 8, 0.2, 1);
    this.knock({ freq: 380, body: 140, q: 1.2, decay: 0.16, gain: 0.5 * k * this.falloff(p), when });
  }
  floor(speed = 3, p = null, when = 0) {
    if (!this.ready) return;
    const k = clamp(speed / 6, 0.1, 1);
    this.knock({ freq: 900, body: 420, q: 2, decay: 0.09, gain: 0.3 * k * this.falloff(p), when });
  }
  point(good = true) { if (this.ready) this.tone(good ? [660, 880] : [440, 330], { type: 'triangle' }); }
  game(good = true) { if (this.ready) this.tone(good ? [523, 659, 784] : [392, 330, 262], { dur: 0.18, gap: 0.12 }); }
  match(good = true) { if (this.ready) this.tone(good ? [523, 659, 784, 1047] : [392, 349, 311, 262], { dur: 0.3, gap: 0.16, gain: 0.3 }); }
  beep(high = false) { if (this.ready) this.tone([high ? 1046 : 784], { dur: 0.1, type: 'sine', gain: 0.18 }); }

  /** Plays a physics / referee event ({type, speed, p}); returns true if it made a sound. */
  event(e, when = 0) {
    switch (e.type) {
      case 'paddle': this.paddle(e.speed, e.p, when); return true;
      case 'table': case 'bounce': this.table(e.speed, e.p, when); return true;
      case 'net': this.net(e.speed, e.p, when); return true;
      case 'floor': this.floor(e.speed, e.p, when); return true;
      case 'serveHit': this.paddle(4, e.p, when); return true;
      default: return false;
    }
  }

  dispose() {
    this._ac.abort();
    if (this.ctx) this.ctx.close();
    this.ctx = null;
  }
}
