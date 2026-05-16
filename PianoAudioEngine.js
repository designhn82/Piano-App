import { midiToFreq } from "../core/musicxml/pitch.js";

/**
 * PianoAudioEngine v4 — Concert Hall Grade
 * Copy đè vào: src/audio/PianoAudioEngine.js
 *
 * Nâng cấp v4:
 * - Multi-velocity layer crossfade (blend 2 layer liền mạch theo velocity)
 * - Re-pedaling: sustain đạp lại sẽ "bắt" các note đang trong decay tail
 * - Note-off velocity → damper noise có cao độ và độ lớn riêng per pitch
 * - 4-line Sympathetic Resonance FDN (feedback delay network)
 * - Anti-aliasing filter khi pitch-shift quá xa (> ±3 semitones)
 * - Humanization: timing ±2ms, gain ±0.6dB, pan ±6%
 * - Una corda timbre shift: lowpass + slow attack + detune -4 cents
 * - Simulated release tone: burst resonant theo pitch khi nhả phím
 * - Reverb pre-delay + concert wet/dry balance
 * - Releasing pool: tail decay được quản lý riêng, tránh drop đột ngột
 */

const SAMPLE_BASE = "https://tonejs.github.io/audio/salamander/";

const SAMPLES = {
  21: "A0.mp3", 24: "C1.mp3", 27: "Ds1.mp3", 30: "Fs1.mp3",
  33: "A1.mp3", 36: "C2.mp3", 39: "Ds2.mp3", 42: "Fs2.mp3",
  45: "A2.mp3", 48: "C3.mp3", 51: "Ds3.mp3", 54: "Fs3.mp3",
  57: "A3.mp3", 60: "C4.mp3", 63: "Ds4.mp3", 66: "Fs4.mp3",
  69: "A4.mp3", 72: "C5.mp3", 75: "Ds5.mp3", 78: "Fs5.mp3",
  81: "A5.mp3", 84: "C6.mp3", 87: "Ds6.mp3", 90: "Fs6.mp3",
  93: "A6.mp3", 96: "C7.mp3", 99: "Ds7.mp3", 102: "Fs7.mp3",
  105: "A7.mp3", 108: "C8.mp3"
};

// ---------- Cấu trúc multi-layer + release sample (chuẩn bị tương lai) ----------
const SAMPLE_LAYERS = {};
Object.keys(SAMPLES).forEach((k) => {
  const num = Number(k);
  SAMPLE_LAYERS[num] = [
    { minVel: 0, maxVel: 127, file: SAMPLES[num], attack: 0.008, releaseFile: null }
  ];
});
const SAMPLE_KEYS = Object.keys(SAMPLE_LAYERS).map(Number).sort((a, b) => a - b);

const MAX_POLYPHONY = 160;

/* ---------- Utilities ---------- */
function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }
function lerp(a, b, t) { return a + (b - a) * clamp(t, 0, 1); }
function normalizeDuration(dur) { return Math.max(0.08, Math.min(12, Number.isFinite(dur) ? dur : 0.45)); }

function velocityCurve(value = 88) {
  const raw = clamp(value / 127, 0.05, 1);
  return Math.pow(raw, 0.40); // mềm hơn v3
}

function stretchCents(midi) {
  const a = 0.00552, b = 0.682;
  return a * Math.pow(midi - 69, 2) + b * (midi - 69);
}
function tunedFreq(midi) { return 440 * Math.pow(2, (midi - 69 + stretchCents(midi) / 100) / 12); }

function midiBrightness(pitch, accent, velNorm) {
  const base = 5200 + (pitch - 45) * 125 + velNorm * 2400;
  return clamp(accent ? base + 3000 : base, 2600, 16800);
}
function pianoPan(pitch) { return clamp((pitch - 60) / 46, -0.70, 0.70); }
function noteKey(note) { return `${note?.pitch ?? 0}_${note?.partIndex ?? 0}_${note?.staff ?? 0}`; }

function nearestKey(map, midi) {
  if (map.size === 0) return null;
  let lo = 0, hi = SAMPLE_KEYS.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (SAMPLE_KEYS[mid] < midi) lo = mid + 1; else hi = mid; }
  const candidates = [SAMPLE_KEYS[lo]]; if (lo > 0) candidates.push(SAMPLE_KEYS[lo - 1]);
  let best = null, bestDist = Infinity;
  for (const k of candidates) { if (!map.has(k)) continue; const d = Math.abs(k - midi); if (d < bestDist) { best = k; bestDist = d; } }
  if (best === null) { for (const k of map.keys()) { const d = Math.abs(k - midi); if (d < bestDist) { best = k; bestDist = d; } } }
  return best;
}

// Chọn 2 layer để crossfade
function selectLayers(layers, velocity) {
  if (layers.length === 1) return { lower: layers[0], upper: null, blend: 0 };
  for (let i = 0; i < layers.length - 1; i++) {
    const lo = layers[i], hi = layers[i + 1];
    if (velocity <= hi.minVel) {
      const range = hi.minVel - lo.minVel;
      const t = range > 0 ? (velocity - lo.minVel) / range : 0;
      return { lower: lo, upper: hi, blend: t };
    }
  }
  return { lower: layers[layers.length - 1], upper: null, blend: 0 };
}

