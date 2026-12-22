//! Actualizaciones de Muiska desde GitHub Releases, sin salir de la app.
//!
//! 1. `check` pregunta por la última release y elige el archivo de esta instalación.
//! 2. `install` lo descarga (evento `app-update-progress`), comprueba su firma y lo instala:
//!    - Windows: ejecuta el instalador en modo pasivo, que cierra Muiska y la vuelve a abrir.
//!    - Android: abre el instalador del sistema con el APK (el usuario confirma ahí).
//!
//! **Firma.** Cada archivo lleva al lado un `.sig` (minisign) hecho con la clave privada del
//! autor, que no está en el repositorio ni en GitHub. Aunque alguien se hiciera con la cuenta y
//! cambiara una release, la app rechazaría un instalador sin esa firma. El nombre firmado
//! incluye la versión: tampoco vale presentar una versión vieja como nueva.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::AppState;
use crate::error::{AppError, AppResult};

const LATEST: &str = "https://api.github.com/repos/Xarvx/muiska/releases/latest";
const FILES: &str = "https://github.com/Xarvx/muiska/releases/download/";
const PAGE: &str = "https://github.com/Xarvx/muiska/releases/latest";
/// Clave pública de las releases (la privada firma en `scripts/sign-release.ps1`).
const PUBLIC_KEY: &str = include_str!("../update-key.pub");
const MAX_BYTES: u64 = 250 * 1024 * 1024;

/// Solo para probar el circuito completo contra un servidor local: se fija al compilar, así
/// que en las versiones publicadas no existe.
const TEST_API: Option<&str> = option_env!("MUISKA_UPDATE_API");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Nsis,
    Msi,
    Apk,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    pub version: String,
    pub current: String,
    pub notes: String,
    pub date: Option<String>,
    pub size: u64,
    /// `false`: hay versión nueva pero hay que bajarla a mano (Linux, copias sin instalador).
    pub can_install: bool,
}

#[derive(Debug, Clone)]
struct Found {
    update: Update,
    kind: Kind,
    name: String,
    url: String,
    sig_url: String,
}

#[derive(Default)]
pub struct Updates {
    found: Mutex<Option<Found>>,
    busy: tokio::sync::Mutex<()>,
}

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    #[serde(default)]
    body: Option<String>,
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    #[serde(default)]
    size: u64,
    browser_download_url: String,
}

#[derive(Clone, Serialize)]
struct Progress {
    received: u64,
    total: u64,
}

/// `restarting`: Windows, la app se cierra ya. `prompted`: Android muestra su instalador.
/// `permission`: Android necesita que el usuario permita instalar desde Muiska.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Started {
    pub state: String,
}

/// «v1.2.3» → (1, 2, 3). Las versiones de prueba (`-beta`) no se ofrecen.
fn parse_version(v: &str) -> Option<(u32, u32, u32)> {
    let mut it = v.trim().trim_start_matches('v').split('.');
    let out = (it.next()?.parse().ok()?, it.next()?.parse().ok()?, it.next()?.parse().ok()?);
    it.next().is_none().then_some(out)
}

/// Cómo está instalada esta copia (y por tanto con qué se actualiza).
fn installed_as() -> Option<Kind> {
    if cfg!(all(target_os = "android", target_arch = "aarch64")) {
        return Some(Kind::Apk);
    }
    if !cfg!(all(windows, target_arch = "x86_64")) {
        return None;
    }
    let dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    if dir.join("uninstall.exe").is_file() {
        return Some(Kind::Nsis);
    }
    let program_files = std::env::var_os("ProgramFiles").map(PathBuf::from)?;
    dir.starts_with(program_files).then_some(Kind::Msi)
}

fn asset_name(kind: Kind, v: &str) -> String {
    match kind {
        Kind::Nsis => format!("Muiska_{v}_x64-setup.exe"),
        Kind::Msi => format!("Muiska_{v}_x64_en-US.msi"),
        Kind::Apk => format!("muiska-{v}-arm64.apk"),
    }
}

/// La release como actualización de `current`, si es más nueva.
fn pick(r: Release, current: &str, kind: Option<Kind>, files: &str) -> Option<(Update, Option<Found>)> {
    let version = r.tag_name.trim_start_matches('v').to_owned();
    if parse_version(&version)? <= parse_version(current)? {
        return None;
    }
    let mut update =
        Update { version: version.clone(), current: current.to_owned(), notes: r.body.unwrap_or_default(), date: r.published_at, size: 0, can_install: false };
    let found = kind.and_then(|kind| {
        let name = asset_name(kind, &version);
        let find = |n: &str| r.assets.iter().find(|a| a.name == n && a.browser_download_url.starts_with(files));
        let file = find(&name)?;
        let sig = find(&format!("{name}.sig"))?;
        update.size = file.size;
        update.can_install = true;
        Some(Found { update: update.clone(), kind, url: file.browser_download_url.clone(), sig_url: sig.browser_download_url.clone(), name })
    });
    Some((update, found))
}

