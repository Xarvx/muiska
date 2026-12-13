// Ajustes de la app (locales, en localStorage). Cada cambio se aplica al momento.

export type Motion = "full" | "subtle" | "off";
export type Speed = "normal" | "fast";

export interface Settings {
  /** full: transiciones + entradas animadas · subtle: solo transiciones de estado · off: nada. */
  motion: Motion;
  speed: Speed;
  /** Teñir acentos con el color de la carátula. */
  tint: boolean;
  /** Dejar listas las siguientes pistas (gasta algo más de datos). */
  prefetch: boolean;
  /** Escritorio: panel lateral «Reproduciendo». */
  nowPanel: boolean;
}

const KEY = "muiska.settings";
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const DEFAULTS: Settings = { motion: reduced ? "subtle" : "full", speed: "normal", tint: true, prefetch: true, nowPanel: true };

function load(): Settings {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    const s = { ...DEFAULTS, ...(raw && typeof raw === "object" ? raw : {}) };
    if (!["full", "subtle", "off"].includes(s.motion)) s.motion = DEFAULTS.motion;
    if (!["normal", "fast"].includes(s.speed)) s.speed = DEFAULTS.speed;
    for (const k of ["tint", "prefetch", "nowPanel"] as const) s[k] = Boolean(s[k]);
    return s;
  } catch {
    return { ...DEFAULTS };
  }
}

export const settings: Settings = load();
const listeners = new Set<(s: Settings, changed: keyof Settings | null) => void>();

const BASE = { fast: 150, med: 220 } as const;

/** Duración real (ms) de una transición según los ajustes; 0 si están desactivadas. */
export function motionMs(kind: keyof typeof BASE): number {
  if (settings.motion === "off") return 0;
  return Math.round(BASE[kind] * (settings.speed === "fast" ? 0.65 : 1));
}

function apply() {
  const root = document.documentElement;
  root.dataset.motion = settings.motion;
  root.style.setProperty("--t-fast", `${motionMs("fast")}ms`);
  root.style.setProperty("--t-med", `${motionMs("med")}ms`);
}

export function setSetting<K extends keyof Settings>(key: K, value: Settings[K]) {
  settings[key] = value;
  localStorage.setItem(KEY, JSON.stringify(settings));
  apply();
  listeners.forEach((f) => f(settings, key));
}

export function onSettings(f: (s: Settings, changed: keyof Settings | null) => void) {
  listeners.add(f);
}

apply();
