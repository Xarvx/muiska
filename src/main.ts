import "@fontsource-variable/space-grotesk";
import "@fontsource-variable/jetbrains-mono";
import {
  api,
  coverSrc,
  errMessage,
  LOW_CONFIDENCE,
  toTrackRow,
  type Collection,
  type CollectionKind,
  type NewTrack,
  type PlaylistSummary,
  type SearchResults,
  type TrackRow,
  type YtAlbum,
  type YtArtist,
  type YtPlaylist,
} from "./api";
import { tintFromCover } from "./accent";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { closeMenu, openMenu, type MenuAnchor, type MenuItem } from "./menu";
import { Player, type QueueContext } from "./player";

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
  profileStats: $("profile-stats"),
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
};

const player = new Player();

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
/** Nombre mostrado: «Me gusta» lleva un corazón. */
const plName = (p: PlaylistSummary) => (isLikedPl(p) ? "♥ " + p.name : p.name);
const failedTracks = new Set<number>();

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
function toast(text: string, tone: "ok" | "error" = "error") {
  els.toast.textContent = text;
  els.toast.dataset.tone = tone;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (els.toast.hidden = true), 4200);
}

// ---------- Navegación ----------
type ViewName = "home" | "search" | "library" | "profile" | "detail";
let view: ViewName = "home";
/** Vista a la que vuelve el botón "Volver" del detalle. */
let backTo: ViewName = "home";

function showView(next: ViewName) {
  if (next === "detail" && view !== "detail") {
    backTo = view;
    // Una entrada de historial: el botón «atrás» de Android vuelve de la vista de detalle.
    history.pushState({ muiska: "detail" }, "");
  }
  view = next;
  document.querySelectorAll<HTMLElement>(".view").forEach((v) => (v.hidden = v.dataset.view !== next));
  const navView = next === "detail" ? backTo : next;
  els.nav.querySelectorAll<HTMLElement>(".nav__item").forEach((b) => {
    const on = b.dataset.view === navView;
    b.classList.toggle("is-active", on);
    if (on) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });
  document.getElementById("stage")?.scrollTo({ top: 0 });
  if (next === "search") els.searchInput.focus();
  if (next === "profile") {
    renderProfile();
    void loadEngine();
  }
}

els.nav.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>(".nav__item");
  if (b) showView(b.dataset.view as ViewName);
});
els.back.addEventListener("click", () => {
  if (history.state?.muiska === "detail") history.back();
  else showView(backTo);
});

// ---------- Biblioteca ----------
function renderPlaylists() {
  els.libCount.textContent = `${playlists.length} PL`;
  els.list.replaceChildren(
    ...playlists.map((p) => {
      const li = el("li", "pl");
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(detailKey === `pl:${p.id}`));
      li.tabIndex = 0;

      const img = el("img", "pl__cover");
      img.alt = "";
      img.loading = "lazy";
      if (p.coverUrl) img.src = coverSrc(p.coverUrl);
      img.classList.toggle("cover--liked", isLikedPl(p) && !p.coverUrl);

      const info = el("div");
      info.style.minWidth = "0";
      info.append(el("div", "pl__name", plName(p)), el("div", "meta", `${p.trackCount} PISTAS · ${hhmm(p.durationMs)}`));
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

  const mk = (p: PlaylistSummary) =>
    card({
      title: isLikedPl(p) && !p.coverUrl ? p.name : plName(p),
      sub: `${p.trackCount} PISTAS · ${hhmm(p.durationMs)}`,
      cover: p.coverUrl,
      liked: isLikedPl(p),
      onOpen: () => void selectPlaylist(p.id),
      menu: (at) => playlistMenu(p, at),
    });
  els.homeCards.replaceChildren(...playlists.map(mk));
  els.libraryCards.replaceChildren(...playlists.map(mk));
  els.homeEmpty.hidden = playlists.length > 0;
  els.homeRecent.hidden = playlists.length === 0;
  renderQuick();
  renderHistory();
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
      b.append(img, el("span", "quick__name", isLikedPl(p) && !p.coverUrl ? p.name : plName(p)));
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
const RECENT_KIND: Record<string, string> = { pl: "PLAYLIST", album: "ÁLBUM", playlist: "PLAYLIST", artist: "ARTISTA" };
/** Solo orígenes que se pueden volver a abrir (no búsquedas ni colas sueltas). */
const reopenable = (key: string) => /^(pl|album|playlist|artist):./.test(key);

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
  localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_MAX)));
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

