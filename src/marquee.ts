// Títulos que no caben: se deslizan solos hasta enseñar el final, vuelven y repiten.
//
// Solo se mueven los que están a la vista, con la ventana en primer plano y las animaciones
// encendidas; el resto se queda con sus puntos suspensivos. Se anima `transform`, que no obliga
// a recalcular la página, para que una lista larga no gaste batería ni CPU de más.
import { onSettings, settings } from "./settings";

const TARGETS = ".trk__name, .bar__title, .q__title";
/** Velocidad de lectura (px/s) y pausas en cada extremo (ms). */
const SPEED = 34;
const HOLD_START = 2200;
const HOLD_END = 1400;

const visible = new Set<HTMLElement>();
const running = new Map<HTMLElement, Animation>();
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const moves = () => settings.motion === "full" || (settings.motion === "subtle" && !reduced.matches);
const active = () => moves() && !document.hidden && document.hasFocus();

function stop(n: HTMLElement) {
  running.get(n)?.cancel();
  running.delete(n);
  n.classList.remove("is-long");
}

function start(n: HTMLElement) {
  stop(n);
  // En el reproductor grande la pronunciación va debajo: ahí el ancho lo marca el título.
  const extra = n.scrollWidth - n.clientWidth;
  if (extra < 4 || !n.parentElement) return;
  n.classList.add("is-long");
  const d = n.offsetWidth - n.parentElement.clientWidth;
  if (d < 4) return n.classList.remove("is-long");
  const go = (d / SPEED) * 1000;
  const back = go / 2.5;
  const total = HOLD_START + go + HOLD_END + back;
  const to = `translateX(${-d}px)`;
  running.set(
    n,
    n.animate(
      [
        { transform: "none", offset: 0 },
        { transform: "none", offset: HOLD_START / total },
        { transform: to, offset: (HOLD_START + go) / total },
        { transform: to, offset: (HOLD_START + go + HOLD_END) / total, easing: "cubic-bezier(0.2, 0, 0, 1)" },
        { transform: "none", offset: 1 },
      ],
      { duration: total, iterations: Infinity },
    ),
  );
}

/** Medir y animar juntos en el siguiente fotograma: así no se fuerza un recálculo por título. */
const queued = new Set<HTMLElement>();
let frame = 0;
function later(n: HTMLElement) {
  queued.add(n);
  frame ||= requestAnimationFrame(() => {
    frame = 0;
    const list = [...queued];
    queued.clear();
    for (const x of list) if (active() && visible.has(x) && x.isConnected) start(x);
      else stop(x);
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
}