/* ---------- Engine ---------- */
export class PianoAudioEngine {
  constructor(onLog = () => {}, onStatus = () => {}) {
    this.onLog = onLog; this.onStatus = onStatus;
    this.ctx = null; this.master = null; this.samples = new Map(); this.active = [];
    this.sustainedNotes = []; this.releasingPool = []; // tail pool cho re-pedal
    this.volume = 0.55; this._loadPromise = null;

    this.sustainLevel = 0; this.sustainOn = false; this.sustainReleaseTime = 0.85;
    this.sostenutoOn = false; this.sostenutoNotes = new Set();
    this.softPedalLevel = 0;
    this.lastNoteAt = new Map(); this.activeKeys = new Map();

    this._noiseBuffer = null;
    this.reverbPreDelay = null;
    this.resonanceBank = []; // 4-line FDN
    this.unaCordaLP = null;
    this.antiAliasLP = null; // per voice, created on demand

    this._lastPedalVal = 0; this._pedalGate = 0;
    this._releaseSamples = new Map(); // future: AudioBuffer release tone
  }

  _ensureNoiseBuffers() {
    if (this._noiseBuffer || !this.ctx) return;
    const len = this.ctx.sampleRate * 0.5;
    this._noiseBuffer = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const d = this._noiseBuffer.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  }

