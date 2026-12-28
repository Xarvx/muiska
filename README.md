# Muiska

Reproductor de música de código abierto para **Windows, Linux y Android**, hecho con **Rust + Tauri v2**.
Sin cuentas, sin API keys y sin anuncios: tu biblioteca vive en tu equipo.

![Inicio](docs/screenshots/inicio.jpg)

## Qué hace

- **Importa playlists públicas de Spotify** pegando el enlace (sin iniciar sesión ni claves).
- **Busca y reproduce desde YouTube Music**: canciones, álbumes, artistas y playlists.
- **Recomendaciones** a partir de lo que escuchas: «Para ti», mixes por artista, novedades, listas de éxitos, estados de ánimo y géneros. Al terminar la cola sigue con una radio parecida.
- **Letras sincronizadas** con varios proveedores de respaldo.
- **Descargas** para escuchar sin conexión.
- **Pantalla completa** en escritorio: carátula, letra al centro y aviso de la siguiente canción con cuenta atrás.
- **Red local**: vincula tus dispositivos con un código y pasa la música del PC al teléfono (o al revés), haz que suene en varios a la vez o usa uno como control remoto.
- **Temas para toda la app**: cambia tipografía, iconos, distribución y cada pantalla con CSS, o crea tu propia interfaz con HTML y JavaScript sobre una API segura. Incluye Vinilo, Terminal y Cartel; [Cristal](temas-extra/cristal.muiska-tema) (estilo iPhone) y [Holo](temas-extra/holo.muiska-tema) (Android 4) se importan aparte. [Guía para crear temas](docs/temas/README.md).
- **Idiomas**: español e inglés, con cambio al instante (o el del sistema). Los temas también se traducen. [Cómo añadir un idioma](docs/idiomas.md).
- **Se actualiza sola**: avisa cuando hay una versión nueva y la instala sin salir de la app, con firma comprobada. Se puede apagar.
- **Respaldo** de la biblioteca en un archivo para llevarla a otro dispositivo.
- Interfaz teñida con el color de la carátula, con tema claro/oscuro y atajos de teclado.

| Buscar | Playlist |
| --- | --- |
| ![Buscar](docs/screenshots/buscar.jpg) | ![Playlist](docs/screenshots/playlist.jpg) |
| **Pantalla completa** | **Ajustes** |
| ![Pantalla completa](docs/screenshots/pantalla-completa.jpg) | ![Ajustes](docs/screenshots/ajustes.jpg) |

## Instalar

Descarga el instalador de la última versión en [Releases](../../releases):

- **Windows**: `Muiska_x.y.z_x64-setup.exe` (o el `.msi`).
- **Android**: `muiska-x.y.z-arm64.apk` (arm64).
- **Linux** (x86-64, Ubuntu 24.04 o equivalente en adelante): `Muiska_x.y.z_amd64.deb` o `Muiska_x.y.z_amd64.AppImage` (dale permiso de ejecución).

A partir de la 0.4.0, las siguientes versiones se instalan desde la propia app (en Linux, avisa y abre la página de descargas). Para saber si hay una nueva, Muiska consulta la página pública de releases en GitHub (Ajustes → Acerca de para apagarlo); no envía ningún dato.

Qué cambió en cada versión: [CHANGELOG.md](CHANGELOG.md).

## Cómo funciona

| Parte | Tecnología |
| --- | --- |
| Interfaz | TypeScript sin framework + Vite |
| Núcleo | Rust (Tauri v2), SQLite con `sqlx` |
| Catálogo de Spotify | lectura del HTML público de la playlist |
| Búsqueda y recomendaciones | YouTube Music vía [`rustypipe`](https://crates.io/crates/rustypipe) |
| Audio en escritorio | [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) (se descarga y actualiza solo) |
| Audio en Android | servicio nativo en Kotlin con Media3 + [NewPipeExtractor](https://github.com/TeamNewPipe/NewPipeExtractor) |
| Pronunciación en alfabeto latino | análisis morfológico propio en Rust con el diccionario IPADIC (japonés) y `any_ascii` (los demás) |
| Red local | descubrimiento UDP + control TCP con vinculación por código |
| Temas | iframe aislado (sandbox + CSP) servido por un protocolo propio, con `window.MuiskaAPI` como único puente |

## Desarrollo

- **Windows**: Rust (toolchain **MSVC**), Node 20+, VS Build Tools y WebView2.
- **Linux** (nombres de Debian y Ubuntu): Rust, Node 20+ y estos paquetes. Los de GStreamer son los que hacen sonar la música.
  ```sh
  sudo apt install build-essential curl file pkg-config patchelf libwebkit2gtk-4.1-dev librsvg2-dev \
    gstreamer1.0-plugins-base gstreamer1.0-plugins-good
  ```

```sh
npm install
node scripts/fetch-yt-dlp.mjs   # descarga yt-dlp (verifica SHA-256) a src-tauri/binaries/
npx tauri dev
```

Instalador de escritorio: `npx tauri build` (deja el `.exe` y el `.msi`, o el `.deb` y el AppImage, en `src-tauri/target/release/bundle/`).
APK de Android: `pwsh scripts/android-build.ps1` (necesita Android SDK/NDK y un keystore propio).

Publicar una versión: [docs/releases.md](docs/releases.md).

Pruebas:

```sh
cd src-tauri
cargo test                                  # sin red
cargo test -- --ignored --nocapture         # contra Spotify / YouTube reales
```

### Limitaciones conocidas

- La página pública de Spotify expone como máximo **100 pistas** por playlist. Para traer las demás, copia las canciones en Spotify de escritorio (Ctrl+A, Ctrl+C) y pégalas en Ajustes → Importación. Las playlists de YouTube se importan completas (hasta 5000).
- Algunas pistas solo existen en YouTube como subidas de terceros; se marcan con baja confianza.
- Linux: con algunas tarjetas NVIDIA, WebKitGTK deja la ventana en blanco. Se arregla abriendo Muiska con `WEBKIT_DISABLE_DMABUF_RENDERER=1`.

## Licencia

[GPL-3.0-or-later](LICENSE.md). Muiska no está afiliado a Spotify, YouTube ni Google; úsalo respetando los términos de esos servicios y los derechos de autor de la música.

La pronunciación del japonés usa el diccionario IPADIC, © Nara Institute of Science and Technology ([licencia](src-tauri/data/IPADIC-LICENSE.txt)).
