// Vinilo — todo lo que hace este tema pasa por window.MuiskaAPI.
// · Pinta desde MuiskaAPI.state (instantánea inmutable del reproductor).
// · Se actualiza con MuiskaAPI.on("trackChange" | "timeUpdate" | …).
// · Manda órdenes con MuiskaAPI.controls.* (play, seek, like…).
// Las opciones del manifest (rpm, madera, letra, grano) llegan como atributos en <html>
// (data-setting-*) y en MuiskaAPI.settings: casi todo se resuelve en CSS.

const api = window.MuiskaAPI;
const $ = (id) => document.getElementById(id);
const fmt = api.util.formatTime;

// Ángulos del brazo: en reposo fuera del disco; al sonar, del surco exterior al interior.
const ARM_REST = -8;
const ARM_START = 12;
const ARM_END = 33;

let lines = [];
let lineIndex = -2;

function sideLabel(i) {
  // A1, A2… y B1… a partir de la mitad de la cola, como en un LP.
  const total = api.state.queue.length;
  const half = Math.max(1, Math.ceil(total / 2));
  return i < half ? `A${i + 1}` : `B${i - half + 1}`;
}

function paintTrack() {
  const { currentTrack: t, context } = api.state;
  $("title").textContent = t ? t.title : api.t("Pon un disco");
  $("artist").textContent = t ? t.artist : api.t("Elige una canción en Muiska");
  const label = $("label");
  if (t && t.cover) label.src = t.cover;
  else label.removeAttribute("src");
  const pos = api.state.queueIndex;
  $("ctx").textContent = t ? `${pos >= 0 ? sideLabel(pos - api.state.queueOffset) + " · " : ""}${context ? context.name : api.t("Cola")}` : api.t("LADO A");
  $("like").setAttribute("aria-pressed", String(!!(t && t.liked)));
  $("rpm").textContent = api.settings.rpm === "45" ? "45 RPM" : "33 RPM";
  paintTech();
  paintArm();
  paintUpNext();
}

function paintTech() {
  const s = api.state.stream;
  $("tech").textContent = s && s.codec ? `${s.codec}${s.bitrate ? " · " + Math.round(s.bitrate) + " KBPS" : ""}` : "";
}

// El brazo avanza ~20° en toda la canción: se mueve a saltos de 0,2° (casi invisibles) y sin
// transición. Con una transición de 700 ms y avisos cada 250 ms nunca dejaba de animarse, y el
// WebView dibujaba a 120 fps todo el rato (en Android, casi un núcleo entero).
const ARM_STEP = 0.2;
let armShown = NaN;
function paintArm() {
  const { currentTrack, progress, duration } = api.state;
  const k = duration > 0 ? Math.min(1, progress / duration) : 0;
  const raw = currentTrack ? ARM_START + (ARM_END - ARM_START) * k : ARM_REST;
  const angle = Math.round(raw / ARM_STEP) * ARM_STEP;
  if (angle === armShown) return;
  // Solo los saltos grandes (otra canción, adelantar, pausa al inicio) se ven girar.
  $("arm").classList.toggle("is-swinging", !(Math.abs(angle - armShown) < 2));
  armShown = angle;
  $("arm").style.setProperty("--arm", angle.toFixed(1) + "deg");
}

function paintTime() {
  const { progress, duration } = api.state;
  $("cur").textContent = fmt(progress);
  $("dur").textContent = fmt(duration);
  $("fill").style.width = duration > 0 ? `${(progress / duration) * 100}%` : "0";
  $("groove").setAttribute("aria-valuenow", String(Math.round(progress)));
  paintArm();
  syncLyric(progress);
}

