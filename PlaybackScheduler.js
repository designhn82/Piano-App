import { LOOKAHEAD_SECONDS } from "../core/constants.js";
import { ticksToSeconds, secondsToTicks } from "../core/musicxml/time.js";

export class PlaybackScheduler {
  constructor(audio) {
    this.audio = audio;
    this.scheduled = new Set();
  }

  clear() {
    this.scheduled.clear();
  }

  schedule({ elapsedSeconds, speed, tempos, events, audioStartSeconds, playing, audioOn }) {
    const ctx = this.audio.ctx;
    if (!ctx || !playing || !audioOn) return;

    const startTick = secondsToTicks(elapsedSeconds * speed, tempos);
    const endTick = secondsToTicks((elapsedSeconds + LOOKAHEAD_SECONDS) * speed, tempos);

    for (const event of events) {
      if (event.tick < startTick - 120 || event.tick > endTick + 120) continue;

      const eventSeconds = ticksToSeconds(event.tick, tempos) / speed;
      if (eventSeconds < elapsedSeconds - 0.02 || eventSeconds > elapsedSeconds + LOOKAHEAD_SECONDS) continue;

      const when = Math.max(ctx.currentTime + 0.004, audioStartSeconds + eventSeconds);

      for (const note of event.notes) {
        const id = `${note.playbackId || note.id}_${note.start}_${note.pitch}`;
        if (this.scheduled.has(id)) continue;
        const endSeconds = ticksToSeconds(note.end, tempos) / speed;
        this.audio.play(note, when, Math.max(0.05, endSeconds - eventSeconds), audioOn);
        this.scheduled.add(id);
      }
    }
  }
}
