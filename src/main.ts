import { invoke } from "@tauri-apps/api/core";

interface PlaylistSummary {
  id: number;
  source: string;
  sourceId: string;
  name: string;
  owner: string | null;
  coverUrl: string | null;
  trackCount: number;
  durationMs: number;
  maybeTruncated: boolean;
  updatedAt: number;
}

interface TrackRow {
  id: number;
  position: number;
  spotifyUri: string;
  title: string;
  artists: string;
  album: string | null;
  durationMs: number;
  explicit: boolean;
  coverUrl: string | null;
}

interface AppError {
  kind: string;
  message: string;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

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
  tracks: $<HTMLOListElement>("tracks"),
};

let playlists: PlaylistSummary[] = [];
let selectedId: number | null = null;

const mmss = (ms: number) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

const hhmm = (ms: number) => {
  const m = Math.round(ms / 60000);
  return m >= 60 ? `${Math.floor(m / 60)} H ${m % 60} MIN` : `${m} MIN`;
};

const errMessage = (e: unknown) =>
  typeof e === "object" && e && "message" in e ? (e as AppError).message : String(e);

function setStatus(text: string, tone: "ok" | "error" | "" = "") {
  els.status.textContent = text;
  els.status.dataset.tone = tone;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderPlaylists() {
  els.libCount.textContent = `${playlists.length} PL`;
  els.list.replaceChildren(
    ...playlists.map((p) => {
      const li = el("li", "pl");
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(p.id === selectedId));
      li.tabIndex = 0;

      const img = el("img", "pl__cover");
      img.alt = "";
      img.loading = "lazy";
      if (p.coverUrl) img.src = p.coverUrl;

      const info = el("div");
      info.append(el("div", "pl__name", p.name), el("div", "meta", `${p.trackCount} PISTAS · ${hhmm(p.durationMs)}`));
      li.append(img, info);

      const open = () => void selectPlaylist(p.id);
      li.addEventListener("click", open);
      li.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && open());
      return li;
    }),
  );
}

async function selectPlaylist(id: number) {
  selectedId = id;
  renderPlaylists();
  const p = playlists.find((x) => x.id === id);
  if (!p) return;

  const tracks = await invoke<TrackRow[]>("get_playlist_tracks", { playlistId: id });

  els.empty.hidden = true;
  els.detail.hidden = false;
  els.cover.src = p.coverUrl ?? "";
  els.owner.textContent = p.owner ? `PLAYLIST · ${p.owner}` : "PLAYLIST";
  els.title.textContent = p.name;
  els.stats.textContent =
    `${p.trackCount} PISTAS · ${hhmm(p.durationMs)}` + (p.maybeTruncated ? " · LÍMITE EMBED 100" : "");

  els.tracks.replaceChildren(
    ...tracks.map((t) => {
      const li = el("li", "trk");
      const main = el("div", "trk__main");
      const title = el("div", "trk__title", t.title);
      if (t.explicit) title.append(el("span", "trk__e", "E"));
      main.append(title, el("div", "trk__artist", t.artists));
      li.append(el("span", "trk__n", String(t.position + 1)), main, el("span", "trk__dur", mmss(t.durationMs)));
      return li;
    }),
  );
}

async function refresh() {
  playlists = await invoke<PlaylistSummary[]>("list_playlists");
  renderPlaylists();
}

els.form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const url = els.input.value.trim();
  if (!url) return;

  els.btn.disabled = true;
  setStatus("Leyendo playlist…");
  try {
    const p = await invoke<PlaylistSummary>("import_spotify_playlist", { url });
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

refresh().catch((err) => setStatus(errMessage(err), "error"));
