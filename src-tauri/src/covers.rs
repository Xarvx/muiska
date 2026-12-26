//! Relleno de carátulas en segundo plano.
//!
//! Las playlists de Spotify no traen carátula por pista. Para cada pista sin ella
//! se busca la coincidencia en YouTube Music (que ya hay que hacer para reproducirla)
//! y se guarda su carátula cuadrada. Así la lista se llena sola y, de paso, la
//! primera reproducción de cada pista se salta la búsqueda.

use std::collections::HashSet;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::task::JoinSet;

use crate::AppState;
use crate::db;
use crate::error::{AppError, AppResult};
use crate::media;

/// Pistas procesadas a la vez (cada una hace una búsqueda a YouTube Music).
const PARALLEL: usize = 3;
/// Avisos a la interfaz como mucho cada tanto.
const TELL_EVERY: Duration = Duration::from_millis(700);

#[derive(Default)]
pub struct Jobs {
    running: Mutex<HashSet<i64>>,
    /// Pistas sin coincidencia en esta sesión: no se reintentan al reabrir la lista.
    /// (Un corte de red no cuenta: se vuelve a intentar.)
    failed: Mutex<HashSet<i64>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Found {
    id: i64,
    cover_url: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    playlist_id: i64,
    done: usize,
    total: usize,
    finished: bool,
    /// Carátulas encontradas desde el aviso anterior.
    found: Vec<Found>,
}

/// Lanza el relleno de `playlist_id` si no hay otro en marcha para esa playlist.
pub fn start(app: &AppHandle, playlist_id: i64) {
    let state = app.state::<AppState>();
    if !state.covers.running.lock().unwrap_or_else(|e| e.into_inner()).insert(playlist_id) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // En su propia tarea: aunque falle, la playlist no se queda marcada «en marcha».
        let job = app.clone();
        let _ = tauri::async_runtime::spawn(async move { run(&job, playlist_id).await }).await;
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
    let tell = |done, finished, found| {
        let _ = app.emit("covers-progress", Progress { playlist_id, done, total, finished, found });
    };

    let mut left = todo.into_iter();
    let mut set = JoinSet::new();
    let mut spawn = |set: &mut JoinSet<_>| {
        if let Some(id) = left.next() {
            let app = app.clone();
            set.spawn(async move { (id, crate::ytdlp::later(fill_one(&app.state::<AppState>(), id)).await) });
        }
    };
    (0..PARALLEL).for_each(|_| spawn(&mut set));
    let (mut done, mut told, mut found) = (0, Instant::now(), Vec::new());
    // Siempre hay `PARALLEL` en marcha: una búsqueda lenta no para a las demás.
    while let Some(r) = set.join_next().await {
        done += 1;
        match r {
            // Sin conexión no tiene sentido seguir con el resto.
            Ok((_, Err(AppError::Offline(_) | AppError::Http(_)))) => break,
            Ok((id, Err(_))) => {
                state.covers.failed.lock().unwrap_or_else(|e| e.into_inner()).insert(id);
            }
            Ok((id, Ok(cover_url))) => found.push(Found { id, cover_url }),
            Err(_) => {}
        }
        spawn(&mut set);
        if told.elapsed() > TELL_EVERY && !set.is_empty() {
            told = Instant::now();
            tell(done, false, std::mem::take(&mut found));
        }
    }
    tell(done, true, found);
}

async fn fill_one(state: &AppState, track_id: i64) -> AppResult<String> {
    let m = media::ensure_match(state, track_id).await?;
    let url = m.cover_url.unwrap_or_else(|| format!("https://i.ytimg.com/vi/{}/mqdefault.jpg", m.video_id));
    db::set_track_cover_if_missing(&state.db, track_id, &url).await?;
    Ok(url)
}
