// Control entre dispositivos de la red local.
//
// Mensajes (JSON, por el canal TCP que mantiene Rust):
//   {t:"sub"} / {t:"unsub"}          quiero / ya no quiero tu estado
//   {t:"state", s}                    estado de reproducción (a los suscritos, ~1 por segundo)
//   {t:"cmd", a, v?}                  orden: toggle, play, pause, next, prev, seek, vol, shuffle, repeat
//   {t:"load", tracks, index, pos, play, name}  reproduce esta cola (traspaso o grupo)
//   {t:"sync", videoId, pos, playing} el líder del grupo marca el paso
//   {t:"leave"}                       el líder disolvió el grupo
//
// Rust solo reenvía; aquí se decide qué hace el reproductor local con cada mensaje.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { toTrackRow, type TrackRow } from "./api";
import type { Source } from "./fullscreen";
import type { Player, RepeatMode } from "./player";

export interface LanDevice {
  id: string;
  name: string;
  platform: string;
  addr: string | null;
  online: boolean;
  paired: boolean;
  connected: boolean;
}
export interface LanStatus {
  enabled: boolean;
  id: string;
  name: string;
  port: number | null;
  ips: string[];
  code: string | null;
}

export const lan = {
  status: () => invoke<LanStatus>("lan_status"),
  enable: (on: boolean) => invoke<LanStatus>("lan_enable", { on }),
  setName: (name: string) => invoke<LanStatus>("lan_set_name", { name }),
  devices: () => invoke<LanDevice[]>("lan_devices"),
  startPairing: () => invoke<string>("lan_start_pairing"),
  pair: (addr: string, code: string) => invoke<{ id: string; name: string }>("lan_pair", { addr, code }),
  connect: (id: string) => invoke<void>("lan_connect", { id }),
  send: (id: string, msg: unknown) => invoke<void>("lan_send", { id, msg }),
  forget: (id: string) => invoke<void>("lan_forget", { id }),
};

interface WireTrack {
  videoId: string;
  title: string;
  artists: string;
  album: string | null;
  durationMs: number;
  coverUrl: string | null;
}
interface WireState {
  track: WireTrack | null;
  next: WireTrack | null;
  isPlaying: boolean;
  isLoading: boolean;
  pos: number;
  dur: number;
  vol: number;
  shuffle: boolean;
  repeat: RepeatMode;
  ctx: string | null;
}

const wire = (t: TrackRow | null | undefined): WireTrack | null =>
  t?.videoId ? { videoId: t.videoId, title: t.title, artists: t.artists, album: t.album, durationMs: t.durationMs, coverUrl: t.coverUrl } : null;

/** Diferencia máxima tolerada en grupo antes de corregir la posición. */
const DRIFT = 1.5;

