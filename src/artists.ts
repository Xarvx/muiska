// Nombres de artistas que se pueden tocar para abrir su página.

/** Nombres con coma propia: no son varios artistas. */
const WITH_COMMA = /^(Tyler, The Creator|Earth, Wind & Fire|Emerson, Lake & Palmer|Crosby, Stills(?:,? Nash)?(?: &|,)? ?(?:Nash|Young)?|Blood, Sweat & Tears|Peter, Paul (?:and|&) Mary)(?=, |$)/i;

/** «A, B» → ["A", "B"]. Rust une los artistas de una pista con «, ». */
export function splitArtists(s: string): string[] {
  const out: string[] = [];
  let rest = s.trim();
  while (rest) {
    const known = WITH_COMMA.exec(rest)?.[0];
    const cut = known?.length ?? rest.indexOf(", ");
    const name = (cut < 0 ? rest : rest.slice(0, cut)).trim();
    if (name && !out.includes(name)) out.push(name);
    if (cut < 0) break;
    rest = rest.slice(cut).replace(/^,\s*/, "");
  }
  return out;
}

/** Pinta los artistas; con `focusable`, también se llega a ellos con el teclado. */
export function paintArtists(n: HTMLElement, artists: string, focusable = true) {
  if (n.dataset.artists === artists) return;
  n.dataset.artists = artists;
  const nodes: (Node | string)[] = [];
  splitArtists(artists).forEach((name, i) => {
    if (i) nodes.push(", ");
    const a = document.createElement("span");
    a.className = "artist";
    a.dataset.artist = name;
    a.setAttribute("role", "link");
    if (focusable) a.tabIndex = 0;
    a.textContent = name;
    nodes.push(a);
  });
  n.replaceChildren(...nodes);
}

/** `skip`: toques que en ese momento significan otra cosa (p. ej. seleccionar filas). */
export function setupArtistLinks(open: (name: string) => void, skip: (n: HTMLElement) => boolean) {
  const find = (e: Event) => (e.target as HTMLElement).closest?.<HTMLElement>(".artist[data-artist]");
  document.addEventListener(
    "click",
    (e) => {
      const a = find(e);
      if (!a || e.ctrlKey || e.shiftKey || e.metaKey || skip(a)) return;
      e.preventDefault();
      e.stopPropagation();
      open(a.dataset.artist!);
    },
    true,
  );
  document.addEventListener(
    "keydown",
    (e) => {
      const a = e.key === "Enter" ? find(e) : null;
      if (!a) return;
      e.preventDefault();
      e.stopPropagation();
      open(a.dataset.artist!);
    },
    true,
  );
}
