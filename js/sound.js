// VAULT sound engine.
//
// Plays the original generated UI sounds (assets/sounds/*.wav). Safe by
// design:
//   * the AudioContext is only created/resumed after a user gesture
//     (autoplay policy), so browsers/WebViews never block the app
//   * silent switch / suspended context simply means no sound (graceful)
//   * every load/decode/play failure is swallowed
//   * a persisted mute toggle is available (topbar button)
//   * sounds are lazy: fetched once, decoded once, cached in memory

const BASE = new URL('./../assets/sounds/', import.meta.url).href;

const SOUNDS = ['join', 'reveal', 'correct', 'strike', 'countdown', 'auth', 'open', 'fail'];

class SoundEngine {
  constructor() {
    this.ctx = null;
    this._cache = new Map();
    this._loading = new Map();
    this._unlocked = false;
    try { this._muted = localStorage.getItem('vault:sfx') === '0'; } catch { this._muted = false; }
    this.gain = 0.55;
  }

  get muted() { return this._muted; }

  // Call from a user gesture (tap) to satisfy autoplay policies.
  unlock() {
    if (this._unlocked) return;
    this._unlocked = true;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!this.ctx) this.ctx = new AC();
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    } catch (_) {}
    // Background-preload the small set so the first play is instant.
    for (const name of SOUNDS) this._load(name).catch(() => {});
  }

  setMuted(muted) {
    this._muted = muted;
    try { localStorage.setItem('vault:sfx', muted ? '0' : '1'); } catch (_) {}
  }

  toggle() { this.setMuted(!this._muted); return this._muted; }

  async _load(name) {
    if (this._cache.has(name)) return this._cache.get(name);
    if (this._loading.has(name)) return this._loading.get(name);
    const p = (async () => {
      const res = await fetch(`${BASE}${name}.wav`);
      if (!res.ok) throw new Error(`sound ${name} ${res.status}`);
      const buf = await res.arrayBuffer();
      const audio = await this.ctx.decodeAudioData(buf);
      return audio;
    })();
    this._loading.set(name, p);
    try { const a = await p; this._cache.set(name, a); return a; }
    finally { this._loading.delete(name); }
  }

  async play(name, { rate = 1, volume = 1 } = {}) {
    if (this._muted) return;
    if (!this.ctx) this.unlock();
    if (!this.ctx || this.ctx.state !== 'running') return;
    try {
      const buffer = await this._load(name);
      const src = this.ctx.createBufferSource();
      src.buffer = buffer;
      src.playbackRate.value = rate;
      const g = this.ctx.createGain();
      g.gain.value = this.gain * volume;
      src.connect(g).connect(this.ctx.destination);
      src.start();
    } catch (_) {}
  }
}

export const sfx = new SoundEngine();