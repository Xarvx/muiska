//! Actualización automática de yt-dlp.
//!
//! YouTube cambia a menudo y una versión vieja de yt-dlp deja de resolver audio. La copia
//! que trae la app (junto al ejecutable) puede estar en una carpeta de solo lectura, así que
//! las actualizaciones se instalan en los datos de la app:
//!
//! ```text
//! $APPDATA/studio.kxtudios.muiska/yt-dlp/
//!     current          ← versión activa ("2025.12.08")
//!     last-check       ← marca de tiempo de la última comprobación
//!     2025.12.08/      ← yt-dlp(.exe) + _internal/
//! ```
//!
//! Cada versión va en su carpeta: en Windows no se puede sobrescribir un .exe en uso, así
//! que se instala al lado y se cambia el puntero. Las carpetas viejas se borran al arrancar.
//! Todo lo descargado se verifica con el `SHA2-256SUMS` publicado en la misma release.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::error::{AppError, AppResult};
use crate::ytdlp::{YtDlp, version_of};

const REPO: &str = "https://github.com/yt-dlp/yt-dlp";
/// Comprobación automática como mucho una vez al día.
const CHECK_EVERY_SECS: i64 = 24 * 3600;
const EXE: &str = if cfg!(windows) { "yt-dlp.exe" } else { "yt-dlp" };

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub version: Option<String>,
    /// "managed" (actualizada por la app), "bundled" (la que trae el instalador) o "missing".
    pub source: &'static str,
    pub last_check: Option<i64>,
    pub supported: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub previous: Option<String>,
    pub latest: String,
    pub updated: bool,
}

/// Paquete de la release para esta plataforma. Siempre la variante carpeta («onedir»): la de un
/// solo archivo se descomprime entera (~100 MB) cada vez que arranca, o sea, con cada canción.
fn asset() -> Option<&'static str> {
    if cfg!(all(windows, target_arch = "x86_64")) {
        Some("yt-dlp_win.zip")
    } else if cfg!(all(windows, target_arch = "aarch64")) {
        Some("yt-dlp_win_arm64.zip")
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Some("yt-dlp_linux.zip")
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        Some("yt-dlp_linux_aarch64.zip")
    } else if cfg!(target_os = "macos") {
        Some("yt-dlp_macos.zip")
    } else {
        None
    }
}

fn valid_tag(tag: &str) -> bool {
    !tag.is_empty() && tag.len() <= 32 && tag.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
}

/// Binario de la versión activa gestionada, si existe.
pub fn managed_binary(root: &Path) -> Option<PathBuf> {
    let tag = std::fs::read_to_string(root.join("current")).ok()?;
    let tag = tag.trim();
    if !valid_tag(tag) {
        return None;
    }
    let bin = root.join(tag).join(EXE);
    bin.is_file().then_some(bin)
}

/// Limpieza al arrancar, en segundo plano: borrar una versión entera (cientos de archivos) puede
/// tardar segundos en un disco lento.
pub async fn tidy(ytdlp: &YtDlp) {
    let Some(root) = ytdlp.managed_root.clone() else { return };
    let _guard = ytdlp.updating.lock().await; // no a la vez que se instala otra
    let _ = tokio::task::spawn_blocking(move || cleanup(&root)).await;
}

