import { parseMusicXMLScore } from "../musicxml/parseScore.js";
import { buildPlayOrder } from "../form/buildPlayOrder.js";
import { mergeTies } from "./mergeTies.js";
import { buildOnsetEvents } from "./onsetEvents.js";
import { normalizeTempos } from "../musicxml/time.js";

function cloneMeasureNotesForPlayback(measure, playbackStart, pass) {
  const offset = playbackStart - measure.start;
  const notes = measure.notes.map((note) => ({
    ...note,
    playbackId: `${note.id}_m${measure.index}_p${pass}`,
    start: note.start + offset,
    end: note.end + offset,
    duration: note.end - note.start,
    displayStart: note.displayStart ?? note.start,
    displayEnd: note.displayEnd ?? note.end,
    playbackMeasureIndex: measure.index,
    pass
  }));

  // Grace note policy v2:
  // phát ngắn ngay trước onset chính gần nhất, không làm dịch timing nốt chính.
  const grace = measure.graceNotes.map((g, idx) => {
    const anchor = notes.find((n) => n.start >= g.start + offset && !n.rest) || notes[0];
    const anchorStart = anchor?.start ?? (g.start + offset);
    const graceDur = 90;
    return {
      ...g,
      rest: false,
      playbackId: `${g.id}_grace_m${measure.index}_p${pass}_${idx}`,
      start: Math.max(playbackStart, anchorStart - graceDur * (idx + 1)),
      end: Math.max(playbackStart, anchorStart - graceDur * idx),
      duration: graceDur,
      displayStart: g.displayStart ?? g.start,
      displayEnd: g.displayEnd ?? g.end,
      playbackMeasureIndex: measure.index,
      pass,
      isGracePlayback: true,
      velocity: 68
    };
  });

  return [...grace, ...notes];
}

function remapTempos(score, playbackMeasures) {
  const out = [];
  for (const pm of playbackMeasures) {
    for (const t of score.tempos) {
      if (t.tick >= pm.displayStart && t.tick < pm.displayEnd) {
        out.push({
          tick: pm.start + (t.tick - pm.displayStart),
          bpm: t.bpm
        });
      }
    }
  }
  return normalizeTempos(out.length ? out : score.tempos);
}

export function buildMuseScoreLikePlaybackTimeline(xml) {
  const score = parseMusicXMLScore(xml);
  const playOrder = buildPlayOrder(score);

  let playbackCursor = 0;
  const playbackMeasures = [];
  let playbackNotes = [];

  for (const step of playOrder) {
    const measure = score.measures[step.measureIndex];
    if (!measure || step.skipped) continue;

    playbackMeasures.push({
      displayMeasureIndex: measure.index,
      measureNumber: measure.number,
      start: playbackCursor,
      end: playbackCursor + measure.duration,
      duration: measure.duration,
      displayStart: measure.start,
      displayEnd: measure.end,
      pass: step.pass
    });

    playbackNotes.push(...cloneMeasureNotesForPlayback(measure, playbackCursor, step.pass));
    playbackCursor += measure.duration;
  }

  playbackNotes = mergeTies(playbackNotes);
  const onsetEvents = buildOnsetEvents(playbackNotes);
  const playbackTempos = remapTempos(score, playbackMeasures);

  const cursorMap = onsetEvents.map((ev, index) => ({
    index,
    playbackTick: ev.tick,
    displayTick: ev.displayTick,
    noteCount: ev.notes.length,
    measureNumber: ev.notes[0]?.measureNumber ?? null
  }));

  return {
    score,
    playOrder,
    playbackMeasures,
    playbackNotes,
    onsetEvents,
    cursorMap,
    tempos: playbackTempos,
    totalTicks: playbackCursor,
    totalDisplayTicks: score.totalDisplayTicks,
    warnings: score.warnings
  };
}