/// ¿Hay una versión más nueva publicada?
pub async fn check(app: &AppHandle) -> AppResult<Option<Update>> {
    let state = app.state::<AppState>();
    let res = state
        .http
        .get(TEST_API.unwrap_or(LATEST))
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .header(reqwest::header::USER_AGENT, "muiska")
        .send()
        .await?;
    if res.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None); // sin releases publicadas
    }
    let release: Release = res.error_for_status()?.json().await?;
    let current = app.package_info().version.to_string();
    let picked = pick(release, &current, installed_as(), if TEST_API.is_some() { "http" } else { FILES });
    let mut slot = state.updates.found.lock().unwrap_or_else(|e| e.into_inner());
    let Some((update, found)) = picked else {
        *slot = None;
        return Ok(None);
    };
    *slot = found;
    Ok(Some(update))
}

/// Descarga, comprueba e instala la versión que encontró `check`.
pub async fn install(app: &AppHandle) -> AppResult<Started> {
    let state = app.state::<AppState>();
    let Ok(_busy) = state.updates.busy.try_lock() else {
        return Err(AppError::Other("La actualización ya está en marcha".into()));
    };
    let found = state.updates.found.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let found = found.ok_or_else(|| AppError::Other("No hay ninguna actualización lista".into()))?;

    let dir = dir(app)?;
    tokio::fs::create_dir_all(&dir).await?;
    let file = dir.join(&found.name);
    let sig = String::from_utf8_lossy(&get(&state.http, &found.sig_url, 64 * 1024, |_| {}).await?).into_owned();

    // Si ya se bajó antes (p. ej. faltaba el permiso de Android), se aprovecha.
    let ready = match tokio::fs::read(&file).await {
        Ok(bytes) => verify(&bytes, &sig, &found.name).is_ok(),
        Err(_) => false,
    };
    if !ready {
        let total = found.update.size;
        let mut last = 0u64;
        let bytes = get(&state.http, &found.url, MAX_BYTES, |received| {
            if received - last >= 128 * 1024 || received == total {
                last = received;
                let _ = app.emit("app-update-progress", Progress { received, total });
            }
        })
        .await?;
        verify(&bytes, &sig, &found.name)?;
        let tmp = file.with_extension("part");
        tokio::fs::write(&tmp, &bytes).await?;
        tokio::fs::rename(&tmp, &file).await?;
    }
    crate::applog!("[actualización] {} → {} lista", found.update.current, found.update.version);
    launch(app, found.kind, &file).await
}

fn dir(app: &AppHandle) -> AppResult<PathBuf> {
    Ok(app.path().app_cache_dir().map_err(|e| AppError::Other(e.to_string()))?.join("updates"))
}

/// Al arrancar: el instalador de la versión que ya está puesta sobra.
pub fn cleanup(app: &AppHandle) {
    let current = parse_version(&app.package_info().version.to_string());
    let Ok(rd) = dir(app).and_then(|d| Ok(std::fs::read_dir(d)?)) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let version = name.split(['_', '-']).find_map(parse_version);
        if version <= current {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// Descarga con tope de tamaño. Sin límite de tiempo total (redes lentas); un corte lo
/// detecta el tope de lectura del cliente.
async fn get(http: &reqwest::Client, url: &str, max: u64, mut progress: impl FnMut(u64)) -> AppResult<Vec<u8>> {
    let mut res = http
        .get(url)
        .header(reqwest::header::USER_AGENT, "muiska")
        .timeout(Duration::from_secs(3600))
        .send()
        .await?
        .error_for_status()?;
    let mut out = Vec::with_capacity(res.content_length().unwrap_or(0).min(max) as usize);
    while let Some(chunk) = res.chunk().await? {
        if (out.len() + chunk.len()) as u64 > max {
            return Err(AppError::Other("La actualización es más grande de lo esperado".into()));
        }
        out.extend_from_slice(&chunk);
        progress(out.len() as u64);
    }
    Ok(out)
}

/// Comprueba que `bytes` lo firmó la clave de Muiska y que la firma es para el archivo `name`.
fn verify(bytes: &[u8], sig: &str, name: &str) -> AppResult<()> {
    verify_with(PUBLIC_KEY, bytes, sig, name)
}

fn verify_with(key: &str, bytes: &[u8], sig: &str, name: &str) -> AppResult<()> {
    let bad = |why: &str| AppError::Other(format!("La actualización no es de confianza ({why}); no se instaló"));
    let key = minisign_verify::PublicKey::decode(&unwrap_base64(key).ok_or_else(|| bad("clave"))?).map_err(|_| bad("clave"))?;
    let sig = minisign_verify::Signature::decode(&unwrap_base64(sig).ok_or_else(|| bad("firma ilegible"))?).map_err(|_| bad("firma ilegible"))?;
    key.verify(bytes, &sig, false).map_err(|_| bad("la firma no coincide"))?;
    // El comentario va firmado: «timestamp:…	file:<nombre>».
    let signed_name = sig.trusted_comment().split('\t').find_map(|p| p.strip_prefix("file:"));
    if signed_name != Some(name) {
        return Err(bad("la firma es de otro archivo"));
    }
    Ok(())
}

/// `tauri signer` guarda clave y firmas de minisign dentro de base64.
fn unwrap_base64(s: &str) -> Option<String> {
    use base64::Engine;
    String::from_utf8(base64::engine::general_purpose::STANDARD.decode(s.trim()).ok()?).ok()
}

#[cfg(windows)]
async fn launch(app: &AppHandle, kind: Kind, file: &Path) -> AppResult<Started> {
    use std::os::windows::process::CommandExt;
    let state = app.state::<AppState>();
    // El instalador reemplaza yt-dlp.exe: que no quede ninguno en marcha.
    let idle = state.ytdlp.drain(Duration::from_secs(12)).await;
    let mut cmd = match kind {
        Kind::Msi => {
            let mut c = std::process::Command::new("msiexec.exe");
            c.arg("/i").arg(file).args(["/passive", "/norestart", "AUTOLAUNCHAPP=True"]);
            c
        }
        _ => {
            // Los mismos argumentos que usa el actualizador de Tauri: pasivo y reabrir al acabar.
            let mut c = std::process::Command::new(file);
            c.args(["/P", "/R", "/UPDATE"]);
            c
        }
    };
    cmd.creation_flags(0x0000_0008); // DETACHED_PROCESS: sobrevive al cierre de la app
    cmd.spawn()?;
    state.db.close().await;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(400)).await; // que la respuesta llegue a la UI
        app.exit(0);
    });
    drop(idle);
    Ok(Started { state: "restarting".into() })
}

