# Temas de Muiska

Con un tema, Muiska puede verse como quieras. Hay dos maneras de hacerlo:

- **Solo CSS:** cambias colores, esquinas y tipografía de la interfaz normal.
- **HTML, CSS y JavaScript:** creas tu propia pantalla de reproducción, o una interfaz entera.

En los dos casos no tocas el código de Muiska. Un tema es una carpeta con unos pocos archivos. Habla con el reproductor solo a través de `window.MuiskaAPI`, un puente seguro: un tema puede controlar la música, pero no puede leer tus archivos ni conectarse a internet.

> **Resumen rápido**
> - **Carpeta de temas:** Ajustes → Apariencia → Temas → **Abrir carpeta**. La sección [Dónde viven los temas](#dónde-viven-los-temas) da las rutas.
> - **Archivos de un tema:** `manifest.json`, más `style.css` y/o `index.html` + `theme.js`.
> - **Desde los scripts del tema:** lees `MuiskaAPI.state`, escuchas eventos con `MuiskaAPI.on(...)` y das órdenes con `MuiskaAPI.controls.*`.
> - **Si un tema rompe la vista:** pulsa **Ctrl+Shift+Retroceso** para volver al tema base. Al activar un tema nuevo, Muiska también pregunta «¿Mantener?» y lo revierte solo si no respondes.

---

## Índice

1. [Tipos de tema](#1-tipos-de-tema)
2. [Tu primer tema en 5 minutos](#2-tu-primer-tema-en-5-minutos)
3. [Dónde viven los temas](#dónde-viven-los-temas)
4. [`manifest.json`](#4-manifestjson)
5. [Temas solo CSS: los tokens](#5-temas-solo-css-los-tokens)
6. [Temas HTML: cómo se cargan](#6-temas-html-cómo-se-cargan)
7. [Referencia de `MuiskaAPI`](#7-referencia-de-muiskaapi)
8. [Eventos](#8-eventos)
9. [CSS y atributos automáticos dentro del tema](#9-css-y-atributos-automáticos-dentro-del-tema)
10. [Opciones para el usuario (`settings`)](#10-opciones-para-el-usuario-settings)
11. [Teclado, salir y volver](#11-teclado-salir-y-volver)
12. [Seguridad: qué puede y qué no puede un tema](#12-seguridad-qué-puede-y-qué-no-puede-un-tema)
13. [Fuentes, imágenes y otros archivos](#13-fuentes-imágenes-y-otros-archivos)
14. [Plantillas y editor integrado](#14-plantillas-y-editor-integrado)
15. [Compartir temas (`.muiska-tema`)](#15-compartir-temas-muiska-tema)
16. [Depurar y errores frecuentes](#16-depurar-y-errores-frecuentes)
17. [Los temas incluidos, como ejemplos](#17-los-temas-incluidos-como-ejemplos)
18. [Versiones de la API](#18-versiones-de-la-api)
19. [Idiomas: tu tema en español, inglés…](#19-idiomas-tu-tema-en-español-inglés)

---

## 1. Tipos de tema

| `kind` | Qué cambia | Archivos mínimos | Ejemplo incluido |
|---|---|---|---|
| `css` | Colores, esquinas y tipografía de la interfaz normal. No añade pantallas. | `manifest.json` + `style.css` (o `tokens` en el manifest) | Los que crea la plantilla «Paleta» |
| `player` | Sustituye la pantalla **Reproduciendo**: la pantalla completa en el PC y el reproductor abierto en el móvil. | `manifest.json` + `index.html` | **Vinilo**, **Cartel** |
| `app` | Sustituye **toda la interfaz**. La normal queda a un toque, con el botón «Muiska» de arriba o con Esc. | `manifest.json` + `index.html` | **Terminal** |

Un tema `player` o `app` también puede declarar `styles` para retocar la interfaz normal a la vez.

---

## 2. Tu primer tema en 5 minutos

### Opción A: con una plantilla, sin programar

1. Ve a **Ajustes → Apariencia → Temas → Crear con plantilla**.
2. Elige una plantilla y toca las opciones. La vista previa usa la canción que está sonando.
3. Pulsa **Guardar y usar**. Si quieres ir más allá, pulsa **Editar código**: verás los archivos que escribió la plantilla y podrás cambiarlos.

### Opción B: a mano

Crea la carpeta `themes/hola/` dentro de la [carpeta de temas](#dónde-viven-los-temas) con estos tres archivos.

**`manifest.json`**

```json
{
  "id": "hola",
  "name": "Hola",
  "version": "1.0.0",
  "author": "Tu nombre",
  "description": "Mi primer tema",
  "api": 1,
  "kind": "player",
  "entry": "index.html"
}
```

**`index.html`**

```html
<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="stylesheet" href="style.css" />
</head>
<body>
  <img id="cover" alt="" />
  <h1 id="title">Nada sonando</h1>
  <button id="play">▶ / ❚❚</button>
  <script src="theme.js"></script>
</body>
</html>
```

**`theme.js`**

```js
const api = window.MuiskaAPI;

function pintar() {
  const t = api.state.currentTrack;           // la canción actual (o null)
  document.getElementById("title").textContent = t ? `${t.title} — ${t.artist}` : "Nada sonando";
  document.getElementById("cover").src = t?.cover ?? "";
}

api.ready(pintar);                             // espera al primer estado
api.on("trackChange", pintar);                 // y repinta cuando cambie la canción
document.getElementById("play").onclick = () => api.controls.toggle();
```

Para probarlo:

1. Vuelve a **Ajustes → Apariencia**. «Hola» aparece en la lista.
2. Tócalo para activarlo.
3. Abre la pantalla completa (botón ⛶ o tecla **F**) o, en el móvil, toca el mini reproductor. Verás tu tema.

> No hace falta incluir ningún script de Muiska: la app inyecta `MuiskaAPI` al principio de tu `index.html`, antes de cualquier script tuyo.

---

## Dónde viven los temas

| Sistema | Carpeta |
|---|---|
| Windows | `%APPDATA%\studio.kxtudios.muiska\themes\` |
| Linux | `~/.local/share/studio.kxtudios.muiska/themes/` |
| Android | Carpeta privada de la app. Instala temas con **Importar** (archivos `.muiska-tema`) o créalos con el editor. |

Cada tema es una subcarpeta cuyo nombre debe coincidir con el `id` del manifest.

Los temas incluidos con Muiska (Vinilo, Terminal, Cartel) se instalan y actualizan solos. Para modificarlos, usa **⋯ → Duplicar para editar**: la copia es tuya y Muiska no la toca.

---

## 4. `manifest.json`

| Campo | Tipo | Obligatorio | Descripción |
|---|---|---|---|
| `id` | texto | sí | Igual que el nombre de la carpeta. Minúsculas, números, `-` y `_`; no puede empezar por `-` ni `_`; máximo 48. |
| `name` | texto | sí | Nombre visible (máx. 60 caracteres). |
| `version` | texto | no | Versión del tema, p. ej. `"1.2.0"`. |
| `author` | texto | no | Tu nombre o alias. |
| `description` | texto | no | Una o dos frases; se ven en la tarjeta del tema. |
| `api` | número | no (1) | Versión de `MuiskaAPI` que usa el tema. Hoy solo existe la `1`. |
| `kind` | `"css"` \| `"player"` \| `"app"` | sí | Ver [tipos de tema](#1-tipos-de-tema). |
| `entry` | ruta | no (`index.html`) | Página de entrada de los temas `player`/`app`. |
| `styles` | ruta | no | CSS que se aplica a la **interfaz normal** (cualquier tipo de tema). |
| `tokens` | objeto | no | Colores para `"dark"` y/o `"light"`. Ver [tokens](#5-temas-solo-css-los-tokens). |
| `settings` | lista | no | Opciones que el usuario cambia desde Ajustes. Ver [opciones](#10-opciones-para-el-usuario-settings). |
| `preview` | ruta | no | Imagen de muestra para la tarjeta (`.svg`, `.png`, `.jpg`, `.webp`) en 16:9. |
| `i18n` | objeto | no | Traducciones del tema: `{ "en": { "texto original": "translation" } }`. Ver [idiomas](#19-idiomas-tu-tema-en-español-inglés). |

Muiska valida el manifest al listar los temas. Si algo falla (un archivo que no existe, un `id` que no coincide con la carpeta…), el tema aparece como **no válido** con la razón exacta.

---

## 5. Temas solo CSS: los tokens

La interfaz de Muiska se pinta con variables CSS (*tokens*). **Son el contrato estable**: los nombres no cambiarán entre versiones. Las clases internas sí pueden cambiar.

### Tokens de color

| Token | Para qué se usa |
|---|---|
| `--bg-primary` | Fondo de la app. |
| `--surface-1`, `--surface-2`, `--surface-3` | Superficies, de la más baja a la más alta: paneles, tarjetas, menús. |
| `--line` | Bordes y separadores. |
| `--text-primary`, `--text-secondary`, `--text-muted` | Texto principal, secundario y apagado. |
| `--accent` | Acento: botones principales y elementos activos. Por defecto sigue a la carátula. |
| `--accent-ink` | Texto e iconos encima del acento. |
| `--accent-soft` | Acento translúcido para fondos (se calcula a partir de `--accent`). |
| `--danger` | Acciones destructivas. |
| `--overlay` | Velo de los diálogos. |
| `--shadow` | Sombra de menús y diálogos. |
| `--liked-from`, `--liked-to` | Degradado de la portada de «Me gusta». |

### Otros tokens

| Token | Para qué se usa |
|---|---|
| `--font-display` | Tipografía de títulos e interfaz. |
| `--font-mono` | Tipografía monoespaciada de metadatos (duraciones, códec…). |
| `--r-sm`, `--r-md`, `--r-lg`, `--r-xl`, `--r-full` | Radios de las esquinas. |
| `--ease`, `--t-fast`, `--t-med` | Curva y duraciones de las transiciones. |

### Dos formas de cambiarlos

**1) En el manifest.** Es lo más sencillo. Muiska los aplica con prioridad sobre el acento de la carátula:

```json
{
  "id": "medianoche",
  "name": "Medianoche",
  "kind": "css",
  "tokens": {
    "dark":  { "--bg-primary": "#0b1020", "--surface-1": "#121831", "--accent": "#f2c14e", "--accent-ink": "#0b1020" },
    "light": { "--bg-primary": "#f4f1ea", "--accent": "#3f5bd1" }
  }
}
```

Si **no** defines `--accent`, el acento sigue cambiando con cada carátula.

**2) En `style.css`.** Aquí puedes escribir cualquier CSS:

```css
:root { --r-md: 4px; --r-lg: 6px; --font-display: Georgia, serif; }
html[data-scheme="dark"] { --surface-1: #161a26; }
.nav__item.is-active { letter-spacing: 0.04em; }   /* clases internas: pueden cambiar */
```

> **Contraste:** el acento que calcula Muiska siempre cumple WCAG AA. Si fijas tus propios colores, comprueba que el texto se lea bien. La plantilla «Paleta» lo ajusta por ti.

---

## 6. Temas HTML: cómo se cargan

- Muiska abre tu `entry` (por defecto `index.html`) en un **iframe aislado**. Se sirve desde `theme://localhost/<id>/…`; en Windows y Android la dirección es `http://theme.localhost/<id>/…`.
- Las rutas relativas funcionan con normalidad: `style.css`, `fonts/x.woff2`, `img/fondo.png`.
- Antes que tus scripts se ejecuta el puente: `window.MuiskaAPI` ya existe. El **estado real** llega un instante después, así que dibuja dentro de `MuiskaAPI.ready(...)` o del evento `ready`.
- **Tema `player`:**
  - El iframe se crea al activar el tema y queda oculto.
  - Se muestra al abrir la pantalla Reproduciendo y se oculta al cerrarla. Recibes `visibilityChange` en ambos casos.
  - En el PC la ventana pasa a pantalla completa mientras tu tema está abierto.
- **Tema `app`:**
  - El iframe ocupa toda la ventana, debajo de la barra de título en el PC.
  - Arriba queda un botón **Muiska** que muestra la interfaz normal; desde ahí, **← Volver al tema** regresa.

**Ciclo de vida típico:**

```js
const api = window.MuiskaAPI;

api.ready(() => {
  render();                                  // primer pintado con api.state
});
api.on("trackChange", render);               // nueva canción
api.on("timeUpdate", ({ progress, duration }) => moverBarra(progress / duration));
api.on("visibilityChange", ({ visible }) => (visible ? reanudarAnimaciones() : pausarAnimaciones()));
```

---

## 7. Referencia de `MuiskaAPI`

Hay tipos de TypeScript completos en [`muiska-api.d.ts`](muiska-api.d.ts). Cópialo junto a tu tema y añade `/// <reference path="muiska-api.d.ts" />` al principio de tu `theme.js`: tu editor te autocompletará la API.

### 7.1 `MuiskaAPI.state`: el estado del reproductor

Es una **instantánea inmutable**: cada cambio la sustituye por otra nueva. Léela cuando la necesites y no guardes referencias a objetos viejos.

| Campo | Tipo | Descripción |
|---|---|---|
| `currentTrack` | `Track \| null` | La canción actual. |
| `isPlaying` | `boolean` | ¿Está sonando? |
| `isLoading` | `boolean` | ¿Está cargando o almacenando en búfer? |
| `progress` | `number` | Segundo actual. |
| `duration` | `number` | Duración en segundos. |
| `buffered` | `number` | Segundos ya cargados. |
| `volume` | `number` | Volumen de 0 a 1. |
| `shuffle` | `boolean` | Aleatorio. |
| `repeat` | `"off" \| "all" \| "one"` | Repetición. |
| `queue` | `Track[]` | La cola, hasta 1000 pistas alrededor de la actual. |
| `queueOffset` | `number` | Posición real de `queue[0]` en la cola completa (0 si la cola cabe entera). |
| `queueIndex` | `number` | Posición real de la canción actual en la cola (-1 si no hay). Su índice dentro de `queue` es `queueIndex - queueOffset`. |
| `context` | `{ name, cover } \| null` | De dónde viene la cola (nombre de la playlist, álbum…). |
| `playlists` | `Playlist[]` | Playlists de la biblioteca. |
| `lyrics` | `Lyrics \| null` | Letra de la canción actual. Llega poco después de `trackChange`, con `lyricsChange`. |
| `stream` | `{ codec, bitrate } \| null` | Datos técnicos del audio (p. ej. `"OPUS"`, `141`). |
| `theme` | `{ scheme, accent, accentInk, coverColor }` | Esquema `"dark"`/`"light"`, acento final, tinta sobre el acento y color crudo de la carátula. |
| `platform` | `"desktop" \| "android"` | Dónde corre Muiska. |
| `visible` | `boolean` | ¿Se ve el tema ahora mismo? |
| `fullscreen` | `boolean` | PC: ¿la ventana está a pantalla completa? En Android siempre `false`. También como `data-fullscreen` en `<html>`. |
| `locale` | `string` | Idioma de la interfaz de Muiska: `"es"`, `"en"`… Ver [idiomas](#19-idiomas-tu-tema-en-español-inglés). |
| `motion` | `"full"` / `"subtle"` / `"off"` | Ajustes → Apariencia → Animaciones. Con `subtle` evita bucles infinitos (discos que giran, textos que se desplazan); con `off`, cualquier animación. Cada animación sin fin gasta CPU y GPU mientras se ve. También como `data-motion` en `<html>`. |

**`Track`**

| Campo | Tipo | Descripción |
|---|---|---|
| `ref` | `string` | Identificador opaco. Pásalo (o pasa la pista entera) a `controls.playTrack`, `enqueue`… |
| `id` | `number \| null` | Id en la biblioteca, o `null` si viene de una búsqueda. |
| `title`, `artist` | `string` | Título y artistas. |
| `album` | `string \| null` | Álbum. |
| `duration` / `durationMs` | `number` | Duración en segundos / milisegundos. |
| `cover` | `string \| null` | URL de la carátula, lista para usar en `<img src>` o en CSS. |
| `videoId` | `string \| null` | Id de YouTube Music, si ya se conoce. |
| `explicit` | `boolean` | Contenido explícito. |
| `liked` | `boolean` | Está en «Me gusta». |

**`Playlist`**: `{ id, name, cover, trackCount, durationMs, liked, source }`. `liked` es `true` en la playlist «Me gusta». `source` vale `"local"` o `"spotify"`.

**`Lyrics`**: `{ synced, lines: [{ time, text }], plain, provider }`. Si `synced` es `true`, `lines` trae cada línea con su segundo. Si no, usa `plain`, el texto entero.

### 7.2 `MuiskaAPI.controls`: dar órdenes

Todas devuelven una **promesa**. Si la orden no es válida, la promesa se rechaza con un `Error` que explica por qué.

| Método | Descripción |
|---|---|
| `play()`, `pause()`, `toggle()` | Reproducir, pausar, alternar. |
| `next()`, `prev()` | Siguiente / anterior. `prev()` vuelve al inicio si ya pasaron 3 s. |
| `seek(segundos)` | Saltar a un segundo. |
| `setVolume(0..1)` | Volumen. |
| `setShuffle(bool)`, `toggleShuffle()` | Aleatorio. |
| `setRepeat("off" \| "all" \| "one")`, `cycleRepeat()` | Repetición. |
| `playQueueIndex(i)` | Reproducir la posición real `i` de la cola. |
| `playTrack(track)` | Reproducir una pista sola. |
| `playTracks(tracks, index?, nombre?)` | Reemplazar la cola por esas pistas y empezar en `index`. |
| `loadPlaylist(playlistId, index?)` | Reproducir una playlist de la biblioteca. |
| `playNext(track)` | Poner una pista justo después de la actual. |
| `enqueue(track)` | Añadir una pista al final de la cola. |
| `removeFromQueue(i)` | Quitar una pista de la cola. La actual no se puede quitar. |
| `like(on?, track?)` | Sin argumentos alterna «Me gusta» de la canción actual. `like(true)` y `like(false)` la fijan. Devuelve el estado final. |

`track` puede ser un objeto `Track` o su `ref`. Solo valen pistas que te dio la propia API (estado, playlists, búsqueda).

### 7.3 `MuiskaAPI.library`: la biblioteca

| Método | Devuelve | Descripción |
|---|---|---|
| `playlists()` | `Playlist[]` | Igual que `state.playlists`. |
| `playlist(id)` | `{ playlist, tracks }` | Las pistas de una playlist. |
| `search(texto)` | `{ tracks }` | Busca canciones en YouTube Music. Muiska hace la búsqueda; tu tema no necesita red. |
| `lyrics(track?)` | `Lyrics \| null` | Letra de la canción actual o de otra. |

```js
const { tracks } = await MuiskaAPI.library.search("lofi para estudiar");
await MuiskaAPI.controls.playTracks(tracks, 0, "Lofi");
```

### 7.4 `MuiskaAPI.ui`: la interfaz

| Método | Descripción |
|---|---|
| `close()` | Tema `player`: cierra la pantalla y vuelve a Muiska. |
| `openNative(sección)` | Muestra la interfaz normal en `"home"`, `"search"`, `"library"`, `"profile"`, `"settings"`, `"queue"`, `"lyrics"` o `"nowplaying"`. |
| `toast(texto)` | Mensaje breve de la app (máx. 140 caracteres; como mucho uno cada 1,5 s). |
| `toggleFullscreen()` | PC: alterna la pantalla completa de la ventana. |
| `enterFullscreen()` / `exitFullscreen()` | PC: pone o quita la pantalla completa. Si la pone tu tema, sigue puesta al cerrarlo. |
| `isFullscreen` | Propiedad: igual que `state.fullscreen`. |

### 7.5 `MuiskaAPI.storage`: guardar cosas del tema

Es un almacenamiento propio de cada tema, que sobrevive a cerrar Muiska. Guarda valores JSON, con un máximo de **64 KB** por tema.

```js
const n = MuiskaAPI.storage.get("visitas", 0);   // lectura síncrona, con valor por defecto
await MuiskaAPI.storage.set("visitas", n + 1);    // escritura (promesa)
await MuiskaAPI.storage.remove("visitas");
MuiskaAPI.storage.keys();                         // ["…"]
```

> Dentro del tema **no existen** `localStorage`, `sessionStorage`, cookies ni IndexedDB: el iframe no tiene origen propio. Usa `MuiskaAPI.storage`.

### 7.6 `MuiskaAPI.settings`, `MuiskaAPI.theme`, `MuiskaAPI.util`

| Propiedad | Descripción |
|---|---|
| `MuiskaAPI.settings` | Valores actuales de tus [opciones](#10-opciones-para-el-usuario-settings), p. ej. `{ rpm: "33", grano: true }`. |
| `MuiskaAPI.theme` | `{ id, name, version, kind }` de tu tema. |
| `MuiskaAPI.version` | Versión de la API (`1`). |
| `MuiskaAPI.isReady` | `true` cuando ya llegó el primer estado. |
| `MuiskaAPI.locale` | Igual que `state.locale`. |
| `MuiskaAPI.t(texto, vars?)` | Traduce un texto con tu `manifest.json → i18n`. Ver [idiomas](#19-idiomas-tu-tema-en-español-inglés). |
| `util.formatTime(s)` | `83 → "1:23"`, `3725 → "1:02:05"`. |
| `util.lineAt(lines, s)` | Índice de la línea de letra que toca en el segundo `s` (-1 antes de la primera). |
| `util.mix(colorA, colorB, k)` | Mezcla dos colores `#rrggbb`, con `k` entre 0 y 1. |

---

## 8. Eventos

```js
const cancelar = MuiskaAPI.on("timeUpdate", (datos) => { /* … */ });
cancelar();                                    // deja de escuchar
MuiskaAPI.once("ready", () => { /* una sola vez */ });
MuiskaAPI.off("trackChange", miFuncion);
```

Cuando llega un evento, `MuiskaAPI.state` **ya está actualizado**.

| Evento | Datos | Cuándo |
|---|---|---|
| `ready` | la propia API | Llegó el primer estado. Si te suscribes tarde, se te llama igualmente. |
| `trackChange` | `{ track, index }` | Empieza otra canción (`track` puede ser `null`). |
| `timeUpdate` | `{ progress, duration, buffered }` | Avance de la reproducción, unas 4 veces por segundo. Para animaciones más finas, interpola con `requestAnimationFrame`. |
| `playStateChange` | `{ isPlaying, isLoading }` | Play, pausa o carga. |
| `queueChange` | `{ queue, queueOffset, index }` | La cola cambió. |
| `modeChange` | `{ shuffle, repeat }` | Aleatorio o repetición. |
| `volumeChange` | `{ volume }` | Cambió el volumen. |
| `likeChange` | `{ track, liked }` | Se marcó o desmarcó «Me gusta». |
| `lyricsChange` | `Lyrics \| null` | Llegó la letra de la canción actual. |
| `streamInfo` | `{ codec, bitrate }` | Datos técnicos del audio. |
| `playlistUpdated` | `Playlist[]` | Se creó, borró o cambió una playlist. |
| `themeChange` | `{ scheme, accent, accentInk, coverColor }` | Cambió el esquema o el acento, p. ej. por una carátula nueva. |
| `settingsChange` | valores | El usuario cambió una opción de tu tema. |
| `visibilityChange` | `{ visible }` | Tu tema se muestra o se oculta. |
| `fullscreenChange` | `{ fullscreen }` | La ventana entró o salió de pantalla completa (F11, tu tema, el sistema). |
| `localeChange` | `{ locale }` | El usuario cambió el idioma de Muiska. |
| `motionChange` | `{ motion }` | El usuario cambió el ajuste de animaciones. |

---

## 9. CSS y atributos automáticos dentro del tema

Muiska rellena la raíz (`<html>`) de tu tema con variables y atributos que se mantienen al día solos. Muchos temas pueden reaccionar **solo con CSS**.

### Variables CSS

| Variable | Valor |
|---|---|
| `--bg-primary`, `--surface-1…3`, `--line`, `--text-*`, `--accent`, `--accent-ink`… | Los mismos tokens que la interfaz normal ([lista](#tokens-de-color)). |
| `--font-display`, `--font-mono`, `--ease` | Tipografías y curva de Muiska. Las fuentes **no** están cargadas dentro del iframe: ver [Fuentes](#13-fuentes-imágenes-y-otros-archivos). |
| `--muiska-accent`, `--muiska-accent-ink` | Acento final y tinta encima. |
| `--muiska-cover-color` | Color dominante de la carátula actual (o el acento si no hay). |
| `--muiska-safe-top`, `-right`, `-bottom`, `-left` | Márgenes seguros del dispositivo (barra de estado, notch, barra de gestos). Dentro del tema `env(safe-area-inset-*)` vale 0: usa estas. |
| `--setting-<id>` | Tus opciones: color, select y range con su valor; toggle como `1`/`0`. |

### Atributos `data-*` en `<html>`

| Atributo | Valores |
|---|---|
| `data-playing` | `"true"` / `"false"` |
| `data-loading` | `"true"` / `"false"` |
| `data-has-track` | `"true"` / `"false"` |
| `data-liked` | `"true"` / `"false"` |
| `data-shuffle` | `"true"` / `"false"` |
| `data-repeat` | `"off"` / `"all"` / `"one"` |
| `data-scheme` | `"dark"` / `"light"` |
| `data-platform` | `"desktop"` / `"android"` |
| `data-visible` | `"true"` / `"false"` |
| `data-fullscreen` | `"true"` / `"false"` |
| `data-motion` | `"full"` / `"subtle"` / `"off"`: lo que eligió el usuario en Ajustes → Apariencia → Animaciones. |
| `data-setting-<id>` | Valor de tus opciones de tipo toggle y select, p. ej. `data-setting-madera="nogal"`. |

```css
/* El disco gira solo mientras suena, sin una línea de JS. */
.disco { animation: girar 2s linear infinite paused; }
html[data-playing="true"] .disco { animation-play-state: running; }

/* Respeta al usuario que pidió menos movimiento: nada de bucles infinitos. */
html[data-motion="subtle"] .disco, html[data-motion="off"] .disco { animation: none; }

/* Una opción «color» del manifest, usada directamente. */
.boton { background: var(--setting-color); }
```

---

## 10. Opciones para el usuario (`settings`)

Declara opciones en el manifest y Muiska dibuja sus controles en **Ajustes → Apariencia → Temas → Opciones**. Los cambios llegan en vivo a tu tema:

- en `MuiskaAPI.settings`;
- con el evento `settingsChange`;
- como `--setting-<id>` y `data-setting-<id>`.

```json
"settings": [
  { "id": "letra",   "type": "toggle", "label": "Mostrar la letra", "default": true },
  { "id": "color",   "type": "color",  "label": "Color principal", "default": "#e2b347" },
  { "id": "estilo",  "type": "select", "label": "Estilo", "default": "claro",
    "options": [{ "value": "claro", "label": "Claro" }, { "value": "oscuro", "label": "Oscuro" }] },
  { "id": "tamano",  "type": "range",  "label": "Tamaño del título", "default": 64, "min": 32, "max": 120, "step": 4, "unit": "px" },
  { "id": "saludo",  "type": "text",   "label": "Texto de bienvenida", "default": "Hola", "maxLength": 40 }
]
```

| `type` | Control | Valor | Campos extra |
|---|---|---|---|
| `toggle` | Interruptor | `boolean` | — |
| `color` | Selector de color | `"#rrggbb"` | — |
| `select` | Botones (≤4) o lista | `string` | `options`: textos o `{ value, label }` |
| `range` | Deslizador | `number` | `min`, `max`, `step`, `unit` |
| `text` | Campo de texto | `string` | `maxLength` (máx. 200) |

Todas aceptan `label`, `hint` (explicación debajo) y `default`. Hay un máximo de 40 opciones. Si cambias el manifest, Muiska ajusta los valores guardados que ya no sean válidos.

---

## 11. Teclado, salir y volver

| Situación | Qué pasa |
|---|---|
| **Esc** dentro de un tema `player` | Se cierra y vuelves a Muiska. |
| **Esc** dentro de un tema `app` | Se muestra la interfaz normal. |
| Teclas que tu tema **no usa** (espacio, Ctrl+→, L…) | Llegan a los atajos normales de Muiska. |
| Teclas que tu tema **sí usa** | Llama a `event.preventDefault()` y Muiska no las verá. |
| «Atrás» de Android | Cierra el tema `player`. |
| Botón «✕ Cerrar» / «Muiska» | Siempre visible arriba. Un tema no puede ocultarlo. |
| **Ctrl+Shift+Retroceso** | Desactiva el tema y vuelve al base, en cualquier momento. |
| Activar un tema desde Ajustes | Aparece «¿Mantener «X»?». Si no confirmas en 15 s, se revierte. |

Los campos de texto (`<input>`, `<textarea>`) de tu tema se quedan sus teclas: no se reenvían a Muiska.

---

## 12. Seguridad: qué puede y qué no puede un tema

Un tema es código de otra persona. Por eso corre **aislado** y solo puede hacer lo que `MuiskaAPI` permite.

| Un tema **puede** | Un tema **no puede** |
|---|---|
| Leer el estado del reproductor, la cola, tus playlists y la letra | Acceder a la interfaz de Muiska (su DOM) ni a `window.__TAURI__` |
| Controlar la reproducción, la cola y «Me gusta» | Leer o escribir tus archivos |
| Buscar canciones **a través de Muiska** | Conectarse a internet: `fetch`, WebSocket, imágenes o fuentes externas |
| Guardar hasta 64 KB propios con `MuiskaAPI.storage` | Usar `localStorage`, cookies, IndexedDB o datos de otros temas |
| Mostrar avisos breves de la app | Abrir ventanas, frames, formularios, workers o navegar fuera de los temas |
| Cargar sus propios archivos (CSS, JS, fuentes, imágenes) | Salir de su carpeta (`../` está bloqueado) |

**Cómo se consigue:**

- **Iframe `sandbox="allow-scripts"` sin `allow-same-origin`.** El tema tiene un origen opaco: el navegador le impide tocar la página de Muiska, sus cookies y su almacenamiento.
- **Política de seguridad de contenidos (CSP) estricta** en todo lo que sirve el protocolo de temas. Lo que la política no permite queda bloqueado:
  ```
  default-src 'none'; script-src 'self' 'unsafe-inline' theme:; style-src 'self' 'unsafe-inline' theme:;
  img-src 'self' data: blob: theme: cover:; font-src 'self' data: theme:; connect-src 'none'; frame-src 'none'; …
  ```
- **La app también tiene CSP.** Solo deja que los iframes carguen el protocolo `theme:`, así que un tema no puede navegar a otra web.
- **Un único canal.** La comunicación pasa por un `MessagePort` privado entre el iframe y Muiska. Cada petición se valida (tipos, rangos, ids) y solo se aceptan los métodos de la lista pública.
- **El tema solo recibe datos ya preparados.** Las pistas se entregan con un `ref` opaco y las carátulas, con URLs del proxy local de Muiska.
- **Los temas `css` se inyectan como `<style>` en la app.** El CSS no ejecuta código y la CSP de Muiska no deja cargar nada de fuera. Los valores de `tokens` se validan para que no puedan «escaparse» de su regla.
- **Límites:** 8 MB por archivo, 300 archivos y 24 MB por tema. Las rutas se normalizan y se comprueba que no salgan de la carpeta, también siguiendo enlaces simbólicos.

> Si encuentras una forma de saltarte el aislamiento, avísanos con un *issue* privado en GitHub.

---

## 13. Fuentes, imágenes y otros archivos

- **Fuentes:** el iframe **no** hereda las fuentes de Muiska. Mete los archivos `.woff2` en tu carpeta y decláralos:
  ```css
  @font-face { font-family: "Mi Fuente"; src: url("fonts/mi-fuente.woff2") format("woff2"); font-weight: 300 800; }
  body { font-family: "Mi Fuente", system-ui, sans-serif; }
  ```
  Incluye la licencia de la fuente: las de Google Fonts suelen ser OFL, que permite distribuirlas. Los temas incluidos traen Space Grotesk y JetBrains Mono con su licencia.
- **Imágenes:** con rutas relativas (`img/fondo.webp`), con `data:` URIs o con las URLs de carátulas que da la API.
- **Tipos admitidos:**
  - **Código y texto:** `.html`, `.css`, `.js`/`.mjs`, `.json`, `.svg`, `.txt`, `.md`.
  - **Imágenes:** `.png`, `.jpg`, `.webp`, `.gif`, `.avif`.
  - **Fuentes:** `.woff2`, `.woff`, `.ttf`, `.otf`.
- **Archivos ocultos:** los que empiezan por `.` no se sirven ni se exportan.

---

## 14. Plantillas y editor integrado

En **Ajustes → Apariencia → Temas → Crear con plantilla** hay tres plantillas.

| Plantilla | Crea | Para quién |
|---|---|---|
| **Paleta** | Un tema `css`: fondo, acento fijo o de la carátula, esquinas y tipografía de títulos. Calcula superficies y textos, y ajusta el acento a contraste AA. | Cualquiera |
| **Reproductor** | Un tema `player` con disposición, fondo, forma de la carátula, tipografía y letra. | Cualquiera |
| **En blanco** | Un esqueleto `player` o `app` mínimo y comentado. | Quien quiere programar |

Las plantillas son **un atajo**: escriben archivos de tema normales que puedes abrir con **Editar código**. Un tema escrito a mano llega mucho más lejos: los temas incluidos son buenos ejemplos.

**Editor integrado** (**⋯ → Editar código** en un tema tuyo, o desde una plantilla):

- Pestañas por archivo y **+ archivo** para crear archivos de texto nuevos.
- **Probar** (Ctrl+Enter) carga el tema en la vista previa, con la canción que está sonando.
- **Guardar** (Ctrl+S) escribe en `themes/<id>/`. Si el tema está activo, se recarga al momento.
- **Consola:** lo que tu tema escribe con `console.log/warn/error` y los errores de JavaScript aparecen bajo la vista previa.
- Los temas incluidos se abren en **solo lectura**: usa **Duplicar para editar**.

---

## 15. Compartir temas (`.muiska-tema`)

- **Exportar:** en la tarjeta del tema, **⋯ → Exportar (.muiska-tema)**. Genera un único archivo con todo lo que hay en la carpeta.
- **Importar:** **Importar** en la sección Temas, en el PC o en Android. Muiska valida el paquete antes de instalarlo. Si ya tienes un tema con ese `id`, el importado se guarda con otro (`-2`, `-3`…).
- En el PC también puedes copiar la carpeta tal cual dentro de `themes/`.

El formato es JSON: `{ "format": "muiska-tema", "version": 1, "id": "…", "files": { "ruta": { "text": "…" } | { "base64": "…" } } }`.

---

## 16. Depurar y errores frecuentes

| Síntoma | Causa probable |
|---|---|
| El tema sale como «NO VÁLIDO» | Lee el motivo en la tarjeta: `id` distinto del nombre de la carpeta, falta `index.html`, JSON con una coma de más… |
| La página sale en blanco | Un error de JavaScript. Mira la consola del editor, o usa `console.log` y pulsa **Probar**. |
| `MuiskaAPI.state.currentTrack` es `null` al cargar | Aún no llegó el estado. Dibuja en `MuiskaAPI.ready(...)`. |
| Una fuente o imagen no carga | Debe estar dentro de la carpeta del tema y referenciarse con ruta relativa. Las URLs externas están bloqueadas. |
| `localStorage` lanza un error | No existe en el iframe. Usa `MuiskaAPI.storage`. |
| `playTrack` dice «Pista desconocida» | Pasa una pista que te dio la API (o su `ref`), no un objeto construido a mano. |
| La barra de progreso va «a saltos» | `timeUpdate` llega unas 4 veces por segundo. Interpola entre avisos con `requestAnimationFrame` mientras `isPlaying`. |
| Un `<form>` no hace nada al pulsar Enter | Los formularios están bloqueados en el sandbox. Escucha `keydown` (Enter) en el `<input>` o `click` en el botón. |
| Mi tecla también hace algo en Muiska | Llama a `event.preventDefault()` en tu `keydown`. |

**Desarrollo cómodo en el PC:**

1. Edita los archivos en tu editor favorito, dentro de `themes/<id>/`.
2. Para ver los cambios, desactiva y vuelve a activar el tema, o abre **Editar código** y pulsa **Probar**.

---

## 17. Los temas incluidos, como ejemplos

Están en la carpeta [`themes/`](../../themes) del repositorio. Usan **solo** `MuiskaAPI`.

| Tema | Tipo | Qué enseña |
|---|---|---|
| **Vinilo** | `player` | Animación ligada a `data-playing` (el disco gira solo con CSS). El brazo del tocadiscos se mueve con `progress / duration`. Letra línea a línea con `util.lineAt` y opciones `select`/`toggle` resueltas en CSS (`data-setting-*`). |
| **Terminal** | `app` | Una interfaz completa: playlists (`library.playlist`), búsqueda (`library.search`), cola, letra, teclado propio con `preventDefault`, historial de comandos y color guardados con `storage`, y `ui.openNative`. |
| **Cartel** | `player` | Paleta calculada con `state.theme.coverColor` y contraste. Título que se ajusta al espacio, carátula en semitono solo con CSS y una cinta animada con la cola. |

---

## 18. Versiones de la API

- La API se llama `1` (`"api": 1` en el manifest, `MuiskaAPI.version === 1`).
- **Mientras sea la 1:** solo se **añadirán** cosas (campos, métodos, eventos). Nada de lo documentado aquí cambiará de nombre ni de forma.
- Si algún día hace falta romper la compatibilidad, saldrá la `2`. Los temas que pidan `"api": 2` no cargarán en versiones antiguas de Muiska; los que pidan la `1` seguirán funcionando.

> **Próximamente:** un IDE dedicado para crear temas con más comodidad (vista previa a pantalla completa, inspector, publicación). El editor integrado de Ajustes es su primera piedra.

---

## 19. Idiomas: tu tema en español, inglés…

Muiska tiene interfaz en **español** e **inglés** (Ajustes → Apariencia → Idioma; «Sistema» usa el del dispositivo). Tu tema puede seguir al idioma elegido sin código extra para lo estático y con una función para lo demás.

**1. Escribe tu tema en tu idioma** y pon las traducciones en el manifest. La clave es el texto tal cual lo escribiste:

```json
{
  "id": "mi-tema",
  "name": "Mi tema",
  "description": "Un reproductor minimalista.",
  "settings": [{ "id": "grano", "type": "toggle", "label": "Grano de película", "default": true }],
  "i18n": {
    "en": {
      "Mi tema": "My theme",
      "Un reproductor minimalista.": "A minimal player.",
      "Grano de película": "Film grain",
      "Nada suena": "Nothing playing",
      "{n} pistas": "{n} tracks"
    }
  }
}
```

Con eso **el nombre, la descripción y las opciones** de tu tema ya salen traducidos en Ajustes.

**2. HTML estático:** marca lo que hay que traducir y Muiska lo hace al arrancar y cada vez que cambia el idioma.

```html
<p class="vacío" data-i18n>Nada suena</p>
<button aria-label="Siguiente" data-i18n-attr="aria-label">→</button>
<input placeholder="Buscar" title="Escribe y pulsa Enter" data-i18n-attr="placeholder title" />
```

- `data-i18n`: traduce el **texto** del elemento (úsalo en elementos sin hijos, o se reemplazan).
- `data-i18n-attr="a b"`: traduce esos **atributos**.
- No marques elementos cuyo texto cambie tu código (el título de la canción, por ejemplo): para esos usa `t()`.

**3. Texto que pinta tu JavaScript:** usa `MuiskaAPI.t()`, con huecos `{nombre}` si hace falta, y repinta en `localeChange`.

```js
const api = window.MuiskaAPI;
function pintar() {
  const t = api.state.currentTrack;
  document.getElementById("titulo").textContent = t ? t.title : api.t("Nada suena");
  document.getElementById("cuenta").textContent = api.t("{n} pistas", { n: api.state.queue.length });
}
api.on("trackChange", pintar);
api.on("localeChange", pintar);
```

**Reglas y consejos**

- Sin traducción para un texto, `t()` devuelve el original: nada se rompe si te falta alguno.
- `MuiskaAPI.locale` (o `state.locale`) dice el idioma actual y `<html lang>` se pone solo, así el lector de pantalla pronuncia bien. Para fechas y números usa `Intl` con ese idioma: `new Intl.DateTimeFormat(api.locale)`.
- Puedes añadir idiomas que Muiska aún no tiene (p. ej. `"pt"`): se usarán en cuanto Muiska los incluya.
- No traduzcas el contenido: títulos, artistas, nombres de playlists y letras van tal cual.
- Límites: 32 idiomas y 400 textos por idioma.
- Los temas incluidos (Vinilo, Cartel y Terminal) usan todo esto; Terminal además acepta comandos en los dos idiomas (`buscar`/`search`, `cola`/`queue`…).
