// Actualizaciones de Muiska: aviso discreto, novedades y descarga sin salir de la app.
// La comprobación, la firma y la instalación las hace Rust (`app_update.rs`).
import { listen } from "@tauri-apps/api/event";
import { api, errMessage, type AppUpdate } from "./api";
import { onSettings, settings } from "./settings";
import { lang } from "./i18n";

const FIRST_CHECK = 12_000;
const EVERY = 6 * 3600_000;
const LATER = 24 * 3600_000;
const LATER_KEY = "muiska.update.later"; // { version, until }  until 0 = omitida
const LAST_KEY = "muiska.update.checked";
const RUNNING_KEY = "muiska.version";

const mb = (n: number) => new Intl.NumberFormat(lang(), { maximumFractionDigits: 1 }).format(n / 1024 / 1024);

function node<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

/**
 * Novedades de la release (Markdown) → nodos. Solo títulos, listas, negrita y código; todo
 * entra como texto, nunca como HTML, y los enlaces se quedan en su nombre.
 */
export function renderNotes(md: string): DocumentFragment {
  const out = document.createDocumentFragment();
  const inline = (parent: HTMLElement, s: string) => {
    const plain = s.replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    for (const part of plain.split(/(\*\*[^*]+\*\*|`[^`]+`)/)) {
      if (part.startsWith("**") && part.length > 4) parent.append(node("strong", "", part.slice(2, -2)));
      else if (part.startsWith("`") && part.length > 2) parent.append(node("code", "", part.slice(1, -1)));
      else if (part) parent.append(part);
    }
  };
  let list: HTMLElement | null = null;
  let last: HTMLElement | null = null;
  for (const raw of md.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^([-*_])\1{2,}$/.test(line) || line.startsWith("```") || line.startsWith("|")) {
      last = null;
      if (!raw.startsWith(" ")) list = null;
      continue;
    }
    const head = /^#{1,6}\s+(.*)$/.exec(line);
    const item = /^(?:[-*+]|\d+\.)\s+(.*)$/.exec(line);
    if (head) {
      list = null;
      inline((last = node("h3")), head[1]);
      out.append(last);
      last = null;
    } else if (item) {
      if (!list) out.append((list = node("ul")));
      inline((last = node("li")), item[1]);
      list.append(last);
    } else if (last) {
      last.append(" "); // renglón partido del mismo párrafo
      inline(last, line);
    } else {
      list = null;
      inline((last = node("p")), line);
      out.append(last);
    }
  }
  return out;
}

