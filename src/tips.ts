// Nombre de los botones que solo tienen icono (`data-tip`): al pasar el ratón, al llegar con el
// teclado o al mantener pulsado en pantallas táctiles. El texto es su `aria-label`, ya traducido.

const DELAY = 260;
const HOLD = 1900;

let box: HTMLElement | null = null;
let timer = 0;
/** Se mantuvo pulsado: al soltar no debe ejecutarse la acción. */
let held = false;

export function hideTip() {
  clearTimeout(timer);
  box?.remove();
  box = null;
}

export function showTip(n: HTMLElement, ms = 0) {
  hideTip();
  const text = n.getAttribute("aria-label");
  if (!text || !n.isConnected) return;
  box = document.createElement("div");
  box.className = "tip";
  box.setAttribute("aria-hidden", "true");
  box.textContent = text;
  document.body.append(box);
  const r = n.getBoundingClientRect();
  const x = r.left + r.width / 2 - box.offsetWidth / 2;
  const above = r.top - box.offsetHeight - 8;
  box.style.left = `${Math.min(Math.max(8, x), innerWidth - box.offsetWidth - 8)}px`;
  box.style.top = `${above > 8 ? above : r.bottom + 8}px`;
  if (ms) timer = window.setTimeout(hideTip, ms);
}

export function setupTips() {
  const find = (e: Event) => (e.target as HTMLElement).closest?.<HTMLElement>("[data-tip]");
  document.addEventListener("pointerover", (e) => {
    if (e.pointerType !== "mouse") return;
    const n = find(e);
    if (n && n.contains(e.relatedTarget as Node | null)) return;
    hideTip();
    if (n) timer = window.setTimeout(() => showTip(n), DELAY);
  });
  document.addEventListener("focusin", (e) => {
    const n = find(e);
    if (n?.matches(":focus-visible") && !n.matches(":active")) showTip(n);
  });
  document.addEventListener("focusout", hideTip);
  document.addEventListener("pointerdown", () => ((held = false), hideTip()), true);
  document.addEventListener("scroll", hideTip, { capture: true, passive: true });
  // En táctil, mantener pulsado lanza «contextmenu».
  document.addEventListener(
    "contextmenu",
    (e) => {
      const n = find(e);
      if (!n) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      held = (e as PointerEvent).pointerType !== "mouse";
      showTip(n, HOLD);
    },
    true,
  );
  document.addEventListener(
    "click",
    (e) => {
      if (!held) return;
      held = false;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true,
  );
}
