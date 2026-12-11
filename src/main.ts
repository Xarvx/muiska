import { api, errMessage, LOW_CONFIDENCE, type PlaylistSummary, type TrackRow } from "./api";
import { tintFromCover } from "./accent";
import { Player } from "./player";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const els = {
  form: $<HTMLFormElement>("import-form"),
  input: $<HTMLInputElement>("import-url"),
  btn: $<HTMLButtonElement>("import-btn"),
  status: $("import-status"),
  list: $<HTMLUListElement>("playlists"),
  libCount: $("lib-count"),
  empty: $("empty"),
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
};

const player = new Player();

let playlists: PlaylistSummary[] = [];
let selected: PlaylistSummary | null = null;
let selectedTracks: TrackRow[] = [];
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
function toast(text: string) {
  els.toast.textContent = text;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (els.toast.hidden = true), 4200);
}

// ---------- Biblioteca ----------
function renderPlaylists() {
  els.libCount.textContent = `${playlists.length} PL`;
  els.list.replaceChildren(
    ...playlists.map((p) => {
      const li = el("li", "pl");
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(p.id === selected?.id));
      li.tabIndex = 0;

      const img = el("img", "pl__cover");
      img.alt = "";
      img.loading = "lazy";
      if (p.coverUrl) img.src = p.coverUrl;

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
}

async function selectPlaylist(id: number) {
  const p = playlists.find((x) => x.id === id);
  if (!p) return;
  selected = p;
  renderPlaylists();
  selectedTracks = await api.playlistTracks(id);

  els.empty.hidden = true;
  els.detail.hidden = false;
  els.cover.src = p.coverUrl ?? "";
  els.owner.textContent = p.owner ? `PLAYLIST · ${p.owner}` : "PLAYLIST";
  els.title.textContent = p.name;
  els.stats.textContent =
    `${p.trackCount} PISTAS · ${hhmm(p.durationMs)}` + (p.maybeTruncated ? " · LÍMITE EMBED 100" : "");
  renderTracks();
  els.detail.parentElement?.scrollTo({ top: 0 });
}

function renderTracks() {
  const ctx = player.queueContext;
  const current = player.current;
  const sameQueue = ctx && selected && ctx.playlistId === selected.id;

  els.tracks.replaceChildren(
    ...selectedTracks.map((t, i) => {
      const li = el("li", "trk");
      li.tabIndex = 0;
      li.dataset.index = String(i);
      const isCurrent = sameQueue && current?.id === t.id && player.currentIndex === i;
      li.classList.toggle("is-current", !!isCurrent);
      li.classList.toggle("is-failed", failedTracks.has(t.id));

      const n = el("span", "trk__n");
      if (isCurrent) {
        const eq = el("span", "eq" + (player.isPlaying ? "" : " is-paused"));
        eq.append(el("i"), el("i"), el("i"));
        n.append(eq);
      } else {
        n.textContent = String(t.position + 1);
      }

      const cover = el("img", "trk__cover");
      cover.alt = "";
      cover.loading = "lazy";
      cover.decoding = "async";
      if (t.coverUrl) cover.src = t.coverUrl;

      const main = el("div", "trk__main");
      const title = el("div", "trk__title", t.title);
      if (t.explicit) title.append(el("span", "trk__e", "E"));
      if (t.matchScore != null && t.matchScore < LOW_CONFIDENCE) {
        const flag = el("span", "trk__flag", "≈");
        flag.title = `Coincidencia dudosa en YouTube Music (${Math.round(t.matchScore * 100)}%)`;
        title.append(flag);
      }
      main.append(title, el("div", "trk__artist", t.artists));
      li.append(n, cover, main, el("span", "trk__dur", mmss(t.durationMs / 1000)));
      return li;
    }),
  );
}

function playFromSelected(index: number) {
  if (!selected || !selectedTracks.length) return;
  failedTracks.clear();
  void player.playQueue(selectedTracks, index, {
    playlistId: selected.id,
    coverUrl: selected.coverUrl,
    name: selected.name,
  });
}

els.tracks.addEventListener("dblclick", (e) => {
  const li = (e.target as HTMLElement).closest<HTMLElement>(".trk");
  if (li) playFromSelected(Number(li.dataset.index));
});
els.tracks.addEventListener("keydown", (e) => {
  const li = (e.target as HTMLElement).closest<HTMLElement>(".trk");
  if (!li) return;
  if (e.key === "Enter") playFromSelected(Number(li.dataset.index));
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const sib = e.key === "ArrowDown" ? li.nextElementSibling : li.previousElementSibling;
    (sib as HTMLElement | null)?.focus();
  }
});
// En táctil un toque basta.
els.tracks.addEventListener("click", (e) => {
  if (!matchMedia("(pointer: coarse)").matches) return;
  const li = (e.target as HTMLElement).closest<HTMLElement>(".trk");
  if (li) playFromSelected(Number(li.dataset.index));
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
  renderTracks();
  // Mantener visible la pista actual si se está viendo su playlist.
  if (context?.playlistId === selected?.id) {
    els.tracks.querySelector(".trk.is-current")?.scrollIntoView({ block: "nearest" });
  }
});

function setBarCover(url: string | null) {
  const next = url ?? "";
  if (els.barCover.getAttribute("src") === next) return;
  els.barCover.src = next;
  tintFromCover(url);
}

player.on("streamInfo", (s) => {
  if (s.coverUrl) {
    setBarCover(s.coverUrl);
    // Actualiza la miniatura de la fila sin re-renderizar la lista.
    const img = els.tracks.querySelector<HTMLImageElement>(".trk.is-current .trk__cover");
    if (img && img.getAttribute("src") !== s.coverUrl) img.src = s.coverUrl;
  }
  const kbps = s.bitrate ? `${Math.round(s.bitrate / 1000)} KBPS` : "";
  els.barCodec.textContent = [s.codec?.toUpperCase(), kbps].filter(Boolean).join(" · ");
  els.barCodec.title = `YouTube ${s.videoId}` + (s.score != null ? ` · match ${Math.round(s.score * 100)}%` : "");
});

player.on("playStateChange", ({ isPlaying, isLoading }) => {
  els.bar.dataset.state = isLoading ? "loading" : isPlaying ? "playing" : player.current ? "paused" : "idle";
  els.toggle.setAttribute("aria-label", isPlaying ? "Pausa" : "Reproducir");
  els.tracks.querySelector(".trk.is-current .eq")?.classList.toggle("is-paused", !isPlaying);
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
  renderTracks();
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
  if (e.key === " " && !target.closest("button, .trk, .pl")) {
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
  .then(() => playlists[0] && selectPlaylist(playlists[0].id))
  .catch((err) => setStatus(errMessage(err), "error"));
