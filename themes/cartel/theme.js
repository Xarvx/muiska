// Cartel — todo pasa por window.MuiskaAPI.
// Lo interesante aquí: la paleta se calcula con el color de la carátula
// (MuiskaAPI.state.theme.coverColor) con contraste suficiente, y el título se ajusta
// para llenar su caja como en un cartel impreso.

const api = window.MuiskaAPI;
const $ = (id) => document.getElementById(id);
const fmt = api.util.formatTime;

const PAPER = "#efebe3";
const INK = "#111318";
let lines = [];
let at = -2;

// ---------- Color ----------
function rgb(hex) {
  const h = /^#[0-9a-f]{6}$/i.test(hex || "") ? hex : "#888888";
  return [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
}
function luminance(hex) {
  const [r, g, b] = rgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

function applyPalette() {
  const mode = api.settings.paleta || "caratula";
  const cover = api.state.theme.coverColor;
  let paper = PAPER;
  let ink = INK;
  let spot = "#e4572e";
  if (mode === "tinta") {
    paper = INK;
    ink = PAPER;
  } else if (mode === "caratula" && cover) {
    // Fondo: el color de la carátula algo apagado. Tinta: la que más contraste da.
    paper = api.util.mix(cover, "#8a8378", 0.18);
    ink = contrast(paper, INK) >= contrast(paper, PAPER) ? INK : PAPER;
    spot = ink === INK ? api.util.mix(cover, INK, 0.55) : api.util.mix(cover, PAPER, 0.5);
  }
  const root = document.documentElement.style;
  root.setProperty("--paper", paper);
  root.setProperty("--ink", ink);
  root.setProperty("--spot", spot);
}

// ---------- Título que llena la caja ----------
function fitTitle() {
  const el = $("title");
  const box = el.parentElement;
  const maxH = Math.max(80, (box.parentElement.clientHeight || innerHeight) * (innerWidth > 820 ? 0.42 : 0.22));
  let lo = 18;
  let hi = 260;
  // Búsqueda binaria del mayor tamaño que cabe a lo ancho y en hasta ~3 líneas.
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    el.style.fontSize = mid + "px";
    const fits = el.scrollWidth <= box.clientWidth + 1 && el.scrollHeight <= maxH;
    if (fits) lo = mid;
    else hi = mid;
  }
  el.style.fontSize = lo + "px";
}

// ---------- Pintado ----------
function paintTrack() {
  const { currentTrack: t, context, queueIndex, queue } = api.state;
  $("title").textContent = t ? t.title : api.t("Nada suena");
  $("artist").textContent = t ? t.artist : api.t("Elige una canción en Muiska");
  const img = $("cover");
  if (t && t.cover) img.src = t.cover;
  else img.removeAttribute("src");
  const n = queueIndex >= 0 ? queueIndex + 1 : 0;
  const total = api.state.queueOffset + queue.length;
  $("no").textContent = n ? `Nº ${String(n).padStart(2, "0")}/${String(total).padStart(2, "0")}` : "Nº —";
  $("num").textContent = String(n || 0).padStart(2, "0");
  $("ctx").textContent = context ? context.name : "";
  $("b-like").setAttribute("aria-pressed", String(!!(t && t.liked)));
  paintTech();
  paintTicker();
  requestAnimationFrame(fitTitle);
}

function paintTech() {
  const s = api.state.stream;
  $("tech").textContent = s && s.codec ? `${s.codec}${s.bitrate ? " " + Math.round(s.bitrate) + " KBPS" : ""}` : "";
}

function paintTicker() {
  const { queue, queueIndex, queueOffset } = api.state;
  const i = queueIndex - queueOffset;
  const next = i >= 0 ? queue.slice(i + 1, i + 8) : [];
  $("ticker-run").textContent = next.length ? api.t("A CONTINUACIÓN") + "   " + next.map((t) => `${t.title} — ${t.artist}`).join("   ✳   ") : "";
}

function paintTime() {
  const { progress, duration } = api.state;
  $("cur").textContent = fmt(progress);
  $("dur").textContent = fmt(duration);
  $("fill").style.width = duration > 0 ? `${(progress / duration) * 100}%` : "0";
  syncVerse(progress);
}

// ---------- Letra en grande ----------
function setLyrics() {
  const l = api.state.lyrics;
  lines = l && l.synced ? l.lines.filter((x) => x.text) : [];
  at = -2;
  const verse = $("verse");
  verse.classList.toggle("is-empty", !lines.length);
  if (!lines.length) {
    $("prev-line").textContent = "";
    $("now-line").textContent = api.state.currentTrack ? api.state.currentTrack.album || "" : "";
  }
  syncVerse(api.state.progress);
}

function syncVerse(t) {
  if (!lines.length) return;
  const i = api.util.lineAt(lines, t + 0.3);
  if (i === at) return;
  at = i;
  const verse = $("verse");
  verse.classList.add("swap");
  setTimeout(() => {
    $("prev-line").textContent = i > 0 ? lines[i - 1].text : "";
    $("now-line").textContent = i >= 0 ? lines[i].text : "♪";
    verse.classList.remove("swap");
  }, 150);
}

// ---------- Controles ----------
$("b-play").addEventListener("click", () => api.controls.toggle());
$("b-prev").addEventListener("click", () => api.controls.prev());
$("b-next").addEventListener("click", () => api.controls.next());
$("b-like").addEventListener("click", () => api.controls.like());
$("track").addEventListener("click", (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  api.controls.seek(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * api.state.duration);
});
$("track").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
  e.preventDefault();
  api.controls.seek(api.state.progress + (e.key === "ArrowRight" ? 5 : -5));
});
addEventListener("resize", () => requestAnimationFrame(fitTitle));

// ---------- Eventos ----------
api.ready(() => {
  applyPalette();
  paintTrack();
  paintTime();
  setLyrics();
  // Las fuentes del tema tardan un instante: reajustar al tenerlas.
  document.fonts.ready.then(fitTitle);
});
api.on("trackChange", paintTrack);
api.on("localeChange", () => {
  paintTrack();
  paintTicker();
});
api.on("queueChange", paintTicker);
api.on("likeChange", paintTrack);
api.on("streamInfo", paintTech);
api.on("timeUpdate", paintTime);
api.on("lyricsChange", setLyrics);
api.on("themeChange", applyPalette);
api.on("settingsChange", () => {
  applyPalette();
  requestAnimationFrame(fitTitle);
});
api.on("visibilityChange", ({ visible }) => visible && requestAnimationFrame(fitTitle));