function renderProfile() {
  const tracks = playlists.reduce((n, p) => n + p.trackCount, 0);
  const ms = playlists.reduce((n, p) => n + p.durationMs, 0);
  const rows: [string, string][] = [
    ["Playlists", String(playlists.length)],
    ["Pistas", String(tracks)],
    ["Duración", hhmm(ms)],
  ];
  els.profileStats.replaceChildren(
    ...rows.flatMap(([k, v]) => {
      const wrap = el("div", "stat");
      const dt = el("dt", "meta", k);
      const dd = el("dd", "stat__v", v);
      wrap.append(dt, dd);
      return [wrap];
    }),
  );
}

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
  open.append(img, el("div", "card__title", o.title));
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

async function selectPlaylist(id: number) {
  const p = playlists.find((x) => x.id === id);
  if (!p) return;
  const rows = await api.playlistTracks(id);
  openDetail({
    key: `pl:${p.id}`,
    kicker: p.owner ? `PLAYLIST · ${p.owner}` : "PLAYLIST",
    title: plName(p),
    cover: p.coverUrl,
    stats: `${p.trackCount} PISTAS · ${hhmm(p.durationMs)}` + (p.maybeTruncated ? " · LÍMITE EMBED 100" : ""),
    tracks: rows,
    albums: [],
    playlist: p,
  });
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
}

function openDetail(d: DetailData) {
  detailKey = d.key;
  detailTracks = d.tracks;
  detailCtx = { key: d.key, coverUrl: d.cover, name: d.title };
  detailPlaylist = d.playlist ?? null;
  els.dAdd.hidden = !!d.playlist && isLocal(d.playlist);
  els.dRename.hidden = !isLocal(detailPlaylist) || isLikedPl(detailPlaylist);
  els.dDelete.hidden = !detailPlaylist || isLikedPl(detailPlaylist);
  resetDelete();
  els.cover.src = coverSrc(d.cover);
  els.cover.classList.toggle("cover--liked", !d.cover && isLikedPl(d.playlist ?? null));
  els.owner.textContent = d.kicker;
  els.title.textContent = d.title;
  statsBase = d.stats;
  els.stats.textContent = d.stats;
  els.albumsBlock.hidden = d.albums.length === 0;
  els.albums.replaceChildren(...d.albums.map(albumCard));
  renderTracks();
  renderPlaylists();
  showView("detail");
}

const KIND_LABEL: Record<CollectionKind, string> = { album: "ÁLBUM", playlist: "PLAYLIST", artist: "ARTISTA" };

async function openCollection(kind: CollectionKind, id: string) {
  els.searchStatus.textContent = "Abriendo…";
  try {
    const c: Collection = await api.openCollection(kind, id);
    els.searchStatus.textContent = "";
    const rows = c.tracks.map(toTrackRow);
    rows.forEach((r, i) => (r.position = i));
    openDetail({
      key: `${kind}:${c.id}`,
      kicker: [KIND_LABEL[kind], c.subtitle?.toUpperCase()].filter(Boolean).join(" · "),
      title: c.name,
      cover: c.coverUrl,
      stats: `${c.tracks.length} PISTAS`,
      tracks: rows,
      albums: c.albums,
    });
  } catch (err) {
    els.searchStatus.textContent = "";
    toast(errMessage(err));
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
    sub: [p.owner, p.trackCount ? `${p.trackCount} PISTAS` : ""].filter(Boolean).join(" · "),
    cover: p.coverUrl,
    onOpen: () => void openCollection("playlist", p.id),
  });

