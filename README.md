# Muiska

Cliente de música multiplataforma (Windows, Linux, Android) hecho con **Rust + Tauri v2**.

- Importa playlists **públicas** de Spotify sin API keys (parsing del HTML público).
- Busca cada pista en **YouTube Music** (InnerTube vía `rustypipe`) y extrae el audio con **yt-dlp**.
- Todo se guarda en una base **SQLite** local.

> Estado: Fase 1 en desarrollo.

## Desarrollo

Requisitos en Windows: Rust (toolchain **MSVC**), Node 20+, VS Build Tools, WebView2.

```sh
npm install
node scripts/fetch-yt-dlp.mjs   # descarga yt-dlp (verifica SHA-256) a src-tauri/binaries/
npx tauri dev
```

![Reproductor](docs/screenshots/2026-12-11-reproductor.jpg)

Pruebas:

```sh
cd src-tauri
cargo test                                  # offline
cargo test -- --ignored --nocapture         # contra Spotify / YouTube reales
```

### Limitaciones conocidas

- La página embed de Spotify expone como máximo **100 pistas** por playlist.
- Algunas pistas solo existen en YouTube como subidas de terceros; se marcan con baja confianza.
