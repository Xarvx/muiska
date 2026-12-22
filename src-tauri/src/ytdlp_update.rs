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
//!     2025.12.08/      ← yt-dlp.exe + _internal/ (Windows) o el binario único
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

/// Recurso de la release para esta plataforma y si es un zip (variante "onedir").
fn asset() -> Option<(&'static str, bool)> {
    if cfg!(all(windows, target_arch = "x86_64")) {
        Some(("yt-dlp_win.zip", true))
    } else if cfg!(all(windows, target_arch = "aarch64")) {
        Some(("yt-dlp_win_arm64.zip", true))
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Some(("yt-dlp_linux", false))
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        Some(("yt-dlp_linux_aarch64", false))
    } else if cfg!(target_os = "macos") {
        Some(("yt-dlp_macos", false))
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

/// Borra versiones gestionadas que ya no son la activa (y descargas a medias).
/// Llamar al arrancar, antes de que nada ejecute yt-dlp.
pub fn cleanup(root: &Path) {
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
    let (Some((asset, is_zip)), Some(root)) = (asset(), ytdlp.managed_root.clone()) else {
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
    if is_zip {
        let zip = tmp.join(asset);
        std::fs::write(&zip, &bytes)?;
        extract_zip(&zip, &tmp).await?;
        std::fs::remove_file(&zip)?;
    } else {
        let bin = tmp.join(EXE);
        std::fs::write(&bin, &bytes)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755))?;
        }
    }
    // Que arranque y diga la versión esperada antes de activarla.
    let got = version_of(&tmp.join(EXE)).await?;
    if got != latest {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(AppError::YouTube(format!("yt-dlp descargado dice ser {got}, se esperaba {latest}")));
    }
    let _ = std::fs::remove_dir_all(&dest);
    std::fs::rename(&tmp, &dest)?;
    let pointer = root.join("current.tmp");
    std::fs::write(&pointer, &latest)?;
    std::fs::rename(&pointer, root.join("current"))?;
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

/// bsdtar (incluido en Windows 10+) sabe leer zip.
async fn extract_zip(zip: &Path, into: &Path) -> AppResult<()> {
    let tar = if cfg!(windows) {
        PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into())).join("System32").join("tar.exe")
    } else {
        PathBuf::from("tar")
    };
    let mut cmd = tokio::process::Command::new(tar);
    cmd.arg("-xf").arg(zip).arg("-C").arg(into).stdin(std::process::Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }
    let out = cmd.output().await?;
    if !out.status.success() {
        return Err(AppError::Other(format!("no se pudo descomprimir yt-dlp: {}", String::from_utf8_lossy(&out.stderr).trim())));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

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
