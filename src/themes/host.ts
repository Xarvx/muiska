// Anfitrión de un tema HTML: crea el iframe aislado y hace de único puente entre el tema y
// la app. El tema corre en `<iframe sandbox="allow-scripts">` servido por `theme://` (origen
// opaco, CSP sin red); aquí se valida cada petición que llega por el MessagePort y solo se
// ejecuta lo que figura en `METHODS`. Nada de la app (DOM, Tauri, localStorage) sale de aquí
// salvo los datos del reproductor que se envían explícitamente.

import { adhocRow, api, coverSrc, toTrackRow, type Collection, type CollectionKind, type Play, type PlaylistSummary, type Shelf, type TrackRow, type YtAlbum, type YtArtist, type YtPlaylist } from "../api";
import { parseLrc } from "../lyrics";
import { IS_ANDROID } from "../native-audio";
import { lang, onLang, t as tr } from "../i18n";
import { onSettings, setSetting, settings as appSettings, type Settings } from "../settings";
import type { Player, QueueContext } from "../player";
import { THEME_TOKENS, onTheme, themeState } from "../theme";
import { settingsCss, themeUrl, type Manifest } from "./api";

/** Lo que la app presta al anfitrión (main.ts). */
export interface HostDeps {
  player: Player;
  playlists(): PlaylistSummary[];
  isLiked(t: TrackRow): boolean;
  toggleLike(t: TrackRow): Promise<void>;
  close(): void;
  openNative(section: string): void;
  toast(text: string): void;
  toggleFullscreen(): void;
  /** Escritorio: poner o quitar la pantalla completa de la ventana. */
  setFullscreen(on: boolean): void;
  /** Escritorio: ¿la ventana está a pantalla completa? (Android: siempre false). */
  isFullscreen(): Promise<boolean>;
  key(k: KeyMsg): void;
  /** «Atrás» que nadie usó: salir de la app (Android) o de la vista (escritorio). */
  leave(): void;
  /** Tokens que el tema cambia en vivo en la interfaz de Muiska. */
  setTokens(tokens: Record<string, unknown> | null): void;
  /** Acciones sobre la biblioteca, con el repintado de la interfaz incluido. */
  library: LibraryDeps;
  profileName(): string;
  appVersion(): string;
  /** Diálogo de Muiska. `null` = cancelado. */
  ask(o: { title: string; text?: string; ok: string; danger?: boolean; input?: string }): Promise<string | null>;
}

export interface LibraryDeps {
  create(name: string): Promise<PlaylistSummary>;
  rename(id: number, name: string): Promise<void>;
  remove(id: number): Promise<void>;
  add(id: number, rows: TrackRow[]): Promise<void>;
  removeAt(id: number, index: number): Promise<void>;
  move(id: number, from: number, to: number): Promise<void>;
  importSpotify(url: string): Promise<PlaylistSummary>;
  resync(id: number): Promise<{ added: number; removed: number }>;
  download(rows: TrackRow[]): Promise<void>;
  deleteDownloads(videoIds: string[]): Promise<void>;
}

export interface KeyMsg {
  key: string;
  code: string;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
}

export interface LogEntry {
  level: "log" | "info" | "warn" | "error";
  text: string;
  at: number;
}

/** Pista tal como la ve un tema. `ref` es opaco: sirve para pedir que suene. */
export interface ThemeTrack {
  ref: string;
  id: number | null;
  title: string;
  artist: string;
  album: string | null;
  durationMs: number;
  duration: number;
  cover: string | null;
  videoId: string | null;
  explicit: boolean;
  liked: boolean;
}

const SETTINGS_PAGES = ["appearance", "playback", "import", "devices", "downloads", "backup", "engine", "about"];
const NATIVE_SECTIONS = ["home", "search", "library", "profile", "settings", ...SETTINGS_PAGES.map((p) => `settings/${p}`), "queue", "lyrics", "nowplaying"];

/** Ajustes de Muiska que un tema puede cambiar, con los valores que admite cada uno. */
const APP_SETTINGS: { [K in keyof Settings]?: (v: unknown) => boolean } = {
  motion: (v) => ["full", "subtle", "off"].includes(v as string),
  speed: (v) => ["normal", "fast"].includes(v as string),
  scheme: (v) => ["system", "dark", "light"].includes(v as string),
  accent: (v) => ["cover", "custom"].includes(v as string),
  accentColor: (v) => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v),
  prefetch: (v) => typeof v === "boolean",
  autoplay: (v) => typeof v === "boolean",
  nowPanel: (v) => typeof v === "boolean",
  railCompact: (v) => typeof v === "boolean",
  upNext: (v) => ["0", "5", "10", "15"].includes(v as string),
  lang: (v) => ["auto", "es", "en"].includes(v as string),
};
const publicSettings = () => Object.fromEntries(Object.keys(APP_SETTINGS).map((k) => [k, appSettings[k as keyof Settings]]));
const STORAGE_MAX = 64 * 1024;
const TIME_EVERY = 250;
const QUEUE_MAX = 1000;
const REFS_MAX = 5000;

