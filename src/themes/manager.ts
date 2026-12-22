// Gestor de temas: cuál está activo, sus opciones, el CSS que retoca la interfaz normal y el
// «escenario» donde vive el iframe de los temas HTML.
//
//   · css    → viste TODA la interfaz: tokens, CSS con sus fuentes e imágenes, iconos y opciones.
//   · player → lo anterior y, además, su propia pantalla «Reproduciendo» / pantalla completa.
//   · app    → el tema es la interfaz; lo que delega en Muiska (openNative) sale con su piel.
//
// Red de seguridad: al activar un tema desde Ajustes aparece una barra «¿Mantener?» que lo
// revierte sola si no se confirma, y Ctrl+Shift+Retroceso vuelve siempre al tema base.

import { getCurrentWindow } from "@tauri-apps/api/window";
import { IS_ANDROID, native } from "../native-audio";
import { cleanSettings, themeText, themesApi, type Manifest, type ThemeInfo } from "./api";
import { t } from "../i18n";
import { ThemeHost, type HostDeps, type KeyMsg } from "./host";
import { applySkin, setLiveTokens, skinSettings, trackState } from "./skin";

const ACTIVE_KEY = "muiska.theme.active";
const settingsKey = (id: string) => `muiska.theme.settings.${id}`;
/** Temas ya aceptados («¿Mantener?»): no se vuelve a preguntar por ellos. */
const KEPT_KEY = "muiska.theme.kept";
const CONFIRM_SECONDS = 20;
/** Salida de emergencia en el móvil: «Atrás» tantas veces seguidas. */
const PANIC_BACKS = 4;

export interface ManagerDeps extends Omit<HostDeps, "close" | "openNative" | "key" | "setTokens" | "leave" | "toggleFullscreen" | "setFullscreen" | "isFullscreen"> {
  /** Mostrar una sección de la interfaz normal. */
  openNative(section: string): void;
  /** Atajos de la app para las teclas que el tema no usó. */
  key(k: KeyMsg): void;
}

type Listener = () => void;

