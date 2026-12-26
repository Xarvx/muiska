// Ajustes → Apariencia → Temas: lista, opciones de cada tema, creador con plantillas y un
// editor de código sencillo con vista previa en vivo (el germen del futuro IDE de temas).
// Todo el texto que viene de un tema se pinta con textContent (nunca como HTML).

import { errMessage } from "../api";
import { onLang, t } from "../i18n";
import { openMenu, type MenuItem } from "../menu";
import { IS_ANDROID } from "../native-audio";
import { PREVIEW_ID, optionValue, themeName, themeText, themeUrl, themesApi, type Manifest, type SettingDef, type ThemeFiles, type ThemeInfo } from "./api";
import { ThemeHost, type LogEntry } from "./host";
import type { ThemeManager } from "./manager";
import { TEMPLATES, slugify, type FieldDef, type Template } from "./templates";

export const GUIDE_URL = "https://github.com/Xarvx/muiska/blob/main/docs/temas/README.md";

/** Qué cambia un tema, dicho en la tarjeta. */
function reach(m: Manifest): string {
  if (m.kind === "app") return m.styles ? "TODA LA APP" : "INTERFAZ PROPIA";
  if (m.kind === "player") return m.styles ? "TODA LA APP" : "REPRODUCTOR";
  return m.styles ? "TODA LA APP" : "COLORES";
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function button(label: string, cls = "btn-ghost", run?: () => void) {
  const b = el("button", cls, label);
  b.type = "button";
  if (run) b.addEventListener("click", run);
  return b;
}

/** Preguntas abiertas: cómo cancelar cada una. */
const asking: (() => void)[] = [];
/** «Atrás» con una pregunta abierta la cancela, y nada más. */
export function closeAsk(): boolean {
  const cancel = asking.at(-1);
  cancel?.();
  return !!cancel;
}

/** Diálogo propio (confirm/prompt del sistema no son fiables en el WebView de Android). */
export function ask(o: { title: string; text?: string; ok: string; danger?: boolean; input?: string }): Promise<string | null> {
  return new Promise((resolve) => {
    const shade = el("div", "tdialog");
    const box = el("div", "tdialog__box");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.append(el("h3", "tdialog__title", o.title));
    if (o.text) box.append(el("p", "tdialog__text", o.text));
    let input: HTMLInputElement | null = null;
    if (o.input !== undefined) {
      input = el("input", "tinput");
      input.placeholder = o.input;
      box.append(input);
    }
    const cancel = () => done(null);
    const done = (v: string | null) => {
      asking.splice(asking.indexOf(cancel) >>> 0, 1);
      shade.remove();
      resolve(v);
    };
    asking.push(cancel);
    const row = el("div", "tdialog__row");
    row.append(
      button("Cancelar", "btn-ghost", cancel),
      button(o.ok, o.danger ? "btn-ghost btn-ghost--danger" : "btn-ghost btn-ghost--accent", () => done(input ? input.value.trim() : "ok")),
    );
    box.append(row);
    shade.append(box);
    shade.addEventListener("click", (e) => e.target === shade && cancel());
    shade.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation(); // lo de debajo también se cierra con Escape
        cancel();
      }
      if (e.key === "Enter" && input) done(input.value.trim());
    });
    document.body.append(shade);
    // En lo destructivo el foco va a «Cancelar»: un Espacio o Enter de más no borra nada.
    (input ?? ((o.danger ? row.firstElementChild : row.lastElementChild) as HTMLElement)).focus();
  });
}

