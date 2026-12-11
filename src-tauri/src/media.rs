//! Orquestación: pista del catálogo → coincidencia YTM → URL de audio vigente.

use serde::Serialize;

use crate::AppState;
use crate::db::{self, CachedStream, YtMatch};
use crate::error::{AppError, AppResult};
use crate::ytm::matching::Wanted;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedTrack {
    pub track_id: i64,
    pub video_id: String,
    pub score: Option<f64>,
    pub codec: Option<String>,
    pub bitrate: Option<i64>,
    pub mime: Option<String>,
}

/// Devuelve la coincidencia guardada o la busca en YouTube Music y la guarda.
pub async fn ensure_match(state: &AppState, track_id: i64) -> AppResult<YtMatch> {
    if let Some(m) = db::get_match(&state.db, track_id).await? {
        return Ok(m);
    }
    let info = db::track_info(&state.db, track_id).await?;
    let wanted = Wanted { title: &info.title, artists: &info.artists, duration_ms: info.duration_ms.max(0) as u64 };
    let m = state
        .ytm
        .find_match(track_id, &wanted)
        .await?
        .ok_or_else(|| AppError::NoMatch(format!("{} — {}", info.title, info.artists)))?;
    db::save_match(&state.db, &m).await?;
    Ok(m)
}

/// URL de audio vigente para `video_id`. Con `force`, ignora la caché.
pub async fn ensure_stream(state: &AppState, video_id: &str, force: bool) -> AppResult<CachedStream> {
    if !force {
        if let Some(s) = db::fresh_stream(&state.db, video_id).await? {
            return Ok(s);
        }
    }
    // Serializa resoluciones: el WebView lanza varias peticiones de rango a la vez
    // al empezar una pista y no queremos N llamadas a InnerTube.
    let _guard = state.resolve_lock.lock().await;
    if !force {
        if let Some(s) = db::fresh_stream(&state.db, video_id).await? {
            return Ok(s);
        }
    }
    let s = state.ytm.resolve_stream(video_id).await?;
    db::save_stream(&state.db, &s).await?;
    Ok(s)
}

/// Deja una pista lista para sonar: coincidencia + URL en caché.
pub async fn prepare_track(state: &AppState, track_id: i64) -> AppResult<PreparedTrack> {
    let m = ensure_match(state, track_id).await?;
    let s = ensure_stream(state, &m.video_id, false).await?;
    Ok(PreparedTrack {
        track_id,
        video_id: m.video_id,
        score: m.score,
        codec: s.codec,
        bitrate: s.bitrate,
        mime: s.mime,
    })
}
