// Motor de reproducción: cola + salida de audio (<audio> en escritorio, Media3 nativo en
// Android) + Media Session.
// Su forma (state / controls / on) es la base de la futura `window.MuiskaAPI`.
import { api, errKind, errMessage, streamUrl, type PreparedTrack, type TrackRow } from "./api";
import { IS_ANDROID, NativeAudio, type AudioLike } from "./native-audio";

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
  queueChange: { queue: readonly TrackRow[]; index: number };
  modeChange: { shuffle: boolean; repeat: RepeatMode };
}

/** Lo que hace falta para seguir donde se dejó. */
export interface Session {
  queue: TrackRow[];
  /** Orden original: índices en `queue`. */
  base: number[];
  index: number;
  position: number;
  context: QueueContext | null;
}

/** Unos 20 minutos esperando a que vuelva la conexión antes de rendirse. */
const MAX_WAIT_TRIES = 44;

export type RepeatMode = "off" | "all" | "one";

type Handler<K extends keyof PlayerEvents> = (payload: PlayerEvents[K]) => void;

/** Las pistas con id negativo vienen de la búsqueda y no están en la base de datos. */
const prepare = (t: TrackRow) =>
  t.id < 0 && t.videoId ? api.prepareVideo(t.videoId, t.coverUrl) : api.prepareTrack(t.id);

/// v2: el valor guardado es la posición del control (0..1), no la ganancia lineal.
const VOLUME_KEY = "muiska.volume.v2";
const DEFAULT_VOLUME = 0.5;
/** La amplitud lineal de <audio> no se parece a cómo oímos: con una curva cuadrática
 *  el tramo bajo del control tiene pasos finos y el máximo sigue siendo 1. */
const gain = (level: number) => level * level;
const SHUFFLE_KEY = "muiska.shuffle";
const REPEAT_KEY = "muiska.repeat";

function shuffled<T>(a: readonly T[]): T[] {
  const r = [...a];
  for (let i = r.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [r[i], r[j]] = [r[j], r[i]];
  }
  return r;
}

export class Player {
  private audio: AudioLike = IS_ANDROID ? new NativeAudio() : new Audio();
  private get nativeAudio(): NativeAudio | null {
    return this.audio instanceof NativeAudio ? this.audio : null;
  }
  // Tipado laxo internamente; `on`/`emit` garantizan la correspondencia evento↔payload.
  private handlers = new Map<keyof PlayerEvents, Set<(payload: never) => void>>();
  /** Orden activo (barajado si `shuffle`). */
  private queue: TrackRow[] = [];
  /** Orden original de la lista de origen más lo añadido a mano. */
  private base: TrackRow[] = [];
  private shuffleOn = localStorage.getItem(SHUFFLE_KEY) === "1";
  /** Posición del control de volumen (0..1). */
  private level = DEFAULT_VOLUME;
  private repeatMode: RepeatMode = (localStorage.getItem(REPEAT_KEY) as RepeatMode) || "off";
  private index = -1;
  private context: QueueContext | null = null;
  /** Evita que una preparación lenta pise a una pista elegida después. */
  private generation = 0;
  private loading = false;
  /** Pista que suena pero ya no está en la cola (se quitó de la playlist en edición). */
  private ghost: TrackRow | null = null;
  private ghostAt = 0;
  /** Generación de pista a la que se refiere `retries` (reintentos automáticos gastados). */
  private retriedGen = -1;
  private retries = 0;
  /** La pista actual aún no está en la salida de audio: `play()` tiene que cargarla. */
  private needsLoad = false;
  /** Segundo desde el que empezará esa carga. */
  private resumeAt = 0;
  /** `false` si se pulsó pausa mientras se preparaba. */
  private wanted = true;
  /** Esperando a que vuelva la conexión. */
  private waiting = false;
  private waitTimer = 0;
  private waitTries = 0;
  private consecutiveFailures = 0;

