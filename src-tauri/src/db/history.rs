//! Historial de escuchas y resumen del Perfil.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};

use super::now;
use crate::error::AppResult;

/// Una escucha que el reproductor da por buena (≥30 s o la mitad de la pista).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewPlay {
    /// Solo pistas de la biblioteca (id > 0); las de búsqueda van sin id.
    pub track_id: Option<i64>,
    pub video_id: Option<String>,
    pub title: String,
    pub artists: String,
    pub album: Option<String>,
    pub cover_url: Option<String>,
    pub duration_ms: i64,
}

#[derive(Debug, Clone, Serialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Play {
    pub track_id: Option<i64>,
    pub video_id: Option<String>,
    pub title: String,
    pub artists: String,
    pub album: Option<String>,
    pub cover_url: Option<String>,
    pub duration_ms: i64,
    pub played_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopArtist {
    pub name: String,
    pub plays: i64,
    pub cover_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopTrack {
    #[serde(flatten)]
    pub play: Play,
    pub plays: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileSummary {
    pub since: i64,
    pub plays: i64,
    pub ms_played: i64,
    pub top_artists: Vec<TopArtist>,
    pub top_tracks: Vec<TopTrack>,
    pub recent: Vec<Play>,
}

pub async fn record_play(pool: &SqlitePool, p: &NewPlay) -> AppResult<()> {
    // Un id que no exista (pista ad-hoc o borrada) se guarda como NULL.
    sqlx::query(
        "INSERT INTO play_history (track_id, video_id, title, artists, album, cover_url, duration_ms, played_at)
         VALUES ((SELECT id FROM tracks WHERE id = ?1), ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
    )
    .bind(p.track_id.filter(|id| *id > 0))
    .bind(&p.video_id)
    .bind(p.title.trim())
    .bind(p.artists.trim())
    .bind(&p.album)
    .bind(&p.cover_url)
    .bind(p.duration_ms.max(0))
    .bind(now())
    .execute(pool)
    .await?;
    Ok(())
}

/// Artistas de una pista: "A, B & C" / "A feat. B" → [A, B, C].
fn split_artists(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    for part in s.split([',', '&']).flat_map(|p| p.split(" feat. ")).flat_map(|p| p.split(" ft. ")) {
        let name = part.trim();
        if !name.is_empty() && !out.iter().any(|n: &String| n.eq_ignore_ascii_case(name)) {
            out.push(name.to_owned());
        }
    }
    out
}

/// Resumen desde `since` (segundos UNIX); los recientes no dependen de `since`.
pub async fn profile_summary(pool: &SqlitePool, since: i64) -> AppResult<ProfileSummary> {
    let window: Vec<Play> =
        sqlx::query_as(
            "SELECT track_id, video_id, title, artists, album, cover_url, duration_ms, played_at
             FROM play_history WHERE played_at >= ?1 ORDER BY played_at DESC, id DESC",
        )
            .bind(since)
            .fetch_all(pool)
            .await?;
    let recent: Vec<Play> = sqlx::query_as(
        "SELECT track_id, video_id, title, artists, album, cover_url, duration_ms, played_at
         FROM play_history ORDER BY played_at DESC, id DESC LIMIT 30",
    )
        .fetch_all(pool)
        .await?;

    // Artistas: la carátula es la de su escucha más reciente (no hay fotos de artista sin red).
    let mut artists: HashMap<String, TopArtist> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    for p in &window {
        for name in split_artists(&p.artists) {
            let key = name.to_lowercase();
            let e = artists.entry(key.clone()).or_insert_with(|| {
                order.push(key);
                TopArtist { name, plays: 0, cover_url: p.cover_url.clone() }
            });
            e.plays += 1;
            if e.cover_url.is_none() {
                e.cover_url = p.cover_url.clone();
            }
        }
    }
    let mut top_artists: Vec<TopArtist> = order.into_iter().filter_map(|k| artists.remove(&k)).collect();
    top_artists.sort_by(|a, b| b.plays.cmp(&a.plays)); // estable: en empate, el más reciente
    top_artists.truncate(12);

    // Canciones: misma pista = mismo video (o mismo título+artistas si no hay video).
    let mut tracks: HashMap<String, TopTrack> = HashMap::new();
    let mut torder: Vec<String> = Vec::new();
    for p in &window {
        let key = p.video_id.clone().unwrap_or_else(|| format!("{}\u{1f}{}", p.title.to_lowercase(), p.artists.to_lowercase()));
        tracks
            .entry(key.clone())
            .or_insert_with(|| {
                torder.push(key);
                TopTrack { play: p.clone(), plays: 0 }
            })
            .plays += 1;
    }
    let mut top_tracks: Vec<TopTrack> = torder.into_iter().filter_map(|k| tracks.remove(&k)).collect();
    top_tracks.sort_by(|a, b| b.plays.cmp(&a.plays));
    top_tracks.truncate(10);

    Ok(ProfileSummary {
        since,
        plays: window.len() as i64,
        ms_played: window.iter().map(|p| p.duration_ms).sum(),
        top_artists,
        top_tracks,
        recent,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_in_memory;

    fn play(v: &str, title: &str, artists: &str) -> NewPlay {
        NewPlay {
            track_id: Some(-5),
            video_id: Some(v.into()),
            title: title.into(),
            artists: artists.into(),
            album: None,
            cover_url: Some(format!("https://i.ytimg.com/vi/{v}/mq.jpg")),
            duration_ms: 180_000,
        }
    }

    #[test]
    fn splits_artist_credits() {
        assert_eq!(split_artists("Don Toliver, Tame Impala & FKA twigs"), vec!["Don Toliver", "Tame Impala", "FKA twigs"]);
        assert_eq!(split_artists("A feat. B"), vec!["A", "B"]);
        assert_eq!(split_artists("A, a"), vec!["A"]);
    }

    #[tokio::test]
    async fn summary_counts_artists_and_tracks() {
        let pool = open_in_memory().await.unwrap();
        record_play(&pool, &play("aaaaaaaaaaa", "Uno", "Mac DeMarco")).await.unwrap();
        record_play(&pool, &play("bbbbbbbbbbb", "Dos", "TV Girl, Mac DeMarco")).await.unwrap();
        record_play(&pool, &play("aaaaaaaaaaa", "Uno", "Mac DeMarco")).await.unwrap();

        let s = profile_summary(&pool, 0).await.unwrap();
        assert_eq!(s.plays, 3);
        assert_eq!(s.ms_played, 540_000);
        assert_eq!(s.top_artists[0].name, "Mac DeMarco");
        assert_eq!(s.top_artists[0].plays, 3);
        assert_eq!(s.top_artists[1].name, "TV Girl");
        assert_eq!(s.top_tracks[0].play.title, "Uno");
        assert_eq!(s.top_tracks[0].plays, 2);
        assert_eq!(s.recent.len(), 3);
        // Una pista ad-hoc (id negativo) se guarda sin track_id.
        assert!(s.recent.iter().all(|p| p.track_id.is_none()));

        let future = profile_summary(&pool, now() + 100).await.unwrap();
        assert_eq!(future.plays, 0);
        assert_eq!(future.recent.len(), 3, "los recientes no dependen de la ventana");
    }
}
