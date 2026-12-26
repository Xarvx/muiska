// Plantillas editables: un atajo para crear un tema eligiendo opciones. Cada plantilla
// escribe archivos de tema normales (manifest.json, style.css, index.html, theme.js) que se
// pueden seguir editando a mano; un tema escrito desde cero puede hacer mucho más.

import type { ThemeFiles } from "./api";

export type FieldDef =
  | { key: string; type: "text"; label: string; hint?: string }
  | { key: string; type: "color"; label: string; hint?: string }
  | { key: string; type: "toggle"; label: string; hint?: string }
  | { key: string; type: "choice"; label: string; hint?: string; options: [string, string][] };

export interface Template {
  id: string;
  name: string;
  /** Nombre del tema nuevo si no se escribe otro. */
  newName: string;
  kindLabel: string;
  description: string;
  fields: FieldDef[];
  defaults: Record<string, string | boolean>;
  /** Archivos del tema para estos valores. */
  build(id: string, v: Record<string, string | boolean>): ThemeFiles;
}

// ---------- Utilidades de color ----------
const hex = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) || 0);
const toHex = (c: number[]) => "#" + c.map((x) => Math.round(Math.min(255, Math.max(0, x))).toString(16).padStart(2, "0")).join("");
const mix = (a: string, b: string, k: number) => {
  const [x, y] = [hex(a), hex(b)];
  return toHex(x.map((v, i) => v + (y[i] - v) * k));
};
const lum = (h: string) => {
  const [r, g, b] = hex(h).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [l1, l2] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (l1 + 0.05) / (l2 + 0.05);
};
/** Acerca el acento al texto hasta cumplir AA (4.5:1) sobre el fondo. */
function legible(accent: string, bg: string, text: string) {
  let c = accent;
  for (let k = 0.1; contrast(c, bg) < 4.5 && k <= 1; k += 0.1) c = mix(accent, text, k);
  return c;
}
/** Sin blanco ni negro puros (regla de diseño de Muiska). */
const noPure = (h: string) => (h.toLowerCase() === "#000000" ? "#0b0c10" : h.toLowerCase() === "#ffffff" ? "#f6f4ef" : h);

const FONTS: Record<string, string> = {
  grotesca: "",
  mono: "var(--font-mono)",
  serif: '"Iowan Old Style", "Palatino Linotype", Georgia, serif',
  sistema: 'system-ui, "Segoe UI", Roboto, sans-serif',
};
const RADII: Record<string, number[]> = {
  recto: [2, 2, 3, 4],
  suave: [8, 14, 22, 28],
  redondo: [14, 22, 30, 36],
};

const REPRO_I18N = {
  en: {
    "Nada sonando": "Nothing playing",
    "Sin letra sincronizada": "No synced lyrics",
    "Me gusta": "Like",
    "Anterior": "Previous",
    "Reproducir o pausar": "Play or pause",
    "Siguiente": "Next",
  },
};
const manifest = (o: Record<string, unknown>) => JSON.stringify({ api: 1, version: "1.0.0", author: "", ...o }, null, 2) + "\n";