  constructor() {
    this.audio.preload = "auto";
    const saved = Number(localStorage.getItem(VOLUME_KEY));
    this.level = localStorage.getItem(VOLUME_KEY) !== null && Number.isFinite(saved) ? Math.min(1, Math.max(0, saved)) : DEFAULT_VOLUME;
    this.audio.volume = gain(this.level);

    this.audio.addEventListener("timeupdate", () => this.emitTime());
    this.audio.addEventListener("progress", () => this.emitTime());
    this.audio.addEventListener("durationchange", () => this.emitTime());
    this.audio.addEventListener("play", () => this.emitState());
    this.audio.addEventListener("pause", () => this.emitState());
    this.audio.addEventListener("playing", () => {
      this.consecutiveFailures = 0;
      this.waitTries = 0;
      this.setLoading(false);
    });
    this.audio.addEventListener("waiting", () => this.setLoading(true));
    this.audio.addEventListener("ended", () => void this.onEnded());
    this.audio.addEventListener("error", () => void this.onAudioError());
    window.addEventListener("online", () => {
      if (this.waiting) window.setTimeout(() => this.waiting && this.retryNow(), 800);
    });

    const nat = this.nativeAudio;
    if (nat) {
      nat.onRemote = (a) => void (a === "next" ? this.next() : this.prev());
      nat.onAdvance = (token) => this.adoptNativeAdvance(token);
    }
    else this.setupMediaSession();
  }

  // ---------- Estado ----------
  /** Segundo actual de la pista. */
  get position(): number {
    return this.needsLoad ? this.resumeAt : this.audio.currentTime || 0;
  }
  get isLoading(): boolean {
    return this.loading;
  }

  /** Datos del último flujo preparado (códec, bitrate…), para quien se suscribe tarde. */
  private lastPrepared: PreparedTrack | null = null;
  get streamInfo(): PreparedTrack | null {
    return this.lastPrepared;
  }

