//! Descargas para escuchar sin conexión (escritorio y Android, mismo código).
//!
//! El audio se baja por trozos con la misma lógica que el proxy de reproducción
//! (`audio_proxy::fetch_chunk`: reintentos y re-resolución con 403) a
//! `$APPDATA/…/downloads/<videoId>.<ext>`. Al reproducir, si hay archivo, se usa ese:
//! en escritorio lo sirve `stream://`, en Android ExoPlayer lo abre como `file://`.
//! Progreso: evento `download-progress`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::AsyncWriteExt;
use tokio::sync::Semaphore;

use crate::error::{AppError, AppResult};
use crate::{media, AppState};

const CHUNK: u64 = 2 * 1024 * 1024;
const PARALLEL: usize = 2;

static DIR: OnceLock<PathBuf> = OnceLock::new();

/// Carpeta de descargas (se fija al arrancar).
pub fn init(data_dir: &Path) {
    let d = data_dir.join("downloads");
    let _ = std::fs::create_dir_all(&d);
    // Restos de descargas cortadas a medias.
    if let Ok(rd) = std::fs::read_dir(&d) {
        for e in rd.flatten() {
            if e.path().extension().is_some_and(|x| x == "part") {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    let _ = DIR.set(d);
}

pub fn dir() -> Option<&'static Path> {
    DIR.get().map(PathBuf::as_path)
}

#[derive(Default)]
pub struct Jobs {
    active: Mutex<HashSet<String>>,
    /// Claves que el usuario canceló; cada descarga lo mira entre trozos.
    cancelled: Mutex<HashSet<String>>,
    gate: OnceLock<Semaphore>,
}

impl Jobs {
    fn gate(&self) -> &Semaphore {
        self.gate.get_or_init(|| Semaphore::new(PARALLEL))
    }

    fn is_cancelled(&self, key: &str) -> bool {
        self.cancelled.lock().unwrap().contains(key)
    }

    /// Cancela descargas en cola o en marcha; sin claves, todas. Devuelve cuántas.
    pub fn cancel(&self, keys: &[String]) -> usize {
        let active = self.active.lock().unwrap();
        let mut cancelled = self.cancelled.lock().unwrap();
        let mut n = 0;
        for k in active.iter().filter(|k| keys.is_empty() || keys.contains(k)) {
            if cancelled.insert(k.clone()) {
                n += 1;
            }
        }
        n
    }
}

/// Señal interna: el usuario canceló (no es un error que mostrar).
const CANCELLED: &str = "\u{0}cancelada";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    /// Pista de la biblioteca (id > 0): se empareja con YouTube si hace falta.
    pub track_id: Option<i64>,
    pub video_id: Option<String>,
    pub title: String,
    pub artists: String,
}

#[derive(Debug, Clone, Serialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Download {
    pub video_id: String,
    pub path: String,
    pub mime: Option<String>,
    pub codec: Option<String>,
    pub bitrate: Option<i64>,
    pub bytes: i64,
    pub title: Option<String>,
    pub artists: Option<String>,
    pub created_at: i64,
    /// De la pista de la biblioteca emparejada con este video, si la hay.
    #[sqlx(default)]
    pub track_id: Option<i64>,
    #[sqlx(default)]
    pub duration_ms: Option<i64>,
    #[sqlx(default)]
    pub cover_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress<'a> {
    /// Clave con la que la UI identifica la fila: `t:<trackId>` o `v:<videoId>`.
    key: &'a str,
    video_id: Option<&'a str>,
    state: &'a str,
    received: u64,
    total: Option<u64>,
    error: Option<String>,
}

fn key_of(it: &Item) -> String {
    match (it.track_id, &it.video_id) {
        (Some(id), _) if id > 0 => format!("t:{id}"),
        (_, Some(v)) => format!("v:{v}"),
        _ => String::new(),
    }
}

