// Motor de apariencia: esquema (claro/oscuro/sistema) + acento (carátula, color propio o
// morado base). Es la única fuente de verdad de los tokens de color que se escriben en
// <html>, y lo que la futura `MuiskaAPI.theme` expondrá a los temas personalizados:
//
//   · Tokens CSS (contrato público, ver THEME_TOKENS): un tema «solo CSS» los sobrescribe
//     bajo `html[data-scheme="dark"]` / `html[data-scheme="light"]` sin tocar la estructura.
//   · `themeState()` → { scheme, preference, accent, accentInk, source, cover } para leer.
//   · `onTheme(fn)` → evento `themeChange` cuando cambia cualquiera de esos valores.
//
// El acento siempre pasa por `legibleOn`: cumple WCAG AA sobre el fondo del esquema
// activo, venga de una carátula, del usuario o de un tema.

import { coverColor, legibleOn, parseHex, toHex, type RGB } from "./accent";
import { BASE_ACCENT, onSettings, settings, type Scheme } from "./settings";
import { tellAll } from "./store";

/** Tokens de color públicos; los demás (tipografía, tiempos, medidas) viven en styles.css. */
export const THEME_TOKENS = [
  "--bg-primary",
  "--surface-1",
  "--surface-2",
  "--surface-3",
  "--line",
  "--text-primary",
  "--text-secondary",
  "--text-muted",
  "--accent",
  "--accent-ink",
  "--accent-soft",
  "--danger",
  "--overlay",
  "--shadow",
  "--liked-from",
  "--liked-to",
] as const;

export type ResolvedScheme = "dark" | "light";
export type AccentSource = "cover" | "custom" | "base";

export interface ThemeState {
  /** Esquema efectivo. */
  scheme: ResolvedScheme;
  /** Lo que eligió el usuario (puede ser «system»). */
  preference: Scheme;
  /** Acento final, ya ajustado a contraste (#rrggbb). */
  accent: string;
  /** Texto/icono sobre el acento. */
  accentInk: string;
  source: AccentSource;
  /** Color crudo extraído de la carátula actual, si hay. */
  cover: string | null;
}

/** Fondos de cada esquema (deben coincidir con styles.css) para medir el contraste. */
const BG: Record<ResolvedScheme, RGB> = { dark: [13, 14, 18], light: [243, 241, 236] };

const systemDark = matchMedia("(prefers-color-scheme: dark)");
let coverRgb: RGB | null = null;
let coverReq = 0;
let state: ThemeState | null = null;
const listeners = new Set<(s: ThemeState) => void>();

const resolveScheme = (): ResolvedScheme =>
  settings.scheme === "system" ? (systemDark.matches ? "dark" : "light") : settings.scheme;

function apply() {
  const scheme = resolveScheme();
  const root = document.documentElement;
  root.dataset.scheme = scheme;
  root.style.colorScheme = scheme;

  let source: AccentSource;
  let raw: RGB;
  if (settings.accent === "custom") {
    source = "custom";
    raw = parseHex(settings.accentColor) ?? parseHex(BASE_ACCENT)!;
  } else if (coverRgb) {
    source = "cover";
    raw = coverRgb;
  } else {
    source = "base";
    raw = parseHex(BASE_ACCENT)!;
  }
  const accent = toHex(legibleOn(raw, BG[scheme]));
  // El acento cumple AA contra el fondo, así que el propio fondo sirve de tinta encima.
  const accentInk = toHex(BG[scheme]);
  root.style.setProperty("--accent", accent);
  root.style.setProperty("--accent-ink", accentInk);

  const next: ThemeState = {
    scheme,
    preference: settings.scheme,
    accent,
    accentInk,
    source,
    cover: coverRgb ? toHex(coverRgb) : null,
  };
  const changed = !state || (Object.keys(next) as (keyof ThemeState)[]).some((k) => next[k] !== state![k]);
  state = next;
  if (changed) tellAll(listeners, next);
}

/** La carátula que suena ahora (null = nada sonando). Solo influye en modo «cover». */
export function setCover(url: string | null) {
  const req = ++coverReq;
  if (!url) {
    coverRgb = null;
    return apply();
  }
  void coverColor(url).then((rgb) => {
    if (req !== coverReq) return; // llegó otra carátula mientras tanto
    coverRgb = rgb;
    apply();
  });
}

export const themeState = (): ThemeState => state!;

export function onTheme(f: (s: ThemeState) => void): () => void {
  listeners.add(f);
  return () => void listeners.delete(f);
}

/** Acento que tendría `hex` en el esquema activo (para mostrar la muestra ya ajustada). */
export const previewAccent = (hex: string) => toHex(legibleOn(parseHex(hex) ?? parseHex(BASE_ACCENT)!, BG[resolveScheme()]));

systemDark.addEventListener("change", () => settings.scheme === "system" && apply());
onSettings((_s, changed) => {
  if (changed === null || changed === "scheme" || changed === "accent" || changed === "accentColor") apply();
});
apply();
