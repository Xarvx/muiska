import "@fontsource-variable/space-grotesk";
import "@fontsource-variable/jetbrains-mono";
import { lang, onLang, setupI18n, t } from "./i18n";
import {
  api,
  coverSrc,
  errMessage,
  LOW_CONFIDENCE,
  toTrackRow,
  type Collection,
  type CollectionKind,
  type Feed,
  type Genre,
  type Mix,
  type Shelf,
  type YtTrack,
  type NewTrack,
  type Play,
  type PlaylistSummary,
  type SearchResults,
  type Slot,
  type TrackRow,
  type YtAlbum,
  type YtArtist,
  type YtPlaylist,
} from "./api";
import { onTheme, previewAccent, setCover, themeState } from "./theme";
import { put } from "./store";
import { IS_ANDROID, native } from "./native-audio";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { setupLyrics } from "./lyrics";
import { setupFullscreen } from "./fullscreen";
import { setupRemote } from "./remote";
import { setupDevices } from "./devices";
import { setupThemes, type ThemeManager } from "./themes/manager";
import { ask, closeAsk, setupThemeUi } from "./themes/ui";
import { fillRows, rowsTo, sizeRows } from "./rows";
import { clearDrop, markDrop, setupSelection, setupTouchReorder, useHandle } from "./selection";
import { setupSession } from "./session";
import { ICONS, setupPullDown, setupSwipe, swallowClick, type SwipeAction } from "./gestures";
import { setupRoma } from "./roma";
import { paintArtists, setupArtistLinks, splitArtists } from "./artists";
import { setupMarquee } from "./marquee";
import { setupScrollHint } from "./scrollhint";
import { setupTips } from "./tips";
import ipadicLicense from "../src-tauri/data/IPADIC-LICENSE.txt?raw";
import { setupUpdates } from "./update";
import {
  badgeSlot,
  download,
  downloadList,
  downloadsSize,
  isDownloaded,
  isDownloading,
  cancelDownloads,
  onDownloads,
  refreshDownloads,
  removeAllDownloads,
  removeDownloads,
} from "./downloads";
import { closeMenu, menuIsOpen, openMenu, type MenuAnchor, type MenuItem } from "./menu";
import { Player, type QueueContext } from "./player";
import { motionMs, onSettings, setSetting, settings, type Settings } from "./settings";

// Lo inesperado queda en el registro (Ajustes → Acerca de → Copiar diagnóstico).
let logged = 0;
const logError = (what: unknown, where = "") => {
  if (++logged > 50) return; // un fallo en bucle no debe llenar el registro
  const e = what as Error | undefined;
  void api.logError(`${errMessage(what)}${where ? ` @ ${where}` : ""}${e?.stack ? `\n${e.stack}` : ""}`).catch(() => {});
};
window.addEventListener("error", (e) => e.message && logError(e.error ?? e.message, `${e.filename}:${e.lineno}`));
window.addEventListener("unhandledrejection", (e) => logError(e.reason, "promesa"));

// Idioma: antes de pintar nada, para que el HTML y todo lo que se cree después salga traducido.
setupI18n();

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const els = {
  form: $<HTMLFormElement>("import-form"),
  input: $<HTMLInputElement>("import-url"),
  btn: $<HTMLButtonElement>("import-btn"),
  status: $("import-status"),
  list: $<HTMLUListElement>("playlists"),
  libCount: $("lib-count"),
  homeCards: $("home-cards"),
  homeEmpty: $("home-empty"),
  homeRecent: $("home-recent-block"),
  homeQuick: $("home-quick"),
  homeQuickBlock: $("home-quick-block"),
  homeHistory: $("home-history"),
  homeHistoryBlock: $("home-history-block"),
  libraryCards: $("library-cards"),
  nav: $("nav"),
  searchForm: $<HTMLFormElement>("search-form"),
  searchInput: $<HTMLInputElement>("search-input"),
  searchTabs: $("search-tabs"),
  searchStatus: $("search-status"),
  searchResults: $("search-results"),
  back: $<HTMLButtonElement>("detail-back"),
  albumsBlock: $("detail-albums-block"),
  albums: $("detail-albums"),
  detail: $("detail"),
  cover: $<HTMLImageElement>("detail-cover"),
  owner: $("detail-owner"),
  title: $("detail-title"),
  stats: $("detail-stats"),
  playAll: $<HTMLButtonElement>("detail-play"),
  tracks: $<HTMLOListElement>("tracks"),
  bar: $("bar"),
  barCover: $<HTMLImageElement>("bar-cover"),
  barTitle: $("bar-title"),
  barArtist: $("bar-artist"),
  barCodec: $("bar-codec"),
  prev: $<HTMLButtonElement>("ctl-prev"),
  toggle: $<HTMLButtonElement>("ctl-toggle"),
  next: $<HTMLButtonElement>("ctl-next"),
  seek: $("seek"),
  seekFill: $("seek-fill"),
  seekBuf: $("seek-buf"),
  tCur: $("t-cur"),
  tDur: $("t-dur"),
  vol: $<HTMLInputElement>("vol"),
  toast: $("toast"),
  like: $<HTMLButtonElement>("ctl-like"),
  shuffle: $<HTMLButtonElement>("ctl-shuffle"),
  repeat: $<HTMLButtonElement>("ctl-repeat"),
  queueBtn: $<HTMLButtonElement>("ctl-queue"),
  queue: $("queue"),
  queueList: $<HTMLOListElement>("queue-list"),
  queueCount: $("queue-count"),
  newPlBtn: $<HTMLButtonElement>("new-pl-btn"),
  newPlForm: $<HTMLFormElement>("new-pl-form"),
  newPlName: $<HTMLInputElement>("new-pl-name"),
  dAdd: $<HTMLButtonElement>("detail-add"),
  dRename: $<HTMLButtonElement>("detail-rename"),
  dDelete: $<HTMLButtonElement>("detail-delete"),
  dCover: $<HTMLButtonElement>("detail-cover-btn"),
  dSync: $<HTMLButtonElement>("detail-sync"),
  dDownload: $<HTMLButtonElement>("detail-download"),
  dComplete: $<HTMLButtonElement>("detail-complete"),
};

const player = new Player();
/** Motor de temas (se crea al final, cuando todo lo que usa ya existe). */
let themeMgr: ThemeManager | null = null;
let themeUi: ReturnType<typeof setupThemeUi> | null = null;

let playlists: PlaylistSummary[] = [];
/** Lo que muestra la vista de detalle (playlist importada, álbum, artista…). */
let detailKey: string | null = null;
let detailTracks: TrackRow[] = [];
let detailCtx: QueueContext | null = null;
/** Playlist de la biblioteca que muestra el detalle (null si es álbum/artista de YTM). */
let detailPlaylist: PlaylistSummary | null = null;
let statsBase = "";
const isLocal = (p: PlaylistSummary | null) => p?.source === "local";
const isLikedPl = (p: PlaylistSummary | null) => p?.sourceId === "liked";
/** Los mixes los nombra Muiska: «Mix de» se traduce y lo que sigue, que es contenido, no. */
const mixName = (name: string) => (name.startsWith("Mix de ") ? t("Mix de {0}", { 0: name.slice(7) }) : name);
/** Nombre mostrado: «Me gusta» lleva un corazón. */
const plName = (p: PlaylistSummary) => (isLikedPl(p) ? "♥ " + t("Me gusta") : p.name);
const failedTracks = new Set<number>();
/** «1 PISTA» / «12 PISTAS» (el diccionario traduce ambas formas). */
const nTracks = (n: number) => `${n} ${n === 1 ? "PISTA" : "PISTAS"}`;
const imported = (n: number) => (n === 1 ? "1 pista importada" : `${n} pistas importadas`);

// ---------- Utilidades ----------
const mmss = (sec: number) => {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

const hhmm = (ms: number) => {
  const m = Math.round(ms / 60000);
  return m >= 60 ? `${Math.floor(m / 60)} H ${m % 60} MIN` : `${m} MIN`;
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setStatus(text: string, tone: "ok" | "error" | "" = "") {
  els.status.textContent = text;
  els.status.dataset.tone = tone;
}

let toastTimer = 0;
function toast(text: string, tone: "ok" | "error" = "error", action?: { label: string; run: () => void }) {
  els.toast.replaceChildren(el("span", "", text));
  if (action) {
    const b = el("button", "toast__act", action.label);
    b.type = "button";
    b.addEventListener("click", () => {
      els.toast.hidden = true;
      action.run();
    });
    els.toast.append(b);
  }
  els.toast.dataset.tone = tone;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (els.toast.hidden = true), action ? 6500 : 4200);
}
const fail = (err: unknown) => toast(errMessage(err));

/** Dice `text` solo si la espera se nota; lo que devuelve lo quita al terminar. */
function waiting(text: string): () => void {
  let shownAs = 0;
  const timer = window.setTimeout(() => {
    toast(text, "ok");
    shownAs = toastTimer;
  }, 400);
  return () => {
    clearTimeout(timer);
    if (shownAs && shownAs === toastTimer) els.toast.hidden = true;
  };
}

// ---------- Navegación ----------
type ViewName = "home" | "search" | "library" | "profile" | "settings" | "detail";
let view: ViewName = "home";
/** Vista a la que vuelve el botón "Volver" del detalle. */
let backTo: ViewName = "home";

/** Dónde estaba cada pantalla al salir de ella: al volver, sigue ahí. */
const scrollMemo = new Map<string, number>();
const stage = $("stage");
function screenKey(): string {
  if (view === "settings") return `settings/${settingsPage ?? ""}`;
  if (view === "search") return genreOpen() ? "search/genre" : `search/${searchTab}`;
  return view;
}
const rememberScroll = () => void scrollMemo.set(screenKey(), stage.scrollTop);
const restoreScroll = () => stage.scrollTo({ top: scrollMemo.get(screenKey()) ?? 0 });

/** `back`: se vuelve a ella (Ajustes conserva la página que estaba abierta). */
function showView(next: ViewName, back = false) {
  // Tocar la pestaña en la que ya estás sube al principio.
  // Al arrancar aún no hay ninguna a la vista, aunque `view` ya diga «home».
  const shown = document.documentElement.dataset.section === next;
  if (shown && next === view && next !== "detail" && next !== "settings" && !back) {
    stage.scrollTo({ top: 0, behavior: motionMs("med") ? "smooth" : "auto" });
    if (next === "search" && !isMobile()) els.searchInput.focus({ preventScroll: true });
    return;
  }
  rememberScroll();
  if (next === "detail" && view !== "detail") backTo = view;
  if (next !== "detail") openSeq++; // irse a otra sección cancela lo que se estaba abriendo
  view = next;
  document.documentElement.dataset.section = next;
  document.querySelectorAll<HTMLElement>(".view").forEach((v) => (v.hidden = v.dataset.view !== next));
  const navView = next === "detail" ? backTo : next;
  els.nav.querySelectorAll<HTMLElement>(".nav__item").forEach((b) => {
    const on = b.dataset.view === navView;
    b.classList.toggle("is-active", on);
    if (on) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });
  if (next === "search") {
    if (!isMobile()) els.searchInput.focus({ preventScroll: true });
    if (!els.searchInput.value.trim()) {
      renderRecentSearches();
      void renderGenres();
    }
  }
  if (next === "profile") void renderProfile();
  if (next === "settings") {
    if (!back) openSettingsPage(null, true);
    syncSettingsUi();
    renderDownloadSettings();
    void loadEngine();
  }
  if (next === "detail") stage.scrollTo({ top: 0 });
  else restoreScroll();
}

els.nav.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>(".nav__item");
  if (b) showView(b.dataset.view as ViewName);
});
els.back.addEventListener("click", () => closeDetail());

// Panel izquierdo plegado: solo iconos y carátulas, con el nombre al pasar el ratón.
function syncRail() {
  const label = settings.railCompact ? "Desplegar el panel" : "Plegar el panel";
  $("rail-fold").title = label;
  $("rail-fold").setAttribute("aria-label", label);
  els.nav.querySelectorAll<HTMLElement>(".nav__item").forEach((b) => {
    if (settings.railCompact) b.title = b.querySelector("span")?.textContent ?? "";
    else b.removeAttribute("title");
  });
}
$("rail-fold").addEventListener("click", () => setSetting("railCompact", !settings.railCompact));
onSettings((_, changed) => changed === "railCompact" && syncRail());
onLang(syncRail);
syncRail();

// ---------- Biblioteca ----------
let libFilter: "all" | "local" | "spotify" = "all";
$("library-filter").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-filter]");
  if (!b) return;
  const f = b.dataset.filter!;
  if (f === "downloads") return openDownloads();
  libFilter = f as typeof libFilter;
  $("library-filter").querySelectorAll("[data-filter]").forEach((x) => x.setAttribute("aria-checked", String(x === b)));
  renderPlaylists();
});
function renderPlaylists() {
  els.libCount.textContent = `${playlists.length} PL`;
  els.list.replaceChildren(
    ...playlists.map((p) => {
      const li = el("li", "pl");
      li.dataset.key = `pl:${p.id}`;
      li.setAttribute("role", "option");
      li.title = plName(p);
      li.tabIndex = 0;

      const img = el("img", "pl__cover");
      img.alt = "";
      img.loading = "lazy";
      if (p.coverUrl) img.src = coverSrc(p.coverUrl);
      img.classList.toggle("cover--liked", isLikedPl(p) && !p.coverUrl);

      const info = el("div");
      info.style.minWidth = "0";
      info.append(el("div", "pl__name", plName(p)), el("div", "meta", `${nTracks(p.trackCount)} · ${hhmm(p.durationMs)}`));
      li.append(img, info);

      const open = () => void selectPlaylist(p.id);
      attachMenu(li, (at) => playlistMenu(p, at));
      li.addEventListener("click", open);
      li.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open();
        }
      });
      return li;
    }),
  );
  markOpenPlaylist();

  const mk = (p: PlaylistSummary) =>
    card({
      title: isLikedPl(p) && !p.coverUrl ? t("Me gusta") : plName(p),
      sub: `${nTracks(p.trackCount)} · ${hhmm(p.durationMs)}`,
      cover: p.coverUrl,
      liked: isLikedPl(p),
      onOpen: () => void selectPlaylist(p.id),
      menu: (at) => playlistMenu(p, at),
    });
  els.homeCards.replaceChildren(...playlists.map(mk));
  const shown = libFilter === "all" ? playlists : playlists.filter((p) => p.source === libFilter);
  els.libraryCards.replaceChildren(...shown.map(mk));
  els.homeEmpty.hidden = playlists.length > 0;
  els.homeRecent.hidden = playlists.length === 0;
  renderQuick();
  renderHistory();
}
/** En el panel izquierdo, la playlist que se está viendo. */
function markOpenPlaylist() {
  els.list.querySelectorAll<HTMLElement>(".pl").forEach((li) => li.setAttribute("aria-selected", String(li.dataset.key === detailKey)));
}

// ---------- Inicio: accesos rápidos e historial ----------
const QUICK_MAX = 8;
function renderQuick() {
  const items = playlists.slice(0, QUICK_MAX);
  els.homeQuickBlock.hidden = items.length === 0;
  const playing = player.queueContext?.key;
  els.homeQuick.replaceChildren(
    ...items.map((p) => {
      const b = el("button", "quick__tile" + (playing === `pl:${p.id}` ? " is-playing" : ""));
      b.type = "button";
      const img = el("img", "quick__cover");
      img.alt = "";
      img.loading = "lazy";
      if (p.coverUrl) img.src = coverSrc(p.coverUrl);
      img.classList.toggle("cover--liked", isLikedPl(p) && !p.coverUrl);
      b.append(img, el("span", "quick__name", isLikedPl(p) && !p.coverUrl ? t("Me gusta") : plName(p)));
      b.addEventListener("click", () => void selectPlaylist(p.id));
      attachMenu(b, (at) => playlistMenu(p, at));
      return b;
    }),
  );
}

interface RecentCtx {
  key: string;
  name: string;
  coverUrl: string | null;
}
const RECENT_KEY = "muiska.recent";
const RECENT_MAX = 12;
const RECENT_KIND: Record<string, string> = { pl: "PLAYLIST", album: "ÁLBUM", playlist: "PLAYLIST", artist: "ARTISTA", radio: "MIX" };
/** Solo orígenes que se pueden volver a abrir (no búsquedas ni colas sueltas). */
const reopenable = (key: string) => /^(pl|album|playlist|artist|radio):./.test(key);

function loadRecent(): RecentCtx[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((r) => r && typeof r.key === "string" && reopenable(r.key)) : [];
  } catch {
    return [];
  }
}

function rememberContext(ctx: { key: string; name: string; coverUrl: string | null } | null) {
  if (!ctx || !reopenable(ctx.key)) return;
  const list = loadRecent().filter((r) => r.key !== ctx.key);
  list.unshift({ key: ctx.key, name: ctx.name, coverUrl: ctx.coverUrl });
  put(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_MAX)));
  renderHistory();
}

function openRecent(r: RecentCtx) {
  const [kind, ...rest] = r.key.split(":");
  const id = rest.join(":");
  if (kind === "pl") {
    if (playlists.some((p) => p.id === Number(id))) void selectPlaylist(Number(id));
    else toast("Esa playlist ya no existe");
  } else {
    void openCollection(kind as CollectionKind, id);
  }
}

