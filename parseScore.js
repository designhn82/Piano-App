import { PPQ, DEFAULT_TEMPO } from "../constants.js";
import { pitchToMidi } from "./pitch.js";
import { parseDirection, parseNoteSymbols, velocityFromDynamics } from "./symbols.js";
import { normalizeTempos } from "./time.js";

function durationToTicks(durationDivisions, divisions) {
  if (!durationDivisions || !divisions) return 0;
  return Math.round((Number(durationDivisions) / divisions) * PPQ);
}

function expectedMeasureTicks(timeSignature) {
  const beats = timeSignature?.beats || 4;
  const beatType = timeSignature?.beatType || 4;
  return Math.round(beats * (4 / beatType) * PPQ);
}

function parsePartMeasure({ partIndex, partId, measureEl, measureIndex, measureStart, inherited }) {
  let {
    divisions,
    timeSignature,
    currentDynamics
  } = inherited;

  const measureNumber = measureEl?.getAttribute("number") || String(measureIndex + 1);
  const implicit = measureEl?.getAttribute("implicit") === "yes";
  let cursor = measureStart;
  let maxTick = measureStart;
  let lastChordStart = measureStart;
  let staff = 1;
  let voice = 1;

  const notes = [];
  const graceNotes = [];
  const directions = [];
  const tempos = [];
  const warnings = [];
  const barlines = [];
  const attributes = {
    divisions,
    timeSignature,
    clefs: [],
    key: null
  };

  if (!measureEl) {
    return {
      notes,
      graceNotes,
      directions,
      tempos,
      warnings,
      barlines,
      attributes,
      duration: expectedMeasureTicks(timeSignature),
      divisions,
      timeSignature,
      currentDynamics,
      implicit
    };
  }

  for (const child of Array.from(measureEl.children)) {
    if (child.tagName === "attributes") {
      const d = child.querySelector("divisions");
      if (d) {
        divisions = Number(d.textContent || 1) || 1;
        attributes.divisions = divisions;
      }

      const timeEl = child.querySelector("time");
      if (timeEl) {
        timeSignature = {
          beats: Number(timeEl.querySelector("beats")?.textContent || 4),
          beatType: Number(timeEl.querySelector("beat-type")?.textContent || 4)
        };
        attributes.timeSignature = timeSignature;
      }

      const keyEl = child.querySelector("key");
      if (keyEl) {
        attributes.key = {
          fifths: Number(keyEl.querySelector("fifths")?.textContent || 0),
          mode: keyEl.querySelector("mode")?.textContent || "major"
        };
      }

      child.querySelectorAll("clef").forEach((clef) => {
        attributes.clefs.push({
          number: Number(clef.getAttribute("number") || 1),
          sign: clef.querySelector("sign")?.textContent || "G",
          line: Number(clef.querySelector("line")?.textContent || 2)
        });
      });
    }

    if (child.tagName === "direction") {
      const direction = parseDirection(child);
      directions.push({ ...direction, tick: cursor, measureIndex, measureNumber, partIndex, partId });
      if (direction.tempo) tempos.push({ tick: cursor, bpm: direction.tempo });
      if (direction.dynamics.length) currentDynamics = direction.dynamics;
    }

    if (child.tagName === "sound" && child.hasAttribute("tempo")) {
      tempos.push({ tick: cursor, bpm: Number(child.getAttribute("tempo") || DEFAULT_TEMPO) });
    }

    if (child.tagName === "backup") {
      cursor = Math.max(measureStart, cursor - durationToTicks(child.querySelector("duration")?.textContent, divisions));
    }

    if (child.tagName === "forward") {
      cursor += durationToTicks(child.querySelector("duration")?.textContent, divisions);
      maxTick = Math.max(maxTick, cursor);
    }

    if (child.tagName === "note") {
      staff = Number(child.querySelector("staff")?.textContent || staff);
      voice = Number(child.querySelector("voice")?.textContent || voice);

      const durationTicks = durationToTicks(child.querySelector("duration")?.textContent, divisions);
      const isChord = Boolean(child.querySelector("chord"));
      const isRest = Boolean(child.querySelector("rest"));
      const isGrace = Boolean(child.querySelector("grace"));
      const symbols = parseNoteSymbols(child);

      const start = isChord ? lastChordStart : cursor;
      const end = start + durationTicks;

      if (isGrace) {
        const pitchEl = child.querySelector("pitch");
        if (pitchEl) {
          graceNotes.push({
            id: `g_p${partIndex}_${measureIndex}_${graceNotes.length}`,
            grace: true,
            pitch: pitchToMidi(
              pitchEl.querySelector("step")?.textContent || "C",
              pitchEl.querySelector("octave")?.textContent || "4",
              pitchEl.querySelector("alter")?.textContent || 0
            ),
            start,
            end: start,
            displayStart: start,
            displayEnd: start,
            measureIndex,
            measureNumber,
            partIndex,
            partId,
            staff,
            voice,
            symbols
          });
        }
        warnings.push(`Measure ${measureNumber}: grace note được nhận diện và sẽ phát trước nốt chính`);
        continue;
      }

      if (isRest) {
        notes.push({
          id: `r_p${partIndex}_${measureIndex}_${notes.length}`,
          rest: true,
          pitch: 0,
          start,
          end,
          displayStart: start,
          displayEnd: end,
          duration: durationTicks,
          measureIndex,
          measureNumber,
          partIndex,
          partId,
          staff,
          voice,
          chord: false,
          symbols
        });
      } else {
        const pitchEl = child.querySelector("pitch");
        if (pitchEl) {
          notes.push({
            id: `n_p${partIndex}_${measureIndex}_${notes.length}`,
            rest: false,
            pitch: pitchToMidi(
              pitchEl.querySelector("step")?.textContent || "C",
              pitchEl.querySelector("octave")?.textContent || "4",
              pitchEl.querySelector("alter")?.textContent || 0
            ),
            start,
            end,
            displayStart: start,
            displayEnd: end,
            duration: durationTicks,
            measureIndex,
            measureNumber,
            partIndex,
            partId,
            staff,
            voice,
            chord: isChord,
            tieStart: symbols.tieStart,
            tieStop: symbols.tieStop,
            velocity: velocityFromDynamics(currentDynamics),
            symbols
          });
        }
      }

      if (!isChord) {
        lastChordStart = start;
        cursor += durationTicks;
        maxTick = Math.max(maxTick, cursor, end);
      } else {
        maxTick = Math.max(maxTick, end);
      }
    }

    if (child.tagName === "barline") {
      const repeatForward = child.querySelector('repeat[direction="forward"]');
      const repeatBackward = child.querySelector('repeat[direction="backward"]');
      const ending = child.querySelector("ending");
      const barStyle = child.querySelector("bar-style")?.textContent || null;

      if (repeatForward || repeatBackward || ending || barStyle) {
        barlines.push({
          location: child.getAttribute("location") || null,
          repeatForward: Boolean(repeatForward),
          repeatBackward: Boolean(repeatBackward),
          endingNumber: ending?.getAttribute("number") || null,
          endingType: ending?.getAttribute("type") || null,
          barStyle,
          partIndex,
          partId
        });
      }
    }
  }

  const actual = Math.max(0, maxTick - measureStart);
  const expected = expectedMeasureTicks(timeSignature);
  const duration = implicit ? actual : Math.max(actual, expected);

  return {
    notes,
    graceNotes,
    directions,
    tempos,
    warnings,
    barlines,
    attributes,
    duration,
    divisions,
    timeSignature,
    currentDynamics,
    implicit
  };
}

