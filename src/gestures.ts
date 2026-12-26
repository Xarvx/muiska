// Gestos táctiles: deslizar filas, bajar paneles con el dedo y toque doble.
// Todos son atajos: cada acción tiene también su botón o su entrada en el menú «⋯».
import { motionMs, settings } from "./settings";

/** Deshace el «click» que el navegador lanza tras soltar un gesto. */
export function swallowClick() {
  const eat = (ev: Event) => {
    ev.stopPropagation();
    ev.preventDefault();
    done();
  };
  const done = () => {
    document.removeEventListener("click", eat, true);
    clearTimeout(timer);
  };
  document.addEventListener("click", eat, true);
  const timer = window.setTimeout(done, 450);
}

export interface SwipeAction {
  label: string;
  /** Trazo SVG (viewBox 24). */
  icon: string;
  tone: "accent" | "danger" | "plain";
  /** La fila desaparece hacia ese lado antes de ejecutar la acción. */
  leave?: boolean;
  run: () => void;
}

export const ICONS = {
  heart: "M12 20.5 4.6 13.3a4.8 4.8 0 0 1 6.8-6.8l.6.6.6-.6a4.8 4.8 0 0 1 6.8 6.8z",
  remove: "M5 7h14M10 7V4.5h4V7M7 7l1 13h8l1-13",
  next: "M4 6h16M4 12h9M4 18h9M16 11.5v8l5-4z",
};

/** Recorrido (px) a partir del cual soltar ejecuta la acción. */
const TRIGGER = 76;
const DEAD = 10;

/**
 * Deslizar filas a los lados. `actions` dice qué hace cada lado en esa fila (o `null` si ahí
 * no hay gesto). El desplazamiento vertical sigue siendo de la lista (`touch-action: pan-y`).
 */
export function setupSwipe(o: {
  root: HTMLElement;
  item: string;
  actions: (li: HTMLElement) => { right?: SwipeAction; left?: SwipeAction } | null;
}) {
  o.root.addEventListener("pointerdown", (e) => {
    if (!settings.gestures || e.pointerType === "mouse" || !e.isPrimary) return;
    const target = e.target as HTMLElement;
    const li = target.closest<HTMLElement>(o.item);
    if (!li || target.closest(".trk__grip, input")) return;
    let acts: ReturnType<typeof o.actions> = null;
    let dx = 0;
    let on = false;
    let armed = false;
    let hint: HTMLElement | null = null;
    let side = 0;

    const paint = () => {
      const now = Math.sign(dx);
      const act = now > 0 ? acts?.right : acts?.left;
      if (now !== side) {
        side = now;
        hint?.remove();
        hint = null;
        if (act) {
          hint = document.createElement("div");
          hint.className = `swipe swipe--${now > 0 ? "right" : "left"} swipe--${act.tone}`;
          hint.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${act.icon}"/></svg><span></span>`;
          hint.lastElementChild!.textContent = act.label;
          li.append(hint);
        }
      }
      // Pasado el punto de disparo la fila ofrece resistencia; sin acción apenas se mueve.
      const a = Math.abs(dx);
      const x = !act ? Math.min(14, a / 6) : a <= TRIGGER ? a : TRIGGER + (a - TRIGGER) * 0.45;
      armed = !!act && a >= TRIGGER;
      hint?.classList.toggle("is-armed", armed);
      hint?.style.setProperty("--w", `${x}px`);
      li.style.transform = `translateX(${now * x}px)`;
    };
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      dx = ev.clientX - e.clientX;
      const dy = ev.clientY - e.clientY;
      if (!on) {
        if (Math.abs(dy) > DEAD && Math.abs(dy) > Math.abs(dx)) return end(false);
        if (Math.abs(dx) < DEAD || Math.abs(dx) < Math.abs(dy) * 1.4) return;
        acts = o.actions(li);
        if (!acts) return end(false);
        on = true;
        li.classList.add("is-swiping");
        try {
          li.setPointerCapture(e.pointerId);
        } catch {
          /* sin captura el gesto sigue mientras el dedo esté sobre la fila */
        }
      }
      paint();
    };
    const up = (ev: PointerEvent) => ev.pointerId === e.pointerId && end(true);
    const cancel = (ev?: Event) => {
      if (ev instanceof PointerEvent && ev.pointerId !== e.pointerId) return;
      end(false);
    };
    function end(fire: boolean) {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("contextmenu", cancel);
      if (!on || !li) return;
      on = false;
      if (fire) swallowClick();
      // Si la lista se rehízo a mitad del gesto, esa fila ya no es la de esa canción.
      const act = fire && armed && li.isConnected ? (dx > 0 ? acts?.right : acts?.left) : undefined;
      const ms = motionMs("fast");
      li.style.transition = ms ? `transform ${ms}ms var(--ease), opacity ${ms}ms var(--ease)` : "none";
      li.style.transform = act?.leave ? `translateX(${Math.sign(dx) * 100}%)` : "";
      if (act?.leave) li.style.opacity = "0";
      window.setTimeout(() => {
        hint?.remove();
        li.classList.remove("is-swiping");
        li.style.transition = li.style.transform = li.style.opacity = "";
        if (li.isConnected) act?.run();
      }, ms);
    }
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    // Al abrirse el menú de «mantener pulsado» deja de ser un deslizamiento.
    window.addEventListener("contextmenu", cancel);
  });
}

/** Bajar un panel con el dedo desde su cabecera para cerrarlo (solo donde ocupa la pantalla). */
export function setupPullDown(o: { handle: HTMLElement; panel: HTMLElement; enabled: () => boolean; close: () => void }) {
  o.handle.addEventListener("pointerdown", (e) => {
    if (!o.enabled() || e.pointerType === "mouse" || !e.isPrimary || (e.target as HTMLElement).closest("button")) return;
    let y = 0;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      y = Math.max(0, ev.clientY - e.clientY);
      o.panel.style.transition = "none";
      o.panel.style.transform = y > 4 ? `translateY(${y}px)` : "";
    };
    const end = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      const fast = y / Math.max(1, ev.timeStamp - e.timeStamp) > 0.5;
      const shut = ev.type === "pointerup" && (y > 120 || (fast && y > 30));
      const ms = motionMs("fast");
      o.panel.style.transition = ms ? `transform ${ms}ms var(--ease)` : "none";
      o.panel.style.transform = shut ? "translateY(100%)" : "";
      window.setTimeout(() => {
        if (shut) o.close();
        o.panel.style.transition = o.panel.style.transform = "";
      }, ms);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  });
}