function renderHistory() {
  // Las playlists propias que ya no existen desaparecen del historial.
  const list = loadRecent().filter((r) => !r.key.startsWith("pl:") || playlists.some((p) => `pl:${p.id}` === r.key));
  els.homeHistoryBlock.hidden = list.length === 0;
  els.homeHistory.replaceChildren(
    ...list.map((r) => {
      const pl = r.key.startsWith("pl:") ? playlists.find((p) => `pl:${p.id}` === r.key) : undefined;
      return card({
        title: pl ? plName(pl) : r.name,
        sub: RECENT_KIND[r.key.split(":")[0]] ?? "",
        cover: pl?.coverUrl ?? r.coverUrl,
        round: r.key.startsWith("artist:"),
        onOpen: () => openRecent(r),
        menu: pl ? (at) => playlistMenu(pl, at) : undefined,
      });
    }),
  );
}

// ---------- Inicio: recomendaciones ----------
const greet = () => {
  const h = new Date().getHours();
  return h < 6 ? "Buenas noches" : h < 13 ? "Buenos días" : h < 20 ? "Buenas tardes" : "Buenas noches";
};

/** Tarjeta de mix: la carátula de la semilla con un velo del color de la sección. */
function mixCard(m: Mix): HTMLElement {
  const c = card({
    title: m.name,
    sub: m.subtitle,
    cover: m.coverUrl,
    onOpen: () => void openCollection("radio", m.videoId),
  });
  c.classList.add("card--mix");
  c.querySelector(".card__open")?.prepend(el("span", "card__badge meta", "MIX"));
  return c;
}

/** «Selección rápida»: columnas de 4 filas compactas que se desplazan en horizontal. */
function quickPicks(shelf: Shelf, tracks: YtTrack[]): HTMLElement {
  const rows = tracks.map(toTrackRow);
  rows.forEach((r, i) => (r.position = i));
  const ctx: QueueContext = { key: `feed:${shelf.key}`, coverUrl: null, name: shelf.title };
  const grid = el("div", "picks");
  grid.append(
    ...rows.map((t, i) => {
      const b = el("button", "pick");
      b.type = "button";
      b.dataset.video = t.videoId ?? "";
      const img = el("img", "pick__cover");
      img.alt = "";
      img.loading = "lazy";
      if (t.coverUrl) img.src = coverSrc(t.coverUrl);
      const text = el("span", "pick__text");
      text.append(el("span", "pick__title", t.title), el("span", "pick__artist", t.artists));
      b.append(img, text);
      const play = () => {
        failedTracks.clear();
        void player.playQueue(rows, i, ctx);
      };
      b.addEventListener("click", play);
      attachMenu(b, (at) => trackMenu(t, at, { play }));
      return b;
    }),
  );
  return grid;
}

function shelfNode(s: Shelf): HTMLElement {
  const wrap = el("section", "block shelf");
  const head = el("div", "shelf__head");
  const titles = el("div");
  titles.append(el("h2", "section-title", s.title));
  if (s.subtitle) titles.append(el("p", "meta shelf__sub", s.subtitle));
  head.append(titles);
  wrap.append(head);
  const row = (items: HTMLElement[]) => {
    const r = el("div", "cards cards--row");
    r.append(...items);
    return r;
  };
  if (s.mixes?.length) wrap.append(row(s.mixes.map(mixCard)));
  if (s.tracks?.length) wrap.append(quickPicks(s, s.tracks));
  if (s.albums?.length) wrap.append(row(s.albums.map(albumCard)));
  if (s.playlists?.length) wrap.append(row(s.playlists.map(playlistCard)));
  if (s.artists?.length) wrap.append(row(s.artists.map(artistCard)));
  return wrap;
}

let feedGen = 0;
/** Sin recomendaciones: se reintenta solo, cada vez más espaciado, y al volver la red o la app. */
let feedFailed = false;
let feedTries = 0;
let feedTimer = 0;
const FEED_RETRY = [4_000, 12_000, 30_000, 90_000];
function feedAgain() {
  if (feedFailed) void renderFeed();
}
window.addEventListener("online", feedAgain);
document.addEventListener("visibilitychange", () => !document.hidden && feedAgain());

async function renderFeed(force = false) {
  clearTimeout(feedTimer);
  $("home-greet").textContent = greet();
  const box = $("home-feed");
  const gen = ++feedGen;
  if (force || !box.childElementCount || box.querySelector(".empty")) {
    const sk = el("div", "feed__skeleton");
    for (let i = 0; i < 6; i++) sk.append(el("div", "skel"));
    box.replaceChildren(sk);
  }
  const btn = $<HTMLButtonElement>("home-refresh");
  btn.classList.add("is-spinning");
  try {
    await api.setContentLang(lang()).catch(() => {});
    const f: Feed = await api.homeFeed(force);
    if (gen !== feedGen) return;
    if (!f.shelves.length) throw new Error("YouTube Music no respondió");
    box.replaceChildren(...f.shelves.map(shelfNode));
    markPicks();
    feedFailed = false;
    feedTries = 0;
    if (f.stale) void freshenFeed(gen);
  } catch (err) {
    if (gen !== feedGen) return;
    feedFailed = true;
    const p = el("div", "empty empty--feed");
    const again = el("button", "btn-ghost", "Reintentar");
    again.type = "button";
    again.addEventListener("click", () => void renderFeed(true));
    p.append(el("p", "empty__big", "Sin recomendaciones ahora mismo."), el("p", "meta", errMessage(err)), again);
    box.replaceChildren(p);
    const wait = FEED_RETRY[feedTries++];
    if (wait) feedTimer = window.setTimeout(feedAgain, wait);
  } finally {
    if (gen === feedGen) btn.classList.remove("is-spinning");
  }
}
/** Lo guardado ya está en pantalla; lo nuevo lo sustituye solo si no mueve lo que se está mirando. */
async function freshenFeed(gen: number) {
  const f = await api.homeFeed(true).catch(() => null);
  if (!f?.shelves.length || gen !== feedGen || (view === "home" && stage.scrollTop > 60)) return;
  $("home-feed").replaceChildren(...f.shelves.map(shelfNode));
  markPicks();
}
$("home-refresh").addEventListener("click", () => void renderFeed(true));

/** Resalta en «Para ti» la canción que suena. */
function markPicks() {
  const v = player.current?.videoId;
  document.querySelectorAll<HTMLElement>(".pick").forEach((b) => b.classList.toggle("is-current", !!v && b.dataset.video === v));
}

// ---------- Radio automática ----------
// Al llegar a la última pista de la cola se añade una radio de esa canción, a tiempo para
// que la precarga (y el reproductor nativo de Android) ya tenga la siguiente.
let radioSeed = "";
let radioTimer = 0;
async function extendWithRadio() {
  clearTimeout(radioTimer);
  if (!settings.autoplay || player.repeat !== "off") return;
  const q = player.queueList;
  const cur = player.current;
  if (!cur?.videoId || player.currentIndex !== q.length - 1 || radioSeed === cur.videoId) return;
  radioSeed = cur.videoId;
  try {
    const have = new Set(q.map((t) => t.videoId));
    const more = (await api.radioTracks(cur.videoId)).filter((t) => !have.has(t.videoId)).slice(0, 25);
    if (player.current?.videoId !== cur.videoId) return;
    player.appendTracks(more.map((t, i) => toTrackRow(t, q.length + i)));
  } catch {
    radioSeed = "";
    // Es la última de la cola: no habrá otra ocasión, así que se insiste mientras suena.
    if (player.isPlaying) radioTimer = window.setTimeout(() => void extendWithRadio(), 15_000);
  }
}
player.on("playStateChange", ({ isPlaying }) => isPlaying && void extendWithRadio());

// ---------- Perfil ----------
const PROFILE_NAME = "muiska.profile.name";
const PROFILE_AVATAR = "muiska.profile.avatar";
const MONTH = 30 * 86400;

function profileName() {
  return (localStorage.getItem(PROFILE_NAME) ?? "").trim() || t("Tú");
}

function renderIdentity() {
  const name = profileName();
  $("profile-name").textContent = name;
  $("profile-initial").textContent = name.slice(0, 1).toUpperCase();
  const avatar = localStorage.getItem(PROFILE_AVATAR);
  const img = $<HTMLImageElement>("profile-avatar-img");
  img.hidden = !avatar;
  if (avatar) img.src = avatar;
}

/** Fila de una escucha: toca para reproducir la lista entera desde ahí. */
function playToRow(p: Play, i: number): TrackRow | null {
  if (p.trackId && p.trackId > 0) {
    return {
      id: p.trackId,
      position: i,
      spotifyUri: "",
      title: p.title,
      artists: p.artists,
      album: p.album,
      durationMs: p.durationMs,
      explicit: false,
      coverUrl: p.coverUrl,
      videoId: p.videoId,
      matchScore: null,
    };
  }
  if (!p.videoId) return null;
  return toTrackRow(
    { videoId: p.videoId, title: p.title, artists: p.artists, album: p.album, durationMs: p.durationMs, coverUrl: p.coverUrl },
    i,
  );
}

function renderPlayRows(list: HTMLElement, plays: (Play & { plays?: number })[], key: string, name: string) {
  const rows = plays.map(playToRow);
  const playable = rows.filter((r): r is TrackRow => r !== null);
  list.replaceChildren(
    ...plays.map((p, i) => {
      const row = rows[i];
      const li = el("li", "prow");
      li.tabIndex = 0;
      const img = el("img", "prow__cover");
      img.alt = "";
      img.loading = "lazy";
      if (p.coverUrl) img.src = coverSrc(p.coverUrl);
      const text = el("div", "prow__text");
      text.append(el("div", "prow__title", p.title), el("div", "prow__artist", p.artists));
      const side = el(
        "span",
        "meta prow__side",
        p.plays != null ? `${p.plays}×` : timeAgo(p.playedAt),
      );
      li.append(el("span", "meta prow__n", String(i + 1)), img, text, side);
      if (row) {
        const play = () => {
          const idx = playable.indexOf(row);
          void player.playQueue(playable, Math.max(0, idx), { key, coverUrl: null, name });
        };
        li.addEventListener("click", play);
        li.addEventListener("keydown", (e) => {
          if (e.key === "Enter") play();
        });
        attachMenu(li, (at) => trackMenu(row, at, { play }));
      } else {
        li.classList.add("is-disabled");
      }
      return li;
    }),
  );
}

function timeAgo(sec: number) {
  const d = Math.max(0, Date.now() / 1000 - sec);
  if (d < 3600) return `${Math.max(1, Math.round(d / 60))} MIN`;
  if (d < 86400) return `${Math.round(d / 3600)} H`;
  return `${Math.round(d / 86400)} D`;
}

let profileGen = 0;
/** Página del artista en YouTube Music si hay uno con ese nombre exacto; si no, se busca. */
async function openArtistByName(name: string) {
  const my = ++openSeq;
  const found = waiting(`Buscando a ${name}…`);
  const id = (await lookupArtist(name).catch(() => null))?.id;
  found();
  if (my !== openSeq) return;
  if (id) await openCollection("artist", id);
  else searchFor(name);
}

/** Tocar el nombre de un artista: su página, dejando a un lado lo que la taparía. */
async function goToArtist(name: string) {
  if (fullscreen.isOpen()) await fullscreen.toggle(false);
  if (isMobile()) {
    if (!els.queue.hidden) toggleQueue(false);
    if (lyricsPanel.isOpen()) lyricsPanel.toggle(false);
    closeNowPlaying();
  }
  await openArtistByName(name);
}
setupArtistLinks(
  (name) => void goToArtist(name),
  (n) => selection.active && els.tracks.contains(n),
);
/** «Ir al artista» en los menús; con varios, se elige. */
function artistItems(t: TrackRow | null, at: MenuAnchor): MenuItem[] {
  const names = splitArtists(t?.artists ?? "");
  if (!names.length) return [];
  const go = (n: string): MenuItem => ({ label: n, run: () => void goToArtist(n) });
  if (names.length === 1) return [{ label: "Ir al artista", run: go(names[0]).run }];
  return [{ label: "Ir al artista…", run: () => openMenu([{ title: true, label: "Ir al artista" }, ...names.map(go)], at) }];
}

// Fotos de los artistas del perfil: se buscan una vez y se recuerdan un mes.
const ARTISTS_KEY = "muiska.artists";
const ARTIST_TTL = 30 * 86400_000;
type ArtistInfo = { id: string | null; img: string | null; at: number };
const artistInfo: Record<string, ArtistInfo> = (() => {
  try {
    return JSON.parse(localStorage.getItem(ARTISTS_KEY) ?? "{}") ?? {};
  } catch {
    return {};
  }
})();
async function lookupArtist(name: string): Promise<ArtistInfo> {
  const known = artistInfo[name];
  if (known && Date.now() - known.at < ARTIST_TTL) return known;
  const a = await api.findArtist(name);
  const info = { id: a?.id ?? null, img: a?.avatarUrl ?? null, at: Date.now() };
  artistInfo[name] = info;
  const keep = Object.entries(artistInfo).sort((x, y) => y[1].at - x[1].at).slice(0, 200);
  put(ARTISTS_KEY, JSON.stringify(Object.fromEntries(keep)));
  return info;
}
async function fillArtistPhotos(names: string[], gen: number) {
  for (const name of names) {
    let info: ArtistInfo;
    try {
      info = await lookupArtist(name);
    } catch {
      return; // sin red: se queda la carátula
    }
    if (gen !== profileGen) return;
    const c = [...$("profile-artists").children].find((n) => (n as HTMLElement).dataset.artist === name);
    if (info.img && c) c.querySelector<HTMLImageElement>(".card__cover")!.src = coverSrc(info.img);
  }
}

async function renderProfile() {
  renderIdentity();
  const gen = ++profileGen;
  const tracks = playlists.reduce((n, p) => n + p.trackCount, 0);
  const base = `${playlists.length} ${playlists.length === 1 ? "PLAYLIST" : "PLAYLISTS"} · ${nTracks(tracks)}`;
  $("profile-line").textContent = base;

  const pls = $("profile-playlists");
  pls.replaceChildren(
    ...playlists.map((p) =>
      card({
        title: isLikedPl(p) && !p.coverUrl ? t("Me gusta") : plName(p),
        sub: `${nTracks(p.trackCount)}`,
        cover: p.coverUrl,
        liked: isLikedPl(p),
        onOpen: () => void selectPlaylist(p.id),
        menu: (at) => playlistMenu(p, at),
      }),
    ),
  );
  $("profile-playlists-block").hidden = playlists.length === 0;

  let s;
  try {
    s = await api.profileSummary(Math.floor(Date.now() / 1000) - MONTH);
  } catch (err) {
    toast(errMessage(err));
    return;
  }
  if (gen !== profileGen) return;
  if (s.plays) $("profile-line").textContent = `${base} · ${hhmm(s.msPlayed)} ESCUCHADAS ESTE MES`;

  $("profile-artists-block").hidden = s.topArtists.length === 0;
  $("profile-artists").replaceChildren(
    ...s.topArtists.map((a) => {
      const c = card({
        title: a.name,
        sub: `${a.plays} ${a.plays === 1 ? "ESCUCHA" : "ESCUCHAS"}`,
        cover: artistInfo[a.name]?.img ?? a.coverUrl,
        round: true,
        onOpen: () => void openArtistByName(a.name),
        menu: () => [
          { label: "Abrir artista", run: () => void openArtistByName(a.name) },
          { label: `Buscar «${a.name}»`, run: () => searchFor(a.name) },
        ],
      });
      c.dataset.artist = a.name;
      return c;
    }),
  );
  void fillArtistPhotos(s.topArtists.map((a) => a.name), gen);
  $("profile-tracks-block").hidden = s.topTracks.length === 0;
  renderPlayRows($("profile-tracks"), s.topTracks, "profile:top", "Canciones del mes");
  $("profile-recent-block").hidden = s.recent.length === 0;
  renderPlayRows($("profile-recent"), s.recent.slice(0, 10), "profile:recent", "Escuchado recientemente");
  $("profile-empty").hidden = s.recent.length > 0;
}

