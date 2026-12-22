// La «piel» de un tema: su CSS, sus iconos y sus opciones sobre TODA la interfaz de Muiska
// (secciones, Ajustes, menús, diálogos, reproductor y pantalla completa).

import { coverSrc } from "../api";
import type { Player } from "../player";
import { IS_ANDROID } from "../native-audio";
import { onTheme, themeState } from "../theme";
import { settingsCss, themeUrl, themesApi, type Manifest } from "./api";
import { parseIcons, setIcons } from "./icons";

const MAX_IMPORTS = 20;
const root = document.documentElement;

/** Ruta relativa `rel` vista desde el archivo `from`, sin salir de la carpeta del tema. */
export function resolvePath(from: string, rel: string): string | null {
  const parts = rel.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const p of rel.replace(/[?#].*$/, "").split("/")) {
    if (p === "" || p === ".") continue;
    if (p === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(p);
  }
  return parts.join("/") || null;
}

/** CSS del tema listo para la app: `@import` propios incluidos y `url(…)` apuntando a su carpeta. */
export async function compileCss(id: string, path: string, read = themesApi.read, seen = new Set<string>()): Promise<string> {
  if (seen.has(path) || seen.size >= MAX_IMPORTS) return "";
  seen.add(path);
  let css = (await read(id, path)).replace(/\/\*[\s\S]*?\*\//g, "");
  const imports: string[] = [];
  css = css.replace(/@import\s+(?:url\(\s*)?["']?([^"')\s;]+)["']?\s*\)?[^;]*;/gi, (_all, rel: string) => {
    if (!/^[a-z][a-z0-9+.-]*:|^\/\//i.test(rel)) imports.push(rel);
    return "";
  });
  css = css.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^"')\s]+))\s*\)/gi, (all, a?: string, b?: string, c?: string) => {
    const rel = a ?? b ?? c ?? "";
    if (!rel || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(rel)) return all;
    const p = resolvePath(path, rel);
    return p ? `url("${themeUrl(id, p)}")` : 'url("")';
  });
  let head = "";
  for (const rel of imports) {
    const p = resolvePath(path, rel);
    if (p) head += (await compileCss(id, p, read, seen)) + "\n";
  }
  return head + css;
}

const styleEl = document.createElement("style");
styleEl.id = "muiska-theme-css";
/** Tokens que un tema HTML cambia en vivo con `ui.setTokens`. */
const liveEl = document.createElement("style");
liveEl.id = "muiska-theme-tokens";
document.head.append(styleEl, liveEl);

let applied: string[] = [];
let gen = 0;

/** Opciones del tema como `--setting-<id>` y `data-setting-<id>` en <html>. */
export function skinSettings(m: Manifest | null, values: Record<string, unknown>) {
  for (const k of applied) {
    if (k.startsWith("--")) root.style.removeProperty(k);
    else root.removeAttribute(k);
  }
  applied = [];
  if (!m) return;
  for (const [k, v] of Object.entries(settingsCss(m.settings, values))) {
    root.style.setProperty(k, v);
    applied.push(k);
  }
  for (const [k, v] of Object.entries(values)) {
    if (typeof v !== "boolean" && typeof v !== "string") continue;
    const attr = `data-setting-${k}`;
    root.setAttribute(attr, String(v));
    applied.push(attr);
  }
}

export async function applySkin(id: string | null, m: Manifest | null, values: Record<string, unknown>) {
  const mine = ++gen;
  let css = "";
  let icons: ReturnType<typeof parseIcons> | null = null;
  if (id && m) {
    for (const scheme of ["dark", "light"] as const) {
      const map = m.tokens?.[scheme];
      if (!map) continue;
      // !important: los tokens del tema ganan al acento que la app escribe en línea.
      const body = Object.entries(map)
        .map(([k, v]) => `${k}: ${v} !important;`)
        .join(" ");
      css += `html[data-scheme="${scheme}"] { ${body} }\n`;
    }
    if (m.styles) css += await compileCss(id, m.styles).catch((e) => (console.warn("[temas] no se pudo leer el CSS", e), ""));
    if (m.icons)
      icons = await themesApi
        .read(id, m.icons)
        .then(parseIcons)
        .catch((e) => (console.warn("[temas] no se pudieron leer los iconos", e), null));
  }
  if (mine !== gen) return; // se activó otro tema mientras tanto
  liveEl.textContent = "";
  styleEl.textContent = css;
  setIcons(icons);
  skinSettings(m, values);
  if (id) root.dataset.theme = id;
  else delete root.dataset.theme;
}

export function setLiveTokens(tokens: Record<string, unknown> | null) {
  const body = Object.entries(tokens ?? {})
    .slice(0, 80)
    .map(([k, v]) => {
      const val = String(v);
      if (!/^--[\w-]{1,60}$/.test(k) || val.length >= 200 || /[;{}<>\\]/.test(val)) throw new Error(`Token no válido: ${k.slice(0, 40)}`);
      return `${k}: ${val} !important;`;
    })
    .join(" ");
  liveEl.textContent = body ? `html[data-scheme] { ${body} }` : "";
}

/** Estado de la app en <html>, para que un tema reaccione solo con CSS (igual que en los temas HTML). */
export function trackState(player: Player) {
  const d = root.dataset;
  const mobile = matchMedia("(max-width: 760px)");
  const layout = () => (d.layout = mobile.matches ? "mobile" : "desktop");
  mobile.addEventListener("change", layout);
  layout();
  d.platform = IS_ANDROID ? "android" : "desktop";
  const cover = () => {
    const t = player.current;
    d.hasTrack = String(!!t);
    const url = t?.coverUrl ?? player.queueContext?.coverUrl ?? null;
    root.style.setProperty("--muiska-cover", url ? `url("${coverSrc(url).replace(/["\\\n]/g, encodeURIComponent)}")` : "none");
  };
  const color = () => {
    const s = themeState();
    root.style.setProperty("--muiska-cover-color", s.cover ?? s.accent);
  };
  player.on("trackChange", cover);
  player.on("playStateChange", ({ isPlaying }) => (d.playing = String(isPlaying)));
  onTheme(color);
  d.playing = "false";
  cover();
  color();
}
