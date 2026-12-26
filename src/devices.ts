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
function codeInput(label: string) {
  const c = el("input");
  c.placeholder = "Código";
  c.inputMode = "numeric";
  c.maxLength = 4;
  c.setAttribute("aria-label", label);
  return c;
}
/** Formulario que se envía con Enter o con su botón. */
function pairForm(cls: string, inputs: HTMLInputElement[], btn: string, run: () => void) {
  const f = el("form", cls);
  const go = el("button", btn, "Vincular");
  go.type = "submit";
  f.append(...inputs, go);
  f.addEventListener("submit", (e) => {
    e.preventDefault();
    run();
  });
  return f;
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
  /** Equipo al que se está vinculando y el campo donde se escribe su código. */
  let pairing: { id: string; form: HTMLElement } | null = null;

  const fail = (err: unknown) => o.toast(errMessage(err));

  // Los avisos de la red llegan mientras se escribe: lo fijo se crea una sola vez y solo se rehace
  // la lista de equipos.
  const vis = el("div", "setting");
  const visText = el("div", "setting__text");
  visText.append(
    el("div", "setting__label", "Visible en la red local"),
    el("p", "setting__hint", "Otros dispositivos con Muiska en tu Wi-Fi pueden encontrar este, vincularse y controlarlo."),
  );
  const sw = button("", "switch", () => void lan.enable(!status?.enabled).then(load).catch(fail));
  sw.setAttribute("role", "switch");
  sw.setAttribute("aria-label", "Visible en la red local");
  vis.append(visText, sw);

  const nameRow = el("div", "setting");
  const nameText = el("div", "setting__text");
  const where = el("p", "meta");
  nameText.append(el("div", "setting__label", "Nombre de este dispositivo"), where);
  const name = el("input", "dev__name");
  name.maxLength = 40;
  name.setAttribute("aria-label", "Nombre de este dispositivo");
  name.addEventListener("change", () => void lan.setName(name.value).then((st) => (status = st)).catch(fail));
  nameRow.append(nameText, name);

  // Código para que otro se vincule con este.
  const codeBox = el("div", "dev__code");
  const showCode = button("Mostrar código", "btn-ghost btn-ghost--accent", () =>
    void lan
      .startPairing()
      .then(() => {
        clearTimeout(codeTimer);
        codeTimer = window.setTimeout(() => void load(), 121_000);
        return load();
      })
      .catch(fail),
  );

  const listTitle = el("h3", "dev__sub section-title", "Dispositivos");
  const list = el("div", "devs");

  // Por IP (redes que bloquean el descubrimiento).
  const ip = el("input");
  ip.placeholder = "IP del otro dispositivo (ej. 192.168.1.20)";
  ip.setAttribute("aria-label", "IP del otro dispositivo");
  const ipCode = codeInput("Código de vinculación");
  const byIp = el("details", "dev__more");
  byIp.append(
    el("summary", "", "¿No aparece? Vincular por IP"),
    el("p", "setting__hint dev__tip", "Los dos deben estar en la misma Wi-Fi con «Visible en la red local» activado. En Windows, el firewall bloquea Muiska si la red está marcada como pública: permite Muiska cuando Windows lo pregunte o marca tu Wi-Fi como red privada."),
    pairForm("dev__manual", [ip, ipCode], "btn-ghost", () => void pair(ip.value, ipCode.value)),
  );

  async function load() {
    try {
      [status, devices] = await Promise.all([lan.status(), lan.devices()]);
    } catch (err) {
      status = null;
      root.replaceChildren(el("p", "setting__hint", errMessage(err)));
      return;
    }
    render(status);
  }

  function render(s: LanStatus) {
    sw.setAttribute("aria-checked", String(s.enabled));
    where.textContent = s.enabled && s.port ? `${s.ips.join(" · ") || "SIN IP"} · PUERTO ${s.port}` : "NO VISIBLE";
    // El nombre por defecto del teléfono se guarda en español; se muestra en el idioma de la app.
    if (document.activeElement !== name) name.value = s.name === "Teléfono Android" ? t(s.name) : s.name;
    if (s.code) codeBox.replaceChildren(el("span", "meta", "CÓDIGO DE VINCULACIÓN"), el("span", "dev__digits", s.code), el("span", "setting__hint", "Escríbelo en el otro dispositivo. Caduca en 2 minutos."));
    else codeBox.replaceChildren(el("span", "setting__hint", "Para vincular otro dispositivo con este, muestra un código y escríbelo allí."), showCode);
    for (const n of [codeBox, listTitle, list, byIp]) n.hidden = !s.enabled;
    if (!root.contains(vis)) root.replaceChildren(vis, nameRow, codeBox, listTitle, list, byIp);
    renderList();
  }

  /** Mover el campo del código lo deja sin foco: la lista espera a que se termine de escribir. */
  let listTimer = 0;
  function renderList() {
    clearTimeout(listTimer);
    if (pairing?.form.contains(document.activeElement)) return;
    if (devices.length) list.replaceChildren(...devices.map(deviceRow));
    else list.replaceChildren(el("p", "setting__hint", "Buscando otros dispositivos… Abre Muiska en el otro equipo y activa «Visible en la red local»."));
  }
  // Con margen: si lo que quita el foco es pulsar «Vincular», ese clic tiene que llegar.
  list.addEventListener("focusout", () => {
    clearTimeout(listTimer);
    listTimer = window.setTimeout(renderList, 400);
  });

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
        button("Olvidar", "btn-ghost btn-ghost--danger", () => void lan.forget(d.id).then(load).catch(fail)),
      );
    } else if (pairing?.id === d.id) acts.append(pairing.form);
    else acts.append(button("Vincular", "btn-ghost btn-ghost--accent", () => startPairing(d)));
    row.append(icon, text, acts);
    return row;
  }

  function startPairing(d: LanDevice) {
    const code = codeInput(`Código que muestra ${d.name}`);
    // Se mira la dirección al enviar: puede haber cambiado mientras se escribía.
    const form = pairForm("dev__pair", [code], "btn-ghost btn-ghost--accent", () => void pair(devices.find((x) => x.id === d.id)?.addr ?? "", code.value));
    pairing = { id: d.id, form };
    renderList();
    code.focus();
  }

  async function pair(addr: string, code: string) {
    if (!addr.trim() || !/^\d{4}$/.test(code.trim())) return o.toast("Escribe la IP y el código de 4 cifras");
    try {
      const p = await lan.pair(addr.trim(), code.trim());
      pairing = null;
      ip.value = ipCode.value = "";
      o.toast(`Vinculado con ${p.name}`, "ok");
      await load();
    } catch (err) {
      fail(err);
    }
  }

  void listen("lan-devices", () => {
    if (root.isConnected && !root.closest("[hidden]")) void load();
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
