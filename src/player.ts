// Motor de reproducción del escritorio: cola + <audio> + Media Session.
// Su forma (state / controls / on) es la base de la futura `window.MuiskaAPI`.
import { api, errKind, errMessage, streamUrl, type PreparedTrack, type TrackRow } from "./api";

export interface QueueContext {
  /** Identifica la lista de origen: `pl:<id>`, `album:<id>`, `search`… */
  key: string;
  coverUrl: string | null;
  name: string;
}

export interface PlayerEvents {
  trackChange: { track: TrackRow | null; index: number; context: QueueContext | null };
  timeUpdate: { currentTime: number; duration: number; buffered: number };
  playStateChange: { isPlaying: boolean; isLoading: boolean };
  streamInfo: PreparedTrack;
  trackFailed: { track: TrackRow; message: string; kind: string };
  error: { message: string };
}

type Handler<K extends keyof PlayerEvents> = (payload: PlayerEvents[K]) => void;

/** Las pistas con id negativo vienen de la búsqueda y no están en la base de datos. */
const prepare = (t: TrackRow) =>
  t.id < 0 && t.videoId ? api.prepareVideo(t.videoId, t.coverUrl) : api.prepareTrack(t.id);

const VOLUME_KEY = "muiska.volume";

export class Player {
  private audio = new Audio();
  // Tipado laxo internamente; `on`/`emit` garantizan la correspondencia evento↔payload.
  private handlers = new Map<keyof PlayerEvents, Set<(payload: never) => void>>();
  private queue: TrackRow[] = [];
  private index = -1;
  private context: QueueContext | null = null;
  /** Evita que una preparación lenta pise a una pista elegida después. */
  private generation = 0;
  private loading = false;
  /** Pista que suena pero ya no está en la cola (se quitó de la playlist en edición). */
  private ghost: TrackRow | null = null;
  private ghostAt = 0;
  /** Generación de pista que ya gastó su reintento automático. */
  private retriedGen = -1;
  private consecutiveFailures = 0;

  constructor() {
    this.audio.preload = "auto";
    this.audio.volume = Number(localStorage.getItem(VOLUME_KEY) ?? 0.8);

    this.audio.addEventListener("timeupdate", () => this.emitTime());
    this.audio.addEventListener("progress", () => this.emitTime());
    this.audio.addEventListener("durationchange", () => this.emitTime());
    this.audio.addEventListener("play", () => this.emitState());
    this.audio.addEventListener("pause", () => this.emitState());
    this.audio.addEventListener("playing", () => {
      this.consecutiveFailures = 0;
      this.setLoading(false);
    });
    this.audio.addEventListener("waiting", () => this.setLoading(true));
    this.audio.addEventListener("ended", () => void this.next());
    this.audio.addEventListener("error", () => {
      const track = this.current;
      if (!track || !this.audio.src) return;
      const code = this.audio.error?.code ?? 0;
      // Cortes de red / URL revocada a mitad de pista: un reintento en la misma posición
      // (el proxy re-resuelve la URL si hace falta) antes de rendirse y saltar.
      if ((code === 2 || code === 4) && this.retriedGen !== this.generation) {
        this.retriedGen = this.generation;
        const at = this.audio.currentTime;
        const src = this.audio.src.split("?")[0];
        this.audio.src = `${src}?retry=${Date.now()}`;
        this.audio.currentTime = at;
        void this.audio.play().catch(() => {});
        return;
      }
      this.fail(track, `El audio no se pudo reproducir (código ${code})`, "media");
    });

    this.setupMediaSession();
  }

  // ---------- Estado ----------
  get current(): TrackRow | null {
    return this.queue[this.index] ?? this.ghost;
  }
  get currentIndex() {
    return this.index;
  }
  get queueContext() {
    return this.context;
  }
  get isPlaying() {
    return !this.audio.paused;
  }
  get volume() {
    return this.audio.volume;
  }

  // ---------- Eventos ----------
  on<K extends keyof PlayerEvents>(event: K, fn: Handler<K>): () => void {
    let set = this.handlers.get(event);
    if (!set) this.handlers.set(event, (set = new Set()));
    set.add(fn as (payload: never) => void);
    return () => set.delete(fn as (payload: never) => void);
  }

  private emit<K extends keyof PlayerEvents>(event: K, payload: PlayerEvents[K]) {
    this.handlers.get(event)?.forEach((fn) => (fn as Handler<K>)(payload));
  }

  private emitTime() {
    const a = this.audio;
    const buffered = a.buffered.length ? a.buffered.end(a.buffered.length - 1) : 0;
    const duration = Number.isFinite(a.duration) ? a.duration : (this.current?.durationMs ?? 0) / 1000;
    this.emit("timeUpdate", { currentTime: a.currentTime, duration, buffered });
    if ("mediaSession" in navigator && duration > 0 && a.currentTime <= duration) {
      try {
        navigator.mediaSession.setPositionState({ duration, position: a.currentTime, playbackRate: 1 });
      } catch {
        /* algunos WebViews no lo implementan */
      }
    }
  }

  private emitState() {
    this.emit("playStateChange", { isPlaying: this.isPlaying, isLoading: this.loading });
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = this.isPlaying ? "playing" : "paused";
  }

  private setLoading(v: boolean) {
    this.loading = v;
    this.emitState();
  }

