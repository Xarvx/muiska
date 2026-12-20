// Descargas sin conexión: estado en la UI, progreso y marcas en las filas.
// El trabajo lo hace Rust (`downloads.rs`); aquí solo se refleja.

import { listen } from "@tauri-apps/api/event";
import { api, type Download, type TrackRow } from "./api";

interface Progress {
  key: string;
  videoId: string | null;
  state: "queued" | "downloading" | "done" | "error" | "cancelled";
  received: number;
  total: number | null;
  error: string | null;
}

const done = new Map<string, Download>(); // videoId → descarga
const doneTracks = new Set<number>(); // pistas de la biblioteca con descarga (por su emparejamiento actual)
const live = new Map<string, Progress>(); // clave de fila → progreso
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
const notify = () => subs.forEach((f) => f());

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
    /* sin descargas */
  }
  paint();
  notify();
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
    .filter((t) => !isDownloaded(t) && dlKey(t))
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
  if ((v && done.has(v)) || doneTracks.has(tid) || (keyVideo.has(key) && done.has(keyVideo.get(key)!))) return { text: "↓", cls: "is-done", title: "Descargada: suena sin conexión" };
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
  s.textContent = b?.text ?? "";
  s.className = "trk__dl" + (b ? " " + b.cls : "");
  s.title = b?.title ?? "";
  s.hidden = !b;
}

function paint() {
  document.querySelectorAll<HTMLElement>(".trk__dl").forEach(fill);
}

void listen<Progress>("download-progress", (e) => {
  const p = e.payload;
  if (p.videoId) keyVideo.set(p.key, p.videoId);
  if (p.state === "done") {
    live.delete(p.key);
    void refreshDownloads();
    return;
  }
  if (p.state === "cancelled") {
    live.delete(p.key);
    paint();
    notify();
    return;
  }
  const before = live.get(p.key)?.state;
  live.set(p.key, p);
  if (before !== p.state) notify(); // cola → bajando → error: el botón de la lista cambia
  paint();
});
