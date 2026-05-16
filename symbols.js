import { DYNAMIC_VELOCITY } from "../constants.js";

export function parseNoteSymbols(noteEl) {
  const articulations = [];
  const ornaments = [];
  const technical = [];
  const notations = noteEl.querySelector("notations");

  if (notations) {
    notations.querySelectorAll("articulations > *").forEach((el) => articulations.push(el.tagName));
    notations.querySelectorAll("ornaments > *").forEach((el) => ornaments.push(el.tagName));
    notations.querySelectorAll("technical > *").forEach((el) => technical.push(el.tagName));
  }

  const tieNodes = Array.from(noteEl.querySelectorAll("tie,tied"));
  const slurNodes = Array.from(noteEl.querySelectorAll("slur"));
  const tupletNodes = Array.from(noteEl.querySelectorAll("tuplet"));

  const tupletActual = Number(noteEl.querySelector("time-modification > actual-notes")?.textContent || 0);
  const tupletNormal = Number(noteEl.querySelector("time-modification > normal-notes")?.textContent || 0);

  return {
    tieStart: tieNodes.some((n) => n.getAttribute("type") === "start"),
    tieStop: tieNodes.some((n) => n.getAttribute("type") === "stop"),
    slurStart: slurNodes.some((n) => n.getAttribute("type") === "start"),
    slurStop: slurNodes.some((n) => n.getAttribute("type") === "stop"),
    tupletStart: tupletNodes.some((n) => n.getAttribute("type") === "start"),
    tupletStop: tupletNodes.some((n) => n.getAttribute("type") === "stop"),
    tupletActual,
    tupletNormal,
    staccato: articulations.includes("staccato"),
    accent: articulations.includes("accent"),
    tenuto: articulations.includes("tenuto"),
    fermata: Boolean(noteEl.querySelector("fermata")),
    articulations,
    ornaments,
    technical
  };
}

export function parseDirection(directionEl) {
  const sound = directionEl.querySelector("sound");
  const tempo = sound?.hasAttribute("tempo") ? Number(sound.getAttribute("tempo")) : null;
  const words = Array.from(directionEl.querySelectorAll("words")).map((x) => x.textContent?.trim()).filter(Boolean);
  const dynamics = Array.from(directionEl.querySelectorAll("dynamics > *")).map((x) => x.tagName);
  const pedalNode = directionEl.querySelector("pedal");
  const pedal = pedalNode?.getAttribute("type") || null;
  return { tempo, words, dynamics, pedal };
}

export function velocityFromDynamics(dynamics, fallback = 88) {
  const key = dynamics?.[dynamics.length - 1];
  return DYNAMIC_VELOCITY[key] || fallback;
}