// Referencias opacas compartidas por todos los anfitriones (sobreviven a recargas del tema).
const refOf = new WeakMap<TrackRow, string>();
const byRef = new Map<string, TrackRow>();
let refSeq = 0;
function ref(t: TrackRow): string {
  let r = refOf.get(t);
  if (!r) {
    r = `t${(++refSeq).toString(36)}`;
    refOf.set(t, r);
  }
  byRef.delete(r);
  byRef.set(r, t);
  if (byRef.size > REFS_MAX) byRef.delete(byRef.keys().next().value!);
  return r;
}

const num = (v: unknown, name: string): number => {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`«${name}» debe ser un número`);
  return v;
};
const int = (v: unknown, name: string) => Math.trunc(num(v, name));

/** Márgenes seguros (notch, barra de estado, gestos). `env(safe-area-inset-*)` vale 0 dentro de
 *  un iframe, así que se miden aquí y se pasan al tema como `--muiska-safe-*`. */
let probe: HTMLElement | null = null;
function safeArea(): Record<string, string> {
  if (!probe) {
    probe = document.createElement("div");
    probe.setAttribute("aria-hidden", "true");
    probe.style.cssText =
      "position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none;" +
      "padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
    document.documentElement.append(probe);
  }
  const cs = getComputedStyle(probe);
  return {
    "--muiska-safe-top": cs.paddingTop || "0px",
    "--muiska-safe-right": cs.paddingRight || "0px",
    "--muiska-safe-bottom": cs.paddingBottom || "0px",
    "--muiska-safe-left": cs.paddingLeft || "0px",
  };
}

const albumOf = (a: YtAlbum) => ({ id: a.id, name: a.name, artist: a.artists, year: a.year, cover: a.coverUrl ? coverSrc(a.coverUrl) : null });
const artistOf = (a: YtArtist) => ({ id: a.id, name: a.name, subscribers: a.subscribers, cover: a.avatarUrl ? coverSrc(a.avatarUrl) : null });
const onlineOf = (p: YtPlaylist) => ({ id: p.id, name: p.name, owner: p.owner, trackCount: p.trackCount, cover: p.coverUrl ? coverSrc(p.coverUrl) : null });

/** Códec y bitrate para la API. Algunos motores dan bps y otros kbps: siempre sale en kbps. */
function streamOf(s: { codec: string | null; bitrate: number | null } | null) {
  if (!s) return null;
  const b = typeof s.bitrate === "number" && s.bitrate > 0 ? s.bitrate : null;
  return { codec: s.codec, bitrate: b === null ? null : Math.round(b > 5000 ? b / 1000 : b) };
}

export class ThemeHost {
  readonly iframe: HTMLIFrameElement;
  private port: MessagePort | null = null;
  private offs: (() => void)[] = [];
  private visible = true;
  private lastTime = 0;
  private timeTimer = 0;
  private lyricsKey = "";
  private lyrics: unknown = null;
  private stream: { codec: string | null; bitrate: number | null } | null;
  private storage: Record<string, unknown>;
  private toastAt = 0;
  private destroyed = false;
  readonly logs: LogEntry[] = [];
  onLog: ((e: LogEntry) => void) | null = null;

  constructor(
    private container: HTMLElement,
    private deps: HostDeps,
    readonly manifest: Manifest,
    /** Carpeta servida (el id del tema o la de vista previa). */
    private folder: string,
    private settings: Record<string, unknown>,
  ) {
    this.storage = this.loadStorage();
    this.stream = streamOf(deps.player.streamInfo);
    const f = document.createElement("iframe");
    // Sin allow-same-origin: origen opaco (sin acceso al padre, cookies ni almacenamiento).
    f.setAttribute("sandbox", "allow-scripts");
    f.setAttribute("referrerpolicy", "no-referrer");
    f.setAttribute("allow", "");
    f.setAttribute("title", `Tema: ${manifest.name}`);
    f.className = "theme-frame";
    this.iframe = f;
    window.addEventListener("message", this.onWindowMessage);
    f.src = themeUrl(folder, manifest.entry || "index.html");
    container.append(f);
    this.subscribe();
  }

