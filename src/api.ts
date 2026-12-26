// Tipos y llamadas al núcleo en Rust. Único punto que conoce `invoke`.
import { convertFileSrc, invoke } from "@tauri-apps/api/core";

export interface PlaylistSummary {
  id: number;
  source: string;
  sourceId: string;
  name: string;
  owner: string | null;
  coverUrl: string | null;
  /** `coverUrl` es una imagen elegida por el usuario. */
  customCover: boolean;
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

/** Un sitio de una playlist propia. Con la pista: si la lista cambió entre medias, no se toca otra. */
export interface Slot {
  position: number;
  trackId: number;
}

export interface Download {
  videoId: string;
  path: string;
  mime: string | null;
  codec: string | null;
  bitrate: number | null;
  bytes: number;
  title: string | null;
  artists: string | null;
  createdAt: number;
  trackId: number | null;
  durationMs: number | null;
  coverUrl: string | null;
}

export interface Lyrics {
  provider: string;
  /** LRC con marcas [mm:ss.xx]. */
  synced: string | null;
  plain: string | null;
  source: string | null;
}

export interface PreparedTrack {
  trackId: number;
  videoId: string;
  score: number | null;
  codec: string | null;
  bitrate: number | null;
  mime: string | null;
  coverUrl: string | null;
  /** Donde no vale `stream://`: URL directa para el reproductor nativo (Android) o servidor local (Linux). */
  streamUrl?: string;
  streamUa?: string;
}

export interface YtTrack {
  videoId: string;
  title: string;
  artists: string;
  album: string | null;
  durationMs: number;
  coverUrl: string | null;
}
export interface YtDlpStatus {
  version: string | null;
  source: "managed" | "bundled" | "missing";
  lastCheck: number | null;
  supported: boolean;
}
export interface YtDlpOutcome {
  previous: string | null;
  latest: string;
  updated: boolean;
}
export interface Play {
  trackId: number | null;
  videoId: string | null;
  title: string;
  artists: string;
  album: string | null;
  coverUrl: string | null;
  durationMs: number;
  playedAt: number;
}
export interface ProfileSummary {
  since: number;
  plays: number;
  msPlayed: number;
  topArtists: { name: string; plays: number; coverUrl: string | null }[];
  topTracks: (Play & { plays: number })[];
  recent: Play[];
}
export type NewPlay = Omit<Play, "playedAt">;
export type NewTrack = Pick<YtTrack, "videoId" | "title" | "artists" | "album" | "durationMs" | "coverUrl">;

export interface YtAlbum {
  id: string;
  name: string;
  artists: string;
  year: number | null;
  coverUrl: string | null;
}
/** Versión nueva de Muiska publicada en GitHub. */
export interface AppUpdate {
  version: string;
  current: string;
  notes: string;
  date: string | null;
  size: number;
  /** `false`: hay que bajarla a mano desde la página. */
  canInstall: boolean;
}
export interface YtArtist {
  id: string;
  name: string;
  subscribers: number | null;
  avatarUrl: string | null;
}
export interface YtPlaylist {
  id: string;
  name: string;
  owner: string | null;
  trackCount: number | null;
  coverUrl: string | null;
}
export interface SearchResults {
  tracks: YtTrack[];
  albums: YtAlbum[];
  artists: YtArtist[];
  playlists: YtPlaylist[];
}
export type CollectionKind = "album" | "playlist" | "artist" | "radio";
export interface Mix {
  videoId: string;
  name: string;
  subtitle: string;
  coverUrl: string | null;
}
export interface Shelf {
  key: string;
  title: string;
  subtitle?: string | null;
  mixes?: Mix[];
  tracks?: YtTrack[];
  albums?: YtAlbum[];
  artists?: YtArtist[];
  playlists?: YtPlaylist[];
}
export interface Feed {
  shelves: Shelf[];
  generatedAt: number;
  coldStart: boolean;
  /** Es el de la última vez: conviene pedir otro por detrás. */
  stale: boolean;
}
export interface Genre {
  id: string;
  name: string;
  isMood: boolean;
  color: string;
}
export interface GenrePage {
  id: string;
  name: string;
  sections: { name: string; playlists: YtPlaylist[] }[];
}
export interface Collection {
  kind: CollectionKind;
  id: string;
  name: string;
  subtitle: string | null;
  coverUrl: string | null;
  tracks: YtTrack[];
  albums: YtAlbum[];
}

export interface AppError {
  kind: string;
  message: string;
}

export const api = {
  importPlaylist: (url: string) => invoke<PlaylistSummary>("import_spotify_playlist", { url }),
  /** Canciones que dice Spotify que tiene la playlist (importar trae hasta 100). */
  spotifyTotal: (url: string) => invoke<number | null>("spotify_playlist_total", { url }),
  importSpotifyTracks: (ids: string[], name: string) =>
    invoke<{ playlist: PlaylistSummary; completed: boolean; failed: number }>("import_spotify_tracks", { ids, name }),
  listPlaylists: () => invoke<PlaylistSummary[]>("list_playlists"),
  playlistTracks: (playlistId: number) => invoke<TrackRow[]>("get_playlist_tracks", { playlistId }),
  /** `ahead`: precarga; no le quita el turno a la canción que se acaba de pulsar. */
  prepareTrack: (trackId: number, ahead = false) => invoke<PreparedTrack>("prepare_track", { trackId, ahead }),
  prepareVideo: (videoId: string, coverUrl: string | null, ahead = false) =>
    invoke<PreparedTrack>("prepare_video", { videoId, coverUrl, ahead }),
  matchAlternatives: (trackId: number) => invoke<YtTrack[]>("match_alternatives", { trackId }),
  setMatch: (trackId: number, track: YtTrack) => invoke<void>("set_match", { trackId, track }),
  warmAudio: (videoId: string) => invoke<void>("warm_audio", { videoId }),
  /** URL de audio nueva para `videoId` (la anterior falló). */
  refreshStream: (videoId: string) => invoke<PreparedTrack>("refresh_stream", { videoId }),
  startCoverFill: (playlistId: number) => invoke<void>("start_cover_fill", { playlistId }),
  recordPlay: (play: NewPlay) => invoke<void>("record_play", { play }),
  profileSummary: (since: number) => invoke<ProfileSummary>("profile_summary", { since }),
  ytdlpStatus: () => invoke<YtDlpStatus>("ytdlp_status"),
  ytdlpUpdate: () => invoke<YtDlpOutcome | null>("ytdlp_update"),
  downloadTracks: (items: { trackId: number | null; videoId: string | null; title: string; artists: string }[]) =>
    invoke<void>("download_tracks", { items }),
  /** Lo que está en cola o bajando ahora mismo. */
  pendingDownloads: () => invoke<{ key: string; videoId: string | null }[]>("pending_downloads"),
  listDownloads: () => invoke<Download[]>("list_downloads"),
  deleteDownloads: (videoIds: string[]) => invoke<number>("delete_downloads", { videoIds }),
  cancelDownloads: (keys: string[]) => invoke<number>("cancel_downloads", { keys }),
  lyrics: (
    query: { title: string; artists: string; album: string | null; durationMs: number; videoId: string | null },
    force = false,
  ) => invoke<Lyrics | null>("get_lyrics", { query, force }),
  resyncPlaylist: (playlistId: number) =>
    invoke<{ playlist: PlaylistSummary; added: number; removed: number }>("resync_playlist", { playlistId }),
  /** Diálogo de guardar del sistema. `null` si el usuario canceló. */
  saveBackup: (app: Record<string, string>) => {
    const d = new Date();
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    return invoke<string | null>("save_backup", { app, date });
  },
  /** Diálogo de abrir del sistema + restaurar. `null` si el usuario canceló. */
  openBackup: () =>
    invoke<{ playlists: number; tracks: number; plays: number; app?: Record<string, string> } | null>("open_backup"),
  ensureLiked: () => invoke<PlaylistSummary>("ensure_liked_playlist"),
  createPlaylist: (name: string) => invoke<PlaylistSummary>("create_playlist", { name }),
  renamePlaylist: (playlistId: number, name: string) =>
    invoke<PlaylistSummary>("rename_playlist", { playlistId, name }),
  /** `image`: JPEG/PNG/WebP en base64; `null` vuelve a la portada de siempre. */
  setPlaylistCover: (playlistId: number, image: string | null) => invoke<PlaylistSummary>("set_playlist_cover", { playlistId, image }),
  deletePlaylist: (playlistId: number) => invoke<void>("delete_playlist", { playlistId }),
  addYtTracks: (playlistId: number, tracks: NewTrack[]) =>
    invoke<PlaylistSummary>("add_yt_tracks", { playlistId, tracks }),
  addLibraryTracks: (playlistId: number, trackIds: number[]) =>
    invoke<PlaylistSummary>("add_library_tracks", { playlistId, trackIds }),
  removePlaylistTracks: (playlistId: number, slots: Slot[]) =>
    invoke<PlaylistSummary>("remove_playlist_tracks", { playlistId, slots }),
  movePlaylistTrack: (playlistId: number, slot: Slot, to: number) =>
    invoke<void>("move_playlist_track", { playlistId, slot, to }),
  search: (query: string) => invoke<SearchResults>("search_ytm", { query }),
  searchKind: (kind: "tracks" | "albums" | "artists" | "playlists", query: string, limit: number) =>
    invoke<SearchResults>("search_ytm_kind", { kind, query, limit }),
  findArtist: (name: string) => invoke<YtArtist | null>("find_artist", { name }),
  openCollection: (kind: CollectionKind, id: string) => invoke<Collection>("open_collection", { kind, id }),
  homeFeed: (force = false) => invoke<Feed>("home_feed", { force }),
  setContentLang: (lang: string) => invoke<boolean>("set_content_lang", { lang }),
  genres: () => invoke<Genre[]>("explore_genres"),
  genre: (id: string) => invoke<GenrePage>("explore_genre", { id }),
  radioTracks: (videoId: string) => invoke<YtTrack[]>("radio_tracks", { videoId }),
  appUpdateCheck: () => invoke<AppUpdate | null>("app_update_check"),
  appUpdateInstall: () => invoke<{ state: "restarting" | "prompted" | "permission" }>("app_update_install"),
  appUpdatePage: () => invoke<void>("app_update_page"),
  startupNotice: () => invoke<"restored" | "reset" | null>("startup_notice"),
  diagnostics: () => invoke<string>("diagnostics"),
  logError: (message: string) => invoke<void>("log_error", { message }),
  suggest: (query: string) => invoke<string[]>("search_suggest", { query }),
};

/** URL del proxy de audio en Rust (`stream://localhost/<id>` o `http://stream.localhost/<id>`). */
export const streamUrl = (videoId: string) => convertFileSrc(videoId, "stream");

/** Carátula servida por el proxy local (`cover://`): caché en disco y reintentos. */
export const coverSrc = (url: string | null | undefined): string =>
  url && url.startsWith("https://") ? convertFileSrc(url, "cover") : url || BLANK_IMG;

/** GIF transparente: un <img> sin portada no debe mostrar el icono de imagen rota. */
export const BLANK_IMG = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

export const errMessage = (e: unknown): string =>
  typeof e === "object" && e && "message" in e ? (e as AppError).message : String(e);

export const errKind = (e: unknown): string =>
  typeof e === "object" && e && "kind" in e ? (e as AppError).kind : "other";

/** Umbral por debajo del cual la coincidencia se marca como dudosa. */
export const LOW_CONFIDENCE = 0.75;

/** Pista de YouTube Music con la forma de `TrackRow` (id negativo = no está en la base de datos). */
let adhocId = 0;
/** La misma pista suelta con un id libre en esta sesión. */
export const adhocRow = (t: TrackRow): TrackRow => ({ ...t, id: --adhocId });
export const toTrackRow = (t: YtTrack, position: number): TrackRow => ({
  id: --adhocId,
  position,
  spotifyUri: "",
  title: t.title,
  artists: t.artists,
  album: t.album,
  durationMs: t.durationMs,
  explicit: false,
  coverUrl: t.coverUrl,
  videoId: t.videoId,
  matchScore: null,
});
