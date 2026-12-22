/**
 * Tipos de window.MuiskaAPI (versión 2) para autocompletado en tu editor.
 *
 * Uso: copia este archivo junto a tu tema y pon al principio de theme.js:
 *   /// <reference path="muiska-api.d.ts" />
 *
 * Documentación: https://github.com/Xarvx/muiska/blob/main/docs/temas/README.md
 */

declare namespace Muiska {
  type RepeatMode = "off" | "all" | "one";
  type SettingsPage = "appearance" | "playback" | "import" | "devices" | "downloads" | "backup" | "engine" | "about";
  type Section = "home" | "search" | "library" | "profile" | "settings" | `settings/${SettingsPage}` | "queue" | "lyrics" | "nowplaying";
  /** Una pista o su `ref`. Solo valen pistas que te dio la propia API. */
  type TrackLike = Track | string;

  interface Track {
    /** Identificador opaco para pasarlo a los controles. */
    readonly ref: string;
    /** Id en la biblioteca, o null si viene de una búsqueda. */
    readonly id: number | null;
    readonly title: string;
    readonly artist: string;
    readonly album: string | null;
    /** Segundos. */
    readonly duration: number;
    readonly durationMs: number;
    /** URL lista para <img src> o CSS. */
    readonly cover: string | null;
    readonly videoId: string | null;
    readonly explicit: boolean;
    readonly liked: boolean;
  }

  interface Playlist {
    readonly id: number;
    readonly name: string;
    readonly cover: string | null;
    readonly trackCount: number;
    readonly durationMs: number;
    /** true en la playlist «Me gusta». */
    readonly liked: boolean;
    readonly source: "local" | "spotify";
  }

  interface Album {
    readonly id: string;
    readonly name: string;
    readonly artist: string;
    readonly year: number | null;
    readonly cover: string | null;
  }

  interface Artist {
    readonly id: string;
    readonly name: string;
    readonly subscribers: number | null;
    readonly cover: string | null;
  }

  /** Playlist de YouTube Music (se abre con `library.onlinePlaylist`). */
  interface OnlinePlaylist {
    readonly id: string;
    readonly name: string;
    readonly owner: string | null;
    readonly trackCount: number | null;
    readonly cover: string | null;
  }

  /** Radio de Inicio: `library.mix(id)` da sus pistas. */
  interface Mix {
    readonly id: string;
    readonly name: string;
    readonly subtitle: string | null;
    readonly cover: string | null;
  }

  /** Estante de Inicio. Las listas que no le tocan vienen vacías. */
  interface Shelf {
    readonly key: string;
    readonly title: string;
    readonly subtitle: string | null;
    readonly tracks: readonly Track[];
    readonly albums: readonly Album[];
    readonly artists: readonly Artist[];
    readonly playlists: readonly OnlinePlaylist[];
    readonly mixes: readonly Mix[];
  }

  interface Collection {
    readonly kind: "album" | "artist" | "playlist";
    readonly id: string;
    readonly name: string;
    readonly subtitle: string | null;
    readonly cover: string | null;
    readonly tracks: readonly Track[];
    readonly albums: readonly Album[];
  }

  interface Genre {
    readonly id: string;
    readonly name: string;
    /** true si es un estado de ánimo o momento. */
    readonly isMood: boolean;
    readonly color: string | null;
  }

  interface Profile {
    readonly name: string;
    readonly plays: number;
    readonly msPlayed: number;
    readonly topArtists: readonly { readonly name: string; readonly plays: number; readonly cover: string | null }[];
    readonly topTracks: readonly { readonly track: Track; readonly plays: number }[];
    /** `playedAt`: segundos Unix. */
    readonly recent: readonly { readonly track: Track; readonly playedAt: number }[];
  }

  interface Download extends StreamInfo {
    readonly track: Track;
    readonly bytes: number;
  }

  /** Ajustes de Muiska que un tema puede leer y cambiar con `app.set`. */
  interface AppSettings {
    motion: "full" | "subtle" | "off";
    speed: "normal" | "fast";
    scheme: "system" | "dark" | "light";
    accent: "cover" | "custom";
    /** "#rrggbb" */
    accentColor: string;
    prefetch: boolean;
    autoplay: boolean;
    nowPanel: boolean;
    railCompact: boolean;
    upNext: "0" | "5" | "10" | "15";
    lang: "auto" | "es" | "en";
  }

  interface LyricLine {
    /** Segundo en que empieza la línea. */
    readonly time: number;
    readonly text: string;
  }

  interface Lyrics {
    readonly synced: boolean;
    readonly lines: readonly LyricLine[];
    readonly plain: string | null;
    readonly provider: string;
  }