  // ---------- Conexión ----------
  private onWindowMessage = (e: MessageEvent) => {
    if (e.source !== this.iframe.contentWindow) return;
    const d = e.data as { muiska?: string } | null;
    if (!d || d.muiska !== "hello") return;
    // Cada carga de la página (o recarga del tema) pide su propio canal.
    this.port?.close();
    this.wantsBack = false;
    const ch = new MessageChannel();
    this.port = ch.port1;
    this.port.onmessage = (m) => void this.onPortMessage(m.data);
    // El iframe tiene origen opaco («null»): solo se puede usar «*». El canal va al
    // contentWindow concreto y la CSP de la app (frame-src) impide que navegue a otro sitio.
    this.iframe.contentWindow!.postMessage({ muiska: "connect" }, "*", [ch.port2]);
    this.post({
      t: "init",
      state: this.fullState(),
      settings: this.settings,
      theme: { id: this.manifest.id, name: this.manifest.name, version: this.manifest.version, kind: this.manifest.kind },
      i18n: this.manifest.i18n ?? {},
      storage: this.storage,
      css: this.cssVars(),
    });
  };

  private post(msg: unknown) {
    try {
      this.port?.postMessage(msg);
    } catch {
      /* datos no clonables: no debería pasar */
    }
  }

  private patch(patch: Record<string, unknown>, events: [string, unknown][] = []) {
    this.post({ t: "state", patch, events });
  }

  private async onPortMessage(m: { t?: string; id?: number; method?: string; args?: unknown[]; level?: string; text?: string } & Partial<KeyMsg>) {
    if (!m || typeof m !== "object") return;
    if (m.t === "log") {
      const level = (["log", "info", "warn", "error"].includes(m.level ?? "") ? m.level : "log") as LogEntry["level"];
      const entry = { level, text: String(m.text ?? "").slice(0, 2000), at: Date.now() };
      this.logs.push(entry);
      if (this.logs.length > 200) this.logs.shift();
      this.onLog?.(entry);
      return;
    }
    if (m.t === "key") {
      this.deps.key({ key: String(m.key), code: String(m.code), ctrl: !!m.ctrl, shift: !!m.shift, alt: !!m.alt, meta: !!m.meta });
      return;
    }
    if (m.t !== "call" || typeof m.id !== "number" || typeof m.method !== "string") return;
    const fn = Object.prototype.hasOwnProperty.call(this.methods, m.method) ? this.methods[m.method] : undefined;
    try {
      if (!fn) throw new Error(`MuiskaAPI: «${m.method}» ${tr("no existe")}`);
      const value = await fn(...(Array.isArray(m.args) ? m.args.slice(0, 8) : []));
      this.post({ t: "result", id: m.id, ok: true, value: value ?? null });
    } catch (e) {
      this.post({ t: "result", id: m.id, ok: false, error: tr(e instanceof Error ? e.message : String(e)) });
    }
  }

  // ---------- Lo que el tema puede pedir ----------
  private get player() {
    return this.deps.player;
  }

  private resolve(r: unknown): TrackRow {
    const t = typeof r === "string" ? byRef.get(r) : undefined;
    if (!t) throw new Error("Pista desconocida: usa el `ref` de una pista que te dio MuiskaAPI");
    return t;
  }