// ---------- Buscar: explorar, recientes y sugerencias ----------
const SEARCHES_KEY = "muiska.searches";
const loadSearches = (): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(SEARCHES_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, 12) : [];
  } catch {
    return [];
  }
};
/** Se guarda al confirmar (Enter, sugerencia o reproducir/abrir un resultado), no al teclear. */
function rememberSearch(q = els.searchInput.value) {
  q = q.trim();
  if (q.length < 2) return;
  const list = [q, ...loadSearches().filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 12);
  put(SEARCHES_KEY, JSON.stringify(list));
  renderRecentSearches();
}
function chip(label: string, onClick: () => void, cls = "chip"): HTMLButtonElement {
  const b = el("button", cls, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}
function renderRecentSearches() {
  const list = loadSearches();
  $("recent-searches-block").hidden = list.length === 0;
  $("recent-searches").replaceChildren(...list.map((q) => chip(q, () => searchFor(q, true))));
}
$("recent-searches-clear").addEventListener("click", () => {
  localStorage.removeItem(SEARCHES_KEY);
  renderRecentSearches();
});

let genresLoaded = false;
// Otro idioma: Inicio y géneros se vuelven a pedir en él (cada idioma tiene su propia caché).
onLang((l) => {
  void api.setContentLang(l).catch(() => {});
  genresLoaded = false;
  $("explore-genres").replaceChildren();
  void renderFeed();
  // Los nombres que se pintan desde código («♥ Me gusta») no los traduce el DOM: se repintan.
  renderPlaylists();
  renderQuick();
  renderIdentity();
});
async function renderGenres() {
  if (genresLoaded) return;
  const box = $("explore-genres");
  try {
    const all = await api.genres();
    genresLoaded = true;
    const group = (title: string, items: Genre[]) => {
      const b = el("div", "block");
      const grid = el("div", "genres");
      grid.append(
        ...items.map((g) => {
          const t = el("button", "genre", g.name);
          t.type = "button";
          t.style.setProperty("--g", g.color);
          t.addEventListener("click", () => void openGenre(g));
          return t;
        }),
      );
      b.append(el("h2", "section-title", title), grid);
      return b;
    };
    const moods = all.filter((g) => g.isMood);
    const genres = all.filter((g) => !g.isMood);
    box.replaceChildren(
      ...(moods.length ? [group("Estados de ánimo y momentos", moods)] : []),
      ...(genres.length ? [group("Géneros", genres)] : []),
    );
  } catch (err) {
    box.replaceChildren(el("p", "meta search__status", errMessage(err)));
  }
}

let genreSeq = 0;
async function openGenre(g: Genre) {
  const my = ++genreSeq;
  const box = $("explore-genre");
  rememberScroll();
  $("explore-genres").hidden = true;
  $("recent-searches-block").hidden = true;
  box.hidden = false;
  box.style.setProperty("--g", g.color);
  const head = el("div", "genre-head");
  const back = el("button", "icon-btn", "");
  back.type = "button";
  back.setAttribute("aria-label", "Volver a explorar");
  back.innerHTML = '<svg data-icon="back" viewBox="0 0 24 24" aria-hidden="true"><path d="M15.4 5.4 14 4l-8 8 8 8 1.4-1.4L8.8 12z"/></svg>';
  back.addEventListener("click", closeGenre);
  head.append(back, el("h2", "genre-head__title", g.name));
  box.replaceChildren(head, el("p", "meta search__status", "Cargando…"));
  document.getElementById("stage")?.scrollTo({ top: 0 });
  try {
    const page = await api.genre(g.id);
    if (my !== genreSeq) return;
    box.replaceChildren(
      head,
      ...page.sections.map((sec) => {
        const b = el("section", "block shelf");
        const r = el("div", "cards cards--row");
        r.append(...sec.playlists.map(playlistCard));
        b.append(el("h2", "section-title", sec.name), r);
        return b;
      }),
    );
  } catch (err) {
    if (my === genreSeq) box.replaceChildren(head, el("p", "meta search__status", errMessage(err)));
  }
}
function closeGenre() {
  genreSeq++;
  $("explore-genre").hidden = true;
  $("explore-genres").hidden = false;
  renderRecentSearches();
  restoreScroll();
}
const genreOpen = () => !$("explore-genre").hidden && view === "search";

let suggestSeq = 0;
let suggestTimer = 0;
async function updateSuggest() {
  const q = els.searchInput.value.trim();
  const seq = ++suggestSeq;
  const box = $("search-suggest");
  if (q.length < 2) {
    box.hidden = true;
    return;
  }
  try {
    const terms = (await api.suggest(q)).filter((t) => t.toLowerCase() !== q.toLowerCase()).slice(0, 6);
    if (seq !== suggestSeq) return;
    box.hidden = terms.length === 0;
    box.replaceChildren(
      ...terms.map((t) => {
        const c = chip("", () => searchFor(t, true), "chip chip--suggest");
        // Lo ya escrito en tono normal y el resto resaltado, como en los buscadores.
        const i = t.toLowerCase().indexOf(q.toLowerCase());
        if (i === 0) c.append(q, el("b", "", t.slice(q.length)));
        else c.textContent = t;
        return c;
      }),
    );
  } catch {
    box.hidden = true;
  }
}

function searchFor(q: string, remember = false) {
  showView("search");
  els.searchInput.value = q;
  $("search-suggest").hidden = true;
  if (remember) rememberSearch(q);
  void runSearch();
}

// Nombre: se edita en el sitio (Enter guarda, Escape cancela).
$("profile-name").addEventListener("click", () => {
  const btn = $("profile-name");
  const input = el("input", "profile__name-input");
  input.value = (localStorage.getItem(PROFILE_NAME) ?? "").trim();
  input.placeholder = "Tu nombre";
  input.maxLength = 40;
  btn.hidden = true;
  btn.after(input);
  input.focus();
  let done = false;
  const finish = (save: boolean) => {
    if (done) return;
    done = true;
    if (save) {
      put(PROFILE_NAME, input.value.trim() || null);
    }
    input.remove();
    btn.hidden = false;
    renderIdentity();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") finish(true);
    if (e.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
});

/** Imagen recortada al centro en un cuadrado de `size` px, como `data:` JPEG. */
async function squareJpeg(f: Blob, size: number): Promise<string> {
  const bmp = await createImageBitmap(f);
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const g = c.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  g.fillStyle = "#14161d"; // las transparencias no salen en negro
  g.fillRect(0, 0, size, size);
  const side = Math.min(bmp.width, bmp.height);
  g.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, size, size);
  bmp.close();
  return c.toDataURL("image/jpeg", 0.86);
}

// Imagen de perfil: se recorta al centro y se guarda pequeña (256 px) en local.
$("profile-avatar").addEventListener("click", () => $<HTMLInputElement>("profile-avatar-file").click());
// (diferido: `attachMenu` se define más abajo)
queueMicrotask(() => attachMenu($("profile-avatar"), () => [
  { label: "Cambiar imagen…", run: () => $<HTMLInputElement>("profile-avatar-file").click() },
  ...(localStorage.getItem(PROFILE_AVATAR)
    ? [{ label: "Quitar imagen", danger: true, run: () => (localStorage.removeItem(PROFILE_AVATAR), renderIdentity()) }]
    : []),
]));
$<HTMLInputElement>("profile-avatar-file").addEventListener("change", async () => {
  const input = $<HTMLInputElement>("profile-avatar-file");
  const f = input.files?.[0];
  input.value = "";
  if (!f) return;
  try {
    localStorage.setItem(PROFILE_AVATAR, await squareJpeg(f, 256));
    renderIdentity();
  } catch {
    toast("No se pudo leer esa imagen");
  }
});
$("profile-settings").addEventListener("click", () => showView("settings"));
$("head-settings").addEventListener("click", () => showView("settings"));

// ---------- Ajustes ----------
// Portada de tarjetas; cada una abre su página. «Atrás» vuelve a la portada.
let settingsPage: string | null = null;
function openSettingsPage(page: string | null, fresh = false) {
  if (fresh) scrollMemo.delete("settings/");
  else rememberScroll();
  settingsPage = page;
  if (page) document.documentElement.dataset.page = page;
  else delete document.documentElement.dataset.page;
  if (page === "devices") void devices.load();
  if (page === "appearance") themeUi?.render();
  $("settings-home").hidden = page !== null;
  document.querySelectorAll<HTMLElement>(".spage").forEach((p) => (p.hidden = p.dataset.page !== page));
  document.querySelector<HTMLElement>("#view-settings .view__head")!.hidden = page !== null;
  if (page) stage.scrollTo({ top: 0 });
  else restoreScroll();
}
$("settings-home").addEventListener("click", (e) => {
  const c = (e.target as HTMLElement).closest<HTMLElement>(".scard");
  if (c) openSettingsPage(c.dataset.page!);
});
document.querySelectorAll(".spage__back").forEach((b) => b.addEventListener("click", () => openSettingsPage(null)));
let appVersion = "";
const updates = setupUpdates({ toast });
$("whats-new").addEventListener("click", () => updates.showNews(appVersion));
$("diag-copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(await api.diagnostics());
    toast("Diagnóstico copiado", "ok");
  } catch (err) {
    toast(errMessage(err));
  }
});
void api
  .startupNotice()
  .then((n) => {
    if (n === "restored") toast("La biblioteca estaba dañada y se recuperó de la última copia.");
    if (n === "reset") toast("La biblioteca estaba dañada y no había copias. Si tienes un respaldo, impórtalo en Ajustes.");
  })
  .catch(() => {});
void import("@tauri-apps/api/app")
  .then((m) => m.getVersion())
  .then((v) => {
    appVersion = v;
    $("about-version").textContent = `VERSIÓN ${v}`;
    updates.announce(v);
  })
  .catch(() => {});

// Biblioteca: aviso descartable de dónde quedó la importación.
const HINT_KEY = "muiska.hint.import";
$("library-hint").hidden = localStorage.getItem(HINT_KEY) === "1";
$("library-hint-close").addEventListener("click", () => {
  put(HINT_KEY, "1");
  $("library-hint").hidden = true;
});
$("library-hint-go").addEventListener("click", () => {
  showView("settings");
  openSettingsPage("import");
});
function syncSettingsUi() {
  document.querySelectorAll<HTMLElement>("[data-setting]").forEach((n) => {
    const key = n.dataset.setting as keyof Settings;
    const value = settings[key];
    if (n.classList.contains("switch")) n.setAttribute("aria-checked", String(value));
    else
      n.querySelectorAll<HTMLElement>("[data-value]").forEach((b) => {
        const on = b.dataset.value === value;
        b.setAttribute("aria-checked", String(on));
        b.tabIndex = on ? 0 : -1;
      });
  });
}
document.querySelectorAll<HTMLElement>("[data-setting]").forEach((n) => {
  const key = n.dataset.setting as keyof Settings;
  n.addEventListener("click", (e) => {
    if (n.classList.contains("switch")) {
      setSetting(key, !settings[key] as never);
    } else {
      const b = (e.target as HTMLElement).closest<HTMLElement>("[data-value]");
      if (b) setSetting(key, b.dataset.value as never);
    }
  });
});
onSettings((s, changed) => {
  syncSettingsUi();
  player.prefetchEnabled = s.prefetch;
  if (changed === "nowPanel") syncNowPanel();
});
player.prefetchEnabled = settings.prefetch;

// Color fijo: muestras ya ajustadas a contraste en el esquema activo.
const ACCENT_PRESETS = ["#8a7df2", "#5b8def", "#3fb8a8", "#7cbf55", "#e2b347", "#ef8a5a", "#e2678f", "#b57cf0"];
function syncAccentUi() {
  $("accent-row").hidden = settings.accent !== "custom";
  const chosen = settings.accentColor.toLowerCase();
  const wrap = $("accent-swatches");
  wrap.replaceChildren(
    ...ACCENT_PRESETS.map((c) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "swatch";
      b.setAttribute("role", "radio");
      b.setAttribute("aria-label", c);
      b.setAttribute("aria-checked", String(c === chosen));
      b.style.setProperty("--sw", previewAccent(c));
      b.addEventListener("click", () => setSetting("accentColor", c));
      return b;
    }),
  );
  const custom = $<HTMLInputElement>("accent-custom");
  custom.value = chosen;
  custom.parentElement!.classList.toggle("is-on", !ACCENT_PRESETS.includes(chosen));
}
$<HTMLInputElement>("accent-custom").addEventListener("change", (e) => setSetting("accentColor", (e.target as HTMLInputElement).value));
onSettings(syncAccentUi);
onTheme(syncAccentUi);
// Android: iconos de la barra de estado/navegación legibles sobre el fondo del tema.
if (IS_ANDROID) {
  let lastLight: boolean | null = null;
  const syncBars = () => {
    const light = themeState().scheme === "light";
    if (light === lastLight) return;
    lastLight = light;
    const bg = getComputedStyle(document.documentElement).getPropertyValue("--bg-primary").trim();
    void native("bars", { light, bg }).catch(() => {});
  };
  onTheme(syncBars);
  syncBars();
}
syncAccentUi();

interface CardOpts {
  title: string;
  sub?: string;
  cover: string | null;
  round?: boolean;
  /** «Me gusta» sin carátula: portada propia. */
  liked?: boolean;
  onOpen: () => void;
  menu?: (at: MenuAnchor) => MenuItem[];
}

function card(o: CardOpts): HTMLElement {
  const wrap = el("div", "card" + (o.round ? " card--round" : ""));
  const open = el("button", "card__open");
  open.type = "button";
  const img = el("img", "card__cover");
  img.alt = "";
  img.loading = "lazy";
  img.decoding = "async";
  if (o.cover) img.src = coverSrc(o.cover);
  else if (o.liked) img.classList.add("cover--liked");
  open.append(img, el("div", "card__title", mixName(o.title)));
  if (o.sub) open.append(el("div", "card__sub meta", o.sub));
  open.addEventListener("click", o.onOpen);
  wrap.append(open);
  attachMenu(wrap, o.menu ?? albumMenu(o.onOpen));
  const more = el("button", "card__more", "⋯");
  more.type = "button";
  more.dataset.act = "more";
  more.setAttribute("aria-label", `Más acciones: ${o.title}`);
  wrap.append(more);
  return wrap;
}

/** Lo último que se pidió abrir: una respuesta que llega tarde no tapa lo que se eligió después. */
let openSeq = 0;

async function selectPlaylist(id: number, top?: number) {
  const p = playlists.find((x) => x.id === id);
  if (!p) return;
  const my = ++openSeq;
  const rows = await api.playlistTracks(id).catch(fail);
  if (!rows || my !== openSeq) return;
  openDetail({
    key: `pl:${p.id}`,
    kicker: p.owner ? `PLAYLIST · ${p.owner}` : "PLAYLIST",
    title: plName(p),
    cover: p.coverUrl,
    stats:
      `${nTracks(p.trackCount)} · ${hhmm(p.durationMs)}` +
      (p.maybeTruncated ? " · PRIMERAS 100" : "") +
      (p.source === "spotify" ? ` · SINCRONIZADA ${ago(p.updatedAt)}` : ""),
    tracks: rows,
    albums: [],
    playlist: p,
  }, top);
  // Las listas importadas no traen carátula por pista: se completan en segundo plano.
  if (rows.some((r) => !r.coverUrl)) void api.startCoverFill(p.id).catch(() => {});
}

interface DetailData {
  key: string;
  kicker: string;
  title: string;
  cover: string | null;
  stats: string;
  tracks: TrackRow[];
  albums: YtAlbum[];
  playlist?: PlaylistSummary;
  /** Álbum: sus artistas, para enlazarlos. */
  artists?: string;
}

/** Páginas de detalle por debajo de la actual: artista → álbum → «Atrás» vuelve al artista. */
let detailNow: DetailData | null = null;
const detailStack: { d: DetailData; top: number }[] = [];

function closeDetail() {
  for (let e = detailStack.pop(); e; e = detailStack.pop()) {
    if (e.d.key === DOWNLOADS_KEY) return openDownloads(false, e.top);
    const pl = e.d.playlist;
    if (!pl) return openDetail(e.d, e.top);
    if (playlists.some((p) => p.id === pl.id)) return void selectPlaylist(pl.id, e.top);
  }
  detailNow = null;
  showView(backTo, true);
}

/** `top`: se vuelve a una página ya abierta, en esa posición. */
function openDetail(d: DetailData, top?: number) {
  const same = view === "detail" && detailNow?.key === d.key;
  if (same) top ??= stage.scrollTop;
  else if (top === undefined) {
    if (view === "detail" && detailNow) detailStack.push({ d: detailNow, top: stage.scrollTop });
    else detailStack.length = 0;
  }
  detailNow = d;
  detailKey = d.key;
  detailTracks = d.tracks;
  detailCtx = { key: d.key, coverUrl: d.cover, name: d.title };
  detailPlaylist = d.playlist ?? null;
  els.dAdd.hidden = !!d.playlist && isLocal(d.playlist);
  els.dRename.hidden = !isLocal(detailPlaylist) || isLikedPl(detailPlaylist);
  els.dDelete.hidden = !detailPlaylist || isLikedPl(detailPlaylist);
  els.dSync.hidden = detailPlaylist?.source !== "spotify";
  els.dSync.disabled = false;
  els.dDownload.hidden = d.key === DOWNLOADS_KEY || !d.tracks.length;
  syncDownloadButton();
  els.dCover.hidden = !detailPlaylist;
  if (!same) els.cover.removeAttribute("src"); // sin esto se ve la carátula anterior mientras carga
  els.cover.src = coverSrc(d.cover);
  $("detail-bg").style.backgroundImage = d.cover ? `url("${coverSrc(d.cover)}")` : "";
  els.cover.classList.toggle("cover--liked", !d.cover && isLikedPl(d.playlist ?? null));
  if (d.artists) {
    const [kind, , ...rest] = d.kicker.split(" · ");
    const who = el("span");
    who.translate = false;
    paintArtists(who, d.artists);
    els.owner.replaceChildren(el("span", "", kind), " · ", who, ...rest.flatMap((r) => [" · ", r]));
  } else els.owner.textContent = d.kicker;
  els.title.textContent = d.title;
  statsBase = d.stats;
  els.stats.textContent = d.stats;
  els.albumsBlock.hidden = d.albums.length === 0;
  els.albums.replaceChildren(...d.albums.map(albumCard));
  els.dComplete.hidden = !detailPlaylist?.maybeTruncated;
  renderTracks(top ?? 0);
  markOpenPlaylist();
  showView("detail");
  sizeRows(els.tracks);
  if (top) stage.scrollTo({ top });
}

const KIND_LABEL: Record<CollectionKind, string> = { album: "ÁLBUM", playlist: "PLAYLIST", artist: "ARTISTA", radio: "MIX" };

async function openCollection(kind: CollectionKind, id: string) {
  if (view === "search" && els.searchInput.value.trim()) rememberSearch();
  const my = ++openSeq;
  const opened = waiting("Abriendo…");
  try {
    const c: Collection = await api.openCollection(kind, id);
    if (my !== openSeq) return;
    const rows = c.tracks.map(toTrackRow);
    rows.forEach((r, i) => (r.position = i));
    openDetail({
      key: `${kind}:${c.id}`,
      kicker: [KIND_LABEL[kind], c.subtitle?.toUpperCase()].filter(Boolean).join(" · "),
      title: mixName(c.name),
      cover: c.coverUrl,
      stats: `${nTracks(c.tracks.length)}`,
      tracks: rows,
      albums: c.albums,
      // «Artista · 2020»
      artists: kind === "album" ? c.subtitle?.split(" · ").filter((s) => !/^\d{4}$/.test(s))[0] : undefined,
    });
  } catch (err) {
    if (my === openSeq) fail(err);
  } finally {
    opened();
  }
}

