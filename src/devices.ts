// Ajustes → Dispositivos y el menú «Reproducir en» de la barra.

import { listen } from "@tauri-apps/api/event";
import { errMessage } from "./api";
import { t } from "./i18n";
import type { MenuAnchor, MenuItem } from "./menu";
import { lan, type LanDevice, type LanStatus } from "./remote";

type Remote = ReturnType<typeof import("./remote").setupRemote>;

const PLATFORM: Record<string, string> = { android: "ANDROID", windows: "WINDOWS", linux: "LINUX" };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}
function button(label: string, cls: string, run: () => void) {
  const b = el("button", cls, label);
  b.type = "button";
  b.addEventListener("click", run);
  return b;
}

export function setupDevices(o: {
  remote: Remote;
  toast: (text: string, tone?: "ok" | "error") => void;
  openMenu: (items: MenuItem[], at: MenuAnchor) => void;
  simpleMode: () => void;
  openSettings: () => void;
  menuButton: HTMLButtonElement;
}) {
  const root = document.getElementById("devices-root")!;
  let status: LanStatus | null = null;
  let devices: LanDevice[] = [];
  let codeTimer = 0;
  /** Equipo al que se está vinculando (muestra el campo del código). */
  let pairingWith: string | null = null;

  const fail = (err: unknown) => o.toast(errMessage(err));

  async function load() {
    try {
      [status, devices] = await Promise.all([lan.status(), lan.devices()]);
    } catch (err) {
      status = null;
      devices = [];
      root.replaceChildren(el("p", "setting__hint", errMessage(err)));
      return;
    }
    render();
  }

  function render() {
    if (!status) return;
    const s = status;
    const nodes: HTMLElement[] = [];

    // Visible en la red.
    const vis = el("div", "setting");
    const txt = el("div", "setting__text");
    txt.append(
      el("div", "setting__label", "Visible en la red local"),
      el("p", "setting__hint", "Otros dispositivos con Muiska en tu Wi-Fi pueden encontrar este, vincularse y controlarlo."),
    );
    const sw = button("", "switch", () => void lan.enable(!s.enabled).then((st) => ((status = st), void load())).catch(fail));
    sw.setAttribute("role", "switch");
    sw.setAttribute("aria-checked", String(s.enabled));
    sw.setAttribute("aria-label", "Visible en la red local");
    vis.append(txt, sw);
    nodes.push(vis);

    // Nombre.
    const nameRow = el("div", "setting");
    const nameTxt = el("div", "setting__text");
    nameTxt.append(el("div", "setting__label", "Nombre de este dispositivo"), el("p", "meta", s.enabled && s.port ? `${s.ips.join(" · ") || "SIN IP"} · PUERTO ${s.port}` : "NO VISIBLE"));
    const name = el("input", "dev__name");
    // El nombre por defecto del teléfono se guarda en español; se muestra en el idioma de la app.
    name.value = s.name === "Teléfono Android" ? t(s.name) : s.name;
    name.maxLength = 40;
    name.setAttribute("aria-label", "Nombre de este dispositivo");
    name.addEventListener("change", () => void lan.setName(name.value).then((st) => (status = st)).catch(fail));
    nameRow.append(nameTxt, name);
    nodes.push(nameRow);

    if (s.enabled) {
      // Código para que otro se vincule con este.
      const codeBox = el("div", "dev__code");
      if (s.code) {
        codeBox.append(el("span", "meta", "CÓDIGO DE VINCULACIÓN"), el("span", "dev__digits", s.code), el("span", "setting__hint", "Escríbelo en el otro dispositivo. Caduca en 2 minutos."));
      } else {
        codeBox.append(
          el("span", "setting__hint", "Para vincular otro dispositivo con este, muestra un código y escríbelo allí."),
          button("Mostrar código", "btn-ghost btn-ghost--accent", () =>
            void lan.startPairing().then(() => {
              void load();
              clearTimeout(codeTimer);
              codeTimer = window.setTimeout(() => void load(), 121_000);
            }),
          ),
        );
      }
      nodes.push(codeBox);

      // Lista.
      const list = el("div", "devs");
      if (!devices.length) list.append(el("p", "setting__hint", "Buscando otros dispositivos… Abre Muiska en el otro equipo y activa «Visible en la red local»."));
      for (const d of devices) list.append(deviceRow(d));
      nodes.push(el("h3", "dev__sub section-title", "Dispositivos"), list);

      // Por IP (redes que bloquean el descubrimiento).
      const manual = el("form", "dev__manual");
      const ip = el("input");
      ip.placeholder = "IP del otro dispositivo (ej. 192.168.1.20)";
      ip.setAttribute("aria-label", "IP del otro dispositivo");
      const code = el("input");
      code.placeholder = "Código";
      code.inputMode = "numeric";
      code.maxLength = 4;
      code.setAttribute("aria-label", "Código de vinculación");
      const go = el("button", "btn-ghost", "Vincular");
      go.type = "submit";
      manual.append(ip, code, go);
      manual.addEventListener("submit", (e) => {
        e.preventDefault();
        void pair(ip.value, code.value);
      });
      const det = el("details", "dev__more");
      det.append(
        el("summary", "", "¿No aparece? Vincular por IP"),
        el("p", "setting__hint dev__tip", "Los dos deben estar en la misma Wi-Fi con «Visible en la red local» activado. En Windows, el firewall bloquea Muiska si la red está marcada como pública: permite Muiska cuando Windows lo pregunte o marca tu Wi-Fi como red privada."),
        manual,
      );
      nodes.push(det);
    }
    root.replaceChildren(...nodes);
  }

  function deviceRow(d: LanDevice) {
    const row = el("div", "dev" + (d.online ? "" : " is-off"));
    const icon = el("span", "dev__icon");
    icon.innerHTML =
      d.platform === "android"
        ? '<svg data-icon="phone" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zm0 3v13h10V5zm5 14.2a1 1 0 1 0 0 2 1 1 0 0 0 0-2z"/></svg>'
        : '<svg data-icon="computer" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 4h18v12H3zm2 2v8h14V6zM8 18h8v2H8z"/></svg>';
    const text = el("div", "dev__text");
    const state = d.paired ? (d.connected ? "CONECTADO" : d.online ? "EN LÍNEA" : "SIN CONEXIÓN") : "SIN VINCULAR";
    text.append(el("div", "dev__name-l", d.name), el("div", "meta", [PLATFORM[d.platform], state].filter(Boolean).join(" · ")));
    const acts = el("div", "dev__acts");
    if (d.paired) {
      acts.append(
        button("Controlar", "btn-ghost btn-ghost--tonal", () => void o.remote.control(d.id).catch(fail)),
        button("Olvidar", "btn-ghost btn-ghost--danger", () => void lan.forget(d.id).then(load)),
      );
    } else if (pairingWith === d.id) {
      const f = el("form", "dev__pair");
      const c = el("input");
      c.placeholder = "Código";
      c.inputMode = "numeric";
      c.maxLength = 4;
      c.setAttribute("aria-label", `Código que muestra ${d.name}`);
      const ok = el("button", "btn-ghost btn-ghost--accent", "Vincular");
      ok.type = "submit";
      f.append(c, ok);
      f.addEventListener("submit", (e) => {
        e.preventDefault();
        void pair(d.addr ?? "", c.value);
      });
      acts.append(f);
      queueMicrotask(() => c.focus());
    } else {
      acts.append(button("Vincular", "btn-ghost btn-ghost--accent", () => ((pairingWith = d.id), render())));
    }
    row.append(icon, text, acts);
    return row;
  }

  async function pair(addr: string, code: string) {
    if (!addr.trim() || !/^\d{4}$/.test(code.trim())) return o.toast("Escribe la IP y el código de 4 cifras");
    try {
      const p = await lan.pair(addr, code);
      pairingWith = null;
      o.toast(`Vinculado con ${p.name}`, "ok");
      await load();
    } catch (err) {
      fail(err);
    }
  }

  void listen("lan-devices", () => {
    if (!root.isConnected || root.closest("[hidden]")) return;
    void load();
  });
  void listen<{ id: string; name: string }>("lan-paired", (e) => {
    o.toast(`${e.payload.name} se ha vinculado`, "ok");
    void load();
  });

  // ---------- Menú «Reproducir en» ----------
  async function menu(at: MenuAnchor) {
    let list: LanDevice[] = [];
    let st: LanStatus | null = null;
    try {
      [st, list] = await Promise.all([lan.status(), lan.devices()]);
    } catch {
      /* sin red local */
    }
    const paired = list.filter((d) => d.paired);
    const items: MenuItem[] = [{ title: true, label: "Reproducir en" }, { label: "✓ Este dispositivo" }];
    if (!st?.enabled) {
      items.push({ label: "Activar la red local…", run: o.openSettings });
    } else if (!paired.length) {
      items.push({ label: "Vincular un dispositivo…", run: o.openSettings });
    }
    for (const d of paired) {
      const off = !d.online;
      items.push(
        { separator: true },
        { title: true, label: d.name + (off ? " · sin conexión" : "") },
        { label: `Pasar la música a ${d.name}`, run: () => void o.remote.transfer(d.id).catch(fail) },
        o.remote.inGroup(d.id)
          ? { label: `Dejar de sonar en ${d.name}`, run: () => o.remote.leaveGroup(d.id) }
          : { label: `Sonar también en ${d.name}`, run: () => void o.remote.joinGroup(d.id).then(() => o.toast(`Sonando también en ${d.name}`, "ok")).catch(fail) },
        { label: `Controlar ${d.name}`, run: () => void o.remote.control(d.id).catch(fail) },
      );
    }
    items.push({ separator: true }, { label: "Modo simple (pantalla completa)", keys: "F", run: o.simpleMode });
    o.openMenu(items, at);
  }
  o.menuButton.addEventListener("click", () => void menu(o.menuButton));

  return { load };
}