  interface StreamInfo {
    /** p. ej. "OPUS", "AAC" */
    readonly codec: string | null;
    /** kbps */
    readonly bitrate: number | null;
  }

  interface ThemeColors {
    readonly scheme: "dark" | "light";
    readonly accent: string;
    readonly accentInk: string;
    /** Color dominante de la carátula actual (#rrggbb) o null. */
    readonly coverColor: string | null;
  }

  interface State {
    readonly currentTrack: Track | null;
    readonly isPlaying: boolean;
    readonly isLoading: boolean;
    readonly progress: number;
    readonly duration: number;
    readonly buffered: number;
    /** 0..1 */
    readonly volume: number;
    readonly shuffle: boolean;
    readonly repeat: RepeatMode;
    /** Hasta 1000 pistas alrededor de la actual. */
    readonly queue: readonly Track[];
    /** Posición real de queue[0] en la cola completa. */
    readonly queueOffset: number;
    /** Posición real de la pista actual (-1 si no hay). Dentro de `queue`: queueIndex - queueOffset. */
    readonly queueIndex: number;
    readonly context: { readonly name: string; readonly cover: string | null } | null;
    readonly playlists: readonly Playlist[];
    readonly lyrics: Lyrics | null;
    readonly stream: StreamInfo | null;
    readonly theme: ThemeColors;
    readonly platform: "desktop" | "android";
    readonly visible: boolean;
    /** PC: la ventana está a pantalla completa (Android: siempre false). */
    readonly fullscreen: boolean;
    /** Idioma de la interfaz de Muiska: "es", "en"… (también en `<html lang>`). */
    readonly locale: string;
    /** Ajustes → Apariencia → Animaciones (también en `<html data-motion>`). */
    readonly motion: "full" | "subtle" | "off";
    readonly settings: Readonly<AppSettings>;
    /** Versión de Muiska. */
    readonly appVersion: string;
  }

  type SettingValue = boolean | string | number;

  interface Events {
    ready: API;
    trackChange: { track: Track | null; index: number };
    timeUpdate: { progress: number; duration: number; buffered: number };
    playStateChange: { isPlaying: boolean; isLoading: boolean };
    queueChange: { queue: readonly Track[]; queueOffset: number; index: number };
    modeChange: { shuffle: boolean; repeat: RepeatMode };
    volumeChange: { volume: number };
    likeChange: { track: Track | null; liked: boolean };
    lyricsChange: Lyrics | null;
    streamInfo: StreamInfo | null;
    playlistUpdated: readonly Playlist[];
    themeChange: ThemeColors;
    settingsChange: Readonly<Record<string, SettingValue>>;
    visibilityChange: { visible: boolean };
    fullscreenChange: { fullscreen: boolean };
    /** El usuario cambió el idioma de Muiska. */
    localeChange: { locale: string };
    /** El usuario cambió el ajuste de animaciones. */
    motionChange: { motion: "full" | "subtle" | "off" };
    /** Cambió un ajuste de Muiska de los de `app.settings`. */
    appSettingsChange: Readonly<AppSettings>;
  }

  interface API {
    readonly version: 2;
    /** Instantánea inmutable; se reemplaza en cada cambio. */
    readonly state: State;
    /** Valores de las opciones de manifest.json → settings. */
    readonly settings: Readonly<Record<string, SettingValue>>;
    readonly theme: { readonly id: string; readonly name: string; readonly version: string; readonly kind: "css" | "player" | "app" };
    readonly isReady: boolean;
    /** Igual que `state.locale`. */
    readonly locale: string;
    /**
     * Traduce un texto del tema con `manifest.json → i18n` al idioma actual; sin traducción
     * lo devuelve tal cual. `vars` rellena huecos `{nombre}`.
     */
    t(text: string, vars?: Record<string, string | number>): string;
    /** Espera al primer estado. */
    ready(fn?: (api: API) => void): Promise<API>;
    /** Devuelve una función para dejar de escuchar. */
    on<K extends keyof Events>(event: K, fn: (data: Events[K]) => void): () => void;
    off<K extends keyof Events>(event: K, fn: (data: Events[K]) => void): void;
    once<K extends keyof Events>(event: K, fn: (data: Events[K]) => void): () => void;

