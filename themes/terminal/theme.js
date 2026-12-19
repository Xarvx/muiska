// Terminal — un tema «app»: sustituye toda la interfaz de Muiska.
// Ejemplo completo de MuiskaAPI: estado, eventos, controles, biblioteca (playlists y
// búsqueda), letra, almacenamiento propio (historial de comandos y color) y volver a la
// interfaz normal con MuiskaAPI.ui.openNative().

const api = window.MuiskaAPI;
const $ = (id) => document.getElementById(id);
const fmt = api.util.formatTime;
const narrow = matchMedia("(max-width: 760px)");

const view = {
  pane: "lib", // panel con el foco: lib | list | side
  libSel: 0,
  listSel: 0,
  /** Qué muestra el panel central. */
  list: { type: "queue", title: "cola", tracks: [], playlistId: null },
  side: "lyrics", // lyrics | queue | help
  lyricLines: [],
  lyricOn: -2,
};
let history = [];
let histAt = -1;

// ---------- Utilidades ----------
const li = (cells, cls = "") => {
  const n = document.createElement("li");
  if (cls) n.className = cls;
  for (const [text, c] of cells) {
    const s = document.createElement("span");
    if (c) s.className = c;
    s.textContent = text;
    n.append(s);
  }
  return n;
};
const empty = (text) => Object.assign(document.createElement("li"), { className: "empty", textContent: text });
const pad = (n) => String(n).padStart(2, "0");
/** Textos traducidos con manifest.json → i18n (el original, en español, es la clave). */
const T = (s, v) => api.t(s, v);

function say(text) {
  // Mensajes del sistema en el panel lateral «ayuda/registro».
  $("status").textContent = text;
}

// ---------- Color: opción del tema o el que se guardó con «color …» ----------
function applyColor() {
  document.documentElement.dataset.ph = api.storage.get("color") || api.settings.fosforo || "verde";
}

// ---------- Biblioteca ----------
function renderLib() {
  const pls = api.state.playlists;
  view.libSel = Math.min(view.libSel, Math.max(0, pls.length - 1));
  $("lib").replaceChildren(
    ...(pls.length
      ? pls.map((p, i) => {
          const n = li([[p.liked ? "♥" : "·", "dim"], [p.name], [String(p.trackCount), "dim"]], i === view.libSel ? "is-sel" : "");
          n.addEventListener("click", () => {
            view.libSel = i;
            openPlaylist(p);
          });
          return n;
        })
      : [empty(T("sin playlists: importa o crea una en la interfaz normal (escribe «muiska»)"))]),
  );
  $("status").textContent = T("{n} playlists · {q} en cola", { n: pls.length, q: api.state.queue.length });
}

async function openPlaylist(p) {
  $("list-title").textContent = T("cargando {name}…", { name: p.name });
  try {
    const { tracks } = await api.library.playlist(p.id);
    view.list = { type: "playlist", title: `${p.name} (${tracks.length})`, tracks, playlistId: p.id };
    view.listSel = 0;
    focusPane("list");
  } catch (e) {
    say(`error: ${e.message}`);
  }
  renderList();
}

// ---------- Panel central ----------
function listTracks() {
  return view.list.type === "queue" ? api.state.queue : view.list.tracks;
}

function renderList() {
  const tracks = listTracks();
  const cur = api.state.currentTrack;
  view.listSel = Math.min(view.listSel, Math.max(0, tracks.length - 1));
  $("list-title").textContent = view.list.type === "queue" ? `${T("cola")} (${tracks.length})` : view.list.title;
  const playingAt = view.list.type === "queue" ? api.state.queueIndex - api.state.queueOffset : -1;
  $("list").replaceChildren(
    ...(tracks.length
      ? tracks.map((t, i) => {
          const playing = view.list.type === "queue" ? i === playingAt : !!cur && cur.ref === t.ref;
          const cls = [i === view.listSel ? "is-sel" : "", playing ? "is-playing" : ""].join(" ").trim();
          const n = li([[pad(i + 1), "dim"], [`${t.title} — ${t.artist}`], [fmt(t.duration), "dim"]], cls);
          n.addEventListener("click", () => {
            view.listSel = i;
            playSelected();
          });
          n.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            api.controls.enqueue(t).then(() => say(T("a la cola: {title}", { title: t.title })));
          });
          return n;
        })
      : [empty(T(view.list.type === "search" ? "sin resultados" : "nada aquí todavía: elige una playlist o busca algo"))]),
  );
  scrollSel("list");
}

