# Idiomas de Muiska

Muiska está en **español** (el idioma fuente) e **inglés**. El usuario elige en
**Ajustes → Apariencia → Idioma**: *Sistema* (el del dispositivo: español si lo es; si no, inglés),
*Español* o *English*. El cambio es instantáneo, sin reiniciar.

## Cómo funciona

- **El texto en español es la clave.** Cada idioma es un diccionario `texto en español → traducción`
  en [`src/locales/`](../src/locales). Si falta una traducción, se ve el español: nunca se rompe nada.
- **Traducción automática del documento.** [`src/i18n.ts`](../src/i18n.ts) traduce todo el texto y
  los atributos `aria-label`, `title`, `placeholder` y `alt` que la app pone en pantalla, también lo
  que aparece después (menús, avisos, errores que llegan de Rust o de Android).
- **Huecos.** Una clave con `{0}`, `{1}`… es un patrón: `"Vinculado con {0}": "Paired with {0}"`.
  Lo que ocupa el hueco se traduce también si es un texto conocido, salvo entre comillas («{0}»):
  ahí va un nombre y se deja como está. Desde código: `t("Tema guardado: «{0}»", { 0: nombre })`.
- **Lo que no se traduce:** títulos, artistas, letras y nombres de playlists y de temas. En el HTML van dentro de
  un elemento con `translate="no"`; lo que se pinta desde código se excluye por clase (lista `CONTENT`
  en `src/i18n.ts`).
- **Contenido de YouTube Music.** Inicio, géneros y listas se piden en el idioma de la interfaz
  (comando `set_content_lang`); cada idioma tiene su propia caché.
- **Temas.** Reciben el idioma en `MuiskaAPI.locale` y el evento `localeChange`, y traen sus propias
  traducciones en `manifest.json → i18n`. Ver la [guía de temas](temas/README.md#19-idiomas-tu-tema-en-español-inglés).

## Añadir un idioma

Ejemplo: portugués (`pt`).

1. Copia `src/locales/en.ts` como `src/locales/pt.ts`, renombra la constante a `pt` y traduce los
   **valores** (nunca las claves). Mantén los huecos `{0}`, `{1}` y los atajos de teclado.
2. En `src/i18n.ts`: añade `"pt"` al tipo `Lang`, a `LANGUAGES` (con su nombre en portugués) y a
   `DICTS`.
3. En `src/settings.ts`: añade `"pt"` a `LangPref` y a la lista que valida `lang`.
4. En `index.html`, en el selector de idioma, añade el botón:
   `<button type="button" role="radio" data-value="pt" lang="pt" translate="no">Português</button>`.
5. Si YouTube Music lo admite, haz que `ytm::content_lang` lo devuelva y mapea el código a
   `rustypipe::param::Language` en `ytm/discover.rs`.
6. Opcional: añade `"pt"` a `i18n` en los manifests de `themes/` para traducir los temas incluidos.

Para comprobar que no falta nada, cambia al idioma nuevo y recorre las pantallas: lo que siga en
español es una clave que falta (o contenido, que no se traduce).

## Pendiente

- Mensajes de error técnicos que no llegan a la interfaz (registros, errores internos de yt-dlp).
- Plurales con reglas por idioma (hoy se resuelven con claves separadas, p. ej. «1 canción» / «{0} canciones»).
