# Cambios

Las descargas de cada versión están en [Releases](../../releases).

## 0.7.1 — 29 de diciembre de 2026

### Arreglado

- En Windows, la 0.7.0 se cerraba sola nada más abrirla. Si te pasa, descarga esta versión e
  instálala encima: no se pierde nada.
- En Android, menos memoria en las operaciones internas, que también podía acabar en un cierre.

## 0.7.0 — 28 de diciembre de 2026

Un repaso a la app entera: casi todo lo de esta versión es que lo que ya había falle menos y gaste
menos.

### Nuevo

- **Linux.** Muiska ya suena en Linux, con los controles multimedia del escritorio y su propio
  yt-dlp. Hay paquete `.deb` y AppImage.
- **Las descargas pendientes siguen** al volver a abrir la app si la cerraste a la mitad.

### Mejorado

- Las playlists enormes se abren al momento, sin congelar la ventana, y al volver a ellas sigues
  justo donde estabas.
- Los títulos largos se deslizan todos a la vez y descansan entre pasadas: menos gráfica en el PC y
  menos batería en el teléfono.
- Saltar varias canciones seguidas llega antes a la que quieres: ya no se preparan las de en medio.
- En el PC, una canción que nunca has oído empieza casi dos segundos antes. YouTube entregaba
  incompleta una de cada tres y había que volver a pedirla; ahora casi nunca pasa. Tampoco espera ya
  detrás de las descargas ni de las canciones que se van preparando.
- Con una conexión lenta, en el PC las canciones empiezan antes y saltar a otro punto ya no deja la
  música parada. Muiska pide primero trozos pequeños, que crecen mientras suena, y lo que acabas de
  pulsar va por delante de todo lo demás.
- Al abrir la app, la canción en la que te quedaste se prepara sola: al darle a seguir, suena.
- Un grupo de dispositivos y el control a distancia aguantan un corte de Wi-Fi. Se reconectan solos
  y, si no hay manera, avisan.
- El inglés está completo, y los nombres de tus playlists, canciones y artistas ya no se traducen.
- Los controles multimedia del sistema enseñan el álbum de la canción.
- Más contraste en los textos pequeños y barras de desplazamiento más finas.
- En Android, menos trabajo con la pantalla apagada y ningún dato gastado en preparar canciones que
  ya tienes descargadas.

### Arreglado

- Nada más abrir la app, una búsqueda podía quedarse en «Buscando…» para siempre.
- Con el disco del equipo muy ocupado, Muiska podía no llegar a abrirse. Ahora espera.
- Si ibas a otra sección mientras Muiska cargaba, volvía sola a Inicio.
- Cuando YouTube pedía esperar un rato, Muiska daba el video por borrado y cambiaba la canción por
  otra versión.
- Un corte de red al buscar la letra se recordaba como «sin letra» durante tres días.
- Los avisos quedaban tapados por los temas y por la pantalla completa.
- Al borrar una playlist, sus canciones descargadas perdían la portada y la duración.
- Una sola canción con datos raros impedía importar una playlist de Spotify, y una portada dañada,
  un respaldo.
- El volumen que se ponía desde otro equipo no movía la barra.
- El editor de temas perdía los cambios al volver atrás; ahora pregunta antes.
- En Dispositivos, el código o la dirección que estabas escribiendo se borraba solo.

## 0.6.0 — 26 de diciembre de 2026

### Nuevo

- **Toca el nombre de un artista** para abrir su página: en el reproductor, en el panel lateral, en
  los álbumes y, con ratón, en las listas. En cualquier menú «⋯» está también «Ir al artista».
- **Portada personalizada** para cualquier playlist, con el botón de imagen o desde su menú. Va
  incluida en los respaldos y se mantiene al sincronizar con Spotify.
- **Los títulos largos se deslizan** hasta enseñar el final, en las listas, la cola y el
  reproductor. Se paran si apagas las animaciones o si Muiska no está en primer plano.
- **Esta tarjeta:** al actualizar, Muiska cuenta qué cambió. Se vuelve a abrir en Ajustes →
  Acerca de → «Qué hay de nuevo».

### Mejorado

- Las opciones de una playlist son ahora iconos. Pasa el ratón por encima, o mantén pulsado en el
  teléfono, para ver qué hace cada uno.
- Las listas aprovechan el ancho de la pantalla y dejan más sitio al título.
- «Me gusta» tiene un sitio fijo en el mini-reproductor, junto al botón de reproducir.

