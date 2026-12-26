// Motor de reproducción: cola + salida de audio (<audio> en escritorio, Media3 nativo en
// Android) + Media Session.
// Su forma (state / controls / on) es la base de la futura `window.MuiskaAPI`.
import { api, errKind, errMessage, streamUrl, type PreparedTrack, type TrackRow } from "./api";
import { IS_ANDROID, NativeAudio, type AudioLike } from "./native-audio";
import { put, tellAll } from "./store";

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
  volumeChange: { volume: number };
}

/** Lo que hace falta para seguir donde se dejó. */
export interface Session {
  queue: TrackRow[];
  /** Orden original: índices en `queue`. */
  base: number[];
  index: number;
  position: number;
  context: QueueContext | null;
  /** Cuántas pistas de «A continuación» hay justo detrás de la actual. */
  upNext?: number;
  /** La pista actual salió de «A continuación» (no es de la lista). */
  fromUpNext?: boolean;
}

/** Unos 20 minutos esperando a que vuelva la conexión antes de rendirse. */
const MAX_WAIT_TRIES = 44;
/** Pistas seguidas que pueden fallar antes de parar. */
const MAX_FAILURES = 4;
/** Saltando canciones deprisa solo se prepara aquella en la que uno se detiene (ms). */
const BURST = 700;
const BURST_WAIT = 350;
/** Con este rato de música entre medias, un corte nuevo no cuenta como el mismo (s). */
const HEALTHY = 30;

export type RepeatMode = "off" | "all" | "one";

type Handler<K extends keyof PlayerEvents> = (payload: PlayerEvents[K]) => void;

/**
 * Las pistas con id negativo vienen de la búsqueda y no están en la base de datos. Una que se borró
 * de la biblioteca mientras seguía en la cola (o en la sesión guardada) suena por su vídeo.
 */