#[cfg(target_os = "android")]
async fn launch(_app: &AppHandle, _kind: Kind, file: &Path) -> AppResult<Started> {
    crate::native::call("installApk", serde_json::json!({ "path": file.to_string_lossy() })).await
}

#[cfg(not(any(windows, target_os = "android")))]
async fn launch(_app: &AppHandle, _kind: Kind, _file: &Path) -> AppResult<Started> {
    Err(AppError::Unsupported("Descarga la versión nueva desde la página de Muiska.".into()))
}

/// Abre la página de descargas en el navegador.
pub async fn open_page() -> AppResult<()> {
    #[cfg(target_os = "android")]
    crate::native::call::<serde_json::Value>("openUrl", serde_json::json!({ "url": PAGE })).await?;
    #[cfg(windows)]
    std::process::Command::new("explorer").arg(PAGE).spawn()?;
    #[cfg(target_os = "macos")]
    std::process::Command::new("open").arg(PAGE).spawn()?;
    #[cfg(all(unix, not(target_os = "android"), not(target_os = "macos")))]
    std::process::Command::new("xdg-open").arg(PAGE).spawn()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(tag: &str, names: &[&str]) -> Release {
        Release {
            tag_name: tag.into(),
            body: Some("notas".into()),
            published_at: None,
            assets: names.iter().map(|n| Asset { name: (*n).into(), size: 10, browser_download_url: format!("{FILES}{tag}/{n}") }).collect(),
        }
    }

    #[test]
    fn versions() {
        assert_eq!(parse_version("v0.10.2"), Some((0, 10, 2)));
        assert!(parse_version("0.10.0") > parse_version("0.9.9"));
        assert_eq!(parse_version("1.0.0-beta"), None);
        assert_eq!(parse_version("1.0"), None);
    }

    #[test]
    fn offers_only_newer_and_signed_files() {
        let all = ["Muiska_0.5.0_x64-setup.exe", "Muiska_0.5.0_x64-setup.exe.sig", "muiska-0.5.0-arm64.apk"];
        assert!(pick(release("v0.4.0", &all), "0.4.0", Some(Kind::Nsis), FILES).is_none());
        assert!(pick(release("v0.3.9", &all), "0.4.0", Some(Kind::Nsis), FILES).is_none());
        let (u, f) = pick(release("v0.5.0", &all), "0.4.0", Some(Kind::Nsis), FILES).unwrap();
        assert!(u.can_install && f.unwrap().name == all[0]);
        // Sin firma al lado se avisa, pero no se instala sola.
        let (u, f) = pick(release("v0.5.0", &all), "0.4.0", Some(Kind::Apk), FILES).unwrap();
        assert!(!u.can_install && f.is_none());
        // Un archivo alojado fuera del repositorio no cuenta.
        assert!(!pick(release("v0.5.0", &all), "0.4.0", Some(Kind::Nsis), "https://otro/").unwrap().0.can_install);
    }

    #[test]
    fn real_signature() {
        let data = include_bytes!("../tests/fixtures/update-sample.txt");
        let sig = include_str!("../tests/fixtures/update-sample.txt.sig");
        verify(data, sig, "update-sample.txt").unwrap();
        assert!(verify(b"otra cosa", sig, "update-sample.txt").is_err(), "contenido cambiado");
        assert!(verify(data, sig, "Muiska_9.9.9_x64-setup.exe").is_err(), "firma de otro archivo");
        assert!(verify(data, "basura", "update-sample.txt").is_err());
    }
}