const compact = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1)} M` : n >= 1e3 ? `${Math.round(n / 1e3)} K` : String(n);

// ---------- Me gusta ----------
let liked: PlaylistSummary | null = null;
let likedRows: TrackRow[] = [];

const likedIndex = (t: TrackRow) =>
  likedRows.findIndex((r) => r.id === t.id || (!!t.videoId && r.videoId === t.videoId));
const isLiked = (t: TrackRow | null) => !!t && likedIndex(t) >= 0;

async function loadLiked() {
  liked = await api.ensureLiked();
  likedRows = await api.playlistTracks(liked.id);
  syncHeart();
}

function syncHeart() {
  const on = isLiked(player.current);
  els.like.setAttribute("aria-pressed", String(on));
  els.like.setAttribute("aria-label", on ? "Quitar de «Me gusta»" : "Me gusta");
  els.like.disabled = !player.current;
}

async function toggleLike(t: TrackRow | null) {
  if (!t) return;
  try {
    if (!liked) await loadLiked();
    const i = likedIndex(t);
    if (i >= 0) {
      await api.removePlaylistTrack(liked!.id, i);
    } else {
      const { yt, lib } = rowsToNew([t]);
      if (yt.length) await api.addYtTracks(liked!.id, yt);
      if (lib.length) await api.addLibraryTracks(liked!.id, lib);
    }
    await loadLiked();
    await refresh();
    if (detailPlaylist?.id === liked!.id) await reloadDetail();
    toast(i >= 0 ? "Quitada de «Me gusta»" : "Añadida a «Me gusta»", "ok");
  } catch (err) {
    toast(errMessage(err));
  }
}
els.like.addEventListener("click", () => void toggleLike(player.current));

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
  const name = playlists.find((p) => p.id === playlistId)?.name ?? "la playlist";
  toast(`${rows.length === 1 ? "Añadida" : `${rows.length} añadidas`} a ${name}`, "ok");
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
function addItems(rows: TrackRow[]): MenuItem[] {
  const fail = (err: unknown) => toast(errMessage(err));
  const items: MenuItem[] = [{ title: true, label: rows.length === 1 ? "Añadir a" : `Añadir ${rows.length} pistas a` }];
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

function openAddMenu(anchor: HTMLElement, rows: TrackRow[]) {
  openMenu(addItems(rows), anchor);
}

function trackMenu(t: TrackRow, at: MenuAnchor, o: { play: () => void; removeIndex?: number }): MenuItem[] {
  const items: MenuItem[] = [
    { label: "Reproducir", run: o.play },
    { label: isLiked(t) ? "Quitar de «Me gusta»" : "Me gusta", hint: "L", run: () => void toggleLike(t) },
    { label: "Reproducir a continuación", run: () => void player.playNext(t) },
    { label: "Añadir a la cola", run: () => void player.enqueue(t) },
    { separator: true },
    { label: "Añadir a una playlist…", run: () => openMenu(addItems([t]), at) },
  ];
  if (t.id > 0) {
    items.push({ label: "Elegir otra versión…", run: () => void pickVersion(t, at) });
  }
  if (o.removeIndex != null) {
    items.push({ separator: true }, { label: "Quitar de la playlist", danger: true, run: () => void removeFromPlaylist(o.removeIndex!) });
  }
  return items;
}

/// Corrección manual: si la versión de YouTube Music no es la buena, se elige otra de la búsqueda.
async function pickVersion(t: TrackRow, at: MenuAnchor) {
  openMenu([{ title: true, label: "Buscando versiones…" }], at);
  try {
    const alts = await api.matchAlternatives(t.id);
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
            .catch((err) => toast(errMessage(err))),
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

async function deletePlaylistNow(pl: PlaylistSummary) {
  try {
    await api.deletePlaylist(pl.id);
    if (player.queueContext?.key === `pl:${pl.id}`) player.replaceQueue([]);
    if (detailPlaylist?.id === pl.id) {
      detailKey = null;
      detailPlaylist = null;
    }
    await refresh();
    if (view === "detail") showView("library");
    toast(`«${pl.name}» eliminada`, "ok");
  } catch (err) {
    toast(errMessage(err));
  }
}

function playlistMenu(p: PlaylistSummary, at: MenuAnchor): MenuItem[] {
  const items: MenuItem[] = [
    { label: "Abrir", run: () => void selectPlaylist(p.id) },
    { label: "Reproducir", run: () => void playPlaylist(p) },
  ];
  if (isLocal(p) && !isLikedPl(p)) {
    items.push({
      label: "Renombrar",
      run: () => void selectPlaylist(p.id).then(() => els.dRename.click()),
    });
  }
  if (isLikedPl(p)) return items;
  items.push(
    { separator: true },
    {
      label: "Eliminar…",
      danger: true,
      run: () =>
        openMenu(
          [
            { title: true, label: `¿Eliminar «${p.name}»?` },
            { label: "Sí, eliminar", danger: true, run: () => void deletePlaylistNow(p) },
            { label: "Cancelar" },
          ],
          at,
        ),
    },
  );
  return items;
}

const albumMenu = (open: () => void) => (): MenuItem[] => [{ label: "Abrir", run: open }];

/** Acciones de la sección actual cuando se hace clic derecho en un hueco. */
function sectionMenu(): MenuItem[] {
  const nav: MenuItem[] = [
    { separator: true },
    { label: "Ir a Inicio", run: () => showView("home") },
    { label: "Ir a Buscar", hint: "/", run: () => showView("search") },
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
    if (!isLocal(detailPlaylist)) here.push({ label: "Guardar en una playlist…", run: () => openAddMenu(els.dAdd, detailTracks) });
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

els.dAdd.addEventListener("click", () => openAddMenu(els.dAdd, detailTracks));

/** Vuelve a pedir las pistas del detalle (tras editar) y mantiene la cola al día. */
async function reloadDetail(focusIndex?: number) {
  if (!detailPlaylist) return;
  const id = detailPlaylist.id;
  const rows = await api.playlistTracks(id);
  if (detailPlaylist?.id !== id) return; // el usuario cambió de vista mientras tanto
  detailTracks = rows;
  const p = playlists.find((x) => x.id === id);
  if (p) {
    detailPlaylist = p;
    statsBase = `${p.trackCount} PISTAS · ${hhmm(p.durationMs)}`;
    els.stats.textContent = statsBase;
  }
  renderTracks();
  markCurrent();
  if (player.queueContext?.key === detailKey) player.replaceQueue(rows);
  if (focusIndex != null) els.tracks.querySelector<HTMLElement>(`.trk[data-index="${focusIndex}"]`)?.focus();
}

async function moveTrack(from: number, to: number, keepFocus: boolean) {
  if (!detailPlaylist || to < 0 || to >= detailTracks.length || from === to) return;
  try {
    await api.movePlaylistTrack(detailPlaylist.id, from, to);
    await reloadDetail(keepFocus ? to : undefined);
  } catch (err) {
    toast(errMessage(err));
  }
}

async function removeFromPlaylist(index: number) {
  if (!detailPlaylist) return;
  try {
    await api.removePlaylistTrack(detailPlaylist.id, index);
    await refresh();
    await reloadDetail(Math.min(index, detailTracks.length - 2));
  } catch (err) {
    toast(errMessage(err));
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

// Eliminar: dos pasos, sin diálogo del sistema.
let deleteTimer = 0;
function resetDelete() {
  clearTimeout(deleteTimer);
  els.dDelete.textContent = "Eliminar";
  els.dDelete.dataset.armed = "";
}
els.dDelete.addEventListener("click", async () => {
  const pl = detailPlaylist;
  if (!pl) return;
  if (!els.dDelete.dataset.armed) {
    els.dDelete.textContent = "¿Seguro? Pulsa otra vez";
    els.dDelete.dataset.armed = "1";
    deleteTimer = window.setTimeout(resetDelete, 3500);
    return;
  }
  resetDelete();
  await deletePlaylistNow(pl);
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
let searchRows: TrackRow[] = [];
const searchCtx: QueueContext = { key: "search", coverUrl: null, name: "Búsqueda" };

function playSearch(index: number) {
  if (!searchRows[index]) return;
  failedTracks.clear();
  void player.playQueue(searchRows, index, searchCtx);
}
let searchSeq = 0;
let searchTimer = 0;

async function runSearch() {
  const q = els.searchInput.value.trim();
  const seq = ++searchSeq;
  if (!q) {
    lastResults = null;
    els.searchTabs.hidden = true;
    els.searchStatus.textContent = "";
    els.searchResults.replaceChildren();
    return;
  }
  els.searchStatus.textContent = "Buscando…";
  try {
    const r = await api.search(q);
    if (seq !== searchSeq) return; // llegó tarde: ya hay otra búsqueda
    lastResults = r;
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
  const section = (title: string, body: HTMLElement) => {
    const wrap = el("div", "block");
    wrap.append(el("h2", "block__title meta", title), body);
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
    section("Canciones", ol);
  }
  if (want("albums") && r.albums.length) section("Álbumes", grid(r.albums.map(albumCard)));
  if (want("artists") && r.artists.length) section("Artistas", grid(r.artists.map(artistCard)));
  if (want("playlists") && r.playlists.length) section("Playlists", grid(r.playlists.map(playlistCard)));
  els.searchResults.replaceChildren(...sections);
  highlightSearchPlaying();
}

/** Marca en los resultados la pista que suena. */
const highlightSearchPlaying = markCurrent;

els.searchForm.addEventListener("submit", (e) => {
  e.preventDefault();
  clearTimeout(searchTimer);
  void runSearch();
});
els.searchInput.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => void runSearch(), 450);
});
els.searchTabs.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-kind]");
  if (!b) return;
  searchTab = b.dataset.kind as SearchTab;
  els.searchTabs.querySelectorAll("button").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
  renderResults();
});

function renderTracks() {
  const editable = isLocal(detailPlaylist);
  els.tracks.classList.toggle("is-editable", editable);
  els.tracks.replaceChildren(...detailTracks.map((t, i) => trackRow(t, i, editable)));
}

/** Fila de pista, compartida por el detalle y los resultados de búsqueda. */
function trackRow(t: TrackRow, i: number, editable = false, from: "detail" | "search" = "detail"): HTMLElement {
  const li = el("li", "trk");
  li.tabIndex = 0;
  li.dataset.index = String(i);
  if (t.videoId) li.dataset.video = t.videoId;
  li.classList.toggle("is-failed", failedTracks.has(t.id));
  if (editable) {
    li.draggable = true;
    li.classList.add("is-editable");
  }

  const n = el("span", "trk__n", String(i + 1));
  const cover = el("img", "trk__cover");
  cover.alt = "";
  cover.loading = "lazy";
  cover.decoding = "async";
  if (t.coverUrl) cover.src = coverSrc(t.coverUrl);

  const main = el("div", "trk__main");
  const title = el("div", "trk__title", t.title);
  if (t.explicit) title.append(el("span", "trk__e", "E"));
  if (t.matchScore != null && t.matchScore < LOW_CONFIDENCE) {
    const flag = el("span", "trk__flag", "≈");
    flag.title = `Coincidencia dudosa en YouTube Music (${Math.round(t.matchScore * 100)}%)`;
    title.append(flag);
  }
  main.append(title, el("div", "trk__artist", t.artists));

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
  attachMenu(li, (at) =>
    trackMenu(t, at, {
      play: () => (from === "search" ? playSearch(i) : playFromSelected(i)),
      removeIndex: editable ? i : undefined,
    }),
  );
  li.append(n, cover, main, el("span", "trk__dur", mmss(t.durationMs / 1000)), acts);
  return li;
}

/** Aplica "sonando" a la fila actual (sin reconstruir la lista). */
function markCurrent() {
  const cur = player.current;
  const ctx = player.queueContext;
  const apply = (root: HTMLElement, rows: readonly TrackRow[], match: boolean) => {
    root.querySelectorAll<HTMLElement>(".trk").forEach((li) => {
      const i = Number(li.dataset.index);
      const on = match && !!cur && rows[i]?.id === cur.id;
      li.classList.toggle("is-current", on);
      const n = li.querySelector<HTMLElement>(".trk__n");
      if (!n) return;
      if (on) {
        const eq = el("span", "eq" + (player.isPlaying ? "" : " is-paused"));
        eq.append(el("i"), el("i"), el("i"));
        n.replaceChildren(eq);
      } else if (n.firstElementChild) {
        n.textContent = String(i + 1);
      }
    });
  };
  apply(els.tracks, detailTracks, !!ctx && ctx.key === detailKey);
  apply(els.searchResults, searchRows, ctx?.key === "search");
}

function playFromSelected(index: number) {
  if (!detailCtx || !detailTracks.length) return;
  failedTracks.clear();
  void player.playQueue(detailTracks, index, detailCtx);
}

// Un clic reproduce; los botones de la fila tienen su propia acción.
els.tracks.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  const li = t.closest<HTMLElement>(".trk");
  if (!li) return;
  const i = Number(li.dataset.index);
  const act = t.closest<HTMLElement>("[data-act]")?.dataset.act;
  if (act === "add") return openAddMenu(t.closest("[data-act]") as HTMLElement, [detailTracks[i]]);
  if (act === "remove") return void removeFromPlaylist(i);
  playFromSelected(i);
});
els.tracks.addEventListener("keydown", (e) => {
  const li = (e.target as HTMLElement).closest<HTMLElement>(".trk");
  if (!li || !(e.target as HTMLElement).classList.contains("trk")) return;
  const i = Number(li.dataset.index);
  if (e.key === "Enter") playFromSelected(i);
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
const clearDrop = () =>
  els.tracks.querySelectorAll(".drop-before, .drop-after, .is-dragging").forEach((n) => n.classList.remove("drop-before", "drop-after", "is-dragging"));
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
  const r = li.getBoundingClientRect();
  const after = e.clientY > r.top + r.height / 2;
  els.tracks.querySelectorAll(".drop-before, .drop-after").forEach((n) => n.classList.remove("drop-before", "drop-after"));
  li.classList.add(after ? "drop-after" : "drop-before");
});
els.tracks.addEventListener("drop", (e) => {
  const li = (e.target as HTMLElement).closest<HTMLElement>(".trk");
  if (!li || dragFrom < 0) return;
  e.preventDefault();
  const r = li.getBoundingClientRect();
  const slot = Number(li.dataset.index) + (e.clientY > r.top + r.height / 2 ? 1 : 0);
  const from = dragFrom;
  dragFrom = -1;
  clearDrop();
  void moveTrack(from, slot > from ? slot - 1 : slot, false);
});
els.tracks.addEventListener("dragend", () => {
  dragFrom = -1;
  clearDrop();
});
els.playAll.addEventListener("click", () => playFromSelected(0));

async function refresh() {
  playlists = await api.listPlaylists();
  renderPlaylists();
}

els.form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const url = els.input.value.trim();
  if (!url) return;

  els.btn.disabled = true;
  setStatus("Leyendo playlist…");
  try {
    const p = await api.importPlaylist(url);
    els.input.value = "";
    setStatus(`${p.trackCount} pistas importadas${p.maybeTruncated ? " (máx. 100)" : ""}`, "ok");
    await refresh();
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
  $("np-ctx").textContent = context?.name ?? "Cola";
  if (context && context.key !== lastCtxKey) {
    lastCtxKey = context.key;
    rememberContext(context);
    renderQuick();
  }
  els.barTitle.textContent = track?.title ?? "";
  els.barArtist.textContent = track?.artists ?? "";
  els.barCodec.textContent = "BUSCANDO…";
  setBarCover(track?.coverUrl ?? context?.coverUrl ?? null);
  document.title = track ? `${track.title} · ${track.artists}` : "Muiska";
  $("titlebar-title").textContent = track ? `${track.title} · ${track.artists}` : "MUISKA";
  markCurrent();
  syncHeart();
  // Mantener visible la pista actual si se está viendo su lista.
  if (view === "detail" && context?.key === detailKey) {
    els.tracks.querySelector(".trk.is-current")?.scrollIntoView({ block: "nearest" });
  }
});

function setBarCover(url: string | null) {
  const next = coverSrc(url);
  if (els.barCover.getAttribute("src") === next) return;
  els.barCover.src = next;
  tintFromCover(url);
}

player.on("streamInfo", (s) => {
  if (s.coverUrl) {
    setBarCover(s.coverUrl);
    // Actualiza la miniatura de la fila sin re-renderizar la lista.
    document.querySelectorAll<HTMLImageElement>(".trk.is-current .trk__cover").forEach((img) => {
      if (img.getAttribute("src") !== coverSrc(s.coverUrl)) img.src = coverSrc(s.coverUrl);
    });
  }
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
player.on("timeUpdate", ({ currentTime, duration, buffered }) => {
  if (seeking) return;
  const pct = duration > 0 ? (currentTime / duration) * 100 : 0;
  els.seekFill.style.width = `${pct}%`;
  els.seekBuf.style.width = `${duration > 0 ? Math.min(100, (buffered / duration) * 100) : 0}%`;
  els.tCur.textContent = mmss(currentTime);
  els.tDur.textContent = mmss(duration);
  els.seek.setAttribute("aria-valuemax", String(Math.round(duration)));
  els.seek.setAttribute("aria-valuenow", String(Math.round(currentTime)));
});

player.on("trackFailed", ({ track, message }) => {
  failedTracks.add(track.id);
  document
    .querySelectorAll<HTMLElement>(`.trk[data-video="${track.videoId}"]`)
    .forEach((li) => li.classList.add("is-failed"));
  if (!track.videoId) renderTracks();
  toast(`${track.title}: ${message}`);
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

function toggleQueue(open = els.queue.hidden) {
  els.queue.hidden = !open;
  els.queueBtn.setAttribute("aria-pressed", String(open));
  if (open) renderQueue();
}
els.queueBtn.addEventListener("click", () => toggleQueue());
$("queue-close").addEventListener("click", () => toggleQueue(false));

function renderQueue() {
  if (els.queue.hidden) return;
  const q = player.queueList;
  const cur = player.currentIndex;
  els.queueCount.textContent = q.length ? `${q.length} PISTAS` : "";
  if (!q.length) {
    els.queueList.replaceChildren(el("li", "queue__empty meta", "Nada en cola"));
    return;
  }
  els.queueList.replaceChildren(
    ...q.map((t, i) => {
      const li = el("li", "q" + (i === cur ? " is-current" : ""));
      li.tabIndex = 0;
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
      return li;
    }),
  );
  els.queueList.querySelector(".q.is-current")?.scrollIntoView({ block: "nearest" });
}
player.on("queueChange", renderQueue);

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
  if (!player.current) return;
  seeking = true;
  els.seek.setPointerCapture(e.pointerId);
  const move = (ev: PointerEvent) => {
    const r = seekRatio(ev.clientX);
    els.seekFill.style.width = `${r * 100}%`;
    els.tCur.textContent = mmss(r * durationSec());
  };
  move(e);
  els.seek.onpointermove = move;
  els.seek.onpointerup = (ev) => {
    seeking = false;
    els.seek.onpointermove = els.seek.onpointerup = null;
    player.seek(seekRatio(ev.clientX) * durationSec());
  };
});
els.seek.addEventListener("keydown", (e) => {
  const cur = Number(els.seek.getAttribute("aria-valuenow")) || 0;
  if (e.key === "ArrowRight") player.seek(cur + 5);
  if (e.key === "ArrowLeft") player.seek(cur - 5);
});

const syncVol = () => els.vol.style.setProperty("--v", `${Number(els.vol.value) * 100}%`);
els.vol.value = String(player.volume);
syncVol();
els.vol.addEventListener("input", () => {
  player.setVolume(Number(els.vol.value));
  syncVol();
});

// ---------- Atajos de escritorio ----------
document.addEventListener("keydown", (e) => {
  const target = e.target as HTMLElement;
  if (target.closest("input, textarea, [contenteditable]")) return;
  if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === "l" && !target.closest("button")) {
    void toggleLike(player.current);
  } else if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === "q" && !target.closest("button")) {
    toggleQueue();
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
    els.vol.value = String(player.volume);
    syncVol();
  } else if (e.ctrlKey && e.key === "ArrowDown") {
    e.preventDefault();
    player.setVolume(player.volume - 0.05);
    els.vol.value = String(player.volume);
    syncVol();
  }
});

refresh()
  .then(() => loadLiked())
  .then(() => refresh())
  .then(() => showView(playlists.length ? "home" : "search"))
  .catch((err) => setStatus(errMessage(err), "error"));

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
  window.addEventListener("resize", () => void syncMax());
}

// Menú contextual de la barra de reproducción.
attachMenu(els.bar, () => [
  { label: player.isPlaying ? "Pausa" : "Reproducir", hint: "Espacio", run: () => player.toggle() },
  { label: "Siguiente", hint: "Ctrl+→", run: () => void player.next() },
  { label: "Anterior", hint: "Ctrl+←", run: () => void player.prev() },
  { separator: true },
  { label: player.shuffle ? "Desactivar aleatorio" : "Activar aleatorio", run: () => player.setShuffle(!player.shuffle) },
  { label: `Repetir: ${REPEAT_LABEL[player.repeat]} → siguiente modo`, run: () => player.cycleRepeat() },
  { label: els.queue.hidden ? "Mostrar cola" : "Ocultar cola", hint: "Q", run: () => toggleQueue() },
]);

// ---------- Motor de audio (yt-dlp) ----------
const SOURCE_LABEL = { managed: "actualizado por Muiska", bundled: "incluido con la app", missing: "no encontrado" };
async function loadEngine() {
  try {
    const st = await api.ytdlpStatus();
    if (!st.supported && st.source === "missing") return; // Android: no aplica
    $("engine-block").hidden = false;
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
    row("Comprobado", st.lastCheck ? new Date(st.lastCheck * 1000).toLocaleString() : "nunca");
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

$("backup-export").addEventListener("click", async () => {
  try {
    const json = await api.exportBackup();
    const name = `muiska-respaldo-${new Date().toISOString().slice(0, 10)}.muiska.json`;
    const file = new File([json], name, { type: "application/json" });
    // Móvil: hoja de compartir del sistema (las descargas de blob no funcionan en el WebView de Android).
    if (/Android/i.test(navigator.userAgent) && navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: name });
    } else {
      const url = URL.createObjectURL(file);
      const a = el("a");
      a.href = url;
      a.download = name;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    }
    backupStatus(`Respaldo listo: ${name}`, "ok");
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") return; // el usuario canceló
    backupStatus(errMessage(err), "error");
  }
});

const backupFile = $<HTMLInputElement>("backup-file");
$("backup-import").addEventListener("click", () => backupFile.click());
backupFile.addEventListener("change", async () => {
  const f = backupFile.files?.[0];
  backupFile.value = "";
  if (!f) return;
  if (f.size > 64 * 1024 * 1024) return backupStatus("El archivo es demasiado grande", "error");
  try {
    const r = await api.importBackup(await f.text());
    await refresh();
    await loadLiked();
    renderProfile();
    backupStatus(`Restauradas ${r.playlists} playlists (${r.tracks} pistas)`, "ok");
  } catch (err) {
    backupStatus(errMessage(err), "error");
  }
});

// ---------- Carátulas en segundo plano ----------
let coverRefreshTimer = 0;
async function patchCovers() {
  const pl = detailPlaylist;
  if (!pl) return;
  const rows = await api.playlistTracks(pl.id);
  if (detailPlaylist?.id !== pl.id) return;
  rows.forEach((r, i) => {
    const cur = detailTracks[i];
    if (!cur || cur.id !== r.id || !r.coverUrl || cur.coverUrl) return;
    cur.coverUrl = r.coverUrl;
    const img = els.tracks.querySelector<HTMLImageElement>(`.trk[data-index="${i}"] .trk__cover`);
    if (img) img.src = coverSrc(r.coverUrl);
  });
}
void listen<{ playlistId: number; done: number; total: number; finished: boolean }>("covers-progress", (e) => {
  const { playlistId, done, total, finished } = e.payload;
  if (detailPlaylist?.id !== playlistId) {
    if (finished) void refresh();
    return;
  }
  els.stats.textContent = finished ? statsBase : `${statsBase} · CARÁTULAS ${done}/${total}`;
  clearTimeout(coverRefreshTimer);
  coverRefreshTimer = window.setTimeout(() => void patchCovers(), finished ? 0 : 400);
  if (finished) void refresh(); // la portada de la playlist puede haber cambiado
});

// ---------- Vista «Reproduciendo» (móvil) ----------
// Tocar el mini-reproductor la abre; se cierra con la flecha, deslizando hacia abajo,
// Escape o el botón «atrás» del sistema (cada apertura deja una entrada de historial).
const MOBILE_QUERY = "(max-width: 760px)";
const npOpen = () => els.bar.classList.contains("is-expanded");

function openNowPlaying() {
  if (npOpen() || !player.current || !matchMedia(MOBILE_QUERY).matches) return;
  els.bar.classList.add("is-expanded");
  els.bar.setAttribute("aria-modal", "true");
  history.pushState({ muiska: "np" }, "");
  ($("np-close") as HTMLButtonElement).focus({ preventScroll: true });
}

function closeNowPlaying(fromHistory = false) {
  if (!npOpen()) return;
  els.bar.classList.remove("is-expanded");
  els.bar.removeAttribute("aria-modal");
  els.bar.style.transform = "";
  if (!fromHistory && history.state?.muiska === "np") {
    ignoreNextPop = true;
    history.back();
  }
}

let ignoreNextPop = false;
window.addEventListener("popstate", () => {
  if (ignoreNextPop) {
    ignoreNextPop = false;
    return;
  }
  if (npOpen()) return closeNowPlaying(true);
  if (!els.queue.hidden && matchMedia(MOBILE_QUERY).matches) return toggleQueue();
  if (view === "detail") showView(backTo);
});

$("bar-now").addEventListener("click", (e) => {
  if ((e.target as HTMLElement).closest("button")) return;
  openNowPlaying();
});
$("np-close").addEventListener("click", () => closeNowPlaying());
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && npOpen() && !document.querySelector(".menu")) closeNowPlaying();
});
matchMedia(MOBILE_QUERY).addEventListener("change", (m) => {
  if (!m.matches) closeNowPlaying();
});

// Deslizar hacia abajo desde la carátula o la cabecera cierra la vista.
{
  let startY = 0;
  let dy = 0;
  let dragging = false;
  els.bar.addEventListener("touchstart", (e) => {
    if (!npOpen()) return;
    const t = e.target as HTMLElement;
    if (!t.closest(".np__top, .bar__cover, .bar__text")) return;
    dragging = true;
    startY = e.touches[0].clientY;
    dy = 0;
    els.bar.style.transition = "none";
  }, { passive: true });
  els.bar.addEventListener("touchmove", (e) => {
    if (!dragging) return;
    dy = Math.max(0, e.touches[0].clientY - startY);
    els.bar.style.transform = `translateY(${dy}px)`;
  }, { passive: true });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    els.bar.style.transition = "transform var(--t-med) var(--ease)";
    if (dy > 110) closeNowPlaying();
    else els.bar.style.transform = "";
  };
  els.bar.addEventListener("touchend", end);
  els.bar.addEventListener("touchcancel", end);
}
