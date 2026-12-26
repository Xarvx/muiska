// Ajustes de la app (locales, en localStorage). Cada cambio se aplica al momento.
import { put, tellAll } from "./store";

export type Motion = "full" | "subtle" | "off";
export type Speed = "normal" | "fast";
export type Scheme = "system" | "dark" | "light";
/** auto: el del dispositivo (español si lo es; si no, inglés). */
export type LangPref = "auto" | "es" | "en";
/** cover: el acento sigue a la carátula (morado base sin canción) · custom: color fijo elegido. */
export type AccentMode = "cover" | "custom";

/** Acento base de Muiska: morado azulado. */
export const BASE_ACCENT = "#8a7df2";

export interface Settings {
  /** full: transiciones + entradas animadas · subtle: solo transiciones de estado · off: nada. */
  motion: Motion;
  speed: Speed;
  /** Esquema de color: el del sistema, oscuro o claro. */
  scheme: Scheme;
  accent: AccentMode;
  /** Color elegido por el usuario (modo `custom`), en #rrggbb. */
  accentColor: string;
  /** Dejar listas las siguientes pistas (gasta algo más de datos). */
  prefetch: boolean;
  /** Escritorio: panel lateral «Reproduciendo». */
  nowPanel: boolean;
  /** Al acabarse la cola, seguir con una radio de la última canción. */
  autoplay: boolean;
  /** Buscar versiones nuevas de Muiska en segundo plano. */
  updates: boolean;
  /** Escritorio: panel izquierdo reducido a iconos y carátulas. */
  railCompact: boolean;
  /** Pantalla completa: segundos antes del final en que se anuncia la siguiente (0 = nunca). */
  upNext: "0" | "5" | "10" | "15";
  /** Deslizar filas, el mini-reproductor y los paneles con el dedo. */
  gestures: boolean;
  /** Pronunciación en alfabeto latino junto a títulos y letras en otros alfabetos. */
  romanize: boolean;
  /** Idioma de la interfaz. */
  lang: LangPref;
}

const KEY = "muiska.settings";
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const DEFAULTS: Settings = { motion: reduced ? "subtle" : "full", speed: "normal", scheme: "system", accent: "cover", accentColor: BASE_ACCENT, prefetch: true, nowPanel: true, autoplay: true, updates: true, railCompact: false, upNext: "5", gestures: true, romanize: true, lang: "auto" };

function load(): Settings {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    const s = { ...DEFAULTS, ...(raw && typeof raw === "object" ? raw : {}) };
    if (!["full", "subtle", "off"].includes(s.motion)) s.motion = DEFAULTS.motion;
    if (!["normal", "fast"].includes(s.speed)) s.speed = DEFAULTS.speed;
    if (!["system", "dark", "light"].includes(s.scheme)) s.scheme = DEFAULTS.scheme;
    if (!["0", "5", "10", "15"].includes(s.upNext)) s.upNext = DEFAULTS.upNext;
    if (!["auto", "es", "en"].includes(s.lang)) s.lang = DEFAULTS.lang;
    // Ajuste antiguo: «teñir con la carátula» desactivado = color fijo (el base).
    if (raw && raw.tint === false && raw.accent === undefined) s.accent = "custom";
    delete (s as { tint?: unknown }).tint;
    if (!["cover", "custom"].includes(s.accent)) s.accent = DEFAULTS.accent;
    if (typeof s.accentColor !== "string" || !/^#[0-9a-f]{6}$/i.test(s.accentColor)) s.accentColor = BASE_ACCENT;
    for (const k of ["prefetch", "nowPanel", "autoplay", "updates", "railCompact", "gestures", "romanize"] as const) s[k] = Boolean(s[k]);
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
  root.dataset.rail = settings.railCompact ? "compact" : "full";
  root.style.setProperty("--t-fast", `${motionMs("fast")}ms`);
  root.style.setProperty("--t-med", `${motionMs("med")}ms`);
}

export function setSetting<K extends keyof Settings>(key: K, value: Settings[K]) {
  settings[key] = value;
  put(KEY, JSON.stringify(settings));
  apply();
  tellAll(listeners, settings, key);
}

export function onSettings(f: (s: Settings, changed: keyof Settings | null) => void) {
  listeners.add(f);
  return () => void listeners.delete(f);
}

apply();