/// Encola descargas; vuelve enseguida. Cada una avisa con `download-progress`.
pub fn enqueue(app: &AppHandle, items: Vec<Item>) {
    for it in items {
        let key = key_of(&it);
        if key.is_empty() {
            continue;
        }
        {
            let state = app.state::<AppState>();
            let mut active = state.downloads.active.lock().unwrap();
            if !active.insert(key.clone()) {
                continue; // ya en marcha
            }
        }
        let _ = app.emit("download-progress", Progress { key: &key, video_id: it.video_id.as_deref(), state: "queued", received: 0, total: None, error: None });
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let state = app.state::<AppState>();
            let res = {
                let _permit = state.downloads.gate().acquire().await;
                if state.downloads.is_cancelled(&key) { Err(AppError::Other(CANCELLED.into())) } else { run(&app, &state, &key, &it).await }
            };
            state.downloads.active.lock().unwrap().remove(&key);
            state.downloads.cancelled.lock().unwrap().remove(&key);
            if matches!(&res, Err(AppError::Other(m)) if m == CANCELLED) {
                let _ = app.emit("download-progress", Progress { key: &key, video_id: it.video_id.as_deref(), state: "cancelled", received: 0, total: None, error: None });
            } else if let Err(e) = res {
                eprintln!("[descargas] {}: {e}", it.title);
                let _ = app.emit(
                    "download-progress",
                    Progress { key: &key, video_id: it.video_id.as_deref(), state: "error", received: 0, total: None, error: Some(e.to_string()) },
                );
            }
        });
    }
}

async fn run(app: &AppHandle, state: &AppState, key: &str, it: &Item) -> AppResult<()> {
    let dir = dir().ok_or_else(|| AppError::Other("carpeta de descargas no disponible".into()))?;
    let video_id = match (&it.video_id, it.track_id) {
        (Some(v), _) => v.clone(),
        (None, Some(id)) if id > 0 => media::ensure_match(state, id).await?.video_id,
        _ => return Err(AppError::Other("pista sin identificador".into())),
    };
    if local(&state.db, &video_id).await?.is_some() {
        let _ = app.emit("download-progress", Progress { key, video_id: Some(&video_id), state: "done", received: 0, total: None, error: None });
        return Ok(());
    }
    let (stream, _) = media::ensure_stream(state, &video_id, false).await?;
    let ext = ext_for(stream.mime.as_deref());
    let file_name = format!("{video_id}.{ext}");
    let part = dir.join(format!("{file_name}.part"));
    let mut f = tokio::fs::File::create(&part).await?;

    let mut pos: u64 = 0;
    let mut total: Option<u64> = stream.content_length.filter(|l| *l > 0).map(|l| l as u64);
    let mut mime = stream.mime.clone();
    let mut last_emit = std::time::Instant::now() - std::time::Duration::from_secs(1);
    loop {
        if total.is_some_and(|t| pos >= t) {
            break;
        }
        if state.downloads.is_cancelled(key) {
            drop(f);
            let _ = tokio::fs::remove_file(&part).await;
            return Err(AppError::Other(CANCELLED.into()));
        }
        // `fetch_chunk` ya reintenta; además, ante una racha de 403 se espera y se vuelve a probar.
        let mut tries = 0;
        let got = loop {
            match crate::audio_proxy::fetch_chunk(state, &video_id, pos, pos + CHUNK - 1).await {
                Err(AppError::YouTube(_)) if tries < 2 => {
                    tries += 1;
                    tokio::time::sleep(std::time::Duration::from_secs(2 * tries)).await;
                }
                r => break r,
            }
        };
        let chunk = match got {
            Ok(c) => c,
            Err(e) => {
                drop(f);
                let _ = tokio::fs::remove_file(&part).await;
                return Err(e);
            }
        };
        if chunk.body.is_empty() {
            break;
        }
        if total.is_none() {
            total = chunk.total.filter(|t| *t > 0).map(|t| t as u64);
        }
        if mime.is_none() && !chunk.mime.is_empty() {
            mime = Some(chunk.mime.clone());
        }
        f.write_all(&chunk.body).await?;
        pos += chunk.body.len() as u64;
        if last_emit.elapsed().as_millis() > 250 {
            last_emit = std::time::Instant::now();
            let _ = app.emit("download-progress", Progress { key, video_id: Some(&video_id), state: "downloading", received: pos, total, error: None });
        }
        // Sin longitud conocida, un trozo corto es el último.
        if total.is_none() && (chunk.body.len() as u64) < CHUNK {
            break;
        }
    }
    f.flush().await?;
    drop(f);
    if pos == 0 {
        let _ = tokio::fs::remove_file(&part).await;
        return Err(AppError::YouTube("el audio llegó vacío".into()));
    }
    tokio::fs::rename(&part, dir.join(&file_name)).await?;
    sqlx::query(
        "INSERT INTO downloads (video_id, path, mime, codec, bitrate, bytes, title, artists, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT (video_id) DO UPDATE SET path = excluded.path, mime = excluded.mime, codec = excluded.codec,
             bitrate = excluded.bitrate, bytes = excluded.bytes, created_at = excluded.created_at",
    )
    .bind(&video_id)
    .bind(&file_name)
    .bind(&mime)
    .bind(&stream.codec)
    .bind(stream.bitrate)
    .bind(pos as i64)
    .bind(&it.title)
    .bind(&it.artists)
    .bind(crate::db::now())
    .execute(&state.db)
    .await?;
    let _ = app.emit("download-progress", Progress { key, video_id: Some(&video_id), state: "done", received: pos, total: Some(pos), error: None });
    Ok(())
}

