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

/// Qué se guarda/abre: título del diálogo y filtro de extensiones (solo escritorio).
pub struct Kind {
    pub save_title: &'static str,
    pub open_title: &'static str,
    pub filter: &'static str,
    pub exts: &'static [&'static str],
}

pub const BACKUP: Kind = Kind {
    save_title: "Guardar respaldo de Muiska",
    open_title: "Abrir respaldo de Muiska",
    filter: "Respaldo de Muiska",
    exts: &["json", "muiska"],
};

pub const THEME: Kind = Kind {
    save_title: "Exportar tema de Muiska",
    open_title: "Importar tema de Muiska",
    filter: "Tema de Muiska",
    exts: &["muiska-tema", "json"],
};

pub async fn save(window: &tauri::WebviewWindow, name: &str, content: String) -> AppResult<Option<String>> {
    save_as(window, &BACKUP, name, content).await
}

pub async fn open(window: &tauri::WebviewWindow) -> AppResult<Option<String>> {
    open_as(window, &BACKUP).await
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub async fn save_as(window: &tauri::WebviewWindow, kind: &Kind, name: &str, content: String) -> AppResult<Option<String>> {
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_parent(window)
        .set_title(kind.save_title)
        .set_file_name(name)
        .add_filter(kind.filter, &kind.exts[..1])
        .save_file()
        .await
    else {
        return Ok(None);
    };
    let path = file.path().to_path_buf();
    tokio::fs::write(&path, content).await.map_err(|e| AppError::Other(format!("No se pudo guardar: {e}")))?;
    Ok(Some(path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub async fn open_as(window: &tauri::WebviewWindow, kind: &Kind) -> AppResult<Option<String>> {
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_parent(window)
        .set_title(kind.open_title)
        .add_filter(kind.filter, kind.exts)
        .pick_file()
        .await
    else {
        return Ok(None);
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
    use super::civil_from_days;

    #[test]
    fn converts_days_to_dates() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(20_000), (2024, 10, 4));
        assert_eq!(civil_from_days(11_016), (2000, 2, 29));
    }
}