export function setupThemes(deps: ManagerDeps) {
  let themes: ThemeInfo[] = [];
  let active: ThemeInfo | null = null;
  let host: ThemeHost | null = null;
  let playerOpen = false;
  /** Tema app: la interfaz normal está a la vista encima del tema. */
  let nativeShown = false;
  let wentFullscreen = false;
  /** Sección de Muiska que abrió el tema: «Atrás» desde ella vuelve al tema. */
  let nativeSection = "home";
  let backs: number[] = [];
  trackState(deps.player);
  const listeners = new Set<Listener>();
  const changed = () => listeners.forEach((f) => f());

  // ---------- Escenario ----------
  const stage = document.createElement("div");
  stage.className = "theme-stage";
  stage.hidden = true;
  const pill = document.createElement("button");
  pill.type = "button";
  pill.className = "theme-pill";
  document.body.append(stage);
  document.documentElement.append(pill);
  /** El estilo en línea lleva display:…!important (para que ningún CSS lo oculte), así que
   *  mostrar/ocultar se hace aquí y no solo con `hidden`. */
  const showPill = (on: boolean) => {
    pill.hidden = !on;
    pill.style.setProperty("display", on ? "inline-flex" : "none", "important");
  };
  showPill(false);
  // Estilos en línea con !important: un tema no puede esconder la salida.
  const pillStyle = (where: "corner" | "top") =>
    pill.setAttribute(
      "style",
      [
        "position:fixed!important",
        "z-index:2147483646!important",
        where === "corner" ? "top:calc(10px + env(safe-area-inset-top))!important;right:12px!important" : "top:calc(8px + env(safe-area-inset-top))!important;left:50%!important;transform:translateX(-50%)!important",
        `display:${pill.hidden ? "none" : "inline-flex"}!important`,
        "align-items:center!important",
        "gap:6px!important",
        "height:32px!important",
        "padding:0 14px!important",
        "border-radius:999px!important",
        "border:1px solid rgb(255 255 255 / .14)!important",
        "background:rgb(20 22 29 / .82)!important",
        "color:#ede7dc!important",
        "font:600 12px/1 system-ui,sans-serif!important",
        "letter-spacing:.02em!important",
        "cursor:pointer!important",
        "visibility:visible!important",
        "opacity:1",
        "transition:opacity 180ms cubic-bezier(.2,0,0,1)",
        "backdrop-filter:blur(8px)",
      ].join(";"),
    );
  let pillTimer = 0;
  const dimPill = () => {
    window.clearTimeout(pillTimer);
    pill.style.opacity = "1";
    pillTimer = window.setTimeout(() => (pill.style.opacity = "0.28"), 2600);
  };
  pill.addEventListener("pointerenter", () => (pill.style.opacity = "1"));
  pill.addEventListener("pointerleave", dimPill);
  pill.addEventListener("click", () => {
    if (active?.manifest?.kind === "player") closePlayer();
    else if (active?.manifest?.kind === "app") (nativeShown ? showTheme() : showNative("home"));
  });

  function layoutStage() {
    const kind = active?.manifest?.kind;
    const tb = document.getElementById("titlebar");
    // Tema app en escritorio: debajo de la barra de título propia (mover/cerrar la ventana).
    stage.style.top = kind === "app" && tb && !tb.hidden ? `${tb.offsetHeight}px` : "0";
    stage.dataset.kind = kind ?? "";
  }

  // ---------- Opciones de cada tema ----------
  function settingsOf(m: Manifest): Record<string, unknown> {
    let saved: Record<string, unknown> = {};
    try {
      saved = JSON.parse(localStorage.getItem(settingsKey(m.id)) ?? "{}");
    } catch {
      /* corrupto: valores por defecto */
    }
    return cleanSettings(m.settings, saved && typeof saved === "object" ? saved : {});
  }

  function setSetting(id: string, key: string, value: unknown) {
    const info = themes.find((t) => t.id === id);
    if (!info?.manifest) return;
    const next = cleanSettings(info.manifest.settings, { ...settingsOf(info.manifest), [key]: value });
    localStorage.setItem(settingsKey(id), JSON.stringify(next));
    if (active?.id === id) {
      host?.setSettings(next);
      skinSettings(info.manifest, next);
    }
  }

  function resetSettings(id: string) {
    localStorage.removeItem(settingsKey(id));
    const info = themes.find((t) => t.id === id);
    if (active?.id === id && info?.manifest) {
      host?.setSettings(settingsOf(info.manifest));
      skinSettings(info.manifest, settingsOf(info.manifest));
    }
  }

  // ---------- Anfitrión ----------
  const hostDeps: HostDeps = {
    ...deps,
    close: () => closePlayer(),
    openNative: (s) => showNative(s),
    toggleFullscreen: () => {
      if (IS_ANDROID) return;
      const w = getCurrentWindow();
      void w.isFullscreen().then((f) => w.setFullscreen(!f));
    },
    setFullscreen: (on) => {
      if (IS_ANDROID) return;
      wentFullscreen = false; // el tema decidió: al cerrarlo no se deshace
      void getCurrentWindow().setFullscreen(on);
    },
    isFullscreen: () => (IS_ANDROID ? Promise.resolve(false) : getCurrentWindow().isFullscreen()),
    key: (k) => onKey(k),
    setTokens: setLiveTokens,
    leave: () => {
      if (IS_ANDROID) void native("leave").catch(() => {});
      else if (!pill.hidden) showNative("home");
    },
  };

  function mountHost(info: ThemeInfo) {
    host?.destroy();
    host = null;
    const m = info.manifest;
    if (!m || m.kind === "css") return;
    host = new ThemeHost(stage, hostDeps, m, info.id, settingsOf(m));
  }

  async function apply(info: ThemeInfo | null) {
    if (playerOpen) closePlayer();
    host?.destroy();
    host = null;
    active = info?.manifest ? info : null;
    nativeShown = false;
    await applySkin(active?.id ?? null, active?.manifest ?? null, active?.manifest ? settingsOf(active.manifest) : {});
    layoutStage();
    if (active) mountHost(active);
    const kind = active?.manifest?.kind;
    stage.hidden = kind !== "app";
    (host as ThemeHost | null)?.setVisible(kind === "app");
    showPill(kind === "app");
    if (kind === "app") {
      pillStyle("top");
      syncPill();
      pill.textContent = "Muiska";
      pill.title = "Ver la interfaz normal";
      dimPill();
    }
    document.documentElement.dataset.themeKind = kind ?? "none";
    changed();
  }

  /** Un tema app aceptado puede prescindir del botón «Muiska» (`exitButton: "hidden"`). */
  function syncPill() {
    const m = active?.manifest;
    if (m?.kind !== "app") return;
    showPill(nativeShown || m.exitButton !== "hidden" || localStorage.getItem(ACTIVE_KEY) !== active!.id);
  }

  // ---------- Tema de reproductor ----------
  function openPlayer(): boolean {
    if (!host || active?.manifest?.kind !== "player") return false;
    if (playerOpen) return true;
    playerOpen = true;
    stage.hidden = false;
    host.setVisible(true);
    pillStyle("corner");
    pill.textContent = "✕  Cerrar";
    pill.title = "Volver a Muiska (Esc)";
    showPill(true);
    dimPill();
    host.focus();
    if (!IS_ANDROID) {
      const w = getCurrentWindow();
      void w.isFullscreen().then((f) => {
        if (!f && playerOpen) {
          wentFullscreen = true;
          void w.setFullscreen(true);
        }
      });
    }
    changed();
    return true;
  }

  function closePlayer() {
    if (!playerOpen) return;
    playerOpen = false;
    stage.hidden = true;
    showPill(false);
    host?.setVisible(false);
    if (wentFullscreen) {
      wentFullscreen = false;
      void getCurrentWindow().setFullscreen(false);
    }
    changed();
  }

  // ---------- Tema app ----------
  function showNative(section: string) {
    const kind = active?.manifest?.kind;
    if (kind === "player") closePlayer();
    if (kind === "app") {
      nativeShown = true;
      nativeSection = section.split("/")[0];
      stage.hidden = true;
      host?.setVisible(false);
      pill.textContent = "← Volver al tema";
      pill.title = "Volver al tema";
      showPill(true);
      dimPill();
    }
    deps.openNative(section);
    changed();
  }

  function showTheme() {
    if (active?.manifest?.kind !== "app") return;
    nativeShown = false;
    stage.hidden = false;
    host?.setVisible(true);
    pill.textContent = "Muiska";
    pill.title = "Ver la interfaz normal";
    syncPill();
    dimPill();
    host?.focus();
    changed();
  }

  // ---------- Teclado ----------
  function onKey(k: KeyMsg) {
    if (k.ctrl && k.shift && k.key === "Backspace") return void emergency();
    if (k.key === "Escape") {
      if (playerOpen) return closePlayer();
      if (active?.manifest?.kind === "app" && !nativeShown) {
        if (host?.back()) return;
        // Con el botón oculto, Esc no saca del tema: para eso está Ctrl+Shift+Retroceso.
        if (!pill.hidden) return void showNative("home");
      }
    }
    deps.key(k);
  }

  function emergency() {
    void activate(null, false).then(() => deps.toast("Tema desactivado (Ctrl+Shift+Retroceso)"));
  }

  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.shiftKey && e.key === "Backspace") {
      e.preventDefault();
      emergency();
    }
  });

  // ---------- Activar con confirmación ----------
  const bar = document.createElement("div");
  bar.setAttribute("role", "alertdialog");
  bar.hidden = true;
  document.documentElement.append(bar);
  let confirmTimer = 0;

  function askToKeep(prevId: string | null, name: string) {
    window.clearInterval(confirmTimer);
    let left = CONFIRM_SECONDS;
    bar.setAttribute(
      "style",
      [
        "position:fixed!important",
        "z-index:2147483647!important",
        "left:50%!important",
        "bottom:calc(18px + env(safe-area-inset-bottom))!important",
        "transform:translateX(-50%)!important",
        "display:flex!important",
        "align-items:center!important",
        "gap:10px!important",
        // Con left:50% el ancho automático no pasa de media pantalla: en el móvil partía el texto.
        "width:max-content!important",
        "max-width:calc(100vw - 24px)!important",
        "padding:10px 10px 10px 16px!important",
        "border-radius:16px!important",
        "background:#14161d!important",
        "border:1px solid #2b2f3b!important",
        "color:#ede7dc!important",
        "font:500 13px/1.3 system-ui,sans-serif!important",
        "box-shadow:0 10px 30px rgb(0 0 0 / .45)!important",
        "visibility:visible!important",
        "opacity:1!important",
      ].join(";"),
    );
    const btn = (label: string, primary: boolean, run: () => void) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.setAttribute(
        "style",
        `all:unset!important;display:inline-block!important;cursor:pointer!important;padding:8px 14px!important;border-radius:999px!important;font:600 13px/1 system-ui,sans-serif!important;${primary ? "background:#8a7df2!important;color:#0d0e12!important" : "background:#232631!important;color:#ede7dc!important"}`,
      );
      b.addEventListener("click", run);
      return b;
    };
    const text = document.createElement("span");
    const paint = () => (text.textContent = t("¿Mantener «{0}»? Se revierte en {1} s", { 0: name, 1: left }));
    paint();
    const done = () => {
      window.clearInterval(confirmTimer);
      // El estilo en línea lleva display:flex!important: hay que reemplazarlo, `hidden` no basta.
      bar.setAttribute("style", "display:none!important");
      bar.hidden = true;
      bar.replaceChildren();
    };
    const keep = () => {
      done();
      localStorage.setItem(ACTIVE_KEY, active?.id ?? "");
      if (active) remember(active.id);
      syncPill();
      changed();
    };
    const revert = () => {
      done();
      void activate(prevId, false);
    };
    bar.replaceChildren(text, btn("Volver", false, revert), btn("Mantener", true, keep));
    bar.hidden = false;
    confirmTimer = window.setInterval(() => {
      left--;
      if (left <= 0) revert();
      else paint();
    }, 1000);
  }

  const keptIds = (): string[] => {
    try {
      const v = JSON.parse(localStorage.getItem(KEPT_KEY) ?? "[]");
      return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
    } catch {
      return [];
    }
  };
  const remember = (id: string) => localStorage.setItem(KEPT_KEY, JSON.stringify([...new Set([...keptIds(), id])].slice(-100)));
  /** Al borrar o reimportar un tema se vuelve a preguntar. */
  const forget = (id: string) => localStorage.setItem(KEPT_KEY, JSON.stringify(keptIds().filter((x) => x !== id)));

  /** Activa un tema (`null` = el de Muiska). Con `confirm`, pregunta si se mantiene. */
  async function activate(id: string | null, confirm = true) {
    const prev = localStorage.getItem(ACTIVE_KEY) || null;
    const info = id ? (themes.find((t) => t.id === id) ?? null) : null;
    if (id && !info?.manifest) throw new Error(info?.error ?? "Ese tema no existe");
    await apply(info);
    if (confirm && id && id !== prev && !info!.bundled && !keptIds().includes(id)) askToKeep(prev, themeText(info!.manifest, info!.manifest!.name));
    else {
      window.clearInterval(confirmTimer);
      bar.hidden = true;
      localStorage.setItem(ACTIVE_KEY, id ?? "");
      syncPill();
    }
  }

  async function refresh() {
    themes = await themesApi.list();
    // Si el tema activo cambió en disco (editor), se recarga con lo nuevo.
    if (active) {
      const fresh = themes.find((t) => t.id === active!.id);
      if (!fresh?.manifest) await apply(null);
      else if (JSON.stringify(fresh.manifest) !== JSON.stringify(active.manifest)) await apply(fresh);
    }
    changed();
    return themes;
  }

  async function init() {
    try {
      await refresh();
      const id = localStorage.getItem(ACTIVE_KEY);
      const info = id ? themes.find((t) => t.id === id) : null;
      if (info?.manifest) await apply(info);
      else if (id) localStorage.setItem(ACTIVE_KEY, "");
    } catch (e) {
      console.warn("[temas]", e);
    }
  }

  /** Recarga el tema activo (tras guardarlo en el editor). */
  async function reloadActive() {
    if (!active) return;
    const fresh = (await refresh()).find((t) => t.id === active?.id);
    if (fresh?.manifest) await apply(fresh);
  }

  window.addEventListener("resize", layoutStage);

  return {
    init,
    refresh,
    reloadActive,
    activate,
    list: () => themes,
    active: () => active,
    savedActiveId: () => localStorage.getItem(ACTIVE_KEY) || null,
    settingsOf,
    setSetting,
    resetSettings,
    hasPlayerTheme: () => active?.manifest?.kind === "player" && !!host,
    openPlayer,
    closePlayer,
    isPlayerOpen: () => playerOpen,
    showTheme,
    /** «Atrás»: `true` si lo consumió el tema. */
    handleBack(): boolean {
      if (playerOpen) {
        closePlayer();
        return true;
      }
      if (active?.manifest?.kind === "app" && !nativeShown) {
        // Red de seguridad sin teclado: varios «Atrás» seguidos sacan de cualquier tema.
        const now = Date.now();
        backs = [...backs.filter((t) => now - t < 2000), now];
        if (backs.length >= PANIC_BACKS) {
          backs = [];
          showNative("home");
          deps.toast("Estás en la interfaz de Muiska. Los temas están en Ajustes → Apariencia");
          return true;
        }
        if (host?.back()) return true;
        if (!pill.hidden) return false;
        // Tema sin botón «Muiska» que no atiende «Atrás»: nunca debe dejar sin salida.
        showNative("home");
        return true;
      }
      return false;
    },
    /** «Atrás» en la sección de Muiska que abrió el tema: se vuelve a él. */
    nativeBack(view: string): boolean {
      if (active?.manifest?.kind !== "app" || !nativeShown || view !== nativeSection) return false;
      showTheme();
      return true;
    },
    forget,
    /** En temas app, al volver a Inicio en la interfaz normal se regresa al tema. */
    nativeHome(): boolean {
      if (active?.manifest?.kind === "app" && nativeShown) {
        showTheme();
        return true;
      }
      return false;
    },
    likesChanged: () => host?.likesChanged(),
    playlistsChanged: () => host?.playlistsChanged(),
    volumeChanged: () => host?.volumeChanged(),
    hostDeps,
    onChange(f: Listener) {
      listeners.add(f);
      return () => listeners.delete(f);
    },
  };
}

export type ThemeManager = ReturnType<typeof setupThemes>;
