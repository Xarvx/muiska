//! Comandos IPC expuestos al frontend del núcleo (no a los temas externos).

use tauri::State;

use crate::AppState;
use crate::db::{self, PlaylistSummary, TrackRow};
use crate::error::AppResult;
use crate::ytm::browse::{Collection, SearchResults};
use crate::{media, spotify};

/// Importa (o re-sincroniza) una playlist pública de Spotify.
#[tauri::command]
pub async fn import_spotify_playlist(state: State<'_, AppState>, url: String) -> AppResult<PlaylistSummary> {
    let playlist = spotify::fetch_playlist(&state.http, &url).await?;
    db::save_playlist(&state.db, &playlist).await
}

#[tauri::command]
pub async fn list_playlists(state: State<'_, AppState>) -> AppResult<Vec<PlaylistSummary>> {
    db::list_playlists(&state.db).await
}

/// Busca la pista en YouTube Music (si hace falta) y cachea su URL de audio.
/// La UI reproduce después `stream://localhost/<videoId>`.
#[tauri::command]
pub async fn prepare_track(state: State<'_, AppState>, track_id: i64) -> AppResult<media::PreparedTrack> {
    media::prepare_track(&state, track_id).await
}

#[tauri::command]
pub async fn get_playlist_tracks(state: State<'_, AppState>, playlist_id: i64) -> AppResult<Vec<TrackRow>> {
    db::get_playlist_tracks(&state.db, playlist_id).await
}

#[tauri::command]
pub async fn search_ytm(state: State<'_, AppState>, query: String) -> AppResult<SearchResults> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(SearchResults::default());
    }
    state.ytm.search_all(q).await
}

/// `kind`: "album" | "playlist" | "artist".
#[tauri::command]
pub async fn open_collection(state: State<'_, AppState>, kind: String, id: String) -> AppResult<Collection> {
    match kind.as_str() {
        "album" => state.ytm.open_album(&id).await,
        "playlist" => state.ytm.open_playlist(&id).await,
        "artist" => state.ytm.open_artist(&id).await,
        other => Err(crate::error::AppError::Other(format!("Tipo desconocido: {other}"))),
    }
}

#[tauri::command]
pub async fn prepare_video(
    state: State<'_, AppState>,
    video_id: String,
    cover_url: Option<String>,
) -> AppResult<media::PreparedTrack> {
    media::prepare_video(&state, &video_id, cover_url).await
}
