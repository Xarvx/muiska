// Panel de letras: sincronizadas (resalta la línea y sigue a la canción; tocar una
// línea salta allí) o texto plano. Solo se pide la letra con el panel abierto.

import { api, type Lyrics, type TrackRow } from "./api";
import type { Player } from "./player";

export interface LrcLine {
  t: number; // segundos
  text: string;
}

/** LRC → líneas ordenadas. Admite varias marcas por línea y `[offset:±ms]`. */
export function parseLrc(lrc: string): LrcLine[] {
  let offset = 0;
  const out: LrcLine[] = [];
  for (const raw of lrc.split(/\r?\n/)) {
    const off = raw.match(/^\[offset:\s*([+-]?\d+)\]/i);
    if (off) {
      offset = Number(off[1]) / 1000;
      continue;
    }
    const stamps: number[] = [];
    let rest = raw;
    for (;;) {
      const m = rest.match(/^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/);
      if (!m) break;
      const frac = m[3] ? Number(m[3]) / 10 ** m[3].length : 0;
      stamps.push(Number(m[1]) * 60 + Number(m[2]) + frac);
      rest = rest.slice(m[0].length);
    }
    const text = rest.trim();
    for (const t of stamps) out.push({ t: Math.max(0, t - offset), text });
  }
  out.sort((a, b) => a.t - b.t);
  // Huecos vacíos seguidos sobran: se deja uno (marca de pausa instrumental).
  return out.filter((l, i) => l.text || (i > 0 && out[i - 1].text));
}

/** Índice de la línea que suena en `t` (-1 antes de la primera). */
export function lineAt(lines: LrcLine[], t: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].t <= t + 0.15) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

type State = { kind: "idle" } | { kind: "loading" } | { kind: "none" } | { kind: "error"; msg: string } | { kind: "ok"; lyrics: Lyrics; lines: LrcLine[] | null };