  private methods: Record<string, (...a: unknown[]) => unknown> = {
    play: () => this.player.play(),
    pause: () => this.player.pause(),
    toggle: () => this.player.toggle(),
    next: () => void this.player.next(),
    prev: () => void this.player.prev(),
    seek: (s) => this.player.seek(Math.max(0, num(s, "seconds"))),
    setVolume: (v) => this.player.setVolume(num(v, "volume")),
    setShuffle: (on) => this.player.setShuffle(!!on),
    setRepeat: (mode) => {
      if (mode !== "off" && mode !== "all" && mode !== "one") throw new Error("repeat: usa \"off\", \"all\" u \"one\"");
      for (let i = 0; i < 3 && this.player.repeat !== mode; i++) this.player.cycleRepeat();
    },
    cycleRepeat: () => this.player.cycleRepeat(),
    playQueueIndex: (i) => {
      const n = int(i, "index");
      if (n < 0 || n >= this.player.queueList.length) throw new Error("Índice fuera de la cola");
      void this.player.playIndex(n);
    },
    playTracks: (refs, index, name) => {
      if (!Array.isArray(refs) || !refs.length) throw new Error("playTracks: lista vacía");
      const rows = refs.slice(0, 2000).map((r) => this.resolve(r));
      const i = Math.min(rows.length - 1, Math.max(0, index === undefined ? 0 : int(index, "index")));
      const ctx: QueueContext = { key: "theme", name: String(name || this.manifest.name).slice(0, 80), coverUrl: rows[i].coverUrl };
      void this.player.playQueue(rows, i, ctx);
    },
    loadPlaylist: async (id, index) => {
      const pid = int(id, "playlistId");
      const pl = this.deps.playlists().find((p) => p.id === pid);
      if (!pl) throw new Error("Esa playlist no existe");
      const rows = await api.playlistTracks(pid);
      if (!rows.length) throw new Error("La playlist está vacía");
      const i = Math.min(rows.length - 1, Math.max(0, index === undefined ? 0 : int(index, "index")));
      await this.player.playQueue(rows, i, { key: `pl:${pid}`, name: pl.name, coverUrl: pl.coverUrl });
    },
    playNext: (r) => void this.player.playNext(this.resolve(r)),
    enqueue: (r) => void this.player.enqueue(this.resolve(r)),
    removeFromQueue: (i) => this.player.removeFromQueue(int(i, "index")),
    like: async (on, r) => {
      const t = r ? this.resolve(r) : this.player.current;
      if (!t) throw new Error("No hay pista");
      const now = this.deps.isLiked(t);
      if (on === null || on === undefined || !!on !== now) await this.deps.toggleLike(t);
      return this.deps.isLiked(t);
    },
    "library.playlists": () => this.deps.playlists().map((p) => this.playlist(p)),
    "library.playlist": async (id) => {
      const pid = int(id, "playlistId");
      const pl = this.deps.playlists().find((p) => p.id === pid);
      if (!pl) throw new Error("Esa playlist no existe");
      const rows = await api.playlistTracks(pid);
      return { playlist: this.playlist(pl), tracks: rows.map((t) => this.track(t, pl.coverUrl)) };
    },
    "library.search": async (q) => {
      const query = String(q ?? "").trim().slice(0, 200);
      if (!query) return { tracks: [] };
      const res = await api.search(query);
      return {
        tracks: res.tracks.map((t, i) => this.track(toTrackRow(t, i))),
        albums: res.albums.map(albumOf),
        artists: res.artists.map(artistOf),
        playlists: res.playlists.map(onlineOf),
      };
    },
    "library.suggest": (q) => {
      const query = String(q ?? "").trim().slice(0, 200);
      return query ? api.suggest(query) : [];
    },
    "library.home": async (force) => (await api.homeFeed(!!force)).shelves.map((s) => this.shelf(s)),
    "library.genres": () => api.genres(),
    "library.genre": async (id) => {
      const g = await api.genre(this.id(id));
      return { id: g.id, name: g.name, sections: g.sections.map((s) => ({ name: s.name, playlists: s.playlists.map(onlineOf) })) };
    },
    "library.collection": async (kind, id) => this.collection(await api.openCollection(kind as CollectionKind, this.id(id))),
    "library.radio": async (r) => {
      const row = this.resolve(r);
      // Sin vídeo conocido todavía (pistas importadas): se resuelve primero (`true`: no va a sonar).
      const videoId = row.videoId ?? (await api.prepareTrack(row.id, true)).videoId;
      return { tracks: (await api.radioTracks(videoId)).map((t, i) => this.track(toTrackRow(t, i))) };
    },
    "library.mix": async (id) => ({ tracks: (await api.radioTracks(this.id(id))).map((t, i) => this.track(toTrackRow(t, i))) }),
    "library.findArtist": async (name) => {
      const a = await api.findArtist(String(name ?? "").trim().slice(0, 200));
      return a ? artistOf(a) : null;
    },
    "library.profile": async (days) => {
      const d = Math.max(0, int(days, "days"));
      const p = await api.profileSummary(d ? Math.floor(Date.now() / 1000) - d * 86400 : 0);
      const play = (x: Play) => this.track(this.playRow(x));
      return {
        name: this.deps.profileName(),
        plays: p.plays,
        msPlayed: p.msPlayed,
        topArtists: p.topArtists.map((a) => ({ name: a.name, plays: a.plays, cover: a.coverUrl ? coverSrc(a.coverUrl) : null })),
        topTracks: p.topTracks.map((x) => ({ track: play(x), plays: x.plays })),
        recent: p.recent.map((x) => ({ track: play(x), playedAt: x.playedAt })),
      };
    },
    "library.createPlaylist": async (name) => this.playlist(await this.deps.library.create(this.text(name, "name"))),
    "library.renamePlaylist": (id, name) => this.deps.library.rename(this.own(id).id, this.text(name, "name")),
    "library.deletePlaylist": async (id) => {
      const p = this.anyPlaylist(id);
      if (p.sourceId === "liked") throw new Error("«Me gusta» no se puede borrar");
      const ok = await this.deps.ask({ title: tr("¿Eliminar «{0}»?", { 0: p.name }), text: "La pide el tema activo. No se puede deshacer.", ok: "Eliminar", danger: true });
      if (ok === null) return false;
      await this.deps.library.remove(p.id);
      return true;
    },
    "library.addToPlaylist": (id, refs) => this.deps.library.add(this.own(id, true).id, this.rows(refs)),
    "library.removeFromPlaylist": (id, i) => this.deps.library.removeAt(this.own(id, true).id, this.index(i)),
    "library.moveInPlaylist": (id, from, to) => this.deps.library.move(this.own(id, true).id, this.index(from), this.index(to)),
    "library.importSpotify": async (url) => this.playlist(await this.deps.library.importSpotify(this.text(url, "url", 300))),
    "library.resyncPlaylist": (id) => {
      const p = this.anyPlaylist(id);
      if (p.source !== "spotify") throw new Error("Solo se sincronizan las playlists de Spotify");
      return this.deps.library.resync(p.id);
    },
    "downloads.list": async () =>
      (await api.listDownloads()).map((d) => ({
        track: this.track(
          this.downloadRow(d.videoId, () => ({ videoId: d.videoId, title: d.title ?? d.videoId, artists: d.artists ?? "", album: null, durationMs: d.durationMs ?? 0, coverUrl: d.coverUrl ?? `https://i.ytimg.com/vi/${d.videoId}/mqdefault.jpg` })),
        ),
        bytes: d.bytes,
        ...streamOf(d),
      })),
    "downloads.add": (refs) => this.deps.library.download(this.rows(refs)),
    "downloads.remove": async (refs) => {
      const ids = this.rows(refs).map((r) => r.videoId).filter((v): v is string => !!v);
      if (!ids.length) return false;
      const ok = await this.deps.ask({ title: "¿Borrar descargas?", text: tr("La pide el tema activo. Canciones: {0}.", { 0: ids.length }), ok: "Borrar", danger: true });
      if (ok === null) return false;
      await this.deps.library.deleteDownloads(ids);
      return true;
    },
    "app.set": (key, value) => {
      const k = String(key) as keyof Settings;
      const check = Object.prototype.hasOwnProperty.call(APP_SETTINGS, k) ? APP_SETTINGS[k] : undefined;
      if (!check) throw new Error(tr("Un tema no puede cambiar «{0}»", { 0: String(key).slice(0, 40) }));
      if (!check(value)) throw new Error(tr("Valor no válido para «{0}»", { 0: k }));
      setSetting(k, value as never);
    },
    "ui.handlesBack": (on) => void (this.wantsBack = !!on),
    /** Ningún `onBack` lo usó: lo mismo que haría Muiska sin él. */
    "ui.leave": () => this.deps.leave(),
    "ui.setTokens": (tokens) => this.deps.setTokens(tokens && typeof tokens === "object" ? (tokens as Record<string, unknown>) : null),
    "ui.confirm": async (text, ok) => (await this.dialog({ title: this.text(text, "text", 200), ok: String(ok || "Aceptar").slice(0, 30) })) !== null,
    "ui.prompt": (text, placeholder) => this.dialog({ title: this.text(text, "text", 200), ok: "Aceptar", input: String(placeholder ?? "").slice(0, 80) }),
    "library.lyrics": async (r) => {
      const t = r ? this.resolve(r) : this.player.current;
      return t ? this.fetchLyrics(t) : null;
    },
    "ui.close": () => this.deps.close(),
    "ui.openNative": (section) => {
      const s = String(section ?? "home");
      if (!NATIVE_SECTIONS.includes(s)) throw new Error(tr("Sección desconocida. Usa: {0}", { 0: NATIVE_SECTIONS.join(", ") }));
      this.deps.openNative(s);
    },
    "ui.toast": (text) => {
      const now = Date.now();
      if (now - this.toastAt < 1500) throw new Error("Demasiados avisos seguidos");
      this.toastAt = now;
      this.deps.toast(String(text ?? "").slice(0, 140));
    },
    "ui.toggleFullscreen": () => this.deps.toggleFullscreen(),
    "ui.setFullscreen": (on) => this.deps.setFullscreen(Boolean(on)),
    "storage.set": (k, v) => {
      const key = String(k).slice(0, 100);
      const next = { ...this.storage, [key]: v };
      const raw = JSON.stringify(next);
      if (raw.length > STORAGE_MAX) throw new Error("storage: se superan los 64 KB del tema");
      this.storage = next;
      localStorage.setItem(this.storageKey, raw);
    },
    "storage.remove": (k) => {
      delete this.storage[String(k)];
      localStorage.setItem(this.storageKey, JSON.stringify(this.storage));
    },
  };