async function prepare(t: TrackRow, ahead = false): Promise<PreparedTrack> {
  if (t.id < 0 && t.videoId) return api.prepareVideo(t.videoId, t.coverUrl, ahead);
  try {
    return await api.prepareTrack(t.id, ahead);
  } catch (e) {
    if (errKind(e) !== "database" || !t.videoId) throw e;
    return api.prepareVideo(t.videoId, t.coverUrl, ahead);
  }
}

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
  /**
   * Lo que va a sonar, en orden: la lista de reproducción (barajada si `shuffle`) con el bloque
   * de «A continuación» metido justo detrás de la pista actual.
   */
  private queue: TrackRow[] = [];
  /** Tamaño del bloque «A continuación». Sus pistas se gastan al sonar. */
  private upNext = 0;
  /** La pista actual salió de «A continuación»: al dejarla desaparece de la cola. */
  private fromUpNext = false;
  /** Última pista de la lista que sonó: ahí sigue la lista al vaciarse «A continuación». */
  private lastOfList: TrackRow | null = null;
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
  private retriedAt = 0;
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
    const fns = this.handlers.get(event) as Set<Handler<K>> | undefined;
    if (fns) tellAll(fns, payload);
  }

  private emitTime() {
    const a = this.audio;
    const currentTime = this.position;
    const buffered = !this.needsLoad && a.buffered.length ? a.buffered.end(a.buffered.length - 1) : 0;
    const duration = !this.needsLoad && Number.isFinite(a.duration) ? a.duration : (this.current?.durationMs ?? 0) / 1000;
    this.emit("timeUpdate", { currentTime, duration, buffered });
    this.tellPosition(currentTime, duration);
  }

  /** Lo último que se contó al sistema: él mismo hace avanzar la posición, solo hay que corregirla. */
  private told = { position: 0, duration: 0, playing: false, at: 0 };
  private tellPosition(position: number, duration: number) {
    if (this.nativeAudio || !("mediaSession" in navigator) || !(duration > 0) || position > duration) return;
    const now = performance.now();
    const { told } = this;
    const guess = told.position + (told.playing ? (now - told.at) / 1000 : 0);
    if (told.duration === duration && told.playing === this.isPlaying && Math.abs(guess - position) < 1.5) return;
    this.told = { position, duration, playing: this.isPlaying, at: now };
    try {
      navigator.mediaSession.setPositionState({ duration, position, playbackRate: 1 });
    } catch {
      /* algunos WebViews no lo implementan */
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
  /** Reemplaza la lista de reproducción y empieza en `index`. «A continuación» se conserva. */
  async playQueue(tracks: TrackRow[], index: number, context: QueueContext, keepUpNext = true) {
    const mine = keepUpNext ? this.upNextList : [];
    this.consecutiveFailures = 0;
    this.base = [...tracks];
    this.context = context;
    const first = tracks[index];
    const list = this.shuffleOn && first ? [first, ...shuffled(tracks.filter((_, i) => i !== index))] : [...tracks];
    const at = this.shuffleOn && first ? 0 : index;
    this.fromUpNext = false;
    this.lastOfList = null;
    this.ghost = null;
    this.index = -1;
    this.queue = [...list.slice(0, at + 1), ...mine, ...list.slice(at + 1)];
    this.upNext = mine.length;
    this.index = at; // «A continuación» ya está detrás de la que va a sonar
    await this.playIndex(at);
  }

  /** Pistas añadidas a mano que suenan antes de seguir con la lista. */
  get upNextList(): TrackRow[] {
    const at = this.nextAt;
    return this.queue.slice(at, at + this.upNext);
  }
  /** ¿La posición `i` de la cola es de «A continuación» (o la actual, si salió de ahí)? */
  isUpNext(i: number): boolean {
    if (i === this.index) return this.fromUpNext;
    const at = this.nextAt;
    return i >= at && i < at + this.upNext;
  }
  private get nextAt() {
    return this.index >= 0 ? this.index + 1 : Math.min(this.ghostAt, this.queue.length);
  }
  /** La lista de reproducción sola, sin «A continuación». */
  private get listOnly(): TrackRow[] {
    return this.queue.filter((_, i) => !this.isUpNext(i));
  }

  /** Recoloca todo alrededor de `track`, que pasa a ser la actual. */
  private arrive(track: TrackRow) {
    const at = this.queue.indexOf(track);
    if (at < 0 || at === this.index) return;
    const manual = this.isUpNext(at);
    const mine = this.upNextList.filter((t) => t !== track);
    const list = this.listOnly;
    const cur = this.index >= 0 && !this.fromUpNext ? this.queue[this.index] : null;
    if (cur) this.lastOfList = cur;
    const ghostAt = this.index < 0 ? this.nextAt : -1;
    this.ghost = null;
    this.fromUpNext = manual;
    this.upNext = mine.length;
    if (manual) {
      // Suena entre la última de la lista y la que le sigue.
      const last = this.lastOfList ? list.indexOf(this.lastOfList) : -1;
      const cut = last >= 0 ? last + 1 : Math.max(0, Math.min(ghostAt, list.length));
      this.queue = [...list.slice(0, cut), track, ...mine, ...list.slice(cut)];
      this.index = cut;
    } else {
      const i = list.indexOf(track);
      this.queue = [...list.slice(0, i + 1), ...mine, ...list.slice(i + 1)];
      this.index = i;
    }
  }

  /** Pone `list` como lista de reproducción sin mover la pista actual ni «A continuación». */
  private relist(list: TrackRow[], cur: TrackRow | null, mine: TrackRow[]) {
    this.upNext = mine.length;
    if (cur && this.fromUpNext) {
      const cut = this.lastOfList ? list.findIndex((t) => t === this.lastOfList || t.id === this.lastOfList!.id) + 1 : 0;
      this.queue = [...list.slice(0, cut), cur, ...mine, ...list.slice(cut)];
      this.index = cut;
      this.lastOfList = list[cut - 1] ?? null;
      return;
    }
    let i = cur ? list.indexOf(cur) : -1;
    if (cur && i < 0) i = list.findIndex((t) => t.id === cur.id);
    if (cur && i < 0) {
      // La que suena ya no está en la lista: sigue sonando y luego continúa en su hueco.
      this.ghostAt = Math.min(this.index >= 0 ? this.index : this.ghostAt, list.length);
      this.ghost = cur;
      this.index = -1;
      this.queue = [...list.slice(0, this.ghostAt), ...mine, ...list.slice(this.ghostAt)];
      return;
    }
    if (cur) this.ghost = null;
    this.index = i;
    this.queue = [...list.slice(0, i + 1), ...mine, ...list.slice(i + 1)];
    if (i < 0) this.ghostAt = 0;
  }

  /** Añadidas al final de la lista a mano (o por la radio automática). */
  private added = new WeakSet<TrackRow>();

  /** Sustituye la lista (la playlist se editó) sin interrumpir la pista que suena. */
  replaceQueue(tracks: TrackRow[]) {
    const mine = this.upNextList;
    const cur = this.current;
    // Lo que el usuario añadió al final no es de la playlist: editarla no lo borra.
    this.base = [...tracks, ...this.base.filter((t) => this.added.has(t))];
    this.relist(this.shuffleOn ? this.reshuffled(cur) : [...this.base], cur, mine);
    this.emitQueue();
  }

  /** `base` en el orden barajado que ya había; lo nuevo cae al azar entre lo que falta por sonar. */
  private reshuffled(cur: TrackRow | null): TrackRow[] {
    const left = new Map<number, TrackRow[]>();
    for (const t of this.base) {
      const same = left.get(t.id);
      if (same) same.push(t);
      else left.set(t.id, [t]);
    }
    const list = this.listOnly.map((t) => left.get(t.id)?.shift()).filter((t) => t !== undefined);
    const head = this.fromUpNext ? this.lastOfList : cur;
    const from = head ? list.findIndex((t) => t.id === head.id) + 1 : 0;
    for (const t of [...left.values()].flat()) list.splice(from + Math.floor(Math.random() * (list.length - from + 1)), 0, t);
    return list;
  }

  setShuffle(on: boolean) {
    if (on === this.shuffleOn) return;
    const mine = this.upNextList;
    const cur = this.current;
    const old = this.listOnly;
    this.shuffleOn = on;
    put(SHUFFLE_KEY, on ? "1" : "0");
    let list: TrackRow[];
    if (on) {
      const head = this.fromUpNext ? this.lastOfList : cur;
      const first = head && old.includes(head) ? head : null;
      const rest = shuffled(old.filter((t) => t !== first));
      list = first ? [first, ...rest] : rest;
    } else {
      // Vuelve al orden de origen.
      const known = new Set(this.base);
      list = [...this.base, ...old.filter((t) => !known.has(t))];
    }
    this.relist(list, cur, mine);
    this.emit("modeChange", { shuffle: this.shuffleOn, repeat: this.repeatMode });
    this.emitQueue();
  }

  /** off → all → one → off */
  cycleRepeat(): RepeatMode {
    this.repeatMode = this.repeatMode === "off" ? "all" : this.repeatMode === "all" ? "one" : "off";
    put(REPEAT_KEY, this.repeatMode);
    this.emit("modeChange", { shuffle: this.shuffleOn, repeat: this.repeatMode });
    this.syncNativeNext();
    return this.repeatMode;
  }

  /** Lo primero de «A continuación». Si no suena nada, empieza a reproducir. */
  async playNext(...tracks: TrackRow[]) {
    await this.addUpNext(tracks, true);
  }

  /** Lo último de «A continuación»: detrás de lo ya añadido y antes de seguir con la lista. */
  async queueNext(...tracks: TrackRow[]) {
    await this.addUpNext(tracks, false);
  }

  private async addUpNext(tracks: TrackRow[], first: boolean) {
    if (!tracks.length) return;
    // Copias: la misma pista puede estar a la vez en la lista.
    const copies = tracks.map((t) => ({ ...t }));
    if (!this.current) return this.startWith(copies);
    this.queue.splice(this.nextAt + (first ? 0 : this.upNext), 0, ...copies);
    this.upNext += copies.length;
    this.emitQueue();
  }
  private startWith(tracks: TrackRow[]) {
    return this.playQueue(tracks, 0, { key: "adhoc", coverUrl: tracks[0].coverUrl, name: "Lista de reproducción" });
  }

  /** Vacía «A continuación»; la lista sigue igual. */
  clearUpNext() {
    if (!this.upNext) return;
    this.queue.splice(this.nextAt, this.upNext);
    this.upNext = 0;
    this.emitQueue();
  }

  /** Pasa una pista de la cola al principio de «A continuación». */
  bringNext(i: number) {
    const t = this.queue[i];
    if (!t || i === this.index) return;
    if (!this.isUpNext(i)) return void this.playNext(t);
    this.queue.splice(i, 1);
    this.queue.splice(this.nextAt, 0, t);
    this.emitQueue();
  }

  /** Añade al final de la lista de reproducción. */
  async enqueue(...tracks: TrackRow[]) {
    if (!tracks.length) return;
    const copies = tracks.map((t) => ({ ...t }));
    if (!this.current) return this.startWith(copies);
    copies.forEach((t) => this.added.add(t));
    this.queue.push(...copies);
    this.base.push(...copies);
    this.emitQueue();
  }

  /** Añade varias al final de una vez (radio automática al acabarse la cola). */
  appendTracks(tracks: TrackRow[]) {
    if (!tracks.length || !this.current) return;
    tracks.forEach((t) => this.added.add(t));
    this.queue.push(...tracks);
    this.base.push(...tracks);
    this.emitQueue();
    void this.prefetch(this.nextIndex());
  }

  removeFromQueue(i: number) {
    if (i < 0 || i >= this.queue.length || i === this.index) return;
    const manual = this.isUpNext(i);
    const [t] = this.queue.splice(i, 1);
    if (manual) this.upNext--;
    else {
      this.base = this.base.filter((x) => x !== t);
      if (i < this.index) this.index--;
      else if (this.index < 0 && i < this.ghostAt) this.ghostAt--;
    }
    this.emitQueue();
  }

  private emitQueue() {
    this.emit("queueChange", { queue: this.queue, index: this.index });
    if (!this.loading) this.syncNativeNext();
  }

  /** Posición de la cola que va detrás de la actual, o -1 si no hay más. */
  private nextIndex(): number {
    if (this.nextAt < this.queue.length) return this.nextAt;
    return this.repeatMode === "all" && this.queue.length ? 0 : -1;
  }

  // ---------- Android: siguiente pista en el reproductor nativo ----------
  /**
   * Lo que se le ha dado a ExoPlayer para seguir tras la pista actual. Puede haber cambiado en el
   * mismo instante en que él ya avanzaba: por eso se guarda todo lo ofrecido y no solo lo último.
   */
  private offered = new Map<string, { track: TrackRow; prepared: PreparedTrack }>();
  private nextReq = 0;

  private syncNativeNext() {
    const nat = this.nativeAudio;
    if (!nat || !this.current || this.needsLoad) return;
    const req = ++this.nextReq;
    const i = this.repeatMode === "one" ? -1 : this.nextIndex();
    const t = this.queue[i];
    if (!t || i === this.index) {
      void nat.setNext(null, this.repeatMode === "one");
      return;
    }
    const gen = this.generation;
    prepare(t, true)
      .then((p) => {
        if (req !== this.nextReq || gen !== this.generation || this.queue[i] !== t || !p.streamUrl) return;
        t.videoId = p.videoId;
        t.matchScore = p.score;
        if (p.coverUrl) t.coverUrl = p.coverUrl;
        const token = `${gen}:${i}:${t.id}`;
        this.offered.set(token, { track: t, prepared: p });
        const art = this.artFor(t);
        void nat.setNext(
          { token, url: p.streamUrl, meta: { title: t.title, artist: t.artists, album: this.albumOf(t), artwork: art } },
          false,
        );
      })
      .catch(() => {
        /* sin siguiente preparada: la UI la cargará al acabar la actual */
      });
  }

  /** ExoPlayer ya está tocando la siguiente: ponerse al día sin volver a cargarla. */
  private adoptNativeAdvance(token: string) {
    const n = this.offered.get(token);
    this.offered.clear();
    if (!n) return;
    if (!this.queue.includes(n.track)) return void this.next(); // se quitó de la cola justo al empezar
    this.cancelWait();
    this.needsLoad = false;
    ++this.generation;
    this.arrive(n.track);
    this.consecutiveFailures = 0;
    this.emit("trackChange", { track: n.track, index: this.index, context: this.context });
    this.lastPrepared = n.prepared;
    this.emit("streamInfo", n.prepared);
    this.emitQueue();
    this.emitState();
    void this.prefetch(this.nextIndex());
  }

  private async onEnded() {
    if (this.repeatMode === "one") {
      this.seek(0);
      void this.audio.play().catch(() => {});
      return;
    }
    await this.next();
  }

  private startedAt = -BURST;
  async playIndex(index: number) {
    const track = this.queue[index];
    if (!track) return;
    const hurry = performance.now() - this.startedAt < BURST;
    this.startedAt = performance.now();
    this.arrive(track);
    this.waitTries = 0;
    this.begin(0);
    this.emit("trackChange", { track, index: this.index, context: this.context });
    this.emitQueue();
    this.emitTime();
    await this.load(track, hurry);
  }

  /** Deja el reproductor listo para cargar la pista actual desde `at` segundos. */
  private begin(at: number) {
    ++this.generation;
    this.cancelWait();
    this.offered.clear();
    this.audio.pause();
    this.resumeAt = at;
    this.needsLoad = true;
    this.wanted = true;
    this.setLoading(true);
  }

  /** Prepara y hace sonar `track` desde `resumeAt`. */
  private async load(track: TrackRow, hurry = false) {
    const gen = this.generation;
    this.updateMediaMetadata(track);
    if (hurry) {
      await new Promise((r) => window.setTimeout(r, BURST_WAIT));
      if (gen !== this.generation) return;
    }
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
      this.audio.src = prepared.streamUrl ?? streamUrl(prepared.videoId);
      if (this.resumeAt > 0) this.audio.currentTime = this.resumeAt;
      this.needsLoad = false;
      if (this.nativeAudio) this.updateMediaMetadata(track);
      await this.audio.play();
      if (gen !== this.generation) return;
      this.setLoading(false);
      this.syncNativeNext();
      // Precarga las dos siguientes, de una en una: no compiten entre sí ni con la que está arrancando.
      const next = this.prefetch(this.nextIndex());
      window.setTimeout(async () => {
        await next;
        if (gen === this.generation && this.nextIndex() > 0) void this.prefetch(this.nextIndex() + 1);
      }, 2500);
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
    if (this.retriedGen !== gen || at > this.retriedAt + HEALTHY) {
      this.retriedGen = gen;
      this.retries = 0;
    }
    this.retriedAt = at;
    // También con el código 3: es lo que llega al desconectar los auriculares o el altavoz.
    const attempt = ++this.retries;
    if (attempt > 2 || !track.videoId) return this.fail(track, `El audio no se pudo reproducir (código ${code})`, "media");
    this.setLoading(true);
    const again = () => {
      this.audio.src = `${this.audio.src.split("?")[0]}?retry=${Date.now()}`;
      this.audio.currentTime = at;
      void this.audio.play().catch(() => {});
    };
    if (attempt === 1 && !nat) return again();
    try {
      const p = await api.refreshStream(track.videoId);
      if (gen !== this.generation) return;
      if (nat) {
        if (!p.streamUrl) throw new Error("Sin URL de audio");
        await nat.reload(p.streamUrl, at);
      } else again();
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
    if (++this.consecutiveFailures >= MAX_FAILURES) {
      this.emit("error", { message: "Varias pistas seguidas fallaron; reproducción detenida." });
      return;
    }
    const next = this.nextIndex();
    if (next >= 0 && next !== this.index) void this.playIndex(next);
  }

  // ---------- Sesión anterior ----------
  /** Cola, posición y origen para seguir otro día (ver session.ts). `null` si no hay nada. */
  snapshot(): Session | null {
    if (!this.queue.length || this.index < 0) return null;
    const where = new Map(this.queue.map((t, i) => [t, i]));
    return {
      queue: this.queue,
      base: this.base.map((t) => where.get(t) ?? -1),
      index: this.index,
      position: this.position,
      context: this.context,
      upNext: this.upNext,
      fromUpNext: this.fromUpNext,
    };
  }

  /** Repone una sesión guardada, en pausa. No hace nada si ya hay algo en la cola. */
  restore(s: Session) {
    const track = s.queue[s.index];
    if (this.current || !track) return;
    this.queue = [...s.queue];
    const base = s.base.map((i) => this.queue[i]).filter(Boolean);
    this.index = s.index;
    this.upNext = Math.max(0, Math.min(s.upNext ?? 0, this.queue.length - s.index - 1));
    this.fromUpNext = !!s.fromUpNext;
    this.lastOfList = this.fromUpNext ? (this.queue[s.index - 1] ?? null) : null;
    this.base = base.length ? base : this.listOnly;
    this.context = s.context;
    this.resumeAt = Math.max(0, s.position);
    this.needsLoad = true;
    this.emit("trackChange", { track, index: this.index, context: this.context });
    this.emitQueue();
    this.emitState();
    this.emitTime();
    this.updateMediaMetadata(track);
    // Lo normal al abrir es darle a seguir: que no tenga que esperar a YouTube.
    window.setTimeout(() => this.needsLoad && this.prefetch(this.index), 1500);
  }

  /** Precarga de las siguientes pistas (Ajustes → Reproducción). */
  prefetchEnabled = true;

  private async prefetch(index: number) {
    const t = this.queue[index];
    if (!t || !this.prefetchEnabled) return;
    const gen = this.generation;
    try {
      const p = await prepare(t, true);
      t.videoId = p.videoId;
      t.matchScore = p.score;
      if (p.coverUrl) t.coverUrl = p.coverUrl;
      // Deja descargado el primer trozo: al llegar a esta pista suena al instante.
      await this.spareLine();
      if (gen === this.generation) await api.warmAudio(p.videoId);
    } catch {
      /* se reintentará al llegar a ella */
    }
  }

  /** Con una conexión floja, lo que suena va primero: espera (con tope) a que tenga 20 s de margen. */
  private async spareLine() {
    const a = this.audio;
    for (let i = 0; i < 40 && !this.nativeAudio && !a.paused; i++) {
      const until = a.buffered.length ? a.buffered.end(a.buffered.length - 1) : 0;
      if (until - a.currentTime > 20 || a.duration - until < 1) return;
      await new Promise((r) => window.setTimeout(r, 500));
    }
  }

  play() {
    if (this.current && this.needsLoad) {
      this.waitTries = this.consecutiveFailures = 0;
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
    const at = this.nextIndex();
    if (at >= 0) return this.playIndex(at);
    this.audio.pause();
    this.emitState();
  }
  /** `always`: pasa a la anterior aunque la actual lleve rato (gesto de deslizar). */
  async prev(always = false) {
    // Como en cualquier reproductor: si ya avanzó, vuelve al inicio de la pista.
    if (this.index < 0 && this.ghost) {
      if ((this.position > 3 && !always) || this.ghostAt <= 0) this.seek(0);
      else await this.playIndex(this.ghostAt - 1);
      return;
    }
    if ((this.position > 3 && !always) || this.index <= 0) this.seek(0);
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
    if (!Number.isFinite(v)) return;
    this.level = Math.min(1, Math.max(0, v));
    this.audio.volume = gain(this.level);
    put(VOLUME_KEY, String(this.level));
    this.emit("volumeChange", { volume: this.level });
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

  /** Carátula para el sistema (notificación, teclas multimedia): solo direcciones de Internet. */
  private artFor(t: TrackRow): string | null {
    const url = t.coverUrl ?? this.context?.coverUrl ?? null;
    return url?.startsWith("https://muiska.invalid/") ? null : url;
  }

  /** Lo que el sistema enseña como álbum: el suyo o, si no se sabe, la lista de la que sale. */
  private albumOf(t: TrackRow): string {
    return t.album || (this.context?.key.includes(":") ? this.context.name : "");
  }

  private updateMediaMetadata(t: TrackRow) {
    const art = this.artFor(t);
    const nat = this.nativeAudio;
    if (nat) {
      nat.setMeta({ title: t.title, artist: t.artists, album: this.albumOf(t), artwork: art });
      return;
    }
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.title,
      artist: t.artists,
      album: this.albumOf(t),
      artwork: art ? [{ src: art }] : [],
    });
  }
}
