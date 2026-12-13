//! Respaldo portable (JSON): playlists, pistas y coincidencias con YouTube Music.
//! No incluye la caché de URLs de audio (caduca) ni carátulas en disco (se vuelven a bajar).

use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};

use super::now;
use crate::error::{AppError, AppResult};

const FORMAT: &str = "muiska-backup";
const VERSION: u32 = 1;
const MAX_PLAYLISTS: usize = 5_000;
const MAX_TRACKS: usize = 500_000;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Backup {
    pub format: String,
    pub version: u32,
    pub exported_at: i64,
    pub playlists: Vec<BackupPlaylist>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupPlaylist {
    pub source: String,
    pub source_id: String,
    pub name: String,
    pub owner: Option<String>,
    pub cover_url: Option<String>,
    #[serde(default)]
    pub maybe_truncated: bool,
    pub tracks: Vec<BackupTrack>,
}

#[derive(Debug, Serialize, Deserialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct BackupTrack {
    pub spotify_uri: String,
    pub title: String,
    pub artists: String,
    pub album: Option<String>,
    pub duration_ms: i64,
    pub explicit: bool,
    pub cover_url: Option<String>,
    pub video_id: Option<String>,
    pub match_title: Option<String>,
    pub match_artist: Option<String>,
    pub match_duration_ms: Option<i64>,
    pub match_score: Option<f64>,
    pub match_manual: Option<bool>,
    pub match_cover_url: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSummary {
    pub playlists: usize,
    pub tracks: usize,
}

pub async fn export(pool: &SqlitePool) -> AppResult<Backup> {
    let heads: Vec<(i64, String, String, String, Option<String>, Option<String>, bool)> = sqlx::query_as(
        "SELECT id, source, source_id, name, owner, cover_url, maybe_truncated FROM playlists ORDER BY id",
    )
    .fetch_all(pool)
    .await?;

    let mut playlists = Vec::with_capacity(heads.len());
    for (id, source, source_id, name, owner, cover_url, maybe_truncated) in heads {
        let tracks: Vec<BackupTrack> = sqlx::query_as(
            "SELECT t.spotify_uri, t.title, t.artists, t.album, t.duration_ms, t.explicit, t.cover_url,
                    m.video_id, m.matched_title AS match_title, m.matched_artist AS match_artist,
                    m.duration_ms AS match_duration_ms, m.score AS match_score, m.manual AS match_manual,
                    m.cover_url AS match_cover_url
             FROM playlist_tracks pt
             JOIN tracks t ON t.id = pt.track_id
             LEFT JOIN yt_matches m ON m.track_id = t.id
             WHERE pt.playlist_id = ?1 ORDER BY pt.position",
        )
        .bind(id)
        .fetch_all(pool)
        .await?;
        playlists.push(BackupPlaylist { source, source_id, name, owner, cover_url, maybe_truncated, tracks });
    }
    Ok(Backup { format: FORMAT.into(), version: VERSION, exported_at: now(), playlists })
}

/// Restaura: las playlists del archivo sustituyen a las que tengan el mismo
/// `(source, source_id)`; el resto de la biblioteca no se toca.
pub async fn import(pool: &SqlitePool, b: &Backup) -> AppResult<ImportSummary> {
    if b.format != FORMAT {
        return Err(AppError::Other("El archivo no es un respaldo de Muiska".into()));
    }
    if b.version > VERSION {
        return Err(AppError::Other(format!(
            "El respaldo es de una versión más nueva ({}); actualiza Muiska",
            b.version
        )));
    }
    let total: usize = b.playlists.iter().map(|p| p.tracks.len()).sum();
    if b.playlists.len() > MAX_PLAYLISTS || total > MAX_TRACKS {
        return Err(AppError::Other("El respaldo es demasiado grande".into()));
    }

    let ts = now();
    let mut tx = pool.begin().await?;
    for p in &b.playlists {
        if p.name.trim().is_empty() || p.source.is_empty() || p.source_id.is_empty() {
            return Err(AppError::Other("Respaldo dañado: playlist sin nombre o identificador".into()));
        }
        let (pid,): (i64,) = sqlx::query_as(
            "INSERT INTO playlists (source, source_id, name, owner, cover_url, maybe_truncated, imported_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
             ON CONFLICT (source, source_id) DO UPDATE SET
                 name = excluded.name, owner = excluded.owner, cover_url = excluded.cover_url,
                 maybe_truncated = excluded.maybe_truncated, updated_at = excluded.updated_at
             RETURNING id",
        )
        .bind(&p.source)
        .bind(&p.source_id)
        .bind(p.name.trim())
        .bind(&p.owner)
        .bind(&p.cover_url)
        .bind(p.maybe_truncated)
        .bind(ts)
        .fetch_one(&mut *tx)
        .await?;

        sqlx::query("DELETE FROM playlist_tracks WHERE playlist_id = ?1").bind(pid).execute(&mut *tx).await?;

        let mut seen = std::collections::HashSet::new();
        let mut pos = 0i64;
        for t in &p.tracks {
            let (tid,): (i64,) = sqlx::query_as(
                "INSERT INTO tracks (spotify_uri, title, artists, album, duration_ms, explicit, cover_url, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
                 ON CONFLICT (spotify_uri) DO UPDATE SET
                     title = excluded.title, artists = excluded.artists, album = excluded.album,
                     duration_ms = excluded.duration_ms, explicit = excluded.explicit,
                     cover_url = COALESCE(excluded.cover_url, tracks.cover_url), updated_at = excluded.updated_at
                 RETURNING id",
            )
            .bind(&t.spotify_uri)
            .bind(&t.title)
            .bind(&t.artists)
            .bind(&t.album)
            .bind(t.duration_ms.max(0))
            .bind(t.explicit)
            .bind(&t.cover_url)
            .bind(ts)
            .fetch_one(&mut *tx)
            .await?;

            if let Some(video) = &t.video_id {
                sqlx::query(
                    "INSERT INTO yt_matches (track_id, video_id, matched_title, matched_artist, duration_ms, score, manual, resolved_at, cover_url)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                     ON CONFLICT (track_id) DO UPDATE SET
                         video_id = excluded.video_id, matched_title = excluded.matched_title,
                         matched_artist = excluded.matched_artist, duration_ms = excluded.duration_ms,
                         score = excluded.score, manual = excluded.manual, resolved_at = excluded.resolved_at,
                         cover_url = excluded.cover_url",
                )
                .bind(tid)
                .bind(video)
                .bind(&t.match_title)
                .bind(&t.match_artist)
                .bind(t.match_duration_ms)
                .bind(t.match_score)
                .bind(t.match_manual.unwrap_or(false))
                .bind(ts)
                .bind(&t.match_cover_url)
                .execute(&mut *tx)
                .await?;
            }

            // Una misma pista no se repite dentro de la playlist (la clave primaria es la posición).
            if seen.insert(tid) {
                sqlx::query("INSERT INTO playlist_tracks (playlist_id, position, track_id) VALUES (?1, ?2, ?3)")
                    .bind(pid)
                    .bind(pos)
                    .bind(tid)
                    .execute(&mut *tx)
                    .await?;
                pos += 1;
            }
        }
    }
    tx.commit().await?;
    Ok(ImportSummary { playlists: b.playlists.len(), tracks: total })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{add_new_tracks, create_playlist, ensure_liked, get_playlist_tracks, open_in_memory, NewTrack};

    fn nt(v: &str) -> NewTrack {
        NewTrack {
            video_id: v.into(),
            title: format!("t-{v}"),
            artists: "a".into(),
            album: Some("alb".into()),
            duration_ms: 2000,
            cover_url: Some(format!("https://i.ytimg.com/vi/{v}/mq.jpg")),
        }
    }

    #[tokio::test]
    async fn roundtrip_between_databases() {
        let a = open_in_memory().await.unwrap();
        let pl = create_playlist(&a, "Mix").await.unwrap();
        add_new_tracks(&a, pl.id, &[nt("aaaaaaaaaaa"), nt("bbbbbbbbbbb")]).await.unwrap();
        let liked = ensure_liked(&a).await.unwrap();
        add_new_tracks(&a, liked.id, &[nt("bbbbbbbbbbb")]).await.unwrap();

        let json = serde_json::to_string(&export(&a).await.unwrap()).unwrap();

        let b = open_in_memory().await.unwrap();
        let parsed: Backup = serde_json::from_str(&json).unwrap();
        let sum = import(&b, &parsed).await.unwrap();
        assert_eq!((sum.playlists, sum.tracks), (2, 3));

        let list = crate::db::list_playlists(&b).await.unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].source_id, "liked", "«Me gusta» va primero");
        let mix = list.iter().find(|p| p.name == "Mix").unwrap();
        let rows = get_playlist_tracks(&b, mix.id).await.unwrap();
        assert_eq!(rows.iter().map(|r| r.title.as_str()).collect::<Vec<_>>(), ["t-aaaaaaaaaaa", "t-bbbbbbbbbbb"]);
        assert_eq!(rows[1].video_id.as_deref(), Some("bbbbbbbbbbb"), "la coincidencia viaja en el respaldo");

        // Importar dos veces es idempotente.
        import(&b, &parsed).await.unwrap();
        assert_eq!(crate::db::list_playlists(&b).await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn rejects_foreign_or_newer_files() {
        let db = open_in_memory().await.unwrap();
        let mut b = Backup { format: "otra-cosa".into(), version: 1, exported_at: 0, playlists: vec![] };
        assert!(import(&db, &b).await.is_err());
        b.format = FORMAT.into();
        b.version = 99;
        assert!(import(&db, &b).await.is_err());
    }
}