  // ---------- Validación ----------
  private wantsBack = false;
  private asking = false;

  /** Un solo diálogo a la vez: un tema no puede taparlo todo con preguntas. */
  private async dialog(o: { title: string; ok: string; input?: string }) {
    if (this.asking) throw new Error("Ya hay un diálogo abierto");
    this.asking = true;
    try {
      return await this.deps.ask(o);
    } finally {
      this.asking = false;
    }
  }

  private text(v: unknown, name: string, max = 100): string {
    const s = String(v ?? "").trim().slice(0, max);
    if (!s) throw new Error(tr("«{0}» está vacío", { 0: name }));
    return s;
  }

  private id(v: unknown): string {
    const s = String(v ?? "");
    if (!/^[\w-]{1,200}$/.test(s)) throw new Error("Identificador no válido");
    return s;
  }

  private index(v: unknown): number {
    const n = int(v, "index");
    if (n < 0) throw new Error("Índice no válido");
    return n;
  }

  private rows(v: unknown): TrackRow[] {
    if (!Array.isArray(v) || !v.length) throw new Error("Falta la lista de pistas");
    return v.slice(0, 2000).map((r) => this.resolve(r));
  }

  private anyPlaylist(id: unknown): PlaylistSummary {
    const pid = int(id, "playlistId");
    const p = this.deps.playlists().find((x) => x.id === pid);
    if (!p) throw new Error("Esa playlist no existe");
    return p;
  }

