use std::collections::{HashMap, HashSet};

use serde::Serialize;
use sqlx::{AssertSqlSafe, FromRow, Sqlite, SqlitePool, Transaction};

use super::local::write_order;
use super::now;
use crate::error::AppResult;
use crate::spotify::{SpotifyPlaylist, SpotifyTrack};

#[derive(Debug, Clone, Serialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistSummary {
    pub id: i64,
    pub source: String,
    pub source_id: String,
    pub name: String,
    pub owner: Option<String>,
    pub cover_url: Option<String>,
    /// `cover_url` es una imagen elegida por el usuario.
    pub custom_cover: bool,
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
           COALESCE((SELECT 'https://muiska.invalid/portada/' || c.hash FROM playlist_covers c WHERE c.playlist_id = p.id),
                    p.cover_url, (SELECT t2.cover_url FROM playlist_tracks x JOIN tracks t2 ON t2.id = x.track_id
                                  WHERE x.playlist_id = p.id AND t2.cover_url IS NOT NULL
                                  ORDER BY x.position LIMIT 1)) AS cover_url,
           EXISTS (SELECT 1 FROM playlist_covers c WHERE c.playlist_id = p.id) AS custom_cover,
           COUNT(pt.track_id)            AS track_count,
           COALESCE(SUM(t.duration_ms),0) AS duration_ms,
           p.maybe_truncated, p.updated_at
    FROM playlists p
    LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
    LEFT JOIN tracks t           ON t.id = pt.track_id";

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

/// Inserta (o actualiza) una pista de Spotify y devuelve su id.
async fn upsert_track(tx: &mut Transaction<'_, Sqlite>, t: &SpotifyTrack, ts: i64) -> AppResult<i64> {
    let (id,): (i64,) = sqlx::query_as(
        "INSERT INTO tracks (spotify_uri, title, artists, duration_ms, explicit, cover_url, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
         ON CONFLICT (spotify_uri) DO UPDATE SET
             title = excluded.title,
             artists = excluded.artists,
             duration_ms = excluded.duration_ms,
             explicit = excluded.explicit,
             cover_url = COALESCE(cover_url, excluded.cover_url),
             updated_at = excluded.updated_at
         RETURNING id",
    )
    .bind(&t.uri)
    .bind(&t.title)
    .bind(&t.artists)
    .bind(t.duration_ms as i64)
    .bind(t.explicit)
    .bind(&t.cover_url)
    .bind(ts)
    .fetch_one(&mut **tx)
    .await?;
    Ok(id)
}

/// Ids de las pistas ya conocidas, por URI.
pub async fn known_tracks(pool: &SqlitePool, uris: &[String]) -> AppResult<HashMap<String, i64>> {
    let rows: Vec<(String, i64)> = sqlx::query_as("SELECT spotify_uri, id FROM tracks WHERE spotify_uri IN (SELECT value FROM json_each(?1))")
        .bind(super::json(uris))
        .fetch_all(pool)
        .await?;
    Ok(rows.into_iter().collect())
}