fn ext_for(mime: Option<&str>) -> &'static str {
    match mime.unwrap_or("") {
        m if m.contains("mp4") || m.contains("m4a") => "m4a",
        m if m.contains("mpeg") => "mp3",
        _ => "webm",
    }
}

/// Descarga existente (y cuyo archivo sigue en disco) con su ruta absoluta.
pub async fn local(pool: &SqlitePool, video_id: &str) -> AppResult<Option<(Download, PathBuf)>> {
    let Some(dir) = dir() else { return Ok(None) };
    let row: Option<Download> = sqlx::query_as("SELECT * FROM downloads WHERE video_id = ?1").bind(video_id).fetch_optional(pool).await?;
    let Some(row) = row else { return Ok(None) };
    let path = dir.join(&row.path);
    if tokio::fs::metadata(&path).await.is_ok() {
        Ok(Some((row, path)))
    } else {
        // Alguien borró el archivo: la fila ya no vale.
        sqlx::query("DELETE FROM downloads WHERE video_id = ?1").bind(video_id).execute(pool).await?;
        Ok(None)
    }
}

pub async fn list(pool: &SqlitePool) -> AppResult<Vec<Download>> {
    Ok(sqlx::query_as(
        "SELECT d.*, t.id AS track_id, COALESCE(NULLIF(t.duration_ms, 0), m.duration_ms) AS duration_ms, t.cover_url
         FROM downloads d
         LEFT JOIN yt_matches m ON m.track_id = (SELECT track_id FROM yt_matches WHERE video_id = d.video_id LIMIT 1)
         LEFT JOIN tracks t ON t.id = m.track_id
         ORDER BY d.created_at DESC",
    )
    .fetch_all(pool)
    .await?)
}

/// Borra descargas (archivo y fila). Lista vacía = todas.
pub async fn remove(pool: &SqlitePool, video_ids: &[String]) -> AppResult<usize> {
    let rows: Vec<Download> = if video_ids.is_empty() {
        list(pool).await?
    } else {
        let mut v = Vec::new();
        for id in video_ids {
            if let Some(r) = sqlx::query_as::<_, Download>("SELECT * FROM downloads WHERE video_id = ?1").bind(id).fetch_optional(pool).await? {
                v.push(r);
            }
        }
        v
    };
    if let Some(dir) = dir() {
        for r in &rows {
            // Solo nombres planos dentro de la carpeta de descargas.
            if !r.path.contains(['/', '\\']) && !r.path.contains("..") {
                let _ = tokio::fs::remove_file(dir.join(&r.path)).await;
            }
        }
    }
    for r in &rows {
        sqlx::query("DELETE FROM downloads WHERE video_id = ?1").bind(&r.video_id).execute(pool).await?;
    }
    Ok(rows.len())
}

#[cfg(test)]
mod tests {
    use super::ext_for;

    #[test]
    fn picks_extension_from_mime() {
        assert_eq!(ext_for(Some("audio/webm; codecs=\"opus\"")), "webm");
        assert_eq!(ext_for(Some("audio/mp4")), "m4a");
        assert_eq!(ext_for(None), "webm");
    }
}