const albumCard = (a: YtAlbum) =>
  card({
    title: a.name,
    sub: [a.artists, a.year].filter(Boolean).join(" · "),
    cover: a.coverUrl,
    onOpen: () => void openCollection("album", a.id),
  });
const artistCard = (a: YtArtist) =>
  card({
    title: a.name,
    sub: a.subscribers ? `${compact(a.subscribers)} SUSCRIPTORES` : "ARTISTA",
    cover: a.avatarUrl,
    round: true,
    onOpen: () => void openCollection("artist", a.id),
  });
const playlistCard = (p: YtPlaylist) =>
  card({
    title: p.name,
    sub: [p.owner, p.trackCount ? `${nTracks(p.trackCount)}` : ""].filter(Boolean).join(" · "),
    cover: p.coverUrl,
    onOpen: () => void openCollection("playlist", p.id),
  });

const compact = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1)} M` : n >= 1e3 ? `${Math.round(n / 1e3)} K` : String(n);

// ---------- Me gusta ----------
let liked: PlaylistSummary | null = null;
let likedRows: TrackRow[] = [];
/** Se pregunta por cada canción de la cola y de los menús: por id o por vídeo, sin recorrer la lista. */
const likedIds = new Set<number>();
const likedVideos = new Set<string>();
const slotOf = (t: TrackRow): Slot => ({ position: t.position, trackId: t.id });

const isLiked = (t: TrackRow | null) => !!t && (likedIds.has(t.id) || (!!t.videoId && likedVideos.has(t.videoId)));

async function loadLiked() {
  liked = await api.ensureLiked();
  likedRows = await api.playlistTracks(liked.id);
  likedIds.clear();
  likedVideos.clear();
  for (const r of likedRows) {
    likedIds.add(r.id);
    if (r.videoId) likedVideos.add(r.videoId);
  }
  syncHeart();
  themeMgr?.likesChanged();
}

function syncHeart() {
  const on = isLiked(player.current);
  els.like.setAttribute("aria-pressed", String(on));
  els.like.setAttribute("aria-label", on ? "Quitar de «Me gusta»" : "Me gusta");
  els.like.disabled = !player.current;
  const np = $("nowpanel-like");
  np.setAttribute("aria-pressed", String(on));
  np.setAttribute("aria-label", on ? "Quitar de «Me gusta»" : "Me gusta");
}

/** Uno detrás de otro: dos toques seguidos la ponen y la quitan, no la añaden dos veces. */
let liking: Promise<void> = Promise.resolve();
const toggleLike = (t: TrackRow | null) => (liking = liking.then(() => (t ? switchLike(t) : undefined)));

async function switchLike(t: TrackRow) {
  try {
    if (!liked) await loadLiked();
    const row = likedRows.find((r) => r.id === t.id || (!!t.videoId && r.videoId === t.videoId));
    // El corazón responde al momento; al releer la lista queda lo que diga la biblioteca.
    if (row) {
      likedIds.delete(row.id);
      if (row.videoId) likedVideos.delete(row.videoId);
    } else likedIds.add(t.id);
    syncHeart();
    if (row) await api.removePlaylistTracks(liked!.id, [slotOf(row)]);
    else {
      const { yt, lib } = rowsToNew([t]);
      if (yt.length) await api.addYtTracks(liked!.id, yt);
      if (lib.length) await api.addLibraryTracks(liked!.id, lib);
    }
    await loadLiked();
    await refresh();
    if (detailPlaylist?.id === liked!.id) await reloadDetail();
    toast(row ? "Quitada de «Me gusta»" : "Añadida a «Me gusta»", "ok");
  } catch (err) {
    fail(err);
    await loadLiked().catch(() => {});
  }
}
els.like.addEventListener("click", () => {
  popLike(els.like);
  void toggleLike(player.current);
});
$("nowpanel-like").addEventListener("click", (e) => {
  popLike(e.currentTarget as HTMLElement);
  void toggleLike(player.current);
});
function popLike(b: HTMLElement) {
  b.classList.remove("pop");
  void b.offsetWidth;
  b.classList.add("pop");
}

// ---------- Playlists propias ----------
const rowsToNew = (rows: TrackRow[]) => ({
  yt: rows
    .filter((r) => r.id < 0 && r.videoId)
    .map<NewTrack>((r) => ({
      videoId: r.videoId!,
      title: r.title,
      artists: r.artists,
      album: r.album,
      durationMs: r.durationMs,
      coverUrl: r.coverUrl,
    })),
  lib: rows.filter((r) => r.id > 0).map((r) => r.id),
});

async function addRowsTo(playlistId: number, rows: TrackRow[]) {
  const { yt, lib } = rowsToNew(rows);
  if (yt.length) await api.addYtTracks(playlistId, yt);
  if (lib.length) await api.addLibraryTracks(playlistId, lib);
  await refresh();
  const name = playlists.find((p) => p.id === playlistId)?.name ?? "";
  toast(`${rows.length === 1 ? "Añadida" : `${rows.length} añadidas`} a «${name}»`, "ok");
  if (detailPlaylist?.id === playlistId) await reloadDetail();
}

/** Elementos con menú contextual: clic derecho o botón «⋯». */
const menus = new WeakMap<HTMLElement, (at: MenuAnchor) => MenuItem[]>();
const attachMenu = (n: HTMLElement, f: (at: MenuAnchor) => MenuItem[]) => void menus.set(n, f);
const showMenuOf = (n: HTMLElement, at: MenuAnchor) => {
  const f = menus.get(n);
  if (f) openMenu(f(at), at);
};

/** Submenú «Añadir a…» con las playlists propias y un campo para crear una nueva. */
function addItems(rows: TrackRow[], saveAs?: string): MenuItem[] {
  const items: MenuItem[] = [{ title: true, label: rows.length === 1 ? "Añadir a" : `Añadir ${rows.length} pistas a` }];
  // Álbum, playlist de YouTube o mix abiertos: un clic para tenerlos en la biblioteca.
  const name = saveAs?.trim();
  if (name && rows.length > 1) {
    items.push(
      {
        label: `＋ Nueva playlist «${name}»`,
        run: () =>
          void api
            .createPlaylist(name)
            .then((p) => addRowsTo(p.id, rows))
            .catch(fail),
      },
      { separator: true },
    );
  }
  for (const p of playlists.filter((x) => isLocal(x))) {
    items.push({ label: p.name, run: () => void addRowsTo(p.id, rows).catch(fail) });
  }
  items.push({
    input: {
      placeholder: "＋ Nueva playlist…",
      onSubmit: (name) =>
        void api
          .createPlaylist(name)
          .then((p) => addRowsTo(p.id, rows))
          .catch(fail),
    },
  });
  return items;
}

function openAddMenu(anchor: HTMLElement, rows: TrackRow[], saveAs?: string) {
  openMenu(addItems(rows, saveAs), anchor);
}

function trackMenu(t: TrackRow, at: MenuAnchor, o: { play: () => void; removeIndex?: number; select?: () => void }): MenuItem[] {
  const items: MenuItem[] = [
    { label: "Reproducir", run: o.play },
    { label: isLiked(t) ? "Quitar de «Me gusta»" : "Me gusta", keys: "L", run: () => void toggleLike(t) },
    { label: "Reproducir justo después", run: () => addNext([t], true) },
    { label: "Añadir a «A continuación»", run: () => addNext([t]) },
    { label: "Añadir a la lista de reproducción", run: () => addToList([t]) },
    { separator: true },
    { label: "Guardar en una playlist…", run: () => openMenu(addItems([t]), at) },
  ];
  if (t.id > 0) {
    items.push({ label: "Elegir otra versión…", run: () => void pickVersion(t, at) });
  }
  if (t.id > 0 || t.videoId) {
    items.push(
      isDownloading(t)
        ? { label: "Cancelar descarga", run: () => void cancelDownloads([t]).then(() => toast("Descarga cancelada", "ok"), fail) }
        : isDownloaded(t)
          ? { label: "Borrar descarga", run: () => void removeDownloads([t]).then(() => toast("Descarga borrada", "ok"), fail) }
          : { label: "Descargar", run: () => void startDownload([t]) },
    );
  }
  items.push(...artistItems(t, at));
  if (o.select) items.push({ label: "Seleccionar", keys: "Ctrl+clic", run: o.select });
  if (o.removeIndex != null) {
    items.push({ separator: true }, { label: "Quitar de la playlist", danger: true, run: () => void removeFromPlaylist(o.removeIndex!) });
  }
  return items;
}

/** «A continuación»: suena antes de seguir con la lista. `first`: la primera de todas. */
function addNext(rows: TrackRow[], first = false) {
  if (!rows.length) return;
  const idle = !player.current;
  void (first ? player.playNext(...rows) : player.queueNext(...rows));
  if (idle) return;
  toast(rows.length > 1 ? `${rows.length} canciones en «A continuación»` : first ? "Suena justo después de esta" : "Añadida a «A continuación»", "ok");
}
/** Al final de la lista de reproducción (la que está sonando). */
function addToList(rows: TrackRow[]) {
  if (!rows.length) return;
  const idle = !player.current;
  void player.enqueue(...rows);
  if (idle) return;
  toast(rows.length > 1 ? `${rows.length} canciones al final de la lista` : "Añadida al final de la lista de reproducción", "ok");
}

/// Corrección manual: si la versión de YouTube Music no es la buena, se elige otra de la búsqueda.
async function pickVersion(t: TrackRow, at: MenuAnchor) {
  openMenu([{ title: true, label: "Buscando versiones…" }], at);
  try {
    const alts = await api.matchAlternatives(t.id);
    if (!menuIsOpen()) return; // se cerró mientras se buscaba
    if (!alts.length) return openMenu([{ title: true, label: "Sin resultados" }], at);
    const items: MenuItem[] = [{ title: true, label: `Versión de «${t.title}»` }];
    for (const a of alts.slice(0, 10)) {
      const current = a.videoId === t.videoId;
      items.push({
        label: `${current ? "✓ " : ""}${a.title} — ${a.artists}`,
        hint: mmss(a.durationMs / 1000),
        run: () =>
          void api
            .setMatch(t.id, a)
            .then(() => {
              t.videoId = a.videoId;
              if (a.coverUrl && !t.coverUrl) t.coverUrl = a.coverUrl;
              toast("Versión elegida; suena la próxima vez que la reproduzcas", "ok");
            })
            .catch(fail),
      });
    }
    openMenu(items, at);
  } catch (err) {
    closeMenu();
    toast(errMessage(err));
  }
}

async function playPlaylist(p: PlaylistSummary) {
  try {
    const rows = await api.playlistTracks(p.id);
    if (!rows.length) return toast("La playlist está vacía");
    failedTracks.clear();
    void player.playQueue(rows, 0, { key: `pl:${p.id}`, coverUrl: p.coverUrl, name: p.name });
  } catch (err) {
    toast(errMessage(err));
  }
}

async function withTracks(p: PlaylistSummary, f: (rows: TrackRow[]) => void) {
  try {
    const rows = await api.playlistTracks(p.id);
    if (!rows.length) return toast("La playlist está vacía");
    f(rows);
  } catch (err) {
    toast(errMessage(err));
  }
}

async function deletePlaylistNow(pl: PlaylistSummary) {
  try {
    await api.deletePlaylist(pl.id);
    if (player.queueContext?.key === `pl:${pl.id}`) player.replaceQueue([]);
    const wasOpen = detailPlaylist?.id === pl.id;
    if (wasOpen) {
      detailKey = null;
      detailPlaylist = null;
    }
    await refresh();
    if (wasOpen && view === "detail") showView("library");
    toast(`«${pl.name}» eliminada`, "ok");
  } catch (err) {
    toast(errMessage(err));
  }
}

function playlistMenu(p: PlaylistSummary, at: MenuAnchor): MenuItem[] {
  const items: MenuItem[] = [
    { label: "Abrir", run: () => void selectPlaylist(p.id) },
    { label: "Reproducir", run: () => void playPlaylist(p) },
    { label: "Añadir a «A continuación»", run: () => void withTracks(p, addNext) },
    { label: "Añadir a la lista de reproducción", run: () => void withTracks(p, addToList) },
  ];
  if (isLocal(p) && !isLikedPl(p)) {
    items.push({
      label: "Renombrar",
      run: () => void selectPlaylist(p.id).then(() => detailPlaylist?.id === p.id && els.dRename.click()),
    });
  }
  items.push(...coverItems(p));
  if (isLikedPl(p)) return items;
  items.push({ separator: true }, { label: "Eliminar…", danger: true, run: () => confirmDelete(p, at) });
  return items;
}

function confirmDelete(p: PlaylistSummary, at: MenuAnchor) {
  openMenu(
    [
      { title: true, label: `¿Eliminar «${p.name}»?` },
      { label: "Sí, eliminar", danger: true, run: () => void deletePlaylistNow(p) },
      { label: "Cancelar" },
    ],
    at,
  );
}

const albumMenu = (open: () => void) => (): MenuItem[] => [{ label: "Abrir", run: open }];

/** Acciones de la sección actual cuando se hace clic derecho en un hueco. */
function sectionMenu(): MenuItem[] {
  const nav: MenuItem[] = [
    { separator: true },
    { label: "Ir a Inicio", run: () => showView("home") },
    { label: "Ir a Buscar", keys: "/", run: () => showView("search") },
    { label: "Ir a Biblioteca", run: () => showView("library") },
    { label: "Ir a Perfil", run: () => showView("profile") },
  ];
  const here: MenuItem[] = [];
  if (view === "library") {
    here.push({
      label: "Nueva playlist",
      run: () => {
        els.newPlForm.hidden = false;
        els.newPlName.focus();
      },
    });
  } else if (view === "search") {
    here.push({
      label: "Limpiar búsqueda",
      run: () => {
        els.searchInput.value = "";
        void runSearch();
        els.searchInput.focus();
      },
    });
  } else if (view === "detail" && detailTracks.length) {
    here.push({ label: "Reproducir todo", run: () => playFromSelected(0) });
    if (!isLocal(detailPlaylist)) here.push({ label: "Guardar en una playlist…", run: () => openAddMenu(els.dAdd, detailTracks, detailName()) });
    if (detailPlaylist?.source === "spotify") here.push({ label: "Sincronizar con Spotify", run: () => els.dSync.click() });
    if (detailKey !== DOWNLOADS_KEY) here.push({ label: "Descargar todo", run: () => void startDownload(detailTracks) });
  }
  return [...here, ...nav].filter((it, i) => !(it.separator && i === 0));
}

// Sustituye el menú del navegador en toda la app (salvo en campos de texto).
document.addEventListener("contextmenu", (e) => {
  const target = e.target as HTMLElement;
  if (target.closest("input, textarea, [contenteditable]")) return;
  e.preventDefault();
  const at = { x: e.clientX, y: e.clientY };
  for (let n: HTMLElement | null = target; n; n = n.parentElement) {
    const f = menus.get(n);
    if (f) return openMenu(f(at), at);
  }
  openMenu(sectionMenu(), at);
});
// Los botones «⋯» abren el mismo menú que el clic derecho.
document.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-act=more]");
  if (!btn) return;
  e.stopPropagation();
  for (let n: HTMLElement | null = btn; n; n = n.parentElement) {
    if (menus.has(n)) return showMenuOf(n, btn);
  }
}, true);

/** Nombre del álbum/playlist abierto (para «Nueva playlist «…»»). */
const detailName = () => document.getElementById("detail-title")?.textContent ?? "";
els.dAdd.addEventListener("click", () => openAddMenu(els.dAdd, detailTracks, detailName()));

/** «HACE 5 MIN», «HACE 3 D»… a partir de segundos Unix. */
function ago(ts: number): string {
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 60) return "AHORA";
  if (s < 3600) return `HACE ${Math.floor(s / 60)} MIN`;
  if (s < 86400) return `HACE ${Math.floor(s / 3600)} H`;
  return `HACE ${Math.floor(s / 86400)} D`;
}

// ---------- Descargas ----------
const DOWNLOADS_KEY = "downloads";

async function startDownload(tracks: readonly TrackRow[]) {
  try {
    const n = await download(tracks);
    toast(n ? (n === 1 ? "Descargando 1 canción…" : `Descargando ${n} canciones…`) : "Ya está descargado", "ok");
  } catch (err) {
    toast(errMessage(err));
  }
}

function syncDownloadButton() {
  if (els.dDownload.hidden) return;
  const all = detailTracks.length > 0 && detailTracks.every(isDownloaded);
  const busy = detailTracks.filter(isDownloading).length;
  els.dDownload.setAttribute("aria-label", busy ? `Descargando ${busy}…` : all ? "Descargada" : "Descargar");
  $("detail-download-n").textContent = busy ? String(busy) : "";
  els.dDownload.classList.toggle("is-done", all);
}

els.dDownload.addEventListener("click", () => {
  if (detailTracks.some(isDownloading)) {
    const at = els.dDownload.getBoundingClientRect();
    openMenu(
      [{ label: "Cancelar las descargas en curso", danger: true, run: () => void cancelDownloads(detailTracks).then((n) => toast(n === 1 ? "1 descarga cancelada" : `${n} descargas canceladas`, "ok"), fail) }],
      { x: at.left, y: at.bottom + 4 },
    );
    return;
  }
  if (detailTracks.every(isDownloaded)) {
    const at = els.dDownload.getBoundingClientRect();
    openMenu(
      [{ label: "Borrar descargas de esta lista", danger: true, run: () => void removeDownloads(detailTracks).then(tellRemoved, fail) }],
      { x: at.left, y: at.bottom + 4 },
    );
    return;
  }
  void startDownload(detailTracks);
});

const tellRemoved = (n: number) => toast(n === 1 ? "1 descarga borrada" : `${n} descargas borradas`, "ok");

function fmtBytes(n: number) {
  if (n < 1024 * 1024) return `${Math.max(0, Math.round(n / 1024))} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

