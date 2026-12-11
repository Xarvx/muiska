//! Búsqueda y resolución de audio en YouTube Music (InnerTube vía `rustypipe`).

pub mod matching;

use std::path::Path;

use rustypipe::client::RustyPipe;
use rustypipe::model::{AudioCodec, AudioFormat, AudioStream, TrackItem};

use crate::db::{CachedStream, YtMatch};
use crate::error::{AppError, AppResult};
use matching::{Candidate, Wanted};

/// Cuántos resultados por búsqueda se evalúan.
const CANDIDATES_PER_SEARCH: usize = 8;

pub struct YtMusic {
    rp: RustyPipe,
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
    pub async fn find_match(&self, track_id: i64, w: &Wanted<'_>) -> AppResult<Option<YtMatch>> {
        let q = matching::search_query(w);
        let query = self.rp.query();

        let songs = query.music_search_tracks(&q).await.map_err(yt_err)?;
        let mut candidates: Vec<Candidate> = songs
            .items
            .items
            .into_iter()
            .take(CANDIDATES_PER_SEARCH)
            .map(to_candidate)
            .collect();

        let good_enough = matching::best(w, &candidates).is_some_and(|(_, s)| s >= 0.8);
        if !good_enough {
            if let Ok(videos) = query.music_search_videos(&q).await {
                candidates.extend(videos.items.items.into_iter().take(CANDIDATES_PER_SEARCH).map(to_candidate));
            }
        }

        Ok(matching::best(w, &candidates).map(|(c, score)| YtMatch {
            track_id,
            video_id: c.video_id.clone(),
            matched_title: Some(c.title.clone()),
            matched_artist: Some(c.artists.join(", ")),
            duration_ms: c.duration_ms.map(|d| d as i64),
            score: Some(score),
            manual: false,
        }))
    }

    /// Obtiene una URL de audio fresca para `video_id`.
    pub async fn resolve_stream(&self, video_id: &str) -> AppResult<CachedStream> {
        let query = self.rp.query();
        let player = query.player(video_id).await.map_err(yt_err)?;
        let stream = pick_audio(&player.audio_streams)
            .ok_or_else(|| AppError::YouTube(format!("{video_id}: sin flujos de audio")))?;

        Ok(CachedStream {
            video_id: video_id.to_owned(),
            url: stream.url.clone(),
            mime: Some(stream.mime.clone()),
            codec: Some(codec_name(stream.codec).to_owned()),
            bitrate: Some(stream.bitrate as i64),
            content_length: (stream.size > 0).then_some(stream.size as i64),
            expires_at: player.valid_until.unix_timestamp(),
            user_agent: Some(query.user_agent(player.client_type).into_owned()),
        })
    }
}

/// Elige el mejor flujo solo-audio: Opus (WebM) de mayor bitrate y, si no hay, AAC (M4A).
fn pick_audio(streams: &[AudioStream]) -> Option<&AudioStream> {
    let rank = |s: &AudioStream| match (s.format, s.codec) {
        (AudioFormat::Webm, AudioCodec::Opus) => 2,
        (AudioFormat::M4a, AudioCodec::Mp4a) => 1,
        _ => 0,
    };
    streams
        .iter()
        .filter(|s| rank(s) > 0)
        .max_by_key(|s| (rank(s), s.bitrate))
}

fn codec_name(c: AudioCodec) -> &'static str {
    match c {
        AudioCodec::Opus => "opus",
        AudioCodec::Mp4a => "aac",
        AudioCodec::Ac3 => "ac3",
        AudioCodec::Ec3 => "ec3",
        _ => "unknown",
    }
}

fn to_candidate(t: TrackItem) -> Candidate {
    Candidate {
        is_song: t.track_type.is_track(),
        video_id: t.id,
        title: t.name,
        artists: t.artists.into_iter().map(|a| a.name).collect(),
        duration_ms: t.duration.map(|s| s as u64 * 1000),
    }
}

fn yt_err(e: rustypipe::error::Error) -> AppError {
    AppError::YouTube(e.to_string())
}