export function setupThemeUi(o: { manager: ThemeManager; mount: HTMLElement; toast: (text: string, tone?: "ok" | "error") => void }) {
  const { manager, mount, toast } = o;
  const fail = (e: unknown) => toast(errMessage(e));

  // ---------- Hoja a pantalla completa (opciones, creador, editor) ----------
  const sheet = el("div", "tsheet");
  sheet.hidden = true;
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "true");
  const sheetHead = el("header", "tsheet__head");
  const back = button("", "icon-btn tsheet__back");
  back.setAttribute("aria-label", "Cerrar");
  back.innerHTML = '<svg data-icon="back" viewBox="0 0 24 24" aria-hidden="true"><path d="M15.4 5.4 14 4l-8 8 8 8 1.4-1.4L8.8 12z"/></svg>';
  const sheetTitle = el("h2", "tsheet__title");
  const sheetActions = el("div", "tsheet__actions");
  sheetHead.append(back, sheetTitle, sheetActions);
  const sheetBody = el("div", "tsheet__body");
  sheet.append(sheetHead, sheetBody);
  document.body.append(sheet);
  let onClose: (() => void) | null = null;
  /** `false`: hay algo sin guardar y se prefiere seguir. */
  let mayClose: (() => Promise<boolean>) | null = null;
  back.addEventListener("click", () => closeSheet());

  function openSheet(title: string, body: HTMLElement, actions: HTMLElement[] = [], cleanup?: () => void, guard?: () => Promise<boolean>) {
    onClose?.();
    onClose = cleanup ?? null;
    mayClose = guard ?? null;
    sheetTitle.textContent = title;
    sheetActions.replaceChildren(...actions);
    sheetBody.replaceChildren(body);
    sheet.hidden = false;
    sheetBody.scrollTop = 0;
  }

  function closeSheet() {
    if (sheet.hidden) return false;
    const shut = () => {
      onClose?.();
      onClose = mayClose = null;
      sheet.hidden = true;
      sheetBody.replaceChildren();
    };
    if (mayClose) void mayClose().then((yes) => yes && shut());
    else shut();
    return true;
  }

  // ---------- Lista ----------
  function thumb(info: ThemeInfo | null) {
    const t = el("div", "tcard__thumb");
    const m = info?.manifest;
    if (m?.preview && info) {
      const img = el("img");
      img.alt = "";
      img.src = themeUrl(info.id, m.preview);
      t.append(img);
      return t;
    }
    const tok = m?.tokens?.dark ?? m?.tokens?.light;
    const bg = tok?.["--bg-primary"] ?? (info ? "#191b24" : "#0d0e12");
    const accent = tok?.["--accent"] ?? "var(--accent)";
    t.style.setProperty("--tb", bg);
    t.style.setProperty("--ta", accent);
    t.style.setProperty("--ts", tok?.["--surface-2"] ?? "color-mix(in srgb, var(--tb) 80%, #fff 8%)");
    t.append(el("span", "tcard__bar"), el("span", "tcard__dot"), el("span", "tcard__line"), el("span", "tcard__line tcard__line--s"));
    return t;
  }

  function card(info: ThemeInfo | null) {
    const activeId = manager.active()?.id ?? null;
    const id = info?.id ?? null;
    const m = info?.manifest;
    const title = m ? themeName(m) : (info?.id ?? "Muiska");
    const c = el("article", "tcard");
    c.classList.toggle("is-active", activeId === id);
    c.classList.toggle("is-broken", !!info && !m);
    const pick = button("", "tcard__pick");
    pick.setAttribute("aria-label", t("Usar {0}", { 0: title }));
    pick.addEventListener("click", () => {
      if (info && !m) return toast(info.error ?? "Tema dañado");
      if (activeId === id) return;
      void manager.activate(id).catch(fail);
    });
    const name = el("h4", "tcard__name", title);
    const meta = el(
      "p",
      "tcard__meta meta",
      info ? (m ? [reach(m), m.version && `V${m.version}`, info.bundled ? "INCLUIDO" : m.author && m.author.toUpperCase()].filter(Boolean).join(" · ") : "NO VÁLIDO") : "TEMA BASE",
    );
    const desc = el("p", "tcard__desc", info ? (themeText(m, m?.description ?? "") || info.error || "") : "La interfaz de siempre, con el acento de la carátula.");
    const foot = el("div", "tcard__foot");
    if (m?.settings?.length) foot.append(button("Opciones", "btn-ghost btn-ghost--sm", () => openOptions(info!)));
    if (info) {
      const more = button("", "icon-btn tcard__more");
      more.setAttribute("aria-label", "Más acciones");
      more.innerHTML = '<svg data-icon="more" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm6 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm6 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4z"/></svg>';
      more.addEventListener("click", () => openMenu(cardMenu(info), more));
      foot.append(more);
    }
    c.append(pick, thumb(info), name, meta, desc, foot);
    if (activeId === id) c.append(el("span", "tcard__badge meta", "EN USO"));
    return c;
  }

  function cardMenu(info: ThemeInfo): MenuItem[] {
    const items: MenuItem[] = [];
    if (info.manifest) {
      items.push({ label: info.bundled ? "Ver código" : "Editar código", run: () => void openEditor(info.id) });
      items.push({ label: "Duplicar para editar", run: () => void duplicate(info) });
      items.push({ label: "Exportar (.muiska-tema)", run: () => void exportTheme(info) });
    }
    if (!info.bundled) items.push({ label: "Eliminar", danger: true, run: () => void remove(info) });
    return items;
  }

  async function duplicate(info: ThemeInfo) {
    try {
      const copy = await themesApi.duplicate(info.id);
      await manager.refresh();
      toast(`Copia creada: «${copy.manifest?.name ?? copy.id}»`, "ok");
      void openEditor(copy.id);
    } catch (e) {
      fail(e);
    }
  }

  async function exportTheme(info: ThemeInfo) {
    try {
      const name = await themesApi.exportTheme(info.id);
      if (name) toast(`Tema exportado: ${name}`, "ok");
    } catch (e) {
      fail(e);
    }
  }

  async function remove(info: ThemeInfo) {
    const name = info.manifest?.name ?? info.id;
    const ok = await ask({ title: `¿Eliminar «${name}»?`, text: "Se borra su carpeta y no se puede deshacer.", ok: "Eliminar", danger: true });
    if (!ok) return;
    try {
      if (manager.active()?.id === info.id) await manager.activate(null, false);
      await themesApi.remove(info.id);
      manager.forget(info.id);
      await manager.refresh();
      toast(`Tema eliminado: ${name}`, "ok");
    } catch (e) {
      fail(e);
    }
  }

  function renderList() {
    const head = el("div", "themes__head");
    const text = el("div", "setting__text");
    text.append(
      el("div", "setting__label", "Temas"),
      el(
        "p",
        "setting__hint",
        IS_ANDROID
          ? "Cambian toda la app: colores, tipografía, iconos, distribución y pantallas. Si un tema falla, pulsa «Atrás» varias veces seguidas."
          : "Cambian toda la app: colores, tipografía, iconos, distribución y pantallas. Ctrl+Shift+Retroceso vuelve siempre al tema base.",
      ),
    );
    head.append(text);
    const actions = el("div", "themes__actions");
    actions.append(
      button("Crear con plantilla", "btn-ghost btn-ghost--accent", () => openCreator()),
      button("Importar", "btn-ghost", () => void importTheme()),
    );
    if (!IS_ANDROID) actions.append(button("Abrir carpeta", "btn-ghost", () => void themesApi.openFolder().catch(fail)));
    actions.append(button("Guía para crear temas", "btn-ghost btn-ghost--text", () => void copyGuide()));
    const grid = el("div", "themes__grid");
    grid.append(card(null), ...manager.list().map((t) => card(t)));
    mount.replaceChildren(head, actions, grid);
  }

  async function importTheme() {
    try {
      const info = await themesApi.importTheme();
      if (!info) return;
      await manager.refresh();
      toast(`Tema importado: «${info.manifest?.name ?? info.id}»`, "ok");
    } catch (e) {
      fail(e);
    }
  }

  async function copyGuide() {
    try {
      await navigator.clipboard.writeText(GUIDE_URL);
      toast("Enlace de la guía copiado: ábrelo en tu navegador", "ok");
    } catch {
      toast(GUIDE_URL, "ok");
    }
  }

  manager.onChange(() => {
    if (!mount.isConnected || mount.closest("[hidden]")) return;
    renderList();
  });
  onLang(() => renderList());

  // ---------- Opciones de un tema ----------
  function settingControl(def: SettingDef, value: unknown, set: (v: unknown) => void, m?: Manifest | null): HTMLElement {
    const tx = (s: string) => themeText(m, s);
    const row = el("div", "setting");
    row.setAttribute("translate", "no");
    const text = el("div", "setting__text");
    text.append(el("div", "setting__label", tx(def.label || def.id)));
    if (def.hint) text.append(el("p", "setting__hint", tx(def.hint)));
    row.append(text);
    if (def.type === "toggle") {
      const sw = button("", "switch");
      sw.setAttribute("role", "switch");
      sw.setAttribute("aria-checked", String(!!value));
      sw.setAttribute("aria-label", tx(def.label || def.id));
      sw.addEventListener("click", () => {
        const on = sw.getAttribute("aria-checked") !== "true";
        sw.setAttribute("aria-checked", String(on));
        set(on);
      });
      row.append(sw);
    } else if (def.type === "color") {
      const input = el("input", "tcolor");
      input.type = "color";
      input.value = String(value);
      input.addEventListener("input", () => set(input.value));
      row.append(input);
    } else if (def.type === "select") {
      if (def.options.length <= 4) {
        const seg = el("div", "seg");
        seg.setAttribute("role", "radiogroup");
        for (const opt of def.options) {
          const v = optionValue(opt);
          const b = button(tx(typeof opt === "string" ? opt : (opt.label ?? opt.value)), "");
          b.setAttribute("role", "radio");
          b.setAttribute("aria-checked", String(v === value));
          b.addEventListener("click", () => {
            seg.querySelectorAll("button").forEach((x) => x.setAttribute("aria-checked", String(x === b)));
            set(v);
          });
          seg.append(b);
        }
        row.append(seg);
      } else {
        const sel = el("select", "tselect");
        for (const opt of def.options) {
          const op = el("option", "", tx(typeof opt === "string" ? opt : (opt.label ?? opt.value)));
          op.value = optionValue(opt);
          sel.append(op);
        }
        sel.value = String(value);
        sel.addEventListener("change", () => set(sel.value));
        row.append(sel);
      }
    } else if (def.type === "range") {
      const wrap = el("div", "trange");
      const input = el("input");
      input.type = "range";
      input.min = String(def.min ?? 0);
      input.max = String(def.max ?? 100);
      input.step = String(def.step ?? 1);
      input.value = String(value);
      const out = el("span", "meta", `${value}${def.unit ?? ""}`);
      input.addEventListener("input", () => {
        out.textContent = `${input.value}${def.unit ?? ""}`;
        set(Number(input.value));
      });
      wrap.append(input, out);
      row.append(wrap);
    } else {
      const input = el("input", "tinput");
      input.type = "text";
      input.maxLength = def.maxLength ?? 200;
      input.value = String(value ?? "");
      input.addEventListener("change", () => set(input.value));
      row.append(input);
    }
    return row;
  }

  function openOptions(info: ThemeInfo) {
    const m = info.manifest!;
    const body = el("div", "tsheet__narrow");
    const paint = () => {
      const values = manager.settingsOf(m);
      body.replaceChildren(
        el("p", "tsheet__lead", themeText(m, m.description) || "Opciones de este tema."),
        ...(m.settings ?? []).map((d) => settingControl(d, values[d.id], (v) => manager.setSetting(info.id, d.id, v), m)),
      );
      if (manager.active()?.id !== info.id) body.append(el("p", "setting__hint tsheet__note", "Este tema no está en uso: los cambios se verán cuando lo actives."));
    };
    paint();
    openSheet(t("Opciones · {0}", { 0: themeName(m) }), body, [
      button("Restablecer", "btn-ghost", () => {
        manager.resetSettings(info.id);
        paint();
      }),
    ]);
  }

  // ---------- Vista previa (iframe con datos reales del reproductor) ----------
  function previewPane() {
    const pane = el("div", "tprev");
    const frame = el("div", "tprev__frame");
    const consoleBox = el("div", "tprev__console");
    consoleBox.hidden = true;
    pane.append(frame, consoleBox);
    let host: ThemeHost | null = null;
    const log = (e: LogEntry) => {
      consoleBox.hidden = false;
      const line = el("p", `tlog tlog--${e.level}`, e.text);
      consoleBox.append(line);
      while (consoleBox.childElementCount > 60) consoleBox.firstElementChild?.remove();
      consoleBox.scrollTop = consoleBox.scrollHeight;
    };
    return {
      pane,
      async show(files: ThemeFiles) {
        let m: Manifest;
        try {
          m = JSON.parse(files["manifest.json"] ?? "");
        } catch (e) {
          throw new Error(`manifest.json: ${e instanceof Error ? e.message : e}`);
        }
        await themesApi.preview(files);
        host?.destroy();
        host = null;
        consoleBox.replaceChildren();
        consoleBox.hidden = true;
        if (m.kind === "css") {
          frame.replaceChildren(mock(m));
          return;
        }
        frame.replaceChildren();
        host = new ThemeHost(frame, manager.hostDeps, m, PREVIEW_ID, defaultValues(m));
        host.onLog = log;
      },
      destroy() {
        host?.destroy();
        host = null;
      },
    };
  }

  const defaultValues = (m: Manifest) => manager.settingsOf(m);

  /** Maqueta de la interfaz con los tokens de un tema «css». */
  function mock(m: Manifest) {
    const scheme = m.tokens?.dark ? "dark" : "light";
    const tok = m.tokens?.[scheme] ?? {};
    const box = el("div", "tmock");
    for (const [k, v] of Object.entries(tok)) box.style.setProperty(k, v);
    const side = el("div", "tmock__side");
    side.append(el("span", "tmock__brand", "muiska"), el("span", "tmock__nav is-on", "Inicio"), el("span", "tmock__nav", "Buscar"), el("span", "tmock__nav", "Biblioteca"));
    const main = el("div", "tmock__main");
    main.append(el("h3", "tmock__h", "Buenas noches"));
    const cards = el("div", "tmock__cards");
    for (let i = 0; i < 3; i++) cards.append(el("span", "tmock__card"));
    main.append(cards);
    for (const [t, a] of [["Canción de ejemplo", "Artista"], ["Otra pista", "Otro artista"]]) {
      const row = el("div", "tmock__row");
      row.append(el("span", "tmock__art"), el("span", "tmock__t", t), el("span", "tmock__a meta", a));
      main.append(row);
    }
    const bar = el("div", "tmock__bar");
    bar.append(el("span", "tmock__art"), el("span", "tmock__t", "Reproduciendo"), el("span", "tmock__play", "▶"));
    box.append(side, main, bar);
    const wrap = el("div", "tmock__wrap");
    wrap.append(box, el("p", "setting__hint", "Maqueta con los colores del tema. El CSS de style.css se ve al probarlo en la app."));
    return wrap;
  }

  // ---------- Creador con plantillas ----------
  function openCreator() {
    const body = el("div", "tcreate");
    const banner = el("div", "tbanner");
    banner.append(
      el("strong", "", "Las plantillas son un atajo."),
      el("span", "", " Eliges unas opciones y Muiska escribe el tema por ti. Un tema hecho a mano con HTML, CSS y JavaScript puede cambiarlo todo: pantallas nuevas, animaciones, tu propia biblioteca."),
    );
    banner.append(button("Copiar enlace de la guía", "btn-ghost btn-ghost--text", () => void copyGuide()));
    const list = el("div", "tcreate__list");
    for (const t of TEMPLATES) {
      const b = button("", "tpl");
      b.append(el("span", "tpl__kind meta", t.kindLabel), el("span", "tpl__name", t.name), el("span", "tpl__desc", t.description));
      b.addEventListener("click", () => openTemplate(t));
      list.append(b);
    }
    body.append(banner, list);
    openSheet("Nuevo tema", body);
  }

  function field(f: FieldDef, values: Record<string, string | boolean>, onChange: () => void): HTMLElement {
    const row = el("div", "setting");
    const text = el("div", "setting__text");
    text.append(el("div", "setting__label", f.label));
    if (f.hint) text.append(el("p", "setting__hint", f.hint));
    row.append(text);
    if (f.type === "toggle") {
      const sw = button("", "switch");
      sw.setAttribute("role", "switch");
      sw.setAttribute("aria-checked", String(!!values[f.key]));
      sw.addEventListener("click", () => {
        values[f.key] = !values[f.key];
        sw.setAttribute("aria-checked", String(values[f.key]));
        onChange();
      });
      row.append(sw);
    } else if (f.type === "color") {
      const input = el("input", "tcolor");
      input.type = "color";
      input.value = String(values[f.key]);
      input.addEventListener("input", () => {
        values[f.key] = input.value;
        onChange();
      });
      row.append(input);
    } else if (f.type === "choice") {
      const seg = el("div", "seg");
      seg.setAttribute("role", "radiogroup");
      for (const [v, label] of f.options) {
        const b = button(label, "");
        b.setAttribute("role", "radio");
        b.setAttribute("aria-checked", String(values[f.key] === v));
        b.addEventListener("click", () => {
          values[f.key] = v;
          seg.querySelectorAll("button").forEach((x) => x.setAttribute("aria-checked", String(x === b)));
          onChange();
        });
        seg.append(b);
      }
      row.append(seg);
    } else {
      const input = el("input", "tinput");
      input.value = String(values[f.key] ?? "");
      input.addEventListener("input", () => {
        values[f.key] = input.value;
        onChange();
      });
      row.append(input);
    }
    return row;
  }

  function openTemplate(t: Template) {
    const values: Record<string, string | boolean> = { ...t.defaults, name: "" };
    const body = el("div", "tsplit");
    const form = el("div", "tsplit__form");
    const nameRow = el("div", "setting");
    const nameText = el("div", "setting__text");
    nameText.append(el("div", "setting__label", "Nombre"), el("p", "setting__hint", "Así aparecerá en la lista de temas."));
    const nameInput = el("input", "tinput");
    nameInput.placeholder = t.newName;
    nameInput.maxLength = 60;
    nameInput.addEventListener("input", () => {
      values.name = nameInput.value;
      schedule();
    });
    nameRow.append(nameText, nameInput);
    form.append(el("p", "tsheet__lead", t.description), nameRow, ...t.fields.map((f) => field(f, values, () => schedule())));
    const prev = previewPane();
    body.append(form, prev.pane);

    const name = () => (String(values.name).trim() || nameInput.placeholder).slice(0, 60);
    const build = (id: string) => t.build(id, { ...values, name: name() });
    let timer = 0;
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void prev.show(build(slugify(name()))).catch(fail), 350);
    };
    schedule();

    const save = async () => {
      try {
        const id = await freeId(slugify(name()));
        await themesApi.save(id, build(id), true);
        await manager.refresh();
        closeSheet();
        toast(`Tema guardado: «${name()}»`, "ok");
        await manager.activate(id);
      } catch (e) {
        fail(e);
      }
    };
    const toCode = async () => {
      const id = await freeId(slugify(name()));
      openEditorWith({ id, files: build(id), isNew: true, readOnly: false });
    };
    openSheet(`Plantilla · ${t.name}`, body, [button("Editar código", "btn-ghost", () => void toCode()), button("Guardar y usar", "btn-ghost btn-ghost--accent", () => void save())], () => {
      window.clearTimeout(timer);
      prev.destroy();
    });
  }

  async function freeId(base: string) {
    const taken = new Set((await themesApi.list()).map((t) => t.id));
    if (!taken.has(base)) return base;
    for (let n = 2; n < 999; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
    return `${base}-${Date.now()}`;
  }

  // ---------- Editor de código ----------
  async function openEditor(id: string) {
    try {
      const info = manager.list().find((t) => t.id === id);
      const files = await themesApi.files(id);
      openEditorWith({ id, files, isNew: false, readOnly: !!info?.bundled });
    } catch (e) {
      fail(e);
    }
  }

  function openEditorWith(o: { id: string; files: ThemeFiles; isNew: boolean; readOnly: boolean }) {
    const files: ThemeFiles = { ...o.files };
    const order = (a: string, b: string) => {
      const rank = (f: string) => ["manifest.json", "index.html", "style.css", "theme.js"].indexOf(f);
      const [ra, rb] = [rank(a), rank(b)];
      return (ra < 0 ? 9 : ra) - (rb < 0 ? 9 : rb) || a.localeCompare(b);
    };
    let current = Object.keys(files).sort(order)[0] ?? "manifest.json";
    let dirty = o.isNew;

    const body = el("div", "tsplit tsplit--code");
    const left = el("div", "tcode");
    const tabs = el("div", "tcode__tabs");
    const area = el("textarea", "tcode__area");
    area.spellcheck = false;
    area.readOnly = o.readOnly;
    area.setAttribute("autocapitalize", "off");
    area.setAttribute("autocomplete", "off");
    const status = el("p", "tcode__status meta");
    left.append(tabs, area, status);
    const prev = previewPane();
    body.append(left, prev.pane);

    const paintTabs = () => {
      tabs.replaceChildren(
        ...Object.keys(files)
          .sort(order)
          .map((f) => {
            const b = button(f, "tcode__tab");
            b.setAttribute("aria-selected", String(f === current));
            b.addEventListener("click", () => {
              files[current] = area.value;
              current = f;
              area.value = files[f];
              paintTabs();
            });
            return b;
          }),
      );
      if (!o.readOnly) {
        const add = button("+ archivo", "tcode__tab tcode__tab--add", async () => {
          const name = await ask({ title: "Nuevo archivo", text: "Solo archivos de texto: .html, .css, .js, .json, .svg, .txt o .md.", ok: "Crear", input: "por ejemplo: extra.css" });
          if (!name) return;
          if (!/^[a-z0-9_\-./]+\.(html|css|js|json|svg|txt|md)$/i.test(name) || name.includes("..")) return toast("Nombre no válido (solo archivos de texto)");
          files[current] = area.value;
          files[name] ??= "";
          current = name;
          area.value = files[name];
          dirty = true;
          paintTabs();
        });
        tabs.append(add);
      }
    };
    area.value = files[current] ?? "";
    paintTabs();
    status.textContent = o.readOnly ? "TEMA INCLUIDO: SOLO LECTURA · DUPLÍCALO PARA EDITAR" : `CARPETA: themes/${o.id}/`;

    area.addEventListener("input", () => {
      dirty = true;
      files[current] = area.value;
    });
    area.addEventListener("keydown", (e) => {
      if (e.key === "Tab" && !area.readOnly) {
        e.preventDefault();
        const { selectionStart: s, selectionEnd: en } = area;
        area.setRangeText("  ", s, en, "end");
        files[current] = area.value;
        dirty = true;
      } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        void test();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void save();
      }
    });

    const test = async () => {
      files[current] = area.value;
      try {
        await prev.show(files);
        status.textContent = `PROBADO ${new Date().toLocaleTimeString()}`;
      } catch (e) {
        fail(e);
      }
    };
    const save = async () => {
      if (o.readOnly) return;
      files[current] = area.value;
      dirty = false; // lo que se escriba mientras guarda vuelve a contar
      try {
        await themesApi.save(o.id, files, o.isNew);
        o.isNew = false;
        status.textContent = `GUARDADO ${new Date().toLocaleTimeString()} · themes/${o.id}/`;
        await manager.refresh();
        if (manager.active()?.id === o.id) await manager.reloadActive();
        toast("Tema guardado", "ok");
      } catch (e) {
        dirty = true;
        fail(e);
      }
    };
    const actions = [button("Probar  Ctrl+Enter", "btn-ghost", () => void test())];
    if (o.readOnly) {
      const info = manager.list().find((t) => t.id === o.id);
      if (info) actions.push(button("Duplicar para editar", "btn-ghost btn-ghost--accent", () => void duplicate(info)));
    } else {
      actions.push(button("Guardar  Ctrl+S", "btn-ghost btn-ghost--accent", () => void save()));
    }
    let title = o.id;
    try {
      title = JSON.parse(files["manifest.json"] ?? "{}").name || o.id;
    } catch {
      /* se arreglará al guardar */
    }
    openSheet(
      `Código · ${title}`,
      body,
      actions,
      () => prev.destroy(),
      async () => !dirty || (await ask({ title: "¿Descartar los cambios?", text: "Este tema tiene cambios sin guardar.", ok: "Descartar", danger: true })) !== null,
    );
    void test();
  }

  return {
    render: renderList,
    handleBack: () => closeSheet(),
    isOpen: () => !sheet.hidden,
  };
}