export function setupLyrics(o: { player: Player; panel: HTMLElement; button: HTMLButtonElement; onOpen?: () => void }) {
  const { player, panel, button } = o;
  const body = panel.querySelector<HTMLElement>(".lyrics__body")!;
  const meta = panel.querySelector<HTMLElement>(".lyrics__meta")!;
  const title = panel.querySelector<HTMLElement>(".lyrics__song")!;
  let state: State = { kind: "idle" };
  let forTrack: string | null = null;
  let active = -1;
  let userScrollUntil = 0;
  let req = 0;

  const keyOf = (t: TrackRow) => `${t.id}:${t.title}`;

  function render() {
    active = -1;
    const t = player.current;
    title.textContent = t ? `${t.title} — ${t.artists}` : "";
    const msg = (text: string, retry = false) => {
      const p = document.createElement("p");
      p.className = "lyrics__msg";
      p.textContent = text;
      const nodes: HTMLElement[] = [p];
      if (retry) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "btn-ghost";
        b.textContent = "Buscar de nuevo";
        b.addEventListener("click", () => void load(true));
        nodes.push(b);
      }
      body.replaceChildren(...nodes);
    };
    meta.textContent = "";
    body.classList.toggle("is-synced", state.kind === "ok" && !!state.lines);
    if (!t) return msg("No suena nada.");
    if (state.kind === "loading") return msg("Buscando la letra…");
    if (state.kind === "none") return msg("No encontramos la letra de esta canción.", true);
    if (state.kind === "error") return msg(state.msg, true);
    if (state.kind !== "ok") return;
    const { lyrics, lines } = state;
    meta.textContent = [lyrics.synced ? "SINCRONIZADA" : "TEXTO", lyrics.provider.toUpperCase(), lyrics.source ?? ""]
      .filter(Boolean)
      .join(" · ");
    if (lines) {
      body.replaceChildren(
        ...lines.map((l, i) => {
          const p = document.createElement("p");
          p.className = "ly" + (l.text ? "" : " ly--gap");
          p.dataset.i = String(i);
          p.textContent = l.text || "♪";
          return p;
        }),
      );
      sync(player.position, true);
    } else {
      body.replaceChildren(
        ...(lyrics.plain ?? "").split(/\n{2,}/).map((stanza) => {
          const p = document.createElement("p");
          p.className = "ly ly--plain";
          p.textContent = stanza;
          return p;
        }),
      );
    }
  }

  async function load(force = false) {
    const t = player.current;
    if (!t) {
      forTrack = null;
      state = { kind: "idle" };
      return render();
    }
    const key = keyOf(t);
    if (!force && key === forTrack && state.kind !== "error") return;
    forTrack = key;
    const my = ++req;
    state = { kind: "loading" };
    render();
    try {
      const l = await api.lyrics(
        { title: t.title, artists: t.artists, album: t.album, durationMs: t.durationMs, videoId: t.videoId },
        force,
      );
      if (my !== req) return;
      state = l ? { kind: "ok", lyrics: l, lines: l.synced ? parseLrc(l.synced) : null } : { kind: "none" };
      if (state.kind === "ok" && state.lines && !state.lines.length) state = l?.plain ? { kind: "ok", lyrics: l, lines: null } : { kind: "none" };
    } catch (err) {
      if (my !== req) return;
      state = { kind: "error", msg: "No se pudo consultar a los proveedores de letras." };
      console.warn(err);
    }
    render();
  }

  function sync(t: number, instant = false) {
    if (state.kind !== "ok" || !state.lines || panel.hidden) return;
    const i = lineAt(state.lines, t);
    if (i === active) return;
    body.querySelector(".ly.is-active")?.classList.remove("is-active");
    body.querySelectorAll(".ly.is-past").forEach((n) => n.classList.remove("is-past"));
    active = i;
    const nodes = body.querySelectorAll<HTMLElement>(".ly");
    for (let k = 0; k < i; k++) nodes[k]?.classList.add("is-past");
    const cur = nodes[i];
    if (!cur) return;
    cur.classList.add("is-active");
    if (Date.now() > userScrollUntil) {
      const top = cur.offsetTop - body.clientHeight * 0.38;
      body.scrollTo({ top, behavior: instant ? "auto" : "smooth" });
    }
  }

  function toggle(open = panel.hidden) {
    panel.hidden = !open;
    button.setAttribute("aria-pressed", String(open));
    if (open) {
      o.onOpen?.();
      void load();
      render();
      ctl.dataset.state = player.isPlaying ? "playing" : "paused";
      paintTime(player.position, 0);
    }
  }

  // El usuario lee por su cuenta: no le movemos la letra durante unos segundos.
  for (const ev of ["wheel", "touchmove"]) body.addEventListener(ev, () => (userScrollUntil = Date.now() + 4000), { passive: true });
  body.addEventListener("click", (e) => {
    const p = (e.target as HTMLElement).closest<HTMLElement>(".ly");
    if (!p || state.kind !== "ok" || !state.lines) return;
    const l = state.lines[Number(p.dataset.i)];
    if (l) {
      userScrollUntil = 0;
      player.seek(l.t);
    }
  });
  button.addEventListener("click", () => toggle());
  panel.querySelector(".lyrics__close")?.addEventListener("click", () => toggle(false));
  player.on("trackChange", () => {
    if (!panel.hidden) void load();
    else forTrack = null;
  });
  window.addEventListener("online", () => {
    if (!panel.hidden && state.kind === "error") void load();
  });
  player.on("timeUpdate", ({ currentTime, duration }) => {
    sync(currentTime);
    paintTime(currentTime, duration);
  });

  // Controles propios (solo se ven en móvil, donde el panel tapa la barra).
  const ctl = panel.querySelector<HTMLElement>(".lyrics__ctl")!;
  const playBtn = ctl.querySelector<HTMLButtonElement>(".lyrics__play")!;
  const prog = ctl.querySelector<HTMLElement>(".lyrics__prog")!;
  const fill = ctl.querySelector<HTMLElement>(".lyrics__fill")!;
  const cur = ctl.querySelector<HTMLElement>(".lyrics__cur")!;
  const dur = ctl.querySelector<HTMLElement>(".lyrics__dur")!;
  let lastDur = 0;
  const mmss = (s: number) => {
    const t = Math.max(0, Math.floor(s));
    return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
  };
  function paintTime(t: number, d: number) {
    if (panel.hidden) return;
    lastDur = d > 0 ? d : (player.current?.durationMs ?? 0) / 1000;
    fill.style.transform = `scaleX(${lastDur > 0 ? Math.min(1, t / lastDur) : 0})`;
    cur.textContent = mmss(t);
    dur.textContent = mmss(lastDur);
  }
  player.on("playStateChange", ({ isPlaying, isLoading }) => {
    ctl.dataset.state = isLoading ? "loading" : isPlaying ? "playing" : "paused";
    playBtn.setAttribute("aria-label", isPlaying ? "Pausa" : "Reproducir");
  });
  playBtn.addEventListener("click", () => player.toggle());
  prog.addEventListener("click", (e) => {
    const r = prog.getBoundingClientRect();
    if (lastDur > 0 && r.width > 0) player.seek(((e.clientX - r.left) / r.width) * lastDur);
  });

  return { toggle, isOpen: () => !panel.hidden };
}
