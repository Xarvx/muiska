# Partes de la interfaz que puede vestir un tema

Esta es la lista de **todo lo que un tema puede cambiar con CSS** en Muiska: cada pantalla, cada panel y cada control, incluida la **pantalla completa**. Sirve para temas de cualquier tipo, siempre desde el archivo que declares en `styles`.

- Los nombres de esta página son **estables** desde la API 2: no se renombran sin subir la versión de la API. `node scripts/check-theme-docs.mjs` comprueba que todos existen en la app.
- Lo que no esté aquí (otras clases, `id`, el orden exacto del HTML) puede cambiar en cualquier versión.
- Los temas de ejemplo [`cristal`](../../temas-extra/cristal) y [`holo`](../../temas-extra/holo) usan casi todo lo de esta página.

**Índice:** [Estado](#estado-en-html) · [Estructura](#estructura) · [Navegación](#navegación) · [Reproductor](#barra-del-reproductor) · [Pantalla completa](#pantalla-completa) · [Cola, letra y panel](#cola-letra-y-panel-lateral) · [Secciones](#secciones) · [Ajustes](#ajustes) · [Controles](#controles) · [Menús, avisos y diálogos](#menús-avisos-y-diálogos) · [Iconos](#iconos) · [Recetas](#recetas)

---

## Estado en `<html>`

Muiska mantiene estos atributos y variables al día. Con ellos el tema reacciona sin JavaScript.

| Atributo | Valores |
|---|---|
| `data-scheme` | `dark` / `light` |
| `data-layout` | `desktop` / `mobile` (ventana de 760 px o menos) |
| `data-platform` | `desktop` / `android` |
| `data-section` | Sección a la vista: `home`, `search`, `library`, `profile`, `settings`, `detail` (playlist, álbum o artista) |
| `data-page` | Dentro de Ajustes: `appearance`, `playback`, `import`, `devices`, `downloads`, `backup`, `engine`, `about` |
| `data-playing`, `data-has-track` | `true` / `false` |
| `data-motion` | `full` / `subtle` / `off` |
| `data-rail` | `full` / `compact`: panel izquierdo plegado (escritorio) |
| `data-theme` | `id` del tema activo |
| `data-setting-<id>` | Cada opción `toggle`, `select`, `color` o `text` de tu tema |
| `class="has-titlebar"` | Escritorio con barra de título propia |

| Variable | Valor |
|---|---|
| `--muiska-cover` | Carátula actual como `url("…")`, o `none`. Para fondos: `background-image: var(--muiska-cover)` |
| `--muiska-cover-color` | Color dominante de la carátula |
| `--setting-<id>` | Cada opción de tu tema; los `toggle` valen `1` o `0` |
| `--v` | En los deslizadores de volumen: porcentaje relleno |
| `--g` | En `.genre`: color del género |
| `--bar-h`, `--rail-w`, `--title-h` | Alto del reproductor, ancho del panel izquierdo y alto de la barra de título. Se pueden cambiar |

---

## Estructura

La app es una rejilla (`display: grid`). **Un tema puede recolocarla entera** cambiando `grid-template-areas`.

| Selector | Qué es | Área |
|---|---|---|
| `.titlebar` | Barra de título (escritorio): `.titlebar__title`, `.titlebar__mark`, `.wc` con sus `.wc__btn` | `title` |
| `.app` | La rejilla que contiene todo | — |
| `.rail` | Panel izquierdo. En móvil es `display: contents`: sus hijos son hijos de la rejilla | `rail` |
| `.stage` | Zona central, con desplazamiento | `stage` |
| `.nowpanel` | Panel derecho «Reproduciendo» (escritorio) | `now` |
| `.bar` | Reproductor | `bar` |

En móvil las áreas por defecto son `head`, `stage`, `bar` y `nav`.

---

## Navegación

| Selector | Qué es |
|---|---|
| `.rail__head` | Cabecera con el logotipo: `.brand__mark` (imagen) y `.wordmark` (texto) |
| `.rail__fold` | Botón de plegar el panel |
| `.head-gear` | Engranaje de Ajustes en la cabecera (móvil) |
| `.nav` | Barra de secciones: lateral en escritorio, inferior en móvil |
| `.nav__item` | Cada sección. Con `data-view="home\|search\|library\|profile\|settings"`. La actual lleva `.is-active` |
| `.playlists` | Lista de playlists del panel |
| `.pl`, `.pl__cover`, `.pl__name` | Cada playlist. La abierta lleva `aria-selected="true"` |

---

## Barra del reproductor

En móvil la misma `.bar` es el **mini-reproductor** y, con `.is-expanded`, el **reproductor grande**. Escribe reglas separadas para `.bar:not(.is-expanded)` y `.bar.is-expanded`.

| Selector | Qué es |
|---|---|
| `.bar` | El contenedor. `data-state="idle\|loading\|playing\|paused"` |
| `.bar__now` | Carátula y textos: `.bar__cover`, `.bar__text`, `.bar__title`, `.bar__artist` |
| `.like` | «Me gusta»; activo con `aria-pressed="true"` |
| `.bar__center` | Controles y progreso |
| `.bar__controls` | Botones: `#ctl-shuffle`, `#ctl-prev`, `#ctl-toggle`, `#ctl-next`, `#ctl-repeat` |
| `.bar__side` | A la derecha: `.bar__codec`, `#ctl-nowpanel`, `#ctl-lyrics`, `#ctl-devices`, `#ctl-fullscreen`, `#ctl-queue`, `.vol` |
| `.ctl` | Cualquier botón. `.ctl--main` es play/pausa; `.ctl--mode` los que se quedan activos (`aria-pressed="true"`) |
| `.seek` | Progreso: `.seek__t` (tiempos), `.seek__track`, `.seek__buf` (cargado), `.seek__fill` (sonado) |
| `.vol` | Volumen (`input` de tipo `range`) |
| `.np__top` | Solo con `.is-expanded`: `#np-close`, `.np__from`, `.np__ctx`, `#np-more` |

---

## Pantalla completa

**Escritorio.** Se abre con F11, la tecla F o el botón ⛶. Un tema la viste con CSS usando estas partes. Para sustituirla por una pantalla propia en HTML, usa un tema `player` ([guía](README.md#7-temas-html-cómo-se-cargan)).

| Selector | Qué es |
|---|---|
| `.fs` | Toda la pantalla. `data-state="playing\|paused"`; `.is-idle` cuando el ratón lleva un rato quieto |
| `.fs__bg` | Fondo con la carátula desenfocada |
| `.fs__brand`, `.fs__where` | Logotipo y origen de la cola |
| `.fs__left` | Columna de la canción: `.fs__cover`, `.fs__title`, `.fs__artist` |
| `.fs__next` | Aviso de la siguiente: `.fs__ring` (cuenta atrás), `.fs__next-cover`, `.fs__next-text`, `.fs__next-when`, `.fs__next-title`, `.fs__next-artist` |
| `.fs__lyrics` | Letra. `.fs__line` por línea (`.is-on` la actual), `.fs__plain` sin sincronizar, `.fs__msg` avisos |
| `.fs__foot` | Barra inferior: `.fs__prog`, `.fs__fill`, `.fs__ctls` |
| `.fs__btn` | Botones: `#fs-shuffle`, `#fs-prev`, `#fs-play` (`.fs__btn--main`), `#fs-next-btn`, `#fs-repeat`, `#fs-exit` |
| `.fs__vol` | Volumen vertical |

```css
/* Pantalla completa con la letra a la izquierda y la carátula redonda. */
.fs__bg { filter: blur(90px) brightness(.5); }
.fs__cover { border-radius: 50%; }
.fs__line.is-on { color: var(--accent); }
```

En Android la pantalla equivalente es `.bar.is-expanded`.

---

## Cola, letra y panel lateral

| Selector | Qué es |
|---|---|
| `.queue` | Panel de la cola: `.queue__head`, `.queue__title`, `.queue__list`, `.queue__close` |
| `.queue__tabs`, `.queue__info` | Pestañas «A continuación» / «Lista de reproducción» (la activa, `[aria-selected="true"]`) y la línea de debajo: `.queue__from` |
| `.q` | Pista de la cola: `.q__cover`, `.q__title`, `.q__artist`, `.q__now`. La actual lleva `.is-current` y las ya oídas `.is-past` |
| `.swipe` | Lo que asoma al deslizar una canción con el dedo: `swipe--accent`, `swipe--danger` o `swipe--plain`, y `.is-armed` cuando soltar ya hace algo |
| `[data-roma]` | Texto con pronunciación en alfabeto latino. Se pinta con `::after { content: attr(data-roma) }` |
| `.lyrics` | Panel de letra: `.lyrics__head`, `.lyrics__title`, `.lyrics__song`, `.lyrics__close` |
| `.lyrics__body` | El texto (`.is-synced` si va sincronizado). `.ly` por línea; `.is-active` la actual y `.is-past` las cantadas |
| `.lyrics__ctl` | Controles al pie: `.lyrics__play`, `.lyrics__prog`, `.lyrics__fill`, `.lyrics__time` |
| `.nowpanel` | Panel derecho: `.nowpanel__head`, `.nowpanel__cover`, `.nowpanel__title`, `.nowpanel__artist`, `.nowpanel__meta`, `.nowpanel__list`, `.nowpanel__link` |

---

## Secciones

| Selector | Dónde |
|---|---|
| `.view`, `.view__head`, `.view__title` | Todas. Cada una tiene su id: `#view-home`, `#view-search`, `#view-library`, `#view-profile`, `#view-settings` |
| `.block`, `.block__title`, `.section-title`, `.shelf__head` | Bloques de contenido y sus títulos |
| `.quick`, `.quick__tile`, `.quick__name` | Inicio: accesos rápidos |
| `.cards`, `.cards--row` | Rejilla o fila deslizable de tarjetas |
| `.card`, `.card__cover`, `.card__title`, `.card__badge`, `.card__more` | Tarjeta de playlist, álbum o mix. `.card--round` es un artista |
| `.pick`, `.pick__cover`, `.pick__title` | Selección rápida |
| `.tracks`, `.trk` | Lista de pistas: `.trk__n`, `.trk__cover`, `.trk__title`, `.trk__artist`, `.trk__dur`. La que suena lleva `.is-current` |
| `.prows`, `.prow` | Filas de pistas: `.prow__n`, `.prow__cover`, `.prow__title`, `.prow__artist` |
| `.search`, `.tabs`, `.genre` | Buscar: campo, filtros y géneros |
| `.chips`, `.chip` | Biblioteca: filtros. El activo, `aria-checked="true"` |
| `.hint` | Avisos dentro de una sección |
| `.trk__name` | El título dentro de `.trk__title`. Si no cabe se desliza solo y lleva `.is-long` |
| `.artist` | Nombre de artista que se puede tocar |
| `.detail` | Playlist, álbum o artista: `.detail__bg`, `.detail__head`, `.detail__cover`, `.detail__title`, `.detail__actions`, `.back` |
| `.selbar` | Barra de selección múltiple |
| `.profile` | Perfil: `.profile__hero`, `.profile__avatar`, `.profile__name`, `.profile__line` |
| `.empty`, `.empty__big` | Pantallas vacías |

---

## Ajustes

| Selector | Qué es |
|---|---|
| `.scards`, `.scard` | Lista de categorías. Cada una con `data-page` y `.scard__icon`, `.scard__title`, `.scard__sub` |
| `.spage`, `.spage__head`, `.spage__back`, `.spage__title` | Página de una categoría |
| `.setting`, `.setting__text`, `.setting__label`, `.setting__hint` | Fila de ajuste con su control |
| `.swatches`, `.swatch` | Colores de acento |
| `.tcard`, `.tcard__badge`, `.tpl` | Tarjetas de temas y de plantillas |
| `.dev`, `.dev__icon`, `.dev__name` | Dispositivos |
| `.import`, `.import__row` | Importar de Spotify o YouTube |

---

## Controles

| Selector | Qué es |
|---|---|
| `.btn-play`, `.btn-round` | Botón de reproducir y botones redondos |
| `.btn-ghost` | Botón normal. Variantes: `.btn-ghost--accent`, `.btn-ghost--text`, `.btn-ghost--danger` |
| `.btn-tool` | Acciones de una playlist: `#detail-download`, `#detail-add`, `#detail-sync`, `#detail-complete`, `#detail-cover-btn`, `#detail-rename`, `#detail-delete` |
| `.icon-btn` | Botón de solo icono |
| `.switch` | Interruptor. `aria-checked="true"`; el tirador es `::after` |
| `.seg` | Selector de varias opciones; la elegida es `button[aria-checked="true"]` |
| `.tinput`, `.tselect` | Campo de texto y lista |
| `.meta` | Metadatos pequeños |

---

## Menús, avisos y diálogos

| Selector | Qué es |
|---|---|
| `.menu` | Menú «⋯». `.menu--sheet` es la hoja inferior del móvil |
| `.menu__item`, `.menu__title`, `.menu__sep` | Opciones, título y separador |
| `.toast` | Aviso breve. `data-tone="ok\|error"` |
| `.tdialog`, `.tdialog__box`, `.tdialog__title`, `.tdialog__text`, `.tdialog__row` | Diálogos de confirmar o escribir |
| `.update`, `.update__title`, `.update__go` | Aviso de versión nueva |
| `.news`, `.news__title`, `.news__body` | Tarjeta de novedades tras actualizar |
| `.tip` | Nombre de un botón de solo icono |

Dos cosas quedan **fuera del alcance de los temas** a propósito: la barra «¿Mantener este tema?» y el botón de salida de los temas HTML.

---

## Iconos

Con `"icons": "icons.svg"` en el manifest, tu tema cambia los iconos de toda la app. Es un solo SVG con un `<symbol>` por icono:

```html
<svg xmlns="http://www.w3.org/2000/svg">
  <symbol id="play" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></symbol>
  <symbol id="home" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" d="M3 11l9-8 9 8v10H3z"/></symbol>
  <symbol id="home-on" viewBox="0 0 24 24"><path d="M3 11l9-8 9 8v10H3z"/></symbol>
</svg>
```

- El `id` es el nombre del icono. **Los que no pongas se quedan como están.**
- `nombre-on` es la versión activa: sección actual, «Me gusta» marcado, aleatorio encendido…
- El relleno por defecto es `currentColor`. Para iconos de línea, pon `fill="none" stroke="currentColor"` en la forma.
- Solo se admiten formas (`path`, `circle`, `rect`, `line`, `polygon`, `polyline`, `ellipse`, `g`). Se descartan estilos, scripts, imágenes, degradados y enlaces.

| Grupo | Nombres |
|---|---|
| Secciones | `home` `search` `library` `profile` `settings` |
| Reproductor | `play` `pause` `next` `prev` `shuffle` `repeat` `like` `lyrics` `queue` `devices` `volume` `fullscreen` `fullscreen-exit` |
| Interfaz | `more` `close` `back` `down` `refresh` `panel-left` `panel-right` `import-go` `add` `check` `edit` `image` `delete` `list-more` |
| Ajustes | `appearance` `playback` `import` `download` `backup` `engine` `about` |
| Dispositivos | `phone` `computer` |
| Ventana | `minimize` `maximize` `restore` |

---

## Recetas

**Navegación arriba, como pestañas** (escritorio):

```css
@media (min-width: 761px) {
  .rail { display: contents; }
  html.has-titlebar .app {
    grid-template-rows: var(--title-h) 50px minmax(0, 1fr) var(--bar-h);
    grid-template-areas: "title title title" "head tabs tabs" "list stage now" "bar bar bar";
  }
  .rail__head { grid-area: head; }
  .nav { grid-area: tabs; display: flex; }
  .playlists { grid-area: list; }
}
```

**La carátula de fondo en toda la app:**

```css
.app { position: relative; isolation: isolate; }
.app::before {
  content: ""; position: fixed; inset: -80px; z-index: -1; filter: blur(60px);
  background: linear-gradient(rgb(8 8 11 / .82), #08080b), var(--muiska-cover) center / cover;
}
```

**Cambiar solo una sección:** `html[data-section="library"] .stage { … }` o `html[data-page="playback"] .setting { … }`.

**Consejos**

- Prueba en escritorio y con la ventana a menos de 760 px, en claro y en oscuro.
- `backdrop-filter` gasta batería en móviles. Ofrece una opción para quitarlo, como hace `cristal`.
- Mantén 4,5:1 de contraste en los textos, también con carátulas blancas o negras si las usas de fondo.
- No escondas `.nav__item[data-view="settings"]` ni `.head-gear`: son el camino para cambiar de tema.