/// Borra versiones gestionadas que ya no son la activa (y descargas a medias).
fn cleanup(root: &Path) {
    let current = std::fs::read_to_string(root.join("current")).unwrap_or_default();
    let current = current.trim();
    let Ok(entries) = std::fs::read_dir(root) else { return };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if e.path().is_dir() && name != current {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

fn last_check(root: &Path) -> Option<i64> {
    std::fs::read_to_string(root.join("last-check")).ok()?.trim().parse().ok()
}

pub async fn status(ytdlp: &YtDlp) -> Status {
    let bin = ytdlp.binary();
    let managed = ytdlp.managed_root.as_deref().is_some_and(|r| bin.starts_with(r));
    let version = ytdlp.version().await.ok();
    Status {
        source: if version.is_none() { "missing" } else if managed { "managed" } else { "bundled" },
        version,
        last_check: ytdlp.managed_root.as_deref().and_then(last_check),
        supported: asset().is_some() && ytdlp.managed_root.is_some(),
    }
}

/// Comprueba la última versión publicada y, si es más nueva, la instala y la activa.
/// Sin `force`, no hace nada si ya se comprobó en las últimas 24 h.
pub async fn update(http: &reqwest::Client, ytdlp: &YtDlp, force: bool) -> AppResult<Option<Outcome>> {
    let (Some(asset), Some(root)) = (asset(), ytdlp.managed_root.clone()) else {
        return Err(AppError::Unsupported("La actualización de yt-dlp no está disponible en esta plataforma.".into()));
    };
    let _guard = ytdlp.updating.lock().await;
    let now = crate::db::now();
    if !force && last_check(&root).is_some_and(|t| now - t < CHECK_EVERY_SECS) {
        return Ok(None);
    }
    std::fs::create_dir_all(&root)?;

    let previous = ytdlp.version().await.ok();
    let latest = latest_tag(http).await?;
    let mark = || std::fs::write(root.join("last-check"), now.to_string());
    if previous.as_deref().is_some_and(|p| p >= latest.as_str()) {
        mark()?;
        return Ok(Some(Outcome { previous, latest, updated: false }));
    }

    // Descarga y verificación.
    let sums = get(http, &format!("{REPO}/releases/download/{latest}/SHA2-256SUMS")).await?;
    let sums = String::from_utf8_lossy(&sums);
    let expected = sums
        .lines()
        .find_map(|l| {
            let (hash, name) = l.split_once(char::is_whitespace)?;
            (name.trim().trim_start_matches('*') == asset).then(|| hash.trim().to_ascii_lowercase())
        })
        .ok_or_else(|| AppError::YouTube(format!("{asset} no aparece en SHA2-256SUMS de {latest}")))?;
    let bytes = get(http, &format!("{REPO}/releases/download/{latest}/{asset}")).await?;
    let actual: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
    if actual != expected {
        return Err(AppError::YouTube(format!("la descarga de yt-dlp {latest} no coincide con su SHA-256")));
    }

    // Instalación en una carpeta temporal y luego renombrado (nunca queda a medias).
    let tmp = root.join(format!("{latest}.tmp"));
    let dest = root.join(&latest);
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp)?;
    let into = tmp.clone();
    tokio::task::spawn_blocking(move || unpack(&bytes, &into))
        .await
        .map_err(|e| AppError::Other(format!("error interno: {e}")))??;
    // Que arranque y diga la versión esperada antes de activarla.
    let got = version_of(&tmp.join(EXE)).await?;
    if got != latest {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(AppError::YouTube(format!("yt-dlp descargado dice ser {got}, se esperaba {latest}")));
    }
    let _ = std::fs::remove_dir_all(&dest);
    // Un antivirus puede tener abierto lo recién descomprimido.
    crate::db::insist(|| std::fs::rename(&tmp, &dest)).await?;
    let pointer = root.join("current.tmp");
    std::fs::write(&pointer, &latest)?;
    crate::db::insist(|| std::fs::rename(&pointer, root.join("current"))).await?;
    ytdlp.set_binary(dest.join(EXE));
    mark()?;
    crate::applog!("[yt-dlp] actualizado {} → {latest}", previous.as_deref().unwrap_or("?"));
    Ok(Some(Outcome { previous, latest, updated: true }))
}

async fn latest_tag(http: &reqwest::Client) -> AppResult<String> {
    #[derive(serde::Deserialize)]
    struct Release {
        tag_name: String,
    }
    let r: Release = http
        .get("https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest")
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .header(reqwest::header::USER_AGENT, "muiska")
        .timeout(Duration::from_secs(20))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    if !valid_tag(&r.tag_name) {
        return Err(AppError::YouTube(format!("etiqueta de release inesperada: {}", r.tag_name)));
    }
    Ok(r.tag_name)
}

async fn get(http: &reqwest::Client, url: &str) -> AppResult<Vec<u8>> {
    Ok(http
        .get(url)
        .header(reqwest::header::USER_AGENT, "muiska")
        .timeout(Duration::from_secs(300))
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?
        .to_vec())
}

/// Descomprime el paquete en `into` y deja el programa con el nombre que busca la app.
#[cfg(desktop)]
fn unpack(package: &[u8], into: &Path) -> AppResult<()> {
    let bad = |e: zip::result::ZipError| AppError::Other(format!("no se pudo descomprimir yt-dlp: {e}"));
    zip::ZipArchive::new(std::io::Cursor::new(package)).map_err(bad)?.extract(into).map_err(bad)?;
    let exe = into.join(EXE);
    if !exe.exists() {
        // Fuera de Windows se llama como el paquete: `yt-dlp_linux`, `yt-dlp_macos`…
        let program = |p: &PathBuf| p.is_file() && p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("yt-dlp"));
        if let Some(p) = std::fs::read_dir(into)?.flatten().map(|e| e.path()).find(program) {
            std::fs::rename(p, &exe)?;
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}

/// En móvil no hay yt-dlp ([`asset`] no devuelve nada).
#[cfg(mobile)]
fn unpack(_: &[u8], _: &Path) -> AppResult<()> {
    Err(AppError::Unsupported("yt-dlp no está disponible en móvil.".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unpacks_the_folder_variant() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!("muiska-ytdlp-zip-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // Como el de Linux: el programa no se llama igual que el que busca la app.
        let mut z = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default();
        z.start_file("_internal/lib/base.txt", opts).unwrap();
        z.write_all(&b"biblioteca ".repeat(500)).unwrap();
        z.start_file("yt-dlp_linux", opts).unwrap();
        z.write_all(b"programa").unwrap();
        let package = z.finish().unwrap().into_inner();

        unpack(&package, &dir).unwrap();
        assert_eq!(std::fs::read(dir.join(EXE)).unwrap(), b"programa");
        assert_eq!(std::fs::read(dir.join("_internal").join("lib").join("base.txt")).unwrap().len(), 5500);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(dir.join(EXE)).unwrap().permissions().mode() & 0o777, 0o755);
        }
        assert!(unpack(b"esto no es un zip", &dir).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn managed_pointer_and_cleanup() {
        let root = std::env::temp_dir().join(format!("muiska-ytdlp-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("2025.01.01")).unwrap();
        std::fs::create_dir_all(root.join("2025.02.02")).unwrap();
        std::fs::create_dir_all(root.join("2025.03.03.tmp")).unwrap();
        std::fs::write(root.join("2025.02.02").join(EXE), b"x").unwrap();
        assert_eq!(managed_binary(&root), None, "sin puntero no hay copia gestionada");

        std::fs::write(root.join("current"), "2025.02.02\n").unwrap();
        assert_eq!(managed_binary(&root), Some(root.join("2025.02.02").join(EXE)));

        cleanup(&root);
        let mut left: Vec<_> = std::fs::read_dir(&root).unwrap().flatten().map(|e| e.file_name()).collect();
        left.sort();
        assert_eq!(left, vec!["2025.02.02", "current"]);

        std::fs::write(root.join("current"), "../escape").unwrap();
        assert_eq!(managed_binary(&root), None);
        std::fs::remove_dir_all(&root).unwrap();
    }
}