/// Playlist importada a medias cuyas pistas están todas en `uris`: es la que se quiere completar.
pub async fn truncated_within(pool: &SqlitePool, uris: &HashSet<String>) -> AppResult<Option<i64>> {
    let ids: Vec<(i64,)> = sqlx::query_as("SELECT id FROM playlists WHERE source = 'spotify' AND maybe_truncated = 1").fetch_all(pool).await?;
    for (id,) in ids {
        let have = playlist_uris(pool, id).await?;
        if !have.is_empty() && have.iter().all(|u| uris.contains(u)) {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

/// Guarda `uris` en ese orden: completa la playlist `target` o crea una propia llamada `name`.
/// `fetched` trae los datos de las que no estaban en la biblioteca; las que falten se omiten.
/// `cut`: la conexión se cortó a medias, así que `target` sigue contando como incompleta.
pub async fn save_track_list(
    pool: &SqlitePool,
    target: Option<i64>,
    name: &str,
    uris: &[String],
    fetched: &[SpotifyTrack],
    cut: bool,
) -> AppResult<PlaylistSummary> {
    let mut known = known_tracks(pool, uris).await?;
    let ts = now();
    let mut tx = pool.begin().await?;
    for t in fetched {
        let id = upsert_track(&mut tx, t, ts).await?;
        known.insert(t.uri.clone(), id);
    }
    let ids: Vec<i64> = uris.iter().filter_map(|u| known.get(u).copied()).collect();
    let id = match target {
        Some(id) => {
            sqlx::query("UPDATE playlists SET maybe_truncated = ?2 WHERE id = ?1").bind(id).bind(cut).execute(&mut *tx).await?;
            id
        }
        None => {
            let (id,): (i64,) = sqlx::query_as(
                "INSERT INTO playlists (source, source_id, name, imported_at, updated_at)
                 VALUES ('local', lower(hex(randomblob(8))), ?1, ?2, ?2) RETURNING id",
            )
            .bind(name)
            .bind(ts)
            .fetch_one(&mut *tx)
            .await?;
            id
        }
    };
    write_order(&mut tx, id, &ids).await?;
    tx.commit().await?;
    one(pool, id).await
}

pub(super) async fn one(pool: &SqlitePool, id: i64) -> AppResult<PlaylistSummary> {
    // Seguro: solo se concatenan constantes; los valores van por bind.
    Ok(sqlx::query_as(AssertSqlSafe(format!("{SUMMARY_SELECT} WHERE p.id = ?1 GROUP BY p.id"))).bind(id).fetch_one(pool).await?)
}

/// Spotify solo deja leer las primeras 100. Si la playlist guardada se completó a mano, al
/// releerla se conserva su cola: lo que iba detrás de la última pista que sigue en esas 100.
fn kept_tail(old: &[(i64, String)], fresh: &HashSet<&str>) -> Vec<i64> {
    let last = old.iter().rposition(|(_, u)| fresh.contains(u.as_str()));
    last.map_or_else(Vec::new, |l| old[l + 1..].iter().map(|(id, _)| *id).collect())
}

/// Inserta o actualiza una playlist importada y reemplaza su lista de pistas,
/// todo en una sola transacción. Re-importar la misma URL es idempotente.
pub async fn save_playlist(pool: &SqlitePool, pl: &SpotifyPlaylist) -> AppResult<PlaylistSummary> {
    let ts = now();
    let mut tx = pool.begin().await?;

    let completed: Option<(i64,)> =
        sqlx::query_as("SELECT id FROM playlists WHERE source = 'spotify' AND source_id = ?1 AND maybe_truncated = 0")
            .bind(&pl.id)
            .fetch_optional(&mut *tx)
            .await?;
    let tail = match completed {
        Some((id,)) if pl.maybe_truncated => {
            let old: Vec<(i64, String)> = sqlx::query_as(
                "SELECT t.id, t.spotify_uri FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
                 WHERE pt.playlist_id = ?1 ORDER BY pt.position",
            )
            .bind(id)
            .fetch_all(&mut *tx)
            .await?;
            kept_tail(&old, &pl.tracks.iter().map(|t| t.uri.as_str()).collect())
        }
        _ => Vec::new(),
    };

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
    .bind(pl.maybe_truncated && tail.is_empty())
    .bind(ts)
    .fetch_one(&mut *tx)
    .await?;

    let mut ids = Vec::with_capacity(pl.tracks.len() + tail.len());
    for t in &pl.tracks {
        ids.push(upsert_track(&mut tx, t, ts).await?);
    }
    ids.extend(tail);
    write_order(&mut tx, playlist_id, &ids).await?;
    tx.commit().await?;
    one(pool, playlist_id).await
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_in_memory;

    fn track(n: usize) -> SpotifyTrack {
        SpotifyTrack { uri: format!("spotify:track:{n}"), title: format!("T{n}"), artists: "A".into(), duration_ms: 1000, explicit: false, cover_url: None }
    }
    fn list(range: impl Iterator<Item = usize>) -> SpotifyPlaylist {
        SpotifyPlaylist { id: "p".into(), name: "P".into(), owner: None, cover_url: None, tracks: range.map(track).collect(), maybe_truncated: true }
    }
    fn uris(range: impl Iterator<Item = usize>) -> Vec<String> {
        range.map(|n| format!("spotify:track:{n}")).collect()
    }

    #[tokio::test]
    async fn pasted_links_complete_a_truncated_playlist_and_resync_keeps_the_rest() {
        let pool = open_in_memory().await.unwrap();
        let pl = save_playlist(&pool, &list(0..100)).await.unwrap();
        assert!(pl.maybe_truncated);

        let all = uris(0..150);
        let target = truncated_within(&pool, &all.iter().cloned().collect()).await.unwrap();
        assert_eq!(target, Some(pl.id));
        let known = known_tracks(&pool, &all).await.unwrap();
        assert_eq!(known.len(), 100, "solo se piden las 50 que faltan");
        let done = save_track_list(&pool, target, "", &all, &(100..150).map(track).collect::<Vec<_>>(), false).await.unwrap();
        assert_eq!((done.id, done.track_count, done.maybe_truncated), (pl.id, 150, false));

        // En Spotify añaden una arriba (999): las 100 primeras empujan a la 99 fuera de la ventana.
        let again = save_playlist(&pool, &list(std::iter::once(999).chain(0..99))).await.unwrap();
        assert_eq!((again.track_count, again.maybe_truncated), (151, false));
        let order = playlist_uris(&pool, pl.id).await.unwrap();
        assert_eq!(order[0], "spotify:track:999");
        assert_eq!(order[1..], uris(0..150)[..]);
    }

    #[tokio::test]
    async fn links_without_playlist_make_an_own_one() {
        let pool = open_in_memory().await.unwrap();
        let u = uris(0..3);
        assert_eq!(truncated_within(&pool, &u.iter().cloned().collect()).await.unwrap(), None);
        let pl = save_track_list(&pool, None, "Mías", &u, &[track(0), track(2)], false).await.unwrap();
        assert_eq!((pl.source.as_str(), pl.name.as_str(), pl.track_count), ("local", "Mías", 2));
    }
}
