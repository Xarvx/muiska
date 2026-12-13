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

// ---------- Playlists propias ----------

#[tauri::command]
pub async fn create_playlist(state: State<'_, AppState>, name: String) -> AppResult<PlaylistSummary> {
    db::create_playlist(&state.db, &name).await
}

#[tauri::command]
pub async fn rename_playlist(state: State<'_, AppState>, playlist_id: i64, name: String) -> AppResult<PlaylistSummary> {
    db::rename_playlist(&state.db, playlist_id, &name).await
}

#[tauri::command]
pub async fn delete_playlist(state: State<'_, AppState>, playlist_id: i64) -> AppResult<()> {
    db::delete_playlist(&state.db, playlist_id).await
}

/// Añade pistas de YouTube Music (resultados de búsqueda, álbumes…).
#[tauri::command]
pub async fn add_yt_tracks(
    state: State<'_, AppState>,
    playlist_id: i64,
    tracks: Vec<db::NewTrack>,
) -> AppResult<PlaylistSummary> {
    db::add_new_tracks(&state.db, playlist_id, &tracks).await
}

/// Añade pistas que ya están en la base (de otra playlist).
#[tauri::command]
pub async fn add_library_tracks(
    state: State<'_, AppState>,
    playlist_id: i64,
    track_ids: Vec<i64>,
) -> AppResult<PlaylistSummary> {
    db::add_existing_tracks(&state.db, playlist_id, &track_ids).await
}

#[tauri::command]
pub async fn remove_playlist_track(
    state: State<'_, AppState>,
    playlist_id: i64,
    position: i64,
) -> AppResult<PlaylistSummary> {
    db::remove_track(&state.db, playlist_id, position).await
}

#[tauri::command]
pub async fn move_playlist_track(state: State<'_, AppState>, playlist_id: i64, from: i64, to: i64) -> AppResult<()> {
    db::move_track(&state.db, playlist_id, from, to).await
}

/// Playlist especial «Me gusta» (se crea la primera vez).
#[tauri::command]
pub async fn ensure_liked_playlist(state: State<'_, AppState>) -> AppResult<PlaylistSummary> {
    db::ensure_liked(&state.db).await
}

// ---------- Respaldo ----------

/// Devuelve el respaldo como texto JSON; el frontend lo guarda donde el usuario elija.
#[tauri::command]
pub async fn export_backup(state: State<'_, AppState>) -> AppResult<String> {
    let b = db::export_backup(&state.db).await?;
    serde_json::to_string_pretty(&b).map_err(|e| crate::error::AppError::Other(e.to_string()))
}

#[tauri::command]
pub async fn import_backup(state: State<'_, AppState>, json: String) -> AppResult<db::ImportSummary> {
    let b: db::Backup = serde_json::from_str(&json)
        .map_err(|_| crate::error::AppError::Other("El archivo no es un respaldo válido de Muiska".into()))?;
    db::import_backup(&state.db, &b).await
}

/// Rellena en segundo plano las carátulas que falten en la playlist (emite `covers-progress`).
#[tauri::command]
pub fn start_cover_fill(app: tauri::AppHandle, playlist_id: i64) {
    crate::covers::start(&app, playlist_id);
}

/// Descarga de antemano el primer trozo de audio (pista precargada). Los fallos se ignoran.
#[tauri::command]
pub async fn warm_audio(state: State<'_, AppState>, video_id: String) -> AppResult<()> {
    if cfg!(target_os = "android") {
        // El reproductor nativo descarga por su cuenta: basta con tener la URL resuelta.
        media::ensure_stream(&state, &video_id, false).await?;
        return Ok(());
    }
    crate::audio_proxy::warm(&state, &video_id).await
}

/// Android: orden al reproductor nativo (cargar, pausar, buscar, volumen…).
#[tauri::command]
pub async fn native_call(cmd: String, args: Option<serde_json::Value>) -> AppResult<serde_json::Value> {
    crate::native::call_from_ui(&cmd, args.unwrap_or(serde_json::Value::Object(Default::default()))).await
}

/// URL de audio nueva (ignora la caché): la anterior dio 403 o caducó a mitad de pista.
#[tauri::command]
pub async fn refresh_stream(state: State<'_, AppState>, video_id: String) -> AppResult<media::PreparedTrack> {
    let (s, _) = media::ensure_stream(&state, &video_id, true).await?;
    Ok(media::PreparedTrack {
        track_id: 0,
        video_id: video_id.clone(),
        score: None,
        codec: s.codec.clone(),
        bitrate: s.bitrate,
        mime: s.mime.clone(),
        cover_url: None,
        stream_url: Some(s.url.clone()),
        stream_ua: s.user_agent.clone(),
    })
}

/// Versiones de YouTube Music que podrían ser la pista `track_id` (para elegir a mano).
#[tauri::command]
pub async fn match_alternatives(state: State<'_, AppState>, track_id: i64) -> AppResult<Vec<crate::ytm::browse::YtTrack>> {
    let info = db::track_info(&state.db, track_id).await?;
    let wanted = crate::ytm::matching::Wanted { title: &info.title, artists: &info.artists, duration_ms: info.duration_ms.max(0) as u64 };
    let q = crate::ytm::matching::search_query(&wanted);
    Ok(state.ytm.search_all(&q).await?.tracks)
}

/// Fija a mano la versión de YouTube Music de una pista (no se vuelve a re-emparejar sola).
#[tauri::command]
pub async fn set_match(state: State<'_, AppState>, track_id: i64, track: crate::ytm::browse::YtTrack) -> AppResult<()> {
    let m = db::YtMatch {
        track_id,
        video_id: track.video_id,
        matched_title: Some(track.title),
        matched_artist: Some(track.artists),
        duration_ms: Some(track.duration_ms),
        score: Some(1.0),
        manual: true,
        cover_url: track.cover_url.clone(),
    };
    db::save_match(&state.db, &m).await?;
    if let Some(url) = track.cover_url {
        db::set_track_cover_if_missing(&state.db, track_id, &url).await?;
    }
    Ok(())
}

/// Versión de yt-dlp en uso y de dónde sale (instalador o actualizada por la app).
#[tauri::command]
pub async fn ytdlp_status(state: State<'_, AppState>) -> AppResult<crate::ytdlp_update::Status> {
    Ok(crate::ytdlp_update::status(&state.ytdlp).await)
}

/// Busca e instala ya la última versión de yt-dlp.
#[tauri::command]
pub async fn ytdlp_update(state: State<'_, AppState>) -> AppResult<Option<crate::ytdlp_update::Outcome>> {
    crate::ytdlp_update::update(&state.http, &state.ytdlp, true).await
}

/// Apunta una escucha en el historial local (el Perfil se construye con esto).
#[tauri::command]
pub async fn record_play(state: State<'_, AppState>, play: db::NewPlay) -> AppResult<()> {
    db::record_play(&state.db, &play).await
}

/// Artistas y canciones más escuchados desde `since` (segundos UNIX) y escuchas recientes.
#[tauri::command]
pub async fn profile_summary(state: State<'_, AppState>, since: i64) -> AppResult<db::ProfileSummary> {
    db::profile_summary(&state.db, since).await
}
