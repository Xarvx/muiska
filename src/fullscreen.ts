// Pantalla completa (escritorio): carátula, título y lo siguiente a la izquierda, letra en el
// centro, volumen vertical a la derecha y los controles abajo a la derecha. La ventana pasa a
// pantalla completa de verdad; Escape, F11 o el botón la cierran.

import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, coverSrc, type TrackRow } from "./api";
import { lineAt, parseLrc, type LrcLine } from "./lyrics";
import type { Player, RepeatMode } from "./player";

/** Lo que muestra la pantalla completa: el reproductor local o el de otro equipo. */
export interface Source {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: "trackChange" | "timeUpdate" | "playStateChange" | "queueChange" | "modeChange" | "streamInfo", fn: (p: any) => void): () => void;
  readonly current: TrackRow | null;
  readonly queueList: readonly TrackRow[];
  readonly currentIndex: number;
  readonly position: number;
  readonly volume: number;
  readonly isPlaying: boolean;
  readonly shuffle: boolean;
  readonly repeat: RepeatMode;
  readonly queueContext: { coverUrl: string | null } | null;
  toggle(): void;
  prev(): unknown;
  next(): unknown;
  seek(sec: number): void;
  setVolume(v: number): void;
  setShuffle(on: boolean): void;
  cycleRepeat(): unknown;
  /** Al dejar de mostrarla (p. ej. cancelar la suscripción al otro equipo). */
  detach?(): void;
}
import { settings } from "./settings";
import { t as tr } from "./i18n";

