// Android: el audio lo reproduce Media3 en un servicio nativo (sigue sonando con la
// pantalla apagada y tiene controles en la notificación). Esta clase imita la parte de
// HTMLAudioElement que usa `Player`, así la cola y los eventos son iguales en todas
// las plataformas.
import { invoke } from "@tauri-apps/api/core";

export const IS_ANDROID = /Android/i.test(navigator.userAgent);

/** Lo que `Player` necesita de un elemento de audio. */
export interface AudioLike extends EventTarget {
  src: string;
  currentTime: number;
  readonly duration: number;
  readonly paused: boolean;
  readonly buffered: { length: number; end(i: number): number };
  readonly error: { code: number } | null;
  volume: number;
  preload: string;
  play(): Promise<void>;
  pause(): void;
}

export interface TrackMeta {
  title: string;
  artist: string;
  album: string;
  artwork: string | null;
}

interface StateEvent {
  type: "state";
  playing: boolean;
  playWhenReady: boolean;
  buffering: boolean;
  ended: boolean;
  positionMs: number;
  durationMs: number;
  bufferedMs: number;
}
type NativeEvent =
  | StateEvent
  | { type: "error"; http: number; offline?: boolean; message: string }
  | { type: "remote"; action: "next" | "prev" }
  | { type: "advanced"; token: string };

export const native = (cmd: string, args: Record<string, unknown> = {}) => invoke("native_call", { cmd, args });

export class NativeAudio extends EventTarget implements AudioLike {
  preload = "auto";
  /** Código HTTP del último fallo (403 = URL caducada/revocada). */
  lastHttp = 0;
  /** El último fallo fue por falta de conexión. */
  offline = false;
  error: { code: number } | null = null;
  /** «Siguiente»/«anterior» desde la notificación o los auriculares. */
  onRemote: ((action: "next" | "prev") => void) | null = null;
  /** ExoPlayer pasó por su cuenta a la siguiente pista ya preparada (`token` de `setNext`). */
  onAdvance: ((token: string) => void) | null = null;
  private nextUrl: string | null = null;

  private url = "";
  private meta: TrackMeta = { title: "", artist: "", album: "", artwork: null };
  private pos = 0;
  private dur = NaN;
  private buf = 0;
  private playing = false;
  private wantPlay = false;
  private buffering = false;
  private ended = false;
  private vol = 1;

  constructor() {
    super();
    (window as unknown as { __muiskaNative: (e: NativeEvent) => void }).__muiskaNative = (e) => this.onNative(e);
  }

  private fire(type: string) {
    this.dispatchEvent(new Event(type));
  }

  private onNative(e: NativeEvent) {
    if (e.type === "remote") return this.onRemote?.(e.action);
    if (e.type === "advanced") {
      if (this.nextUrl) this.url = this.nextUrl;
      this.nextUrl = null;
      this.pos = 0;
      this.dur = NaN;
      this.ended = false;
      this.error = null;
      return this.onAdvance?.(e.token);
    }
    if (e.type === "error") {
      this.lastHttp = e.http;
      this.offline = Boolean(e.offline);
      // 2 = red (incluye 403 de googlevideo), 4 = formato/fuente.
      this.error = { code: e.http ? 2 : 4 };
      this.playing = false;
      this.fire("pause");
      this.fire("error");
      return;
    }
    const wasPlaying = this.playing;
    const wasWaiting = this.buffering;
    this.pos = e.positionMs / 1000;
    const dur = e.durationMs > 0 ? e.durationMs / 1000 : NaN;
    if (dur !== this.dur && !(Number.isNaN(dur) && Number.isNaN(this.dur))) {
      this.dur = dur;
      this.fire("durationchange");
    }
    this.buf = e.bufferedMs / 1000;
    this.playing = e.playing;
    this.wantPlay = e.playWhenReady;
    this.buffering = e.buffering && e.playWhenReady;
    this.fire("timeupdate");
    this.fire("progress");
    if (this.playing !== wasPlaying) this.fire(this.playing ? "play" : "pause");
    if (this.buffering && !wasWaiting) this.fire("waiting");
    if (this.playing && (wasWaiting || !wasPlaying)) this.fire("playing");
    if (e.ended && !this.ended) {
      this.ended = true;
      this.fire("ended");
    } else if (!e.ended) this.ended = false;
  }

  get src() {
    return this.url;
  }
  /** Cambiar la fuente carga la pista en el reproductor nativo (sin empezar aún). */
  set src(url: string) {
    this.url = url;
    this.error = null;
    this.lastHttp = 0;
    this.offline = false;
    this.pos = 0;
    this.dur = NaN;
    this.ended = false;
    this.pendingLoad = true;
  }
  private pendingLoad = false;

  /**
   * Deja la siguiente pista en la lista del reproductor nativo (o ninguna): así avanza
   * sola aunque Android congele el WebView en segundo plano.
   */
  setNext(next: { token: string; url: string; meta: TrackMeta } | null, repeatOne: boolean) {
    this.nextUrl = next?.url ?? null;
    const args = next ? { token: next.token, url: next.url, ...next.meta, repeatOne } : { repeatOne };
    return native("next", args).catch(() => {});
  }

  /** Datos para la notificación / pantalla de bloqueo. */
  setMeta(meta: TrackMeta) {
    this.meta = meta;
    if (this.url && !this.pendingLoad) void native("metadata", { ...meta }).catch(() => {});
  }

  /** Vuelve a cargar la misma pista con otra URL (la anterior dio 403) sin perder la posición. */
  reload(url: string, at: number) {
    this.url = url;
    this.error = null;
    this.pendingLoad = false;
    return native("load", { url, ...this.meta, startMs: Math.round(at * 1000), play: true });
  }

  get currentTime() {
    return this.pos;
  }
  set currentTime(s: number) {
    this.pos = s;
    if (!this.pendingLoad && this.url) void native("seek", { ms: Math.round(s * 1000) }).catch(() => {});
  }
  get duration() {
    return this.dur;
  }
  get paused() {
    return !this.playing && !this.wantPlay;
  }
  get buffered() {
    const end = this.buf;
    return { length: end > 0 ? 1 : 0, end: () => end };
  }
  get volume() {
    return this.vol;
  }
  set volume(v: number) {
    this.vol = v;
    void native("volume", { value: v }).catch(() => {});
  }

  async play() {
    if (!this.url) return;
    this.wantPlay = true;
    this.fire("play");
    if (this.pendingLoad) {
      this.pendingLoad = false;
      await native("load", { url: this.url, ...this.meta, startMs: Math.round(this.pos * 1000), play: true });
      void native("volume", { value: this.vol }).catch(() => {});
    } else {
      await native("play");
    }
  }

  pause() {
    this.wantPlay = false;
    if (this.url && !this.pendingLoad) void native("pause").catch(() => {});
    if (this.playing) {
      this.playing = false;
    }
    this.fire("pause");
  }
}