// ---------- Plantilla «Paleta» (solo CSS) ----------
const paleta: Template = {
  id: "paleta",
  name: "Paleta",
  newName: "Mi paleta",
  kindLabel: "CSS · TODA LA APP",
  description: "Cambia los colores, las esquinas y la tipografía de toda la interfaz. Es un tema «solo CSS»: no añade pantallas nuevas.",
  fields: [
    { key: "scheme", type: "choice", label: "Esquema", hint: "Se aplica cuando Muiska está en este modo.", options: [["dark", "Oscuro"], ["light", "Claro"]] },
    { key: "bg", type: "color", label: "Fondo" },
    { key: "followCover", type: "toggle", label: "Acento de la carátula", hint: "Apagado: usa el color de abajo siempre." },
    { key: "accent", type: "color", label: "Acento fijo" },
    { key: "radius", type: "choice", label: "Esquinas", options: [["recto", "Rectas"], ["suave", "Suaves"], ["redondo", "Redondas"]] },
    { key: "font", type: "choice", label: "Títulos", options: [["grotesca", "Grotesca"], ["serif", "Serif"], ["mono", "Mono"], ["sistema", "Sistema"]] },
  ],
  defaults: { scheme: "dark", bg: "#10131a", followCover: true, accent: "#e2b347", radius: "suave", font: "grotesca" },
  build(id, v) {
    const scheme = v.scheme === "light" ? "light" : "dark";
    const bg = noPure(String(v.bg));
    const ink = scheme === "dark" ? "#f1ece3" : "#16171c";
    const text = mix(ink, bg, 0.04);
    /** Texto apagado hacia el fondo, pero sin dejar de leerse (AA). */
    const faded = (k: number): string => {
      const c = mix(text, bg, k);
      return k > 0 && contrast(c, bg) < 4.9 ? faded(k - 0.03) : c;
    };
    const tokens: Record<string, string> = {
      "--bg-primary": bg,
      "--surface-1": mix(bg, ink, scheme === "dark" ? 0.035 : 0.03),
      "--surface-2": mix(bg, ink, scheme === "dark" ? 0.07 : 0.06),
      "--surface-3": mix(bg, ink, scheme === "dark" ? 0.11 : 0.1),
      "--line": mix(bg, ink, scheme === "dark" ? 0.15 : 0.18),
      "--text-primary": text,
      "--text-secondary": faded(0.36),
      "--text-muted": faded(0.52),
    };
    if (!v.followCover) {
      const accent = legible(String(v.accent), bg, text);
      tokens["--accent"] = accent;
      tokens["--accent-ink"] = bg;
      tokens["--liked-from"] = accent;
      tokens["--liked-to"] = mix(accent, bg, 0.6);
    }
    const r = RADII[String(v.radius)] ?? RADII.suave;
    const font = FONTS[String(v.font)] ?? "";
    const css = [
      "/* Generado con la plantilla «Paleta». Puedes editarlo: es CSS normal sobre la interfaz de Muiska. */",
      ":root {",
      `  --radius-s: ${r[0]}px;`,
      `  --r-sm: ${r[0]}px;`,
      `  --r-md: ${r[1]}px;`,
      `  --r-lg: ${r[2]}px;`,
      `  --r-xl: ${r[3]}px;`,
      font ? `  --font-display: ${font};` : "",
      "}",
      "",
    ]
      .filter((l) => l !== "")
      .join("\n");
    return {
      "manifest.json": manifest({ id, name: String(v.name), description: "Paleta creada con la plantilla de Muiska.", kind: "css", styles: "style.css", tokens: { [scheme]: tokens } }),
      "style.css": css + "\n",
    };
  },
};

// ---------- Plantilla «Reproductor» (HTML) ----------
const REPRO_JS = String.raw`// Generado con la plantilla «Reproductor». Todo pasa por window.MuiskaAPI:
// lee MuiskaAPI.state, escucha eventos con MuiskaAPI.on() y manda órdenes con MuiskaAPI.controls.
const $ = (id) => document.getElementById(id);
const api = window.MuiskaAPI;
const fmt = api.util.formatTime;
let lines = [];
let active = -2;

function paintTrack() {
  const t = api.state.currentTrack;
  $("title").textContent = t ? t.title : api.t("Nada sonando");
  $("artist").textContent = t ? t.artist : "Elige algo en Muiska";
  for (const img of [$("cover"), $("bg")]) {
    if (t && t.cover) img.src = t.cover;
    else img.removeAttribute("src");
  }
  $("like").setAttribute("aria-pressed", String(!!(t && t.liked)));
}

function paintTime() {
  const { progress, duration } = api.state;
  $("cur").textContent = fmt(progress);
  $("dur").textContent = fmt(duration);
  $("fill").style.width = duration ? (progress / duration) * 100 + "%" : "0";
  syncLyrics(progress);
}

function paintLyrics() {
  const l = api.state.lyrics;
  const box = $("lyrics");
  lines = l && l.synced ? l.lines : [];
  active = -2;
  box.replaceChildren(
    ...(lines.length
      ? lines.map((ln) => {
          const p = document.createElement("p");
          p.textContent = ln.text || "♪";
          p.onclick = () => api.controls.seek(ln.time);
          return p;
        })
      : [Object.assign(document.createElement("p"), { className: "none", textContent: l && l.plain ? l.plain : api.t("Sin letra sincronizada") })]),
  );
  syncLyrics(api.state.progress);
}

function syncLyrics(t) {
  if (!lines.length) return;
  const i = api.util.lineAt(lines, t + 0.25);
  if (i === active) return;
  active = i;
  const ps = $("lyrics").children;
  for (let k = 0; k < ps.length; k++) ps[k].classList.toggle("on", k === i);
  ps[Math.max(0, i)]?.scrollIntoView({ block: "center", behavior: "smooth" });
}

$("play").onclick = () => api.controls.toggle();
$("next").onclick = () => api.controls.next();
$("prev").onclick = () => api.controls.prev();
$("like").onclick = () => api.controls.like();
$("bar").onclick = (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  api.controls.seek(((e.clientX - r.left) / r.width) * api.state.duration);
};

api.on("ready", () => {
  paintTrack();
  paintTime();
  paintLyrics();
});
api.on("trackChange", paintTrack);
// Otro idioma: los textos de manifest.json → i18n se aplican solos; lo de este archivo, aquí.
api.on("localeChange", paintTrack);
api.on("likeChange", paintTrack);
api.on("timeUpdate", paintTime);
api.on("lyricsChange", paintLyrics);
`;

