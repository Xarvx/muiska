// Pronunciación en alfabeto latino de títulos, artistas y letras (la calcula Rust: romanize.rs).
//
// Un observador mira los elementos de contenido y, si su texto está en japonés, coreano, chino,
// cirílico…, le añade `data-roma`; el CSS lo pinta junto al original o debajo. Quien crea
// esos elementos no sabe nada de esto, así que funciona en toda la app y con cualquier tema CSS.
import { invoke } from "@tauri-apps/api/core";
import { onSettings, settings } from "./settings";

/** Una línea: la lectura va detrás del original. */
const INLINE = [
  ".trk__name", ".trk__artist", ".q__title", ".q__artist", ".bar__title", ".bar__artist", ".card__title", ".quick__name", ".pl__name",
  ".pick__title", ".pick__artist", ".prow__title", ".prow__artist", ".nowpanel__title", ".nowpanel__artist", ".detail__title",
  ".fs__title", ".fs__artist", ".fs__next-title", ".fs__next-artist", ".lyrics__song",
];
/** Letra: la lectura va debajo de cada línea. */
const LINES = [".ly", ".fs__line"];
const ALL = [...INLINE, ...LINES].join(", ");
/** Cualquier letra fuera del alfabeto latino. */
const FOREIGN = /[\u0370-\u1cff\u1f00-\u1fff\u3041-\u30ff\u3105-\u312f\u3400-\u9fff\uac00-\ud7a3\uf900-\ufaff\uff66-\uff9d]/;
const KANA = /[\u3041-\u3096\u30a1-\u30fa\uff66-\uff9d]/;

const cache = new Map<string, string | null>();
const CACHE_MAX = 6000;
let waiting = new Map<string, { text: string; ctx: string; els: Set<HTMLElement> }>();
let timer = 0;

/** Lo que rodea al texto: con kana cerca, un título solo de kanji es japonés y no chino. */
function context(n: HTMLElement): string {
  const lyrics = n.closest<HTMLElement>(".lyrics__body, .fs__lyrics");
  const box = lyrics ?? n.closest<HTMLElement>(".trk, .q, .card, .pick, .prow, .bar, .nowpanel__info, .fs__next, .fs__left") ?? n;
  const all = (box.textContent ?? "").slice(0, 4000);
  if (KANA.test(all)) return "か";
  return lyrics ? all.slice(0, 400) : "";
}

const own = (n: HTMLElement) => (n.firstChild?.nodeType === Node.TEXT_NODE ? (n.firstChild as Text).data : (n.textContent ?? "")).trim();

function put(n: HTMLElement, v: string | null) {
  if (v) {
    if (n.dataset.roma !== v) n.dataset.roma = v;
  } else if (n.dataset.roma !== undefined) delete n.dataset.roma;
}

function look(n: HTMLElement) {
  const text = own(n);
  if (!settings.romanize || !FOREIGN.test(text)) return put(n, null);
  const ctx = context(n);
  const key = `${ctx}\n${text}`;
  const known = cache.get(key);
  if (known !== undefined) return put(n, known);
  put(n, null);
  const w = waiting.get(key);
  if (w) w.els.add(n);
  else waiting.set(key, { text, ctx, els: new Set([n]) });
  if (!timer) timer = window.setTimeout(flush, 30);
}

async function flush() {
  timer = 0;
  const batch = [...waiting.entries()].slice(0, 500);
  for (const [k] of batch) waiting.delete(k);
  if (waiting.size) timer = window.setTimeout(flush, 30);
  let out: (string | null)[];
  try {
    out = await invoke<(string | null)[]>("romanize_texts", { items: batch.map(([, w]) => ({ text: w.text, ctx: w.ctx })) });
  } catch {
    return; // se queda el original
  }
  if (cache.size > CACHE_MAX) cache.clear();
  batch.forEach(([k, w], i) => {
    const v = out[i] ?? null;
    cache.set(k, v);
    // El elemento puede mostrar ya otra canción.
    for (const n of w.els) if (settings.romanize && own(n) === w.text) put(n, v);
  });
}

function scan(root: ParentNode & Node) {
  if (root instanceof HTMLElement && root.matches(ALL)) look(root);
  root.querySelectorAll?.<HTMLElement>(ALL).forEach(look);
}

let observer: MutationObserver | null = null;
function apply() {
  if (settings.romanize && !observer) {
    observer = new MutationObserver((records) => {
      const seen = new Set<HTMLElement>();
      for (const r of records) {
        const host = (r.target instanceof HTMLElement ? r.target : r.target.parentElement)?.closest<HTMLElement>(ALL);
        if (host) seen.add(host);
        else r.addedNodes.forEach((n) => n instanceof HTMLElement && scan(n));
      }
      seen.forEach(look);
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    scan(document.body);
  } else if (!settings.romanize && observer) {
    observer.disconnect();
    observer = null;
    waiting = new Map();
    document.querySelectorAll<HTMLElement>("[data-roma]").forEach((n) => delete n.dataset.roma);
  }
}

export function setupRoma() {
  apply();
  onSettings((_, changed) => (changed === "romanize" || changed === null) && apply());
}