/** Id fijo de cada vídeo suelto: la lista cambia con cada descarga y la que suena sigue marcada. */
const looseIds = new Map<string, number>();
function looseId(videoId: string): number {
  let id = looseIds.get(videoId);
  if (!id) looseIds.set(videoId, (id = -(looseIds.size + 1) * 1_000_003));
  return id;
}

function openDownloads(refresh = false, top?: number) {
  // Con pista de la biblioteca: se reproduce como esa pista; si no, como video suelto (id < 0).
  const rows: TrackRow[] = downloadList().map((d, i) => ({
    id: d.trackId ?? looseId(d.videoId),
    position: i,
    spotifyUri: "",
    title: d.title ?? d.videoId,
    artists: d.artists ?? "",
    album: null,
    durationMs: d.durationMs ?? 0,
    explicit: false,
    coverUrl: d.coverUrl ?? `https://i.ytimg.com/vi/${d.videoId}/mqdefault.jpg`,
    videoId: d.videoId,
    matchScore: null,
  }));
  const stats = `${nTracks(rows.length)} · ${fmtBytes(downloadsSize())}`;
  if (refresh) {
    // Ya abierta: se actualiza en su sitio, sin saltar arriba ni perder lo seleccionado.
    if (selection.active) return;
    statsBase = stats;
    els.stats.textContent = stats;
    const same = rows.length === detailTracks.length && rows.every((r, i) => r.videoId === detailTracks[i].videoId && r.id === detailTracks[i].id);
    if (same) return;
    detailTracks = rows;
    renderTracks();
    markCurrent();
    return;
  }
  openDetail({
    key: DOWNLOADS_KEY,
    kicker: "SIN CONEXIÓN",
    title: t("Descargas"),
    cover: rows[0]?.coverUrl ?? null,
    stats,
    tracks: rows,
    albums: [],
  }, top);
}

function renderDownloadSettings() {
  const n = downloadList().length;
  $("dl-summary").textContent = n ? `${n} ${n === 1 ? "CANCIÓN" : "CANCIONES"} · ${fmtBytes(downloadsSize())}` : "NINGUNA DESCARGA";
  $<HTMLButtonElement>("dl-clear").disabled = n === 0;
  $<HTMLButtonElement>("dl-open").disabled = n === 0;
}

const syncDownloads = () => void (detailKey === DOWNLOADS_KEY && view === "detail" && openDownloads(true));
onDownloads(() => {
  renderDownloadSettings();
  syncDownloadButton();
  syncDownloads();
});
$("dl-open").addEventListener("click", () => openDownloads());
{
  const clear = $<HTMLButtonElement>("dl-clear");
  clear.addEventListener("click", async () => {
    if (clear.dataset.armed !== "1") {
      clear.dataset.armed = "1";
      clear.textContent = "¿Borrar todas? Toca otra vez";
      setTimeout(() => {
        clear.dataset.armed = "";
        clear.textContent = "Borrar todas";
      }, 3000);
      return;
    }
    clear.dataset.armed = "";
    clear.textContent = "Borrar todas";
    await removeAllDownloads().then(tellRemoved, fail);
  });
}
void refreshDownloads();

els.dSync.addEventListener("click", async () => {
  const p = detailPlaylist;
  if (!p || p.source !== "spotify") return;
  els.dSync.disabled = true;
  els.dSync.classList.add("is-busy");
  try {
    const r = await api.resyncPlaylist(p.id);
    await refresh();
    if (view === "detail" && detailPlaylist?.id === p.id) await selectPlaylist(p.id);
    const count = (n: number, one: string, many: string) => n && `${n} ${n === 1 ? one : many}`;
    const parts = [count(r.added, "nueva", "nuevas"), count(r.removed, "quitada", "quitadas")].filter(Boolean);
    toast(parts.length ? `«${r.playlist.name}»: ${parts.join(", ")}` : `«${r.playlist.name}» ya estaba al día`, "ok");
  } catch (err) {
    toast(errMessage(err));
  } finally {
    els.dSync.disabled = false;
    els.dSync.classList.remove("is-busy");
  }
});

/** Vuelve a pedir las pistas del detalle (tras editar) y mantiene la cola al día. */
async function reloadDetail(focusIndex?: number) {
  if (!detailPlaylist) return;
  const id = detailPlaylist.id;
  const rows = await api.playlistTracks(id);
  if (player.queueContext?.key === `pl:${id}`) player.replaceQueue(rows);
  // Con otra cosa en pantalla no hay nada que pintar: el detalle se rehace al abrirlo.
  if (detailPlaylist?.id !== id || view !== "detail") return;
  detailTracks = rows;
  const p = playlists.find((x) => x.id === id);
  if (p) {
    detailPlaylist = p;
    statsBase = `${nTracks(p.trackCount)} · ${hhmm(p.durationMs)}`;
    els.stats.textContent = statsBase;
  }
  renderTracks();
  markCurrent();
  if (focusIndex != null) els.tracks.querySelector<HTMLElement>(`.trk[data-index="${focusIndex}"]`)?.focus();
}

async function moveTrack(from: number, to: number, keepFocus: boolean) {
  if (!detailPlaylist || to < 0 || to >= detailTracks.length || from === to) return;
  try {
    await api.movePlaylistTrack(detailPlaylist.id, slotOf(detailTracks[from]), to);
    await reloadDetail(keepFocus ? to : undefined);
  } catch (err) {
    editFailed(err);
  }
}
/** La lista no era la que se veía (se editó desde otro sitio): se dice y se enseña la de verdad. */
function editFailed(err: unknown) {
  fail(err);
  void reloadDetail().catch(() => {});
}

async function removeFromPlaylist(index: number, focus = true) {
  if (!detailPlaylist) return;
  const { id, name } = detailPlaylist;
  const gone = detailTracks[index];
  if (!gone) return;
  const isLikes = isLikedPl(detailPlaylist);
  const after = async () => {
    if (isLikes) await loadLiked();
    await refresh();
  };
  try {
    await api.removePlaylistTracks(id, [slotOf(gone)]);
    await after();
    await reloadDetail(focus ? Math.min(index, detailTracks.length - 2) : undefined);
    toast(isLikes ? "Quitada de «Me gusta»" : `Quitada de «${name}»`, "ok", {
      label: "Deshacer",
      run: () =>
        void (async () => {
          const s = await api.addLibraryTracks(id, [gone.id]);
          if (index < s.trackCount - 1) await api.movePlaylistTrack(id, { position: s.trackCount - 1, trackId: gone.id }, index);
          await after();
          if (detailPlaylist?.id === id) await reloadDetail();
        })().catch(fail),
    });
  } catch (err) {
    editFailed(err);
  }
}

// Renombrar en el sitio.
els.dRename.addEventListener("click", () => {
  const pl = detailPlaylist;
  if (!pl) return;
  const input = el("input", "detail__rename");
  input.type = "text";
  input.maxLength = 120;
  input.value = pl.name;
  input.setAttribute("aria-label", "Nombre de la playlist");
  els.title.replaceChildren(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (save: boolean) => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    els.title.textContent = pl.name;
    if (!save || !name || name === pl.name) return;
    try {
      const updated = await api.renamePlaylist(pl.id, name);
      els.title.textContent = updated.name;
      if (detailCtx) detailCtx.name = updated.name;
      await refresh();
      detailPlaylist = playlists.find((x) => x.id === pl.id) ?? updated;
    } catch (err) {
      toast(errMessage(err));
    }
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") void finish(true);
    if (e.key === "Escape") void finish(false);
  });
  input.addEventListener("blur", () => void finish(true));
});

// Eliminar: se confirma en un menú, sin diálogo del sistema.
els.dDelete.addEventListener("click", () => detailPlaylist && confirmDelete(detailPlaylist, els.dDelete));

// Portada propia: se recorta al centro (640 px) y la guarda Rust en la biblioteca.
let coverFor = 0;
const coverFile = $<HTMLInputElement>("detail-cover-file");
function coverItems(p: PlaylistSummary): MenuItem[] {
  const pick = () => {
    coverFor = p.id;
    coverFile.click();
  };
  const items: MenuItem[] = [{ label: "Cambiar portada…", run: pick }];
  if (p.customCover) items.push({ label: "Quitar portada personalizada", run: () => void saveCover(p.id, null) });
  return items;
}
els.dCover.addEventListener("click", () => {
  if (!detailPlaylist) return;
  const items = coverItems(detailPlaylist);
  if (items.length === 1) items[0].run!();
  else openMenu(items, els.dCover);
});
async function saveCover(id: number, image: string | null) {
  try {
    await api.setPlaylistCover(id, image);
    await refresh();
    if (view === "detail" && detailPlaylist?.id === id) await selectPlaylist(id);
    toast(image ? "Portada cambiada" : "Portada quitada", "ok");
  } catch (err) {
    toast(errMessage(err));
  }
}
coverFile.addEventListener("change", async () => {
  const f = coverFile.files?.[0];
  coverFile.value = "";
  if (!f || !coverFor) return;
  const url = await squareJpeg(f, 640).catch(() => null);
  if (!url) return toast("No se pudo leer esa imagen");
  await saveCover(coverFor, url.slice(url.indexOf(",") + 1));
});

// Nueva playlist desde Biblioteca.
els.newPlBtn.addEventListener("click", () => {
  els.newPlForm.hidden = !els.newPlForm.hidden;
  if (!els.newPlForm.hidden) els.newPlName.focus();
});
els.newPlForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = els.newPlName.value.trim();
  if (!name) return;
  try {
    const p = await api.createPlaylist(name);
    els.newPlName.value = "";
    els.newPlForm.hidden = true;
    await refresh();
    await selectPlaylist(p.id);
  } catch (err) {
    toast(errMessage(err));
  }
});

// ---------- Búsqueda ----------
type SearchTab = "all" | "tracks" | "albums" | "artists" | "playlists";
let searchTab: SearchTab = "all";
let lastResults: SearchResults | null = null;
/** Consulta de `lastResults` y tipos que ya no dan más resultados. */
let lastQuery = "";
const exhausted = new Set<Exclude<SearchTab, "all">>();
const MORE_STEP = 24;
const MORE_MAX = 300;
let searchRows: TrackRow[] = [];
const searchCtx: QueueContext = { key: "search", coverUrl: null, name: "Búsqueda" };

function playSearch(index: number) {
  if (!searchRows[index]) return;
  rememberSearch();
  failedTracks.clear();
  void player.playQueue(searchRows, index, searchCtx);
}
let searchSeq = 0;
let searchTimer = 0;

async function runSearch() {
  const q = els.searchInput.value.trim();
  const seq = ++searchSeq;
  $("search-explore").hidden = !!q;
  if (!q) {
    lastResults = null;
    els.searchTabs.hidden = true;
    els.searchStatus.textContent = "";
    els.searchResults.replaceChildren();
    $("search-suggest").hidden = true;
    renderRecentSearches();
    void renderGenres();
    return;
  }
  els.searchStatus.textContent = "Buscando…";
  try {
    const r = await api.search(q);
    if (seq !== searchSeq) return; // llegó tarde: ya hay otra búsqueda
    lastResults = r;
    lastQuery = q;
    exhausted.clear();
    els.searchStatus.textContent = "";
    renderResults();
  } catch (err) {
    if (seq !== searchSeq) return;
    els.searchStatus.textContent = errMessage(err);
  }
}

function renderResults() {
  const r = lastResults;
  if (!r) return;
  const total = r.tracks.length + r.albums.length + r.artists.length + r.playlists.length;
  els.searchTabs.hidden = false;
  els.searchStatus.textContent = total ? "" : "Sin resultados.";

  const want = (k: Exclude<SearchTab, "all">) => searchTab === "all" || searchTab === k;
  const sections: HTMLElement[] = [];
  const section = (title: string, body: HTMLElement, kind: Exclude<SearchTab, "all">) => {
    const wrap = el("div", "block");
    const head = el("div", "block__head");
    head.append(el("h2", "block__title meta", title));
    if (searchTab === "all") {
      // Desde «Todo», cada sección lleva a su pestaña con la lista completa.
      const all = el("button", "block__more meta", "VER TODO");
      all.type = "button";
      all.addEventListener("click", () => selectSearchTab(kind));
      head.append(all);
    }
    wrap.append(head, body);
    if (searchTab === kind) wrap.append(moreButton(kind));
    sections.push(wrap);
  };
  const grid = (items: HTMLElement[]) => {
    const g = el("div", "cards");
    g.append(...items);
    return g;
  };

  if (want("tracks") && r.tracks.length) {
    const rows = r.tracks.map(toTrackRow);
    rows.forEach((t, i) => (t.position = i));
    searchRows = rows;
    const shown = searchTab === "all" ? rows.slice(0, 6) : rows;
    const ol = el("ol", "tracks tracks--inline");
    ol.append(...shown.map((t, i) => trackRow(t, i, false, "search")));
    ol.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      const li = t.closest<HTMLElement>(".trk");
      if (!li) return;
      const act = t.closest<HTMLElement>("[data-act]");
      if (act?.dataset.act === "add") return openAddMenu(act, [rows[Number(li.dataset.index)]]);
      playSearch(Number(li.dataset.index));
    });
    ol.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.target as HTMLElement).classList.contains("trk")) playSearch(Number((e.target as HTMLElement).dataset.index));
    });
    section("Canciones", ol, "tracks");
  }
  if (want("albums") && r.albums.length) section("Álbumes", grid(r.albums.map(albumCard)), "albums");
  if (want("artists") && r.artists.length) section("Artistas", grid(r.artists.map(artistCard)), "artists");
  if (want("playlists") && r.playlists.length) section("Playlists", grid(r.playlists.map(playlistCard)), "playlists");
  els.searchResults.replaceChildren(...sections);
  highlightSearchPlaying();
}

/** Marca en los resultados la pista que suena. */
const highlightSearchPlaying = markCurrent;

els.searchForm.addEventListener("submit", (e) => {
  e.preventDefault();
  clearTimeout(searchTimer);
  $("search-suggest").hidden = true;
  rememberSearch();
  void runSearch();
});
els.searchInput.addEventListener("input", () => {
  clearTimeout(searchTimer);
  clearTimeout(suggestTimer);
  searchTimer = window.setTimeout(() => void runSearch(), 450);
  suggestTimer = window.setTimeout(() => void updateSuggest(), 140);
});
function selectSearchTab(kind: SearchTab) {
  searchTab = kind;
  els.searchTabs.querySelectorAll<HTMLElement>("button").forEach((x) => x.setAttribute("aria-selected", String(x.dataset.kind === kind)));
  renderResults();
  stage.scrollTo({ top: 0 });
}
els.searchTabs.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-kind]");
  if (b) selectSearchTab(b.dataset.kind as SearchTab);
});

/** «Ver más» al final de una pestaña: pide la lista más larga de ese tipo. */
function moreButton(kind: Exclude<SearchTab, "all">): HTMLElement {
  const have = lastResults?.[kind].length ?? 0;
  const b = el("button", "btn-ghost search__more", "Ver más");
  b.type = "button";
  b.hidden = exhausted.has(kind) || have >= MORE_MAX;
  b.addEventListener("click", async () => {
    const q = lastQuery;
    b.disabled = true;
    b.textContent = "Cargando…";
    try {
      const r = await api.searchKind(kind, q, Math.min(MORE_MAX, have + MORE_STEP));
      if (q !== lastQuery || !lastResults) return;
      const got = r[kind] as SearchResults[typeof kind];
      if (got.length <= have) exhausted.add(kind);
      else (lastResults[kind] as typeof got) = got;
      renderResults();
    } catch (err) {
      toast(errMessage(err));
      b.disabled = false;
      b.textContent = "Ver más";
    }
  });
  return b;
}

function renderTracks(top = stage.scrollTop) {
  selection.clear();
  const editable = isLocal(detailPlaylist);
  const rows = detailTracks;
  els.tracks.classList.toggle("is-editable", editable);
  fillRows(els.tracks, rows.length, (i) => trackRow(rows[i], i, editable), rowsTo(top), () => {
    markCurrent();
    selection.repaint();
  });
}