export function parseMusicXMLScore(xml) {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error("MusicXML parser error");

  const parts = Array.from(doc.querySelectorAll("part"));
  if (!parts.length) throw new Error("Không tìm thấy <part>");

  const partStates = parts.map(() => ({
    divisions: 1,
    timeSignature: { beats: 4, beatType: 4 },
    currentDynamics: ["mf"]
  }));

  const maxMeasures = Math.max(...parts.map((p) => Array.from(p.children).filter((x) => x.tagName === "measure").length));
  const partMeasureEls = parts.map((p) => Array.from(p.children).filter((x) => x.tagName === "measure"));

  const measures = [];
  const directions = [];
  const tempos = [{ tick: 0, bpm: DEFAULT_TEMPO }];
  const warnings = [];

  let absoluteTick = 0;
  let repeatStartMeasureIndex = 0;

  for (let measureIndex = 0; measureIndex < maxMeasures; measureIndex += 1) {
    const measureStart = absoluteTick;
    const measureParts = [];
    let measureDuration = 0;
    let measureNumber = String(measureIndex + 1);
    const allBarlines = [];
    const allNotes = [];
    const allGraceNotes = [];
    const allAttributes = [];

    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      const part = parts[partIndex];
      const partId = part.getAttribute("id") || `P${partIndex + 1}`;
      const measureEl = partMeasureEls[partIndex][measureIndex] || null;

      if (measureEl?.getAttribute("number")) measureNumber = measureEl.getAttribute("number");

      const parsed = parsePartMeasure({
        partIndex,
        partId,
        measureEl,
        measureIndex,
        measureStart,
        inherited: partStates[partIndex]
      });

      partStates[partIndex] = {
        divisions: parsed.divisions,
        timeSignature: parsed.timeSignature,
        currentDynamics: parsed.currentDynamics
      };

      measureDuration = Math.max(measureDuration, parsed.duration);
      measureParts.push(parsed);
      allNotes.push(...parsed.notes);
      allGraceNotes.push(...parsed.graceNotes);
      allBarlines.push(...parsed.barlines);
      allAttributes.push(parsed.attributes);
      directions.push(...parsed.directions);
      tempos.push(...parsed.tempos);
      warnings.push(...parsed.warnings);
    }

    if (allBarlines.some((b) => b.repeatForward)) {
      repeatStartMeasureIndex = measureIndex;
    }

    const normalizedBarlines = allBarlines.map((b) => ({
      ...b,
      repeatStartMeasureIndex
    }));

    absoluteTick += measureDuration;

    measures.push({
      index: measureIndex,
      number: measureNumber,
      start: measureStart,
      end: absoluteTick,
      duration: measureDuration,
      notes: allNotes.sort((a, b) => a.start - b.start || a.partIndex - b.partIndex || a.staff - b.staff || a.pitch - b.pitch),
      graceNotes: allGraceNotes,
      barlines: normalizedBarlines,
      attributes: allAttributes,
      parts: measureParts
    });
  }

  return {
    measures,
    displayNotes: measures.flatMap((m) => m.notes).sort((a, b) => a.start - b.start || a.partIndex - b.partIndex || a.staff - b.staff || a.pitch - b.pitch),
    graceNotes: measures.flatMap((m) => m.graceNotes),
    directions,
    tempos: normalizeTempos(tempos),
    warnings,
    totalDisplayTicks: absoluteTick,
    partCount: parts.length
  };
}
