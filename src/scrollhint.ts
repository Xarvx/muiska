// Pantallas táctiles: las barras del navegador ocupan sitio (y al quitarlas, la página da un
// salto). En su lugar, una línea fina que asoma mientras se desliza y no mueve nada.
export function setupScrollHint(stage: HTMLElement) {
  if (!matchMedia("(pointer: coarse)").matches) return;
  const thumb = document.createElement("div");
  thumb.className = "scrollhint";
  thumb.setAttribute("aria-hidden", "true");
  document.body.append(thumb);
  let timer = 0;
  stage.addEventListener(
    "scroll",
    () => {
      const { scrollTop, scrollHeight, clientHeight } = stage;
      if (scrollHeight < clientHeight * 1.5) return;
      const r = stage.getBoundingClientRect();
      const h = Math.max(36, (clientHeight / scrollHeight) * clientHeight);
      const y = r.top + (scrollTop / (scrollHeight - clientHeight)) * (clientHeight - h);
      thumb.style.height = `${h}px`;
      thumb.style.transform = `translateY(${y}px)`;
      thumb.classList.add("is-on");
      clearTimeout(timer);
      timer = window.setTimeout(() => thumb.classList.remove("is-on"), 700);
    },
    { passive: true },
  );
}