const MOUSE = matchMedia("(hover: hover) and (pointer: fine)");
/** Fila de pista, compartida por el detalle y los resultados de búsqueda. */
function trackRow(t: TrackRow, i: number, editable = false, from: "detail" | "search" = "detail"): HTMLElement {
  const li = el("li", "trk");
  li.tabIndex = 0;
  li.dataset.index = String(i);
  if (t.videoId) li.dataset.video = t.videoId;
  li.classList.toggle("is-failed", failedTracks.has(t.id));
  if (editable) {
    li.draggable = !useHandle();
    li.classList.add("is-editable");
  }

  const n = el("span", "trk__n", String(i + 1));
  const cover = el("img", "trk__cover");
  cover.alt = "";
  cover.loading = "lazy";
  cover.decoding = "async";
  if (t.coverUrl) cover.src = coverSrc(t.coverUrl);

  const main = el("div", "trk__main");
  // El texto se recorta en su propio span: así las marcas (E, ≈, ↓) no se pierden tras «…».
  const title = el("div", "trk__title");
  const clip = el("span", "trk__clip");
  clip.append(el("span", "trk__name", t.title));
  title.append(clip);
  if (t.explicit) title.append(el("span", "trk__e", "E"));
  if (t.matchScore != null && t.matchScore < LOW_CONFIDENCE) {
    const flag = el("span", "trk__flag", "≈");
    flag.title = `Coincidencia dudosa en YouTube Music (${Math.round(t.matchScore * 100)}%)`;
    title.append(flag);
  }
  const artist = el("div", "trk__artist", t.artists);
  // Con el dedo, la fila entera reproduce: ahí el artista está en el menú «⋯».
  if (MOUSE.matches) paintArtists(artist, t.artists, false);
  main.append(title, artist);

  const acts = el("span", "trk__acts");
  const add = el("button", "trk__act", "＋");
  add.type = "button";
  add.title = "Añadir a una playlist";
  add.setAttribute("aria-label", "Añadir a una playlist");
  add.dataset.act = "add";
  acts.append(add);
  if (editable) {
    const rm = el("button", "trk__act trk__act--rm", "✕");
    rm.type = "button";
    rm.title = "Quitar de la playlist";
    rm.setAttribute("aria-label", "Quitar de la playlist");
    rm.dataset.act = "remove";
    acts.append(rm);
  }
  const more = el("button", "trk__act trk__more", "⋯");
  more.type = "button";
  more.title = "Más acciones";
  more.setAttribute("aria-label", "Más acciones");
  more.dataset.act = "more";
  acts.append(more);
  if (editable && useHandle()) {
    const grip = el("span", "trk__grip");
    grip.setAttribute("aria-hidden", "true");
    grip.append(el("i"), el("i"));
    acts.append(grip);
  }
  attachMenu(li, (at) =>
    trackMenu(t, at, {
      play: () => (from === "search" ? playSearch(i) : playFromSelected(i)),
      removeIndex: editable ? i : undefined,
      select: from === "detail" ? () => selection.toggle(i) : undefined,
    }),
  );
  main.firstElementChild?.append(badgeSlot(t));
  li.append(n, cover, main, el("span", "trk__dur", mmss(t.durationMs / 1000)), acts);
  return li;
}

/** Filas en pantalla de las pistas que cumplen `is`. */
function rowsOf(root: HTMLElement, rows: readonly TrackRow[], is: (t: TrackRow) => boolean): HTMLElement[] {
  const out: HTMLElement[] = [];
  rows.forEach((t, i) => {
    const li = is(t) ? root.querySelector<HTMLElement>(`.trk[data-index="${i}"]`) : null;
    if (li) out.push(li);
  });
  return out;
}

/** Aplica "sonando" a la fila actual (solo toca las que cambian). */
function markCurrent() {
  const cur = player.current;
  const ctx = player.queueContext;
  const apply = (root: HTMLElement, rows: readonly TrackRow[], match: boolean) => {
    const now = cur && match ? rowsOf(root, rows, (t) => t.id === cur.id) : [];
    root.querySelectorAll<HTMLElement>(".trk.is-current").forEach((li) => {
      if (now.includes(li)) return;
      li.classList.remove("is-current");
      li.querySelector(".trk__n")!.textContent = String(Number(li.dataset.index) + 1);
    });
    for (const li of now) {
      li.classList.add("is-current");
      const eq = el("span", "eq" + (player.isPlaying ? "" : " is-paused"));
      eq.append(el("i"), el("i"), el("i"));
      li.querySelector(".trk__n")!.replaceChildren(eq);
    }
  };
  apply(els.tracks, detailTracks, !!ctx && ctx.key === detailKey);
  apply(els.searchResults, searchRows, ctx?.key === "search");
}

function playFromSelected(index: number) {
  if (!detailCtx || !detailTracks.length) return;
  failedTracks.clear();
  void player.playQueue(detailTracks, index, detailCtx);
}

const selection = setupSelection({
  list: els.tracks,
  bar: $("selbar"),
  rows: () => detailTracks,
  editable: () => isLocal(detailPlaylist),
  add: (anchor, rows) => openAddMenu(anchor, rows),
  next: (rows) => addNext(rows),
  queue: (rows) => addToList(rows),
  download: (rows) => void startDownload(rows),
  remove: (indexes) => void removeManyFromPlaylist(indexes),
  ended: () => syncDownloads(),
});
async function removeManyFromPlaylist(indexes: number[]) {
  const pl = detailPlaylist;
  if (!pl) return;
  try {
    await api.removePlaylistTracks(pl.id, indexes.map((i) => slotOf(detailTracks[i])));
    if (isLikedPl(pl)) await loadLiked();
    await refresh();
    await reloadDetail();
    toast(indexes.length === 1 ? "1 canción quitada" : `${indexes.length} canciones quitadas`, "ok");
  } catch (err) {
    editFailed(err);
  }
}

// Un clic reproduce; los botones de la fila tienen su propia acción.
els.tracks.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  const li = t.closest<HTMLElement>(".trk");
  if (!li) return;
  const i = Number(li.dataset.index);
  if (t.closest(".trk__grip")) return;
  const act = t.closest<HTMLElement>("[data-act]")?.dataset.act;
  if ((!act || selection.active) && selection.click(i, e)) return;
  if (act === "add") return openAddMenu(t.closest("[data-act]") as HTMLElement, [detailTracks[i]]);
  if (act === "remove") return void removeFromPlaylist(i);
  playFromSelected(i);
});
els.tracks.addEventListener("keydown", (e) => {
  const li = (e.target as HTMLElement).closest<HTMLElement>(".trk");
  if (!li || !(e.target as HTMLElement).classList.contains("trk")) return;
  const i = Number(li.dataset.index);
  if (e.key === "Enter" && !selection.active) playFromSelected(i);
  else if (e.key === "Enter" || (e.key === " " && selection.active)) {
    e.preventDefault();
    selection.toggle(i);
  }
  else if (e.altKey && isLocal(detailPlaylist) && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
    e.preventDefault();
    void moveTrack(i, e.key === "ArrowDown" ? i + 1 : i - 1, true);
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const sib = e.key === "ArrowDown" ? li.nextElementSibling : li.previousElementSibling;
    (sib as HTMLElement | null)?.focus();
  } else if (e.key === "Delete" && isLocal(detailPlaylist)) {
    void removeFromPlaylist(i);
  }
});

// Reordenar arrastrando (solo playlists propias).
let dragFrom = -1;
const dropAt = (from: number, slot: number) => void moveTrack(from, slot > from ? slot - 1 : slot, false);
setupTouchReorder({ list: els.tracks, scroller: $("stage"), move: dropAt });
els.tracks.addEventListener("dragstart", (e) => {
  const li = (e.target as HTMLElement).closest<HTMLElement>(".trk");
  if (!li || !isLocal(detailPlaylist)) return;
  dragFrom = Number(li.dataset.index);
  e.dataTransfer?.setData("text/plain", String(dragFrom));
  if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
  li.classList.add("is-dragging");
});
els.tracks.addEventListener("dragover", (e) => {
  const li = (e.target as HTMLElement).closest<HTMLElement>(".trk");
  if (!li || dragFrom < 0) return;
  e.preventDefault();
  markDrop(els.tracks, li, e.clientY);
});
els.tracks.addEventListener("drop", (e) => {
  const li = (e.target as HTMLElement).closest<HTMLElement>(".trk");
  if (!li || dragFrom < 0) return;
  e.preventDefault();
  const slot = markDrop(els.tracks, li, e.clientY);
  const from = dragFrom;
  dragFrom = -1;
  clearDrop(els.tracks);
  dropAt(from, slot);
});
els.tracks.addEventListener("dragend", () => {
  dragFrom = -1;
  clearDrop(els.tracks);
});
els.playAll.addEventListener("click", () => playFromSelected(0));
$("detail-shuffle").addEventListener("click", () => {
  if (!detailTracks.length) return;
  player.setShuffle(true);
  playFromSelected(Math.floor(Math.random() * detailTracks.length));
});

async function refresh() {
  playlists = await api.listPlaylists();
  renderPlaylists();
  themeMgr?.playlistsChanged();
}

/**
 * Lo pegado puede ser: el enlace de una playlist de Spotify, el de una de YouTube (completa) o
 * los enlaces de las canciones copiados desde Spotify, sin límite de cuántas.
 */
async function importText(text: string): Promise<PlaylistSummary> {
  const songs = [...text.matchAll(/(?:\/track\/|spotify:track:)([A-Za-z0-9]{22})/g)].map((m) => m[1]);
  if (songs.length) {
    const r = await api.importSpotifyTracks(songs, t("Canciones de Spotify"));
    const n = r.playlist.trackCount;
    const lost = r.failed ? ` · ${r.failed} ${r.failed === 1 ? "no disponible" : "no disponibles"}` : "";
    setStatus((r.completed ? `«${r.playlist.name}» completa: ${nTracks(n).toLowerCase()}` : imported(n)) + lost, "ok");
    return r.playlist;
  }
  const yt = /(?:youtube\.com|youtu\.be)\/\S*[?&]list=([\w-]+)/.exec(text)?.[1];
  if (yt) {
    const c = await api.openCollection("playlist", yt);
    if (!c.tracks.length) throw new Error("La playlist está vacía");
    const p = await api.createPlaylist(c.name);
    try {
      const done = await api.addYtTracks(p.id, rowsToNew(c.tracks.map(toTrackRow)).yt);
      setStatus(imported(done.trackCount), "ok");
      return done;
    } catch (err) {
      await api.deletePlaylist(p.id).catch(() => {}); // que no quede una lista vacía
      throw err;
    }
  }
  const p = await api.importPlaylist(text);
  setStatus(imported(p.trackCount), "ok");
  return p;
}
void listen<{ done: number; total: number }>("import-progress", ({ payload: { done, total } }) => {
  if (done < total) setStatus(`Leyendo canciones… ${done} de ${total}`);
});

let restFor = 0;
/** Spotify solo deja leer 100 desde fuera: se explica cómo traer las demás. */
function askForRest(p: PlaylistSummary, total: number | null) {
  if (view !== "settings" || settingsPage !== "import") {
    showView("settings");
    openSettingsPage("import");
  }
  $("import-rest-title").textContent = total
    ? `«${p.name}»: ${t("{0} de {1} canciones", { 0: p.trackCount, 1: total })}`
    : `«${p.name}»`;
  $("import-rest").hidden = false;
  restFor = p.id;
  setStatus("");
  $("import-rest").scrollIntoView({ block: "nearest" });
}
els.dComplete.addEventListener("click", () => {
  const p = detailPlaylist;
  if (!p) return;
  askForRest(p, null);
  void api
    .spotifyTotal(p.sourceId)
    .then((n) => n && settingsPage === "import" && askForRest(p, n))
    .catch(() => {});
});
els.input.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.shiftKey) return;
  e.preventDefault();
  els.form.requestSubmit();
});

els.form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const url = els.input.value.trim();
  if (!url) return;

  els.btn.disabled = true;
  setStatus("Leyendo playlist…");
  try {
    const p = await importText(url);
    els.input.value = "";
    if (p.id === restFor) $("import-rest").hidden = true;
    await refresh();
    if (p.maybeTruncated) {
      setStatus("Spotify solo enseña las 100 primeras.", "ok");
      const total = await api.spotifyTotal(p.sourceId).catch(() => null);
      if (total && total > p.trackCount) return askForRest(p, total);
      if (total) setStatus(imported(p.trackCount), "ok");
    }
    await selectPlaylist(p.id);
  } catch (err) {
    setStatus(errMessage(err), "error");
  } finally {
    els.btn.disabled = false;
  }
});

// ---------- Barra de reproducción ----------
let lastCtxKey: string | null = null;
player.on("trackChange", ({ track, context }) => {
  $("np-ctx").textContent = context?.name ?? "Lista de reproducción";
  if (context && context.key !== lastCtxKey) {
    lastCtxKey = context.key;
    rememberContext(context);
    renderQuick();
  }
  els.barTitle.textContent = track?.title ?? "";
  paintArtists(els.barArtist, track?.artists ?? "");
  els.barCodec.textContent = player.isLoading ? "BUSCANDO…" : "";
  if (player.isLoading) slowHints();
  setBarCover(track?.coverUrl ?? context?.coverUrl ?? null);
  document.title = track ? `${track.title} · ${track.artists}` : "Muiska";
  $("titlebar-title").textContent = track ? `${track.title} · ${track.artists}` : "MUISKA";
  markCurrent();
  markPicks();
  void extendWithRadio();
  syncHeart();
  // Mantener visible la pista actual si se está viendo su lista.
  if (view === "detail" && context?.key === detailKey) {
    els.tracks.querySelector(".trk.is-current")?.scrollIntoView({ block: "nearest" });
  }
});

// Si preparar la pista tarda (yt-dlp sin caché, red lenta), se dice qué está pasando
// en vez de dejar solo el giro del botón.
let slowTimers: number[] = [];
function clearSlowHints() {
  slowTimers.forEach((id) => window.clearTimeout(id));
  slowTimers = [];
}
function slowHints() {
  clearSlowHints();
  const hint = (ms: number, text: string, title: string) =>
    window.setTimeout(() => {
      if (els.bar.dataset.state !== "loading") return;
      els.barCodec.textContent = text;
      els.barCodec.title = title;
    }, ms);
  slowTimers = [
    hint(4000, "PREPARANDO AUDIO…", "Obteniendo el audio de YouTube (la primera vez de cada canción tarda unos segundos)"),
    hint(15000, "YOUTUBE TARDA…", "YouTube está tardando en responder; se reintenta solo"),
  ];
}
player.on("trackFailed", clearSlowHints);
player.on("error", clearSlowHints);

function setBarCover(url: string | null) {
  const next = coverSrc(url);
  if (els.barCover.getAttribute("src") === next) return;
  els.barCover.src = next;
  // Pequeña entrada de la carátula nueva (la anula el ajuste «Ninguna»).
  els.barCover.classList.remove("swap");
  void els.barCover.offsetWidth;
  els.barCover.classList.add("swap");
  setCover(url);
}

player.on("streamInfo", (s) => {
  clearSlowHints();
  if (s.coverUrl) {
    setBarCover(s.coverUrl);
    // Actualiza la miniatura de la fila sin re-renderizar la lista.
    document.querySelectorAll<HTMLImageElement>(".trk.is-current .trk__cover").forEach((img) => {
      if (img.getAttribute("src") !== coverSrc(s.coverUrl)) img.src = coverSrc(s.coverUrl);
    });
  }
  markPicks();
  void extendWithRadio();
  const kbps = s.bitrate ? `${Math.round(s.bitrate / 1000)} KBPS` : "";
  els.barCodec.textContent = [s.codec?.toUpperCase(), kbps].filter(Boolean).join(" · ");
  els.barCodec.title = `YouTube ${s.videoId}` + (s.score != null ? ` · match ${Math.round(s.score * 100)}%` : "");
});

player.on("playStateChange", ({ isPlaying, isLoading }) => {
  els.bar.dataset.state = isLoading ? "loading" : isPlaying ? "playing" : player.current ? "paused" : "idle";
  els.toggle.setAttribute("aria-label", isPlaying ? "Pausa" : "Reproducir");
  document.querySelectorAll(".trk.is-current .eq").forEach((e) => e.classList.toggle("is-paused", !isPlaying));
});

let seeking = false;
// Llega ~4 veces por segundo: solo se toca el DOM si algo cambió de verdad, y nada
// mientras la ventana está minimizada (el WebView queda oculto; ver visibility.rs).
const shown = { fill: "", buf: "", cur: "", dur: "" };
const setIfChanged = (k: keyof typeof shown, v: string, apply: (v: string) => void) => {
  if (shown[k] !== v) apply((shown[k] = v));
};
function paintBarTime(currentTime: number, duration: number, buffered: number) {
  const pct = duration > 0 ? (currentTime / duration) * 100 : 0;
  setIfChanged("fill", `${pct.toFixed(2)}%`, (v) => (els.seekFill.style.width = v));
  setIfChanged("buf", `${duration > 0 ? Math.min(100, (buffered / duration) * 100).toFixed(1) : 0}%`, (v) => (els.seekBuf.style.width = v));
  setIfChanged("cur", mmss(currentTime), (v) => {
    els.tCur.textContent = v;
    els.seek.setAttribute("aria-valuenow", String(Math.round(currentTime)));
  });
  setIfChanged("dur", mmss(duration), (v) => {
    els.tDur.textContent = v;
    els.seek.setAttribute("aria-valuemax", String(Math.round(duration)));
  });
}
let lastTime = { currentTime: 0, duration: 0, buffered: 0 };
player.on("timeUpdate", (t) => {
  lastTime = t;
  if (seeking || document.hidden) return;
  paintBarTime(t.currentTime, t.duration, t.buffered);
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !seeking) paintBarTime(lastTime.currentTime, lastTime.duration, lastTime.buffered);
});

player.on("trackFailed", ({ track, message }) => {
  failedTracks.add(track.id);
  const same = (t: TrackRow) => t.id === track.id || (!!track.videoId && t.videoId === track.videoId);
  for (const li of [...rowsOf(els.tracks, detailTracks, same), ...rowsOf(els.searchResults, searchRows, same)]) li.classList.add("is-failed");
  toast(`${track.title}: ${t(message)}`);
});
player.on("error", ({ message }) => toast(message));

