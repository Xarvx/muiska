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
import { getCurrentWindow } from "@tauri-apps/api/window";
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
const isLocal = (p: PlaylistSummary | null) => p?.source === "local";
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
  if (next === "detail" && view !== "detail") backTo = view;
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
  if (next === "profile") renderProfile();
}

els.nav.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>(".nav__item");
  if (b) showView(b.dataset.view as ViewName);
});
els.back.addEventListener("click", () => showView(backTo));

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

      const info = el("div");
      info.style.minWidth = "0";
      info.append(el("div", "pl__name", p.name), el("div", "meta", `${p.trackCount} PISTAS · ${hhmm(p.durationMs)}`));
      li.append(img, info);

      const open = () => void selectPlaylist(p.id);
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
      title: p.name,
      sub: `${p.trackCount} PISTAS · ${hhmm(p.durationMs)}`,
      cover: p.coverUrl,
      onOpen: () => void selectPlaylist(p.id),
    });
  els.homeCards.replaceChildren(...playlists.map(mk));
  els.libraryCards.replaceChildren(...playlists.map(mk));
  els.homeEmpty.hidden = playlists.length > 0;
  els.homeRecent.hidden = playlists.length === 0;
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
  onOpen: () => void;
}

function card(o: CardOpts): HTMLElement {
  const b = el("button", "card" + (o.round ? " card--round" : ""));
  b.type = "button";
  const img = el("img", "card__cover");
  img.alt = "";
  img.loading = "lazy";
  img.decoding = "async";
  if (o.cover) img.src = coverSrc(o.cover);
  b.append(img, el("div", "card__title", o.title));
  if (o.sub) b.append(el("div", "card__sub meta", o.sub));
  b.addEventListener("click", o.onOpen);
  return b;
}

async function selectPlaylist(id: number) {
  const p = playlists.find((x) => x.id === id);
  if (!p) return;
  const rows = await api.playlistTracks(id);
  openDetail({
    key: `pl:${p.id}`,
    kicker: p.owner ? `PLAYLIST · ${p.owner}` : "PLAYLIST",
    title: p.name,
    cover: p.coverUrl,
    stats: `${p.trackCount} PISTAS · ${hhmm(p.durationMs)}` + (p.maybeTruncated ? " · LÍMITE EMBED 100" : ""),
    tracks: rows,
    albums: [],
    playlist: p,
  });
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
  els.dRename.hidden = !isLocal(detailPlaylist);
  els.dDelete.hidden = !detailPlaylist;
  resetDelete();
  els.cover.src = coverSrc(d.cover);
  els.owner.textContent = d.kicker;
  els.title.textContent = d.title;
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

let menuEl: HTMLElement | null = null;
function closeMenu() {
  menuEl?.remove();
  menuEl = null;
}
document.addEventListener("pointerdown", (e) => {
  if (menuEl && !menuEl.contains(e.target as Node)) closeMenu();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeMenu();
});

/** Menú "Añadir a…" junto al botón pulsado. */
function openAddMenu(anchor: HTMLElement, rows: TrackRow[]) {
  closeMenu();
  const menu = el("div", "menu");
  menu.setAttribute("role", "menu");
  const fail = (err: unknown) => toast(errMessage(err));

  const locals = playlists.filter((p) => isLocal(p));
  menu.append(el("div", "menu__title meta", rows.length === 1 ? "Añadir a" : `Añadir ${rows.length} pistas a`));
  for (const p of locals) {
    const b = el("button", "menu__item", p.name);
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.addEventListener("click", () => {
      closeMenu();
      addRowsTo(p.id, rows).catch(fail);
    });
    menu.append(b);
  }

  const form = el("form", "menu__new");
  const input = el("input");
  input.type = "text";
  input.maxLength = 120;
  input.placeholder = "＋ Nueva playlist…";
  input.setAttribute("aria-label", "Nueva playlist");
  form.append(input);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name) return;
    closeMenu();
    api
      .createPlaylist(name)
      .then((p) => addRowsTo(p.id, rows))
      .catch(fail);
  });
  menu.append(form);

  document.body.append(menu);
  const r = anchor.getBoundingClientRect();
  const w = menu.offsetWidth;
  const h = menu.offsetHeight;
  const left = Math.min(Math.max(8, r.right - w), window.innerWidth - w - 8);
  const below = r.bottom + 4 + h <= window.innerHeight - 8;
  menu.style.left = `${left}px`;
  menu.style.top = `${below ? r.bottom + 4 : Math.max(8, r.top - h - 4)}px`;
  menuEl = menu;
  (locals.length ? (menu.querySelector(".menu__item") as HTMLElement) : input).focus();
}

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
    els.stats.textContent = `${p.trackCount} PISTAS · ${hhmm(p.durationMs)}`;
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
  try {
    await api.deletePlaylist(pl.id);
    if (player.queueContext?.key === detailKey) {
      // La cola sigue sonando como "huérfana": no hay nada que sincronizar.
      player.replaceQueue([]);
    }
    detailKey = null;
    detailPlaylist = null;
    await refresh();
    showView("library");
    toast(`«${pl.name}» eliminada`, "ok");
  } catch (err) {
    toast(errMessage(err));
  }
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
    const shown = searchTab === "all" ? rows.slice(0, 6) : rows;
    const ol = el("ol", "tracks tracks--inline");
    ol.append(...shown.map((t, i) => trackRow(t, i)));
    const ctx: QueueContext = { key: "search", coverUrl: null, name: "Búsqueda" };
    const play = (li: HTMLElement | null) => {
      if (!li) return;
      failedTracks.clear();
      void player.playQueue(rows, Number(li.dataset.index), ctx);
    };
    ol.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      const li = t.closest<HTMLElement>(".trk");
      if (!li) return;
      const act = t.closest<HTMLElement>("[data-act]");
      if (act?.dataset.act === "add") return openAddMenu(act, [rows[Number(li.dataset.index)]]);
      play(li);
    });
    ol.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.target as HTMLElement).classList.contains("trk")) play(e.target as HTMLElement);
    });
    section("Canciones", ol);
  }
  if (want("albums") && r.albums.length) section("Álbumes", grid(r.albums.map(albumCard)));
  if (want("artists") && r.artists.length) section("Artistas", grid(r.artists.map(artistCard)));
  if (want("playlists") && r.playlists.length) section("Playlists", grid(r.playlists.map(playlistCard)));
  els.searchResults.replaceChildren(...sections);
  highlightSearchPlaying();
}