  // ---------- Controles ----------
  /** Reemplaza la cola y empieza en `index`. */
  async playQueue(tracks: TrackRow[], index: number, context: QueueContext) {
    this.queue = tracks;
    this.context = context;
    await this.playIndex(index);
  }

  /** Sustituye la cola (la playlist se editó) sin interrumpir la pista que suena. */
  replaceQueue(tracks: TrackRow[]) {
    const cur = this.current;
    this.queue = tracks;
    if (!cur) return;
    const i = tracks.findIndex((t) => t.id === cur.id);
    if (i >= 0) {
      this.index = i;
      this.ghost = null;
    } else {
      this.ghostAt = Math.min(this.index >= 0 ? this.index : this.ghostAt, tracks.length);
      this.ghost = cur;
      this.index = -1;
    }
  }

  async playIndex(index: number) {
    const track = this.queue[index];
    if (!track) return;
    this.ghost = null;
    const gen = ++this.generation;
    this.index = index;
    this.audio.pause();
    this.setLoading(true);
    this.emit("trackChange", { track, index, context: this.context });
    this.updateMediaMetadata(track);

    try {
      const prepared = await prepare(track);
      if (gen !== this.generation) return; // el usuario ya eligió otra
      track.videoId = prepared.videoId;
      track.matchScore = prepared.score;
      if (prepared.coverUrl) track.coverUrl = prepared.coverUrl;
      this.updateMediaMetadata(track);
      this.emit("streamInfo", prepared);
      this.audio.src = streamUrl(prepared.videoId);
      await this.audio.play();
      this.prefetch(index + 1);
    } catch (e) {
      if (gen !== this.generation) return;
      // play() rechazado por una carga abortada al cambiar de pista: ignorar.
      if (e instanceof DOMException && e.name === "AbortError") return;
      this.fail(track, errMessage(e), errKind(e));
    }
  }

  /** Pista fallida: avisa y salta a la siguiente (con freno ante fallos en cadena). */
  private fail(track: TrackRow, message: string, kind: string) {
    this.setLoading(false);
    // Errores que afectarían igual a cualquier otra pista: no tiene sentido saltar.
    if (kind === "unsupported" || kind === "network") {
      this.consecutiveFailures = 0;
      this.emit("error", { message });
      return;
    }
    this.emit("trackFailed", { track, message, kind });
    this.consecutiveFailures++;
    if (this.consecutiveFailures < 4 && this.index < this.queue.length - 1) {
      void this.playIndex(this.index + 1);
    } else {
      this.emit("error", { message: "Varias pistas seguidas fallaron; reproducción detenida." });
    }
  }

  /** Busca y cachea la siguiente pista en segundo plano. */
  private prefetch(index: number) {
    const t = this.queue[index];
    if (!t) return;
    prepare(t)
      .then((p) => {
        t.videoId = p.videoId;
        t.matchScore = p.score;
        if (p.coverUrl) t.coverUrl = p.coverUrl;
      })
      .catch(() => {
        /* se reintentará al llegar a ella */
      });
  }

  play() {
    if (this.current && this.audio.src) void this.audio.play();
    else if (this.queue.length) void this.playIndex(Math.max(0, this.index));
  }
  pause() {
    this.audio.pause();
  }
  toggle() {
    if (this.isPlaying) this.pause();
    else this.play();
  }
  async next() {
    if (this.index < 0 && this.ghost) {
      const at = this.ghostAt;
      if (at < this.queue.length) await this.playIndex(at);
      else {
        this.audio.pause();
        this.emitState();
      }
      return;
    }
    if (this.index < this.queue.length - 1) await this.playIndex(this.index + 1);
    else {
      this.audio.pause();
      this.emitState();
    }
  }
  async prev() {
    // Como en cualquier reproductor: si ya avanzó, vuelve al inicio de la pista.
    if (this.index < 0 && this.ghost) {
      if (this.audio.currentTime > 3 || this.ghostAt <= 0) this.seek(0);
      else await this.playIndex(this.ghostAt - 1);
      return;
    }
    if (this.audio.currentTime > 3 || this.index <= 0) this.seek(0);
    else await this.playIndex(this.index - 1);
  }
  seek(seconds: number) {
    if (!this.audio.src) return;
    this.audio.currentTime = Math.max(0, seconds);
    this.emitTime();
  }
  setVolume(v: number) {
    this.audio.volume = Math.min(1, Math.max(0, v));
    localStorage.setItem(VOLUME_KEY, String(this.audio.volume));
  }

  // ---------- Integración con el SO ----------
  private setupMediaSession() {
    if (!("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    ms.setActionHandler("play", () => this.play());
    ms.setActionHandler("pause", () => this.pause());
    ms.setActionHandler("nexttrack", () => void this.next());
    ms.setActionHandler("previoustrack", () => void this.prev());
    ms.setActionHandler("seekto", (d) => d.seekTime != null && this.seek(d.seekTime));
  }

  private updateMediaMetadata(t: TrackRow) {
    if (!("mediaSession" in navigator)) return;
    const art = t.coverUrl ?? this.context?.coverUrl;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.title,
      artist: t.artists,
      album: this.context?.name ?? "",
      artwork: art ? [{ src: art }] : [],
    });
  }
}
