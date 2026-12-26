// Idiomas de Muiska.
//
// El español es el idioma fuente: cada texto de la interfaz es su propia clave. Los demás idiomas
// son diccionarios «texto en español → traducción» (src/locales/*.ts). Así una cadena sin
// traducir nunca rompe nada: se ve en español.
//
// Dos formas de traducir:
//  · Automática: un MutationObserver traduce cualquier texto o atributo (aria-label, title,
//    placeholder, alt) que la app ponga en el documento, también los que se crean después
//    (avisos, menús, errores que llegan de Rust…). Las claves con huecos —«Vinculado con {0}»—
//    funcionan como patrones, y lo capturado se traduce también si es una clave conocida.
//  · Explícita: t("texto", { 0: valor }) para cadenas que no acaban en el DOM o se arman en código.
//
// Lo que no se debe traducir (títulos de canciones, artistas, letras, nombres de playlists…)
// va dentro de un elemento con translate="no".

import { en } from "./locales/en";
import { onSettings, settings, type LangPref } from "./settings";

export type Lang = "es" | "en";
type Dict = Record<string, string>;

/** Idiomas disponibles, cada uno con su nombre en su propio idioma. */
export const LANGUAGES: { id: Lang; name: string }[] = [
  { id: "es", name: "Español" },
  { id: "en", name: "English" },
];

const DICTS: Record<Exclude<Lang, "es">, Dict> = { en };

function resolve(pref: LangPref): Lang {
  if (pref !== "auto") return pref;
  const tags = navigator.languages?.length ? navigator.languages : [navigator.language];
  for (const tag of tags) {
    const base = (tag || "").toLowerCase().split("-")[0];
    if (base === "es") return "es";
    if (base in DICTS) return base as Lang;
  }
  return "en";
}

let current: Lang = resolve(settings.lang);
const listeners = new Set<(l: Lang) => void>();

export const lang = () => current;
/** Etiqueta BCP 47 para Intl y `<html lang>`. */
export const locale = () => current;

export function onLang(f: (l: Lang) => void): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}

// ---------- Diccionario y patrones ----------

interface Pattern {
  re: RegExp;
  out: string;
  slots: number[];
  /** Huecos entre «»: ahí va un nombre, que se deja como está. */
  names: Set<number>;
}
let exact: Dict = {};
let byPrefix = new Map<string, Pattern[]>();
let floating: Pattern[] = [];
const PREFIX = 3;
const SLOT = /\{(\d+)\}/g;

function compile(d: Dict) {
  exact = {};
  byPrefix = new Map();
  floating = [];
  for (const [k, v] of Object.entries(d)) {
    if (!SLOT.test(k)) {
      exact[k] = v;
      continue;
    }
    SLOT.lastIndex = 0;
    const slots: number[] = [];
    const names = new Set<number>();
    const src = k.split(SLOT).map((part, i, all) => {
      if (i % 2) {
        slots.push(Number(part));
        if (all[i - 1].endsWith("«")) names.add(Number(part));
        return "(.+?)";
      }
      return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    });
    const p: Pattern = { re: new RegExp(`^${src.join("")}$`, "s"), out: v, slots, names };
    const head = k.split(SLOT)[0];
    if (head.length >= PREFIX) {
      const key = head.slice(0, PREFIX);
      const list = byPrefix.get(key) ?? [];
      list.push(p);
      byPrefix.set(key, list);
    } else floating.push(p);
  }
  // Los más específicos primero (más texto fijo): «{0} PISTAS» antes que «{0} · {1}».
  const fixed = (p: Pattern) => p.re.source.replace(/\(\.\+\?\)/g, "").length;
  const bySpecificity = (a: Pattern, b: Pattern) => fixed(b) - fixed(a);
  floating.sort(bySpecificity);
  byPrefix.forEach((list) => list.sort(bySpecificity));
}

/** Traduce un texto ya normalizado (sin espacios repetidos ni en los bordes). */
function lookup(text: string, depth = 0): string | null {
  const hit = exact[text];
  if (hit !== undefined) return hit;
  if (depth > 3 || text.length < 2) return null;
  const candidates = byPrefix.get(text.slice(0, PREFIX));
  for (const list of [candidates, floating]) {
    if (!list) continue;
    for (const p of list) {
      const m = p.re.exec(text);
      if (!m) continue;
      const out = p.out.replace(SLOT, (_, n) => {
        const got = m[p.slots.indexOf(Number(n)) + 1] ?? "";
        return p.names.has(Number(n)) ? got : (lookup(got, depth + 1) ?? got);
      });
      // Un patrón que no cambia nada (p. ej. «{0} · {1}» con partes desconocidas) cede al siguiente.
      if (out !== text) return out;
    }
  }
  return null;
}

/**
 * Traduce `text` al idioma actual. `vars` rellena los huecos `{0}`, `{1}`… (o `{nombre}`).
 * Sin traducción devuelve el texto original.
 */
export function t(text: string, vars?: Record<string | number, string | number>): string {
  let out = current === "es" ? text : (lookup(text) ?? text);
  if (vars) out = out.replace(/\{(\w+)\}/g, (all, k) => (k in vars ? String(vars[k]) : all));
  return out;
}

// ---------- Traducción automática del documento ----------

