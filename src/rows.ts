// Listas largas: se crea ya lo que se va a ver y el resto por tandas, para que abrir una
// playlist de miles de canciones no congele la ventana. (Maquetar solo lo visible es cosa del
// CSS: `content-visibility` en las filas.)

const SLICE = 150;
/** Fila más baja que puede poner un tema (px): con ella nunca faltan filas al calcular. */
const MIN_ROW = 40;
const pending = new WeakMap<HTMLElement, number>();

/** Filas que hay que tener creadas para llegar a `px` de desplazamiento. */
export const rowsTo = (px: number) => Math.ceil((px + innerHeight) / MIN_ROW);

/**
 * Sustituye las filas de `list` por `count` nuevas. Las primeras `now` están al volver; `after`
 * avisa de cada tanda que llega más tarde.
 */
export function fillRows(list: HTMLElement, count: number, row: (i: number) => HTMLElement, now = SLICE, after?: () => void) {
  clearTimeout(pending.get(list));
  let done = 0;
  const make = (to: number) => {
    const part = document.createDocumentFragment();
    for (; done < Math.min(count, to); done++) part.append(row(done));
    return part;
  };
  list.replaceChildren(make(Math.max(SLICE, now)));
  sizeRows(list);
  const more = () => {
    if (done >= count) return;
    pending.set(
      list,
      window.setTimeout(() => {
        list.append(make(done + SLICE));
        after?.();
        more();
      }, 16),
    );
  };
  more();
}

/** Mide una fila: ese alto (`--row`, sin márgenes internos) se supone para las que no se han visto. */
export function sizeRows(list: HTMLElement) {
  const row = list.firstElementChild as HTMLElement | null;
  if (!row?.offsetHeight) return; // lista vacía u oculta
  row.style.contentVisibility = "visible"; // recién creada aún mide lo supuesto, no lo suyo
  const s = getComputedStyle(row);
  const inside = [s.paddingTop, s.paddingBottom, s.borderTopWidth, s.borderBottomWidth].reduce((h, v) => h - parseFloat(v), row.offsetHeight);
  list.style.setProperty("--row", `${inside}px`);
  row.style.contentVisibility = "";
}
