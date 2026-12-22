//! Búsqueda en YouTube Music (InnerTube vía `rustypipe`).
//!
//! La extracción de audio vive en [`crate::ytdlp`]: rustypipe 0.11.4 ya no
//! desofusca las firmas de YouTube.

pub mod browse;
pub mod discover;
pub mod matching;

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

/// Idioma del contenido de descubrimiento (Inicio, géneros, listas): sigue al de la interfaz.
static CONTENT_EN: AtomicBool = AtomicBool::new(false);

/// "es" o "en": el idioma en que se piden géneros, secciones y listas a YouTube Music.
pub fn content_lang() -> &'static str {
    if CONTENT_EN.load(Ordering::Relaxed) { "en" } else { "es" }
}

/// Cambia el idioma del contenido. Devuelve `true` si cambió.
pub fn set_content_lang(lang: &str) -> bool {
    let en = lang == "en";
    CONTENT_EN.swap(en, Ordering::Relaxed) != en
}

use rustypipe::client::RustyPipe;
use rustypipe::model::TrackItem;

use crate::db::YtMatch;
use crate::error::{AppError, AppResult};
use matching::{Candidate, Wanted};

/// Cuántos resultados por búsqueda se evalúan.
const CANDIDATES_PER_SEARCH: usize = 8;

pub struct YtMusic {
    pub(crate) rp: RustyPipe,
}

impl YtMusic {
    /// `storage_dir`: donde rustypipe cachea datos de desofuscación entre sesiones.
    pub fn new(storage_dir: Option<&Path>) -> AppResult<Self> {
        let mut b = RustyPipe::builder()
            // No ejecutar binarios externos ni escribir informes de depuración.
            .no_botguard()
            .no_reporter()
            .timeout(std::time::Duration::from_secs(20));
        b = match storage_dir {
            Some(dir) => b.storage_dir(dir),
            None => b.no_storage(),
        };
        Ok(Self { rp: b.build().map_err(yt_err)? })
    }

    /// Busca la pista y devuelve la mejor coincidencia, si supera el umbral.
    /// Primero en "canciones" (audio oficial); si no convence, en "videos".
    /// Si rustypipe falla (p. ej. YouTube cambió algo), `fallback` busca con yt-dlp.
    /// `exclude`: videos que ya se sabe que no sirven (p. ej. borrados).
    pub async fn find_match(
        &self,
        track_id: i64,
        w: &Wanted<'_>,
        fallback: &crate::ytdlp::YtDlp,
        exclude: &[String],
    ) -> AppResult<Option<YtMatch>> {
        let q = matching::search_query(w);
        let mut candidates = match self.candidates(&q, w).await {
            Ok(c) => c,
            // Sin conexión, yt-dlp tampoco va a poder; y en móvil no existe.
            Err(e) if matches!(e, AppError::Offline(_)) || cfg!(mobile) => return Err(e),
            Err(e) => {
                crate::applog!("[ytm] rustypipe falló ({e}); busco con yt-dlp");
                let mut c = fallback.search(&q, 8).await?;
                matching::split_uploader_title(w, &mut c);
                c
            }
        };
        candidates.retain(|c| !exclude.contains(&c.video_id));
        Ok(matching::best(w, &candidates).map(|(c, score)| YtMatch {
            track_id,
            video_id: c.video_id.clone(),
            matched_title: Some(c.title.clone()),
            matched_artist: Some(c.artists.join(", ")),
            duration_ms: c.duration_ms.map(|d| d as i64),
            score: Some(score),
            manual: false,
            cover_url: c.cover_url.clone(),
        }))
    }

    async fn candidates(&self, q: &str, w: &Wanted<'_>) -> AppResult<Vec<Candidate>> {
        let query = self.rp.query();
        let songs = query.music_search_tracks(q).await.map_err(yt_err)?;
        let mut candidates: Vec<Candidate> =
            songs.items.items.into_iter().take(CANDIDATES_PER_SEARCH).map(to_candidate).collect();
        let good_enough = matching::best(w, &candidates).is_some_and(|(_, s)| s >= 0.8);
        if !good_enough {
            if let Ok(videos) = query.music_search_videos(q).await {
                candidates.extend(videos.items.items.into_iter().take(CANDIDATES_PER_SEARCH).map(to_candidate));
            }
        }
        Ok(candidates)
    }
}

fn to_candidate(t: TrackItem) -> Candidate {
    let cover_url = t.cover.iter().max_by_key(|th| th.width).map(|th| upscale_thumbnail(&th.url));
    Candidate {
        cover_url,
        is_song: t.track_type.is_track(),
        video_id: t.id,
        title: t.name,
        artists: t.artists.into_iter().map(|a| a.name).collect(),
        duration_ms: t.duration.map(|s| s as u64 * 1000),
    }
}

/// Las miniaturas de googleusercontent llevan el tamaño en la URL
/// (`…=w120-h120-l90-rj`): pedimos 544 px, suficiente para la barra y Media Session.
pub(crate) fn upscale_thumbnail(url: &str) -> String {
    match url.rsplit_once('=') {
        Some((base, params)) if url.contains("googleusercontent.com") && params.starts_with('w') => {
            format!("{base}=w544-h544-l90-rj")
        }
        _ => url.to_owned(),
    }
}

pub(crate) fn yt_err(e: rustypipe::error::Error) -> AppError {
    let msg = e.to_string();
    if crate::error::looks_offline(&msg) { AppError::Offline("no hay conexión con YouTube".into()) } else { AppError::YouTube(msg) }
}