// ---------- Aleatorio, repetir y cola ----------
const REPEAT_LABEL = { off: "desactivado", all: "toda la cola", one: "una pista" } as const;
function syncModes() {
  els.shuffle.setAttribute("aria-pressed", String(player.shuffle));
  els.shuffle.setAttribute("aria-label", `Aleatorio: ${player.shuffle ? "activado" : "desactivado"}`);
  els.repeat.dataset.mode = player.repeat;
  els.repeat.setAttribute("aria-pressed", String(player.repeat !== "off"));
  els.repeat.setAttribute("aria-label", `Repetir: ${REPEAT_LABEL[player.repeat]}`);
  els.repeat.title = `Repetir: ${REPEAT_LABEL[player.repeat]}`;
}
syncModes();
els.shuffle.addEventListener("click", () => player.setShuffle(!player.shuffle));
els.repeat.addEventListener("click", () => player.cycleRepeat());
player.on("modeChange", syncModes);

const lyricsPanel = setupLyrics({
  player,
  panel: $("lyrics"),
  button: $<HTMLButtonElement>("ctl-lyrics"),
  onOpen: () => toggleQueue(false),
});

const fullscreen = setupFullscreen({
  player,
  button: $<HTMLButtonElement>("ctl-fullscreen"),
  intercept: () => themeMgr?.openPlayer() ?? false,
});

const remote = setupRemote({
  player,
  toast,
  showRemote: (src, label) => void fullscreen.toggle(true, src, label),
});
const devices = setupDevices({
  remote,
  toast,
  openMenu,
  simpleMode: () => void fullscreen.toggle(true),
  openSettings: () => {
    showView("settings");
    openSettingsPage("devices");
  },
  menuButton: $<HTMLButtonElement>("ctl-devices"),
});

/** Pestaña del panel: lo añadido a mano o la lista que suena. */
let queueTab: "next" | "list" = "list";
function toggleQueue(open = els.queue.hidden) {
  if (open && lyricsPanel.isOpen()) lyricsPanel.toggle(false);
  els.queue.hidden = !open;
  els.queueBtn.setAttribute("aria-pressed", String(open));
  if (open) {
    queueTab = player.upNextList.length ? "next" : "list";
    renderQueue();
    showCurrentInQueue();
  }
}
els.queueBtn.addEventListener("click", () => toggleQueue());
$("queue-close").addEventListener("click", () => toggleQueue(false));
$("queue-tabs").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-queue]");
  if (!b) return;
  queueTab = b.dataset.queue as typeof queueTab;
  renderQueue();
  if (queueTab === "list") showCurrentInQueue();
  else els.queueList.scrollTop = 0;
});
$("queue-clear").addEventListener("click", () => player.clearUpNext());
const showCurrentInQueue = () => els.queueList.querySelector(".q.is-current")?.scrollIntoView({ block: "nearest" });

function renderQueue() {
  if (els.queue.hidden) return;
  const q = player.queueList;
  const cur = player.currentIndex;
  const mine = player.upNextList.length;
  const inList = q.reduce((n, _, i) => n + (player.isUpNext(i) ? 0 : 1), 0);
  $("queue-n-next").textContent = String(mine);
  $("queue-n-list").textContent = String(inList);
  $("queue-tabs").querySelectorAll<HTMLElement>("[data-queue]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.queue === queueTab)));
  els.queueCount.textContent =
    queueTab === "next" ? "Suenan antes de seguir con la lista." : (player.queueContext?.name ?? "");
  els.queueCount.toggleAttribute("data-name", queueTab === "list");
  $("queue-clear").hidden = queueTab !== "next" || !mine;
  const top = els.queueList.scrollTop;
  const rows = q.map((t, i) => ({ t, i })).filter(({ i }) => player.isUpNext(i) === (queueTab === "next") || i === cur);
  // En «A continuación» la que suena encabeza la lista; en la otra solo sale si es suya.
  const shown = queueTab === "next" ? rows : rows.filter(({ i }) => i !== cur || !player.isUpNext(i));
  if (queueTab === "next" ? !mine : !shown.length) {
    fillRows(els.queueList, 0, () => els.queueList);
    const p = el("li", "queue__empty");
    p.append(
      el("p", "queue__big", queueTab === "next" ? "Nada añadido todavía" : "Nada en la lista"),
      el("p", "", queueTab === "next" ? "Usa «Añadir a «A continuación»» en el menú de una canción: sonará antes de seguir con la lista." : "Reproduce una playlist, un álbum o una canción y aparecerá aquí."),
    );
    els.queueList.replaceChildren(p);
    return;
  }
  fillRows(
    els.queueList,
    shown.length,
    (k) => {
      const { t, i } = shown[k];
      const li = el("li", "q" + (i === cur ? " is-current" : i < cur ? " is-past" : ""));
      li.tabIndex = 0;
      li.dataset.index = String(i);
      const img = el("img", "q__cover");
      img.alt = "";
      img.loading = "lazy";
      if (t.coverUrl) img.src = coverSrc(t.coverUrl);
      const text = el("div", "q__text");
      text.append(el("div", "q__title", t.title), el("div", "q__artist", t.artists));
      li.append(img, text);
      if (i === cur) li.append(el("span", "meta q__now", "SONANDO"));
      else {
        const rm = el("button", "q__rm", "✕");
        rm.type = "button";
        rm.setAttribute("aria-label", "Quitar de la cola");
        rm.addEventListener("click", (e) => {
          e.stopPropagation();
          player.removeFromQueue(i);
        });
        li.append(rm);
      }
      const go = () => void player.playIndex(i);
      li.addEventListener("click", go);
      li.addEventListener("keydown", (e) => {
        if (e.key === "Enter") go();
      });
      attachMenu(li, (at) => queueMenu(t, i, at));
      return li;
    },
    Math.max(rowsTo(top), rowsTo(0) + shown.findIndex(({ i }) => i === cur)),
  );
  els.queueList.scrollTop = top;
}
function queueMenu(t: TrackRow, i: number, at: MenuAnchor): MenuItem[] {
  const items: MenuItem[] = [{ label: isLiked(t) ? "Quitar de «Me gusta»" : "Me gusta", run: () => void toggleLike(t) }];
  if (i !== player.currentIndex) {
    items.unshift(
      { label: "Reproducir ahora", run: () => void player.playIndex(i) },
      { label: "Reproducir justo después", run: () => player.bringNext(i) },
    );
    items.push({ label: "Quitar de la cola", danger: true, run: () => player.removeFromQueue(i) });
  }
  items.splice(-1, 0, { label: "Guardar en una playlist…", run: () => openMenu(addItems([t]), at) }, ...artistItems(t, at));
  return items;
}
player.on("queueChange", renderQueue);
player.on("trackChange", () => queueMicrotask(() => !els.queue.hidden && showCurrentInQueue()));

// ---------- Deslizar canciones ----------
const likeSwipe = (t: TrackRow): SwipeAction => ({
  label: isLiked(t) ? "Quitar de «Me gusta»" : "Me gusta",
  icon: ICONS.heart,
  tone: "accent",
  run: () => void toggleLike(t),
});
const nextSwipe = (t: TrackRow): SwipeAction => ({ label: "A continuación", icon: ICONS.next, tone: "plain", run: () => addNext([t]) });
setupSwipe({
  root: els.tracks,
  item: ".trk",
  actions: (li) => {
    const i = Number(li.dataset.index);
    const t = detailTracks[i];
    if (!t || selection.active) return null;
    return {
      right: likeSwipe(t),
      left: isLocal(detailPlaylist)
        ? { label: "Quitar", icon: ICONS.remove, tone: "danger", leave: true, run: () => void removeFromPlaylist(i, false) }
        : nextSwipe(t),
    };
  },
});
setupSwipe({
  root: els.searchResults,
  item: ".trk",
  actions: (li) => {
    const t = searchRows[Number(li.dataset.index)];
    return t ? { right: likeSwipe(t), left: nextSwipe(t) } : null;
  },
});
setupSwipe({
  root: els.queueList,
  item: ".q",
  actions: (li) => {
    const i = Number(li.dataset.index);
    const t = player.queueList[i];
    if (!t) return null;
    if (i === player.currentIndex) return { right: likeSwipe(t) };
    return { right: likeSwipe(t), left: { label: "Quitar", icon: ICONS.remove, tone: "danger", leave: true, run: () => player.removeFromQueue(i) } };
  },
});
const sheetPanels = () => isMobile() && settings.gestures;
setupPullDown({ handle: $("queue").querySelector<HTMLElement>(".queue__head")!, panel: els.queue, enabled: sheetPanels, close: () => toggleQueue(false) });
setupPullDown({ handle: $("lyrics").querySelector<HTMLElement>(".lyrics__head")!, panel: $("lyrics"), enabled: sheetPanels, close: () => lyricsPanel.toggle(false) });

els.toggle.addEventListener("click", () => player.toggle());
els.next.addEventListener("click", () => void player.next());
els.prev.addEventListener("click", () => void player.prev());

// Seek arrastrando sobre la barra.
const seekRatio = (clientX: number) => {
  const r = els.seek.getBoundingClientRect();
  return Math.min(1, Math.max(0, (clientX - r.left) / r.width));
};
const durationSec = () => Number(els.seek.getAttribute("aria-valuemax")) || 0;
els.seek.addEventListener("pointerdown", (e) => {
  if (!player.current || seeking || e.button !== 0) return;
  try {
    els.seek.setPointerCapture(e.pointerId);
  } catch {
    return; // el dedo ya no estaba
  }
  seeking = true;
  const move = (ev: PointerEvent) => {
    const r = seekRatio(ev.clientX);
    els.seekFill.style.width = `${r * 100}%`;
    els.tCur.textContent = mmss(r * durationSec());
  };
  move(e);
  els.seek.onpointermove = move;
  els.seek.onpointerup = (ev) => durationSec() && player.seek(seekRatio(ev.clientX) * durationSec());
  // Llega siempre al final, también si el sistema se queda con el gesto: la barra no se atasca.
  els.seek.onlostpointercapture = () => {
    seeking = false;
    shown.fill = shown.cur = ""; // el arrastre pintó por su cuenta
    els.seek.onpointermove = els.seek.onpointerup = els.seek.onlostpointercapture = null;
    paintBarTime(lastTime.currentTime, lastTime.duration, lastTime.buffered);
  };
});
els.seek.addEventListener("keydown", (e) => {
  const cur = Number(els.seek.getAttribute("aria-valuenow")) || 0;
  if (e.key === "ArrowRight") player.seek(cur + 5);
  if (e.key === "ArrowLeft") player.seek(cur - 5);
});

// El volumen también cambia con el teclado, desde un tema o desde otro equipo.
const syncVol = () => {
  els.vol.value = String(player.volume);
  els.vol.style.setProperty("--v", `${player.volume * 100}%`);
};
player.on("volumeChange", syncVol);
syncVol();
els.vol.addEventListener("input", () => player.setVolume(Number(els.vol.value)));

// ---------- Atajos de escritorio ----------
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && selection.active && !document.querySelector(".menu")) return selection.clear();
  const target = e.target as HTMLElement;
  if (target.closest("input, textarea, [contenteditable]")) return;
  if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === "l" && !target.closest("button")) {
    void toggleLike(player.current);
  } else if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === "q" && !target.closest("button")) {
    toggleQueue();
  } else if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === "f" && !target.closest("button") && !isMobile()) {
    void fullscreen.toggle();
  } else if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === "y" && !target.closest("button")) {
    lyricsPanel.toggle();
  } else if (e.key === "/" || (e.ctrlKey && e.key.toLowerCase() === "k")) {
    e.preventDefault();
    showView("search");
  } else if (e.key === " " && !target.closest("button, .trk, .pl")) {
    e.preventDefault();
    player.toggle();
  } else if (e.ctrlKey && e.key === "ArrowRight") {
    e.preventDefault();
    void player.next();
  } else if (e.ctrlKey && e.key === "ArrowLeft") {
    e.preventDefault();
    void player.prev();
  } else if (e.ctrlKey && e.key === "ArrowUp") {
    e.preventDefault();
    player.setVolume(player.volume + 0.05);
  } else if (e.ctrlKey && e.key === "ArrowDown") {
    e.preventDefault();
    player.setVolume(player.volume - 0.05);
  }
});

void renderFeed(); // no depende de la biblioteca: las dos cosas a la vez
loadLiked() // antes que la lista: la primera vez crea «Me gusta»
  .catch(fail)
  .then(refresh)
  .then(() => {
    // Tras importar un respaldo con ajustes la UI se recarga: vuelve a Ajustes con el resultado.
    const msg = sessionStorage.getItem("muiska.backupMsg");
    sessionStorage.removeItem("muiska.backupMsg");
    if (msg) {
      showView("settings");
      backupStatus(msg, "ok");
    }
  })
  .catch((err) => {
    setStatus(errMessage(err), "error");
    fail(err);
  })
  // Si mientras cargaba ya se fue a otra sección, ahí se queda.
  .finally(() => document.documentElement.dataset.section ?? showView("home"));

// ---------- Barra de título propia (solo escritorio) ----------
if (!/Android|iPhone|iPad/i.test(navigator.userAgent)) {
  const win = getCurrentWindow();
  const bar = $("titlebar");
  bar.hidden = false;
  document.documentElement.classList.add("has-titlebar");
  $("wc-min").addEventListener("click", () => void win.minimize());
  $("wc-max").addEventListener("click", () => void win.toggleMaximize());
  $("wc-close").addEventListener("click", () => void win.close());
  const syncMax = () =>
    win
      .isMaximized()
      .then((m) => document.documentElement.classList.toggle("is-maximized", m))
      .catch(() => {});
  void syncMax();
  let resized = 0;
  window.addEventListener("resize", () => {
    clearTimeout(resized);
    resized = window.setTimeout(syncMax, 100);
  });
}

// Menú contextual de la barra de reproducción.
attachMenu(els.bar, (at) => [
  { label: player.isPlaying ? "Pausa" : "Reproducir", keys: "Espacio", run: () => player.toggle() },
  { label: "Siguiente", keys: "Ctrl+→", run: () => void player.next() },
  { label: "Anterior", keys: "Ctrl+←", run: () => void player.prev() },
  { separator: true },
  { label: player.shuffle ? "Desactivar aleatorio" : "Activar aleatorio", run: () => player.setShuffle(!player.shuffle) },
  { label: `Repetir: ${REPEAT_LABEL[player.repeat]} → siguiente modo`, run: () => player.cycleRepeat() },
  { label: els.queue.hidden ? "Mostrar cola" : "Ocultar cola", keys: "Q", run: () => toggleQueue() },
  { label: lyricsPanel.isOpen() ? "Ocultar letra" : "Ver letra", keys: "Y", run: () => lyricsPanel.toggle() },
  ...artistItems(player.current, at),
]);

// ---------- Motor de audio (yt-dlp) ----------
const SOURCE_LABEL = { managed: "actualizado por Muiska", bundled: "incluido con la app", missing: "no encontrado" };
async function loadEngine() {
  try {
    const st = await api.ytdlpStatus();
    if (!st.supported && st.source === "missing") return; // Android: no aplica
    $("scard-engine").hidden = false;
    const dl = $("engine-stats");
    dl.replaceChildren();
    const row = (k: string, v: string) => {
      const dt = document.createElement("dt");
      dt.textContent = k;
      const dd = document.createElement("dd");
      dd.textContent = v;
      dl.append(dt, dd);
    };
    row("yt-dlp", st.version ?? "—");
    row("Origen", SOURCE_LABEL[st.source]);
    row("Comprobado", st.lastCheck ? new Date(st.lastCheck * 1000).toLocaleString(lang()) : "nunca");
    ($("engine-update") as HTMLButtonElement).hidden = !st.supported;
  } catch {
    /* sin motor no hay nada que mostrar */
  }
}
$("engine-update").addEventListener("click", async () => {
  const btn = $("engine-update") as HTMLButtonElement;
  const status = $("engine-status");
  btn.disabled = true;
  status.dataset.tone = "";
  status.textContent = "Buscando…";
  try {
    const r = await api.ytdlpUpdate();
    status.dataset.tone = "ok";
    status.textContent = !r ? "" : r.updated ? `Actualizado a ${r.latest}` : `Ya tienes la última (${r.latest})`;
  } catch (err) {
    status.dataset.tone = "error";
    status.textContent = errMessage(err);
  } finally {
    btn.disabled = false;
    void loadEngine();
  }
});

// ---------- Respaldo ----------
const backupStatus = (text: string, tone: "ok" | "error" | "" = "") => {
  const n = $("backup-status");
  n.textContent = text;
  n.dataset.tone = tone;
};

/** Ajustes y perfil de la UI que viajan en el respaldo (claves de localStorage). */
const BACKUP_KEYS = [
  "muiska.settings",
  "muiska.profile.name",
  "muiska.profile.avatar",
  "muiska.recent",
  "muiska.volume.v2",
  "muiska.shuffle",
  "muiska.repeat",
];

$("backup-export").addEventListener("click", async () => {
  try {
    const app: Record<string, string> = {};
    for (const k of BACKUP_KEYS) {
      const v = localStorage.getItem(k);
      if (v !== null) app[k] = v;
    }
    backupStatus("Elige dónde guardarlo…");
    const name = await api.saveBackup(app);
    backupStatus(name ? `Respaldo guardado: ${name}` : "", name ? "ok" : "");
  } catch (err) {
    backupStatus(errMessage(err), "error");
  }
});

