# Publicar una versión

1. Sube la versión en `package.json`, `src-tauri/Cargo.toml` y `src-tauri/tauri.conf.json`, y
   escribe el [CHANGELOG](../CHANGELOG.md).
2. Compila, sin hacer las dos cosas a la vez (comparten `dist/`):
   ```sh
   npm run tauri build
   pwsh scripts/android-build.ps1
   ```
3. Abre `src-tauri/target/release/muiska.exe` antes de publicar (usa tu biblioteca de verdad; para no
   tocarla, compila con otro identificador, como abajo). La compilación de desarrollo no basta: la
   0.7.0 solo se cerraba en la final. `cargo clippy` avisa de lo que lo causó, funciones asíncronas
   demasiado grandes para la pila.
4. Copia los instaladores a `releases/<versión>/` con estos nombres exactos, que son los que
   busca la app:
   - `Muiska_<versión>_x64-setup.exe`
   - `Muiska_<versión>_x64_en-US.msi`
   - `muiska-<versión>-arm64.apk`
5. Fírmalos: `pwsh scripts/sign-release.ps1 -Version <versión>` deja un `.sig` junto a cada uno.
6. Crea la release `v<versión>` en GitHub con los tres instaladores **y los tres `.sig`**. El texto
   de la release es lo que la app enseña en «Qué hay de nuevo».

Una release sin `.sig` no rompe nada: la app avisa y ofrece abrir la página, pero no la instala.
Los borradores y las versiones previas (*prerelease*) no se ofrecen.

## Paquetes de Linux

Se hacen en Linux, con la distribución más antigua que se quiera admitir (Ubuntu 24.04 vale):

```sh
NO_STRIP=true npx tauri build   # .deb y AppImage
```

- `NO_STRIP` evita que `linuxdeploy` use su propio `strip`, que no entiende las bibliotecas recientes.
- yt-dlp va como carpeta en `usr/libexec/Muiska`. En `usr/lib` no puede ir: `linuxdeploy` lo revisa
  entero y falla con las bibliotecas que trae yt-dlp.
- Si el AppImage falla a medias, borra `src-tauri/target/release/bundle/appimage_deb` antes de
  repetir: Tauri reutiliza lo que quedó ahí.
- Súbelos a la misma release como `Muiska_<versión>_amd64.deb` y `Muiska_<versión>_amd64.AppImage`.
- No hace falta firmarlos: en Linux la app avisa de la versión nueva y abre la página de descargas.

## La clave de firma

`src-tauri/update-key.pub` es la clave pública y va dentro de la app. La privada
(`muiska-update.key`) vive fuera del repositorio, en `../muiska-keys/` o donde diga
`MUISKA_UPDATE_KEY`. **Guárdala en más de un sitio:** si se pierde, las copias ya instaladas no
aceptarán ninguna versión nueva y habrá que reinstalar a mano.

Si haces un fork, genera la tuya con `npx tauri signer generate -w <ruta>`, cambia
`update-key.pub` y las direcciones de `src-tauri/src/app_update.rs`, y vuelve a firmar
`src-tauri/tests/fixtures/update-sample.txt`.

## Probar el circuito sin publicar

`MUISKA_UPDATE_API` se fija **al compilar** y cambia la dirección que consulta la app. Sirve en
local un JSON con la forma de la API de GitHub (`tag_name`, `body`, `assets`) y los archivos ya
firmados. Para no tocar tu instalación, compila con otro identificador:

```sh
MUISKA_UPDATE_API=http://127.0.0.1:8123/latest.json \
  npx tauri build --bundles nsis --config prueba.json   # version, identifier y productName propios
```