### Arreglado

- Al abrir la app, el Inicio salía en negro hasta tocar otra sección y volver (fallo de la 0.5.0).
- A veces, al abrir la app, el Inicio se quedaba sin recomendaciones durante horas. Ahora salen
  las últimas al instante, se renuevan por detrás y, si no hay conexión, se reintenta solo.
- En Windows, la actualización podía pararse con «Insufficient permissions to close Muiska». El
  instalador espera ahora a que Muiska termine de cerrarse.
- Al abrir un menú en el teléfono, la pantalla de detrás se corría hacia un lado.
- Con la cola abierta sobre el reproductor, «Atrás» cerraba el reproductor en vez de la cola.

## 0.5.0 — 24 de diciembre de 2026

### Nuevo

- **Dos listas.** «A continuación» es lo que pones a mano y suena antes de seguir; «Lista de
  reproducción» es la que está sonando. La cola tiene una pestaña para cada una, y los menús,
  «Reproducir justo después», «Añadir a «A continuación»» y «Añadir a la lista de reproducción».
- **Gestos.** Desliza una canción a la derecha para «Me gusta» y a la izquierda para quitarla de
  tu playlist (con «Deshacer») o ponerla a continuación. Desliza el mini-reproductor o la portada
  a los lados para cambiar de canción, toca dos veces la portada grande para «Me gusta» y baja la
  cola o la letra para cerrarlas. Se apagan en Ajustes → Reproducción.
- **Pronunciación en alfabeto latino** de títulos, artistas y letras en japonés, coreano, chino,
  ruso y otros alfabetos: 愛してます → Aishitemasu. Se apaga en Ajustes → Apariencia.
- **Playlists de Spotify de más de 100 canciones.** Spotify solo enseña 100 fuera de su app: para
  traer las demás, copia las canciones en Spotify de escritorio (Ctrl+A, Ctrl+C) y pégalas en
  Ajustes → Importación.
- **Importar playlists de YouTube y YouTube Music** por su enlace, hasta 5000 canciones.
- «Ver todo» en la búsqueda llega a 300 resultados (antes 100).

### Arreglado

- Con un menú abierto en el teléfono, lo de detrás seguía recibiendo toques y podía cambiar de
  canción, y «Atrás» llevaba a la pantalla principal. Ahora «Atrás» cierra el menú.
- La pantalla se podía desplazar a los lados y salía una barra, como en un navegador.
- Al volver atrás se perdía la posición. Ahora cada pantalla sigue donde estaba, y desde un álbum
  se vuelve al artista del que venías.
- Los avisos ya no tapan los controles del reproductor grande.
- Recuperar una biblioteca dañada podía fallar si Windows aún tenía el archivo en uso.

## 0.4.0 — 22 de diciembre de 2026

### Nuevo

- **Actualizaciones dentro de la app.** Muiska avisa cuando hay una versión nueva, enseña qué
  trae y la descarga e instala sin salir: en Windows se cierra y se vuelve a abrir sola; en
  Android abre el instalador del sistema (la primera vez pide permiso para instalar desde
  Muiska). Cada instalador va firmado y la app rechaza cualquiera sin esa firma. Se puede
  aplazar un día, omitir una versión o apagar el aviso en Ajustes → Acerca de. **La 0.3.2 y
  anteriores no tienen esta función: a la 0.4.0 hay que actualizar a mano.**
- **Seguir donde lo dejaste.** Al abrir la app están la cola, la canción y el segundo de la
  última vez, en pausa.
- **Selección múltiple** en cualquier lista: menú «⋯» → Seleccionar, o Ctrl/Mayús + clic. Para
  añadir a una playlist, poner en la cola, descargar o quitar varias a la vez.
- **Reordenar playlists con el dedo** en Android, desde el asa de cada fila.
- **Panel izquierdo plegable** en escritorio: solo iconos y carátulas.
- **Fotos reales de los artistas** en el Perfil.
- **Copiar diagnóstico** (Ajustes → Acerca de): versión y registro reciente, sin direcciones ni
  rutas personales, para adjuntarlo a un informe de fallo.

### Temas para toda la app (API 2)

- **Un tema viste ahora toda la app**, también Ajustes, menús, diálogos y la pantalla completa:
  tipografías e imágenes propias, iconos, distribución y opciones. Cada parte tiene un nombre
  estable en la [lista de partes](docs/temas/partes.md).
