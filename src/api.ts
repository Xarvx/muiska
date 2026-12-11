// Tipos y llamadas al núcleo en Rust. Único punto que conoce `invoke`.
import { convertFileSrc, invoke } from "@tauri-apps/api/core";

export interface PlaylistSummary {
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

export interface TrackRow {
  id: number;
  position: number;
  spotifyUri: string;
  title: string;
  artists: string;
  album: string | null;
  durationMs: number;
  explicit: boolean;
  coverUrl: string | null;
  videoId: string | null;
  matchScore: number | null;
}

export interface PreparedTrack {
  trackId: number;
  videoId: string;
  score: number | null;
  codec: string | null;
  bitrate: number | null;
  mime: string | null;
  coverUrl: string | null;
}

export interface AppError {
  kind: string;
  message: string;
}

export const api = {
  importPlaylist: (url: string) => invoke<PlaylistSummary>("import_spotify_playlist", { url }),
  listPlaylists: () => invoke<PlaylistSummary[]>("list_playlists"),
  playlistTracks: (playlistId: number) => invoke<TrackRow[]>("get_playlist_tracks", { playlistId }),
  prepareTrack: (trackId: number) => invoke<PreparedTrack>("prepare_track", { trackId }),
};

/** URL del proxy de audio en Rust (`stream://localhost/<id>` o `http://stream.localhost/<id>`). */
export const streamUrl = (videoId: string) => convertFileSrc(videoId, "stream");

export const errMessage = (e: unknown): string =>
  typeof e === "object" && e && "message" in e ? (e as AppError).message : String(e);

export const errKind = (e: unknown): string =>
  typeof e === "object" && e && "kind" in e ? (e as AppError).kind : "other";

/** Umbral por debajo del cual la coincidencia se marca como dudosa. */
export const LOW_CONFIDENCE = 0.75;
