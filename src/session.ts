// Seguir donde se dejó: guarda la cola y la posición, y las repone (en pausa) al abrir la app.
import { adhocRow, type TrackRow } from "./api";
import type { Player, Session } from "./player";

const QUEUE_KEY = "muiska.session";
const POS_KEY = "muiska.session.pos";
/** Con colas enormes se guarda una ventana alrededor de lo que suena. */
const MAX_TRACKS = 2000;
const POS_EVERY = 5000;

function save(player: Player) {
  const s = player.snapshot();
  if (!s) return;
  const from = Math.max(0, Math.min(s.index - 50, s.queue.length - MAX_TRACKS));
  const queue = s.queue.slice(from, from + MAX_TRACKS);
  const base = s.base.map((i) => i - from).filter((i) => i >= 0 && i < queue.length);
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify({ queue, base, index: s.index - from, context: s.context, upNext: s.upNext, fromUpNext: s.fromUpNext }));
  } catch {
    localStorage.removeItem(QUEUE_KEY); // sin espacio: mejor nada que una sesión a medias
  }
}

function load(): Session | null {
  try {
    const s = JSON.parse(localStorage.getItem(QUEUE_KEY) ?? "null");
    if (!s || !Array.isArray(s.queue) || !s.queue.length) return null;
    const rows = (s.queue as TrackRow[]).filter((t) => t && typeof t.title === "string" && typeof t.id === "number");
    const index = Number(s.index);
    if (rows.length !== s.queue.length || !rows[index]) return null;
    return {
      // Las pistas sueltas (id < 0) reciben un id nuevo: los de esta sesión empiezan de cero.
      queue: rows.map((t) => (t.id < 0 ? adhocRow(t) : t)),
      base: Array.isArray(s.base) ? s.base.filter((i: unknown) => typeof i === "number") : [],
      index,
      upNext: Number(s.upNext) || 0,
      fromUpNext: s.fromUpNext === true,
      position: Number(localStorage.getItem(POS_KEY)) || 0,
      context: s.context && typeof s.context.key === "string" ? s.context : null,
    };
  } catch {
    return null;
  }
}

/** Llamar cuando todos los demás ya escuchan al reproductor. */
export function setupSession(player: Player) {
  const last = load();
  if (last) player.restore(last);

  let timer = 0;
  const later = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => save(player), 1000);
  };
  let savedAt = 0;
  const savePos = () => {
    savedAt = Date.now();
    localStorage.setItem(POS_KEY, String(Math.floor(player.position)));
  };
  player.on("queueChange", later);
  player.on("trackChange", () => {
    savePos();
    later();
  });
  player.on("timeUpdate", () => {
    if (Date.now() - savedAt > POS_EVERY) savePos();
  });
  player.on("playStateChange", ({ isPlaying }) => {
    if (!isPlaying) savePos();
  });
  const flush = () => {
    savePos();
    save(player);
  };
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", () => document.hidden && flush());
}