const reproductor: Template = {
  id: "reproductor",
  name: "Reproductor",
  newName: "Mi reproductor",
  kindLabel: "HTML · PANTALLA REPRODUCIENDO",
  description: "Crea tu propia pantalla «Reproduciendo» (pantalla completa en el PC, reproductor abierto en el móvil) con carátula, letra y controles.",
  fields: [
    { key: "layout", type: "choice", label: "Disposición", options: [["dividido", "Dividida"], ["centro", "Centrada"]] },
    { key: "fondo", type: "choice", label: "Fondo", options: [["portada", "Carátula difuminada"], ["degradado", "Degradado del acento"], ["color", "Color liso"]] },
    { key: "bgColor", type: "color", label: "Color de fondo" },
    { key: "portada", type: "choice", label: "Carátula", options: [["redondeada", "Redondeada"], ["cuadrada", "Cuadrada"], ["disco", "Disco que gira"]] },
    { key: "font", type: "choice", label: "Títulos", options: [["grotesca", "Grotesca"], ["serif", "Serif"], ["mono", "Mono"]] },
    { key: "letra", type: "toggle", label: "Mostrar la letra" },
  ],
  defaults: { layout: "dividido", fondo: "portada", bgColor: "#101218", portada: "redondeada", font: "grotesca", letra: true },
  build(id, v) {
    const bg = noPure(String(v.bgColor));
    const font = FONTS[String(v.font)] || "var(--font-display)";
    const html = `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="stylesheet" href="style.css" />
</head>
<body class="layout-${v.layout} fondo-${v.fondo} portada-${v.portada}${v.letra ? "" : " sin-letra"}">
  <img id="bg" class="bg" alt="" />
  <main class="stage">
    <figure class="art"><img id="cover" alt="" /></figure>
    <section class="info">
      <h1 id="title">Nada sonando</h1>
      <p id="artist"></p>
      <div id="lyrics" class="lyrics"></div>
    </section>
  </main>
  <footer class="controls">
    <span id="cur" class="time">0:00</span>
    <div id="bar" class="bar"><div id="fill" class="fill"></div></div>
    <span id="dur" class="time">0:00</span>
    <div class="buttons">
      <button id="like" class="btn small" aria-label="Me gusta" data-i18n-attr="aria-label">♥</button>
      <button id="prev" class="btn" aria-label="Anterior" data-i18n-attr="aria-label">⏮</button>
      <button id="play" class="btn main" aria-label="Reproducir o pausar" data-i18n-attr="aria-label"><span class="i-play">▶</span><span class="i-pause">❚❚</span></button>
      <button id="next" class="btn" aria-label="Siguiente" data-i18n-attr="aria-label">⏭</button>
    </div>
  </footer>
  <script src="theme.js"></script>
</body>
</html>
`;
    const css = `/* Generado con la plantilla «Reproductor». Variables que pone Muiska: --muiska-accent,
   --muiska-cover-color, --text-primary, --font-mono… (ver docs/temas). */
* { box-sizing: border-box; margin: 0; }
html, body { height: 100%; }
body {
  --bg: ${bg};
  --ink: #f1ece3;
  --dim: rgb(241 236 227 / 0.58);
  --title: ${font};
  overflow: hidden;
  background: var(--bg);
  color: var(--ink);
  font-family: var(--font-display, system-ui, sans-serif);
  display: grid;
  grid-template-rows: 1fr auto;
}
.bg { position: fixed; inset: -10%; width: 120%; height: 120%; object-fit: cover; opacity: 0; transition: opacity 400ms; pointer-events: none; }
.fondo-portada .bg[src] { opacity: 0.5; filter: blur(70px) saturate(1.3) brightness(0.55); }
.fondo-degradado { background: radial-gradient(120% 90% at 15% 10%, color-mix(in srgb, var(--muiska-cover-color) 55%, var(--bg)), var(--bg) 70%); }

.stage { position: relative; display: grid; gap: clamp(20px, 4vw, 64px); padding: calc(clamp(20px, 5vw, 72px) + var(--muiska-safe-top, 0px)) clamp(20px, 5vw, 72px) clamp(20px, 5vw, 72px); min-height: 0; }
.layout-dividido .stage { grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.1fr); align-items: center; }
.layout-centro .stage { justify-items: center; text-align: center; align-content: center; }

.art { width: min(100%, 52vh); aspect-ratio: 1; justify-self: center; }
.art img { width: 100%; height: 100%; object-fit: cover; display: block; background: rgb(255 255 255 / 0.06); }
.portada-redondeada .art img { border-radius: 18px; }
.portada-disco .art img { border-radius: 50%; animation: spin 9s linear infinite; animation-play-state: paused;
  -webkit-mask: radial-gradient(circle, transparent 7%, #000 7.5%); mask: radial-gradient(circle, transparent 7%, #000 7.5%); }
html[data-playing="true"] .portada-disco .art img { animation-play-state: running; }
@keyframes spin { to { transform: rotate(1turn); } }

.info { min-width: 0; display: grid; gap: 10px; align-content: center; max-height: 100%; }
h1 { font-family: var(--title); font-size: clamp(28px, 4.4vw, 60px); line-height: 1.02; letter-spacing: -0.02em; text-wrap: balance; }
#artist { color: var(--dim); font-size: clamp(15px, 1.6vw, 20px); }
.lyrics { margin-top: 18px; max-height: 42vh; overflow: hidden; mask: linear-gradient(transparent, #000 20%, #000 80%, transparent); }
.lyrics p { padding: 6px 0; font-size: clamp(18px, 2vw, 28px); font-weight: 600; color: rgb(241 236 227 / 0.32); cursor: pointer; transition: color 200ms; }
.lyrics p.on { color: var(--ink); }
.lyrics p.none { white-space: pre-wrap; font-size: 15px; font-weight: 400; }
.sin-letra .lyrics { display: none; }
.layout-centro .lyrics { max-height: 22vh; width: min(100%, 760px); }

.controls { position: relative; display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: 8px 14px; padding: 0 clamp(20px, 5vw, 72px) calc(24px + var(--muiska-safe-bottom, 0px)); }
.time { font: 500 12px var(--font-mono, monospace); color: var(--dim); }
.bar { height: 18px; display: flex; align-items: center; cursor: pointer;
  background: linear-gradient(rgb(255 255 255 / 0.14), rgb(255 255 255 / 0.14)) center / 100% 4px no-repeat; }
.fill { height: 4px; border-radius: 4px; background: var(--muiska-accent); }
.buttons { grid-column: 1 / -1; display: flex; justify-content: center; align-items: center; gap: 14px; }
.btn { width: 48px; height: 48px; border-radius: 50%; border: 0; background: rgb(255 255 255 / 0.08); color: var(--ink); font-size: 18px; cursor: pointer; transition: transform 150ms cubic-bezier(0.2, 0, 0, 1), background 150ms; }
.btn:active { transform: scale(0.94); }
.btn.main { width: 64px; height: 64px; background: var(--muiska-accent); color: var(--muiska-accent-ink); font-size: 20px; }
.btn.small { width: 40px; height: 40px; font-size: 15px; color: var(--dim); }
#like[aria-pressed="true"] { color: var(--muiska-accent); }
.i-pause { display: none; }
html[data-playing="true"] .i-play { display: none; }
html[data-playing="true"] .i-pause { display: inline; }

@media (max-width: 720px) {
  .layout-dividido .stage { grid-template-columns: 1fr; text-align: center; justify-items: center; align-content: center; }
  .art { width: min(78vw, 42vh); }
  .lyrics { display: none; }
}
`;
    return {
      "manifest.json": manifest({ id, name: String(v.name), description: "Reproductor creado con la plantilla de Muiska.", kind: "player", entry: "index.html", i18n: REPRO_I18N }),
      "index.html": html,
      "style.css": css,
      "theme.js": REPRO_JS,
    };
  },
};

