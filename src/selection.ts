// Selección múltiple y reordenado táctil de la lista del detalle.
import type { TrackRow } from "./api";

const COARSE = matchMedia("(pointer: coarse)");

export function setupSelection(o: {
  list: HTMLElement;
  bar: HTMLElement;
  rows: () => TrackRow[];
  editable: () => boolean;
  add: (anchor: HTMLElement, rows: TrackRow[]) => void;
  next: (rows: TrackRow[]) => void;
  queue: (rows: TrackRow[]) => void;
  download: (rows: TrackRow[]) => void;
  remove: (indexes: number[]) => void;
  /** Se acabó de seleccionar (o se canceló). */
  ended?: () => void;
}) {
  const picked = new Set<number>();
  let on = false;
  /** Última fila marcada: Mayús+clic extiende desde ella. */
  let anchor = -1;
  const q = <T extends HTMLElement>(act: string) => o.bar.querySelector<T>(`[data-sel="${act}"]`)!;

  function paint() {
    o.list.classList.toggle("is-selecting", on);
    o.bar.hidden = !on;
    o.list.querySelectorAll<HTMLElement>(".trk").forEach((li) => {
      const yes = on && picked.has(Number(li.dataset.index));
      li.classList.toggle("is-picked", yes);
      if (!on) li.removeAttribute("aria-selected");
      else if (li.ariaSelected !== String(yes)) li.ariaSelected = String(yes);
    });
    const n = picked.size;
    q("count").textContent = n === 1 ? "1 SELECCIONADA" : `${n} SELECCIONADAS`;
    for (const a of ["add", "next", "queue", "download", "remove"]) q<HTMLButtonElement>(a).disabled = n === 0;
    q("remove").hidden = !o.editable();
    q("all").textContent = n === o.rows().length && n > 0 ? "Ninguna" : "Todas";
  }

  function clear() {
    if (!on && !picked.size) return;
    on = false;
    picked.clear();
    anchor = -1;
    paint();
    if (o.ended) queueMicrotask(o.ended);
  }
  function toggle(i: number) {
    on = true;
    if (!picked.delete(i)) picked.add(i);
    anchor = i;
    paint();
  }
  function range(i: number) {
    on = true;
    const from = anchor < 0 ? i : anchor;
    for (let k = Math.min(from, i); k <= Math.max(from, i); k++) picked.add(k);
    paint();
  }

  o.bar.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-sel]");
    const act = b?.dataset.sel;
    if (!b || !act || act === "count") return;
    const rows = o.rows();
    if (act === "close") return clear();
    if (act === "all") {
      if (picked.size === rows.length) picked.clear();
      else rows.forEach((_, i) => picked.add(i));
      return paint();
    }
    const idx = [...picked].sort((a, c) => a - c).filter((i) => rows[i]);
    const chosen = idx.map((i) => rows[i]);
    if (!chosen.length) return;
    // «Añadir a…» abre un menú: la selección sigue hasta que se cierre.
    if (act === "add") return o.add(b, chosen);
    clear();
    if (act === "next") o.next(chosen);
    if (act === "queue") o.queue(chosen);
    if (act === "download") o.download(chosen);
    if (act === "remove") o.remove(idx);
  });

  return {
    get active() {
      return on;
    },
    clear,
    toggle,
    /** Han llegado filas nuevas a la lista. */
    repaint: () => on && paint(),
    /** Clic en una fila. `true` si fue para seleccionar (y no para reproducir). */
    click(i: number, e: MouseEvent): boolean {
      if (e.shiftKey && (on || anchor >= 0)) range(i);
      else if (e.ctrlKey || e.metaKey || on) toggle(i);
      else return false;
      return true;
    },
  };
}

/** Quita las marcas de destino al reordenar. */
export function clearDrop(list: HTMLElement) {
  list.querySelectorAll(".drop-before, .drop-after, .is-dragging").forEach((n) => n.classList.remove("drop-before", "drop-after", "is-dragging"));
}

/**
 * Marca dónde caería lo arrastrado con el puntero en `y` y devuelve esa ranura (0..n), o -1.
 */
export function markDrop(list: HTMLElement, li: HTMLElement | null, y: number): number {
  if (!li) return -1;
  const r = li.getBoundingClientRect();
  const after = y > r.top + r.height / 2;
  list.querySelectorAll(".drop-before, .drop-after").forEach((n) => n.classList.remove("drop-before", "drop-after"));
  li.classList.add(after ? "drop-after" : "drop-before");
  return Number(li.dataset.index) + (after ? 1 : 0);
}

/** ¿Se reordena con el asa (dedo) en vez de arrastrando la fila (ratón)? */
export const useHandle = () => COARSE.matches;

/** Reordenar con el dedo desde el asa «≡». El arrastre con ratón usa el del navegador. */
export function setupTouchReorder(o: { list: HTMLElement; scroller: HTMLElement; move: (from: number, slot: number) => void }) {
  o.list.addEventListener("pointerdown", (e) => {
    const grip = (e.target as HTMLElement).closest<HTMLElement>(".trk__grip");
    const li = grip?.closest<HTMLElement>(".trk");
    if (!grip || !li || !e.isPrimary) return;
    e.preventDefault();
    const from = Number(li.dataset.index);
    let slot = -1;
    let y = e.clientY;
    let raf = 0;
    grip.setPointerCapture(e.pointerId);
    li.classList.add("is-dragging");
    const mark = () => {
      const x = li.getBoundingClientRect().left + 60;
      const over = document.elementFromPoint(x, y)?.closest<HTMLElement>(".trk") ?? null;
      if (over && o.list.contains(over)) slot = markDrop(o.list, over, y);
    };
    // Cerca de los bordes la lista se desplaza sola.
    const step = () => {
      const r = o.scroller.getBoundingClientRect();
      const edge = 72;
      const up = r.top + edge - y;
      const down = y - (r.bottom - edge);
      const v = up > 0 ? -up : down > 0 ? down : 0;
      if (v) {
        o.scroller.scrollTop += Math.max(-14, Math.min(14, v / 4));
        mark();
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    const onMove = (ev: PointerEvent) => {
      y = ev.clientY;
      mark();
    };
    const end = (ev: PointerEvent) => {
      cancelAnimationFrame(raf);
      grip.removeEventListener("pointermove", onMove);
      grip.removeEventListener("pointerup", end);
      grip.removeEventListener("pointercancel", end);
      clearDrop(o.list);
      if (ev.type === "pointerup" && slot >= 0) o.move(from, slot);
    };
    grip.addEventListener("pointermove", onMove);
    grip.addEventListener("pointerup", end);
    grip.addEventListener("pointercancel", end);
  });
}