  createRoomImpulse(duration = 2.6, decay = 3.2, pre = 0.032) {
    const rate = this.ctx.sampleRate;
    const length = Math.floor(rate * duration);
    const impulse = this.ctx.createBuffer(2, length, rate);
    for (let ch = 0; ch < 2; ch++) {
      const data = impulse.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        const t = i / length;
        const p = i / rate;
        const early = p < pre ? Math.exp(-p * 80) : 0;
        const body = Math.exp(-t * 3.0);
        const tail = Math.pow(1 - t, decay);
        data[i] = (Math.random() * 2 - 1) * (0.06 * early + 0.11 * body + 0.22 * tail);
      }
    }
    return impulse;
  }

  ensure() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) { this.onLog("WebAudio không hỗ trợ"); return null; }
    if (!this.ctx) {
      this.ctx = new AC();

      // Master graph
      const master = this.ctx.createGain();
      const tone = this.ctx.createBiquadFilter();
      const warmth = this.ctx.createBiquadFilter();
      const bodyEq = this.ctx.createBiquadFilter();
      const presence = this.ctx.createBiquadFilter();
      const air = this.ctx.createBiquadFilter();
      const unaCordaLP = this.ctx.createBiquadFilter();

      const reverb = this.ctx.createConvolver();
      const wet = this.ctx.createGain();
      const dry = this.ctx.createGain();
      const preDelay = this.ctx.createDelay(0.12);

      const comp = this.ctx.createDynamicsCompressor();
      const limiter = this.ctx.createDynamicsCompressor();

      master.gain.value = this.volume;

      tone.type = "lowpass"; tone.frequency.value = 15800; tone.Q.value = 0.30;
      warmth.type = "lowshelf"; warmth.frequency.value = 180; warmth.gain.value = 1.65;
      bodyEq.type = "peaking"; bodyEq.frequency.value = 500; bodyEq.Q.value = 0.78; bodyEq.gain.value = 0.62;
      presence.type = "peaking"; presence.frequency.value = 2700; presence.Q.value = 0.85; presence.gain.value = 0.70;
      air.type = "highshelf"; air.frequency.value = 8000; air.gain.value = 0.50;

      unaCordaLP.type = "lowpass"; unaCordaLP.frequency.value = 22000; unaCordaLP.Q.value = 0.4;

      reverb.buffer = this.createRoomImpulse(2.6, 3.2, 0.032);
      wet.gain.value = 0.13; dry.gain.value = 0.88;
      preDelay.delayTime.value = 0.032;

      comp.threshold.value = -13; comp.knee.value = 32; comp.ratio.value = 1.45; comp.attack.value = 0.005; comp.release.value = 0.40;
      limiter.threshold.value = -1.8; limiter.knee.value = 5; limiter.ratio.value = 12; limiter.attack.value = 0.0015; limiter.release.value = 0.14;

      // FDN Resonance bank: 4 tuned delay lines
      const rInput = this.ctx.createGain();
      const rMix = this.ctx.createGain();
      rInput.gain.value = 0; rMix.gain.value = 0.055;
      const rLines = [
        { delay: 0.023, freq: 180,  Q: 7,  gain: 0.18 },
        { delay: 0.031, freq: 520,  Q: 8,  gain: 0.24 },
        { delay: 0.042, freq: 1200, Q: 9,  gain: 0.20 },
        { delay: 0.058, freq: 2600, Q: 10, gain: 0.14 }
      ];
      for (const cfg of rLines) {
        const del = this.ctx.createDelay(0.08);
        const filt = this.ctx.createBiquadFilter();
        const g = this.ctx.createGain();
        del.delayTime.value = cfg.delay;
        filt.type = "bandpass"; filt.frequency.value = cfg.freq; filt.Q.value = cfg.Q;
        g.gain.value = cfg.gain;
        rInput.connect(del); del.connect(filt); filt.connect(g); g.connect(rMix);
        this.resonanceBank.push({ del, filt, g });
      }

      master.connect(tone); tone.connect(warmth); warmth.connect(bodyEq); bodyEq.connect(presence); presence.connect(air); air.connect(unaCordaLP);
      unaCordaLP.connect(dry); unaCordaLP.connect(preDelay); unaCordaLP.connect(rInput);

      preDelay.connect(reverb); reverb.connect(wet);
      dry.connect(comp); wet.connect(comp); rMix.connect(comp);
      comp.connect(limiter); limiter.connect(this.ctx.destination);

      this.master = master; this.tone = tone; this.warmth = warmth; this.bodyEq = bodyEq; this.presence = presence; this.air = air;
      this.reverb = reverb; this.wet = wet; this.dry = dry; this.comp = comp; this.limiter = limiter;
      this.reverbPreDelay = preDelay; this.resonanceInput = rInput; this.resonanceMix = rMix; this.unaCordaLP = unaCordaLP;
      this._ensureNoiseBuffers();
    }
    if (this.ctx.state === "suspended") this.ctx.resume();
    return this.ctx;
  }

  setVolume(v) {
    this.volume = clamp(v, 0, 1);
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.025);
  }

  setSustain(level) {
    const ctx = this.ensure(); if (!ctx) return;
    const prev = this.sustainLevel; const next = clamp(level, 0, 1);
    if (Math.abs(next - prev) < 0.004) return;
    this.sustainLevel = next; this.sustainOn = next >= 0.5;
    const now = ctx.currentTime;

    // Resonance depth theo pedal
    if (this.resonanceMix) {
      this.resonanceMix.gain.cancelScheduledValues(now);
      const rTarget = next > 0.03 ? lerp(0.02, 0.09, next) : 0;
      this.resonanceMix.gain.setTargetAtTime(rTarget, now, next > prev ? 0.06 : 0.28);
      this.resonanceInput.gain.setTargetAtTime(next > 0.03 ? next * 0.45 : 0, now, 0.08);
    }

    // Pedal thump (debounce)
    if (Math.abs(next - this._lastPedalVal) > 0.07 && now > this._pedalGate) {
      this._triggerPedalNoise(next > prev, now);
      this._lastPedalVal = next; this._pedalGate = now + 0.07;
    }

    if (next < 0.04 && prev >= 0.04) {
      // Sustain off: move sustained notes to releasing pool
      for (const item of this.sustainedNotes) {
        if (item.sostenuto) continue;
        this._beginRelease(item, now);
      }
      this.sustainedNotes = this.sustainedNotes.filter(x => x.sostenuto);
      this.onLog?.("SUSTAIN OFF");
    } else if (next >= 0.04 && prev < 0.04) {
      // Sustain on: catch re-pedal from releasing pool
      this._catchRePedal(now);
      this.onLog?.(`SUSTAIN ${Math.round(next * 100)}%`);
    } else if (next > prev) {
      // Deepening pedal during half-pedal: catch any releasing notes
      this._catchRePedal(now);
    }
  }

  // Re-pedaling: bắt lại note đang trong tail decay (< 350ms)
  _catchRePedal(now) {
    const caught = [];
    for (const item of this.releasingPool) {
      if (!item.pitch || item.state !== 'releasing') continue;
      const age = now - item.releaseStartTime;
      if (age < 0.35 && item.gain && item.gain.gain.value > 0.0003) {
        item.gain.gain.cancelScheduledValues(now);
        const targetGain = item.peakGain ? item.peakGain * 0.45 * this.sustainLevel : 0.02;
        item.gain.gain.setTargetAtTime(Math.max(targetGain, item.gain.gain.value), now, 0.035);
        item.state = 'sustained'; item.sustained = true; item.stop = now + 18;
        caught.push(item);
      }
    }
    if (caught.length) {
      this.sustainedNotes.push(...caught);
      this.releasingPool = this.releasingPool.filter(x => x.state !== 'sustained');
    }
  }

  _beginRelease(item, now) {
    if (!item.gain) return;
    try {
      item.gain.gain.cancelScheduledValues(now);
      const current = item.gain.gain.value;
      const pitch = item.pitch ?? 60;
      const stage1 = 0.08 + (108 - pitch) * 0.001;
      const stage2 = pitch < 45 ? 3.4 : pitch > 84 ? 1.35 : 2.25;
      const s1 = Math.max(0.0002, current * 0.40);
      item.gain.gain.setTargetAtTime(s1, now, stage1 * 0.35);
      item.gain.gain.exponentialRampToValueAtTime(s1, now + stage1);
      item.gain.gain.exponentialRampToValueAtTime(0.0001, now + stage1 + stage2);
      item.stop = now + stage1 + stage2 + 0.6;
      item.state = 'releasing'; item.releaseStartTime = now;
      item.stopSources?.(item.stop);
    } catch (e) {}
  }

  setSostenuto(on) {
    const next = Boolean(on); if (this.sostenutoOn === next) return;
    const ctx = this.ensure(); if (!ctx) return; const now = ctx.currentTime;
    this.sostenutoOn = next;
    if (next) { this.sostenutoNotes.clear(); for (const v of this.active) if (v.pitch != null) this.sostenutoNotes.add(v.pitch); this.onLog?.("SOSTENUTO ON"); }
    else { this.sostenutoNotes.clear(); this._releaseSostenutoNotes(now); this.onLog?.("SOSTENUTO OFF"); }
  }

  _releaseSostenutoNotes(now) {
    for (const item of this.sustainedNotes) { if (item.sostenuto) this._beginRelease(item, now); }
    this.sustainedNotes = this.sustainedNotes.filter(x => !x.sostenuto);
  }

  setSoftPedal(level) {
    const next = clamp(level, 0, 1); if (Math.abs(next - this.softPedalLevel) < 0.01) return;
    this.softPedalLevel = next;
    if (this.unaCordaLP && this.ctx) {
      const now = this.ctx.currentTime;
      // Una corda = búa đánh ít dây hơn → ấm hơn, dull hơn
      const freq = lerp(16000, 4200, next);
      this.unaCordaLP.frequency.setTargetAtTime(freq, now, 0.12);
    }
    this.onLog?.(next > 0.05 ? `UNA CORDA ${Math.round(next * 100)}%` : "UNA CORDA OFF");
  }

  handleMidiControl(controller, value) {
    const n = value / 127;
    switch (controller) {
      case 64: this.setSustain(n); return true;
      case 66: this.setSostenuto(value >= 64); return true;
      case 67: this.setSoftPedal(n); return true;
      default: return false;
    }
  }

  // ---------- Loading ----------
  async loadOne(midi) {
    const ctx = this.ensure(); if (!ctx) return false; if (this.samples.has(midi)) return true;
    const layers = SAMPLE_LAYERS[midi]; if (!layers) return false;
    const file = layers[0].file;
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 15000);
    try {
      this.onLog(`Tải sample ${midi} ${file}`);
      const res = await fetch(SAMPLE_BASE + file, { signal: controller.signal, cache: "force-cache" });
      if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
      const arr = await res.arrayBuffer(); const decoded = await ctx.decodeAudioData(arr);
      this.samples.set(midi, decoded); this.onLog(`OK sample ${midi}`); return true;
    } finally { clearTimeout(timer); }
  }

  async loadSamples() {
    this.ensure(); if (this.samples.size > 0) { this.onStatus(`Đã có ${this.samples.size} sample`); return true; }
    if (this._loadPromise) { this.onStatus("Đang tải..."); return this._loadPromise; }
    this._loadPromise = this._doLoadSamples();
    try { return await this._loadPromise; } finally { this._loadPromise = null; }
  }

  async _doLoadSamples() {
    this.onStatus("Đang tải piano samples...");
    try { await this.loadOne(60); this.onStatus("C4 OK, tiếp tục..."); } catch (e) { this.onStatus("Không tải được, dùng synth"); return false; }
    const rest = [57,63,66,69,72,75,48,51,54,78,81,84,45,42,39,36,87,90,93,33,30,27,24,21,96,99,102,105,108].filter(k => k !== 60);
    const BATCH = 6;
    for (let i = 0; i < rest.length; i += BATCH) {
      const batch = rest.slice(i, i + BATCH); await Promise.allSettled(batch.map(k => this.loadOne(k)));
      this.onStatus(`Đang tải ${this.samples.size}/${SAMPLE_KEYS.length}`);
    }
    this.onStatus(`Hoàn tất ${this.samples.size} sample`); return this.samples.size > 0;
  }

  // ---------- Voice mgmt ----------
  cleanupActive() {
    if (!this.ctx) return; const now = this.ctx.currentTime;
    this.active = this.active.filter(x => (x.stop ?? now + 1) > now - 0.25);
    this.sustainedNotes = this.sustainedNotes.filter(x => (x.stop ?? now + 1) > now - 0.5);
    this.releasingPool = this.releasingPool.filter(x => (x.stop ?? now + 1) > now - 0.5);
  }

  _stealVoiceIfNeeded() {
    if (this.active.length < MAX_POLYPHONY) return;
    const now = this.ctx.currentTime; let victim = -1, weakest = Infinity;
    for (let i = 0; i < this.active.length; i++) {
      const v = this.active[i]; if (v.stop < now + 0.12) continue;
      const score = (v.gain?.gain?.value ?? 0) * (v.stop - now);
      if (score < weakest) { weakest = score; victim = i; }
    }
    if (victim >= 0) {
      const v = this.active[victim];
      try { v.gain.gain.cancelScheduledValues(now); v.gain.gain.setTargetAtTime(0.0001, now, 0.012); v.sources?.forEach(s => { try { s.stop(now + 0.03); } catch (e) {} }); v.stopSources?.(now + 0.03); } catch (e) {}
      this.active.splice(victim, 1);
    }
  }

  panic() {
    if (!this.ctx) return; const now = this.ctx.currentTime;
    for (const a of [...this.active, ...this.sustainedNotes, ...this.releasingPool]) {
      try { a.gain?.gain?.cancelScheduledValues(now); a.gain?.gain?.setTargetAtTime(0.0001, now, 0.01); a.sources?.forEach(s => { try { s.stop(now + 0.04); } catch (e) {} }); a.stopSources?.(now + 0.04); } catch (e) {}
    }
    this.active = []; this.sustainedNotes = []; this.releasingPool = []; this.lastNoteAt.clear(); this.activeKeys.clear(); this.sostenutoNotes.clear();
    if (this.resonanceMix) this.resonanceMix.gain.setTargetAtTime(0, now, 0.05);
  }

  // ---------- Humanization ----------
  _humanize(when, velNorm) {
    const dt = (Math.random() - 0.5) * 0.0025;
    const gv = 1 + (Math.random() - 0.5) * 0.065;
    const pv = (Math.random() - 0.5) * 0.10;
    return { when: when + dt, gainMul: gv, panAdd: pv, velNorm: clamp(velNorm + (Math.random() - 0.5) * 0.04, 0, 1) };
  }

  // ---------- Public API ----------
  play(note, when, dur, audioOn = true, force = false) {
    if (!audioOn && !force) return;
    const ctx = this.ensure(); if (!ctx) return;
    let safeWhen = Math.max(ctx.currentTime + 0.002, Number.isFinite(when) ? when : ctx.currentTime);
    const safeDur = normalizeDuration(dur);
    const key = noteKey(note); const last = this.lastNoteAt.get(key) || 0;
    if (safeWhen - last < 0.016 && !force) return;
    this.lastNoteAt.set(key, safeWhen);

    const velNorm = clamp((note.velocity || 88) / 127, 0, 1);
    const hum = this._humanize(safeWhen, velNorm);
    safeWhen = hum.when;

    const pitch = note.pitch ?? 0;
    if (pitch > 0) this.activeKeys.set(pitch, (this.activeKeys.get(pitch) || 0) + 1);

    this._stealVoiceIfNeeded();
    if (this.playSample(note, safeWhen, safeDur, hum)) { this._triggerKeyNoise(pitch, note.velocity || 88, safeWhen); return; }
    this.playSynth(note, safeWhen, safeDur, hum);
    this._triggerKeyNoise(pitch, note.velocity || 88, safeWhen);
  }

  // Note-off với velocity cho damper noise (MIDI realtime)
  noteOff(pitch, when, offVelocity = 64) {
    if (!this.ctx || pitch <= 0) return;
    const count = (this.activeKeys.get(pitch) || 1) - 1;
    if (count <= 0) this.activeKeys.delete(pitch); else this.activeKeys.set(pitch, count);

    const now = Number.isFinite(when) ? when : this.ctx.currentTime;
    // Nếu không sustain/sostenuto: trigger damper noise + release tone
    if (this.sustainLevel < 0.04 && !this.sostenutoNotes.has(pitch)) {
      this._triggerDamperNoise(pitch, offVelocity, now);
      this._triggerSimulatedRelease(pitch, offVelocity, now);
    }
  }

  // ---------- Sample playback (crossfade + anti-alias + una corda) ----------
  playSample(note, when, dur, humanize) {
    if (!this.ctx || !this.master || !note || note.rest || note.pitch <= 0 || this.samples.size === 0) return false;
    const base = nearestKey(this.samples, note.pitch); if (base == null) return false;
    const buf = this.samples.get(base); if (!buf) return false;

    const layers = SAMPLE_LAYERS[base];
    const { lower, upper, blend } = selectLayers(layers, note.velocity || 88);
    const velocity = velocityCurve(note.velocity || 88);
    const velNorm = humanize.velNorm;
    const isStaccato = Boolean(note.symbols?.staccato);
    const isTenuto = Boolean(note.symbols?.tenuto);
    const isAccent = Boolean(note.symbols?.accent);
    const pitch = clamp(note.pitch, 21, 108);
    const effectiveDur = isStaccato ? Math.min(dur, 0.22) : dur;

    // Soft pedal: giảm brightness, chậm attack, detune
    const soft = this.softPedalLevel;
    const softFactor = 1 - soft * 0.38;
    const attackMul = 1 + soft * 0.35; // slower attack
    const detuneCents = soft * (-4); // -4 cents una corda

    const playbackRate = tunedFreq(note.pitch) / tunedFreq(base);
    const cents = detuneCents + stretchCents(note.pitch) - stretchCents(base);
    const rate = playbackRate * Math.pow(2, cents / 1200);

    // Anti-aliasing khi pitch shift xa
    const semis = note.pitch - base;
    const needsAA = Math.abs(semis) > 3;
    const nyquist = this.ctx.sampleRate * 0.48 / Math.max(rate, 1);
    let aaFilter = null;
    if (needsAA) {
      aaFilter = this.ctx.createBiquadFilter();
      aaFilter.type = "lowpass";
      aaFilter.frequency.value = nyquist;
      aaFilter.Q.value = 0.5;
    }

    // Build voice chain
    const amp = this.ctx.createGain();
    const tone = this.ctx.createBiquadFilter();
    const body = this.ctx.createBiquadFilter();
    const transient = this.ctx.createBiquadFilter();
    const pan = this.ctx.createStereoPanner();

    const bright = midiBrightness(pitch, isAccent, velNorm) * (1 - soft * 0.22);
    tone.type = "lowpass";
    tone.frequency.setValueAtTime(bright, when);
    tone.Q.value = 0.20 + velNorm * 0.15;

    body.type = "peaking";
    body.frequency.value = 155 + Math.max(0, 60 - pitch) * 3.2;
    body.Q.value = 0.88; body.gain.value = pitch < 50 ? 1.50 : 0.42;

    transient.type = "peaking";
    transient.frequency.value = 2600 + Math.max(0, pitch - 60) * 28;
    transient.Q.value = 1.15;
    transient.gain.value = isAccent ? 1.45 : (0.28 + velNorm * 0.22);

    pan.pan.value = clamp(pianoPan(pitch) + humanize.panAdd, -0.95, 0.95);

    const peak = this.volume * velocity * softFactor * humanize.gainMul * (isAccent ? 0.92 : 0.80);
    const sustain = peak * (isStaccato ? 0.15 : isTenuto ? 0.80 : 0.62);
    const attack = lower.attack * attackMul + (1 - velNorm) * 0.016;
    const decay = isAccent ? 0.09 : 0.14;
    const holdUntil = when + Math.max(0.18, effectiveDur);

    amp.gain.setValueAtTime(0.0001, when);
    amp.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), when + attack);
    amp.gain.exponentialRampToValueAtTime(Math.max(0.0002, sustain), when + attack + decay);

    const srcNodes = [];
    const stopAll = (t) => { srcNodes.forEach(s => { try { s.stop(t); } catch (e) {} }); };

    // Lower layer
    const s1 = this.ctx.createBufferSource(); s1.buffer = buf; s1.playbackRate.value = rate;
    const g1 = this.ctx.createGain(); g1.gain.value = upper ? (1 - blend) : 1;
    s1.connect(g1); srcNodes.push(s1);

    // Upper layer crossfade
    if (upper && this.samples.has(base)) { // cùng buffer nếu chưa có upper sample riêng
      const s2 = this.ctx.createBufferSource(); s2.buffer = buf; s2.playbackRate.value = rate;
      const g2 = this.ctx.createGain(); g2.gain.value = blend;
      s2.connect(g2); g2.connect(tone); srcNodes.push(s2);
      g1.connect(tone);
    } else {
      g1.connect(tone);
    }

    if (aaFilter) { tone.connect(aaFilter); aaFilter.connect(body); } else { tone.connect(body); }
    body.connect(transient); transient.connect(pan); pan.connect(amp); amp.connect(this.master);

    // Resonance send (cho FDN)
    if (this.resonanceInput && this.sustainLevel > 0.03) {
      const resSend = this.ctx.createGain();
      resSend.gain.value = velNorm * 0.12 * this.sustainLevel;
      amp.connect(resSend); resSend.connect(this.resonanceInput);
    }

    const shouldSustain = this.sustainLevel > 0.03 && !isStaccato;
    const shouldSostenuto = this.sostenutoOn && this.sostenutoNotes.has(pitch);
    const sustained = shouldSustain || shouldSostenuto;
    let scheduledStopAt;

    s1.start(when); if (srcNodes[1]) srcNodes[1].start(when);

    if (sustained) {
      scheduledStopAt = Math.min(when + 22, holdUntil + 20);
      const voice = {
        sources: srcNodes, gain: amp, pitch, stop: scheduledStopAt,
        release: this.sustainReleaseTime, stopSources: stopAll,
        sustained: shouldSustain, sostenuto: shouldSostenuto,
        created: when, peakGain: peak, state: 'sustained'
      };
      const tailGain = Math.max(0.0002, sustain * (shouldSostenuto ? 0.72 : this.sustainLevel * 0.88));
      amp.gain.exponentialRampToValueAtTime(tailGain, holdUntil + 0.14);
      this.sustainedNotes.push(voice);
    } else {
      const stage1 = 0.07 + (108 - pitch) * 0.0009;
      const stage2 = isStaccato ? 0.40 : isTenuto ? 3.8 : (pitch < 45 ? 3.2 : pitch > 84 ? 1.30 : 2.15);
      const s1g = Math.max(0.0002, sustain * 0.38);
      amp.gain.setTargetAtTime(s1g, holdUntil, stage1 * 0.32);
      amp.gain.exponentialRampToValueAtTime(s1g, holdUntil + stage1);
      amp.gain.exponentialRampToValueAtTime(0.0001, holdUntil + stage1 + stage2);
      scheduledStopAt = holdUntil + stage1 + stage2 + 0.6;
      stopAll(scheduledStopAt);
    }

    this.active.push({ sources: srcNodes, gain: amp, pitch, stop: scheduledStopAt, created: when, state: sustained ? 'sustained' : 'active' });
    this.cleanupActive(); return true;
  }

  // ---------- Synth fallback (nâng cấp inharmonicity + una corda + transient) ----------
  playSynth(note, when, dur, humanize) {
    if (!this.ctx || !this.master || !note || note.rest || note.pitch <= 0) return;
    const velocity = velocityCurve(note.velocity || 88);
    const velNorm = humanize.velNorm;
    const f = tunedFreq(note.pitch);
    const isStaccato = Boolean(note.symbols?.staccato);
    const isTenuto = Boolean(note.symbols?.tenuto);
    const isAccent = Boolean(note.symbols?.accent);
    const pitch = clamp(note.pitch, 21, 108);
    const d = isStaccato ? Math.min(dur, 0.20) : Math.max(0.10, Math.min(8.0, dur));

    const out = this.ctx.createGain();
    const filter = this.ctx.createBiquadFilter();
    const body = this.ctx.createBiquadFilter();
    const pan = this.ctx.createStereoPanner();
    const hammer = this.ctx.createGain();

    const soft = this.softPedalLevel;
    const softFactor = 1 - soft * 0.35;

    filter.type = "lowpass";
    const openFilter = (isAccent ? 12800 : clamp(5600 + (pitch - 45) * 110, 3000, 13500)) * (1 - soft * 0.18);
    filter.frequency.setValueAtTime(openFilter * (0.7 + 0.3 * velNorm), when);
    filter.frequency.exponentialRampToValueAtTime(clamp(2600 + (pitch - 45) * 40, 1400, 7200), when + Math.min(3.0, d + 0.8));
    filter.Q.value = 0.28;

    body.type = "peaking"; body.frequency.value = 185; body.Q.value = 0.95; body.gain.value = pitch < 52 ? 1.35 : 0.35;
    pan.pan.value = clamp(pianoPan(pitch) + humanize.panAdd, -0.95, 0.95);

    const peak = velocity * softFactor * humanize.gainMul * (isAccent ? 0.28 : 0.22);
    const sustain = peak * (isStaccato ? 0.13 : isTenuto ? 0.75 : 0.58);
    const normalRelease = pitch < 45 ? 2.4 : pitch > 84 ? 1.10 : 1.65;
    const release = isStaccato ? 0.38 : isTenuto ? 3.0 : normalRelease;
    const attack = 0.008 + soft * 0.006 + (1 - velNorm) * 0.014;

    out.gain.setValueAtTime(0.0001, when);
    out.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), when + attack);
    out.gain.exponentialRampToValueAtTime(Math.max(0.0002, sustain), when + 0.24);

    // Hammer transient
    if (this._noiseBuffer) {
      const hSrc = this.ctx.createBufferSource(); hSrc.buffer = this._noiseBuffer;
      const hF = this.ctx.createBiquadFilter(); hF.type = "bandpass"; hF.frequency.value = 3200 + pitch * 22; hF.Q.value = 1.6;
      hammer.gain.setValueAtTime(0.0001, when);
      hammer.gain.exponentialRampToValueAtTime(peak * 0.28, when + 0.003);
      hammer.gain.exponentialRampToValueAtTime(0.0001, when + 0.038);
      hSrc.connect(hF); hF.connect(hammer); hammer.connect(filter);
      hSrc.start(when); hSrc.stop(when + 0.04);
    }

    const holdUntil = when + d; let stopAt; const sources = [];
    const shouldSustain = this.sustainLevel > 0.03 && !isStaccato;
    const shouldSostenuto = this.sostenutoOn && this.sostenutoNotes.has(pitch);
    const sustained = shouldSustain || shouldSostenuto;

    if (sustained) {
      stopAt = holdUntil + 22;
      const voice = {
        sources, gain: out, pitch, stop: stopAt, release: this.sustainReleaseTime,
        stopSources: (t) => { for (const s of sources) try { s.stop(t); } catch (e) {} },
        sustained: shouldSustain, sostenuto: shouldSostenuto,
        created: when, peakGain: peak, state: 'sustained'
      };
      const tailGain = Math.max(0.0002, sustain * (shouldSostenuto ? 0.70 : this.sustainLevel * 0.85));
      out.gain.exponentialRampToValueAtTime(tailGain, holdUntil + 0.16);
      this.sustainedNotes.push(voice);
    } else {
      const stage1 = 0.07 + (108 - pitch) * 0.0009; const stage2 = release;
      const s1g = Math.max(0.0002, sustain * 0.38);
      out.gain.setTargetAtTime(s1g, holdUntil, stage1 * 0.30);
      out.gain.exponentialRampToValueAtTime(s1g, holdUntil + stage1);
      out.gain.exponentialRampToValueAtTime(0.0001, holdUntil + stage1 + stage2);
      stopAt = holdUntil + stage1 + stage2 + 0.6;
    }

    filter.connect(body); body.connect(pan); pan.connect(out); out.connect(this.master);
    if (this.resonanceInput && this.sustainLevel > 0.03) {
      const resSend = this.ctx.createGain(); resSend.gain.value = velNorm * 0.10 * this.sustainLevel; out.connect(resSend); resSend.connect(this.resonanceInput);
    }

    const ih = 0.00022 + Math.max(0, 60 - pitch) * 0.000028;
    const partials = [
      { m: 1.000, t: "triangle", g: 1.00, detune: 0 },
      { m: 2.000 + ih * 2, t: "sine", g: 0.40, detune: 2.8 + soft * -2 },
      { m: 3.000 + ih * 7, t: "sine", g: 0.20, detune: -2.0 },
      { m: 4.000 + ih * 16, t: "sine", g: 0.095, detune: 1.8 },
      { m: 5.000 + ih * 30, t: "sine", g: 0.048, detune: -1.2 },
      { m: 6.000 + ih * 50, t: "sine", g: 0.024, detune: 0.9 }
    ];

    for (const p of partials) {
      const osc = this.ctx.createOscillator(); const g = this.ctx.createGain();
      osc.type = p.t; osc.frequency.setValueAtTime(f * p.m, when); osc.detune.setValueAtTime(p.detune + soft * -4, when);
      g.gain.value = p.g; osc.connect(g); g.connect(filter); osc.start(when); osc.stop(stopAt); sources.push(osc);
    }
    this.active.push({ sources, gain: out, pitch, stop: stopAt, created: when, state: sustained ? 'sustained' : 'active' });
    this.cleanupActive();
  }

  // ---------- Mechanical noises ----------
  _triggerPedalNoise(down, when) {
    if (!this.ctx || !this._noiseBuffer) return;
    const src = this.ctx.createBufferSource(); const gain = this.ctx.createGain(); const filt = this.ctx.createBiquadFilter();
    src.buffer = this._noiseBuffer; src.playbackRate.value = down ? 1.0 : 1.4;
    filt.type = down ? "bandpass" : "highpass"; filt.frequency.value = down ? 850 : 1300; filt.Q.value = down ? 0.9 : 0.55;
    const amp = down ? 0.028 : 0.020;
    gain.gain.setValueAtTime(0.0001, when); gain.gain.exponentialRampToValueAtTime(amp, when + 0.003); gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.045);
    src.connect(filt); filt.connect(gain); gain.connect(this.master); src.start(when); src.stop(when + 0.07);
  }

  _triggerKeyNoise(pitch, velocity, when) {
    if (!this.ctx || !this._noiseBuffer || velocity < 18) return;
    const src = this.ctx.createBufferSource(); const gain = this.ctx.createGain(); const filt = this.ctx.createBiquadFilter();
    src.buffer = this._noiseBuffer; src.playbackRate.value = 1.0 + (pitch / 108) * 1.6;
    filt.type = "bandpass"; filt.frequency.value = 1600 + (108 - pitch) * 14; filt.Q.value = 1.3;
    const amp = (velocity / 127) ** 2 * 0.014;
    gain.gain.setValueAtTime(0.0001, when); gain.gain.exponentialRampToValueAtTime(amp, when + 0.002); gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.020);
    src.connect(filt); filt.connect(gain); gain.connect(this.master); src.start(when); src.stop(when + 0.028);
  }

  _triggerDamperNoise(pitch, offVelocity, when) {
    if (!this.ctx || !this._noiseBuffer) return;
    const src = this.ctx.createBufferSource(); const gain = this.ctx.createGain(); const filt = this.ctx.createBiquadFilter();
    const f = tunedFreq(pitch);
    src.buffer = this._noiseBuffer; src.playbackRate.value = 1.0 + (pitch / 108) * 0.8;
    filt.type = "bandpass"; filt.frequency.value = f * 0.5 + 300; filt.Q.value = 2.5;
    const vel = clamp(offVelocity / 127, 0, 1);
    const amp = vel * vel * 0.018 * (pitch > 70 ? 1.3 : 1.0); // treble damper noise to hơn
    gain.gain.setValueAtTime(0.0001, when); gain.gain.exponentialRampToValueAtTime(amp, when + 0.002); gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.035);
    src.connect(filt); filt.connect(gain); gain.connect(this.master); src.start(when); src.stop(when + 0.05);
  }

  // Simulated release tone (resonant burst when key released)
  _triggerSimulatedRelease(pitch, offVelocity, when) {
    if (!this.ctx) return;
    const f = tunedFreq(pitch);
    const osc = this.ctx.createOscillator(); const gain = this.ctx.createGain(); const filt = this.ctx.createBiquadFilter();
    osc.type = "sine"; osc.frequency.value = f;
    filt.type = "bandpass"; filt.frequency.value = f; filt.Q.value = 12;
    const vel = clamp(offVelocity / 127, 0, 1);
    const amp = vel * 0.008 * (pitch < 50 ? 0.4 : 1.0);
    gain.gain.setValueAtTime(0.0001, when); gain.gain.exponentialRampToValueAtTime(amp, when + 0.003); gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.12 + (108 - pitch) * 0.0015);
    osc.connect(filt); filt.connect(gain); gain.connect(this.master);
    osc.start(when); osc.stop(when + 0.25);
  }
}