  get current(): TrackRow | null {
    return this.queue[this.index] ?? this.ghost;
  }
  get currentIndex() {
    return this.index;
  }
  get queueList(): readonly TrackRow[] {
    return this.queue;
  }
  get shuffle() {
    return this.shuffleOn;
  }
  get repeat() {
    return this.repeatMode;
  }
  get queueContext() {
    return this.context;
  }
  get isPlaying() {
    return !this.audio.paused;
  }
  get volume() {
    return this.level;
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
    const currentTime = this.position;
    const buffered = !this.needsLoad && a.buffered.length ? a.buffered.end(a.buffered.length - 1) : 0;
    const duration = !this.needsLoad && Number.isFinite(a.duration) ? a.duration : (this.current?.durationMs ?? 0) / 1000;
    this.emit("timeUpdate", { currentTime, duration, buffered });
    if ("mediaSession" in navigator && duration > 0 && currentTime <= duration) {
      try {
        navigator.mediaSession.setPositionState({ duration, position: currentTime, playbackRate: 1 });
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
    this.base = [...tracks];
    this.context = context;
    const first = tracks[index];
    this.queue = this.shuffleOn && first ? [first, ...shuffled(tracks.filter((_, i) => i !== index))] : [...tracks];
    await this.playIndex(this.shuffleOn && first ? 0 : index);
  }

  /** Sustituye la cola (la playlist se editó) sin interrumpir la pista que suena. */
  replaceQueue(tracks: TrackRow[]) {
    const cur = this.current;
    this.base = [...tracks];
    const inList = cur ? tracks.findIndex((t) => t.id === cur.id) : -1;
    if (this.shuffleOn && cur && inList >= 0) {
      this.queue = [tracks[inList], ...shuffled(tracks.filter((_, i) => i !== inList))];
      this.index = 0;
      this.ghost = null;
    } else {
      this.queue = this.shuffleOn ? shuffled(tracks) : [...tracks];
      if (cur) {
        const i = this.queue.findIndex((t) => t.id === cur.id);
        if (i >= 0) {
          this.index = i;
          this.ghost = null;
        } else {
          this.ghostAt = Math.min(this.index >= 0 ? this.index : this.ghostAt, this.queue.length);
          this.ghost = cur;
          this.index = -1;
        }
      }
    }
    this.emitQueue();
  }

  setShuffle(on: boolean) {
    if (on === this.shuffleOn) return;
    this.shuffleOn = on;
    localStorage.setItem(SHUFFLE_KEY, on ? "1" : "0");
    const cur = this.current;
    if (on) {
      const rest = this.queue.filter((t) => t !== cur);
      if (cur && this.index >= 0) {
        this.queue = [cur, ...shuffled(rest)];
        this.index = 0;
      } else {
        this.queue = shuffled(rest);
      }
    } else {
      // Vuelve al orden de origen (más lo añadido a mano que siga en la cola).
      const extra = this.queue.filter((t) => !this.base.includes(t));
      this.queue = [...this.base, ...extra];
      if (cur && this.index >= 0) this.index = Math.max(0, this.queue.indexOf(cur));
    }
    this.emit("modeChange", { shuffle: this.shuffleOn, repeat: this.repeatMode });
    this.emitQueue();
  }

  /** off → all → one → off */
  cycleRepeat(): RepeatMode {
    this.repeatMode = this.repeatMode === "off" ? "all" : this.repeatMode === "all" ? "one" : "off";
    localStorage.setItem(REPEAT_KEY, this.repeatMode);
    this.emit("modeChange", { shuffle: this.shuffleOn, repeat: this.repeatMode });
    this.syncNativeNext();
    return this.repeatMode;
  }

  /** Inserta justo después de la pista actual. Si no suena nada, empieza a reproducir. */
  async playNext(...tracks: TrackRow[]) {
    if (!tracks.length) return;
    if (!this.current) {
      await this.playQueue(tracks, 0, { key: "adhoc", coverUrl: tracks[0].coverUrl, name: "Cola" });
      return;
    }
    const at = this.index >= 0 ? this.index + 1 : this.ghostAt;
    this.queue.splice(at, 0, ...tracks);
    const bi = this.index >= 0 ? this.base.indexOf(this.queue[this.index]) : -1;
    this.base.splice(bi >= 0 ? bi + 1 : this.base.length, 0, ...tracks);
    this.emitQueue();
  }

  /** Añade al final de la cola. */
  async enqueue(...tracks: TrackRow[]) {
    if (!tracks.length) return;
    if (!this.current) {
      await this.playQueue(tracks, 0, { key: "adhoc", coverUrl: tracks[0].coverUrl, name: "Cola" });
      return;
    }
    this.queue.push(...tracks);
    this.base.push(...tracks);
    this.emitQueue();
  }

  /** Añade varias al final de una vez (radio automática al acabarse la cola). */
  appendTracks(tracks: TrackRow[]) {
    if (!tracks.length || !this.current) return;
    this.queue.push(...tracks);
    this.base.push(...tracks);
    this.emitQueue();
    if (this.index >= 0) this.prefetch(this.index + 1);
  }

  removeFromQueue(i: number) {
    if (i < 0 || i >= this.queue.length || i === this.index) return;
    const [t] = this.queue.splice(i, 1);
    this.base = this.base.filter((x) => x !== t);
    if (i < this.index) this.index--;
    else if (this.index < 0 && i < this.ghostAt) this.ghostAt--;
    this.emitQueue();
  }

  private emitQueue() {
    this.emit("queueChange", { queue: this.queue, index: this.index });
    if (!this.loading) this.syncNativeNext();
  }

  // ---------- Android: siguiente pista en el reproductor nativo ----------
  /** Lo que se dejó preparado en ExoPlayer detrás de la pista actual. */
  private nativeNext: { token: string; index: number; track: TrackRow; prepared: PreparedTrack } | null = null;
  private nextReq = 0;

  /** Índice que sonará al acabar la actual, o -1. */
  private upcomingIndex(): number {
    if (this.repeatMode === "one" || this.index < 0) return -1;
    if (this.index < this.queue.length - 1) return this.index + 1;
    return this.repeatMode === "all" && this.queue.length > 1 ? 0 : -1;
  }

  private syncNativeNext() {
    const nat = this.nativeAudio;
    if (!nat || !this.current || this.needsLoad) return;
    const req = ++this.nextReq;
    const i = this.upcomingIndex();
    const t = this.queue[i];
    if (!t) {
      this.nativeNext = null;
      void nat.setNext(null, this.repeatMode === "one");
      return;
    }
    const gen = this.generation;
    prepare(t)
      .then((p) => {
        if (req !== this.nextReq || gen !== this.generation || this.queue[i] !== t || !p.streamUrl) return;
        t.videoId = p.videoId;
        t.matchScore = p.score;
        if (p.coverUrl) t.coverUrl = p.coverUrl;
        const token = `${gen}:${i}:${t.id}`;
        this.nativeNext = { token, index: i, track: t, prepared: p };
        const art = t.coverUrl ?? this.context?.coverUrl ?? null;
        void nat.setNext(
          { token, url: p.streamUrl, meta: { title: t.title, artist: t.artists, album: this.context?.name ?? "", artwork: art } },
          false,
        );
      })
      .catch(() => {
        /* sin siguiente preparada: la UI la cargará al acabar la actual */
      });
  }

  /** ExoPlayer ya está tocando la siguiente: ponerse al día sin volver a cargarla. */
  private adoptNativeAdvance(token: string) {
    const n = this.nativeNext;
    this.nativeNext = null;
    if (!n || n.token !== token) return;
    this.cancelWait();
    this.needsLoad = false;
    this.ghost = null;
    ++this.generation;
    this.index = this.queue[n.index] === n.track ? n.index : Math.max(0, this.queue.indexOf(n.track));
    this.consecutiveFailures = 0;
    this.emit("trackChange", { track: n.track, index: this.index, context: this.context });
    this.lastPrepared = n.prepared;
    this.emit("streamInfo", n.prepared);
    this.emitQueue();
    this.emitState();
    this.prefetch(this.index + 1);
  }

  private async onEnded() {
    if (this.repeatMode === "one") {
      this.seek(0);
      void this.audio.play().catch(() => {});
      return;
    }
    await this.next();
  }

  async playIndex(index: number) {
    const track = this.queue[index];
    if (!track) return;
    this.ghost = null;
    this.index = index;
    this.waitTries = 0;
    this.begin(0);
    this.emit("trackChange", { track, index, context: this.context });
    this.emitQueue();
    this.emitTime();
    await this.load(track);
  }

  /** Deja el reproductor listo para cargar la pista actual desde `at` segundos. */
  private begin(at: number) {
    ++this.generation;
    this.cancelWait();
    this.nativeNext = null;
    this.audio.pause();
    this.resumeAt = at;
    this.needsLoad = true;
    this.wanted = true;
    this.setLoading(true);
  }

  /** Prepara y hace sonar `track` desde `resumeAt`. */
  private async load(track: TrackRow) {
    const gen = this.generation;
    const index = this.index;
    this.updateMediaMetadata(track);
    try {
      const prepared = await prepare(track);
      if (gen !== this.generation) return; // el usuario ya eligió otra
      track.videoId = prepared.videoId;
      track.matchScore = prepared.score;
      if (prepared.coverUrl) track.coverUrl = prepared.coverUrl;
      this.updateMediaMetadata(track);
      this.lastPrepared = prepared;
      this.emit("streamInfo", prepared);
      if (!this.wanted) return; // se pulsó pausa mientras se preparaba
      if (this.nativeAudio && !prepared.streamUrl) throw new Error("Sin URL de audio");
      this.audio.src = this.nativeAudio ? prepared.streamUrl! : streamUrl(prepared.videoId);
      if (this.resumeAt > 0) this.audio.currentTime = this.resumeAt;
      this.needsLoad = false;
      if (this.nativeAudio) this.updateMediaMetadata(track);
      await this.audio.play();
      if (gen !== this.generation) return;
      this.setLoading(false);
      this.syncNativeNext();
      // Precarga las dos siguientes (escalonadas: no compiten con la que está arrancando).
      if (index >= 0) {
        this.prefetch(index + 1);
        window.setTimeout(() => gen === this.generation && this.prefetch(index + 2), 2500);
      }
    } catch (e) {
      if (gen !== this.generation) return;
      if (e instanceof DOMException) {
        // Los fallos de carga llegan también como evento `error`, que decide si reintentar.
        if (e.name === "NotAllowedError") this.setLoading(false);
        return;
      }
      this.fail(track, errMessage(e), errKind(e));
    }
  }

  /**
   * El audio se cortó: 1.º se repite la petición en la misma posición, 2.º se pide otra URL a
   * YouTube y solo entonces se da la pista por fallida. Sin conexión, se espera a que vuelva.
   */
  private async onAudioError() {
    const track = this.current;
    if (!track || !this.audio.src || this.needsLoad) return;
    const code = this.audio.error?.code ?? 0;
    const at = this.audio.currentTime;
    const gen = this.generation;
    const nat = this.nativeAudio;
    if (nat?.offline || !navigator.onLine) return this.waitForNetwork(at);
    if (this.retriedGen !== gen) {
      this.retriedGen = gen;
      this.retries = 0;
    }
    const attempt = ++this.retries;
    if ((code !== 2 && code !== 4) || attempt > 2 || !track.videoId) {
      return this.fail(track, `El audio no se pudo reproducir (código ${code})`, "media");
    }
    this.setLoading(true);
    if (attempt === 1 && !nat) {
      const src = this.audio.src.split("?")[0];
      this.audio.src = `${src}?retry=${Date.now()}`;
      this.audio.currentTime = at;
      void this.audio.play().catch(() => {});
      return;
    }
    try {
      const p = await api.refreshStream(track.videoId);
      if (gen !== this.generation) return;
      if (nat) {
        if (!p.streamUrl) throw new Error("Sin URL de audio");
        await nat.reload(p.streamUrl, at);
      } else {
        this.audio.src = `${streamUrl(track.videoId)}?retry=${Date.now()}`;
        this.audio.currentTime = at;
        void this.audio.play().catch(() => {});
      }
    } catch (e) {
      if (gen === this.generation) this.fail(track, errMessage(e), errKind(e));
    }
  }

  // ---------- Sin conexión: esperar y seguir donde iba ----------
  private waitForNetwork(at: number) {
    this.audio.pause();
    this.resumeAt = at;
    this.needsLoad = true;
    if (!this.wanted) return this.setLoading(false);
    if (this.waitTries >= MAX_WAIT_TRIES) {
      this.cancelWait();
      this.setLoading(false);
      this.emit("error", { message: "Sigue sin haber conexión; reproducción en pausa." });
      return;
    }
    const first = this.waitTries === 0;
    window.clearTimeout(this.waitTimer);
    this.waiting = true;
    this.waitTimer = window.setTimeout(() => this.retryNow(), Math.min(30_000, 2000 * 2 ** this.waitTries++));
    this.setLoading(true);
    if (first) this.emit("error", { message: "Sin conexión. La canción sigue sola cuando vuelva." });
  }
  private cancelWait() {
    window.clearTimeout(this.waitTimer);
    this.waiting = false;
  }
  private retryNow() {
    const track = this.current;
    if (!track) return this.cancelWait();
    this.begin(this.resumeAt);
    void this.load(track);
  }

  /** Pista fallida: avisa y salta a la siguiente (con freno ante fallos en cadena). */
  private fail(track: TrackRow, message: string, kind: string) {
    const at = this.position;
    // Sin internet fallaría cualquier otra pista: se espera en vez de vaciar la cola a saltos.
    if (kind === "network") return this.waitForNetwork(at);
    this.resumeAt = at;
    this.needsLoad = true;
    this.setLoading(false);
    if (kind === "unsupported") {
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

  // ---------- Sesión anterior ----------
  /** Cola, posición y origen para seguir otro día (ver session.ts). `null` si no hay nada. */
  snapshot(): Session | null {
    if (!this.queue.length || this.index < 0) return null;
    return { queue: this.queue, base: this.base.map((t) => this.queue.indexOf(t)), index: this.index, position: this.position, context: this.context };
  }

  /** Repone una sesión guardada, en pausa. No hace nada si ya hay algo en la cola. */
  restore(s: Session) {
    const track = s.queue[s.index];
    if (this.current || !track) return;
    this.queue = [...s.queue];
    const base = s.base.map((i) => this.queue[i]).filter(Boolean);
    this.base = base.length ? base : [...this.queue];
    this.index = s.index;
    this.context = s.context;
    this.resumeAt = Math.max(0, s.position);
    this.needsLoad = true;
    this.emit("trackChange", { track, index: this.index, context: this.context });
    this.emitQueue();
    this.emitState();
    this.emitTime();
    this.updateMediaMetadata(track);
  }

  /** Precarga de las siguientes pistas (Ajustes → Reproducción). */
  prefetchEnabled = true;

  private prefetch(index: number) {
    const t = this.queue[index];
    if (!t || !this.prefetchEnabled) return;
    prepare(t)
      .then((p) => {
        t.videoId = p.videoId;
        t.matchScore = p.score;
        if (p.coverUrl) t.coverUrl = p.coverUrl;
        // Deja descargado el primer trozo: al llegar a esta pista suena al instante.
        return api.warmAudio(p.videoId);
      })
      .catch(() => {
        /* se reintentará al llegar a ella */
      });
  }

  play() {
    if (this.current && this.needsLoad) {
      this.waitTries = 0;
      this.retryNow();
    } else if (this.current && this.audio.src) void this.audio.play().catch(() => {});
    else if (this.queue.length) void this.playIndex(Math.max(0, this.index));
  }
  pause() {
    this.wanted = false;
    this.cancelWait();
    this.audio.pause();
    if (this.loading) this.setLoading(false);
  }
  toggle() {
    if (this.isPlaying || this.loading) this.pause();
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
    else if (this.repeatMode === "all" && this.queue.length) await this.playIndex(0);
    else {
      this.audio.pause();
      this.emitState();
    }
  }
  async prev() {
    // Como en cualquier reproductor: si ya avanzó, vuelve al inicio de la pista.
    if (this.index < 0 && this.ghost) {
      if (this.position > 3 || this.ghostAt <= 0) this.seek(0);
      else await this.playIndex(this.ghostAt - 1);
      return;
    }
    if (this.position > 3 || this.index <= 0) this.seek(0);
    else await this.playIndex(this.index - 1);
  }
  seek(seconds: number) {
    if (this.needsLoad) {
      this.resumeAt = Math.max(0, seconds);
      return this.emitTime();
    }
    if (!this.audio.src) return;
    this.audio.currentTime = Math.max(0, seconds);
    this.emitTime();
  }
  setVolume(v: number) {
    this.level = Math.min(1, Math.max(0, v));
    this.audio.volume = gain(this.level);
    localStorage.setItem(VOLUME_KEY, String(this.level));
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
    const art = t.coverUrl ?? this.context?.coverUrl;
    const nat = this.nativeAudio;
    if (nat) {
      nat.setMeta({ title: t.title, artist: t.artists, album: this.context?.name ?? "", artwork: art ?? null });
      return;
    }
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.title,
      artist: t.artists,
      album: this.context?.name ?? "",
      artwork: art ? [{ src: art }] : [],
    });
  }
}
