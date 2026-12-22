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
    pub cover_url: Option<String>,
    /// Solo Android: URL de audio y User-Agent para el reproductor nativo (Media3), que
    /// no pasa por el proxy `stream://` del WebView.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream_ua: Option<String>,
}

/// Resoluciones como mucho si YouTube da URLs recortadas (ver `audio_proxy::is_truncated`).
const MAX_RESOLVES: u32 = 4;

/// Si la pista está descargada: un «stream» que apunta al archivo (`file://` en Android;
/// en escritorio `stream://` ya sirve el archivo por su cuenta). No toca la red.
async fn local_stream(state: &AppState, video_id: &str) -> AppResult<Option<CachedStream>> {
    let Some((d, path)) = crate::downloads::local(&state.db, video_id).await? else { return Ok(None) };
    let url = url_from_path(&path);
    Ok(Some(CachedStream {
        video_id: video_id.to_owned(),
        url,
        mime: d.mime,
        codec: d.codec,
        bitrate: d.bitrate,
        content_length: Some(d.bytes),
        expires_at: i64::MAX,
        user_agent: None,
        headers: None,
    }))
}

fn url_from_path(p: &std::path::Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    let s = if s.starts_with('/') { s } else { format!("/{s}") };
    format!("file://{}", s.split('/').map(|seg| urlencoding::encode(seg).into_owned()).collect::<Vec<_>>().join("/").replace("%3A", ":"))
}

/// En Android el WebView no reproduce: el reproductor nativo recibe la URL directa.
fn native_stream(s: &CachedStream) -> (Option<String>, Option<String>) {
    if cfg!(target_os = "android") {
        (Some(s.url.clone()), s.user_agent.clone())
    } else {
        (None, None)
    }
}

/// Devuelve la coincidencia guardada o la busca en YouTube Music y la guarda.
pub async fn ensure_match(state: &AppState, track_id: i64) -> AppResult<YtMatch> {
    if let Some(m) = db::get_match(&state.db, track_id).await? {
        return Ok(m);
    }
    rematch(state, track_id, &[]).await
}

/// Busca (otra vez) la coincidencia sin los videos de `exclude` y la guarda.
async fn rematch(state: &AppState, track_id: i64, exclude: &[String]) -> AppResult<YtMatch> {
    let info = db::track_info(&state.db, track_id).await?;
    let wanted = Wanted { title: &info.title, artists: &info.artists, duration_ms: info.duration_ms.max(0) as u64 };
    let m = state
        .ytm
        .find_match(track_id, &wanted, &state.ytdlp, exclude)
        .await?
        .ok_or_else(|| AppError::NoMatch(format!("{} — {}", info.title, info.artists)))?;
    db::save_match(&state.db, &m).await?;
    Ok(m)
}

/// URL de audio vigente para `video_id`. Con `force`, ignora la caché.
/// Devuelve además la miniatura del video si hubo que resolverla ahora.
pub async fn ensure_stream(state: &AppState, video_id: &str, force: bool) -> AppResult<(CachedStream, Option<String>)> {
    if !force {
        if let Some(s) = db::fresh_stream(&state.db, video_id).await? {
            return Ok((s, None));
        }
    }
    // Un candado por video: el WebView lanza varias peticiones de rango a la vez
    // al empezar una pista, pero una precarga lenta no debe bloquear a otra pista.
    let lock = state.resolve_lock_for(video_id);
    let _guard = lock.lock().await;
    if !force {
        if let Some(s) = db::fresh_stream(&state.db, video_id).await? {
            return Ok((s, None));
        }
    }
    for attempt in 1..=MAX_RESOLVES {
        #[cfg(target_os = "android")]
        let r = crate::native::resolve(video_id).await?;
        #[cfg(not(target_os = "android"))]
        let r = state.ytdlp.resolve(video_id).await?;
        if crate::audio_proxy::is_truncated(state, &r.stream).await {
            crate::applog!("[media] {video_id}: URL recortada por YouTube, pido otra ({attempt}/{MAX_RESOLVES})");
            continue;
        }
        db::save_stream(&state.db, &r.stream).await?;
        return Ok((r.stream, r.thumbnail));
    }
    Err(AppError::YouTube("YouTube no entrega el audio completo de esta canción ahora mismo".into()))
}

/// Deja una pista lista para sonar: coincidencia + URL en caché + carátula.
pub async fn prepare_track(state: &AppState, track_id: i64) -> AppResult<PreparedTrack> {
    let mut m = ensure_match(state, track_id).await?;
    // Si el video elegido desapareció de YouTube, se busca otro (hasta 2 veces).
    let mut gone: Vec<String> = Vec::new();
    let mut local = local_stream(state, &m.video_id).await?;
    let (s, thumbnail) = loop {
        if let Some(l) = local.take() {
            break (l, None);
        }
        match ensure_stream(state, &m.video_id, false).await {
            Ok(r) => break r,
            Err(AppError::VideoGone(why)) if gone.len() < 2 => {
                if m.manual {
                    return Err(AppError::VideoGone(format!("la versión que elegiste ya no existe; elige otra ({why})")));
                }
                crate::applog!("[media] {why}: busco otra versión");
                gone.push(m.video_id.clone());
                m = rematch(state, track_id, &gone).await?;
            }
            Err(e) => return Err(e),
        }
    };

    // Carátula: la de la pista si ya tiene; si no, la del resultado de YTM
    // (cuadrada, del álbum) o, en su defecto, la miniatura del video.
    let info = db::track_info(&state.db, track_id).await?;
    let cover_url = match info.cover_url {
        Some(c) => Some(c),
        None => {
            // Último recurso, siempre disponible: miniatura 16:9 estándar del video
            // (centrada con object-fit: cover deja ver la portada).
            let url = m
                .cover_url
                .clone()
                .or(thumbnail)
                .unwrap_or_else(|| format!("https://i.ytimg.com/vi/{}/mqdefault.jpg", m.video_id));
            db::set_track_cover_if_missing(&state.db, track_id, &url).await?;
            Some(url)
        }
    };

    Ok(PreparedTrack {
        track_id,
        video_id: m.video_id,
        score: m.score,
        codec: s.codec.clone(),
        bitrate: s.bitrate,
        mime: s.mime.clone(),
        cover_url,
        stream_url: native_stream(&s).0,
        stream_ua: native_stream(&s).1,
    })
}

/// Prepara un video de YouTube Music directamente (resultado de búsqueda), sin pista en la base.
pub async fn prepare_video(state: &AppState, video_id: &str, cover_url: Option<String>) -> AppResult<PreparedTrack> {
    let (s, thumbnail) = match local_stream(state, video_id).await? {
        Some(l) => (l, None),
        None => ensure_stream(state, video_id, false).await?,
    };
    let cover_url = cover_url
        .or(thumbnail)
        .or_else(|| Some(format!("https://i.ytimg.com/vi/{video_id}/mqdefault.jpg")));
    Ok(PreparedTrack {
        track_id: 0,
        video_id: video_id.to_owned(),
        score: None,
        codec: s.codec.clone(),
        bitrate: s.bitrate,
        mime: s.mime.clone(),
        cover_url,
        stream_url: native_stream(&s).0,
        stream_ua: native_stream(&s).1,
    })
}
