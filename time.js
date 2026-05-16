import { PPQ, DEFAULT_TEMPO } from "../constants.js";

export function normalizeTempos(tempos) {
  const sorted = [...tempos].sort((a, b) => a.tick - b.tick);
  const out = [];
  for (const t of sorted) {
    const last = out[out.length - 1];
    if (last && last.tick === t.tick) last.bpm = t.bpm || DEFAULT_TEMPO;
    else out.push({ tick: t.tick, bpm: t.bpm || DEFAULT_TEMPO });
  }
  return out.length ? out : [{ tick: 0, bpm: DEFAULT_TEMPO }];
}

export function ticksToSeconds(tick, tempos) {
  const map = normalizeTempos(tempos);
  let sec = 0;
  for (let i = 0; i < map.length; i += 1) {
    const cur = map[i];
    const next = map[i + 1];
    const end = next ? Math.min(next.tick, tick) : tick;
    if (end <= cur.tick) break;
    sec += ((end - cur.tick) / PPQ) * (60 / cur.bpm);
    if (end === tick) break;
  }
  return sec;
}

export function secondsToTicks(sec, tempos) {
  const map = normalizeTempos(tempos);
  let remaining = sec;
  for (let i = 0; i < map.length; i += 1) {
    const cur = map[i];
    const next = map[i + 1];
    const end = next ? next.tick : Infinity;
    const secPerTick = (60 / cur.bpm) / PPQ;
    const segmentSeconds = (end - cur.tick) * secPerTick;
    if (remaining <= segmentSeconds) return Math.floor(cur.tick + remaining / secPerTick);
    remaining -= segmentSeconds;
  }
  const last = map[map.length - 1] || { tick: 0, bpm: DEFAULT_TEMPO };
  return Math.floor(last.tick + remaining / ((60 / last.bpm) / PPQ));
}
