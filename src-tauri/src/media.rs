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
    /// De dónde sacar el audio donde no vale `stream://`: en Android, la URL directa (con su
    /// User-Agent) para el reproductor nativo; en Linux, el servidor local (`audio_http`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream_ua: Option<String>,
}

/// Resoluciones como mucho si YouTube da URLs recortadas (ver `audio_proxy::is_truncated`).
const MAX_RESOLVES: u32 = 6;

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

impl PreparedTrack {
    fn new(state: &AppState, track_id: i64, video_id: String, score: Option<f64>, s: CachedStream, cover_url: Option<String>) -> Self {
        let (stream_url, stream_ua) = if cfg!(target_os = "android") {
            (Some(s.url), s.user_agent)
        } else {
            (state.audio_base.get().map(|base| format!("{base}{video_id}")), None)
        };
        Self { track_id, video_id, score, codec: s.codec, bitrate: s.bitrate, mime: s.mime, cover_url, stream_url, stream_ua }
    }
}

/// Devuelve la coincidencia guardada o la busca en YouTube Music y la guarda.
pub async fn ensure_match(state: &AppState, track_id: i64) -> AppResult<YtMatch> {
    match_without(state, track_id, &[]).await
}

/// Coincidencia que no sea ninguno de los videos de `gone`: la guardada si vale; si no, se
/// busca otra. Una sola búsqueda por pista aunque la pidan a la vez el reproductor, la
/// precarga, las carátulas y las descargas.
async fn match_without(state: &AppState, track_id: i64, gone: &[String]) -> AppResult<YtMatch> {
    let saved = || async { AppResult::Ok(db::get_match(&state.db, track_id).await?.filter(|m| !gone.contains(&m.video_id))) };
    if let Some(m) = saved().await? {
        return Ok(m);
    }
    let lock = state.resolve_lock_for(&format!("t:{track_id}"));
    let _guard = lock.lock().await;
    if let Some(m) = saved().await? {
        return Ok(m);
    }
    let info = db::track_info(&state.db, track_id).await?;
    let wanted = Wanted { title: &info.title, artists: &info.artists, duration_ms: info.duration_ms.max(0) as u64 };
    let m = state
        .ytm
        .find_match(track_id, &wanted, &state.ytdlp, gone)
        .await?
        .ok_or_else(|| AppError::NoMatch(format!("{} — {}", info.title, info.artists)))?;
    db::save_match(&state.db, &m).await?;
    Ok(m)
}

/// URL de audio vigente para `video_id` (de la caché si sirve).
/// Devuelve además la miniatura del video si hubo que resolverla ahora.
///
/// `warm`: la pista va a sonar aquí mismo, así que con una URL nueva se baja ya su comienzo. Si
/// YouTube la dio recortada, ese comienzo basta para empezar y la URL buena la pide después quien
/// quiera el resto: no se guarda, y la siguiente llamada resuelve otra.
pub async fn ensure_stream(state: &AppState, video_id: &str, warm: bool) -> AppResult<(CachedStream, Option<String>)> {
    if warm {
        state.audio_now.put_on(video_id, false);
    }
    if let Some(s) = db::fresh_stream(&state.db, video_id).await? {
        return Ok((s, None));
    }
    #[cfg(not(target_os = "android"))]
    let _later = state.ytdlp.queue().await?;
    // Un candado por video: el WebView lanza varias peticiones de rango a la vez
    // al empezar una pista, pero una precarga lenta no debe bloquear a otra pista.
    let lock = state.resolve_lock_for(video_id);
    let _guard = lock.lock().await;
    if let Some(s) = db::fresh_stream(&state.db, video_id).await? {
        return Ok((s, None));
    }
    // En Android descarga por su cuenta el reproductor nativo.
    let warm = warm && !cfg!(target_os = "android");
    for attempt in 1..=MAX_RESOLVES {
        #[cfg(target_os = "android")]
        let r = crate::native::resolve(video_id).await?;
        #[cfg(not(target_os = "android"))]
        let r = state.ytdlp.resolve(&state.http, video_id).await?;
        if crate::audio_proxy::is_truncated(state, &r.stream, warm).await {
            crate::applog!("[media] {video_id}: URL recortada por YouTube, pido otra ({attempt}/{MAX_RESOLVES})");
            if let Some(id) = &r.session {
                state.ytdlp.drop_session(id).await;
            }
            if warm && crate::audio_proxy::has_start(state, video_id) {
                return Ok((r.stream, r.thumbnail));
            }
            continue;
        }
        db::save_stream(&state.db, &r.stream).await?;
        return Ok((r.stream, r.thumbnail));
    }
    Err(AppError::YouTube("YouTube no entrega el audio completo de esta canción ahora mismo".into()))
}

/// Audio de una pista de la biblioteca: el archivo descargado o una URL vigente. Si el video
/// elegido desapareció de YouTube, se busca otro (hasta 2 veces).
pub async fn track_audio(state: &AppState, track_id: i64, warm: bool) -> AppResult<(YtMatch, CachedStream, Option<String>)> {
    let mut gone: Vec<String> = Vec::new();
    loop {
        let m = match_without(state, track_id, &gone).await?;
        if let Some(l) = local_stream(state, &m.video_id).await? {
            return Ok((m, l, None));
        }
        match ensure_stream(state, &m.video_id, warm).await {
            Ok((s, thumbnail)) => return Ok((m, s, thumbnail)),
            Err(AppError::VideoGone(why)) if m.manual => {
                return Err(AppError::VideoGone(format!("la versión que elegiste ya no existe; elige otra ({why})")));
            }
            Err(AppError::VideoGone(why)) if gone.len() < 2 => {
                crate::applog!("[media] {why}: busco otra versión");
                gone.push(m.video_id);
            }
            Err(e) => return Err(e),
        }
    }
}

/// Deja una pista lista para sonar: coincidencia + URL en caché + carátula. `warm`, como en
/// [`ensure_stream`].
pub async fn prepare_track(state: &AppState, track_id: i64, warm: bool) -> AppResult<PreparedTrack> {
    let (m, s, thumbnail) = track_audio(state, track_id, warm).await?;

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

    Ok(PreparedTrack::new(state, track_id, m.video_id, m.score, s, cover_url))
}

/// Prepara un video de YouTube Music directamente (resultado de búsqueda), sin pista en la base.
pub async fn prepare_video(state: &AppState, video_id: &str, cover_url: Option<String>, warm: bool) -> AppResult<PreparedTrack> {
    let (s, thumbnail) = match local_stream(state, video_id).await? {
        Some(l) => (l, None),
        None => ensure_stream(state, video_id, warm).await?,
    };
    let cover_url = cover_url
        .or(thumbnail)
        .or_else(|| Some(format!("https://i.ytimg.com/vi/{video_id}/mqdefault.jpg")));
    Ok(PreparedTrack::new(state, 0, video_id.to_owned(), None, s, cover_url))
}

/// Otra URL para `video_id`: la que había falló a mitad de la pista.
pub async fn renew(state: &AppState, video_id: &str) -> AppResult<PreparedTrack> {
    db::drop_stream(&state.db, video_id, None).await?;
    let (s, _) = ensure_stream(state, video_id, false).await?;
    Ok(PreparedTrack::new(state, 0, video_id.to_owned(), None, s, None))
}