export function setupUpdates(o: { toast: (text: string, tone?: "ok" | "error") => void }) {
  const status = document.getElementById("update-status")!;
  const btn = document.getElementById("update-check") as HTMLButtonElement;
  let found: AppUpdate | null = null;
  let busy = false;

  // ---------- Aviso ----------
  const box = node("section", "update");
  box.setAttribute("role", "region");
  box.setAttribute("aria-label", "Actualización disponible");
  box.hidden = true;
  const title = node("div", "update__title");
  const meta = node("p", "update__meta meta");
  meta.setAttribute("aria-live", "polite");
  const bar = node("div", "update__bar");
  const fill = node("i");
  bar.append(fill);
  const notes = node("div", "update__notes");
  notes.setAttribute("translate", "no");
  const actions = node("div", "update__actions");
  const mk = (label: string, cls: string, run: () => void) => {
    const b = node("button", `btn-ghost ${cls}`, label);
    b.type = "button";
    b.addEventListener("click", run);
    return b;
  };
  const go = mk("Actualizar", "update__go", () => void install());
  const news = mk("Qué hay de nuevo", "", () => {
    notes.hidden = !notes.hidden;
    skip.hidden = notes.hidden;
    news.setAttribute("aria-expanded", String(!notes.hidden));
  });
  const later = mk("Más tarde", "btn-ghost--text", () => dismiss(Date.now() + LATER));
  const skip = mk("Omitir esta versión", "btn-ghost--text", () => dismiss(0));
  actions.append(go, news, later, skip);
  box.append(title, meta, bar, notes, actions);
  document.body.append(box);

  function dismiss(until: number) {
    if (found) localStorage.setItem(LATER_KEY, JSON.stringify({ version: found.version, until }));
    box.hidden = true;
  }
  function dismissed(version: string) {
    try {
      const l = JSON.parse(localStorage.getItem(LATER_KEY) ?? "null");
      return l?.version === version && (l.until === 0 || Date.now() < l.until);
    } catch {
      return false;
    }
  }

  function show(u: AppUpdate) {
    title.textContent = `Muiska ${u.version} disponible`;
    meta.textContent = u.size ? `${mb(u.size)} MB · TIENES LA ${u.current}` : `TIENES LA ${u.current}`;
    delete meta.dataset.tone;
    bar.hidden = true;
    notes.replaceChildren(renderNotes(u.notes));
    notes.hidden = skip.hidden = true;
    news.hidden = !u.notes.trim();
    news.setAttribute("aria-expanded", "false");
    go.textContent = u.canInstall ? "Actualizar" : "Descargar";
    go.disabled = later.disabled = false;
    box.hidden = false;
  }

  // ---------- Comprobar ----------
  async function check(manual: boolean) {
    if (busy) return;
    if (manual) {
      btn.disabled = true;
      status.dataset.tone = "";
      status.textContent = "Buscando…";
    }
    try {
      found = await api.appUpdateCheck();
      localStorage.setItem(LAST_KEY, String(Date.now()));
      if (found && (manual || !dismissed(found.version))) show(found);
      if (manual) {
        status.dataset.tone = "ok";
        status.textContent = found ? `Muiska ${found.version} disponible` : "Tienes la última versión";
      }
    } catch (e) {
      // En segundo plano no se molesta: se vuelve a mirar en la próxima ronda.
      if (manual) {
        status.dataset.tone = "error";
        status.textContent = errMessage(e);
      }
    } finally {
      btn.disabled = false;
    }
  }

  // ---------- Instalar ----------
  async function install() {
    if (!found || busy) return;
    if (!found.canInstall) {
      void api.appUpdatePage().catch((e) => o.toast(errMessage(e)));
      return;
    }
    busy = true;
    go.disabled = later.disabled = true;
    skip.hidden = notes.hidden = true;
    delete meta.dataset.tone;
    meta.textContent = "DESCARGANDO…";
    fill.style.transform = "scaleX(0)";
    bar.hidden = false;
    try {
      const { state } = await api.appUpdateInstall();
      bar.hidden = true;
      if (state === "restarting") {
        meta.textContent = "INSTALANDO… MUISKA SE ABRIRÁ SOLA";
        return; // la app se cierra ya
      }
      meta.textContent =
        state === "permission" ? "Permite a Muiska instalar aplicaciones y pulsa «Instalar»." : "Confirma la instalación en la ventana de Android.";
      go.textContent = "Instalar";
      go.disabled = later.disabled = false;
    } catch (e) {
      bar.hidden = true;
      meta.dataset.tone = "error";
      meta.textContent = errMessage(e);
      go.textContent = "Reintentar";
      go.disabled = later.disabled = false;
    } finally {
      busy = false;
    }
  }
  void listen<{ received: number; total: number }>("app-update-progress", ({ payload: p }) => {
    if (!busy) return;
    const r = p.total > 0 ? Math.min(1, p.received / p.total) : 0;
    fill.style.transform = `scaleX(${r})`;
    meta.textContent = r >= 1 ? "COMPROBANDO LA FIRMA…" : `DESCARGANDO ${Math.floor(r * 100)}% · ${mb(p.received)} / ${mb(p.total)} MB`;
  });

  btn.addEventListener("click", () => void check(true));

  // ---------- Cada cuánto ----------
  const due = () => Date.now() - (Number(localStorage.getItem(LAST_KEY)) || 0) > EVERY - 60_000;
  const auto = () => settings.updates && box.hidden && void check(false);
  window.setTimeout(auto, FIRST_CHECK);
  window.setInterval(auto, EVERY);
  // Los temporizadores se paran con el equipo suspendido o la app en segundo plano.
  document.addEventListener("visibilitychange", () => !document.hidden && due() && auto());
  window.addEventListener("online", () => due() && auto());
  onSettings((s, changed) => {
    if (changed === "updates" && s.updates) void check(false);
  });

  return {
    /** Tras actualizarse, lo dice una vez. */
    announce(version: string) {
      const before = localStorage.getItem(RUNNING_KEY);
      localStorage.setItem(RUNNING_KEY, version);
      if (before && before !== version) o.toast(`Muiska se actualizó a la ${version}`, "ok");
    },
    handleBack(): boolean {
      if (box.hidden || busy) return false;
      dismiss(Date.now() + LATER);
      return true;
    },
  };
}
