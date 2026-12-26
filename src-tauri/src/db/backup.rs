//! Respaldo portable (JSON): playlists, pistas, coincidencias con YouTube Music, historial
//! de escuchas y (desde la versión 2) los ajustes y el perfil de la app.
//! No incluye la caché de URLs de audio (caduca) ni carátulas en disco (se vuelven a bajar).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};

use super::now;
use crate::error::{AppError, AppResult};

const FORMAT: &str = "muiska-backup";
const VERSION: u32 = 2;
const MAX_HISTORY: usize = 1_000_000;
/// Ajustes/perfil de la UI: solo claves `muiska.*`, y poco tamaño (la imagen de perfil
/// ya va recortada a 256 px).
const MAX_APP_BYTES: usize = 4 * 1024 * 1024;
const MAX_PLAYLISTS: usize = 5_000;
const MAX_TRACKS: usize = 500_000;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Backup {
    pub format: String,
    pub version: u32,
    pub exported_at: i64,
    pub playlists: Vec<BackupPlaylist>,
    /// Versión 2+. Los respaldos v1 no lo traen.
    #[serde(default)]
    pub history: Vec<BackupPlay>,
    /// Versión 2+: claves de localStorage de la UI (`muiska.*` → valor).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Serialize, Deserialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct BackupPlay {
    /// Identifica la pista de la biblioteca entre bases de datos (el id local no sirve).
    pub spotify_uri: Option<String>,
    pub video_id: Option<String>,
    pub title: String,
    pub artists: String,
    pub album: Option<String>,
    pub cover_url: Option<String>,
    pub duration_ms: i64,
    pub played_at: i64,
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
    /// Última sincronización/cambio (v2+). Restaurar no la pone a «ahora».
    #[serde(default)]
    pub updated_at: Option<i64>,
    /// Portada elegida por el usuario, en base64 (desde la 0.6.0; las versiones anteriores la ignoran).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_cover: Option<String>,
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
    pub plays: usize,
    /// Ajustes/perfil que la UI debe volver a escribir (ya filtrados).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<BTreeMap<String, String>>,
}

/// Solo pasan claves `muiska.*` y un tamaño razonable.
pub fn clean_app(app: Option<BTreeMap<String, String>>) -> AppResult<Option<BTreeMap<String, String>>> {
    let Some(app) = app else { return Ok(None) };
    let app: BTreeMap<String, String> = app.into_iter().filter(|(k, _)| k.starts_with("muiska.") && k.len() <= 64).collect();
    let size: usize = app.iter().map(|(k, v)| k.len() + v.len()).sum();
    if size > MAX_APP_BYTES {
        return Err(AppError::Other("Los ajustes del respaldo son demasiado grandes".into()));
    }
    Ok(Some(app))
}