function playSelected() {
  const i = view.listSel;
  const l = view.list;
  if (l.type === "queue") api.controls.playQueueIndex(api.state.queueOffset + i);
  else if (l.type === "playlist") api.controls.loadPlaylist(l.playlistId, i);
  else api.controls.playTracks(l.tracks, i, T("búsqueda: {q}", { q: l.title }));
}

// ---------- Panel lateral: letra, cola o ayuda ----------
const HELP = [
  "comandos:",
  "  <texto>          buscar canciones",
  "  play | p         reproducir / pausar",
  "  sig | n          siguiente",
  "  ant | b          anterior",
  "  vol <0-100>      volumen",
  "  ir <m:ss>        saltar a ese minuto",
  "  aleatorio | s    alternar aleatorio",
  "  repetir | r      off → todo → una",
  "  like             me gusta (pista actual)",
  "  cola | letra     panel lateral",
  "  color <verde|ambar|hielo|caratula>",
  "  muiska           interfaz normal",
  "  ajustes          ajustes de Muiska",
  "",
  "teclas: tab cambia de panel · ↑↓ / j k mueven",
  "enter elige · espacio pausa · / escribe",
  "esc vuelve a la interfaz normal",
];

function renderSide() {
  const box = $("side");
  $("tabs").children[2].textContent = `[3] ${T(view.side === "queue" ? "cola" : view.side === "help" ? "ayuda" : "letra")}`;
  $("side-title").textContent = T(view.side === "queue" ? "a continuación" : view.side === "help" ? "ayuda" : "letra");
  if (view.side === "help") {
    box.replaceChildren(...HELP.map((t) => Object.assign(document.createElement("p"), { className: "plain", textContent: t ? T(t) : " " })));
    return;
  }
  if (view.side === "queue") {
    const at = api.state.queueIndex - api.state.queueOffset;
    const next = api.state.queue.slice(at + 1, at + 40);
    box.replaceChildren(
      ...(next.length
        ? next.map((t, k) => {
            const p = document.createElement("p");
            p.textContent = `${pad(k + 1)} ${t.title} — ${t.artist}`;
            p.onclick = () => api.controls.playQueueIndex(api.state.queueOffset + at + 1 + k);
            return p;
          })
        : [Object.assign(document.createElement("p"), { className: "plain", textContent: "la cola termina aquí" })]),
    );
    return;
  }
  const l = api.state.lyrics;
  view.lyricLines = l && l.synced ? l.lines : [];
  view.lyricOn = -2;
  if (view.lyricLines.length) {
    box.replaceChildren(
      ...view.lyricLines.map((ln) => {
        const p = document.createElement("p");
        p.textContent = ln.text || "♪";
        p.onclick = () => api.controls.seek(ln.time);
        return p;
      }),
    );
    syncLyric(api.state.progress);
  } else {
    box.replaceChildren(Object.assign(document.createElement("p"), { className: "plain", textContent: l && l.plain ? l.plain : api.state.currentTrack ? "sin letra para esta canción" : "—" }));
  }
}

function syncLyric(t) {
  if (view.side !== "lyrics" || !view.lyricLines.length) return;
  const i = api.util.lineAt(view.lyricLines, t + 0.25);
  if (i === view.lyricOn) return;
  view.lyricOn = i;
  const ps = $("side").children;
  for (let k = 0; k < ps.length; k++) ps[k].classList.toggle("on", k === i);
  ps[Math.max(0, i)]?.scrollIntoView({ block: "center", behavior: "smooth" });
}

// ---------- Reproduciendo ----------
function renderNow() {
  const { currentTrack: t, isPlaying, isLoading, stream } = api.state;
  $("state-icon").textContent = !t ? "■" : isLoading ? "…" : isPlaying ? "▶" : "❚❚";
  $("now-title").textContent = t ? t.title : T("nada sonando");
  $("now-artist").textContent = t ? ` — ${t.artist}` : "";
  $("now-tech").textContent = stream && stream.codec ? `${stream.codec.toLowerCase()} ${stream.bitrate ? Math.round(stream.bitrate) + "kbps" : ""}` : "";
  const { shuffle, repeat } = api.state;
  $("flags").textContent = [shuffle ? "[aleatorio]" : "[ordenado]", repeat === "off" ? "[sin repetir]" : repeat === "all" ? "[repetir: todo]" : "[repetir: una]"].map((x) => T(x)).join(" ");
  renderVol();
  renderTime();
}

function bar(k, cells) {
  const full = Math.round(Math.min(1, Math.max(0, k)) * cells);
  return "[" + "█".repeat(full) + "░".repeat(cells - full) + "]";
}

