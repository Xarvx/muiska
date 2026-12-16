use serde::Serialize;
use sqlx::{AssertSqlSafe, FromRow, SqlitePool};

use super::now;
use crate::error::AppResult;
use crate::spotify::SpotifyPlaylist;

#[derive(Debug, Clone, Serialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistSummary {
    pub id: i64,
    pub source: String,
    pub source_id: String,
    pub name: String,
    pub owner: Option<String>,
    pub cover_url: Option<String>,
    pub track_count: i64,
    pub duration_ms: i64,
    pub maybe_truncated: bool,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct TrackRow {
    pub id: i64,
    pub position: i64,
    pub spotify_uri: String,
    pub title: String,
    pub artists: String,
    pub album: Option<String>,
    pub duration_ms: i64,
    pub explicit: bool,
    pub cover_url: Option<String>,
    /// Vídeo de YouTube Music asociado, si ya se buscó.
    pub video_id: Option<String>,
    /// Confianza del matching (0..1).
    pub match_score: Option<f64>,
}

pub(super) const SUMMARY_SELECT: &str = "
    SELECT p.id, p.source, p.source_id, p.name, p.owner,
           COALESCE(p.cover_url, (SELECT t2.cover_url FROM playlist_tracks x JOIN tracks t2 ON t2.id = x.track_id
                                  WHERE x.playlist_id = p.id AND t2.cover_url IS NOT NULL
                                  ORDER BY x.position LIMIT 1)) AS cover_url,
           COUNT(pt.track_id)            AS track_count,
           COALESCE(SUM(t.duration_ms),0) AS duration_ms,
           p.maybe_truncated, p.updated_at
    FROM playlists p
    LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
    LEFT JOIN tracks t           ON t.id = pt.track_id";

/// Inserta o actualiza una playlist importada y reemplaza su lista de pistas,
/// todo en una sola transacción. Re-importar la misma URL es idempotente.
/// `(source, source_id)` de una playlist.
pub async fn playlist_source(pool: &SqlitePool, playlist_id: i64) -> AppResult<(String, String)> {
    sqlx::query_as("SELECT source, source_id FROM playlists WHERE id = ?1")
        .bind(playlist_id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| crate::error::AppError::Other("La playlist ya no existe".into()))
}

/// Identificadores de las pistas de una playlist, en orden.
pub async fn playlist_uris(pool: &SqlitePool, playlist_id: i64) -> AppResult<Vec<String>> {
    let rows: Vec<(String,)> = sqlx::query_as(
        "SELECT t.spotify_uri FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
         WHERE pt.playlist_id = ?1 ORDER BY pt.position",
    )
    .bind(playlist_id)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

pub async fn save_playlist(pool: &SqlitePool, pl: &SpotifyPlaylist) -> AppResult<PlaylistSummary> {
    let ts = now();
    let mut tx = pool.begin().await?;

    let (playlist_id,): (i64,) = sqlx::query_as(
        "INSERT INTO playlists (source, source_id, name, owner, cover_url, maybe_truncated, imported_at, updated_at)
         VALUES ('spotify', ?1, ?2, ?3, ?4, ?5, ?6, ?6)
         ON CONFLICT (source, source_id) DO UPDATE SET
             name = excluded.name,
             owner = excluded.owner,
             cover_url = excluded.cover_url,
             maybe_truncated = excluded.maybe_truncated,
             updated_at = excluded.updated_at
         RETURNING id",
    )
    .bind(&pl.id)
    .bind(&pl.name)
    .bind(&pl.owner)
    .bind(&pl.cover_url)
    .bind(pl.maybe_truncated)
    .bind(ts)
    .fetch_one(&mut *tx)
    .await?;

    sqlx::query("DELETE FROM playlist_tracks WHERE playlist_id = ?1")
        .bind(playlist_id)
        .execute(&mut *tx)
        .await?;

    for (position, t) in pl.tracks.iter().enumerate() {
        let (track_id,): (i64,) = sqlx::query_as(
            "INSERT INTO tracks (spotify_uri, title, artists, duration_ms, explicit, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
             ON CONFLICT (spotify_uri) DO UPDATE SET
                 title = excluded.title,
                 artists = excluded.artists,
                 duration_ms = excluded.duration_ms,
                 explicit = excluded.explicit,
                 updated_at = excluded.updated_at
             RETURNING id",
        )
        .bind(&t.uri)
        .bind(&t.title)
        .bind(&t.artists)
        .bind(t.duration_ms as i64)
        .bind(t.explicit)
        .bind(ts)
        .fetch_one(&mut *tx)
        .await?;

        sqlx::query("INSERT INTO playlist_tracks (playlist_id, position, track_id) VALUES (?1, ?2, ?3)")
            .bind(playlist_id)
            .bind(position as i64)
            .bind(track_id)
            .execute(&mut *tx)
            .await?;
    }

    tx.commit().await?;

    let summary = // Seguro: solo se concatenan constantes; los valores van por bind.
    sqlx::query_as(AssertSqlSafe(format!("{SUMMARY_SELECT} WHERE p.id = ?1 GROUP BY p.id")))
        .bind(playlist_id)
        .fetch_one(pool)
        .await?;
    Ok(summary)
}

pub async fn list_playlists(pool: &SqlitePool) -> AppResult<Vec<PlaylistSummary>> {
    let rows = sqlx::query_as(AssertSqlSafe(format!("{SUMMARY_SELECT} GROUP BY p.id ORDER BY (p.source_id = 'liked') DESC, p.updated_at DESC")))
        .fetch_all(pool)
        .await?;
    Ok(rows)
}

pub async fn get_playlist_tracks(pool: &SqlitePool, playlist_id: i64) -> AppResult<Vec<TrackRow>> {
    let rows = sqlx::query_as(
        "SELECT t.id, pt.position, t.spotify_uri, t.title, t.artists, t.album,
                t.duration_ms, t.explicit, t.cover_url,
                m.video_id, m.score AS match_score
         FROM playlist_tracks pt
         JOIN tracks t ON t.id = pt.track_id
         LEFT JOIN yt_matches m ON m.track_id = t.id
         WHERE pt.playlist_id = ?1
         ORDER BY pt.position",
    )
    .bind(playlist_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}