pub async fn export(pool: &SqlitePool, app: Option<BTreeMap<String, String>>) -> AppResult<Backup> {
    let heads: Vec<(i64, String, String, String, Option<String>, Option<String>, bool, i64)> = sqlx::query_as(
        "SELECT id, source, source_id, name, owner, cover_url, maybe_truncated, updated_at FROM playlists ORDER BY id",
    )
    .fetch_all(pool)
    .await?;

    let mut playlists = Vec::with_capacity(heads.len());
    for (id, source, source_id, name, owner, cover_url, maybe_truncated, updated_at) in heads {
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
        playlists.push(BackupPlaylist { source, source_id, name, owner, cover_url, maybe_truncated, updated_at: Some(updated_at), custom_cover: super::custom_cover::encoded(pool, id).await?, tracks });
    }
    let history: Vec<BackupPlay> = sqlx::query_as(
        "SELECT t.spotify_uri, h.video_id, h.title, h.artists, h.album, h.cover_url, h.duration_ms, h.played_at
         FROM play_history h LEFT JOIN tracks t ON t.id = h.track_id
         ORDER BY h.played_at",
    )
    .fetch_all(pool)
    .await?;
    Ok(Backup { format: FORMAT.into(), version: VERSION, exported_at: now(), playlists, history, app: clean_app(app)? })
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
    if b.playlists.len() > MAX_PLAYLISTS || total > MAX_TRACKS || b.history.len() > MAX_HISTORY {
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
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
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
        .bind(p.updated_at.filter(|t| *t > 0 && *t <= ts).unwrap_or(ts))
        .fetch_one(&mut *tx)
        .await?;

        match p.custom_cover.as_deref().map(super::custom_cover::decode) {
            Some(Ok(image)) => super::custom_cover::put(&mut tx, pid, image).await?,
            // Una imagen dañada no impide recuperar todo lo demás.
            Some(Err(e)) => crate::applog!("[respaldo] portada de «{}» descartada: {e}", p.name),
            None => {}
        }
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

    // Historial: se suma al que ya hay; una escucha idéntica (mismo momento y pista) no se duplica.
    let mut plays = 0usize;
    for h in &b.history {
        if h.title.trim().is_empty() || h.played_at <= 0 {
            continue;
        }
        let r = sqlx::query(
            "INSERT INTO play_history (track_id, video_id, title, artists, album, cover_url, duration_ms, played_at)
             SELECT (SELECT id FROM tracks WHERE spotify_uri = ?1), ?2, ?3, ?4, ?5, ?6, ?7, ?8
             WHERE NOT EXISTS (SELECT 1 FROM play_history WHERE played_at = ?8 AND title = ?3 AND artists = ?4)",
        )
        .bind(&h.spotify_uri)
        .bind(&h.video_id)
        .bind(&h.title)
        .bind(&h.artists)
        .bind(&h.album)
        .bind(&h.cover_url)
        .bind(h.duration_ms.max(0))
        .bind(h.played_at)
        .execute(&mut *tx)
        .await?;
        plays += r.rows_affected() as usize;
    }

    tx.commit().await?;
    Ok(ImportSummary { playlists: b.playlists.len(), tracks: total, plays, app: None })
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

        crate::db::record_play(
            &a,
            &crate::db::NewPlay {
                track_id: Some(rows_of(&a, pl.id).await[0]),
                video_id: Some("aaaaaaaaaaa".into()),
                title: "t-aaaaaaaaaaa".into(),
                artists: "a".into(),
                album: None,
                cover_url: None,
                duration_ms: 2000,
            },
        )
        .await
        .unwrap();
        let mut app = BTreeMap::new();
        app.insert("muiska.settings".to_string(), "{\"scheme\":\"light\"}".to_string());
        app.insert("otra.clave".to_string(), "no viaja".to_string());

        let json = serde_json::to_string(&export(&a, Some(app)).await.unwrap()).unwrap();

        let b = open_in_memory().await.unwrap();
        let parsed: Backup = serde_json::from_str(&json).unwrap();
        let app = parsed.app.as_ref().unwrap();
        assert_eq!(app.keys().collect::<Vec<_>>(), ["muiska.settings"], "solo claves muiska.*");
        let sum = import(&b, &parsed).await.unwrap();
        assert_eq!((sum.playlists, sum.tracks, sum.plays), (2, 3, 1));

        let list = crate::db::list_playlists(&b).await.unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].source_id, "liked", "«Me gusta» va primero");
        let mix = list.iter().find(|p| p.name == "Mix").unwrap();
        let rows = get_playlist_tracks(&b, mix.id).await.unwrap();
        assert_eq!(rows.iter().map(|r| r.title.as_str()).collect::<Vec<_>>(), ["t-aaaaaaaaaaa", "t-bbbbbbbbbbb"]);
        assert_eq!(rows[1].video_id.as_deref(), Some("bbbbbbbbbbb"), "la coincidencia viaja en el respaldo");

        let (linked,): (Option<i64>,) = sqlx::query_as("SELECT track_id FROM play_history").fetch_one(&b).await.unwrap();
        assert_eq!(linked, Some(rows[0].id), "la escucha se vuelve a enlazar con su pista");

        // Importar dos veces es idempotente (tampoco duplica el historial).
        assert_eq!(import(&b, &parsed).await.unwrap().plays, 0);
        assert_eq!(crate::db::list_playlists(&b).await.unwrap().len(), 2);
    }

    async fn rows_of(db: &SqlitePool, pl: i64) -> Vec<i64> {
        get_playlist_tracks(db, pl).await.unwrap().into_iter().map(|r| r.id).collect()
    }

    #[test]
    fn reads_version_1_files() {
        let v1 = r#"{"format":"muiska-backup","version":1,"exportedAt":1,"playlists":[]}"#;
        let b: Backup = serde_json::from_str(v1).unwrap();
        assert!(b.history.is_empty() && b.app.is_none());
    }

    #[tokio::test]
    async fn rejects_foreign_or_newer_files() {
        let db = open_in_memory().await.unwrap();
        let mut b = Backup { format: "otra-cosa".into(), version: 1, exported_at: 0, playlists: vec![], history: vec![], app: None };
        assert!(import(&db, &b).await.is_err());
        b.format = FORMAT.into();
        b.version = 99;
        assert!(import(&db, &b).await.is_err());
    }
}