/** Marca en los resultados la pista que suena (la cola de búsqueda). */
function highlightSearchPlaying() {
  const cur = player.queueContext?.key === "search" ? player.current : null;
  els.searchResults.querySelectorAll<HTMLElement>(".trk").forEach((li) => {
    li.classList.toggle("is-current", !!cur && li.dataset.video === cur.videoId);
  });
}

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
function trackRow(t: TrackRow, i: number, editable = false): HTMLElement {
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
  li.append(n, cover, main, el("span", "trk__dur", mmss(t.durationMs / 1000)), acts);
  return li;
}

/** Aplica "sonando" a la fila actual (sin reconstruir la lista). */
function markCurrent() {
  const cur = player.current;
  const ctx = player.queueContext;
  const apply = (root: HTMLElement, match: boolean) => {
    root.querySelectorAll<HTMLElement>(".trk").forEach((li, i) => {
      const on = match && !!cur && player.currentIndex === Number(li.dataset.index ?? i);
      li.classList.toggle("is-current", on);
      const n = li.querySelector<HTMLElement>(".trk__n");
      if (!n) return;
      if (on) {
        const eq = el("span", "eq" + (player.isPlaying ? "" : " is-paused"));
        eq.append(el("i"), el("i"), el("i"));
        n.replaceChildren(eq);
      } else if (n.firstElementChild) {
        n.textContent = String(Number(li.dataset.index) + 1);
      }
    });
  };
  apply(els.tracks, !!ctx && ctx.key === detailKey);
  apply(els.searchResults, ctx?.key === "search");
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
player.on("trackChange", ({ track, context }) => {
  els.barTitle.textContent = track?.title ?? "";
  els.barArtist.textContent = track?.artists ?? "";
  els.barCodec.textContent = "BUSCANDO…";
  setBarCover(track?.coverUrl ?? context?.coverUrl ?? null);
  document.title = track ? `${track.title} · ${track.artists}` : "Muiska";
  $("titlebar-title").textContent = track ? `${track.title} · ${track.artists}` : "MUISKA";
  markCurrent();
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
  if (e.key === "/" || (e.ctrlKey && e.key.toLowerCase() === "k")) {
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
