// Títulos que no caben: se deslizan solos hasta enseñar el final, vuelven y descansan.
//
// Solo se mueven los que están a la vista, con la ventana en primer plano y las animaciones
// encendidas; el resto se queda con sus puntos suspensivos.
//
// Van todos a la vez y descansan a la vez. Uno solo en marcha ya obliga a componer la ventana en
// cada fotograma: es batería en el teléfono, y dos núcleos en un Linux que pinta sin tarjeta
// gráfica. Mientras descansan no se pinta nada, y si nadie toca nada los descansos se alargan.
import { onSettings, settings } from "./settings";

const TARGETS = ".trk__name, .bar__title, .q__title";
/** Velocidad de lectura (px/s), espera antes de la primera pasada y pausa al enseñar el final (ms). */
const SPEED = 34;
const HOLD_START = 2200;
const HOLD_END = 1400;
/** Descanso tras cada pasada (ms); el último se repite. */
const REST = [2200, 2200, 6000, 15000, 30000];

const visible = new Set<HTMLElement>();
/** Los que no caben, con lo que les sobra (px). */
const long = new Map<HTMLElement, number>();
const running = new Map<HTMLElement, Animation>();
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const moves = () => settings.motion === "full" || (settings.motion === "subtle" && !reduced.matches);
const active = () => moves() && !document.hidden && document.hasFocus();

function stop(n: HTMLElement) {
  running.get(n)?.cancel();
  running.delete(n);
  long.delete(n);
  n.classList.remove("is-long");
}

/** Mide todos de una vez, para no recalcular la página por cada título, y apunta los que no caben. */
function measure(list: HTMLElement[]) {
  list.forEach(stop);
  const over = list.filter((n) => n.parentElement && n.scrollWidth - n.clientWidth >= 4);
  over.forEach((n) => n.classList.add("is-long"));
  // En el reproductor grande la pronunciación va debajo: ahí el ancho lo marca el título.
  const spare = over.map((n) => n.offsetWidth - n.parentElement!.clientWidth);
  over.forEach((n, i) => (spare[i] < 4 ? n.classList.remove("is-long") : long.set(n, spare[i])));
}

let timer = 0;
let nextAt = 0;
/** Pasadas desde la última vez que alguien tocó algo. */
let passes = 0;

function schedule(ms: number) {
  clearTimeout(timer);
  nextAt = performance.now() + ms;
  timer = window.setTimeout(pass, ms);
}

function pass() {
  timer = 0;
  if (!long.size || !active()) return;
  let longest = 0;
  for (const [n, d] of long) {
    if (running.has(n)) continue; // aún no ha vuelto de la anterior
    const go = (d / SPEED) * 1000;
    const total = go + HOLD_END + go / 2.5;
    longest = Math.max(longest, total);
    const to = `translateX(${-d}px)`;
    const a = n.animate(
      [
        { transform: "none", offset: 0 },
        { transform: to, offset: go / total },
        { transform: to, offset: (go + HOLD_END) / total, easing: "cubic-bezier(0.2, 0, 0, 1)" },
        { transform: "none", offset: 1 },
      ],
      total,
    );
    a.onfinish = () => running.get(n) === a && running.delete(n);
    running.set(n, a);
  }
  schedule(longest + REST[Math.min(passes++, REST.length - 1)]);
}

/** Hay títulos nuevos, o alguien ha vuelto a tocar algo: al ritmo del principio. */
function wake() {
  passes = 0;
  if (long.size && active() && (!timer || nextAt - performance.now() > HOLD_START)) schedule(HOLD_START);
}

/** Lo que cambie en un mismo fotograma se mide junto. */
const queued = new Set<HTMLElement>();
let frame = 0;
function later(n: HTMLElement) {
  queued.add(n);
  frame ||= requestAnimationFrame(() => {
    frame = 0;
    const list = [...queued];
    queued.clear();
    const shown = (x: HTMLElement) => active() && visible.has(x) && x.isConnected;
    list.filter((x) => !shown(x)).forEach(stop);
    measure(list.filter(shown));
    wake();
  });
}
const all = () => visible.forEach(later);

export function setupMarquee() {
  const seen = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const n = e.target as HTMLElement;
      if (e.isIntersecting) visible.add(n);
      else visible.delete(n);
      if (e.isIntersecting) later(n);
      else stop(n);
    }
  });
  const add = (root: ParentNode & Node) => {
    if (root instanceof HTMLElement && root.matches(TARGETS)) seen.observe(root);
    root.querySelectorAll?.<HTMLElement>(TARGETS).forEach((n) => seen.observe(n));
  };
  const drop = (root: Node) => {
    if (!(root instanceof HTMLElement)) return;
    for (const n of [root, ...root.querySelectorAll<HTMLElement>(TARGETS)]) {
      if (!n.matches(TARGETS) || n.isConnected) continue;
      seen.unobserve(n);
      visible.delete(n);
      stop(n);
    }
  };
  new MutationObserver((records) => {
    for (const r of records) {
      const host = (r.target instanceof HTMLElement ? r.target : r.target.parentElement)?.closest<HTMLElement>(TARGETS);
      if (host) {
        if (visible.has(host)) later(host);
        continue;
      }
      r.removedNodes.forEach(drop);
      r.addedNodes.forEach((n) => n instanceof HTMLElement && add(n));
    }
  }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["data-roma"] });
  add(document.body);

  // Cambios de ancho (ventana, panel lateral, girar el teléfono, abrir el reproductor grande).
  let t = 0;
  const resized = new ResizeObserver(() => {
    clearTimeout(t);
    t = window.setTimeout(all, 200);
  });
  for (const id of ["stage", "bar", "queue"]) resized.observe(document.getElementById(id)!);
  for (const ev of ["focus", "blur"]) window.addEventListener(ev, all);
  document.addEventListener("visibilitychange", all);
  onSettings((_, changed) => (changed === "motion" || changed === null) && all());
  for (const ev of ["pointermove", "pointerdown", "wheel", "keydown"]) window.addEventListener(ev, () => passes > 2 && wake(), { passive: true });
}