const ATTRS = ["aria-label", "title", "placeholder", "alt"];
/** Contenido del usuario o del catálogo (títulos, artistas, nombres, letras): nunca se traduce.
 *  En el HTML estático se marca con translate="no"; aquí van las clases de lo que se pinta desde código.
 *  (`data-name`: ese texto es a ratos un nombre y a ratos de la app.) */
const CONTENT = [
  ".pl__name", ".quick__name", ".pick__title", ".pick__artist", ".prow__title", ".prow__artist",
  ".card__title", ".trk__name", ".trk__artist", ".q__title", ".q__artist", ".dev__name-l", ".tcard__name",
  ".ly", ".fs__line", ".fs__plain", ".theme-frame", "[data-name]",
].join(", ");
/** Su `title` es un nombre, pero lo de dentro sí se traduce. */
const NAMED = ".pl";
const SKIP = `script, style, textarea, code, pre, [translate="no"], [contenteditable="true"], ${CONTENT}`;
const LETTER = /[A-Za-zÁÉÍÓÚÜÑáéíóúüñ¿¡]/;
/** Lo que escribió la app (`src`) y lo que pusimos nosotros (`out`), para poder volver atrás. */
const textMemo = new WeakMap<Text, { src: string; out: string }>();
const attrMemo = new WeakMap<Element, Map<string, { src: string; out: string }>>();
/** En español no hay nada que traducir… salvo que antes se usara otro idioma: hay que deshacerlo. */
let used = false;
const idle = () => current === "es" && !used;

function render(src: string): string {
  if (current === "es" || !LETTER.test(src)) return src;
  const core = src.replace(/\s+/g, " ").trim();
  if (!core) return src;
  const tr = lookup(core);
  if (tr === null || tr === core) return src;
  const lead = /^\s*/.exec(src)![0];
  const trail = /\s*$/.exec(src)![0];
  return lead + tr + trail;
}

function skipped(el: Element | null): boolean {
  return !el || !!el.closest(SKIP);
}

function doText(node: Text) {
  if (skipped(node.parentElement)) return;
  const raw = node.data;
  const memo = textMemo.get(node);
  const src = memo && raw === memo.out ? memo.src : raw;
  const out = render(src);
  if (out !== raw) node.data = out;
  if (out !== src) textMemo.set(node, { src, out });
  else textMemo.delete(node);
}

function doAttr(el: Element, name: string) {
  const raw = el.getAttribute(name);
  if (raw === null || el.matches(NAMED) || skipped(el)) return;
  let memo = attrMemo.get(el);
  const prev = memo?.get(name);
  const src = prev && raw === prev.out ? prev.src : raw;
  const out = render(src);
  if (out !== raw) el.setAttribute(name, out);
  if (out !== src) {
    if (!memo) attrMemo.set(el, (memo = new Map()));
    memo.set(name, { src, out });
  } else memo?.delete(name);
}

function doTree(root: Node) {
  if (root.nodeType === Node.TEXT_NODE) return doText(root as Text);
  if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE) return;
  if (root.nodeType === Node.ELEMENT_NODE) {
    const el = root as Element;
    if (skipped(el)) return;
    for (const a of ATTRS) if (el.hasAttribute(a)) doAttr(el, a);
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode: (n) => (n.nodeType === Node.ELEMENT_NODE && (n as Element).matches(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === Node.TEXT_NODE) doText(n as Text);
    else for (const a of ATTRS) if ((n as Element).hasAttribute(a)) doAttr(n as Element, a);
  }
}

let observer: MutationObserver | null = null;

function startObserver() {
  observer = new MutationObserver((records) => {
    if (idle()) return;
    for (const r of records) {
      if (r.type === "characterData") doText(r.target as Text);
      else if (r.type === "attributes") doAttr(r.target as Element, r.attributeName!);
      else r.addedNodes.forEach(doTree);
    }
  });
  observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
}

/** Textos que pinta el CSS con `content:` (no son nodos del DOM): van en variables CSS. */
const CSS_TEXTS: Record<string, string> = {
  "--txt-nothing-playing": "Nada sonando",
  "--txt-empty-playlist": "Playlist vacía. Busca canciones y pulsa ＋ para añadirlas.",
};
function cssTexts() {
  for (const [k, v] of Object.entries(CSS_TEXTS)) document.documentElement.style.setProperty(k, JSON.stringify(t(v)));
}

function applyLang(next: Lang) {
  current = next;
  used = true;
  compile(next === "es" ? {} : DICTS[next]);
  document.documentElement.lang = next;
  cssTexts();
  doTree(document.documentElement);
  listeners.forEach((f) => f(next));
}

/** Arranca el sistema de idiomas (una vez, lo antes posible). */
export function setupI18n() {
  compile(current === "es" ? {} : DICTS[current]);
  document.documentElement.lang = current;
  cssTexts();
  if (!idle()) doTree(document.documentElement);
  startObserver();
  onSettings((s, changed) => {
    if (changed !== "lang" && changed !== null) return;
    const next = resolve(s.lang);
    if (next !== current) applyLang(next);
  });
  // «Sistema» cambia si el usuario cambia el idioma del dispositivo con la app abierta.
  window.addEventListener("languagechange", () => {
    const next = resolve(settings.lang);
    if (next !== current) applyLang(next);
  });
}
