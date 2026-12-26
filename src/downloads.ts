// Descargas sin conexión: estado en la UI, progreso y marcas en las filas.
// El trabajo lo hace Rust (`downloads.rs`); aquí solo se refleja.

import { listen } from "@tauri-apps/api/event";
import { api, type Download, type TrackRow } from "./api";
import { tellAll } from "./store";

interface Progress {
  key: string;
  videoId: string | null;
  state: "downloading" | "done" | "error" | "cancelled";
  received: number;
  total: number | null;
  error: string | null;
}
interface Item {
  key: string;
  videoId: string | null;
}
type Live = { state: "queued" } | Progress;

const done = new Map<string, Download>(); // videoId → descarga
const doneTracks = new Set<number>(); // pistas de la biblioteca con descarga (por su emparejamiento actual)
const live = new Map<string, Live>(); // clave de fila → lo que está pasando con ella
const keyVideo = new Map<string, string>(); // clave de fila → videoId (cuando se conoce)
const subs = new Set<() => void>();

export const dlKey = (t: TrackRow) => (t.id > 0 ? `t:${t.id}` : t.videoId ? `v:${t.videoId}` : "");

function videoOf(t: TrackRow): string | null {
  return t.videoId ?? keyVideo.get(dlKey(t)) ?? null;
}

export function isDownloaded(t: TrackRow): boolean {
  if (t.id > 0 && doneTracks.has(t.id)) return true;
  const v = videoOf(t);
  return !!v && done.has(v);
}

/** En cola o bajando ahora mismo. */
export function isDownloading(t: TrackRow): boolean {
  const s = live.get(dlKey(t))?.state;
  return s === "queued" || s === "downloading";
}

/** Cancela las descargas en marcha de estas pistas. Devuelve cuántas. */
export async function cancelDownloads(tracks: readonly TrackRow[]) {
  const keys = tracks.filter(isDownloading).map(dlKey);
  if (!keys.length) return 0;
  return api.cancelDownloads(keys);
}

export function onDownloads(fn: () => void) {
  subs.add(fn);
}

export async function refreshDownloads() {
  try {
    const list = await api.listDownloads();
    done.clear();
    doneTracks.clear();
    for (const d of list) {
      done.set(d.videoId, d);
      if (d.trackId) doneTracks.add(d.trackId);
    }
  } catch {
    return; // se queda lo que ya se sabía
  }
  repaint(null, true);
}

export function downloadList(): Download[] {
  return [...done.values()];
}

export function downloadsSize(): number {
  let n = 0;
  for (const d of done.values()) n += d.bytes;
  return n;
}

export async function download(tracks: readonly TrackRow[]) {
  const items = tracks
    .filter((t) => !isDownloaded(t) && !isDownloading(t) && dlKey(t))
    .map((t) => ({ trackId: t.id > 0 ? t.id : null, videoId: t.id > 0 ? null : t.videoId, title: t.title, artists: t.artists }));
  if (items.length) await api.downloadTracks(items);
  return items.length;
}

export async function removeDownloads(tracks: readonly TrackRow[]) {
  const byTrack = new Map<number, string>();
  for (const d of done.values()) if (d.trackId) byTrack.set(d.trackId, d.videoId);
  const ids = tracks
    .map((t) => (t.id > 0 && byTrack.get(t.id)) || videoOf(t))
    .filter((v): v is string => !!v && done.has(v));
  if (!ids.length) return 0;
  const n = await api.deleteDownloads(ids);
  await refreshDownloads();
  return n;
}

export async function removeAllDownloads() {
  const n = await api.deleteDownloads([]);
  await refreshDownloads();
  return n;
}

