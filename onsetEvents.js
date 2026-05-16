import { ONSET_TOLERANCE_TICKS } from "../constants.js";

export function buildOnsetEvents(notes, tolerance = ONSET_TOLERANCE_TICKS) {
  const bucket = new Map();

  for (const note of notes) {
    if (note.rest || note.pitch <= 0) continue;

    const existing = [...bucket.keys()].find((k) => Math.abs(k - note.start) <= tolerance);
    const key = existing ?? Math.round(note.start);

    if (!bucket.has(key)) bucket.set(key, []);
    bucket.get(key).push(note);
  }

  return [...bucket.entries()]
    .map(([tick, group]) => ({
      tick,
      displayTick: group[0]?.displayStart ?? tick,
      notes: group.sort((a, b) => a.partIndex - b.partIndex || a.staff - b.staff || a.voice - b.voice || a.pitch - b.pitch),
      maxEnd: Math.max(...group.map((n) => n.end)),
      minEnd: Math.min(...group.map((n) => n.end))
    }))
    .sort((a, b) => a.tick - b.tick);
}

export function activeEventAt(events, tick) {
  let active = null;
  for (const ev of events) {
    if (ev.tick <= tick + ONSET_TOLERANCE_TICKS) active = ev;
    else break;
  }
  return active;
}
