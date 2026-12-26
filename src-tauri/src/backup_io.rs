//! Guardar/abrir el archivo de respaldo con el diálogo del sistema.
//!
//! - Escritorio: `rfd` (Windows nativo; Linux por el portal XDG, sin GTK).
//! - Android: selector de documentos del sistema desde `MuiskaPlugin.kt`
//!   (`saveDocument` / `openDocument`), que lee y escribe el contenido por su URI.
//!
//! El frontend no recibe acceso al sistema de archivos: solo estos dos comandos.

use crate::error::{AppError, AppResult};

/// Tope al abrir: un respaldo enorme de verdad ronda unas decenas de MB.
const MAX_BYTES: u64 = 64 * 1024 * 1024;

/// Fecha local aproximada (UTC) `AAAA-MM-DD` para el nombre del archivo.
pub fn today() -> String {
    let days = crate::db::now().div_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}")
}

/// Días desde 1970-01-01 → fecha civil (algoritmo de H. Hinnant).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = yoe + era * 400 + i64::from(m <= 2);
    (y, m, d)
}

/// Extensiones que se guardan (la primera) y se abren (todas); solo escritorio. Los diálogos van sin
/// título: el sistema pone el suyo, en su idioma.
type Kind = [&'static str];
pub const BACKUP: &Kind = &["json", "muiska"];
pub const THEME: &Kind = &["muiska-tema", "json"];

pub async fn save(window: &tauri::WebviewWindow, name: &str, content: String) -> AppResult<Option<String>> {
    save_as(window, BACKUP, name, content).await
}

pub async fn open(window: &tauri::WebviewWindow) -> AppResult<Option<String>> {
    open_as(window, BACKUP).await
}

/// En Linux el diálogo lo pone el escritorio (portal) o zenity. Sin ninguno de los dos, `rfd`
/// responde como si el usuario hubiera cancelado: hay que decirlo.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn cancelled(opened: std::time::Instant) -> AppResult<Option<String>> {
    let anywhere = |var: &str, usual: &str, file: &str| {
        let dirs = std::env::var(var).ok().filter(|v| !v.is_empty()).unwrap_or_else(|| usual.into());
        std::env::split_paths(&dirs).any(|d| d.join(file).is_file())
    };
    let has_dialogs = || {
        anywhere("PATH", "/usr/bin:/bin", "zenity")
            || anywhere("XDG_DATA_DIRS", "/usr/local/share:/usr/share", "dbus-1/services/org.freedesktop.portal.Desktop.service")
    };
    // Un portal sin selector de archivos (pasa en escritorios mínimos) falla al instante: nadie cancela tan rápido.
    if cfg!(target_os = "linux") && (opened.elapsed() < std::time::Duration::from_millis(250) || !has_dialogs()) {
        return Err(AppError::Other("No se pudo abrir el selector de archivos: instala xdg-desktop-portal o zenity".into()));
    }
    Ok(None)
}

/// Escribe al lado y cambia el nombre: si falla a medias, el archivo que había sigue entero.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn write_over(path: &std::path::Path, content: &str) -> std::io::Result<()> {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".tmp");
    let tmp = path.with_file_name(name);
    if tokio::fs::write(&tmp, content).await.is_ok() && tokio::fs::rename(&tmp, path).await.is_ok() {
        return Ok(());
    }
    let _ = tokio::fs::remove_file(&tmp).await;
    // Carpeta en la que solo se deja escribir ese archivo (portal de Linux, permisos raros).
    tokio::fs::write(path, content).await
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub async fn save_as(window: &tauri::WebviewWindow, kind: &Kind, name: &str, content: String) -> AppResult<Option<String>> {
    let opened = std::time::Instant::now();
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_parent(window)
        .set_file_name(name)
        .add_filter("Muiska", &kind[..1])
        .save_file()
        .await
    else {
        return cancelled(opened);
    };
    let path = file.path().to_path_buf();
    write_over(&path, &content).await.map_err(|e| AppError::Other(format!("No se pudo guardar: {e}")))?;
    Ok(Some(path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub async fn open_as(window: &tauri::WebviewWindow, kind: &Kind) -> AppResult<Option<String>> {
    let opened = std::time::Instant::now();
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_parent(window)
        .add_filter("Muiska", kind)
        .pick_file()
        .await
    else {
        return cancelled(opened);
    };
    let path = file.path().to_path_buf();
    let len = tokio::fs::metadata(&path).await.map(|m| m.len()).unwrap_or(0);
    if len > MAX_BYTES {
        return Err(AppError::Other("El archivo es demasiado grande".into()));
    }
    let text = tokio::fs::read_to_string(&path).await.map_err(|e| AppError::Other(format!("No se pudo leer: {e}")))?;
    Ok(Some(text))
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(serde::Deserialize)]
struct Picked {
    #[serde(default)]
    cancelled: bool,
    name: Option<String>,
    content: Option<String>,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub async fn save_as(_window: &tauri::WebviewWindow, _kind: &Kind, name: &str, content: String) -> AppResult<Option<String>> {
    let r: Picked = crate::native::call("saveDocument", serde_json::json!({ "name": name, "content": content })).await?;
    Ok(if r.cancelled { None } else { Some(r.name.unwrap_or_else(|| name.to_owned())) })
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub async fn open_as(_window: &tauri::WebviewWindow, _kind: &Kind) -> AppResult<Option<String>> {
    let r: Picked = crate::native::call("openDocument", serde_json::json!({ "maxBytes": MAX_BYTES })).await?;
    if r.cancelled {
        return Ok(None);
    }
    r.content.map(Some).ok_or_else(|| AppError::Other("No se pudo leer el archivo".into()))
}

#[cfg(test)]
mod tests {
    use super::{civil_from_days, write_over};

    #[tokio::test]
    async fn overwrites_without_leaving_leftovers() {
        let d = std::env::temp_dir().join(format!("muiska-backup-io-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join("respaldo.json");
        for text in ["uno", "dos"] {
            write_over(&f, text).await.unwrap();
            assert_eq!(std::fs::read_to_string(&f).unwrap(), text);
        }
        assert_eq!(std::fs::read_dir(&d).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn converts_days_to_dates() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(20_000), (2024, 10, 4));
        assert_eq!(civil_from_days(11_016), (2000, 2, 29));
    }
}