- **Entrar en Ajustes ya no quita el tema.** Lo que un tema de interfaz completa abre de Muiska
  conserva su aspecto, y «¿Mantener este tema?» se pregunta una sola vez por tema.
- **Los temas HTML llegan a todo:** Inicio, búsqueda completa, álbumes, artistas, géneros, radio,
  perfil, edición de playlists, descargas, ajustes, «Atrás» y diálogos. Para borrar algo, Muiska
  siempre pide confirmación.
- **Dos temas nuevos para importar** (no vienen incluidos): [Cristal](temas-extra/cristal.muiska-tema),
  con vidrio al estilo de iPhone, y [Holo](temas-extra/holo.muiska-tema), al estilo de Android 4.
- [Guía de temas](docs/temas/README.md) rehecha. Los temas hechos para la API 1 siguen funcionando.
- Salida de emergencia en Android: «Atrás» cuatro veces seguidas.

### Más robusto

- **Canciones que siempre fallaban con un error 403.** En algunos videos, una de cada cinco
  direcciones que da YouTube solo sirve el principio del audio. Muiska la guardaba horas y la
  canción se cortaba o se saltaba. Ahora se comprueba antes de usarla y, si está recortada, se
  pide otra.
- **Sin internet ya no se saltan las canciones una tras otra.** Se espera y se sigue en el mismo
  segundo cuando vuelve la conexión.
- **Copias automáticas de la biblioteca** (una al día y otra antes de cada cambio de formato). Si
  el archivo se daña, se recupera la última copia y el dañado se guarda aparte.
- **Descargas:** una descarga cortada ya no se da por buena, un corte corto de red no la cancela
  y las carátulas de lo descargado se ven sin conexión.
- **Una sola ventana en escritorio:** abrir Muiska otra vez trae al frente la que ya está.
- **Red local:** el código de vinculación se anula tras cinco intentos fallidos, y hay límites a
  lo que otro equipo de la red puede enviar.
- Los trozos de audio ya no se cortan a los 20 s en conexiones lentas, un corte de red ya no deja
  carátulas sin buscar hasta reiniciar, y pausar mientras una canción se prepara la deja en pausa.
- En pantallas de 375 px la pestaña «Perfil» se salía por la derecha.

## 0.3.2 — 22 de diciembre de 2026

### Fallos corregidos

- **El tema Vinilo gastaba casi un núcleo entero en Android con el reproductor abierto.** El
  brazo del tocadiscos nunca terminaba de animarse y el WebView dibujaba a 120 fps todo el rato.
  Ahora el brazo avanza a saltos casi invisibles (~20 % con «Sutiles», antes ~81 %). En Android el
  disco gira a 30 fps desde JS en vez de con una animación CSS infinita (~48 %, antes ~104 %).
- **Tocar la portada del mini-reproductor en Android activaba el aleatorio.** El reproductor se
  abría al levantar el dedo y el «click» que llega justo después caía en el botón de aleatorio de
  la vista ya abierta. Ahora ese click se descarta.
- **Cartel y Terminal en Android:** el ticker y el parpadeo se quedan quietos, como con
  «Sutiles», porque un bucle CSS infinito tiene el mismo coste.
- **Inglés:** «♥ Me gusta» seguía en español al cambiar de idioma; «N ESCUCHAS» del Perfil, el
  nombre por defecto «Teléfono Android» y el origen de la cola («Para ti») que reciben los temas
  no se traducían.
- **Móvil:** el texto de Temas mencionaba Ctrl+Shift+Retroceso; ahora explica el botón
  «Muiska». El botón de Importar mostraba un «↵» diminuto. En la tarjeta del tema activo,
  «EN USO» desbordaba la tarjeta, y la barra «¿Mantener el tema?» partía su texto en cuatro
  líneas.

## 0.3.1 — 21 de diciembre de 2026

### Fallos corregidos

- **Muiska seguía dibujando cuando un juego o un video a pantalla completa lo tapaba sin
  minimizarlo (Windows).** Ahora detecta esa ventana en su mismo monitor y deja de dibujar
  hasta que se quita.
- **Los temas ignoraban el ajuste de animaciones.** Con «Sutiles» o «Ninguna», Vinilo deja
  de girar el disco, Cartel para el ticker y Terminal el parpadeo.
- **Un tema que se cerraba dejaba un oyente de ajustes registrado.** Ahora se quita al
  cerrarlo.