    readonly controls: {
      play(): Promise<void>;
      pause(): Promise<void>;
      toggle(): Promise<void>;
      next(): Promise<void>;
      prev(): Promise<void>;
      seek(seconds: number): Promise<void>;
      setVolume(volume: number): Promise<void>;
      setShuffle(on: boolean): Promise<void>;
      toggleShuffle(): Promise<void>;
      setRepeat(mode: RepeatMode): Promise<void>;
      cycleRepeat(): Promise<void>;
      /** Posición real en la cola (ver queueOffset). */
      playQueueIndex(index: number): Promise<void>;
      playTrack(track: TrackLike): Promise<void>;
      playTracks(tracks: readonly TrackLike[], index?: number, name?: string): Promise<void>;
      loadPlaylist(playlistId: number, index?: number): Promise<void>;
      playNext(track: TrackLike): Promise<void>;
      enqueue(track: TrackLike): Promise<void>;
      removeFromQueue(index: number): Promise<void>;
      /** Sin argumentos alterna la pista actual. Devuelve el estado final. */
      like(on?: boolean, track?: TrackLike): Promise<boolean>;
    };

    readonly library: {
      playlists(): Promise<Playlist[]>;
      playlist(id: number): Promise<{ playlist: Playlist; tracks: Track[] }>;
      search(query: string): Promise<{ tracks: Track[]; albums: Album[]; artists: Artist[]; playlists: OnlinePlaylist[] }>;
      lyrics(track?: TrackLike): Promise<Lyrics | null>;
      /** Recomendaciones de Inicio; `true` pide unas nuevas. */
      home(refresh?: boolean): Promise<Shelf[]>;
      suggest(query: string): Promise<string[]>;
      genres(): Promise<Genre[]>;
      genre(id: string): Promise<{ id: string; name: string; sections: { name: string; playlists: OnlinePlaylist[] }[] }>;
      album(id: string): Promise<Collection>;
      artist(id: string): Promise<Collection>;
      onlinePlaylist(id: string): Promise<Collection>;
      radio(track: TrackLike): Promise<{ tracks: Track[] }>;
      mix(id: string): Promise<{ tracks: Track[] }>;
      findArtist(name: string): Promise<Artist | null>;
      /** Escuchas de los últimos `days` días (30 por defecto; 0 = todo). */
      profile(days?: number): Promise<Profile>;
      createPlaylist(name: string): Promise<Playlist>;
      renamePlaylist(id: number, name: string): Promise<void>;
      /** Muiska pide confirmación. Devuelve si se borró. */
      deletePlaylist(id: number): Promise<boolean>;
      addToPlaylist(id: number, tracks: TrackLike | readonly TrackLike[]): Promise<void>;
      removeFromPlaylist(id: number, index: number): Promise<void>;
      moveInPlaylist(id: number, from: number, to: number): Promise<void>;
      importSpotify(url: string): Promise<Playlist>;
      resyncPlaylist(id: number): Promise<{ added: number; removed: number }>;
    };

    readonly downloads: {
      list(): Promise<Download[]>;
      add(tracks: TrackLike | readonly TrackLike[]): Promise<void>;
      /** Muiska pide confirmación. Devuelve si se borraron. */
      remove(tracks: TrackLike | readonly TrackLike[]): Promise<boolean>;
    };

    readonly app: {
      /** Igual que `state.settings`. */
      readonly settings: Readonly<AppSettings>;
      set<K extends keyof AppSettings>(key: K, value: AppSettings[K]): Promise<void>;
    };

    readonly ui: {
      close(): Promise<void>;
      openNative(section?: Section): Promise<void>;
      /** Temas `app`: «Atrás» y Esc. Devuelve `false` si no había nada que cerrar. */
      onBack(fn: () => boolean | void): () => void;
      confirm(text: string, ok?: string): Promise<boolean>;
      prompt(text: string, placeholder?: string): Promise<string | null>;
      /** Cambia en vivo los tokens CSS de la interfaz de Muiska; `null` los quita. */
      setTokens(tokens: Record<string, string> | null): Promise<void>;
      toast(text: string): Promise<void>;
      toggleFullscreen(): Promise<void>;
      enterFullscreen(): Promise<void>;
      exitFullscreen(): Promise<void>;
      /** Igual que `state.fullscreen`. */
      readonly isFullscreen: boolean;
    };

    /** JSON propio del tema, máx. 64 KB. */
    readonly storage: {
      get<T = unknown>(key: string, fallback?: T): T;
      set(key: string, value: unknown): Promise<void>;
      remove(key: string): Promise<void>;
      keys(): string[];
    };

    readonly util: {
      formatTime(seconds: number): string;
      lineAt(lines: readonly LyricLine[], seconds: number): number;
      mix(colorA: string, colorB: string, k: number): string;
    };
  }
}

interface Window {
  readonly MuiskaAPI: Muiska.API;
}
declare const MuiskaAPI: Muiska.API;
