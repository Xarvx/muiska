// Iconos de un tema sobre la interfaz de Muiska. El manifest declara `icons`: un SVG con un
// `<symbol id="nombre">` por icono (los nombres son los `data-icon` de la app, documentados en
// docs/temas/partes.md). Si además hay `<symbol id="nombre-on">`, se usa cuando el botón está
// activo (sección actual, «Me gusta», aleatorio…). Lo que el tema no traiga se queda como está.

const NS = "http://www.w3.org/2000/svg";
/** Solo formas y agrupaciones: ni scripts, ni enlaces, ni contenido externo. */
const TAGS = new Set(["g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon"]);
const ATTRS = new Set(
  "d,cx,cy,r,rx,ry,x,y,x1,y1,x2,y2,width,height,points,transform,opacity,fill,stroke,fill-rule,clip-rule,fill-opacity,stroke-opacity,stroke-width,stroke-linecap,stroke-linejoin,stroke-miterlimit,stroke-dasharray".split(","),
);
const INHERITED = ["fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "fill-rule"];

interface Icon {
  viewBox: string;
  body: SVGGElement;
}

function clean(src: Element, out: Element) {
  for (const n of Array.from(src.children)) {
    const tag = n.localName.toLowerCase();
    if (!TAGS.has(tag)) continue;
    const c = document.createElementNS(NS, tag);
    for (const a of Array.from(n.attributes)) if (ATTRS.has(a.name) && !/url\s*\(/i.test(a.value)) c.setAttribute(a.name, a.value);
    clean(n, c);
    out.append(c);
  }
}

export function parseIcons(text: string): Map<string, Icon> {
  const doc = new DOMParser().parseFromString(text, "image/svg+xml");
  if (doc.querySelector("parsererror")) throw new Error("El archivo de iconos no es un SVG válido");
  const out = new Map<string, Icon>();
  doc.querySelectorAll("symbol[id]").forEach((s) => {
    const g = document.createElementNS(NS, "g");
    g.setAttribute("fill", "currentColor");
    g.setAttribute("stroke", "none");
    for (const a of INHERITED) if (s.hasAttribute(a)) g.setAttribute(a, s.getAttribute(a)!);
    clean(s, g);
    out.set(s.id, { viewBox: s.getAttribute("viewBox") ?? "0 0 24 24", body: g });
  });
  return out;
}

let icons = new Map<string, Icon>();
const original = new Map<SVGSVGElement, { viewBox: string | null; nodes: Node[] }>();

function dress(svg: SVGSVGElement) {
  const name = svg.dataset.icon!;
  const icon = icons.get(name);
  if (!icon || original.has(svg)) return;
  original.set(svg, { viewBox: svg.getAttribute("viewBox"), nodes: Array.from(svg.childNodes) });
  const off = icon.body.cloneNode(true) as SVGGElement;
  const nodes: Node[] = [off];
  const on = icons.get(`${name}-on`);
  if (on) {
    off.setAttribute("class", "ic-off");
    const g = on.body.cloneNode(true) as SVGGElement;
    g.setAttribute("class", "ic-on");
    nodes.push(g);
  }
  svg.setAttribute("viewBox", icon.viewBox);
  svg.dataset.skinned = "";
  svg.replaceChildren(...nodes);
}

const scan = (root: ParentNode) => root.querySelectorAll<SVGSVGElement>("svg[data-icon]").forEach(dress);
const watcher = new MutationObserver((muts) => {
  for (const m of muts) for (const n of m.addedNodes) if (n instanceof Element) scan(n.parentElement ?? n);
  // Botones que ya no existen: se olvidan para no retenerlos.
  for (const svg of original.keys()) if (!svg.isConnected) original.delete(svg);
});

/** Pone los iconos del tema (`null` = los de Muiska). */
export function setIcons(next: Map<string, Icon> | null) {
  watcher.disconnect();
  for (const [svg, o] of original) {
    if (o.viewBox) svg.setAttribute("viewBox", o.viewBox);
    delete svg.dataset.skinned;
    svg.replaceChildren(...o.nodes);
  }
  original.clear();
  icons = next ?? new Map();
  if (!icons.size) return;
  scan(document);
  watcher.observe(document.body, { childList: true, subtree: true });
}