// ---------- Plantilla «En blanco» (para programar) ----------
const blanco: Template = {
  id: "blanco",
  name: "En blanco",
  newName: "Mi tema",
  kindLabel: "HTML · PARA PROGRAMAR",
  description: "Un esqueleto mínimo y comentado que usa MuiskaAPI. Para quien quiere escribir su tema desde cero en el editor.",
  fields: [{ key: "kind", type: "choice", label: "Tipo", hint: "Reproductor: sustituye la pantalla Reproduciendo. App: sustituye toda la interfaz.", options: [["player", "Reproductor"], ["app", "App completa"]] }],
  defaults: { kind: "player" },
  build(id, v) {
    return {
      "manifest.json": manifest({
        id,
        name: String(v.name),
        description: "Tema escrito a mano con MuiskaAPI.",
        kind: v.kind === "app" ? "app" : "player",
        entry: "index.html",
        settings: [{ id: "accent", type: "color", label: "Color principal", default: "#8a7df2" }],
        // Traducciones: la clave es el texto tal cual; MuiskaAPI.t() y data-i18n las usan.
        i18n: { en: { "Nada sonando": "Nothing playing", "Reproducir / pausar": "Play / pause", "Color principal": "Main color" } },
      }),
      "index.html": `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="stylesheet" href="style.css" />
</head>
<body>
  <h1 id="title">Nada sonando</h1>
  <p id="artist"></p>
  <p class="time"><span id="cur">0:00</span> / <span id="dur">0:00</span></p>
  <button id="play" data-i18n>Reproducir / pausar</button>
  <script src="theme.js"></script>
</body>
</html>
`,
      "style.css": `/* --setting-accent sale de manifest.json → settings (el usuario lo cambia en Ajustes). */
body { margin: 0; min-height: 100vh; display: grid; place-content: center; gap: 12px; text-align: center;
  background: var(--bg-primary); color: var(--text-primary); font-family: var(--font-display); }
h1 { font-size: 40px; }
#artist { color: var(--text-secondary); }
.time { font-family: var(--font-mono); color: var(--text-muted); }
button { justify-self: center; padding: 12px 20px; border: 0; border-radius: 999px; cursor: pointer;
  background: var(--setting-accent); color: var(--bg-primary); font: inherit; font-weight: 600; }
`,
      "theme.js": `// 1) Espera al primer estado. 2) Pinta. 3) Repite cuando haya cambios.
const api = window.MuiskaAPI;
const $ = (id) => document.getElementById(id);

function render() {
  const t = api.state.currentTrack;
  $("title").textContent = t ? t.title : api.t("Nada sonando");
  $("artist").textContent = t ? t.artist : "";
}

api.ready(render);
api.on("trackChange", render);
api.on("localeChange", render);
api.on("timeUpdate", ({ progress, duration }) => {
  $("cur").textContent = api.util.formatTime(progress);
  $("dur").textContent = api.util.formatTime(duration);
});
$("play").onclick = () => api.controls.toggle();
`,
    };
  },
};

export const TEMPLATES: Template[] = [paleta, reproductor, blanco];

/** Id de carpeta a partir de un nombre: «Mi Tema Ñandú» → «mi-tema-nandu». */
export function slugify(name: string): string {
  return (
    name
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "mi-tema"
  );
}