- **«BUSCANDO…» no se traducía al inglés.**
- **Las playlists de YouTube se cortaban en ~100 pistas.** Ahora se abren completas, hasta
  1000.
- **Los artistas del Perfil abrían una búsqueda.** Ahora abren su página de artista, si hay
  uno con ese nombre exacto.

### Novedades

- **Búsqueda más completa:** «VER TODO» en cada sección y «Ver más» al final de cada pestaña,
  hasta 100 resultados. En Playlists se añaden también las de la comunidad.
- **Guardar un álbum o una playlist de YouTube en tu biblioteca** con un clic: «＋ Nueva
  playlist «nombre»» en «Guardar en playlist».
- **Cancelar descargas:** «Cancelar descarga» en el menú de la pista, o el botón de la lista
  mientras baja.
- **La barra explica las esperas:** «PREPARANDO AUDIO…» si una canción tarda más de 4 s en
  prepararse y «YOUTUBE TARDA…» a partir de 15 s.
- **API de temas:** `MuiskaAPI.ui.enterFullscreen()`, `exitFullscreen()` e `isFullscreen`,
  `state.fullscreen`, `state.motion`, los eventos `fullscreenChange` y `motionChange` y los
  atributos `data-fullscreen` y `data-motion`.

## 0.3.0 — 19 de diciembre de 2026

### Fallos corregidos

- **Muiska ralentizaba otros programas, como los juegos, mientras sonaba música (Windows).**
  Las tres barras animadas que marcan la canción que suena se redibujaban 60 veces por segundo
  y recalculaban la disposición de la ventana en cada fotograma. Solo con una pista sonando
  consumían cerca del 74 % de un núcleo del procesador entre el WebView y la GPU. Se notaba
  sobre todo al cambiar de canción, que es cuando aparecen las barras en la fila nueva.
  Ahora avanzan por pasos y solo se redibujan cuando cambia su altura: unas cuatro veces por
  segundo, alrededor del 4 % en el mismo equipo.
- **Muiska seguía dibujando con la ventana minimizada (Windows).** El WebView de Windows no se
  enteraba de que su ventana estaba minimizada y seguía pintando animaciones, incluidas las de
  los temas. Ahora se marca como oculto al minimizar: deja de dibujar y la música sigue
  sonando. Consumo medido con una pista sonando: del 74 % al 1 %.
- **Picos de procesador al cambiar de canción (escritorio).** yt-dlp, que obtiene el audio de
  cada canción nueva, corre ahora con prioridad baja, para que lo que tengas en primer plano
  vaya primero. Además, como mucho corren 3 a la vez: saltar muchas canciones seguidas ya no
  amontona procesos.
- **La barra de progreso trabajaba de más.** Ahora solo se actualiza cuando cambia el valor, y
  nada mientras la ventana está oculta.
- **Borrar un tema fallaba a veces en Windows** («os error 32», archivo en uso). Ahora se
  reintenta hasta poder borrarlo.
- **Los temas no respetaban la muesca ni la barra de gestos del móvil.** Ahora reciben los
  márgenes seguros como variables CSS (`--muiska-safe-top`, `--muiska-safe-right`,
  `--muiska-safe-bottom`, `--muiska-safe-left`).
- **El contador de la cola decía «1 PISTAS».** Ahora usa el singular.

### Novedades

- **Temas personalizados.** Se pueden crear temas completos con HTML, CSS y JavaScript que
  controlan el reproductor solo mediante la API segura `window.MuiskaAPI`, sin acceso al
  sistema. Incluye un editor con plantillas, la importación y exportación de `.muiska-tema`
  y tres temas de ejemplo: Vinilo, Terminal y Cartel. La guía está en
  [docs/temas](docs/temas/README.md).
- **Idiomas: español e inglés.** Se elige en Ajustes → Apariencia → Idioma; «Sistema» sigue al
  idioma del dispositivo. El cambio se aplica en vivo e incluye los errores, las etiquetas
  para lectores de pantalla y el contenido de Inicio de YouTube Music. Los temas también
  pueden traducirse. Cómo añadir un idioma: [docs/idiomas.md](docs/idiomas.md).
- El ajuste claro/oscuro pasa a llamarse «Modo», para no confundirlo con los temas.

## 0.2.1 — 19 de diciembre de 2026

### Fallos corregidos

- En Android 17 el teléfono no encontraba a otros equipos en la red local: Android exige ahora
  el permiso «Dispositivos cercanos / red local». Muiska lo pide al activar «Visible en la red
  local».
