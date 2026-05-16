import React, { useEffect, useMemo, useRef, useState } from "react";
import OSMD from "opensheetmusicdisplay";
import { STRESS_SCORE_XML } from "../samples/stressScore.js";
import { buildMuseScoreLikePlaybackTimeline } from "../core/timeline/buildTimeline.js";
import { ticksToSeconds, secondsToTicks } from "../core/musicxml/time.js";
import { activeEventAt } from "../core/timeline/onsetEvents.js";
import { midiName } from "../core/musicxml/pitch.js";
import { readXmlFile } from "../core/reader.js";
import { PianoAudioEngine } from "../audio/PianoAudioEngine.js";
import { PlaybackScheduler } from "../audio/PlaybackScheduler.js";
import { runSelfTests } from "../tests/selfTests.js";
import PixiWaterfall from "./PixiWaterfall.jsx";

const OpenSheetMusicDisplay = OSMD.OpenSheetMusicDisplay || OSMD;

const WHITE_PITCHES = new Set([0, 2, 4, 5, 7, 9, 11]);
const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

function keyLabel(midi) {
  const name = NOTE_NAMES[((midi % 12) + 12) % 12];
  const octave = Math.floor(midi / 12) - 1;
  return `${name}${octave}`;
}

function PianoKeyboard88({ activePitches = [], previewPitches = [], onKeyPress = () => {}, onKeyRelease = () => {} }) {
  const active = new Set(activePitches);
  const preview = new Set(previewPitches);
  const keys = [];
  for (let midi = 21; midi <= 108; midi += 1) {
    const pc = ((midi % 12) + 12) % 12;
    const isWhite = WHITE_PITCHES.has(pc);
    keys.push({ midi, isWhite, label: keyLabel(midi) });
  }

  return (
    <div className="keyboard-wrap">
      <div className="keyboard-88">
        {keys.map((k) => (
          <button
            key={k.midi}
            type="button"
            className={[
              "piano-key",
              k.isWhite ? "white-key" : "black-key",
              active.has(k.midi) ? "active-key" : "",
              preview.has(k.midi) ? "preview-key" : ""
            ].join(" ")}
            title={k.label}
            onMouseDown={() => onKeyPress(k.midi)}
            onMouseUp={() => onKeyRelease(k.midi)}
            onMouseLeave={() => onKeyRelease(k.midi)}
            onTouchStart={(e) => { e.preventDefault(); onKeyPress(k.midi); }}
            onTouchEnd={(e) => { e.preventDefault(); onKeyRelease(k.midi); }}
          >
            <span>{k.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function libraryLetter(name = "") {
  const cleaned = String(name)
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  const match = cleaned.match(/[A-Za-z]/);
  if (!match) return "#";
  return match[0].toUpperCase();
}

function groupLibraryByLetter(items) {
  const groups = {};
  for (const item of items) {
    const letter = libraryLetter(item.name);
    if (!groups[letter]) groups[letter] = [];
    groups[letter].push(item);
  }
  return Object.entries(groups)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([letter, values]) => ({
      letter,
      items: values.sort((x, y) => String(x.name).localeCompare(String(y.name)))
    }));
}

function midiToKeyPercent(midi) {
  const clamped = Math.max(21, Math.min(108, midi));
  return ((clamped - 21) / 87) * 100;
}

function parsePedalEventsFromXml(xmlText, tl) {
  const events = [];
  if (!xmlText || !tl?.score?.measures?.length) return events;

  try {
    const doc = new DOMParser().parseFromString(xmlText, "application/xml");
    if (doc.querySelector("parsererror")) return events;

    const part = doc.querySelector("part");
    if (!part) return events;

    let currentDivisions = 1;
    const xmlMeasures = Array.from(part.querySelectorAll(":scope > measure"));

    xmlMeasures.forEach((measureEl, measureIndex) => {
      const scoreMeasure = tl.score.measures[measureIndex];
      if (!scoreMeasure) return;

      const attrDiv = measureEl.querySelector(":scope > attributes > divisions");
      if (attrDiv?.textContent) {
        const parsed = Number(attrDiv.textContent.trim());
        if (Number.isFinite(parsed) && parsed > 0) currentDivisions = parsed;
      }

      let cursorDiv = 0;

      Array.from(measureEl.children).forEach((child) => {
        const tag = child.localName;

        if (tag === "backup") {
          const d = Number(child.querySelector("duration")?.textContent || 0);
          cursorDiv = Math.max(0, cursorDiv - d);
          return;
        }

        if (tag === "forward") {
          const d = Number(child.querySelector("duration")?.textContent || 0);
          cursorDiv += Math.max(0, d);
          return;
        }

        if (tag === "note") {
          if (!child.querySelector("chord")) {
            const d = Number(child.querySelector("duration")?.textContent || 0);
            cursorDiv += Math.max(0, d);
          }
          return;
        }

        if (tag === "direction") {
          const offset = Number(child.querySelector(":scope > offset")?.textContent || 0);
          const atDiv = Math.max(0, cursorDiv + (Number.isFinite(offset) ? offset : 0));
          const localTicks = (atDiv / currentDivisions) * 480;

          child.querySelectorAll("pedal").forEach((pedal) => {
            const type = (pedal.getAttribute("type") || "").toLowerCase();
            if (!type) return;

            let on = null;
            if (type === "start" || type === "continue" || type === "change") on = true;
            if (type === "stop" || type === "discontinue") on = false;
            if (on === null) return;

            events.push({
              displayMeasureIndex: scoreMeasure.index ?? measureIndex,
              displayTick: (scoreMeasure.start ?? 0) + localTicks,
              on,
              type,
              measureNumber: scoreMeasure.number ?? scoreMeasure.measureNumber ?? measureIndex + 1
            });
          });
        }
      });
    });

    return events.sort((a, b) => a.displayMeasureIndex - b.displayMeasureIndex || a.displayTick - b.displayTick);
  } catch {
    return events;
  }
}

function pedalStateForPlaybackTick(tick, tl, pedalEvents) {
  if (!pedalEvents?.length || !tl?.playbackMeasures?.length) return false;

  const pm = tl.playbackMeasures.find((m) => tick >= m.start && tick < m.end);
  if (!pm) return false;

  const displayMeasureIndex = pm.displayMeasureIndex;
  if (!Number.isInteger(displayMeasureIndex)) return false;

  const displayMeasure = tl.score?.measures?.[displayMeasureIndex];
  const displayTick = (displayMeasure?.start ?? 0) + Math.max(0, tick - pm.start);

  let state = false;
  for (const ev of pedalEvents) {
    if (ev.displayMeasureIndex > displayMeasureIndex) break;
    if (
      ev.displayMeasureIndex < displayMeasureIndex ||
      (ev.displayMeasureIndex === displayMeasureIndex && ev.displayTick <= displayTick + 1)
    ) {
      state = ev.on;
    }
  }
  return state;
}

function WaterfallRoll({ events = [], currentTick = 0, totalTicks = 1, activePitches = [], practiceMode = false, targetEvent = null }) {
  const windowBefore = 360;
  const windowAfter = 3840;
  const visible = events.filter((ev) => ev.tick >= currentTick - windowBefore && ev.tick <= currentTick + windowAfter);

  return (
    <div className="waterfall-real">
      <div className="waterfall-header">
        <span>{practiceMode ? "Synthesia Practice Mode" : "Waterfall / Piano Roll"}</span>
        <em>{visible.length} events visible</em>
      </div>
      <div className="hit-line" />
      <div className="waterfall-lanes">
        {visible.flatMap((ev, eventIndex) =>
          ev.notes.map((note, noteIndex) => {
            const x = midiToKeyPercent(note.pitch);
            const y = 88 - ((ev.tick - currentTick) / windowAfter) * 82;
            const h = Math.max(10, Math.min(90, ((note.end - note.start) / 960) * 42));
            const isActive = activePitches.includes(note.pitch);
            const isTarget = practiceMode && targetEvent?.tick === ev.tick;
            return (
              <div
                key={`${ev.tick}_${note.pitch}_${eventIndex}_${noteIndex}`}
                className={[
                  "fall-note",
                  isActive ? "fall-active" : "",
                  isTarget ? "fall-target" : "",
                  note.staff === 2 ? "fall-left" : "fall-right"
                ].join(" ")}
                style={{
                  left: `${x}%`,
                  top: `${y}%`,
                  height: `${h}px`
                }}
                title={`${keyLabel(note.pitch)} tick ${ev.tick}`}
              >
                <span>{keyLabel(note.pitch)}</span>
              </div>
            );
          })
        )}
      </div>
      <div className="waterfall-key-guides">
        {Array.from({ length: 88 }).map((_, i) => (
          <i key={i} style={{ left: `${(i / 87) * 100}%` }} />
        ))}
      </div>
    </div>
  );
}

export default function PlaybackLab() {
  const sheetRef = useRef(null);
  const sheetBoxRef = useRef(null);
  const fileRef = useRef(null);
  const libraryImportRef = useRef(null);
  const osmdRef = useRef(null);
  const audioRef = useRef(null);
  const schedulerRef = useRef(null);
  const startPerfRef = useRef(0);
  const pausedSecRef = useRef(0);
  const audioStartRef = useRef(0);
  const cursorStepRef = useRef(0);
  const lastCursorTargetRef = useRef(-1);
  const lastScrollAtRef = useRef(0);
  
  // BẢN ĐỒ TỌA ĐỘ CURSOR TĨNH TUYỆT ĐỐI CHỐNG LỖI VÒNG LẶP
  const osmdCursorMapRef = useRef([]);

  const [xml, setXml] = useState(() => localStorage.getItem("piano:lastXml") || STRESS_SCORE_XML);
  const [fileName, setFileName] = useState(() => localStorage.getItem("piano:lastFileName") || "MuseScore-like Playback Stress");
  const [playing, setPlaying] = useState(false);
  const [currentTick, setCurrentTick] = useState(0);
  const [volume, setVolume] = useState(0.55);
  const [speed, setSpeed] = useState(1);
  const [audioOn, setAudioOn] = useState(true);
  const [autoScroll, setAutoScroll] = useState(true);
  const [zoom, setZoom] = useState(0.82);
  const [latency, setLatency] = useState(() => Number(localStorage.getItem("piano:latency") || "0.08"));
  
  const [status, setStatus] = useState("Sẵn sàng");
  const [sampleStatus, setSampleStatus] = useState("Chưa tải sample");
  const [cursorStatus, setCursorStatus] = useState("Cursor chưa render");
  const [saveStatus, setSaveStatus] = useState(() => localStorage.getItem("piano:lastXml") ? "Đã có bản lưu" : "Chưa lưu");
  const [scoreLibrary, setScoreLibrary] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("piano:scoreLibrary") || "[]");
    } catch {
      return [];
    }
  });
  const [log, setLog] = useState([]);
  const [showDebug, setShowDebug] = useState(false);
  const [showPanels, setShowPanels] = useState(false);
  const [openLetters, setOpenLetters] = useState({});
  const [practiceNotes, setPracticeNotes] = useState([]);
  const [midiStatus, setMidiStatus] = useState("MIDI chưa kết nối");
  const [micStatus, setMicStatus] = useState("Micro chưa bật");
  const [inputMode, setInputMode] = useState("none");
  const [practiceStepMode, setPracticeStepMode] = useState(false);
  const [practiceStepIndex, setPracticeStepIndex] = useState(0);
  const [practiceHitSet, setPracticeHitSet] = useState([]);
  const [sustain, setSustain] = useState(false);
  const [autoPedal, setAutoPedal] = useState(true);
  const micRef = useRef(null);
  const activePracticeRef = useRef(new Set());
  const pedalStateRef = useRef(false);
  const shiftPedalPreviousRef = useRef(false);

  const addLog = (x) => setLog((list) => [x, ...list].slice(0, 16));

  function applySustain(on, source = "manual") {
    const next = Boolean(on);
    pedalStateRef.current = next;
    setSustain(next);
    audioRef.current?.setSustain?.(next);
    if (source !== "frame") addLog(`SUSTAIN ${next ? "ON" : "OFF"} ${source}`);
  }

  function updateAutoPedal(realTick) {
    if (!autoPedal || practiceStepMode) return;
    const next = pedalStateForPlaybackTick(realTick, tl, pedalEvents);
    if (next !== pedalStateRef.current) {
      applySustain(next, "auto XML");
    }
  }


  const handleLatencyChange = (e) => {
    const val = Number(e.target.value);
    setLatency(val);
    localStorage.setItem("piano:latency", val);
  };

  function persistLibrary(nextLibrary) {
    localStorage.setItem("piano:scoreLibrary", JSON.stringify(nextLibrary));
    setScoreLibrary(nextLibrary);
  }

  function saveCurrentScore() {
    try {
      const id = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
      const item = {
        id,
        name: fileName || "Untitled Score",
        xml,
        savedAt: new Date().toISOString()
      };

      const next = [item, ...scoreLibrary.filter((x) => x.name !== item.name)].slice(0, 50);
      persistLibrary(next);

      localStorage.setItem("piano:lastXml", xml);
      localStorage.setItem("piano:lastFileName", fileName);
      openLetterForName(item.name);
      setSaveStatus(`Đã lưu vào thư viện: ${item.name}`);
      addLog(`ĐÃ LƯU VÀO THƯ VIỆN: ${item.name}`);
    } catch (e) {
      setSaveStatus("Lưu thất bại");
      addLog(`LỖI LƯU: ${e.message || e}`);
    }
  }

  function loadLibraryScore(id) {
    const item = scoreLibrary.find((x) => x.id === id);
    if (!item) return;

    stop();
    setXml(item.xml);
    setFileName(item.name);
    localStorage.setItem("piano:lastXml", item.xml);
    localStorage.setItem("piano:lastFileName", item.name);
    openLetterForName(item.name);
    setSaveStatus(`Đã mở: ${item.name}`);
    addLog(`MỞ TỪ THƯ VIỆN: ${item.name}`);
  }

  function deleteLibraryScore(id) {
    const item = scoreLibrary.find((x) => x.id === id);
    const next = scoreLibrary.filter((x) => x.id !== id);
    persistLibrary(next);
    setSaveStatus(item ? `Đã xóa: ${item.name}` : "Đã xóa");
    addLog(item ? `XÓA KHỎI THƯ VIỆN: ${item.name}` : "XÓA KHỎI THƯ VIỆN");
  }

  function clearSavedScore() {
    try {
      localStorage.removeItem("piano:lastXml");
      localStorage.removeItem("piano:lastFileName");
      setSaveStatus("Đã xóa bản mở gần nhất");
      addLog("ĐÃ XÓA BẢN MỞ GẦN NHẤT");
    } catch (e) {
      setSaveStatus("Xóa thất bại");
      addLog(`LỖI XÓA: ${e.message || e}`);
    }
  }

  function downloadXml(name, content) {
    const blob = new Blob([content], { type: "application/vnd.recordare.musicxml+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safe = (name || "score.musicxml").replace(/\.(mxl|xml|musicxml)$/i, "");
    a.href = url;
    a.download = `${safe || "score"}.musicxml`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    addLog(`ĐÃ TẢI XUỐNG: ${safe || "score"}.musicxml`);
  }

  function downloadCurrentXml() {
    downloadXml(fileName, xml);
  }

  function exportLibraryJson() {
    const blob = new Blob([JSON.stringify(scoreLibrary, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "piano-score-library.json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    addLog("ĐÃ XUẤT THƯ VIỆN JSON");
  }

  if (!audioRef.current) {
    audioRef.current = new PianoAudioEngine(addLog, setSampleStatus);
    schedulerRef.current = new PlaybackScheduler(audioRef.current);
  }

  const timeline = useMemo(() => {
    try {
      return { ok: true, data: buildMuseScoreLikePlaybackTimeline(xml), error: "" };
    } catch (e) {
      return { ok: false, data: buildMuseScoreLikePlaybackTimeline(STRESS_SCORE_XML), error: e.message || String(e) };
    }
  }, [xml]);

  const tests = useMemo(() => runSelfTests(), []);
  const tl = timeline.data;
  const pedalEvents = useMemo(() => parsePedalEventsFromXml(xml, tl), [xml, tl]);

  // Lọc ra các Event Audio THỰC SỰ có nốt nhạc để ngăn chặn "Bóng ma" chạy lặp vô tận khi bài đã hết nốt.
  const lastValidTick = useMemo(() => {
    let lastTick = 0;
    for (const ev of tl.onsetEvents) {
      if (ev.notes.length > 0) lastTick = ev.tick;
    }
    return lastTick;
  }, [tl]);

  const timelineActiveEvent = activeEventAt(tl.onsetEvents, currentTick);
  const practiceTargetEvent = tl.onsetEvents[Math.min(practiceStepIndex, Math.max(0, tl.onsetEvents.length - 1))] || null;
  const activeEvent = practiceStepMode ? practiceTargetEvent : timelineActiveEvent;
  const activeNotes = activeEvent?.notes?.map((n) => `${midiName(n.pitch)}(P${(n.partIndex ?? 0) + 1}/S${n.staff})`) || [];
  const activePitches = activeEvent?.notes?.map((n) => n.pitch) || [];
  const groupedLibrary = useMemo(() => groupLibraryByLetter(scoreLibrary), [scoreLibrary]);
  const expectedPracticePitches = useMemo(() => {
    if (!practiceTargetEvent) return [];
    return Array.from(new Set(practiceTargetEvent.notes.map((n) => n.pitch))).sort((a, b) => a - b);
  }, [practiceTargetEvent]);

  const previewPitches = useMemo(() => {
    const baseTick = practiceStepMode && practiceTargetEvent ? practiceTargetEvent.tick : currentTick;
    const next = tl.onsetEvents.find((ev) => ev.tick >= baseTick - 8);
    if (!next) return [];
    return Array.from(new Set(next.notes.map((n) => n.pitch)));
  }, [tl, currentTick, practiceStepMode, practiceTargetEvent]);

  function toggleLetter(letter) {
    setOpenLetters((old) => ({ ...old, [letter]: !old[letter] }));
  }

  function openLetterForName(name) {
    const letter = libraryLetter(name);
    setOpenLetters((old) => ({ ...old, [letter]: true }));
  }

  function registerPracticeNote(midi, source = "keyboard") {
    activePracticeRef.current.add(midi);
    setPracticeNotes(Array.from(activePracticeRef.current));
    addLog(`INPUT ${source}: ${midiName(midi)}`);
  }

  function releasePracticeNote(midi) {
    activePracticeRef.current.delete(midi);
    setPracticeNotes(Array.from(activePracticeRef.current));
  }

  function startPracticeStepMode() {
    setPlaying(false);
    audioRef.current.panic();
    schedulerRef.current.clear();
    setPracticeStepMode(true);
    setPracticeStepIndex(0);
    setPracticeHitSet([]);
    seek(tl.onsetEvents[0]?.tick || 0);
    addLog("PRACTICE STEP ON");
  }

  function stopPracticeStepMode() {
    setPracticeStepMode(false);
    setPracticeHitSet([]);
    addLog("PRACTICE STEP OFF");
  }

  function advancePracticeIfCorrect(midi) {
    if (!practiceStepMode || !practiceTargetEvent) return;

    const expected = Array.from(new Set(practiceTargetEvent.notes.map((n) => n.pitch))).sort((a, b) => a - b);
    if (!expected.includes(midi)) {
      addLog(`SAI NỐT: ${midiName(midi)} | Cần: ${expected.map(midiName).join(" + ")}`);
      return;
    }

    const nextHits = Array.from(new Set([...practiceHitSet, midi])).sort((a, b) => a - b);
    setPracticeHitSet(nextHits);

    const complete = expected.every((p) => nextHits.includes(p));
    if (!complete) {
      addLog(`ĐÚNG 1 PHẦN: ${nextHits.map(midiName).join(" + ")} / ${expected.map(midiName).join(" + ")}`);
      return;
    }

    const nextIndex = Math.min(practiceStepIndex + 1, tl.onsetEvents.length - 1);
    setPracticeHitSet([]);
    setPracticeStepIndex(nextIndex);
    const nextTick = tl.onsetEvents[nextIndex]?.tick ?? tl.totalTicks;
    seek(nextTick);
    addLog(`ĐÚNG → NEXT ${nextIndex + 1}/${tl.onsetEvents.length}`);
  }

  function playPracticeKey(midi) {
    const ctx = audioRef.current.ensure();
    if (!ctx) return;
    audioRef.current.play({ pitch: midi, rest: false, velocity: 104, symbols: { tenuto: true } }, ctx.currentTime + 0.01, 2.15, true, true);
    registerPracticeNote(midi, "phím ảo");
    advancePracticeIfCorrect(midi);
  }

  function checkMidiEnvironment() {
    const isLocalhost = ["localhost", "127.0.0.1", "::1"].includes(window.location.hostname);
    const isHttps = window.location.protocol === "https:";
    const secure = window.isSecureContext || isLocalhost || isHttps;
    const hasWebMidi = Boolean(navigator.requestMIDIAccess);

    if (!secure) {
      setMidiStatus("Web MIDI cần localhost hoặc HTTPS. Hãy mở http://localhost:5173 trên máy đang chạy app.");
      return false;
    }

    if (!hasWebMidi) {
      setMidiStatus("Trình duyệt chưa có Web MIDI. Dùng Chrome/Edge desktop, không dùng tab qua IP mạng nếu không có HTTPS.");
      return false;
    }

    setMidiStatus("Môi trường MIDI OK. Có thể bấm Kết nối MIDI.");
    return true;
  }

  async function connectMidiInput() {
    if (!checkMidiEnvironment()) {
      return;
    }

    try {
      const access = await navigator.requestMIDIAccess({ sysex: false });
      const inputs = Array.from(access.inputs.values());

      if (!inputs.length) {
        setMidiStatus("Không thấy MIDI. Bluetooth MIDI cần pair trong Windows/macOS trước.");
        return;
      }

      inputs.forEach((input) => {
        input.onmidimessage = (event) => {
          const [status, note, velocity] = event.data;
          const command = status & 0xf0;

          if (command === 0xb0 && note === 64) {
            setAutoPedal(false);
            applySustain(velocity >= 64, `MIDI pedal ${input.name || ""}`.trim());
            return;
          }

          if (command === 0x90 && velocity > 0) {
            registerPracticeNote(note, `MIDI ${input.name || ""}`.trim());
            advancePracticeIfCorrect(note);
          }

          if (command === 0x80 || (command === 0x90 && velocity === 0)) {
            releasePracticeNote(note);
          }
        };
      });

      setInputMode("midi");
      setMidiStatus(`Đã kết nối ${inputs.length} MIDI input`);
      addLog(`MIDI CONNECTED: ${inputs.map((x) => x.name).join(", ")}`);
    } catch (e) {
      setMidiStatus(`MIDI lỗi: ${e.message || e}`);
    }
  }

  async function startMicListening() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const ctx = audioRef.current.ensure();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 4096;
      source.connect(analyser);

      micRef.current = { stream, analyser };
      setInputMode("mic");
      setMicStatus("Micro đang bật - bước sau sẽ thêm nhận diện cao độ/nốt");
      addLog("MIC ON");
    } catch (e) {
      setMicStatus(`Không bật được micro: ${e.message || e}`);
    }
  }

  function stopMicListening() {
    micRef.current?.stream?.getTracks?.().forEach((t) => t.stop());
    micRef.current = null;
    if (inputMode === "mic") setInputMode("none");
    setMicStatus("Micro đã tắt");
    addLog("MIC OFF");
  }
  
  const currentMeasure = (tl.playbackMeasures.find((m) => currentTick >= m.start && currentTick < m.end) || { measureNumber: "—" }).measureNumber;

  useEffect(() => {
    audioRef.current.setVolume(volume);
  }, [volume]);

  useEffect(() => {
    const down = (e) => {
      if (e.repeat) return;
      if (e.code === "ShiftLeft" || e.code === "ShiftRight") {
        shiftPedalPreviousRef.current = pedalStateRef.current;
        setAutoPedal(false);
        applySustain(true, "Shift hold");
      }
    };

    const up = (e) => {
      if (e.code === "ShiftLeft" || e.code === "ShiftRight") {
        applySustain(shiftPedalPreviousRef.current, "Shift release");
      }
    };

    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);

    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, []);

  useEffect(() => {
    if (!autoPedal) return;
    pedalStateRef.current = false;
    setSustain(false);
    audioRef.current?.setSustain?.(false);
  }, [xml, autoPedal]);

  useEffect(() => {
    let cancelled = false;

    async function render() {
      if (!sheetRef.current) return;
      sheetRef.current.innerHTML = "";
      setStatus("Đang render...");
      setCursorStatus("Đang xây dựng bản đồ Cursor tĩnh...");

      try {
        const osmd = new OpenSheetMusicDisplay(sheetRef.current, {
          autoResize: true,
          drawTitle: true,
          followCursor: false,
          renderSingleHorizontalStaffline: false
        });

        osmd.Zoom = zoom;
        await osmd.load(xml);
        if (cancelled) return;

        await osmd.render();

        // ---------------------------------------------------------------------
        // [FIX v2] BUILD OSMD CURSOR MAP - MAP THEO displayMeasureIndex
        //
        // Nguyên nhân gốc rễ của lỗi cursor chạy nhanh hơn audio với bài có repeat:
        //   - OSMD cursor chỉ đi tuyến tính 1 lần qua các measure HIỂN THỊ (không lặp lại).
        //   - playbackMeasures có 2×N phần tử (N measure × số vòng lặp).
        //   - Không thể map 1-1 theo playOrderIndex vì OSMD không biết về repeat.
        //
        // Giải pháp đúng:
        //   - Map theo displayMeasureIndex (trường có trong cả OSMD lẫn playbackMeasures).
        //   - Khi sync cursor, lấy pm.displayMeasureIndex từ playbackMeasure hiện tại
        //     để tìm đúng vùng cursor trên màn hình — mọi vòng lặp đều dùng chung
        //     cùng vùng hiển thị đó, cursor chỉ cần đến đúng vị trí trong measure.
        // ---------------------------------------------------------------------
        osmd.cursor?.reset?.();
        const map = [];

        if (osmd.cursor && osmd.cursor.iterator) {
          while (!osmd.cursor.iterator.EndReached) {
            const mIdx = osmd.cursor.iterator.CurrentMeasureIndex;
            const osmdTimestamp =
              osmd.cursor.iterator.CurrentSourceTimestamp?.RealValue ?? (map.length * 0.01);

            map.push({
              globalStepIndex: map.length,
              measureIndex: mIdx,       // display measure index — dùng để tra cứu khi sync
              osmdTimestamp             // timestamp thực tế từ OSMD để nội suy chính xác
            });

            osmd.cursor.next();
          }
          osmd.cursor.reset();
        }
        osmdCursorMapRef.current = map;
        // ---------------------------------------------------------------------

        osmd.cursor?.show?.();
        osmdRef.current = osmd;
        cursorStepRef.current = 0;
        lastCursorTargetRef.current = -1;
        lastScrollAtRef.current = 0;

        setStatus("Render OK");
        setCursorStatus(`Bản đồ Cursor: ${map.length} bước`);

        setTimeout(() => {
          slimOsmdCursor();
          syncOsmdCursor(0, true);
        }, 100);
      } catch (e) {
        setStatus(`Render lỗi: ${e.message || e}`);
        setCursorStatus("Cursor lỗi");
        sheetRef.current.innerHTML = `<div style="color:#b91c1c;padding:16px">${e.message || e}</div>`;
      }
    }

    render();
    return () => {
      cancelled = true;
    };
  }, [xml, zoom]);

  function findOsmdCursorElement() {
    const osmdCursor = osmdRef.current?.cursor;

    const direct = osmdCursor?.cursorElement || osmdCursor?.CursorElement || osmdCursor?.cursorElementRef;
    if (direct && typeof direct.getBoundingClientRect === "function") {
      const r = direct.getBoundingClientRect();
      if (r && r.width >= 0 && r.height > 0) return direct;
    }

    const root = sheetRef.current;
    if (!root) return null;

    const candidates = Array.from(root.querySelectorAll("svg rect, svg line, svg path, svg g"))
      .filter((el) => {
        const id = (el.getAttribute("id") || "").toLowerCase();
        const cls = (el.getAttribute("class") || "").toLowerCase();
        const style = (el.getAttribute("style") || "").toLowerCase();
        if (!id.includes("cursor") && !cls.includes("cursor") && !style.includes("cursor")) return false;

        const r = el.getBoundingClientRect();
        if (!r || r.height <= 0) return false;
        if (r.width > 160) return false;
        if (r.height < 8 || r.height > 620) return false;
        return true;
      })
      .sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width - rb.width || rb.height - ra.height;
      });

    return candidates[0] || null;
  }

  function styleOneCursorNode(el) {
    if (!el || !el.setAttribute) return;
    const tag = el.tagName?.toLowerCase?.() || "";

    el.style.opacity = "0.95";
    el.style.pointerEvents = "none";

    if (tag === "rect") {
      el.setAttribute("width", "0.45");
      el.style.width = "0.45px";
      el.setAttribute("fill", "#22c55e");
      el.style.transformBox = "fill-box";
      el.style.transformOrigin = "center";
      el.style.transform = "scaleX(0.33)";
    }

    if (tag === "line" || tag === "path") {
      el.setAttribute("stroke", "#22c55e");
      el.setAttribute("stroke-width", "0.35");
      el.style.strokeWidth = "0.35px";
      el.style.transformBox = "fill-box";
      el.style.transformOrigin = "center";
      el.style.transform = "scaleX(0.33)";
    }

    if (tag === "g" || tag === "svg") {
      el.style.opacity = "0.95";
    }
  }

  function slimOsmdCursor() {
    const direct = osmdRef.current?.cursor?.cursorElement;
    if (direct) {
      styleOneCursorNode(direct);
      direct.querySelectorAll?.("*")?.forEach(styleOneCursorNode);
    }

    const root = sheetRef.current;
    if (!root) return;

    Array.from(root.querySelectorAll("svg rect, svg line, svg path, svg g")).forEach((el) => {
      const id = (el.getAttribute("id") || "").toLowerCase();
      const cls = (el.getAttribute("class") || "").toLowerCase();
      if (!id.includes("cursor") && !cls.includes("cursor")) return;
      styleOneCursorNode(el);
      el.querySelectorAll?.("*")?.forEach(styleOneCursorNode);
    });
  }

  // ---------------------------------------------------------------------
  // [FIX v2] ĐỘNG CƠ ĐỒNG BỘ CURSOR - MAP THEO displayMeasureIndex
  //
  // OSMD cursor không biết về repeat — nó chỉ render bản nhạc 1 lần tuyến tính.
  // Khi audio đang ở vòng lặp thứ 2, cursor trên màn hình vẫn là cùng vùng
  // hiển thị của measure đó (vì bản nhạc không thay đổi trên màn hình).
  //
  // Vì vậy: tra cứu cursor theo displayMeasureIndex (không theo playOrderIndex),
  // rồi nội suy vị trí trong measure theo osmdTimestamp thực tế.
  // ---------------------------------------------------------------------
  function syncOsmdCursor(tick, forceScroll = false) {
    const osmdMap = osmdCursorMapRef.current;
    const osmd = osmdRef.current;
    if (!osmdMap.length || !osmd?.cursor || !tl.playbackMeasures.length) return;

    // 1. Tìm playbackMeasure chứa tick hiện tại
    const pmIndex = tl.playbackMeasures.findIndex(
      (m) => tick >= m.start && tick < m.end
    );
    if (pmIndex < 0) return;

    const pm = tl.playbackMeasures[pmIndex];

    // 2. Dùng displayMeasureIndex để tìm bước cursor trên màn hình hiển thị.
    //    Mọi vòng lặp đều dùng chung cùng vùng display — cursor chỉ cần
    //    đến đúng vị trí trong measure đó.
    const displayMIdx = pm.displayMeasureIndex;
    const stepsInMeasure = osmdMap.filter((s) => s.measureIndex === displayMIdx);
    if (!stepsInMeasure.length) return;

    // 3. Tính fraction vị trí audio trong measure
    const fraction = Math.max(0, Math.min(1, (tick - pm.start) / pm.duration));

    // 4. Nội suy theo osmdTimestamp thực tế (chính xác với triplet, grace note...)
    const firstTs = stepsInMeasure[0].osmdTimestamp;
    const lastTs  = stepsInMeasure[stepsInMeasure.length - 1].osmdTimestamp;
    const tsRange = lastTs - firstTs;

    let targetGlobalStep;
    if (tsRange < 0.0001) {
      // Measure chỉ có 1 bước duy nhất
      targetGlobalStep = stepsInMeasure[0].globalStepIndex;
    } else {
      const targetTs = firstTs + fraction * tsRange;
      // Tìm bước có timestamp gần nhất với vị trí audio
      let best = stepsInMeasure[0];
      for (const s of stepsInMeasure) {
        if (Math.abs(s.osmdTimestamp - targetTs) < Math.abs(best.osmdTimestamp - targetTs)) {
          best = s;
        }
      }
      targetGlobalStep = best.globalStepIndex;
    }

    // 5. Di chuyển cursor đến đúng bước
    if (targetGlobalStep < cursorStepRef.current) {
      osmd.cursor.reset();
      cursorStepRef.current = 0;
    }

    while (cursorStepRef.current < targetGlobalStep) {
      const iterator = osmd.cursor.iterator || osmd.cursor.Iterator;
      if (iterator && iterator.EndReached) break;
      try { osmd.cursor.next(); } catch { break; }
      cursorStepRef.current += 1;
    }

    osmd.cursor.show();
    slimOsmdCursor();
    lastCursorTargetRef.current = targetGlobalStep;

    if (forceScroll) {
      forceScrollToCursor();
    } else if (autoScroll) {
      scrollOnlyAfterCursorLeavesLine();
    }
  }

  function forceScrollToCursor() {
    const box = sheetBoxRef.current;
    const cursor = findOsmdCursorElement();
    if (!box || !cursor) return;

    const boxRect = box.getBoundingClientRect();
    const cursorRect = cursor.getBoundingClientRect();
    const centerY = cursorRect.top + cursorRect.height / 2;
    const centerX = cursorRect.left + cursorRect.width / 2;

    box.scrollTop += centerY - (boxRect.top + boxRect.height * 0.38);
    box.scrollLeft += centerX - (boxRect.left + boxRect.width * 0.30);
  }

  function scrollOnlyAfterCursorLeavesLine() {
    const now = performance.now();
    if (now - lastScrollAtRef.current < 80) return;

    const box = sheetBoxRef.current;
    const cursor = findOsmdCursorElement();
    if (!box || !cursor) {
      return;
    }

    const boxRect = box.getBoundingClientRect();
    const cursorRect = cursor.getBoundingClientRect();
    const centerY = cursorRect.top + cursorRect.height / 2;
    const centerX = cursorRect.left + cursorRect.width / 2;

    let moved = false;

    if (centerY > boxRect.bottom - 28) {
      const targetY = boxRect.top + boxRect.height * 0.38;
      box.scrollTop += centerY - targetY;
      moved = true;
    }

    if (centerY < boxRect.top + 20) {
      const targetY = boxRect.top + boxRect.height * 0.38;
      box.scrollTop = Math.max(0, box.scrollTop - (targetY - centerY));
      moved = true;
    }

    if (centerX > boxRect.right - 36) {
      box.scrollLeft += centerX - (boxRect.right - 36);
      moved = true;
    }

    if (centerX < boxRect.left + 24) {
      box.scrollLeft = Math.max(0, box.scrollLeft - ((boxRect.left + 24) - centerX));
      moved = true;
    }

    if (moved) {
      lastScrollAtRef.current = now;
    }
  }

  // --- AUDIO-SYNC & LATENCY COMPENSATION ENGINE ---
  useEffect(() => {
    let raf;

    const step = () => {
      let elapsed;
      
      // Lấy thời gian đồng hồ chuẩn từ mạch loa
      if (playing) {
        const audioCtx = audioRef.current?.ctx;
        if (audioCtx && audioCtx.state === "running") {
          elapsed = (audioCtx.currentTime - audioStartRef.current) * speed;
        } else {
          elapsed = (performance.now() / 1000 - startPerfRef.current) * speed;
        }
      } else {
        elapsed = pausedSecRef.current * speed;
      }

      // Scheduler quạt nốt phát âm thanh
      if (!practiceStepMode) {
        schedulerRef.current.schedule({
          elapsedSeconds: elapsed / speed, 
          speed,
          tempos: tl.tempos,
          events: tl.onsetEvents,
          audioStartSeconds: audioStartRef.current,
          playing,
          audioOn
        });
      }

      // Cursor bù trễ hình (Tránh chạy trước âm thanh)
      let visualElapsed = elapsed - (latency * speed);
      if (visualElapsed < 0) visualElapsed = 0;
      const visualTick = Math.min(secondsToTicks(visualElapsed, tl.tempos), tl.totalTicks);

      setCurrentTick(visualTick);
      syncOsmdCursor(visualTick, false);

      const realTick = secondsToTicks(elapsed, tl.tempos);
      
      // CHỐT CHẶN BÓNG MA: Dừng cả bộ ngay sau nốt đánh cuối cùng để không bị lặp vòng câm
      const stopTick = lastValidTick > 0 ? lastValidTick + 480 : tl.totalTicks;
      
      if (playing && realTick >= stopTick) {
        pausedSecRef.current = ticksToSeconds(stopTick, tl.tempos) / speed;
        setPlaying(false);
        audioRef.current.panic();
        addLog("END");
      }

      raf = requestAnimationFrame(step);
    };

    step();
    return () => cancelAnimationFrame(raf);
  }, [playing, tl, speed, audioOn, autoScroll, practiceStepMode, latency, lastValidTick]);

  function seek(v) {
    const tick = Math.max(0, Math.min(Number(v), tl.totalTicks));
    const sec = ticksToSeconds(tick, tl.tempos) / speed;
    pausedSecRef.current = sec;
    startPerfRef.current = performance.now() / 1000 - sec;

    if (audioRef.current.ctx) audioStartRef.current = audioRef.current.ctx.currentTime - sec;

    schedulerRef.current.clear();
    audioRef.current.panic();
    setCurrentTick(tick);
    syncOsmdCursor(tick, true);
    if (autoPedal) updateAutoPedal(tick);
  }

  function play() {
    if (practiceStepMode) stopPracticeStepMode();
    const ctx = audioRef.current.ensure();
    if (!ctx) return;

    if (audioRef.current.samples.size === 0) audioRef.current.loadSamples();

    let sec = pausedSecRef.current;
    if (secondsToTicks(sec * speed, tl.tempos) >= tl.totalTicks - 10) sec = 0;

    pausedSecRef.current = sec;
    startPerfRef.current = performance.now() / 1000 - sec;
    audioStartRef.current = ctx.currentTime - sec;
    const startTick = secondsToTicks(sec * speed, tl.tempos);
    if (autoPedal) updateAutoPedal(startTick);
    schedulerRef.current.clear();
    setPlaying(true);
    addLog("PLAY");
  }

  function pause() {
    pausedSecRef.current = performance.now() / 1000 - startPerfRef.current;
    setPlaying(false);
    applySustain(false, "pause");
    audioRef.current.panic();
    addLog("PAUSE");
  }

  function stop() {
    setPlaying(false);
    seek(0);
    addLog("STOP");
  }

  function testTone() {
    const ctx = audioRef.current.ensure();
    if (!ctx) return;
    audioRef.current.play({ pitch: 60, rest: false, velocity: 127 }, ctx.currentTime + 0.03, 1.0, true, true);
    addLog("TEST C4");
  }

  async function importLibraryJson(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const items = Array.isArray(parsed) ? parsed : (parsed.items || parsed.library || parsed.scores || []);
      const valid = items
        .filter((item) => item && typeof item.name === "string" && typeof item.xml === "string")
        .map((item, index) => ({
          id: item.id || `${Date.now()}_${index}_${Math.random().toString(16).slice(2)}`,
          name: item.name,
          xml: item.xml,
          savedAt: item.savedAt || new Date().toISOString(),
          autoSaved: Boolean(item.autoSaved)
        }));
      if (!valid.length) {
        setSaveStatus("File JSON không có bản nhạc hợp lệ");
        addLog("IMPORT JSON: no valid scores");
        alert("File JSON không có bản nhạc hợp lệ.");
        return;
      }
      const incomingNames = new Set(valid.map((item) => item.name));
      const merged = [...valid, ...scoreLibrary.filter((item) => !incomingNames.has(item.name))].slice(0, 300);
      persistLibrary(merged);
      setOpenLetters((prev) => {
        const copy = { ...(prev || {}) };
        for (const item of valid) copy[libraryLetter(item.name)] = true;
        return copy;
      });
      setSaveStatus(`Đã nhập ${valid.length} bản từ JSON`);
      addLog(`IMPORT JSON: ${valid.length} scores`);
    } catch (err) {
      console.error(err);
      setSaveStatus(`Lỗi nhập JSON: ${err.message || err}`);
      addLog(`IMPORT JSON ERROR: ${err.message || err}`);
      alert("Lỗi nhập thư viện JSON. Hãy kiểm tra định dạng file.");
    } finally {
      e.target.value = "";
    }
  }

  async function upload(e) {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;

    let firstText = null;
    let firstName = null;
    const newItems = [];

    for (const file of files) {
      try {
        const text = await readXmlFile(file);
        if (!firstText) {
          firstText = text;
          firstName = file.name;
        }

        newItems.push({
          id: `${Date.now()}_${Math.random().toString(16).slice(2)}`,
          name: file.name,
          xml: text,
          savedAt: new Date().toISOString(),
          autoSaved: true
        });

        addLog(`IMPORT QUEUE: ${file.name}`);
      } catch (err) {
        addLog(`IMPORT ERROR ${file.name}: ${err.message || err}`);
      }
    }

    if (!newItems.length) return;

    const names = new Set(newItems.map((x) => x.name));
    const next = [...newItems, ...scoreLibrary.filter((x) => !names.has(x.name))].slice(0, 120);
    persistLibrary(next);

    stop();
    setFileName(firstName);
    setXml(firstText);
    localStorage.setItem("piano:lastXml", firstText);
    localStorage.setItem("piano:lastFileName", firstName);

    setOpenLetters((old) => {
      const copy = { ...old };
      for (const item of newItems) copy[libraryLetter(item.name)] = true;
      return copy;
    });

    setSaveStatus(`Đã tự lưu ${newItems.length} bản vào thư viện`);
    addLog(`UPLOAD MULTI → AUTO SAVE ${newItems.length} FILES`);
    e.target.value = "";
  }

  return (
    <div className="app shell-app">
      <aside className="sidebar">
        <div className="sidebar-title">
          <h2>Piano Engine</h2>
          <span>Form Graph + Library</span>
        </div>

        <div className="side-section">
          <b>Bản nhạc</b>
          <button onClick={() => fileRef.current?.click()}>Tải XML/MXL</button>
          <button onClick={saveCurrentScore}>Lưu vào thư viện</button>
          <button onClick={downloadCurrentXml}>Tải về XML</button>
          <button onClick={clearSavedScore}>Xóa bản mở gần nhất</button>
          <button onClick={() => { stop(); setXml(STRESS_SCORE_XML); setFileName("MuseScore-like Playback Stress"); }}>Bản mẫu core</button>
          <input ref={libraryImportRef} hidden type="file" accept=".json,application/json" onChange={importLibraryJson} />
          <input ref={fileRef} hidden type="file" accept=".xml,.musicxml,.mxl" multiple onChange={upload} />
          <div className="mini-status">{saveStatus}</div>
        </div>

        <div className="side-section">
          <b>Điều khiển</b>
          <button className="play" onClick={playing ? pause : play}>{playing ? "Tạm dừng" : "Phát"}</button>
          <button onClick={stop}>Dừng</button>
          <button onClick={testTone}>Thử âm C4</button>
          <button onClick={() => audioRef.current.loadSamples()}>Tải sample piano</button>
          <button
            className={sustain ? "active-btn" : ""}
            onClick={() => {
              setAutoPedal(false);
              applySustain(!pedalStateRef.current, "UI toggle");
            }}
            title="Bấm để bật/tắt Sustain. Giữ Shift để dùng như bàn đạp tạm thời."
          >
            🎹 Sustain {sustain ? "BẬT" : "TẮT"}
          </button>
          <button
            className={autoPedal ? "active-btn" : ""}
            onClick={() => {
              const next = !autoPedal;
              setAutoPedal(next);
              if (!next) applySustain(false, "auto off");
              else addLog(`AUTO PEDAL XML ON: ${pedalEvents.length} events`);
            }}
          >
            Pedal XML {autoPedal ? "BẬT" : "TẮT"} ({pedalEvents.length})
          </button>
          <button className="danger" onClick={() => { applySustain(false, "panic"); audioRef.current.panic(); }}>Ngắt âm</button>
        </div>

        <div className="side-section side-controls">
          <b>Thông số phát</b>
          <label>Tick {currentTick}/{tl.totalTicks}<input type="range" min="0" max={tl.totalTicks || 1} value={Math.min(currentTick, tl.totalTicks)} onChange={(e) => seek(e.target.value)} /></label>
          <label>Âm lượng {Math.round(volume * 100)}%<input type="range" min="0" max="1" step="0.01" value={volume} onChange={(e) => setVolume(Number(e.target.value))} /></label>
          <label>Tốc độ {speed}x<input type="range" min="0.25" max="1.5" step="0.05" value={speed} onChange={(e) => { setSpeed(Number(e.target.value)); schedulerRef.current.clear(); }} /></label>
          <label>Zoom {Math.round(zoom * 100)}%<input type="range" min="0.45" max="1.35" step="0.05" value={zoom} onChange={(e) => setZoom(Number(e.target.value))} /></label>
          <label style={{ color: "#00e5ff", fontWeight: "bold" }}>Bù trễ hình {Math.round(latency * 1000)}ms<input type="range" min="-0.2" max="0.5" step="0.01" value={latency} onChange={handleLatencyChange} /></label>
        </div>

        <div className="side-section library-panel">
          <div className="section-row">
            <b>Thư viện</b>
            <button onClick={() => libraryImportRef.current?.click()}>Nhập JSON</button>
            <button onClick={exportLibraryJson}>Xuất</button>
          </div>
          <div className="library-quick">
            <button onClick={() => setOpenLetters(Object.fromEntries(groupedLibrary.map((g) => [g.letter, true])))}>Mở tất cả</button>
            <button onClick={() => setOpenLetters({})}>Thu gọn</button>
          </div>
          {scoreLibrary.length ? (
            <div className="library-scroll">
              {groupedLibrary.map((group) => (
                <div className="library-group" key={group.letter}>
                  <button className="library-letter" onClick={() => toggleLetter(group.letter)}>
                    <span>{openLetters[group.letter] ? "▾" : "▸"} {group.letter}</span>
                    <em>{group.items.length}</em>
                  </button>
                  {openLetters[group.letter] && group.items.map((item) => (
                    <div className="library-row" key={item.id}>
                      <button className="library-title" title={item.savedAt} onClick={() => loadLibraryScore(item.id)}>{item.name}</button>
                      <button className="icon-btn" title="Tải về" onClick={() => downloadXml(item.name, item.xml)}>⬇</button>
                      <button className="icon-btn danger-icon" title="Xóa" onClick={() => deleteLibraryScore(item.id)}>×</button>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          ) : (
            <div className="empty-library">Chưa có bản nhạc</div>
          )}
        </div>

        <div className="side-section practice-panel">
          <b>Luyện tập</b>
          <button onClick={checkMidiEnvironment}>Kiểm tra môi trường MIDI</button>
          <button onClick={connectMidiInput}>Kết nối MIDI / Bluetooth MIDI</button>
          <button className={practiceStepMode ? "active-btn big-practice-btn" : "big-practice-btn"} onClick={practiceStepMode ? stopPracticeStepMode : startPracticeStepMode}>
            {practiceStepMode ? "🛑 Tắt luyện tập Synthesia" : "🎹 Bật luyện tập Synthesia"}
          </button>
          <button onClick={practiceStepMode ? stopPracticeStepMode : startPracticeStepMode}>
            {practiceStepMode ? "Tắt: đúng nốt mới chạy" : "Bật: đúng nốt mới chạy"}
          </button>
          <button onClick={startMicListening}>Nghe piano cơ bằng micro</button>
          <button onClick={stopMicListening}>Tắt micro</button>
          <div className="mini-status">{midiStatus}</div>
          <div className="mini-status">{micStatus}</div>
          <div className="mini-status">Input: {practiceNotes.length ? practiceNotes.map(midiName).join(", ") : "—"}</div>
          <div className="mini-status">Cần đánh: {practiceStepMode && expectedPracticePitches.length ? expectedPracticePitches.map(midiName).join(" + ") : "—"}</div>
          <div className="mini-status">Đã đúng: {practiceHitSet.length ? practiceHitSet.map(midiName).join(" + ") : "—"}</div>
        </div>

        <div className="side-section">
          <b>Debug</b>
          <label className="inline-check">
            <input type="checkbox" checked={showPanels} onChange={(e) => setShowPanels(e.target.checked)} />
            Hiện Timeline / Log
          </label>
          <label className="inline-check">
            <input type="checkbox" checked={showDebug} onChange={(e) => setShowDebug(e.target.checked)} />
            Hiện Play Order / Onset
          </label>
        </div>
      </aside>

      <main className="main-stage">
        <header className="topbar">
          <div>
            <h1>Form Engine Graph + OSMD Cursor Sync</h1>
            <p>{fileName}</p>
          </div>
          <div className="top-stats">
            <span>Ô nhịp {currentMeasure}</span>
            <span>Event: {activeEvent ? activeEvent.notes.length : 0}</span>
            <span>{timeline.ok ? "Parse OK" : timeline.error}</span>
          </div>
        </header>

        <section className="panel compact-controls compact-status-only">
          <div className="status">
            <label><input type="checkbox" checked={audioOn} onChange={(e) => { setAudioOn(e.target.checked); if (!e.target.checked) audioRef.current.panic(); }} />Bật âm thanh</label>
            <label><input type="checkbox" checked={autoScroll} onChange={(e) => setAutoScroll(e.target.checked)} />Tự cuộn khi hết dòng</label>
            <span>Nốt: {activeNotes.length ? activeNotes.join(" + ") : "—"}</span>
            <span>{cursorStatus}</span>
            <span>Pedal: {sustain ? "BẬT" : "TẮT"} / XML {autoPedal ? "BẬT" : "TẮT"} ({pedalEvents.length})</span>
            <span>{sampleStatus}</span>
            <span>{status}</span>
          </div>
        </section>

        <section ref={sheetBoxRef} className="sheet-box">
          <div ref={sheetRef} />
        </section>

        <PixiWaterfall
          events={tl.onsetEvents}
          currentTick={practiceStepMode && practiceTargetEvent ? practiceTargetEvent.tick : currentTick}
          activePitches={[...activePitches, ...practiceNotes]}
          practiceMode={practiceStepMode}
          targetEvent={practiceTargetEvent}
          height={360}
        />

        <PianoKeyboard88 activePitches={[...activePitches, ...practiceNotes]} previewPitches={previewPitches} onKeyPress={playPracticeKey} onKeyRelease={releasePracticeNote} />

        {showPanels && (
          <section className="grid summary-grid">
            <div className="card">
              <b>Timeline Summary</b>
              <div>Parts: {tl.score.partCount}</div>
              <div>Display notes: {tl.score.displayNotes.length}</div>
              <div>Playback notes: {tl.playbackNotes.length}</div>
              <div>Onset events: {tl.onsetEvents.length}</div>
              <div>Cursor maps: {osmdCursorMapRef.current.length}</div>
              <div>Playback measures: {tl.playbackMeasures.length}</div>
              <div>Pedal XML events: {pedalEvents.length}</div>
              <div>Total ticks: {tl.totalTicks}</div>
              <div>Warnings: {tl.warnings.length}</div>
            </div>

            <div className="card">
              <b>Self tests</b>
              {tests.map((t) => <div key={t.name} className={t.pass ? "ok" : "bad"}>{t.pass ? "✅" : "❌"} {t.name}</div>)}
            </div>

            <div className="card log">
              <b>Log</b>
              {log.length ? log.map((x, i) => <div key={i}>{x}</div>) : <div>Log trống</div>}
            </div>
          </section>
        )}

        {showDebug && (
          <section className="grid debug-grid">
            <div className="card log">
              <b>Play Order</b>
              {tl.playOrder.slice(0, 160).map((p, i) => (
                <div key={i}>{i}: M{p.measureNumber} pass {p.repeatPass} {p.blockId || ""} {p.skipped ? "SKIP" : ""} {p.reason || ""}</div>
              ))}
            </div>

            <div className="card log">
              <b>Onset Events</b>
              {tl.onsetEvents.slice(0, 80).map((ev) => (
                <div key={ev.tick}>tick {ev.tick}: {ev.notes.map((n) => `${midiName(n.pitch)}(P${(n.partIndex ?? 0)+1}/S${n.staff})`).join(" + ")}</div>
              ))}
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