export function setupRemote(o: {
  player: Player;
  toast: (text: string, tone?: "ok" | "error") => void;
  /** Abrir el modo simple mostrando otro equipo. */
  showRemote: (src: Source, label: string) => void;
}) {
  const { player, toast } = o;
  const subscribers = new Set<string>();
  const group = new Set<string>();
  let names = new Map<string, string>();
  /** Si sigo a un líder de grupo: su id. */
  let leader: string | null = null;

  const send = (id: string, msg: unknown) => lan.send(id, msg).catch(() => {
    subscribers.delete(id);
  });

  async function ensure(id: string) {
    await lan.connect(id);
  }

  // ---------- Estado hacia quien lo pide ----------
  function snapshot(): WireState {
    const q = player.queueList;
    const i = player.currentIndex;
    return {
      track: wire(player.current),
      next: wire(q[i + 1]),
      isPlaying: player.isPlaying,
      isLoading: false,
      pos: player.position,
      dur: (player.current?.durationMs ?? 0) / 1000,
      vol: player.volume,
      shuffle: player.shuffle,
      repeat: player.repeat,
      ctx: player.queueContext?.name ?? null,
    };
  }
  let lastDur = 0;
  let loading = false;
  function pushState() {
    if (!subscribers.size) return;
    const s = snapshot();
    if (lastDur > 0) s.dur = lastDur;
    s.isLoading = loading;
    for (const id of subscribers) void send(id, { t: "state", s });
  }
  let lastPush = 0;
  player.on("timeUpdate", ({ duration }) => {
    lastDur = duration;
    const now = Date.now();
    if (now - lastPush > 1000) {
      lastPush = now;
      pushState();
    }
  });
  player.on("trackChange", () => pushState());
  player.on("streamInfo", () => {
    pushState();
    syncGroupTrack();
  });
  player.on("playStateChange", ({ isLoading }) => {
    loading = isLoading;
    pushState();
    syncGroupPos();
  });
  player.on("modeChange", () => pushState());
  player.on("queueChange", () => pushState());

  // ---------- Grupo: yo marco el paso ----------
  function queueFromHere(): WireTrack[] {
    const q = player.queueList;
    const i = Math.max(0, player.currentIndex);
    return q.slice(i, i + 60).map(wire).filter((t): t is WireTrack => !!t);
  }
  let groupVideo = "";
  function syncGroupTrack() {
    const cur = player.current?.videoId;
    if (!group.size || !cur || cur === groupVideo) return;
    groupVideo = cur;
    const msg = { t: "load", tracks: queueFromHere(), index: 0, pos: player.position, play: player.isPlaying || loading, name: player.queueContext?.name ?? "Grupo" };
    for (const id of group) void send(id, msg);
  }
  function syncGroupPos() {
    const v = player.current?.videoId;
    if (!group.size || !v) return;
    for (const id of group) void send(id, { t: "sync", videoId: v, pos: player.position, playing: player.isPlaying });
  }
  setInterval(() => {
    if (group.size && player.isPlaying) syncGroupPos();
  }, 4000);

  async function joinGroup(id: string) {
    await ensure(id);
    group.add(id);
    groupVideo = "";
    syncGroupTrack();
  }
  function leaveGroup(id: string) {
    if (!group.delete(id)) return;
    void send(id, { t: "leave" });
  }

  /** Pasar lo que suena a otro equipo y controlarlo desde aquí. */
  async function transfer(id: string) {
    await ensure(id);
    const tracks = queueFromHere();
    if (!tracks.length) throw new Error("No hay nada que pasar");
    await lan.send(id, { t: "load", tracks, index: 0, pos: player.position, play: true, name: player.queueContext?.name ?? "Muiska" });
    player.pause();
    for (const g of [...group]) leaveGroup(g);
    await control(id);
  }

  // ---------- Recibir ----------
  function load(tracks: WireTrack[], index: number, pos: number, play: boolean, name: string) {
    const rows = tracks.filter((t) => t?.videoId).map((t, i) => toTrackRow(t, i));
    if (!rows.length) return;
    void player.playQueue(rows, Math.min(index, rows.length - 1), { key: "lan", coverUrl: rows[0].coverUrl, name }, false).then(() => {
      if (pos > 2) player.seek(pos);
      if (!play) player.pause();
    });
  }

  function onCommand(a: string, v: unknown) {
    switch (a) {
      case "toggle":
        return player.toggle();
      case "play":
        return player.play();
      case "pause":
        return player.pause();
      case "next":
        return void player.next();
      case "prev":
        return void player.prev();
      case "seek":
        return player.seek(Number(v) || 0);
      case "vol":
        player.setVolume(Number(v));
        return pushState();
      case "shuffle":
        return player.setShuffle(Boolean(v));
      case "repeat":
        player.cycleRepeat();
        return;
    }
  }

  void listen<{ from: string; msg: Record<string, unknown> }>("lan-message", (e) => {
    const { from, msg } = e.payload;
    switch (msg.t) {
      case "sub":
        subscribers.add(from);
        pushState();
        break;
      case "unsub":
        subscribers.delete(from);
        break;
      case "cmd":
        onCommand(String(msg.a), msg.v);
        break;
      case "load":
        leader = from;
        load(msg.tracks as WireTrack[], Number(msg.index) || 0, Number(msg.pos) || 0, msg.play !== false, String(msg.name ?? "Muiska"));
        toast(`Reproduciendo desde ${names.get(from) ?? "otro dispositivo"}`, "ok");
        break;
      case "sync": {
        if (leader !== from) break;
        const cur = player.current?.videoId;
        if (cur !== msg.videoId) break;
        const pos = Number(msg.pos) || 0;
        if (Math.abs(player.position - pos) > DRIFT) player.seek(pos);
        if (msg.playing && !player.isPlaying) player.play();
        if (!msg.playing && player.isPlaying) player.pause();
        break;
      }
      case "leave":
        if (leader === from) leader = null;
        break;
      case "state":
        remotes.get(from)?.apply(msg.s as WireState);
        break;
    }
  });

  // ---------- Controlar otro equipo ----------
  const remotes = new Map<string, RemoteSource>();
  async function control(id: string) {
    await ensure(id);
    let r = remotes.get(id);
    if (!r) remotes.set(id, (r = new RemoteSource(id)));
    r.attach();
    o.showRemote(r, `CONTROLANDO ${(names.get(id) ?? "OTRO EQUIPO").toUpperCase()}`);
  }

  async function refreshNames() {
    try {
      names = new Map((await lan.devices()).map((d) => [d.id, d.name]));
    } catch {
      /* sin red local */
    }
  }
  void listen("lan-devices", () => void refreshNames());
  void refreshNames();

  return {
    transfer,
    joinGroup,
    leaveGroup,
    control,
    inGroup: (id: string) => group.has(id),
    groupSize: () => group.size,
  };
}