function paintUpNext() {
  const { queue, queueIndex, queueOffset } = api.state;
  const at = queueIndex - queueOffset;
  const next = at >= 0 ? queue.slice(at + 1, at + 4) : [];
  $("up-wrap").hidden = !next.length;
  $("up").replaceChildren(
    ...next.map((t, k) => {
      const li = document.createElement("li");
      const side = document.createElement("span");
      side.className = "up__side";
      side.textContent = sideLabel(at + 1 + k);
      const name = document.createElement("span");
      name.className = "up__name";
      const b = document.createElement("b");
      b.textContent = t.title;
      name.append(b, ` — ${t.artist}`);
      li.append(side, name);
      li.addEventListener("click", () => api.controls.playQueueIndex(queueOffset + at + 1 + k));
      return li;
    }),
  );
}

// ---------- Letra: la línea que suena y la siguiente ----------
function setLyrics() {
  const l = api.state.lyrics;
  lines = l && l.synced ? l.lines.filter((x) => x.text) : [];
  lineIndex = -2;
  $("lyric").hidden = !lines.length || api.settings.letra === false;
  syncLyric(api.state.progress);
}

function syncLyric(t) {
  if (!lines.length) return;
  const i = api.util.lineAt(lines, t + 0.3);
  if (i === lineIndex) return;
  lineIndex = i;
  const box = $("lyric");
  box.classList.add("swap");
  setTimeout(() => {
    $("lyric-now").textContent = i >= 0 ? lines[i].text : "♪";
    $("lyric-next").textContent = lines[i + 1] ? lines[i + 1].text : "";
    box.classList.remove("swap");
  }, 160);
}

// ---------- Controles ----------
// Otro idioma en Muiska: lo estático se traduce solo (data-i18n); lo que pinta este archivo, aquí.
api.on("localeChange", () => paintTrack());
$("play").addEventListener("click", () => api.controls.toggle());
$("record").addEventListener("click", () => api.controls.toggle());
$("prev").addEventListener("click", () => api.controls.prev());
$("next").addEventListener("click", () => api.controls.next());
$("like").addEventListener("click", () => api.controls.like());
$("shuffle").addEventListener("click", () => api.controls.toggleShuffle());

function seekFrom(e) {
  const r = $("groove").getBoundingClientRect();
  const k = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  api.controls.seek(k * api.state.duration);
}
$("groove").addEventListener("click", seekFrom);
$("groove").addEventListener("keydown", (e) => {
  if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
    e.preventDefault(); // si no, la tecla volvería a Muiska
    api.controls.seek(api.state.progress + (e.key === "ArrowRight" ? 5 : -5));
  }
});

// ---------- Giro en Android (ver style.css) ----------
const SPIN_FPS = 30;
let spinTimer = 0;
let spinAngle = 0;
let spinLast = 0;
function spinTurnMs() {
  return parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--spin")) * 1000 || 1800;
}
function syncSpin() {
  const s = api.state;
  const on =
    s.platform === "android" && s.isPlaying && s.visible !== false && (s.motion || "full") === "full" &&
    !matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (on === !!spinTimer) return;
  if (!on) {
    clearInterval(spinTimer);
    spinTimer = 0;
    return;
  }
  const label = $("label");
  spinLast = performance.now();
  spinTimer = setInterval(() => {
    const now = performance.now();
    spinAngle = (spinAngle + ((now - spinLast) / spinTurnMs()) * 360) % 360;
    spinLast = now;
    label.style.setProperty("--rot", spinAngle.toFixed(1) + "deg");
  }, 1000 / SPIN_FPS);
}

// ---------- Eventos ----------
api.ready(() => {
  syncSpin();
  paintTrack();
  paintTime();
  setLyrics();
  $("shuffle").setAttribute("aria-pressed", String(api.state.shuffle));
});
api.on("trackChange", paintTrack);
api.on("queueChange", paintUpNext);
api.on("likeChange", paintTrack);
api.on("timeUpdate", paintTime);
api.on("streamInfo", paintTech);
api.on("lyricsChange", setLyrics);
api.on("settingsChange", () => {
  paintTrack();
  setLyrics();
});
api.on("playStateChange", syncSpin);
api.on("motionChange", syncSpin);
api.on("visibilityChange", syncSpin);
api.on("modeChange", ({ shuffle }) => $("shuffle").setAttribute("aria-pressed", String(shuffle)));
