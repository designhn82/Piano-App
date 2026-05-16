import React, { useEffect, useMemo, useRef, useState } from "react";
import PixiWaterfall from "./ui/PixiWaterfall.jsx";

const NOTE_NAMES = ["C","C#","D","D#","E","F","F#","G","G#","A","A#","B"];
const WHITE = new Set([0,2,4,5,7,9,11]);

function nameOf(midi) {
  return `${NOTE_NAMES[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`;
}

function createDemoEvents() {
  const pattern = [
    [0, [[60, 1, 520], [48, 2, 720]]],
    [360, [[64, 1, 420]]],
    [720, [[67, 1, 620], [52, 2, 620]]],
    [1080, [[72, 1, 520]]],
    [1440, [[69, 1, 440], [57, 2, 740]]],
    [1840, [[76, 1, 520]]],
    [2240, [[74, 1, 440], [50, 2, 620]]],
    [2640, [[72, 1, 620]]],
    [3040, [[67, 1, 480], [55, 2, 900]]],
    [3440, [[71, 1, 440]]],
    [3840, [[74, 1, 520], [59, 2, 720]]],
    [4240, [[79, 1, 680]]],
  ];
  return pattern.map(([tick, notes]) => ({
    tick,
    notes: notes.map(([pitch, staff, dur]) => ({ pitch, staff, start: tick, end: tick + dur }))
  }));
}

function PianoKeyboard({ activePitches = [] }) {
  const active = new Set(activePitches);
  const keys = [];
  for (let midi = 21; midi <= 108; midi += 1) {
    const pc = ((midi % 12) + 12) % 12;
    keys.push({ midi, white: WHITE.has(pc), label: nameOf(midi) });
  }
  return (
    <div className="keyboard">
      {keys.map((k) => (
        <div key={k.midi} className={["key", k.white ? "white" : "black", active.has(k.midi) ? "active" : "", k.midi < 60 ? "left" : ""].join(" ")}>
          {k.label}
        </div>
      ))}
    </div>
  );
}

export default function App() {
  const [tick, setTick] = useState(0);
  const [playing, setPlaying] = useState(true);
  const rafRef = useRef(null);
  const lastRef = useRef(null);
  const events = useMemo(createDemoEvents, []);
  const totalTicks = 4800;

  useEffect(() => {
    function loop(now) {
      if (lastRef.current == null) lastRef.current = now;
      const dt = now - lastRef.current;
      lastRef.current = now;
      if (playing) setTick((old) => (old + dt * 1.35) % totalTicks);
      rafRef.current = requestAnimationFrame(loop);
    }
    rafRef.current = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(rafRef.current);
  }, [playing]);

  const activePitches = useMemo(() => {
    return events.filter((ev) => Math.abs(ev.tick - tick) < 80).flatMap((ev) => ev.notes.map((n) => n.pitch));
  }, [events, tick]);

  const next = events.find((ev) => ev.tick >= tick) || events[0];

  return (
    <div className="app">
      <div className="header">
        <div className="title">
          <h1>Piano Engine v15.2 — Synthesia Waterfall Test</h1>
          <p>Giao diện test ổn định: waterfall loop, keyboard, nút điều khiển.</p>
        </div>
        <div className="controls">
          <button className="primary" onClick={() => setPlaying((v) => !v)}>{playing ? "Tạm dừng" : "Phát"}</button>
          <button onClick={() => setTick(0)}>Về đầu</button>
        </div>
      </div>
      <div className="status">
        <span>Tick: {Math.floor(tick)} / {totalTicks}</span>
        <span>Nốt kế tiếp: {next?.notes?.map((n) => nameOf(n.pitch)).join(" + ") || "—"}</span>
        <span>Active: {activePitches.map(nameOf).join(" + ") || "—"}</span>
      </div>
      <div className="stage">
        <PixiWaterfall events={events} currentTick={tick} activePitches={activePitches} />
      </div>
      <PianoKeyboard activePitches={activePitches} />
      <div className="log">Nếu thấy màn hình đen: bấm “Về đầu” hoặc “Phát”. Demo này loop liên tục nên luôn có nốt rơi.</div>
    </div>
  );
}