$("backup-import").addEventListener("click", async () => {
  try {
    backupStatus("Elige el respaldo…");
    const r = await api.openBackup();
    if (!r) return backupStatus("");
    const msg = `Restauradas ${r.playlists} playlists (${r.tracks} pistas) y ${r.plays} escuchas`;
    if (r.app && Object.keys(r.app).length) {
      // Los ajustes se aplican al arrancar: se escriben y se recarga la interfaz.
      for (const k of BACKUP_KEYS) {
        if (k in r.app) put(k, r.app[k]);
      }
      sessionStorage.setItem("muiska.backupMsg", msg);
      location.reload();
      return;
    }
    await refresh();
    await loadLiked();
    void renderProfile();
    backupStatus(msg, "ok");
  } catch (err) {
    backupStatus(errMessage(err), "error");
  }
});

// ---------- Carátulas en segundo plano ----------
void listen<{ playlistId: number; done: number; total: number; finished: boolean; found: { id: number; coverUrl: string }[] }>("covers-progress", (e) => {
  const { playlistId, done, total, finished, found } = e.payload;
  if (detailPlaylist?.id === playlistId) {
    const urls = new Map(found.map((f) => [f.id, f.coverUrl]));
    detailTracks.forEach((t, i) => {
      const url = urls.get(t.id);
      if (!url || t.coverUrl) return;
      t.coverUrl = url;
      const img = els.tracks.querySelector<HTMLImageElement>(`.trk[data-index="${i}"] .trk__cover`);
      if (img) img.src = coverSrc(url);
    });
    els.stats.textContent = finished ? statsBase : `${statsBase} · CARÁTULAS ${done}/${total}`;
  }
  if (finished) void refresh(); // la portada de la playlist puede haber cambiado
});

// ---------- Vista «Reproduciendo» (móvil) ----------
// Un toque en cualquier parte del mini-reproductor la abre; arrastrarlo hacia arriba la
// saca siguiendo al dedo. Se cierra con la flecha, arrastrando hacia abajo, Escape o el
// «atrás» del sistema (cada apertura deja una entrada de historial).
const MOBILE_QUERY = "(max-width: 760px)";
const isMobile = () => matchMedia(MOBILE_QUERY).matches;
const npOpen = () => els.bar.classList.contains("is-expanded");

/** Lleva la vista a `y` px (0 = abierta) con transición y avisa al terminar. */
function slideBar(y: number, done?: () => void) {
  const ms = motionMs("med");
  els.bar.style.transition = ms ? `transform ${ms}ms var(--ease)` : "none";
  els.bar.style.transform = `translateY(${y}px)`;
  let finished = false;
  const fin = (e?: Event) => {
    // También llegan los de sus botones y su portada.
    if (finished || (e && e.target !== els.bar)) return;
    finished = true;
    els.bar.removeEventListener("transitionend", fin);
    done?.();
  };
  els.bar.addEventListener("transitionend", fin);
  window.setTimeout(() => fin(), ms + 60);
}

function expandFrom(top: number) {
  els.bar.style.transition = "none";
  els.bar.classList.add("is-expanded");
  els.bar.style.transform = `translateY(${top}px)`;
}

function settleOpen() {
  slideBar(0, () => {
    els.bar.style.transform = "";
    els.bar.style.transition = "";
  });
  els.bar.setAttribute("aria-modal", "true");
}

function openNowPlaying() {
  if (npOpen() || !player.current || !isMobile()) return;
  if (themeMgr?.openPlayer()) return;
  const top = els.bar.getBoundingClientRect().top;
  expandFrom(top);
  void els.bar.offsetHeight; // fija el punto de partida antes de animar
  settleOpen();
}

function closeNowPlaying() {
  if (!npOpen()) return;
  els.bar.removeAttribute("aria-modal");
  slideBar(window.innerHeight, () => {
    els.bar.classList.remove("is-expanded");
    els.bar.style.transform = "";
    els.bar.style.transition = "";
  });
}

/**
 * «Atrás» (botón/gesto de Android, botón lateral del ratón, Alt+←): cierra lo que esté
 * encima; desde una sección vuelve a Inicio y solo en Inicio devuelve `false`, para que
 * Android salga de la app. MainActivity.kt llama a `window.__muiskaBack()`.
 */
function handleBack(): boolean {
  if (menuIsOpen()) {
    closeMenu();
    return true;
  }
  if (closeAsk()) return true;
  if (themeUi?.handleBack()) return true;
  if (themeMgr?.handleBack()) return true;
  if (fullscreen.isOpen()) {
    void fullscreen.toggle(false);
    return true;
  }
  if (updates.handleBack()) return true;
  if (lyricsPanel.isOpen()) {
    lyricsPanel.toggle(false);
    return true;
  }
  // La cola se abre encima del reproductor grande: se cierra antes.
  if (!els.queue.hidden) {
    toggleQueue(false);
    return true;
  }
  if (npOpen()) {
    closeNowPlaying();
    return true;
  }
  if (view === "detail" && selection.active) {
    selection.clear();
    return true;
  }
  if (view === "detail") {
    closeDetail();
    return true;
  }
  if (view === "settings" && settingsPage) {
    openSettingsPage(null);
    return true;
  }
  if (!genreOpen() && themeMgr?.nativeBack(view)) return true;
  if (genreOpen()) {
    closeGenre();
    return true;
  }
  if (view !== "home") {
    showView("home");
    return true;
  }
  if (themeMgr?.nativeHome()) return true;
  return false;
}
(window as unknown as { __muiskaBack: () => boolean }).__muiskaBack = handleBack;
window.addEventListener("mouseup", (e) => {
  if (e.button === 3) {
    e.preventDefault();
    handleBack();
  }
});
document.addEventListener("keydown", (e) => {
  if (e.altKey && e.key === "ArrowLeft" && !(e.target as HTMLElement).closest("input, textarea")) handleBack();
});

$("np-close").addEventListener("click", () => closeNowPlaying());
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && npOpen() && !document.querySelector(".menu")) closeNowPlaying();
});
matchMedia(MOBILE_QUERY).addEventListener("change", (m) => {
  if (!m.matches && npOpen()) {
    els.bar.classList.remove("is-expanded");
    els.bar.style.transform = "";
  }
});

// Gestos: toque = abrir; arrastre vertical = abrir/cerrar siguiendo al dedo.
{
  interface Drag {
    id: number;
    y0: number;
    t0: number;
    /** Posición de la vista al empezar (arriba del mini-reproductor al abrir; 0 al cerrar). */
    base: number;
    y: number;
    moved: boolean;
    opening: boolean;
    x0: number;
    /** El gesto resultó ser lateral (cambiar de canción). */
    side: boolean;
  }
  let d: Drag | null = null;
  const DEAD = 8;

  /** Desliza a los lados para cambiar de canción: la barra entera en el mini, la portada en grande. */
  function slideTrack(dx: number, fire: boolean) {
    const n = npOpen() ? els.barCover : $("bar-now");
    const ms = motionMs("fast");
    const go = fire && (dx < 0 ? player.currentIndex < player.queueList.length - 1 || player.repeat === "all" : player.currentIndex > 0);
    const clear = () => (n.style.transition = n.style.transform = n.style.opacity = "");
    n.style.transition = ms ? `transform ${ms}ms var(--ease), opacity ${ms}ms var(--ease)` : "none";
    n.style.transform = go ? `translateX(${Math.sign(dx) * 40}%)` : "";
    n.style.opacity = go ? "0" : "";
    window.setTimeout(() => {
      if (!go) return clear();
      // La siguiente entra por el lado contrario.
      void (dx < 0 ? player.next() : player.prev(true));
      n.style.transition = "none";
      n.style.transform = `translateX(${-Math.sign(dx) * 24}%)`;
      void n.offsetWidth;
      n.style.transition = ms ? `transform ${ms}ms var(--ease), opacity ${ms}ms var(--ease)` : "none";
      n.style.transform = n.style.opacity = "";
      window.setTimeout(clear, ms + 20);
    }, ms);
  }
  let tapAt = 0;
  els.bar.addEventListener("pointerdown", (e) => {
    if (!isMobile() || (e.pointerType === "mouse" && e.button !== 0)) return;
    const t = e.target as HTMLElement;
    if (t.closest("button, .seek__track, input, .menu")) return;
    const opening = !npOpen();
    if (opening && !player.current) return;
    if (!opening && !t.closest(".np__top, .bar__cover, .bar__text")) return;
    const base = opening ? els.bar.getBoundingClientRect().top : 0;
    d = { id: e.pointerId, y0: e.clientY, t0: e.timeStamp, base, y: base, moved: false, opening, x0: e.clientX, side: false };
  });

  els.bar.addEventListener("pointermove", (e) => {
    if (!d || e.pointerId !== d.id) return;
    const dy = e.clientY - d.y0;
    const dx = e.clientX - d.x0;
    if (d.side) {
      const n = npOpen() ? els.barCover : $("bar-now");
      n.style.transition = "none";
      n.style.transform = `translateX(${dx}px)`;
      n.style.opacity = String(Math.max(0.35, 1 - Math.abs(dx) / 320));
      return;
    }
    if (!d.moved) {
      if (settings.gestures && Math.abs(dx) >= DEAD && Math.abs(dx) > Math.abs(dy)) {
        d.moved = d.side = true;
        try {
          els.bar.setPointerCapture(e.pointerId);
        } catch {
          /* igual que abajo */
        }
        return;
      }
      if (Math.abs(dy) < DEAD) return;
      // Al abrir solo cuenta hacia arriba; al cerrar, hacia abajo.
      if ((d.opening && dy > 0) || (!d.opening && dy < 0)) {
        d = null;
        return;
      }
      d.moved = true;
      try {
        els.bar.setPointerCapture(e.pointerId);
      } catch {
        /* sin captura el gesto sigue funcionando mientras el dedo esté sobre la barra */
      }
      if (d.opening) expandFrom(d.base);
      else els.bar.style.transition = "none";
    }
    d.y = d.opening ? Math.min(d.base, Math.max(0, d.base + dy)) : Math.max(0, dy);
    els.bar.style.transform = `translateY(${d.y}px)`;
  });

  const finish = (e: PointerEvent) => {
    if (!d || e.pointerId !== d.id) return;
    const g = d;
    d = null;
    if (!g.moved) {
      if (g.opening && e.type === "pointerup") {
        openNowPlaying();
        swallowClick();
      } else if (e.type === "pointerup" && settings.gestures && (e.target as HTMLElement).closest(".bar__cover")) {
        // Dos toques en la portada: «Me gusta» (nunca lo quita).
        if (e.timeStamp - tapAt < 320) {
          tapAt = 0;
          popLike(els.like);
          if (!isLiked(player.current)) void toggleLike(player.current);
        } else tapAt = e.timeStamp;
      }
      return;
    }
    if (g.side) {
      const dx = e.clientX - g.x0;
      const fast = Math.abs(dx) / Math.max(1, e.timeStamp - g.t0) > 0.45;
      swallowClick();
      return slideTrack(dx, e.type === "pointerup" && (Math.abs(dx) > 80 || (fast && Math.abs(dx) > 28)));
    }
    const v = (e.clientY - g.y0) / Math.max(1, e.timeStamp - g.t0); // px/ms (negativo = arriba)
    if (g.opening) {
      const progress = 1 - g.y / Math.max(1, g.base);
      if (progress > 0.3 || v < -0.45) settleOpen();
      else
        slideBar(g.base, () => {
          els.bar.classList.remove("is-expanded");
          els.bar.style.transform = "";
          els.bar.style.transition = "";
        });
    } else if (g.y > 110 || v > 0.45) {
      closeNowPlaying();
    } else {
      slideBar(0, () => {
        els.bar.style.transform = "";
        els.bar.style.transition = "";
      });
    }
  };
  els.bar.addEventListener("pointerup", finish);
  els.bar.addEventListener("pointercancel", finish);
}

// ---------- Historial de escuchas ----------
// Cuenta como escucha a los 30 s (o a la mitad si la pista es corta), una vez por reproducción.
let playLogged: TrackRow | null = null;
player.on("trackChange", () => (playLogged = null));
player.on("timeUpdate", ({ currentTime, duration }) => {
  const t = player.current;
  if (!t || playLogged === t) return;
  const total = duration || t.durationMs / 1000;
  const need = Math.min(30, total * 0.5);
  if (!(need > 0) || currentTime < need) return;
  playLogged = t;
  void api
    .recordPlay({
      trackId: t.id > 0 ? t.id : null,
      videoId: t.videoId,
      title: t.title,
      artists: t.artists,
      album: t.album,
      coverUrl: t.coverUrl,
      durationMs: t.durationMs,
    })
    .then(() => {
      if (view === "profile") void renderProfile();
    })
    .catch(() => {});
});

// ---------- Panel «Reproduciendo» (escritorio) ----------
function syncNowPanel() {
  const t = player.current;
  const panel = $("nowpanel");
  $("ctl-nowpanel").setAttribute("aria-pressed", String(settings.nowPanel));
  panel.hidden = !settings.nowPanel || !t;
  if (panel.hidden || !t) return;
  $("nowpanel-ctx").textContent = player.queueContext?.name ?? "Lista de reproducción";
  const cover = coverSrc(t.coverUrl ?? player.queueContext?.coverUrl ?? null);
  const img = $<HTMLImageElement>("nowpanel-cover");
  if (img.getAttribute("src") !== cover) {
    img.src = cover;
    img.classList.remove("swap");
    void img.offsetWidth;
    img.classList.add("swap");
  }
  $("nowpanel-title").textContent = t.title;
  paintArtists($("nowpanel-artist"), t.artists);
  $("nowpanel-meta").textContent = els.barCodec.textContent ?? "";
  const q = player.queueList;
  const next = q.slice(player.currentIndex + 1, player.currentIndex + 6);
  $("nowpanel-list").replaceChildren(
    ...(next.length
      ? next.map((n, k) => {
          const li = el("li", "q");
          const im = el("img", "q__cover");
          im.alt = "";
          im.loading = "lazy";
          if (n.coverUrl) im.src = coverSrc(n.coverUrl);
          const text = el("div", "q__text");
          text.append(el("div", "q__title", n.title), el("div", "q__artist", n.artists));
          li.append(im, text);
          li.addEventListener("click", () => void player.playIndex(player.currentIndex + 1 + k));
          return li;
        })
      : [el("li", "queue__empty meta", "Nada más en cola")]),
  );
}
player.on("trackChange", syncNowPanel);
player.on("queueChange", syncNowPanel);
player.on("streamInfo", () => queueMicrotask(syncNowPanel));
$("ctl-nowpanel").addEventListener("click", () => setSetting("nowPanel", !settings.nowPanel));
$("nowpanel-close").addEventListener("click", () => setSetting("nowPanel", false));
$("nowpanel-queue").addEventListener("click", () => toggleQueue());
syncNowPanel();

// ---------- Temas (Ajustes → Apariencia → Temas; docs/temas/README.md) ----------
/** Una playlist cambió desde un tema: listas, detalle abierto y «Me gusta» al día. */
async function afterEdit(id: number) {
  if (liked?.id === id) await loadLiked();
  await refresh();
  if (detailPlaylist?.id === id) await reloadDetail();
}
themeMgr = setupThemes({
  player,
  playlists: () => playlists,
  isLiked: (t) => isLiked(t),
  toggleLike: (t) => toggleLike(t),
  toast: (text) => toast(text, "ok"),
  ask,
  profileName,
  appVersion: () => appVersion,
  library: {
    create: async (name) => {
      const p = await api.createPlaylist(name);
      await refresh();
      return p;
    },
    rename: async (id, name) => {
      await api.renamePlaylist(id, name);
      await refresh();
    },
    remove: async (id) => {
      const p = playlists.find((x) => x.id === id);
      if (p) await deletePlaylistNow(p);
    },
    add: addRowsTo,
    removeAt: async (id, index) => {
      const t = (await api.playlistTracks(id))[index];
      if (!t) throw new Error("Índice no válido");
      await api.removePlaylistTracks(id, [slotOf(t)]);
      await afterEdit(id);
    },
    move: async (id, from, to) => {
      const t = (await api.playlistTracks(id))[from];
      if (!t) throw new Error("Índice no válido");
      await api.movePlaylistTrack(id, slotOf(t), to);
      await afterEdit(id);
    },
    importSpotify: async (url) => {
      const p = await api.importPlaylist(url);
      await refresh();
      return p;
    },
    resync: async (id) => {
      const { added, removed } = await api.resyncPlaylist(id);
      await afterEdit(id);
      return { added, removed };
    },
    download: (rows) => startDownload(rows),
    deleteDownloads: async (ids) => {
      await api.deleteDownloads(ids);
      await refreshDownloads();
    },
  },
  openNative: (section) => {
    if (section.startsWith("settings/")) {
      showView("settings");
      return openSettingsPage(section.slice("settings/".length));
    }
    switch (section) {
      case "search":
      case "library":
      case "profile":
      case "settings":
      case "home":
        showView(section);
        break;
      case "queue":
        if (els.queue.hidden) toggleQueue(true);
        break;
      case "lyrics":
        if (!lyricsPanel.isOpen()) lyricsPanel.toggle(true);
        break;
      case "nowplaying":
        if (isMobile()) {
          els.bar.classList.add("is-expanded");
          settleOpen();
        }
        break;
    }
  },
  // Las teclas que el tema no usó llegan a los atajos normales de la app.
  key: (k) => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: k.key, code: k.code, ctrlKey: k.ctrl, shiftKey: k.shift, altKey: k.alt, metaKey: k.meta, bubbles: true }));
  },
});
themeUi = setupThemeUi({ manager: themeMgr, mount: $("themes-block"), toast });
void themeMgr.init();
setupSession(player);
setupRoma();
setupMarquee();
setupTips();
setupScrollHint(stage);
$("ipadic-license").textContent = ipadicLicense;
