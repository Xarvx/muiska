// Anfitrión de un tema HTML: crea el iframe aislado y hace de único puente entre el tema y
// la app. El tema corre en `<iframe sandbox="allow-scripts">` servido por `theme://` (origen
// opaco, CSP sin red); aquí se valida cada petición que llega por el MessagePort y solo se
// ejecuta lo que figura en `METHODS`. Nada de la app (DOM, Tauri, localStorage) sale de aquí
// salvo los datos del reproductor que se envían explícitamente.

import { api, coverSrc, toTrackRow, type PlaylistSummary, type TrackRow } from "../api";
import { parseLrc } from "../lyrics";
import { IS_ANDROID } from "../native-audio";
import { lang, onLang, t as tr } from "../i18n";
import { onSettings, settings as appSettings } from "../settings";
import type { Player, QueueContext } from "../player";
import { THEME_TOKENS, onTheme, themeState } from "../theme";
import { settingsCss, themeUrl, type Manifest } from "./api";

/** Lo que la app presta al anfitrión (main.ts). */
export interface HostDeps {
  player: Player;
  playlists(): PlaylistSummary[];
  isLiked(t: TrackRow): boolean;
  toggleLike(t: TrackRow): Promise<void>;
  setVolume(v: number): void;
  close(): void;
  openNative(section: string): void;
  toast(text: string): void;
  toggleFullscreen(): void;
  /** Escritorio: poner o quitar la pantalla completa de la ventana. */
  setFullscreen(on: boolean): void;
  /** Escritorio: ¿la ventana está a pantalla completa? (Android: siempre false). */
  isFullscreen(): Promise<boolean>;
  key(k: KeyMsg): void;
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

const NATIVE_SECTIONS = ["home", "search", "library", "profile", "settings", "queue", "lyrics", "nowplaying"];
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
    setVolume: (v) => {
      const level = Math.min(1, Math.max(0, num(v, "volume")));
      this.deps.setVolume(level);
      this.volumeChanged();
    },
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
      return { tracks: res.tracks.map((t, i) => this.track(toTrackRow(t, i))) };
    },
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

  // ---------- Conversión de datos ----------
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
    this.offs.push(
      onLang((locale) => {
        if (!this.destroyed) this.patch({ locale, context: this.context() }, [["localeChange", { locale }]]);
      }),
      // Ajustes → Apariencia → Animaciones: los temas también deberían respetarlo.
      onSettings((s, changed) => {
        if (changed === "motion" && !this.destroyed) this.patch({ motion: s.motion }, [["motionChange", { motion: s.motion }]]);
      }),
    );
    onTheme(() => {
      if (this.destroyed) return;
      const theme = this.themeInfo();
      this.post({ t: "css", css: this.cssVars() });
      this.patch({ theme }, [["themeChange", theme]]);
    });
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
      if (this.lyricsKey === key) this.patch({ lyrics: null }, [["lyricsChange", null]]);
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

  volumeChanged() {
    const volume = this.player.volume;
    this.patch({ volume }, [["volumeChange", { volume }]]);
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
    if (v) {
      // Al volver: posición al día (mientras estuvo oculto pudo saltarse algún aviso).
      const d = { progress: this.player.position, duration: (this.player.current?.durationMs ?? 0) / 1000, buffered: 0 };
      this.patch(d, [["timeUpdate", d]]);
    }
  }

  setSettings(values: Record<string, unknown>) {
    this.settings = values;
    this.post({ t: "settings", settings: values, css: this.cssVars() });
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
