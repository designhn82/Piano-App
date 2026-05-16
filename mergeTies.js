export function mergeTies(notes) {
  const sorted = [...notes].sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  const out = [];
  const open = new Map();

  for (const note of sorted) {
    if (note.rest || note.pitch <= 0) {
      out.push(note);
      continue;
    }

    const key = `${note.pitch}_${note.staff}_${note.voice}`;

    if (note.tieStop && open.has(key)) {
      const previous = open.get(key);
      previous.end = Math.max(previous.end, note.end);
      previous.duration = previous.end - previous.start;
      previous.tieStart = false;
      previous.tieStop = false;
      previous.wasMergedTie = true;
      if (!note.tieStart) open.delete(key);
      continue;
    }

    const copy = { ...note };
    out.push(copy);

    if (copy.tieStart) {
      open.set(key, copy);
    }
  }

  return out.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
}