  /** Playlist propia (editable). */
  private own(id: unknown, likedToo = false): PlaylistSummary {
    const p = this.anyPlaylist(id);
    if (p.source !== "local" || (!likedToo && p.sourceId === "liked")) throw new Error("Solo se pueden editar tus propias playlists");
    return p;
  }

  // ---------- Conversión de datos ----------
  private known = new Map<string, TrackRow>();
  /** Misma pista → mismo `ref` entre llamadas. */
  private downloadRow(key: string, make: () => Parameters<typeof toTrackRow>[0]): TrackRow {
    let r = this.known.get(key);
    if (!r) this.known.set(key, (r = toTrackRow(make(), 0)));
    return r;
  }

  private playRow(p: Play): TrackRow {
    const key = p.videoId ?? `${p.trackId}|${p.title}|${p.artists}`;
    let r = this.known.get(key);
    if (!r) {
      const base = { id: 0, position: 0, spotifyUri: "", title: p.title, artists: p.artists, album: p.album, durationMs: p.durationMs, explicit: false, coverUrl: p.coverUrl, videoId: p.videoId, matchScore: null };
      r = p.trackId ? { ...base, id: p.trackId } : adhocRow(base);
      this.known.set(key, r);
    }
    return r;
  }

  private shelf(s: Shelf) {
    return {
      key: s.key,
      title: tr(s.title),
      subtitle: s.subtitle ? tr(s.subtitle) : null,
      tracks: (s.tracks ?? []).map((t, i) => this.track(toTrackRow(t, i))),
      albums: (s.albums ?? []).map(albumOf),
      artists: (s.artists ?? []).map(artistOf),
      playlists: (s.playlists ?? []).map(onlineOf),
      // Un mix es una radio: `library.mix(id)` da sus pistas.
      mixes: (s.mixes ?? []).map((m) => ({ id: m.videoId, name: tr(m.name), subtitle: m.subtitle, cover: m.coverUrl ? coverSrc(m.coverUrl) : null })),
    };
  }

  private collection(c: Collection) {
    return {
      kind: c.kind,
      id: c.id,
      name: c.name,
      subtitle: c.subtitle,
      cover: c.coverUrl ? coverSrc(c.coverUrl) : null,
      tracks: c.tracks.map((t, i) => this.track(toTrackRow(t, i), c.coverUrl)),
      albums: c.albums.map(albumOf),
    };
  }

  private track(t: TrackRow, fallbackCover: string | null = null): ThemeTrack {
    const cover = t.coverUrl ?? fallbackCover;
    return {
      ref: ref(t),
      id: t.id > 0 ? t.id : null,
      title: t.title,
      artist: t.artists,
      album: t.album,
      durationMs: t.durationMs,
      duration: t.durationMs / 1000,
      cover: cover ? coverSrc(cover) : null,
      videoId: t.videoId,
      explicit: t.explicit,
      liked: this.deps.isLiked(t),
    };
  }

  private playlist(p: PlaylistSummary) {
    return {
      id: p.id,
      // «Me gusta» es de Muiska: su nombre va en el idioma de la interfaz.
      name: p.sourceId === "liked" ? tr("Me gusta") : p.name,
      cover: p.coverUrl ? coverSrc(p.coverUrl) : null,
      trackCount: p.trackCount,
      durationMs: p.durationMs,
      liked: p.sourceId === "liked",
      source: p.source,
    };
  }

  private current() {
    const t = this.player.current;
    return t ? this.track(t, this.player.queueContext?.coverUrl ?? null) : null;
  }

  private queue() {
    const q = this.player.queueList;
    const idx = this.player.currentIndex;
    // Colas enormes: se manda una ventana alrededor de la pista actual.
    const start = q.length > QUEUE_MAX ? Math.max(0, Math.min(idx - 100, q.length - QUEUE_MAX)) : 0;
    const ctxCover = this.player.queueContext?.coverUrl ?? null;
    return { queue: q.slice(start, start + QUEUE_MAX).map((t) => this.track(t, ctxCover)), queueOffset: start };
  }

