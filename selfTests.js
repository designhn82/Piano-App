import { buildMuseScoreLikePlaybackTimeline } from "../core/timeline/buildTimeline.js";
import { STRESS_SCORE_XML } from "../samples/stressScore.js";
import { midiName } from "../core/musicxml/pitch.js";

export function runSelfTests() {
  const tl = buildMuseScoreLikePlaybackTimeline(STRESS_SCORE_XML);
  const events = tl.onsetEvents;
  const nonRest = tl.playbackNotes.filter((n) => !n.rest);

  const chordEvent = events.some((ev) => ev.notes.length >= 3);
  const lhRhEvent = events.some((ev) => new Set(ev.notes.map((n) => n.staff)).size >= 2);
  const tieMerged = nonRest.some((n) => n.wasMergedTie);
  const tupletFound = nonRest.some((n) => n.symbols?.tupletActual === 3 || n.symbols?.tuplet?.actual === 3);
  const repeatPass = tl.playbackNotes.some((n) => n.pass >= 2);

  return [
    { name: "timeline builds", pass: tl.playbackNotes.length > 0 },
    { name: "onset events generated", pass: events.length > 0 },
    { name: "chord grouped same onset", pass: chordEvent },
    { name: "LH/RH grouped same onset", pass: lhRhEvent },
    { name: "tie merged no retrigger", pass: tieMerged },
    { name: "tuplets recognized", pass: tupletFound },
    { name: "repeat pass exists", pass: repeatPass },
    { name: "midiName C4", pass: midiName(60) === "C4" }
  ];
}
