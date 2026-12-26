// Menú contextual propio: popover en escritorio, hoja inferior en pantallas táctiles/estrechas.
// Nada depende de mantener pulsado: cada elemento con menú también tiene un botón «⋯» visible.

export interface MenuItem {
  label?: string;
  run?: () => void;
  danger?: boolean;
  /** Atajo de teclado: no se enseña en la hoja táctil. */
  keys?: string;
  /** Texto auxiliar a la derecha. */
  hint?: string;
  /** Encabezado no interactivo. */
  title?: boolean;
  separator?: boolean;
  /** Campo de texto: Enter ejecuta `onSubmit`. */
  input?: { placeholder: string; onSubmit: (value: string) => void };
}

export type MenuAnchor = { x: number; y: number } | HTMLElement;

const SHEET_QUERY = "(max-width: 760px), (pointer: coarse)";
export const isSheet = () => matchMedia(SHEET_QUERY).matches;

let root: HTMLElement | null = null;
let backdrop: HTMLElement | null = null;
let lastFocus: HTMLElement | null = null;

export function closeMenu(restoreFocus = true) {
  root?.remove();
  backdrop?.remove();
  root = backdrop = null;
  document.documentElement.classList.remove("has-sheet");
  if (restoreFocus && lastFocus?.isConnected) lastFocus.focus();
  lastFocus = null;
}

export function menuIsOpen() {
  return root !== null;
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) {
  const n = document.createElement(tag);
  n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

export function openMenu(items: MenuItem[], at: MenuAnchor) {
  const keepFocus = lastFocus;
  closeMenu(false);
  lastFocus = keepFocus ?? (document.activeElement as HTMLElement | null);

  const sheet = isSheet();
  const menu = node("div", "menu" + (sheet ? " menu--sheet" : ""));
  menu.setAttribute("role", "menu");

  for (const it of items) {
    if (it.separator) {
      menu.append(node("div", "menu__sep"));
    } else if (it.title) {
      menu.append(node("div", "menu__title meta", it.label));
    } else if (it.input) {
      const form = node("form", "menu__new");
      const input = node("input", "");
      input.type = "text";
      input.maxLength = 120;
      input.placeholder = it.input.placeholder;
      input.setAttribute("aria-label", it.input.placeholder);
      form.append(input);
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        const v = input.value.trim();
        if (!v) return;
        closeMenu(false);
        it.input!.onSubmit(v);
      });
      menu.append(form);
    } else {
      const b = node("button", "menu__item" + (it.danger ? " menu__item--danger" : ""));
      b.type = "button";
      b.setAttribute("role", "menuitem");
      b.append(node("span", "menu__label", it.label));
      const hint = it.hint ?? (sheet ? undefined : it.keys);
      if (hint) b.append(node("span", "menu__hint meta", hint));
      b.addEventListener("click", () => {
        const run = it.run;
        closeMenu(!run);
        run?.();
      });
      menu.append(b);
    }
  }

  if (sheet) {
    backdrop = node("div", "menu-backdrop");
    // Se cierra al completar el toque, no al apoyar el dedo: el gesto «Atrás» de Android empieza
    // tocando el borde (cerraba el menú y luego retrocedía otra vez), y si la capa desaparece
    // antes de soltar, el toque acaba en la canción de debajo.
    const openedAt = performance.now();
    backdrop.addEventListener("click", () => performance.now() - openedAt > 250 && closeMenu());
    document.body.append(backdrop);
    document.documentElement.classList.add("has-sheet");
    setupSheetDrag(menu);
  }
  document.body.append(menu);
  root = menu;

  if (!sheet) {
    const w = menu.offsetWidth;
    const h = menu.offsetHeight;
    let x: number, y: number;
    if (at instanceof HTMLElement) {
      const r = at.getBoundingClientRect();
      x = r.right - w;
      y = r.bottom + 4;
      if (y + h > innerHeight - 8) y = r.top - h - 4;
    } else {
      x = at.x;
      y = at.y;
    }
    menu.style.left = `${Math.min(Math.max(8, x), innerWidth - w - 8)}px`;
    menu.style.top = `${Math.min(Math.max(8, y), innerHeight - h - 8)}px`;
  }

  const first = menu.querySelector<HTMLElement>(".menu__item, .menu__new input");
  first?.focus({ preventScroll: true });
}

/**
 * Tirar de la hoja hacia abajo desde su principio la cierra. Lo de atrás no se mueve mientras
 * (`html.has-sheet`), ni aunque el dedo siga apoyado en la lista tras mantener pulsado.
 */
function setupSheetDrag(menu: HTMLElement) {
  let y0 = 0;
  let dy = 0;
  let t0 = 0;
  let pulling = false;
  menu.addEventListener(
    "touchstart",
    (e) => {
      y0 = e.touches[0].clientY;
      t0 = e.timeStamp;
      dy = 0;
      pulling = false;
    },
    { passive: true },
  );
  menu.addEventListener(
    "touchmove",
    (e) => {
      dy = e.touches[0].clientY - y0;
      if (!pulling && (menu.scrollTop > 0 || dy < 6)) return;
      pulling = true;
      if (e.cancelable) e.preventDefault();
      menu.style.transition = "none";
      menu.style.transform = `translateY(${Math.max(0, dy)}px)`;
    },
    { passive: false },
  );
  const end = (e: TouchEvent) => {
    if (!pulling) return;
    pulling = false;
    const fast = dy / Math.max(1, e.timeStamp - t0) > 0.5;
    if (e.type === "touchend" && (dy > 90 || (fast && dy > 24))) return closeMenu();
    menu.style.transition = "transform var(--t-fast) var(--ease)";
    menu.style.transform = "";
  };
  menu.addEventListener("touchend", end);
  menu.addEventListener("touchcancel", end);
}
// Cierre por clic fuera, Escape y navegación con flechas.
document.addEventListener("pointerdown", (e) => {
  if (root && !root.contains(e.target as Node) && !backdrop) closeMenu(false);
});
document.addEventListener("keydown", (e) => {
  if (!root) return;
  if (e.key === "Escape") {
    e.preventDefault();
    closeMenu();
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    const items = [...root.querySelectorAll<HTMLElement>(".menu__item, .menu__new input")];
    const i = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "ArrowDown" ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
    e.preventDefault();
    items[next]?.focus();
  }
});
// La hoja del móvil no depende de dónde se abrió: ni el teclado (cambia el alto) ni el gesto del
// sistema (quita el foco un instante) deben cerrarla.
window.addEventListener("blur", () => !backdrop && closeMenu(false));
window.addEventListener("resize", () => !backdrop && closeMenu(false));
