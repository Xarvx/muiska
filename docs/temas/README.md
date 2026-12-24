# Temas de Muiska

Un tema puede cambiar **toda la aplicación**: Inicio, Buscar, Biblioteca, Perfil, playlists, Ajustes, menús, diálogos, el reproductor, la letra, la cola y la **pantalla completa**. Puede traer su tipografía, sus iconos, su distribución y sus propias opciones.

No hace falta tocar el código de Muiska. Un tema es una carpeta con unos pocos archivos, o un único `.muiska-tema` que se importa en cualquier dispositivo.

> **Resumen rápido**
> - **Vestir la app con CSS:** `manifest.json` + `style.css` (y, si quieres, `icons.svg` y fuentes). Las partes que puedes cambiar están en **[partes.md](partes.md)**.
> - **Escribir tu propia interfaz:** `index.html` + `theme.js`, que hablan con Muiska a través de `window.MuiskaAPI`. Los tipos están en [`muiska-api.d.ts`](muiska-api.d.ts).
> - **Instalar un tema:** Ajustes → Apariencia → Temas → **Importar**.
> - **Si un tema rompe la vista:** **Ctrl+Shift+Retroceso** en el PC, o «Atrás» cuatro veces seguidas en Android.

---

## Índice

1. [Tipos de tema](#1-tipos-de-tema)
2. [Qué puede cambiar cada tipo](#2-qué-puede-cambiar-cada-tipo)
3. [Tu primer tema en 5 minutos](#3-tu-primer-tema-en-5-minutos)
4. [Dónde viven los temas](#dónde-viven-los-temas)
5. [`manifest.json`](#5-manifestjson)
6. [Vestir la app con CSS](#6-vestir-la-app-con-css)
7. [Temas HTML: cómo se cargan](#7-temas-html-cómo-se-cargan)
8. [Referencia de `MuiskaAPI`](#8-referencia-de-muiskaapi)
9. [Eventos](#9-eventos)
10. [CSS y atributos automáticos dentro de un tema HTML](#10-css-y-atributos-automáticos-dentro-de-un-tema-html)
11. [Opciones para el usuario (`settings`)](#11-opciones-para-el-usuario-settings)
12. [Activar, salir y volver](#12-activar-salir-y-volver)
13. [Seguridad: qué puede y qué no puede un tema](#13-seguridad-qué-puede-y-qué-no-puede-un-tema)
14. [Fuentes, imágenes y otros archivos](#14-fuentes-imágenes-y-otros-archivos)
15. [Plantillas y editor integrado](#15-plantillas-y-editor-integrado)
16. [Compartir temas (`.muiska-tema`)](#16-compartir-temas-muiska-tema)
17. [Depurar y errores frecuentes](#17-depurar-y-errores-frecuentes)
18. [Temas de ejemplo](#18-temas-de-ejemplo)
19. [Versiones de la API](#19-versiones-de-la-api)
20. [Idiomas: tu tema en español, inglés…](#20-idiomas-tu-tema-en-español-inglés)

---

## 1. Tipos de tema

| `kind` | Cómo funciona | Archivos mínimos | Ejemplo |
|---|---|---|---|
| `css` | Viste **toda la interfaz de Muiska**: colores, tipografía, iconos, formas y distribución de todas las pantallas. No necesita programar. | `manifest.json` + `style.css` (o solo `tokens`) | **Cristal**, **Holo** |
| `player` | Todo lo anterior y, además, sustituye la pantalla **Reproduciendo** por una página tuya: la pantalla completa en el PC y el reproductor grande en el móvil. | `manifest.json` + `index.html` | **Vinilo**, **Cartel** |
| `app` | La interfaz entera es una página tuya. Tiene acceso a la biblioteca, la búsqueda, el perfil, las descargas y los ajustes. | `manifest.json` + `index.html` | **Terminal** |

**¿Cuál elijo?** Para que Muiska *se vea* de otra forma, `css`: es el que menos trabajo da y cubre todas las pantallas. Para una pantalla de reproducción que no se parezca a nada, `player`. Para inventar otra forma de navegar, `app`.

Los tres aceptan `styles`, `icons`, `tokens` y `settings`.

---

## 2. Qué puede cambiar cada tipo

| Parte | `css` | `player` | `app` |
|---|---|---|---|
| Inicio, Buscar, Biblioteca, Perfil, playlists, álbumes y artistas | CSS | CSS | HTML propio |
| Ajustes y todas sus páginas | CSS | CSS | HTML propio (`app.set`) o los de Muiska con tu CSS |
| Barra del reproductor y mini-reproductor | CSS | CSS | HTML propio |
| **Pantalla completa** (PC) | CSS ([`.fs`](partes.md#pantalla-completa)) | **HTML propio** | HTML propio |
| Reproductor grande (móvil) | CSS | **HTML propio** | HTML propio |
| Letra y cola | CSS | CSS o HTML propio | HTML propio |
| Menús, avisos y diálogos | CSS | CSS | HTML propio; los de Muiska, con tu CSS |
| Iconos | `icons` | `icons` | HTML propio + `icons` |

**Abrir los Ajustes no quita el tema.** Con un tema `css` o `player`, los Ajustes salen con su aspecto. Con un tema `app`, lo que abras con `ui.openNative("settings")` usa los `styles` e `icons` de tu tema, y «Atrás» devuelve a él.

---

## 3. Tu primer tema en 5 minutos

### Opción A: con una plantilla, sin programar

1. Ve a **Ajustes → Apariencia → Temas → Crear con plantilla**.
2. Elige una plantilla y toca las opciones. La vista previa usa la canción que está sonando.
3. Pulsa **Guardar y usar**. Si quieres ir más allá, pulsa **Editar código**: verás los archivos que escribió la plantilla y podrás cambiarlos.

### Opción B: vestir toda la app con CSS

Crea la carpeta `themes/menta/` dentro de la [carpeta de temas](#dónde-viven-los-temas) con dos archivos.

**`manifest.json`**

```json
{
  "id": "menta",
  "name": "Menta",
  "version": "1.0.0",
  "author": "Tu nombre",
  "description": "Verde y redondeado",
  "api": 2,
  "kind": "css",
  "styles": "style.css",
  "tokens": {
    "dark":  { "--bg-primary": "#0b1411", "--surface-1": "#12201b", "--accent": "#7fe0b5", "--accent-ink": "#0b1411" },
    "light": { "--bg-primary": "#eef6f2", "--surface-1": "#e0ede7", "--accent": "#0f6b47", "--accent-ink": "#f4fbf8" }
  }
}
```

**`style.css`**

```css
.nav__item { border-radius: 999px; }              /* navegación */
.setting { border-radius: 20px; }                 /* filas de Ajustes */
.menu { border-radius: 24px; }                    /* menús */
.fs__cover { border-radius: 50%; }                /* pantalla completa */
.bar.is-expanded .bar__cover { border-radius: 50%; } /* reproductor grande del móvil */
```

Actívalo en **Ajustes → Apariencia**. Todas las partes que puedes tocar están en [partes.md](partes.md).

### Opción C: tu propia pantalla en HTML

Crea la carpeta `themes/hola/` dentro de la [carpeta de temas](#dónde-viven-los-temas) con estos tres archivos.

**`manifest.json`**

```json
{
  "id": "hola",
  "name": "Hola",
  "version": "1.0.0",
  "author": "Tu nombre",
  "description": "Mi primer reproductor",
  "api": 2,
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

## 5. `manifest.json`

| Campo | Tipo | Obligatorio | Descripción |
|---|---|---|---|
| `id` | texto | sí | Igual que el nombre de la carpeta. Minúsculas, números, `-` y `_`; no puede empezar por `-` ni `_`; máximo 48. |
| `name` | texto | sí | Nombre visible (máx. 60 caracteres). |
| `version` | texto | no | Versión del tema, p. ej. `"1.2.0"`. |
| `author` | texto | no | Tu nombre o alias. |
| `description` | texto | no | Una o dos frases; se ven en la tarjeta del tema. |
| `api` | número | no (1) | Versión de la API que usa el tema: `2`. Los temas con `1` siguen funcionando. Ver [versiones](#19-versiones-de-la-api). |
| `kind` | `"css"` \| `"player"` \| `"app"` | sí | Ver [tipos de tema](#1-tipos-de-tema). |
| `entry` | ruta | no (`index.html`) | Página de entrada de los temas `player`/`app`. |
| `styles` | ruta | no | CSS que viste **toda la interfaz de Muiska** (cualquier tipo de tema). Ver [partes.md](partes.md). |
| `icons` | ruta | no | SVG con los [iconos](partes.md#iconos) de la app. |
| `exitButton` | `"auto"` \| `"hidden"` | no (`"auto"`) | Temas `app`: con `"hidden"`, el botón «Muiska» desaparece cuando el usuario acepta el tema. Ver [salir y volver](#12-activar-salir-y-volver). |
| `tokens` | objeto | no | Colores para `"dark"` y/o `"light"`. Ver [tokens](#6-vestir-la-app-con-css). |
| `settings` | lista | no | Opciones que el usuario cambia desde Ajustes. Ver [opciones](#11-opciones-para-el-usuario-settings). |
| `preview` | ruta | no | Imagen de muestra para la tarjeta (`.svg`, `.png`, `.jpg`, `.webp`) en 16:9. |
| `i18n` | objeto | no | Traducciones del tema: `{ "en": { "texto original": "translation" } }`. Ver [idiomas](#20-idiomas-tu-tema-en-español-inglés). |

Muiska valida el manifest al listar los temas. Si algo falla (un archivo que no existe, un `id` que no coincide con la carpeta…), el tema aparece como **no válido** con la razón exacta.

---

## 6. Vestir la app con CSS

El archivo de `styles` se aplica a **toda la interfaz**, con tres niveles de cambio:

1. **Tokens:** variables que usa toda la app. Con unas pocas cambias la paleta, la tipografía y las esquinas.
2. **Partes:** clases estables de cada pantalla y control, en [partes.md](partes.md). Sirven para cambiar forma y distribución.
3. **Iconos:** un SVG con los tuyos ([cómo hacerlo](partes.md#iconos)).

**Archivos dentro del CSS**

- Las rutas relativas funcionan: `url("fonts/mi-fuente.woff2")`, `url("img/fondo.webp")`.
- Puedes repartir el CSS en varios archivos con `@import "movil.css";` (hasta 20). Un `@import` propio con condiciones (`@import "x.css" screen`) se incluye sin ellas: usa `@media` dentro del archivo.
- Las direcciones de internet están bloqueadas.
- Tu CSS se carga después del de Muiska: a igual especificidad, gana el tuyo.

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

**2) En `style.css`,** junto al resto del CSS:

```css
@font-face { font-family: "Mi Fuente"; src: url("fonts/mi-fuente.woff2") format("woff2"); }
:root { --r-md: 4px; --r-lg: 6px; --font-display: "Mi Fuente", sans-serif; }
html[data-scheme="dark"] { --surface-1: #161a26; }
```

Muiska escribe `--accent` con la carátula: para fijarlo desde el CSS usa `!important`, o ponlo en `tokens`.

> **Contraste:** el acento que calcula Muiska siempre cumple WCAG AA. Si fijas tus propios colores, comprueba que el texto se lea bien. La plantilla «Paleta» lo ajusta por ti.

---

## 7. Temas HTML: cómo se cargan

- Muiska abre tu `entry` (por defecto `index.html`) en un **iframe aislado**. Se sirve desde `theme://localhost/<id>/…`; en Windows y Android la dirección es `http://theme.localhost/<id>/…`.
- Las rutas relativas funcionan con normalidad: `style.css`, `fonts/x.woff2`, `img/fondo.png`.
- Antes que tus scripts se ejecuta el puente: `window.MuiskaAPI` ya existe. El **estado real** llega un instante después, así que dibuja dentro de `MuiskaAPI.ready(...)` o del evento `ready`.
- **Tema `player`:**
  - El iframe se crea al activar el tema y queda oculto.
  - Se muestra al abrir la pantalla Reproduciendo y se oculta al cerrarla. Recibes `visibilityChange` en ambos casos.
  - En el PC la ventana pasa a pantalla completa mientras tu tema está abierto.
- **Tema `app`:**
  - El iframe ocupa toda la ventana, debajo de la barra de título en el PC.
  - Arriba queda un botón **Muiska** que muestra la interfaz de Muiska, con los `styles` e `icons` de tu tema; **← Volver al tema** regresa. Con `"exitButton": "hidden"` ese botón se quita al aceptar el tema.
  - Atiende «Atrás» y Esc con [`ui.onBack`](#84-muiskaapiui-la-interfaz).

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

## 8. Referencia de `MuiskaAPI`

Hay tipos de TypeScript completos en [`muiska-api.d.ts`](muiska-api.d.ts). Cópialo junto a tu tema y añade `/// <reference path="muiska-api.d.ts" />` al principio de tu `theme.js`: tu editor te autocompletará la API.

### 8.1 `MuiskaAPI.state`: el estado del reproductor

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
| `settings` | `object` | Ajustes de Muiska que un tema puede cambiar. Ver [`app`](#85-muiskaapiapp-y-downloads). |
| `appVersion` | `string` | Versión de Muiska. |
| `locale` | `string` | Idioma de la interfaz de Muiska: `"es"`, `"en"`… Ver [idiomas](#20-idiomas-tu-tema-en-español-inglés). |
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

### 8.2 `MuiskaAPI.controls`: dar órdenes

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
| `playNext(track)` | Poner una pista justo después de la actual, la primera de «A continuación». |
| `enqueue(track)` | Añadir una pista al final de la lista de reproducción. |
| `removeFromQueue(i)` | Quitar una pista de la cola. La actual no se puede quitar. |
| `like(on?, track?)` | Sin argumentos alterna «Me gusta» de la canción actual. `like(true)` y `like(false)` la fijan. Devuelve el estado final. |

`track` puede ser un objeto `Track` o su `ref`. Solo valen pistas que te dio la propia API (estado, playlists, búsqueda).

### 8.3 `MuiskaAPI.library`: la biblioteca

Todo lo que Muiska enseña en Inicio, Buscar, Biblioteca y Perfil. Las búsquedas y descargas las hace Muiska: tu tema no necesita red.

**Leer**

| Método | Devuelve | Descripción |
|---|---|---|
| `playlists()` | `Playlist[]` | Igual que `state.playlists`. |
| `playlist(id)` | `{ playlist, tracks }` | Las pistas de una playlist de la biblioteca. |
| `home(refrescar?)` | `Shelf[]` | Las recomendaciones de Inicio. `true` pide unas nuevas. |
| `search(texto)` | `{ tracks, albums, artists, playlists }` | Busca en YouTube Music. |
| `suggest(texto)` | `string[]` | Sugerencias mientras se escribe. |
| `genres()` / `genre(id)` | `Genre[]` / `{ id, name, sections }` | Géneros y estados de ánimo, y las playlists de uno. |
| `album(id)`, `artist(id)`, `onlinePlaylist(id)` | `Collection` | Abre un resultado de `search`, `home` o `genre`. |
| `findArtist(nombre)` | `Artist \| null` | La ficha de un artista a partir de su nombre. |
| `radio(track)` / `mix(id)` | `{ tracks }` | Canciones parecidas a una pista, o las de un mix de Inicio. |
| `lyrics(track?)` | `Lyrics \| null` | Letra de la canción actual o de otra. |
| `profile(días?)` | `Profile` | Escuchas de los últimos días (30 por defecto; 0 = todo). |

**Cambiar**

| Método | Descripción |
|---|---|
| `createPlaylist(nombre)` | Crea una playlist y la devuelve. |
| `renamePlaylist(id, nombre)` | Solo playlists propias. |
| `deletePlaylist(id)` | **Muiska pide confirmación** con su propio diálogo. Devuelve si se borró. |
| `addToPlaylist(id, tracks)` | Añade pistas a una playlist propia o a «Me gusta». |
| `removeFromPlaylist(id, índice)` / `moveInPlaylist(id, de, a)` | Quita o mueve una pista por su posición. |
| `importSpotify(url)` / `resyncPlaylist(id)` | Importa una playlist pública de Spotify, o la vuelve a sincronizar. |

**Formas de los datos**

- `Shelf`: `{ key, title, subtitle, tracks, albums, artists, playlists, mixes }`. Cada estante rellena las listas que le tocan; las demás vienen vacías.
- `Album`: `{ id, name, artist, year, cover }` · `Artist`: `{ id, name, subscribers, cover }` · `OnlinePlaylist`: `{ id, name, owner, trackCount, cover }` · `Mix`: `{ id, name, subtitle, cover }`.
- `Collection`: `{ kind, id, name, subtitle, cover, tracks, albums }`.
- `Profile`: `{ name, plays, msPlayed, topArtists, topTracks, recent }`.

```js
// Una pantalla de Inicio propia
const estantes = await MuiskaAPI.library.home();
for (const e of estantes) pintarEstante(e.title, e.tracks, e.albums, e.mixes);

// Tocar un álbum y reproducirlo
const album = await MuiskaAPI.library.album(estantes[0].albums[0].id);
await MuiskaAPI.controls.playTracks(album.tracks, 0, album.name);
```

### 8.4 `MuiskaAPI.ui`: la interfaz

| Método | Descripción |
|---|---|
| `close()` | Tema `player`: cierra la pantalla y vuelve a Muiska. |
| `openNative(sección)` | Muestra una parte de Muiska con el aspecto de tu tema: `"home"`, `"search"`, `"library"`, `"profile"`, `"settings"`, `"queue"`, `"lyrics"`, `"nowplaying"`, o una página de Ajustes: `"settings/appearance"`, `/playback`, `/import`, `/devices`, `/downloads`, `/backup`, `/engine`, `/about`. |
| `onBack(fn)` | Tema `app`: atiende «Atrás» (Android) y Esc. Devuelve `false` si no había nada que cerrar y Muiska hará lo normal. Devuelve la función para dejar de escuchar. |
| `confirm(texto, botón?)` | Diálogo de Muiska: `true` si acepta. |
| `prompt(texto, pista?)` | Diálogo con un campo: el texto, o `null` si cancela. |
| `setTokens(tokens)` | Cambia en vivo los [tokens](#tokens-de-color) de la interfaz de Muiska, para que combine con tu HTML. `null` los quita. |
| `toast(texto)` | Mensaje breve de la app (máx. 140 caracteres; como mucho uno cada 1,5 s). |
| `toggleFullscreen()` | PC: alterna la pantalla completa de la ventana. |
| `enterFullscreen()` / `exitFullscreen()` | PC: pone o quita la pantalla completa. Si la pone tu tema, sigue puesta al cerrarlo. |
| `isFullscreen` | Propiedad: igual que `state.fullscreen`. |

```js
// «Atrás» cierra primero lo que esté abierto en tu tema
MuiskaAPI.ui.onBack(() => {
  if (!panel.hidden) { panel.hidden = true; return true; }
  if (vista !== "inicio") { ir("inicio"); return true; }
  return false;
});
```

### 8.5 `MuiskaAPI.app` y `downloads`

`MuiskaAPI.app.settings` (igual que `state.settings`) son los ajustes de Muiska que un tema puede leer, y `MuiskaAPI.app.set(clave, valor)` los cambia. Con esto un tema `app` puede tener su propia pantalla de Ajustes. El resto (dispositivos, respaldo, motor, actualizaciones) se abre con `ui.openNative("settings/…")`.

| Clave | Valores | Ajuste |
|---|---|---|
| `scheme` | `"system"`, `"dark"`, `"light"` | Modo |
| `accent`, `accentColor` | `"cover"` / `"custom"`, `"#rrggbb"` | Color de acento |
| `motion`, `speed` | `"full"` / `"subtle"` / `"off"`, `"normal"` / `"fast"` | Animaciones |
| `lang` | `"auto"`, `"es"`, `"en"` | Idioma |
| `prefetch`, `autoplay` | `boolean` | Precarga y radio automática |
| `upNext` | `"0"`, `"5"`, `"10"`, `"15"` | Aviso de la siguiente canción |
| `nowPanel`, `railCompact` | `boolean` | Paneles de escritorio |

| Método | Descripción |
|---|---|
| `downloads.list()` | `[{ track, bytes, codec, bitrate }]`: lo descargado. |
| `downloads.add(tracks)` | Descarga pistas para oírlas sin conexión. |
| `downloads.remove(tracks)` | Las borra. **Muiska pide confirmación.** Devuelve si se borraron. |

### 8.6 `MuiskaAPI.storage`: guardar cosas del tema

Es un almacenamiento propio de cada tema, que sobrevive a cerrar Muiska. Guarda valores JSON, con un máximo de **64 KB** por tema.

```js
const n = MuiskaAPI.storage.get("visitas", 0);   // lectura síncrona, con valor por defecto
await MuiskaAPI.storage.set("visitas", n + 1);    // escritura (promesa)
await MuiskaAPI.storage.remove("visitas");
MuiskaAPI.storage.keys();                         // ["…"]
```

> Dentro del tema **no existen** `localStorage`, `sessionStorage`, cookies ni IndexedDB: el iframe no tiene origen propio. Usa `MuiskaAPI.storage`.

### 8.7 `MuiskaAPI.settings`, `MuiskaAPI.theme`, `MuiskaAPI.util`

| Propiedad | Descripción |
|---|---|
| `MuiskaAPI.settings` | Valores actuales de tus [opciones](#11-opciones-para-el-usuario-settings), p. ej. `{ rpm: "33", grano: true }`. |
| `MuiskaAPI.theme` | `{ id, name, version, kind }` de tu tema. |
| `MuiskaAPI.version` | Versión de la API (`2`). |
| `MuiskaAPI.isReady` | `true` cuando ya llegó el primer estado. |
| `MuiskaAPI.locale` | Igual que `state.locale`. |
| `MuiskaAPI.t(texto, vars?)` | Traduce un texto con tu `manifest.json → i18n`. Ver [idiomas](#20-idiomas-tu-tema-en-español-inglés). |
| `util.formatTime(s)` | `83 → "1:23"`, `3725 → "1:02:05"`. |
| `util.lineAt(lines, s)` | Índice de la línea de letra que toca en el segundo `s` (-1 antes de la primera). |
| `util.mix(colorA, colorB, k)` | Mezcla dos colores `#rrggbb`, con `k` entre 0 y 1. |

---

## 9. Eventos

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
| `appSettingsChange` | ajustes | Cambió un ajuste de Muiska de los de `app.settings`. |
| `localeChange` | `{ locale }` | El usuario cambió el idioma de Muiska. |
| `motionChange` | `{ motion }` | El usuario cambió el ajuste de animaciones. |

---

## 10. CSS y atributos automáticos dentro de un tema HTML

> Esta sección es para la página de un tema `player` o `app`. Los atributos y variables de la interfaz de Muiska, para el CSS de `styles`, están en [partes.md](partes.md#estado-en-html).

Muiska rellena la raíz (`<html>`) de tu tema con variables y atributos que se mantienen al día solos. Muchos temas pueden reaccionar **solo con CSS**.

### Variables CSS

| Variable | Valor |
|---|---|
| `--bg-primary`, `--surface-1…3`, `--line`, `--text-*`, `--accent`, `--accent-ink`… | Los mismos tokens que la interfaz normal ([lista](#tokens-de-color)). |
| `--font-display`, `--font-mono`, `--ease` | Tipografías y curva de Muiska. Las fuentes **no** están cargadas dentro del iframe: ver [Fuentes](#14-fuentes-imágenes-y-otros-archivos). |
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

## 11. Opciones para el usuario (`settings`)

Declara opciones en el manifest y Muiska dibuja sus controles en **Ajustes → Apariencia → Temas → Opciones**. Los cambios llegan en vivo a tu tema:

- en `MuiskaAPI.settings`;
- con el evento `settingsChange`;
- como `--setting-<id>` y `data-setting-<id>`, tanto en tu página HTML como en la interfaz de Muiska. Por eso también valen en temas solo CSS.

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

## 12. Activar, salir y volver

**Al activar.** La primera vez que activas un tema que no viene con Muiska aparece «¿Mantener este tema?». Si no respondes en 20 s, vuelve el anterior: es la red de seguridad por si el tema no deja ver nada. **Al aceptarlo se queda puesto** en toda la app, también al entrar en Ajustes y al reiniciar, y no se vuelve a preguntar por él.

**Quitarlo.** Solo se quita si eliges otro en Ajustes → Apariencia, o con la salida de emergencia:

| Dónde | Salida de emergencia |
|---|---|
| PC | **Ctrl+Shift+Retroceso** desactiva el tema en cualquier momento |
| Android | «Atrás» **cuatro veces seguidas** muestra la interfaz de Muiska, para cambiarlo desde Ajustes |

**Teclas y «Atrás»**

| Situación | Qué pasa |
|---|---|
| **Esc** o «Atrás» en un tema `player` | Se cierra y vuelves a Muiska. |
| **Esc** o «Atrás» en un tema `app` | Primero decide tu `ui.onBack`. Si devuelve `false`, en Android la app pasa a segundo plano. En el PC, o si tu tema no usa `onBack`, se muestra la interfaz de Muiska. |
| «Atrás» en una sección abierta con `openNative` | Vuelve a tu tema. |
| Teclas que tu tema **no usa** (espacio, Ctrl+→, L…) | Llegan a los atajos normales de Muiska. |
| Teclas que tu tema **sí usa** | Llama a `event.preventDefault()` y Muiska no las verá. |
| Botón «✕ Cerrar» (temas `player`) | Siempre visible: un tema no puede ocultarlo. |
| Botón «Muiska» (temas `app`) | Visible salvo con `"exitButton": "hidden"` en un tema ya aceptado. |

Los campos de texto (`<input>`, `<textarea>`) de tu tema se quedan sus teclas: no se reenvían a Muiska.

---

## 13. Seguridad: qué puede y qué no puede un tema

Un tema es código de otra persona. Por eso corre **aislado** y solo puede hacer lo que `MuiskaAPI` permite.

| Un tema **puede** | Un tema **no puede** |
|---|---|
| Leer el estado del reproductor, la cola, tus playlists y la letra | Acceder a la interfaz de Muiska (su DOM) ni a `window.__TAURI__` |
| Controlar la reproducción, la cola y «Me gusta» | Leer o escribir tus archivos |
| Buscar, importar y descargar **a través de Muiska** | Conectarse a internet: `fetch`, WebSocket, imágenes o fuentes externas |
| Guardar hasta 64 KB propios con `MuiskaAPI.storage` | Usar `localStorage`, cookies, IndexedDB o datos de otros temas |
| Crear y editar tus playlists; **borrar, solo si lo confirmas** en un diálogo de Muiska | Abrir ventanas, frames, formularios, workers o navegar fuera de los temas |
| Cambiar los ajustes de la [lista permitida](#85-muiskaapiapp-y-downloads) | Salir de su carpeta (`../` está bloqueado) |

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
- **Los iconos se limpian.** Del SVG de `icons` solo se copian formas y sus atributos de dibujo.
- **El CSS de `styles` se inyecta como `<style>` en la app.** El CSS no ejecuta código y la CSP de Muiska no deja cargar nada de fuera. Los valores de `tokens` se validan para que no puedan «escaparse» de su regla.
- **Límites:** 8 MB por archivo, 300 archivos y 24 MB por tema. Las rutas se normalizan y se comprueba que no salgan de la carpeta, también siguiendo enlaces simbólicos.

> Si encuentras una forma de saltarte el aislamiento, avísanos con un *issue* privado en GitHub.

---

## 14. Fuentes, imágenes y otros archivos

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

## 15. Plantillas y editor integrado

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

## 16. Compartir temas (`.muiska-tema`)

- **Exportar:** en la tarjeta del tema, **⋯ → Exportar (.muiska-tema)**. Genera un único archivo con todo lo que hay en la carpeta.
- **Importar:** **Importar** en la sección Temas, en el PC o en Android. Muiska valida el paquete antes de instalarlo. Si ya tienes un tema con ese `id`, el importado se guarda con otro (`-2`, `-3`…).
- En el PC también puedes copiar la carpeta tal cual dentro de `themes/`.
- **Desde la terminal,** con el repositorio de Muiska: `node scripts/pack-theme.mjs ruta/de/mi-tema` crea el `.muiska-tema`.

El formato es JSON: `{ "format": "muiska-tema", "version": 1, "id": "…", "files": { "ruta": { "text": "…" } | { "base64": "…" } } }`.

---

## 17. Depurar y errores frecuentes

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
| Mi CSS no cambia un elemento | Comprueba el nombre en [partes.md](partes.md). Si Muiska usa un selector más específico, repite la clase (`.menu.menu`) o usa `!important`. |
| El acento no hace caso a mi CSS | Muiska lo escribe con cada carátula: ponlo en `tokens` o con `!important`. |
| Un icono no aparece | El `id` del `<symbol>` debe ser uno de [la lista](partes.md#iconos), con su `viewBox`. |
| Mi tecla también hace algo en Muiska | Llama a `event.preventDefault()` en tu `keydown`. |

**Desarrollo cómodo en el PC:**

1. Edita los archivos en tu editor favorito, dentro de `themes/<id>/`.
2. Para ver los cambios, desactiva y vuelve a activar el tema, o abre **Editar código** y pulsa **Probar**.

---

## 18. Temas de ejemplo

**Importables:** no vienen con Muiska. Descarga el `.muiska-tema` y ábrelo con **Importar**. Su código está en [`temas-extra/`](../../temas-extra).

| Tema | Tipo | Qué enseña |
|---|---|---|
| **[Cristal](../../temas-extra/cristal.muiska-tema)** | `css` | Aspecto de iPhone con vidrio líquido en toda la app: barras flotantes, Ajustes agrupados, fondo con `--muiska-cover`, iconos con versión activa y una opción para ahorrar batería. |
| **[Holo](../../temas-extra/holo.muiska-tema)** | `css` | Aspecto de Android 4: mueve la navegación arriba con `grid-template-areas`, interruptores ON/OFF y listas con divisores. |

**Incluidos con Muiska,** en [`themes/`](../../themes):

| Tema | Tipo | Qué enseña |
|---|---|---|
| **Vinilo** | `player` | Animación ligada a `data-playing`. El brazo del tocadiscos se mueve con `progress / duration`. Letra línea a línea con `util.lineAt` y opciones resueltas en CSS (`data-setting-*`). |
| **Terminal** | `app` | Una interfaz completa: playlists, búsqueda, cola, letra, teclado propio con `preventDefault`, historial guardado con `storage` y `ui.openNative`. |
| **Cartel** | `player` | Paleta calculada con `state.theme.coverColor` y contraste. Título que se ajusta al espacio, carátula en semitono solo con CSS y una cinta animada con la cola. |

---

## 19. Versiones de la API

| Versión | Muiska | Qué trae |
|---|---|---|
| `2` | 0.4.0 o posterior | [Partes](partes.md) estables de toda la interfaz, `icons`, rutas relativas y `@import` en `styles`, opciones en temas `css`, `library` completa, `downloads`, `app.set`, `ui.onBack`, `ui.confirm`, `ui.prompt`, `ui.setTokens`, `exitButton` y las páginas de Ajustes en `openNative`. |
| `1` | 0.2.0 o posterior | Tokens, temas HTML, controles, playlists, búsqueda de canciones, letra y opciones. |

- **Los temas hechos para la `1` siguen funcionando** sin cambios.
- Dentro de una versión solo se **añaden** cosas: nada de lo documentado cambia de nombre ni de forma.
- Un tema con `"api": 2` no carga en una versión de Muiska que solo conoce la `1`: sale como «no válido» con el motivo.

> **Próximamente:** un IDE dedicado para crear temas con más comodidad (vista previa a pantalla completa, inspector, publicación). El editor integrado de Ajustes es su primera piedra.

---

## 20. Idiomas: tu tema en español, inglés…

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