function renderTime() {
  const { progress, duration } = api.state;
  const cells = narrow.matches ? 18 : 40;
  $("bar").textContent = bar(duration ? progress / duration : 0, cells);
  $("bar").dataset.cells = String(cells);
  $("time").textContent = `${fmt(progress)} / ${fmt(duration)}`;
  syncLyric(progress);
}

function renderVol() {
  const v = api.state.volume;
  $("vol").textContent = `vol ${"▮".repeat(Math.round(v * 10))}${"▯".repeat(10 - Math.round(v * 10))} ${Math.round(v * 100)}%`;
}

$("bar").addEventListener("click", (e) => {
  // Cada carácter del bloque es un tramo de la canción.
  const r = e.currentTarget.getBoundingClientRect();
  const k = (e.clientX - r.left) / r.width;
  api.controls.seek(Math.max(0, Math.min(1, k)) * api.state.duration);
});

// ---------- Foco y teclado ----------
function focusPane(name) {
  view.pane = name;
  for (const p of document.querySelectorAll(".pane")) p.classList.toggle("is-shown", p.dataset.pane === name);
  for (const b of $("tabs").children) b.setAttribute("aria-selected", String(b.dataset.pane === name));
  $(`pane-${name}`).focus({ preventScroll: true });
}

function scrollSel(id) {
  $(id).querySelector(".is-sel")?.scrollIntoView({ block: "nearest" });
}

function move(d) {
  if (view.pane === "lib") {
    view.libSel = Math.max(0, Math.min(api.state.playlists.length - 1, view.libSel + d));
    renderLib();
    scrollSel("lib");
  } else if (view.pane === "list") {
    view.listSel = Math.max(0, Math.min(listTracks().length - 1, view.listSel + d));
    renderList();
  } else {
    $("side").scrollBy({ top: d * 40 });
  }
}

$("tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (b) focusPane(b.dataset.pane);
});
for (const p of document.querySelectorAll(".pane")) p.addEventListener("focus", () => (view.pane = p.dataset.pane));

document.addEventListener("keydown", (e) => {
  if (e.target === $("cmd")) return;
  const order = ["lib", "list", "side"];
  const handled = () => e.preventDefault(); // lo que el tema usa no vuelve a Muiska
  switch (e.key) {
    case "Tab":
      handled();
      focusPane(order[(order.indexOf(view.pane) + (e.shiftKey ? 2 : 1)) % 3]);
      break;
    case "ArrowDown":
    case "j":
      handled();
      move(1);
      break;
    case "ArrowUp":
    case "k":
      handled();
      move(-1);
      break;
    case "Enter":
      handled();
      if (view.pane === "lib" && api.state.playlists[view.libSel]) openPlaylist(api.state.playlists[view.libSel]);
      else if (view.pane === "list" && listTracks().length) playSelected();
      break;
    case " ":
      handled();
      api.controls.toggle();
      break;
    case "/":
      handled();
      $("cmd").focus();
      break;
    case "n":
      handled();
      api.controls.next();
      break;
    case "b":
      handled();
      api.controls.prev();
      break;
    case "s":
      handled();
      api.controls.toggleShuffle();
      break;
    case "r":
      handled();
      api.controls.cycleRepeat();
      break;
    case "l":
      handled();
      view.side = "lyrics";
      renderSide();
      break;
    case "c":
      handled();
      view.side = "queue";
      renderSide();
      break;
    case "+":
      handled();
      api.controls.setVolume(api.state.volume + 0.05);
      break;
    case "-":
      handled();
      api.controls.setVolume(api.state.volume - 0.05);
      break;
    case "1":
    case "2":
    case "3":
      handled();
      focusPane(order[Number(e.key) - 1]);
      break;
    // Escape no se marca: llega a Muiska, que muestra la interfaz normal.
  }
});

// ---------- Línea de comandos ----------
// Nombres de color en español o inglés → el valor de la opción «fosforo».
const COLORS = { verde: "verde", green: "verde", ambar: "ambar", amber: "ambar", hielo: "hielo", ice: "hielo", caratula: "caratula", cover: "caratula" };
function parseTime(s) {
  const p = s.split(":").map(Number);
  return p.some(Number.isNaN) ? NaN : p.reduce((a, b) => a * 60 + b, 0);
}

