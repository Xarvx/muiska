/*
 * Muiska — puente de temas (window.MuiskaAPI), versión 2.
 *
 * Muiska lo inyecta al principio de la página de cada tema. Corre dentro de un iframe
 * aislado (sandbox, origen opaco, sin red): no hay acceso a la app ni a Tauri, solo a este
 * objeto. Todo lo que hace pasa por un MessagePort hacia la app, que valida cada petición.
 *
 * Documentación completa: docs/temas/README.md · Tipos: docs/temas/muiska-api.d.ts
 */
(() => {
  "use strict";
  if (window.MuiskaAPI) return;

  // Defensa en profundidad: WebView2 inyecta en todos los marcos los scripts de Tauri, que
  // aquí no sirven de nada (la app no atiende al iframe y la CSP bloquea ipc.localhost).
  // Se corta además el canal nativo antes de que corra cualquier script del tema.
  try {
    if (window.chrome) delete window.chrome.webview;
    delete window.chrome;
  } catch {
    /* sin acceso: nada que quitar */
  }

  const API_VERSION = 2;
  const host = window.parent;
  let port = null;
  let seq = 0;
  const pending = new Map();
  const outbox = [];
  const handlers = new Map();
  let ready = false;
  let resolveReady;
  const readyPromise = new Promise((r) => (resolveReady = r));

  const freeze = (o) => {
    if (o && typeof o === "object" && !Object.isFrozen(o)) {
      Object.freeze(o);
      for (const k of Object.keys(o)) freeze(o[k]);
    }
    return o;
  };

  let state = freeze({
    currentTrack: null,
    isPlaying: false,
    isLoading: false,
    progress: 0,
    duration: 0,
    buffered: 0,
    volume: 0.5,
    shuffle: false,
    repeat: "off",
    queue: [],
    queueOffset: 0,
    queueIndex: -1,
    context: null,
    playlists: [],
    lyrics: null,
    stream: null,
    theme: { scheme: "dark", accent: "#8a7df2", accentInk: "#0d0e12", coverColor: null },
    platform: "desktop",
    visible: true,
    locale: "es",
    motion: "full",
    fullscreen: false,
    settings: {},
    appVersion: "",
  });
  let settings = freeze({});
  let themeInfo = freeze({ id: "", name: "", version: "", kind: "player" });
  let store = {};
  /** Traducciones del manifest («i18n»): { "en": { "texto": "translation" } }. */
  let dict = {};
  /** Funciones que atienden «Atrás» (`ui.onBack`). */
  const backHandlers = [];

  // ---------- Transporte ----------
  function send(msg) {
    if (port) port.postMessage(msg);
    else outbox.push(msg);
  }

  function call(method, ...args) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      send({ t: "call", id, method, args });
    });
  }

  function emit(name, data) {
    const set = handlers.get(name);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(data);
      } catch (e) {
        report("error", `Error en el oyente de «${name}»: ${e && e.stack ? e.stack : e}`);
      }
    }
  }

  function onPortMessage(e) {
    const m = e.data;
    if (!m || typeof m !== "object") return;
    switch (m.t) {
      case "init":
        state = freeze(m.state);
        settings = freeze(m.settings || {});
        themeInfo = freeze(m.theme || themeInfo);
        store = m.storage && typeof m.storage === "object" ? m.storage : {};
        dict = m.i18n && typeof m.i18n === "object" ? m.i18n : {};
        applyCss(m.css || {});
        applyDataset();
        translateDom();
        ready = true;
        resolveReady(api);
        emit("ready", api);
        break;
      case "state": {
        state = freeze({ ...state, ...m.patch });
        applyDataset();
        if ("locale" in m.patch) translateDom();
        for (const [name, data] of m.events || []) emit(name, data);
        break;
      }
      case "settings":
        settings = freeze(m.settings || {});
        applyDataset();
        applyCss(m.css || {});
        emit("settingsChange", settings);
        break;
      case "back": {
        // El último en registrarse atiende primero; el que devuelva false lo deja pasar.
        for (const fn of [...backHandlers].reverse()) {
          try {
            if (fn() !== false) return;
          } catch (e) {
            report("error", `Error en onBack: ${e && e.stack ? e.stack : e}`);
          }
        }
        call("ui.leave").catch(() => {});
        break;
      }
      case "css":
        applyCss(m.css || {});
        break;
      case "result": {
        const p = pending.get(m.id);
        if (!p) return;
        pending.delete(m.id);
        if (m.ok) p.resolve(m.value);
        else p.reject(new Error(m.error || "Error"));
        break;
      }
    }
  }

  window.addEventListener("message", (e) => {
    if (port || e.source !== host) return;
    const d = e.data;
    if (!d || d.muiska !== "connect" || !e.ports || !e.ports[0]) return;
    port = e.ports[0];
    port.onmessage = onPortMessage;
    while (outbox.length) port.postMessage(outbox.shift());
  });
  if (host && host !== window) host.postMessage({ muiska: "hello", api: API_VERSION }, "*");

  // ---------- Traducción del HTML estático ----------
  // <h1 data-i18n>Pon un disco</h1> y <button data-i18n-attr="aria-label title" aria-label="…">:
  // el texto original (el que escribió el tema) se guarda y se traduce con manifest.json → i18n
  // al arrancar y cada vez que el usuario cambia de idioma.
  const originals = new WeakMap();
  function translateDom() {
    document.querySelectorAll("[data-i18n], [data-i18n-attr]").forEach((el) => {
      let o = originals.get(el);
      if (!o) {
        o = { attrs: {} };
        if (el.hasAttribute("data-i18n")) o.text = el.textContent;
        for (const a of (el.getAttribute("data-i18n-attr") || "").split(/\s+/).filter(Boolean)) o.attrs[a] = el.getAttribute(a);
        originals.set(el, o);
      }
      if (o.text !== undefined) el.textContent = api.t(o.text.trim());
      for (const [a, v] of Object.entries(o.attrs)) if (v !== null) el.setAttribute(a, api.t(v));
    });
  }

  // ---------- CSS y atributos para temas que reaccionan solo con CSS ----------
  function applyCss(vars) {
    const root = document.documentElement;
    for (const [k, v] of Object.entries(vars)) {
      if (typeof k === "string" && k.startsWith("--")) root.style.setProperty(k, String(v));
    }
  }

  function applyDataset() {
    const d = document.documentElement.dataset;
    d.playing = String(state.isPlaying);
    d.loading = String(state.isLoading);
    d.hasTrack = String(!!state.currentTrack);
    d.platform = state.platform;
    d.scheme = state.theme.scheme;
    document.documentElement.lang = state.locale;
    d.motion = state.motion || "full";
    d.fullscreen = String(!!state.fullscreen);
    d.shuffle = String(state.shuffle);
    d.repeat = state.repeat;
    d.visible = String(state.visible);
    d.liked = String(!!(state.currentTrack && state.currentTrack.liked));
    for (const [k, v] of Object.entries(settings)) {
      if (typeof v !== "boolean" && typeof v !== "string") continue;
      document.documentElement.setAttribute("data-setting-" + k, String(v));
      // Forma antigua de los ids con mayúsculas (`miOpcion` → data-setting-mi-opcion).
      if (/[A-Z]/.test(k) && !k.includes("-")) d["setting" + k.charAt(0).toUpperCase() + k.slice(1)] = String(v);
    }
  }

  // ---------- Consola: los errores del tema llegan al editor de Muiska ----------
  function fmt(args) {
    return args
      .map((a) => {
        if (a instanceof Error) return a.stack || a.message;
        if (typeof a === "object") {
          try {
            return JSON.stringify(a);
          } catch {
            return String(a);
          }
        }
        return String(a);
      })
      .join(" ")
      .slice(0, 2000);
  }
  function report(level, text) {
    send({ t: "log", level, text: String(text).slice(0, 2000) });
  }
  for (const level of ["log", "info", "warn", "error"]) {
    const orig = console[level].bind(console);
    console[level] = (...args) => {
      orig(...args);
      report(level, fmt(args));
    };
  }
  window.addEventListener("error", (e) => report("error", `${e.message} (${(e.filename || "").split("/").pop()}:${e.lineno})`));
  window.addEventListener("unhandledrejection", (e) => report("error", `Promesa rechazada: ${fmt([e.reason])}`));

  // ---------- Teclado: lo que el tema no use vuelve a la app (Escape, espacio…) ----------
  window.addEventListener("keydown", (e) => {
    if (e.defaultPrevented) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    send({ t: "key", key: e.key, code: e.code, ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey });
  });

  // ---------- Utilidades ----------
  const util = {
    /** 83 → "1:23" · 3725 → "1:02:05" */
    formatTime(sec) {
      const s = Math.max(0, Math.floor(Number(sec) || 0));
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const r = String(s % 60).padStart(2, "0");
      return h ? `${h}:${String(m).padStart(2, "0")}:${r}` : `${m}:${r}`;
    },
    /** Índice de la línea de letra que toca en el segundo `t` (-1 antes de la primera). */
    lineAt(lines, t) {
      let lo = 0;
      let hi = (lines || []).length - 1;
      let ans = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (lines[mid].time <= t) {
          ans = mid;
          lo = mid + 1;
        } else hi = mid - 1;
      }
      return ans;
    },
    /** Interpola entre dos colores #rrggbb (k = 0..1). */
    mix(a, b, k) {
      const p = (h) => [1, 3, 5].map((i) => parseInt(String(h).slice(i, i + 2), 16) || 0);
      const [x, y] = [p(a), p(b)];
      return "#" + x.map((v, i) => Math.round(v + (y[i] - v) * k).toString(16).padStart(2, "0")).join("");
    },
  };

  const refs = (list) => (Array.isArray(list) ? list : [list]).map(trackRef);
  const trackRef = (t) => (t && typeof t === "object" ? t.ref : t);

  // ---------- La API pública ----------
  const api = {
    version: API_VERSION,
    /** Instantánea inmutable del reproductor (se reemplaza en cada cambio). */
    get state() {
      return state;
    },
    /** Valores actuales de las opciones declaradas en `manifest.json → settings`. */
    get settings() {
      return settings;
    },
    /** `{ id, name, version, kind }` del tema activo. */
    get theme() {
      return themeInfo;
    },
    get isReady() {
      return ready;
    },
    /** Idioma de la interfaz de Muiska («es», «en»…). También en `state.locale`. */
    get locale() {
      return state.locale;
    },
    /**
     * Traduce un texto del tema con su `manifest.json → i18n` al idioma actual. Sin traducción
     * devuelve el texto tal cual. `vars` rellena huecos `{nombre}`: t("{n} pistas", { n: 3 }).
     */
    t(text, vars) {
      const s = String(text);
      const table = dict[state.locale];
      let out = table && typeof table[s] === "string" ? table[s] : s;
      if (vars && typeof vars === "object") out = out.replace(/\{(\w+)\}/g, (all, k) => (k in vars ? String(vars[k]) : all));
      return out;
    },
    /** `await MuiskaAPI.ready()` o `MuiskaAPI.ready(fn)`: espera al primer estado. */
    ready(fn) {
      if (typeof fn === "function") readyPromise.then(fn);
      return readyPromise;
    },
    /** Suscribirse a un evento. Devuelve la función para cancelar. */
    on(event, fn) {
      if (typeof fn !== "function") throw new TypeError("MuiskaAPI.on: falta la función");
      let set = handlers.get(event);
      if (!set) handlers.set(event, (set = new Set()));
      set.add(fn);
      if (event === "ready" && ready) queueMicrotask(() => fn(api));
      return () => set.delete(fn);
    },
    off(event, fn) {
      handlers.get(event)?.delete(fn);
    },
    once(event, fn) {
      const off = api.on(event, (d) => {
        off();
        fn(d);
      });
      return off;
    },

    controls: {
      play: () => call("play"),
      pause: () => call("pause"),
      toggle: () => call("toggle"),
      next: () => call("next"),
      prev: () => call("prev"),
      /** Saltar al segundo indicado. */
      seek: (seconds) => call("seek", Number(seconds)),
      /** Volumen de 0 a 1. */
      setVolume: (v) => call("setVolume", Number(v)),
      setShuffle: (on) => call("setShuffle", !!on),
      toggleShuffle: () => call("setShuffle", !state.shuffle),
      /** "off" | "all" | "one" */
      setRepeat: (mode) => call("setRepeat", String(mode)),
      cycleRepeat: () => call("cycleRepeat"),
      /** Reproducir la posición `i` de la cola actual. */
      playQueueIndex: (i) => call("playQueueIndex", Number(i)),
      /** Reproducir una pista (objeto Track o su `ref`) sola. */
      playTrack: (track) => call("playTracks", [trackRef(track)], 0),
      /** Reemplazar la cola por estas pistas y empezar en `index`. */
      playTracks: (tracks, index = 0, name = "") => call("playTracks", (tracks || []).map(trackRef), Number(index), String(name)),
      /** Reproducir una playlist de la biblioteca (por su `id`). */
      loadPlaylist: (playlistId, index = 0) => call("loadPlaylist", Number(playlistId), Number(index)),
      /** Poner una pista justo después de la actual. */
      playNext: (track) => call("playNext", trackRef(track)),
      /** Añadir una pista al final de la cola. */
      enqueue: (track) => call("enqueue", trackRef(track)),
      removeFromQueue: (i) => call("removeFromQueue", Number(i)),
      /** Marcar/desmarcar «Me gusta». Sin argumentos: alterna la pista actual. */
      like: (on, track) => call("like", on === undefined ? null : !!on, track ? trackRef(track) : null),
    },

    library: {
      /** Playlists de la biblioteca. */
      playlists: () => call("library.playlists"),
      /** `{ playlist, tracks }` de una playlist de la biblioteca. */
      playlist: (id) => call("library.playlist", Number(id)),
      /** Buscar en YouTube Music: `{ tracks, albums, artists, playlists }`. */
      search: (query) => call("library.search", String(query)),
      /** Letra de la pista actual (o de otra). */
      lyrics: (track) => call("library.lyrics", track ? trackRef(track) : null),
      /** Recomendaciones de Inicio: `Shelf[]`. */
      home: (refresh = false) => call("library.home", !!refresh),
      suggest: (query) => call("library.suggest", String(query)),
      genres: () => call("library.genres"),
      genre: (id) => call("library.genre", String(id)),
      /** Abrir un álbum, un artista, una playlist de YouTube Music o la radio de una pista. */
      album: (id) => call("library.collection", "album", String(id)),
      artist: (id) => call("library.collection", "artist", String(id)),
      onlinePlaylist: (id) => call("library.collection", "playlist", String(id)),
      radio: (track) => call("library.radio", trackRef(track)),
      /** Pistas de un mix de Inicio (`shelf.mixes[].id`). */
      mix: (id) => call("library.mix", String(id)),
      /** Ficha de un artista por su nombre (para abrirlo desde una canción). */
      findArtist: (name) => call("library.findArtist", String(name)),
      /** Perfil: escuchas de los últimos `days` días (0 = todo). */
      profile: (days = 30) => call("library.profile", Number(days)),
      createPlaylist: (name) => call("library.createPlaylist", String(name)),
      renamePlaylist: (id, name) => call("library.renamePlaylist", Number(id), String(name)),
      /** Muiska pide confirmación al usuario. Devuelve si se borró. */
      deletePlaylist: (id) => call("library.deletePlaylist", Number(id)),
      addToPlaylist: (id, tracks) => call("library.addToPlaylist", Number(id), refs(tracks)),
      removeFromPlaylist: (id, index) => call("library.removeFromPlaylist", Number(id), Number(index)),
      moveInPlaylist: (id, from, to) => call("library.moveInPlaylist", Number(id), Number(from), Number(to)),
      /** Importar una playlist pública de Spotify por su enlace. */
      importSpotify: (url) => call("library.importSpotify", String(url)),
      resyncPlaylist: (id) => call("library.resyncPlaylist", Number(id)),
    },

    downloads: {
      list: () => call("downloads.list"),
      add: (tracks) => call("downloads.add", refs(tracks)),
      /** Muiska pide confirmación al usuario. Devuelve si se borraron. */
      remove: (tracks) => call("downloads.remove", refs(tracks)),
    },

    app: {
      /** Ajustes de Muiska que un tema puede leer y cambiar (`state.settings`). */
      get settings() {
        return state.settings || {};
      },
      set: (key, value) => call("app.set", String(key), value),
    },

    ui: {
      /** Cerrar el tema de reproductor y volver a la interfaz normal. */
      close: () => call("ui.close"),
      /** Mostrar la interfaz normal de Muiska en una sección. */
      openNative: (section = "home") => call("ui.openNative", String(section)),
      /** Atender «Atrás» y Esc (temas `app`). `fn` devuelve `false` si no hizo nada. */
      onBack(fn) {
        if (typeof fn !== "function") throw new TypeError("MuiskaAPI.ui.onBack: falta la función");
        backHandlers.push(fn);
        call("ui.handlesBack", true).catch(() => {});
        return () => {
          const i = backHandlers.indexOf(fn);
          if (i >= 0) backHandlers.splice(i, 1);
          if (!backHandlers.length) call("ui.handlesBack", false).catch(() => {});
        };
      },
      /** Cambiar en vivo los tokens de la interfaz de Muiska (`null` = quitarlos). */
      setTokens: (tokens) => call("ui.setTokens", tokens || null),
      /** Diálogo de Muiska: `true` si el usuario acepta. */
      confirm: (text, ok = "") => call("ui.confirm", String(text), String(ok)),
      /** Diálogo de Muiska con un campo de texto: el texto, o `null` si cancela. */
      prompt: (text, placeholder = "") => call("ui.prompt", String(text), String(placeholder)),
      /** Mensaje breve de la app (máx. 140 caracteres). */
      toast: (text) => call("ui.toast", String(text)),
      /** Escritorio: alternar la pantalla completa de la ventana. */
      toggleFullscreen: () => call("ui.toggleFullscreen"),
      /** Escritorio: poner (true) o quitar (false) la pantalla completa de la ventana. */
      enterFullscreen: () => call("ui.setFullscreen", true),
      exitFullscreen: () => call("ui.setFullscreen", false),
      /** ¿La ventana está a pantalla completa? También en `state.fullscreen`. */
      get isFullscreen() {
        return !!state.fullscreen;
      },
    },

    /** Almacenamiento propio del tema (JSON, máx. 64 KB en total). Lecturas síncronas. */
    storage: {
      get: (key, fallback = null) => (Object.prototype.hasOwnProperty.call(store, key) ? store[key] : fallback),
      set(key, value) {
        store[String(key)] = JSON.parse(JSON.stringify(value === undefined ? null : value));
        return call("storage.set", String(key), store[key]);
      },
      remove(key) {
        delete store[key];
        return call("storage.remove", String(key));
      },
      keys: () => Object.keys(store),
    },

    util: Object.freeze(util),
  };

  Object.freeze(api.controls);
  Object.freeze(api.library);
  Object.freeze(api.downloads);
  Object.freeze(api.app);
  Object.freeze(api.ui);
  Object.freeze(api.storage);
  Object.freeze(api);
  Object.defineProperty(window, "MuiskaAPI", { value: api, writable: false, configurable: false, enumerable: true });
})();