/** Reproductor de otro equipo visto como fuente para la pantalla completa. */
class RemoteSource implements Source {
  private handlers = new Map<string, Set<(p: unknown) => void>>();
  private s: WireState | null = null;
  private at = 0;
  private row: TrackRow | null = null;
  private nextRow: TrackRow | null = null;
  private timer = 0;
  queueContext = null;

  constructor(private id: string) {}

  on(event: string, fn: (p: never) => void) {
    let set = this.handlers.get(event);
    if (!set) this.handlers.set(event, (set = new Set()));
    set.add(fn as (p: unknown) => void);
    return () => set!.delete(fn as (p: unknown) => void);
  }
  private emit(event: string, p: unknown) {
    this.handlers.get(event)?.forEach((f) => f(p));
  }

  attach() {
    void lan.send(this.id, { t: "sub" }).catch(() => {});
    clearInterval(this.timer);
    // Entre estados, la posición avanza sola para que la letra no vaya a saltos.
    this.timer = window.setInterval(() => {
      if (this.s?.isPlaying) this.emit("timeUpdate", { currentTime: this.position, duration: this.s.dur, buffered: 0 });
    }, 250);
  }
  detach() {
    clearInterval(this.timer);
    void lan.send(this.id, { t: "unsub" }).catch(() => {});
  }

  apply(s: WireState) {
    const prev = this.s;
    this.s = s;
    this.at = performance.now();
    if (s.track?.videoId !== prev?.track?.videoId || s.track?.title !== prev?.track?.title) {
      this.row = s.track ? toTrackRow(s.track, 0) : null;
      this.emit("trackChange", { track: this.row, index: 0, context: null });
    }
    if (s.next?.videoId !== prev?.next?.videoId) {
      this.nextRow = s.next ? toTrackRow(s.next, 1) : null;
      this.emit("queueChange", {});
    }
    if (s.shuffle !== prev?.shuffle || s.repeat !== prev?.repeat) this.emit("modeChange", {});
    if (s.isPlaying !== prev?.isPlaying || s.isLoading !== prev?.isLoading) this.emit("playStateChange", { isPlaying: s.isPlaying, isLoading: s.isLoading });
    this.emit("timeUpdate", { currentTime: this.position, duration: s.dur, buffered: 0 });
  }

  get current() {
    return this.row;
  }
  get queueList() {
    return this.nextRow ? [this.row!, this.nextRow] : this.row ? [this.row] : [];
  }
  get currentIndex() {
    return 0;
  }
  get position() {
    if (!this.s) return 0;
    const run = this.s.isPlaying ? (performance.now() - this.at) / 1000 : 0;
    return Math.min(this.s.dur || Infinity, this.s.pos + run);
  }
  get volume() {
    return this.s?.vol ?? 1;
  }
  get isPlaying() {
    return !!this.s?.isPlaying;
  }
  get shuffle() {
    return !!this.s?.shuffle;
  }
  get repeat(): RepeatMode {
    return this.s?.repeat ?? "off";
  }

  private cmd(a: string, v?: unknown) {
    void lan.send(this.id, { t: "cmd", a, v }).catch(() => {});
  }
  toggle() {
    this.cmd("toggle");
  }
  prev() {
    this.cmd("prev");
  }
  next() {
    this.cmd("next");
  }
  seek(sec: number) {
    this.cmd("seek", sec);
    if (this.s) {
      this.s.pos = sec;
      this.at = performance.now();
    }
  }
  setVolume(v: number) {
    this.cmd("vol", v);
  }
  setShuffle(on: boolean) {
    this.cmd("shuffle", on);
  }
  cycleRepeat() {
    this.cmd("repeat");
  }
}
