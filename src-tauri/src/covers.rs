//! Relleno de carátulas en segundo plano.
//!
//! Las playlists de Spotify no traen carátula por pista. Para cada pista sin ella
//! se busca la coincidencia en YouTube Music (que ya hay que hacer para reproducirla)
//! y se guarda su carátula cuadrada. Así la lista se llena sola y, de paso, la
//! primera reproducción de cada pista se salta la búsqueda.

use std::collections::HashSet;
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::task::JoinSet;

use crate::AppState;
use crate::db;
use crate::error::{AppError, AppResult};
use crate::media;

/// Pistas procesadas a la vez (cada una hace una búsqueda a YouTube Music).
const PARALLEL: usize = 3;

#[derive(Default)]
pub struct Jobs {
    running: Mutex<HashSet<i64>>,
    /// Pistas sin coincidencia en esta sesión: no se reintentan al reabrir la lista.
    /// (Un corte de red no cuenta: se vuelve a intentar.)
    failed: Mutex<HashSet<i64>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub playlist_id: i64,
    pub done: usize,
    pub total: usize,
    pub finished: bool,
}

/// Lanza el relleno de `playlist_id` si no hay otro en marcha para esa playlist.
pub fn start(app: &AppHandle, playlist_id: i64) {
    let state = app.state::<AppState>();
    if !state.covers.running.lock().unwrap_or_else(|e| e.into_inner()).insert(playlist_id) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        run(&app, playlist_id).await;
        let state = app.state::<AppState>();
        state.covers.running.lock().unwrap_or_else(|e| e.into_inner()).remove(&playlist_id);
    });
}

async fn run(app: &AppHandle, playlist_id: i64) {
    let state = app.state::<AppState>();
    let Ok(ids) = db::tracks_without_cover(&state.db, playlist_id).await else { return };
    let skip = state.covers.failed.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let todo: Vec<i64> = ids.into_iter().filter(|id| !skip.contains(id)).collect();
    let total = todo.len();
    if total == 0 {
        return;
    }

    let mut done = 0;
    for chunk in todo.chunks(PARALLEL) {
        let mut set = JoinSet::new();
        for &id in chunk {
            let app = app.clone();
            set.spawn(async move {
                let state = app.state::<AppState>();
                (id, fill_one(&state, id).await)
            });
        }
        let mut offline = false;
        while let Some(r) = set.join_next().await {
            done += 1;
            match r {
                Ok((_, Err(AppError::Offline(_) | AppError::Http(_)))) => offline = true,
                Ok((id, Err(_))) => {
                    state.covers.failed.lock().unwrap_or_else(|e| e.into_inner()).insert(id);
                }
                _ => {}
            }
        }
        if offline {
            // Sin conexión no tiene sentido seguir con el resto.
            done = total;
            let _ = app.emit("covers-progress", Progress { playlist_id, done, total, finished: true });
            return;
        }
        let _ = app.emit("covers-progress", Progress { playlist_id, done, total, finished: done >= total });
    }
}

async fn fill_one(state: &AppState, track_id: i64) -> AppResult<()> {
    let m = media::ensure_match(state, track_id).await?;
    let url = m.cover_url.unwrap_or_else(|| format!("https://i.ytimg.com/vi/{}/mqdefault.jpg", m.video_id));
    db::set_track_cover_if_missing(&state.db, track_id, &url).await
}
