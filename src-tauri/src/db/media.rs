//! Coincidencias con YouTube Music y caché de URLs de audio.

use serde::Serialize;
use sqlx::{FromRow, SqlitePool};

use super::now;
use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, FromRow)]
pub struct TrackInfo {
    pub title: String,
    pub artists: String,
    pub duration_ms: i64,
    pub cover_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct YtMatch {
    pub track_id: i64,
    pub video_id: String,
    pub matched_title: Option<String>,
    pub matched_artist: Option<String>,
    pub duration_ms: Option<i64>,
    pub score: Option<f64>,
    pub manual: bool,
    pub cover_url: Option<String>,
}

#[derive(Debug, Clone, FromRow)]
pub struct CachedStream {
    pub video_id: String,
    pub url: String,
    pub mime: Option<String>,
    pub codec: Option<String>,
    pub bitrate: Option<i64>,
    pub content_length: Option<i64>,
    pub expires_at: i64,
    pub user_agent: Option<String>,
    /// Cabeceras HTTP (JSON objeto) a repetir al pedir la URL.
    pub headers: Option<String>,
}

/// Margen de seguridad: una URL que caduca en menos de esto se considera caducada.
const EXPIRY_MARGIN_SECS: i64 = 120;

pub async fn track_info(pool: &SqlitePool, track_id: i64) -> AppResult<TrackInfo> {
    sqlx::query_as("SELECT title, artists, duration_ms, cover_url FROM tracks WHERE id = ?1")
        .bind(track_id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| AppError::Other(format!("pista {track_id} no existe")))
}

pub async fn get_match(pool: &SqlitePool, track_id: i64) -> AppResult<Option<YtMatch>> {
    Ok(sqlx::query_as(
        "SELECT track_id, video_id, matched_title, matched_artist, duration_ms, score, manual, cover_url
         FROM yt_matches WHERE track_id = ?1",
    )
    .bind(track_id)
    .fetch_optional(pool)
    .await?)
}

pub async fn save_match(pool: &SqlitePool, m: &YtMatch) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO yt_matches (track_id, video_id, matched_title, matched_artist, duration_ms, score, manual, resolved_at, cover_url)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT (track_id) DO UPDATE SET
             video_id = excluded.video_id,
             matched_title = excluded.matched_title,
             matched_artist = excluded.matched_artist,
             duration_ms = excluded.duration_ms,
             score = excluded.score,
             manual = excluded.manual,
             resolved_at = excluded.resolved_at,
             cover_url = excluded.cover_url",
    )
    .bind(m.track_id)
    .bind(&m.video_id)
    .bind(&m.matched_title)
    .bind(&m.matched_artist)
    .bind(m.duration_ms)
    .bind(m.score)
    .bind(m.manual)
    .bind(now())
    .bind(&m.cover_url)
    .execute(pool)
    .await?;
    Ok(())
}

/// Devuelve la URL cacheada solo si sigue vigente.
pub async fn fresh_stream(pool: &SqlitePool, video_id: &str) -> AppResult<Option<CachedStream>> {
    Ok(sqlx::query_as(
        "SELECT video_id, url, mime, codec, bitrate, content_length, expires_at, user_agent, headers
         FROM stream_cache WHERE video_id = ?1 AND expires_at > ?2",
    )
    .bind(video_id)
    .bind(now() + EXPIRY_MARGIN_SECS)
    .fetch_optional(pool)
    .await?)
}

pub async fn save_stream(pool: &SqlitePool, s: &CachedStream) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO stream_cache (video_id, url, mime, codec, bitrate, content_length, expires_at, fetched_at, user_agent, headers)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT (video_id) DO UPDATE SET
             url = excluded.url,
             mime = excluded.mime,
             codec = excluded.codec,
             bitrate = excluded.bitrate,
             content_length = excluded.content_length,
             expires_at = excluded.expires_at,
             fetched_at = excluded.fetched_at,
             user_agent = excluded.user_agent,
             headers = excluded.headers",
    )
    .bind(&s.video_id)
    .bind(&s.url)
    .bind(&s.mime)
    .bind(&s.codec)
    .bind(s.bitrate)
    .bind(s.content_length)
    .bind(s.expires_at)
    .bind(now())
    .bind(&s.user_agent)
    .bind(&s.headers)
    .execute(pool)
    .await?;
    Ok(())
}

/// Olvida la URL de `video_id` porque falló (403, cortada…). Con `url`, solo si sigue siendo
/// esa: otra petición pudo renovarla mientras tanto.
pub async fn drop_stream(pool: &SqlitePool, video_id: &str, url: Option<&str>) -> AppResult<()> {
    sqlx::query("DELETE FROM stream_cache WHERE video_id = ?1 AND (?2 IS NULL OR url = ?2)")
        .bind(video_id)
        .bind(url)
        .execute(pool)
        .await?;
    Ok(())
}

/// Asigna carátula a la pista solo si aún no tiene (no pisa una elegida antes).
pub async fn set_track_cover_if_missing(pool: &SqlitePool, track_id: i64, url: &str) -> AppResult<()> {
    sqlx::query("UPDATE tracks SET cover_url = ?2 WHERE id = ?1 AND cover_url IS NULL")
        .bind(track_id)
        .bind(url)
        .execute(pool)
        .await?;
    Ok(())
}

/// Pistas de la playlist que aún no tienen carátula, en orden.
pub async fn tracks_without_cover(pool: &SqlitePool, playlist_id: i64) -> AppResult<Vec<i64>> {
    let rows: Vec<(i64,)> = sqlx::query_as(
        "SELECT t.id FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
         WHERE pt.playlist_id = ?1 AND t.cover_url IS NULL ORDER BY pt.position",
    )
    .bind(playlist_id)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}