async function run(raw) {
  const line = raw.trim();
  if (!line) return;
  history = [line, ...history.filter((h) => h !== line)].slice(0, 30);
  api.storage.set("history", history);
  const [cmd, ...rest] = line.split(/\s+/);
  const arg = rest.join(" ");
  const c = cmd.toLowerCase();
  try {
    switch (c) {
      case "ayuda": case "help": case "?":
        view.side = "help";
        renderSide();
        if (narrow.matches) focusPane("side");
        return;
      case "play": case "p": case "pausa": case "pause":
        return void api.controls.toggle();
      case "sig": case "n": case "next":
        return void api.controls.next();
      case "ant": case "b": case "prev":
        return void api.controls.prev();
      case "vol": {
        const v = Number(arg);
        if (Number.isNaN(v)) return say(T("uso: vol 0-100"));
        return void api.controls.setVolume(v / 100);
      }
      case "ir": case "seek": case "go": {
        const s = parseTime(arg);
        if (Number.isNaN(s)) return say(T("uso: ir 1:23"));
        return void api.controls.seek(s);
      }
      case "aleatorio": case "s": case "shuffle":
        return void api.controls.toggleShuffle();
      case "repetir": case "r": case "repeat":
        return void api.controls.cycleRepeat();
      case "like": case "megusta":
        return say((await api.controls.like()) ? T("añadida a me gusta") : T("quitada de me gusta"));
      case "cola": case "queue":
        view.side = "queue";
        view.list = { type: "queue", title: "cola", tracks: [], playlistId: null };
        renderSide();
        renderList();
        return focusPane(narrow.matches ? "list" : view.pane);
      case "letra": case "lyrics":
        view.side = "lyrics";
        renderSide();
        return narrow.matches && focusPane("side");
      case "color":
        if (!COLORS[arg]) return say(T("colores: verde ambar hielo caratula"));
        await api.storage.set("color", COLORS[arg]); // se recuerda aunque cambie la opción del tema
        return applyColor();
      case "muiska": case "salir": case "exit":
        return void api.ui.openNative("home");
      case "ajustes": case "settings":
        return void api.ui.openNative("settings");
      case "buscar": case "search":
        return search(arg);
      default:
        return search(line);
    }
  } catch (e) {
    say(`error: ${e.message}`);
  }
}

async function search(q) {
  if (!q) return;
  $("list-title").textContent = T("buscando «{q}»…", { q });
  focusPane("list");
  try {
    const { tracks } = await api.library.search(q);
    view.list = { type: "search", title: `«${q}» (${tracks.length})`, tracks, playlistId: null };
    view.listSel = 0;
    renderList();
  } catch (e) {
    say(`error: ${e.message}`);
  }
}

// Sin <form>: el sandbox de los temas no deja enviar formularios, así que se escucha Enter.
$("cmd").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    const v = $("cmd").value;
    $("cmd").value = "";
    histAt = -1;
    run(v);
  } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
    e.preventDefault();
    histAt = Math.max(-1, Math.min(history.length - 1, histAt + (e.key === "ArrowUp" ? 1 : -1)));
    $("cmd").value = histAt >= 0 ? history[histAt] : "";
  } else if (e.key === "Escape") {
    e.preventDefault();
    $("cmd").blur();
    focusPane(view.pane);
  }
});

// ---------- Reloj ----------
function tick() {
  const d = new Date();
  $("clock").textContent = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
setInterval(tick, 15000);
tick();

// ---------- Arranque y eventos ----------
api.ready(() => {
  history = api.storage.get("history", []);
  applyColor();
  renderLib();
  renderList();
  renderSide();
  renderNow();
  focusPane(narrow.matches ? "list" : "lib");
});
// Otro idioma en Muiska: se repinta todo lo que pone este archivo (lo estático va con data-i18n).
api.on("localeChange", () => {
  renderLib();
  renderList();
  renderSide();
  renderNow();
});
api.on("trackChange", () => {
  renderNow();
  renderList();
  if (view.side === "queue") renderSide();
});
api.on("timeUpdate", renderTime);
api.on("playStateChange", renderNow);
api.on("modeChange", renderNow);
api.on("volumeChange", renderVol);
api.on("streamInfo", renderNow);
api.on("queueChange", () => {
  if (view.list.type === "queue") renderList();
  if (view.side === "queue") renderSide();
  renderLib();
});
api.on("lyricsChange", () => view.side === "lyrics" && renderSide());
api.on("playlistUpdated", renderLib);
api.on("settingsChange", applyColor);
api.on("visibilityChange", ({ visible }) => visible && focusPane(view.pane));
narrow.addEventListener("change", () => {
  renderTime();
  focusPane(view.pane);
});