  private context() {
    const c = this.player.queueContext;
    // Los orígenes propios («Para ti», «Cola»…) se guardan en español; el reproductor base los
    // traduce al pintarlos y el tema debe recibirlos igual.
    return c ? { name: tr(c.name), cover: c.coverUrl ? coverSrc(c.coverUrl) : null } : null;
  }

  private themeInfo() {
    const s = themeState();
    return { scheme: s.scheme, accent: s.accent, accentInk: s.accentInk, coverColor: s.cover };
  }

  private fullState() {
    const p = this.player;
    const { queue, queueOffset } = this.queue();
    return {
      currentTrack: this.current(),
      isPlaying: p.isPlaying,
      isLoading: false,
      progress: p.position,
      duration: (p.current?.durationMs ?? 0) / 1000,
      buffered: 0,
      volume: p.volume,
      shuffle: p.shuffle,
      repeat: p.repeat,
      queue,
      queueOffset,
      queueIndex: p.currentIndex,
      context: this.context(),
      playlists: this.deps.playlists().map((pl) => this.playlist(pl)),
      lyrics: this.lyrics,
      stream: this.stream,
      theme: this.themeInfo(),
      platform: IS_ANDROID ? "android" : "desktop",
      visible: this.visible,
      locale: lang(),
      motion: appSettings.motion,
      fullscreen: this.fullscreen,
      settings: publicSettings(),
      appVersion: this.deps.appVersion(),
    };
  }

  /** Tokens de la app y opciones del tema como variables CSS dentro del tema. */
  private cssVars(): Record<string, string> {
    const cs = getComputedStyle(document.documentElement);
    const out: Record<string, string> = {};
    for (const k of [...THEME_TOKENS, "--font-display", "--font-mono", "--ease"]) out[k] = cs.getPropertyValue(k).trim();
    const s = themeState();
    out["--muiska-accent"] = s.accent;
    out["--muiska-accent-ink"] = s.accentInk;
    out["--muiska-cover-color"] = s.cover ?? s.accent;
    return { ...out, ...safeArea(), ...settingsCss(this.manifest.settings, this.settings) };
  }

  // ---------- Suscripción al reproductor ----------
  private subscribe() {
    const p = this.player;
    this.offs.push(
      p.on("trackChange", ({ track, index }) => {
        const cur = this.current();
        // Con colas enormes la ventana se mueve con la pista actual: se reenvía con ella.
        const big = p.queueList.length > QUEUE_MAX;
        const duration = (track?.durationMs ?? 0) / 1000;
        this.patch({ currentTrack: cur, queueIndex: index, ...(big ? this.queue() : {}), context: this.context(), progress: 0, duration, lyrics: null, stream: null }, [
          ["trackChange", { track: cur, index }],
        ]);
        this.lyrics = null;
        this.stream = null;
        if (track) void this.loadLyrics(track);
      }),
      p.on("timeUpdate", ({ currentTime, duration, buffered }) => {
        if (!this.visible || document.hidden) return; // al volver a verse recibe la posición
        const now = performance.now();
        const send = () => {
          this.lastTime = performance.now();
          const d = { progress: currentTime, duration, buffered };
          this.patch(d, [["timeUpdate", d]]);
        };
        window.clearTimeout(this.timeTimer);
        if (now - this.lastTime >= TIME_EVERY) send();
        else this.timeTimer = window.setTimeout(send, TIME_EVERY - (now - this.lastTime));
      }),
      p.on("playStateChange", ({ isPlaying, isLoading }) => {
        this.patch({ isPlaying, isLoading }, [["playStateChange", { isPlaying, isLoading }]]);
      }),
      p.on("queueChange", ({ index }) => {
        const q = this.queue();
        this.patch({ ...q, queueIndex: index }, [["queueChange", { ...q, index }]]);
      }),
      p.on("modeChange", ({ shuffle, repeat }) => this.patch({ shuffle, repeat }, [["modeChange", { shuffle, repeat }]])),
      p.on("volumeChange", (v) => this.patch(v, [["volumeChange", v]])),
      p.on("streamInfo", (s) => {
        // Algunos motores dan bps y otros kbps: a la API siempre llega en kbps.
        this.stream = streamOf(s);
        this.patch({ stream: this.stream }, [["streamInfo", this.stream]]);
      }),
    );
    // Girar el teléfono o cambiar el tamaño de la ventana cambia los márgenes seguros.
    const onResize = () => {
      if (this.destroyed) return;
      this.post({ t: "css", css: safeArea() });
      void this.syncFullscreen();
    };
    void this.syncFullscreen();
    window.addEventListener("resize", onResize);
    this.offs.push(() => window.removeEventListener("resize", onResize));
    const onShown = () => !document.hidden && this.visible && this.sendPosition();
    document.addEventListener("visibilitychange", onShown);
    this.offs.push(() => document.removeEventListener("visibilitychange", onShown));
    this.offs.push(
      onLang((locale) => {
        if (!this.destroyed) this.patch({ locale, context: this.context() }, [["localeChange", { locale }]]);
      }),
      // Ajustes → Apariencia → Animaciones: los temas también deberían respetarlo.
      onSettings((s, changed) => {
        if (changed === "motion" && !this.destroyed) this.patch({ motion: s.motion }, [["motionChange", { motion: s.motion }]]);
        if (!this.destroyed && (changed === null || changed in APP_SETTINGS)) {
          const settings = publicSettings();
          this.patch({ settings }, [["appSettingsChange", settings]]);
        }
      }),
      onTheme(() => {
        const theme = this.themeInfo();
        this.post({ t: "css", css: this.cssVars() });
        this.patch({ theme }, [["themeChange", theme]]);
      }),
    );
    if (p.current) void this.loadLyrics(p.current);
  }

