// Generate VAULT's original UI sound assets as WAV files (16-bit PCM, mono).
//
// All sounds are synthesized from scratch (oscillators + envelopes) — no
// samples, no licensed material, no network. Deterministic and legal.
//
// Run:  node scripts/generate-sounds.mjs
// Out:  assets/sounds/*.wav
//
// Design language: restrained, cinematic spy/heist UI. Short, low-volume,
// percussive blips and soft two-note confirms; nothing bombastic.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(__dirname, '..', 'assets', 'sounds');
const SAMPLE_RATE = 22050;

// ---------------------------------------------------------------- synthesis
function wav(samples) {
  const dataSize = samples.length * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);          // fmt chunk size
  buf.writeUInt16LE(1, 20);           // PCM
  buf.writeUInt16LE(1, 22);           // mono
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  let o = 44;
  for (const s of samples) {
    const v = Math.max(-1, Math.min(1, s));
    buf.writeInt16LE(Math.round(v * 32767), o);
    o += 2;
  }
  return buf;
}

function envelope(i, n, attack = 0.004, release = 0.12) {
  const a = Math.min(1, i / Math.max(1, attack * SAMPLE_RATE));
  const r = Math.min(1, (n - i) / Math.max(1, release * SAMPLE_RATE));
  return Math.max(0, Math.min(a, r));
}

function note({ freq, dur, vol = 0.5, type = 'sine', attack = 0.004, release = 0.12, detune = 0 }) {
  const n = Math.floor(dur * SAMPLE_RATE);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    let s = 0;
    if (type === 'sine') s = Math.sin(2 * Math.PI * freq * t);
    else if (type === 'saw') s = 2 * ((freq * t) % 1) - 1;
    else if (type === 'square') s = Math.sign(Math.sin(2 * Math.PI * freq * t));
    else if (type === 'triangle') s = 4 * Math.abs(((freq * t) % 1) - 0.5) - 1;
    if (detune) s += Math.sin(2 * Math.PI * (freq * (1 + detune)) * t);
    out[i] = s * vol * envelope(i, n, attack, release);
  }
  return out;
}

function mix(...tracks) {
  const len = Math.max(...tracks.map((t) => t.length));
  const out = new Float32Array(len);
  for (const t of tracks) for (let i = 0; i < t.length; i++) out[i] += t[i];
  return out;
}

function concat(...tracks) {
  const len = tracks.reduce((a, t) => a + t.length, 0);
  const out = new Float32Array(len);
  let o = 0;
  for (const t of tracks) { out.set(t, o); o += t.length; }
  return out;
}

function silence(ms) {
  return new Float32Array(Math.floor((ms / 1000) * SAMPLE_RATE));
}

// ------------------------------------------------------------------ sounds
const SOUNDS = {
  'join.wav': concat(
    note({ freq: 220, dur: 0.08, vol: 0.28, attack: 0.002, release: 0.05 }),
    silence(40),
    note({ freq: 330, dur: 0.12, vol: 0.30, attack: 0.002, release: 0.09 }),
  ),
  'reveal.wav': mix(
    note({ freq: 392, dur: 0.4, vol: 0.10, attack: 0.06, release: 0.3 }),
    note({ freq: 523, dur: 0.4, vol: 0.09, attack: 0.08, release: 0.3 }),
    note({ freq: 659, dur: 0.42, vol: 0.07, attack: 0.1, release: 0.32 }),
  ),
  'correct.wav': note({ freq: 523, dur: 0.14, vol: 0.34, type: 'triangle', attack: 0.002, release: 0.1 }),
  'strike.wav': mix(
    note({ freq: 110, dur: 0.26, vol: 0.4, type: 'saw', attack: 0.002, release: 0.2 }),
    note({ freq: 82, dur: 0.26, vol: 0.3, type: 'square', attack: 0.002, release: 0.22 }),
  ),
  'countdown.wav': note({ freq: 800, dur: 0.035, vol: 0.2, type: 'square', attack: 0.001, release: 0.025 }),
  'auth.wav': concat(
    note({ freq: 392, dur: 0.1, vol: 0.30, type: 'triangle', attack: 0.002, release: 0.08 }),
    silence(60),
    note({ freq: 523, dur: 0.2, vol: 0.32, type: 'triangle', attack: 0.002, release: 0.15 }),
  ),
  'open.wav': concat(
    note({ freq: 262, dur: 0.18, vol: 0.30, type: 'triangle', attack: 0.004, release: 0.14 }),
    note({ freq: 330, dur: 0.18, vol: 0.30, type: 'triangle', attack: 0.004, release: 0.14 }),
    note({ freq: 392, dur: 0.2, vol: 0.32, type: 'triangle', attack: 0.004, release: 0.16 }),
    note({ freq: 523, dur: 0.5, vol: 0.34, type: 'triangle', attack: 0.004, release: 0.42 }),
    mix(
      note({ freq: 1046, dur: 0.7, vol: 0.05, attack: 0.3, release: 0.4 }),
      note({ freq: 1568, dur: 0.7, vol: 0.035, attack: 0.35, release: 0.4 }),
    ),
  ),
  'fail.wav': concat(
    note({ freq: 220, dur: 0.22, vol: 0.30, type: 'saw', attack: 0.004, release: 0.16 }),
    silence(70),
    note({ freq: 165, dur: 0.34, vol: 0.30, type: 'saw', attack: 0.004, release: 0.26 }),
  ),
};

fs.mkdirSync(OUT, { recursive: true });
for (const [name, samples] of Object.entries(SOUNDS)) {
  fs.writeFileSync(path.join(OUT, name), wav(samples));
  console.log(`${name}  ${(samples.length * 2 / 1024).toFixed(1)} KB`);
}
console.log('done ->', OUT);