const mmss = (sec: number) => {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

export function setupFullscreen(o: { player: Player; button: HTMLButtonElement; onVolume: () => void; intercept?: () => boolean }) {
  const local = o.player as unknown as Source;
  let player: Source = local;
  const bound = new Set<Source>();
  const root = document.getElementById("fs")!;
  const q = <T extends HTMLElement = HTMLElement>(sel: string) => root.querySelector(sel) as T;
  const bg = q("#fs-bg");
  const cover = q<HTMLImageElement>("#fs-cover");
  const title = q("#fs-title");
  const artist = q("#fs-artist");
  const next = q("#fs-next");
  const nextCover = q<HTMLImageElement>("#fs-next-cover");
  const nextTitle = q("#fs-next-title");
  const nextArtist = q("#fs-next-artist");
  const nextWhen = q("#fs-next-when");
  const ring = q<HTMLElement>("#fs-next-ring");
  const lyrics = q("#fs-lyrics");
  const fill = q("#fs-fill");
  const cur = q("#fs-cur");
  const dur = q("#fs-dur");
  const prog = q("#fs-prog");
  const vol = q<HTMLInputElement>("#fs-vol");
  const play = q<HTMLButtonElement>("#fs-play");
  const shuffle = q<HTMLButtonElement>("#fs-shuffle");
  const repeat = q<HTMLButtonElement>("#fs-repeat");

  let open = false;
  let lines: LrcLine[] | null = null;
  let active = -2;
  let lyricsFor = "";
  let duration = 0;

  const isOpen = () => open;

  const where = q("#fs-where");

  /** `source`/`label`: mostrar otro equipo (control remoto) en lugar del local. */
  async function toggle(want = !open, source?: Source, label = "") {
    // Un tema de reproductor activo sustituye esta pantalla (solo para el reproductor local).
    if (want && !open && !source && o.intercept?.()) return;
    if (want && source && source !== player) {
      if (player !== local) player.detach?.();
      player = source;
      bind(source);
      lyricsFor = "\u0000";
      if (open) {
        where.textContent = label;
        paintTrack(player.current);
        paintModes();
        return;
      }
    }
    if (want === open) return;
    open = want;
    if (!open && player !== local) {
      player.detach?.();
      player = local;
    }
    where.textContent = player === local ? "" : label;
    root.classList.toggle("is-remote", player !== local);
    root.hidden = !open;
    document.documentElement.classList.toggle("is-fs", open);
    o.button.setAttribute("aria-pressed", String(open));
    try {
      await getCurrentWindow().setFullscreen(open);
    } catch {
      /* sin permiso o en Android: la vista sigue sirviendo a pantalla de ventana */
    }
    if (open) {
      paintTrack(player.current);
      paintModes();
      vol.value = String(player.volume);
      paintVol();
      paintTime(player.position, duration);
      root.dataset.state = player.isPlaying ? "playing" : "paused";
      wake();
    }
  }

  function paintTrack(t: TrackRow | null) {
    if (!open) return;
    title.textContent = t?.title ?? tr("Nada sonando");
    artist.textContent = t?.artists ?? "";
    const src = coverSrc(t?.coverUrl ?? player.queueContext?.coverUrl ?? null);
    cover.src = src;
    bg.style.backgroundImage = t?.coverUrl ? `url("${src}")` : "";
    paintNext();
    void loadLyrics(t);
  }

  function upcoming(): TrackRow | null {
    const list = player.queueList;
    const i = player.currentIndex;
    if (player.repeat === "one") return player.current;
    return list[i + 1] ?? (player.repeat === "all" ? list[0] ?? null : null);
  }

  function paintNext() {
    const n = upcoming();
    next.hidden = !n;
    if (!n) return;
    nextCover.src = coverSrc(n.coverUrl);
    nextTitle.textContent = n.title;
    nextArtist.textContent = n.artists;
  }

  /** Cuenta atrás en los últimos N segundos (Ajustes → Reproducción). */
  function paintCountdown(t: number) {
    const lead = Number(settings.upNext);
    const left = duration - t;
    const on = lead > 0 && duration > 0 && left <= lead && left > 0 && !!upcoming();
    next.classList.toggle("is-soon", on);
    nextWhen.textContent = on ? `EN ${Math.ceil(left)} S` : "A CONTINUACIÓN";
    ring.style.setProperty("--p", on ? String(1 - left / lead) : "0");
  }

  async function loadLyrics(t: TrackRow | null) {
    const key = t ? `${t.videoId ?? ""}|${t.title}|${t.artists}` : "";
    if (key === lyricsFor) return;
    lyricsFor = key;
    lines = null;
    active = -2;
    if (!t) {
      lyrics.replaceChildren();
      return;
    }
    lyrics.replaceChildren(msg("Buscando letra…"));
    try {
      const l = await api.lyrics({ title: t.title, artists: t.artists, album: t.album, durationMs: t.durationMs, videoId: t.videoId });
      if (lyricsFor !== key) return;
      if (l?.synced) {
        lines = parseLrc(l.synced);
        lyrics.replaceChildren(
          ...lines.map((ln) => {
            const p = document.createElement("p");
            p.className = "fs__line" + (ln.text ? "" : " fs__line--gap");
            p.textContent = ln.text || "♪";
            p.addEventListener("click", () => player.seek(ln.t));
            return p;
          }),
        );
        syncLine(player.position, true);
      } else if (l?.plain) {
        const p = document.createElement("div");
        p.className = "fs__plain";
        p.textContent = l.plain;
        lyrics.replaceChildren(p);
      } else lyrics.replaceChildren(msg("Sin letra para esta canción"));
    } catch {
      if (lyricsFor === key) lyrics.replaceChildren(msg("No se pudo cargar la letra"));
    }
  }

  function msg(text: string) {
    const p = document.createElement("p");
    p.className = "fs__msg";
    p.textContent = text;
    return p;
  }

  function syncLine(t: number, jump = false) {
    if (!lines) return;
    const i = lineAt(lines, t);
    if (i === active) return;
    const kids = lyrics.children;
    kids[active]?.classList.remove("is-on");
    active = i;
    const el = kids[Math.max(0, i)] as HTMLElement | undefined;
    if (i >= 0) el?.classList.add("is-on");
    for (let k = 0; k < kids.length; k++) kids[k].classList.toggle("is-past", k < i);
    // Solo se desplaza la columna de la letra (scrollIntoView movería toda la vista).
    if (el) lyrics.scrollTo({ top: el.offsetTop - lyrics.clientHeight / 2 + el.offsetHeight / 2, behavior: jump ? "auto" : "smooth" });
  }

  function paintTime(t: number, d: number) {
    fill.style.transform = `scaleX(${d > 0 ? Math.min(1, t / d) : 0})`;
    cur.textContent = mmss(t);
    dur.textContent = mmss(d);
  }

  function paintModes() {
    shuffle.setAttribute("aria-pressed", String(player.shuffle));
    repeat.dataset.mode = player.repeat;
    repeat.setAttribute("aria-pressed", String(player.repeat !== "off"));
  }

  const paintVol = () => vol.style.setProperty("--v", `${Number(vol.value) * 100}%`);

  // Los controles se atenúan tras unos segundos sin mover el ratón.
  let idle = 0;
  function wake() {
    root.classList.remove("is-idle");
    clearTimeout(idle);
    idle = window.setTimeout(() => root.classList.add("is-idle"), 3000);
  }
  root.addEventListener("pointermove", wake);

  function bind(s: Source) {
    if (bound.has(s)) return;
    bound.add(s);
    s.on("trackChange", ({ track }) => s === player && paintTrack(track));
    s.on("streamInfo", (info) => {
      if (s !== player || !open || !info.coverUrl) return;
      cover.src = coverSrc(info.coverUrl);
      bg.style.backgroundImage = `url("${coverSrc(info.coverUrl)}")`;
    });
    s.on("queueChange", () => s === player && open && paintNext());
    s.on("modeChange", () => {
      if (s !== player || !open) return;
      paintModes();
      paintNext();
    });
    s.on("timeUpdate", ({ currentTime, duration: d }) => {
      if (s !== player) return;
      duration = d;
      if (!open) return;
      paintTime(currentTime, d);
      paintCountdown(currentTime);
      syncLine(currentTime);
    });
    s.on("playStateChange", ({ isPlaying, isLoading }) => {
      if (s !== player) return;
      root.dataset.state = isLoading ? "loading" : isPlaying ? "playing" : "paused";
    });
  }
  bind(local);

  play.addEventListener("click", () => player.toggle());
  q("#fs-prev").addEventListener("click", () => void player.prev());
  q("#fs-next-btn").addEventListener("click", () => void player.next());
  shuffle.addEventListener("click", () => player.setShuffle(!player.shuffle));
  repeat.addEventListener("click", () => player.cycleRepeat());
  q("#fs-exit").addEventListener("click", () => void toggle(false));
  next.addEventListener("click", () => void player.next());
  vol.addEventListener("input", () => {
    player.setVolume(Number(vol.value));
    paintVol();
    if (player === local) o.onVolume();
  });
  prog.addEventListener("click", (e) => {
    const r = prog.getBoundingClientRect();
    if (duration > 0) player.seek(((e.clientX - r.left) / r.width) * duration);
  });
  o.button.addEventListener("click", () => void toggle());
  document.addEventListener("keydown", (e) => {
    if ((e.target as HTMLElement).closest("input:not([type=range]), textarea")) return;
    if (e.key === "F11") {
      e.preventDefault();
      void toggle();
    } else if (open && e.key === "Escape") {
      void toggle(false);
    }
  });

  return {
    toggle,
    isOpen,
    syncVolume: () => ((vol.value = String(player.volume)), paintVol()),
    /** El otro equipo cambió algo que no llega por eventos (volumen). */
    refresh: () => {
      if (!open) return;
      vol.value = String(player.volume);
      paintVol();
    },
  };
}