/** Marca de la fila: ↓ descargada, % bajando, · en cola, ! falló. */
function badge(key: string, videoId: string | null): { text: string; cls: string; title: string } | null {
  const p = live.get(key);
  if (p?.state === "downloading") {
    const pct = p.total ? Math.min(99, Math.floor((p.received / p.total) * 100)) : null;
    return { text: pct != null ? `${pct}%` : "↓…", cls: "is-busy", title: "Descargando" };
  }
  if (p?.state === "queued") return { text: "···", cls: "is-busy", title: "En cola para descargar" };
  if (p?.state === "error") return { text: "!", cls: "is-error", title: `No se pudo descargar: ${p.error ?? ""}` };
  const v = videoId ?? keyVideo.get(key);
  const tid = key.startsWith("t:") ? Number(key.slice(2)) : 0;
  if ((v && done.has(v)) || doneTracks.has(tid)) return { text: "↓", cls: "is-done", title: "Descargada: suena sin conexión" };
  return null;
}

/** Hueco para la marca dentro de una fila de pista. */
export function badgeSlot(t: TrackRow): HTMLElement {
  const s = document.createElement("span");
  s.className = "trk__dl";
  s.dataset.dlkey = dlKey(t);
  if (t.videoId) s.dataset.video = t.videoId;
  fill(s);
  return s;
}

function fill(s: HTMLElement) {
  const b = badge(s.dataset.dlkey ?? "", s.dataset.video ?? null);
  const text = b?.text ?? "";
  if (s.textContent === text && s.hidden === !b) return;
  s.textContent = text;
  s.className = "trk__dl" + (b ? " " + b.cls : "");
  s.title = b?.title ?? "";
  s.hidden = !b;
}

// Con cientos de canciones en cola llegan muchos avisos seguidos: se juntan los de cada instante y
// solo se tocan las filas que cambian.
const PAINT_EVERY = 120;
const dirty = new Set<string>();
let paintAll = false;
let tell = false;
let painting = 0;
function repaint(key: string | null, changed: boolean) {
  if (key === null) paintAll = true;
  else dirty.add(key);
  tell ||= changed;
  painting ||= window.setTimeout(() => {
    painting = 0;
    const many = paintAll || dirty.size > 8;
    const slots = many
      ? document.querySelectorAll<HTMLElement>(".trk__dl")
      : dirty.size
        ? document.querySelectorAll<HTMLElement>([...dirty].map((k) => `.trk__dl[data-dlkey="${CSS.escape(k)}"]`).join())
        : [];
    slots.forEach(fill);
    dirty.clear();
    paintAll = false;
    if (tell) {
      tell = false;
      tellAll(subs);
    }
  }, PAINT_EVERY);
}

/** Terminar cada canción obliga a releer la lista: una vez por tanda, no por canción. */
let rereading = 0;
const rereadSoon = () => {
  rereading ||= window.setTimeout(() => {
    rereading = 0;
    void refreshDownloads();
  }, 600);
};

function queued(items: readonly Item[]) {
  for (const { key, videoId } of items) {
    if (videoId) keyVideo.set(key, videoId);
    if (live.get(key)?.state !== "downloading") live.set(key, { state: "queued" });
    repaint(key, true);
  }
}

void listen<Progress>("download-progress", ({ payload: p }) => {
  if (p.videoId) keyVideo.set(p.key, p.videoId);
  const before = live.get(p.key)?.state;
  if (p.state === "done" || p.state === "cancelled") live.delete(p.key);
  else live.set(p.key, p);
  if (p.state === "done") {
    // La marca de «descargada» no espera a la relectura.
    if (p.key.startsWith("t:")) doneTracks.add(Number(p.key.slice(2)));
    rereadSoon();
  }
  repaint(p.key, before !== p.state); // cola → bajando → hecha: el botón de la lista cambia
});

void listen<{ state: "queued" | "cancelled"; items: Item[] }>("download-queue", ({ payload: { state, items } }) => {
  if (state === "queued") return queued(items);
  for (const { key } of items) {
    live.delete(key);
    repaint(key, true);
  }
});

// Lo que ya estaba en cola al abrir (o recargar) la interfaz.
void api.pendingDownloads().then(queued, () => {});