  private async fetchLyrics(t: TrackRow) {
    const l = await api.lyrics({ title: t.title, artists: t.artists, album: t.album, durationMs: t.durationMs, videoId: t.videoId });
    if (!l || (!l.synced && !l.plain)) return null;
    return {
      synced: !!l.synced,
      lines: l.synced ? parseLrc(l.synced).map((x) => ({ time: x.t, text: x.text })) : [],
      plain: l.plain,
      provider: l.provider,
    };
  }

  private async loadLyrics(t: TrackRow) {
    const key = `${t.videoId ?? ""}|${t.title}|${t.artists}`;
    if (key === this.lyricsKey) return;
    this.lyricsKey = key;
    try {
      const l = await this.fetchLyrics(t);
      if (this.lyricsKey !== key || this.destroyed) return;
      this.lyrics = l;
      this.patch({ lyrics: l }, [["lyricsChange", l]]);
    } catch {
      if (this.lyricsKey !== key) return;
      this.lyricsKey = ""; // sin red: se vuelve a pedir si la canción suena otra vez
      this.patch({ lyrics: null }, [["lyricsChange", null]]);
    }
  }

  // ---------- Avisos de main.ts ----------
  likesChanged() {
    const cur = this.current();
    this.patch({ currentTrack: cur, ...this.queue() }, [["likeChange", { track: cur, liked: !!cur?.liked }]]);
  }

  playlistsChanged() {
    const playlists = this.deps.playlists().map((p) => this.playlist(p));
    this.patch({ playlists }, [["playlistUpdated", playlists]]);
  }

  /** La ventana entró o salió de pantalla completa (F11, el tema, el sistema…). */
  private fullscreen = false;
  private async syncFullscreen() {
    const f = await this.deps.isFullscreen().catch(() => false);
    if (this.destroyed || f === this.fullscreen) return;
    this.fullscreen = f;
    this.patch({ fullscreen: f }, [["fullscreenChange", { fullscreen: f }]]);
  }

  setVisible(v: boolean) {
    if (v === this.visible) return;
    this.visible = v;
    this.patch({ visible: v }, [["visibilityChange", { visible: v }]]);
    if (v) this.sendPosition();
  }

  /** Posición al día: mientras no se ve no se le avisa de cómo avanza. */
  private sendPosition() {
    const d = { progress: this.player.position, duration: (this.player.current?.durationMs ?? 0) / 1000, buffered: 0 };
    this.patch(d, [["timeUpdate", d]]);
  }

  setSettings(values: Record<string, unknown>) {
    this.settings = values;
    this.post({ t: "settings", settings: values, css: this.cssVars() });
  }

  /** «Atrás»: `true` si el tema dijo que lo atiende (`ui.onBack`). */
  back(): boolean {
    if (!this.wantsBack || !this.port) return false;
    this.post({ t: "back" });
    return true;
  }

  focus() {
    this.iframe.focus();
  }

  reload() {
    this.port?.close();
    this.port = null;
    this.lyricsKey = "";
    this.iframe.src = themeUrl(this.folder, this.manifest.entry || "index.html") + `?r=${Date.now()}`;
  }

  destroy() {
    this.destroyed = true;
    window.removeEventListener("message", this.onWindowMessage);
    window.clearTimeout(this.timeTimer);
    this.offs.forEach((f) => f());
    this.port?.close();
    this.iframe.remove();
    void this.container;
  }

  // ---------- Almacenamiento propio ----------
  private get storageKey() {
    return `muiska.theme.storage.${this.manifest.id}`;
  }

  private loadStorage(): Record<string, unknown> {
    try {
      const v = JSON.parse(localStorage.getItem(this.storageKey) ?? "{}");
      return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  }
}
