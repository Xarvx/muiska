//! Playlists propias (source = 'local'): crear, renombrar, añadir, quitar, reordenar.
//!
//! Las pistas que vienen de YouTube Music se guardan en `tracks` con la clave
//! `yt:<video_id>` y una coincidencia manual en `yt_matches`, de modo que el
//! resto del núcleo (prepare_track, caché de streams) las trata como cualquier otra.

use std::collections::HashSet;

use serde::Deserialize;
use sqlx::{Sqlite, SqlitePool, Transaction};

use super::playlists::{PlaylistSummary, one as summary};
use super::now;
use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewTrack {
    pub video_id: String,
    pub title: String,
    pub artists: String,
    pub album: Option<String>,
    pub duration_ms: i64,
    pub cover_url: Option<String>,
}

const MAX_NAME: usize = 120;

fn clean_name(name: &str) -> AppResult<String> {
    let n: String = name.trim().chars().take(MAX_NAME).collect();
    if n.is_empty() {
        return Err(AppError::Other("La playlist necesita un nombre".into()));
    }
    Ok(n)
}

/// `source_id` de la playlist especial «Me gusta» (no se renombra ni se borra).
pub const LIKED_ID: &str = "liked";

async fn ensure_local(tx: &mut Transaction<'_, Sqlite>, id: i64) -> AppResult<()> {
    let src: Option<(String,)> = sqlx::query_as("SELECT source FROM playlists WHERE id = ?1")
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?;
    match src {
        Some((s,)) if s == "local" => Ok(()),
        Some(_) => Err(AppError::Other("Las playlists importadas no se pueden editar".into())),
        None => Err(AppError::Other("La playlist no existe".into())),
    }
}

pub(super) async fn order(tx: &mut Transaction<'_, Sqlite>, id: i64) -> AppResult<Vec<i64>> {
    let rows: Vec<(i64,)> =
        sqlx::query_as("SELECT track_id FROM playlist_tracks WHERE playlist_id = ?1 ORDER BY position")
            .bind(id)
            .fetch_all(&mut **tx)
            .await?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

/// Reescribe las posiciones (la clave primaria incluye `position`, así que no se
/// puede desplazar fila a fila sin colisiones transitorias).
pub(super) async fn write_order(tx: &mut Transaction<'_, Sqlite>, id: i64, ids: &[i64]) -> AppResult<()> {
    sqlx::query("DELETE FROM playlist_tracks WHERE playlist_id = ?1").bind(id).execute(&mut **tx).await?;
    sqlx::query("INSERT INTO playlist_tracks (playlist_id, position, track_id) SELECT ?1, key, value FROM json_each(?2)")
        .bind(id)
        .bind(super::json(ids))
        .execute(&mut **tx)
        .await?;
    sqlx::query("UPDATE playlists SET updated_at = ?2 WHERE id = ?1").bind(id).bind(now()).execute(&mut **tx).await?;
    Ok(())
}

pub async fn create_playlist(pool: &SqlitePool, name: &str) -> AppResult<PlaylistSummary> {
    let name = clean_name(name)?;
    let ts = now();
    let (id,): (i64,) = sqlx::query_as(
        "INSERT INTO playlists (source, source_id, name, imported_at, updated_at)
         VALUES ('local', 'local-' || hex(randomblob(8)), ?1, ?2, ?2) RETURNING id",
    )
    .bind(&name)
    .bind(ts)
    .fetch_one(pool)
    .await?;
    summary(pool, id).await
}

/// Devuelve la playlist «Me gusta», creándola la primera vez.
pub async fn ensure_liked(pool: &SqlitePool) -> AppResult<PlaylistSummary> {
    let ts = now();
    let (id,): (i64,) = sqlx::query_as(
        "INSERT INTO playlists (source, source_id, name, imported_at, updated_at)
         VALUES ('local', ?1, 'Me gusta', ?2, ?2)
         ON CONFLICT (source, source_id) DO UPDATE SET source = source
         RETURNING id",
    )
    .bind(LIKED_ID)
    .bind(ts)
    .fetch_one(pool)
    .await?;
    summary(pool, id).await
}

async fn is_liked(tx: &mut Transaction<'_, Sqlite>, id: i64) -> AppResult<bool> {
    let r: Option<(String,)> = sqlx::query_as("SELECT source_id FROM playlists WHERE id = ?1")
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?;
    Ok(r.is_some_and(|(s,)| s == LIKED_ID))
}

pub async fn rename_playlist(pool: &SqlitePool, id: i64, name: &str) -> AppResult<PlaylistSummary> {
    let name = clean_name(name)?;
    let mut tx = pool.begin().await?;
    ensure_local(&mut tx, id).await?;
    if is_liked(&mut tx, id).await? {
        return Err(AppError::Other("«Me gusta» no se puede renombrar".into()));
    }
    sqlx::query("UPDATE playlists SET name = ?2, updated_at = ?3 WHERE id = ?1")
        .bind(id)
        .bind(&name)
        .bind(now())
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    summary(pool, id).await
}

/// Borra cualquier playlist (importada o propia). Las pistas quedan en `tracks`
/// por si otra playlist las usa; se limpian las huérfanas (las descargadas conservan sus datos).
pub async fn delete_playlist(pool: &SqlitePool, id: i64) -> AppResult<()> {
    let mut tx = pool.begin().await?;
    if is_liked(&mut tx, id).await? {
        return Err(AppError::Other("«Me gusta» no se puede eliminar".into()));
    }
    sqlx::query("DELETE FROM playlists WHERE id = ?1").bind(id).execute(&mut *tx).await?;
    sqlx::query(
        "DELETE FROM tracks WHERE id NOT IN (SELECT track_id FROM playlist_tracks)
           AND id NOT IN (SELECT m.track_id FROM yt_matches m JOIN downloads d ON d.video_id = m.video_id)",
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Añade pistas de YouTube Music al final. Ignora las que ya están en la playlist.
pub async fn add_new_tracks(pool: &SqlitePool, id: i64, tracks: &[NewTrack]) -> AppResult<PlaylistSummary> {
    let mut tx = pool.begin().await?;
    ensure_local(&mut tx, id).await?;
    let mut ids = order(&mut tx, id).await?;
    let mut present: HashSet<i64> = ids.iter().copied().collect();
    let ts = now();

    for t in tracks {
        let (track_id,): (i64,) = sqlx::query_as(
            "INSERT INTO tracks (spotify_uri, title, artists, album, duration_ms, cover_url, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
             ON CONFLICT (spotify_uri) DO UPDATE SET
                 cover_url = COALESCE(tracks.cover_url, excluded.cover_url), updated_at = excluded.updated_at
             RETURNING id",
        )
        .bind(format!("yt:{}", t.video_id))
        .bind(&t.title)
        .bind(&t.artists)
        .bind(&t.album)
        .bind(t.duration_ms.max(0))
        .bind(&t.cover_url)
        .bind(ts)
        .fetch_one(&mut *tx)
        .await?;

        // Coincidencia fija (manual): ya sabemos exactamente qué video es.
        sqlx::query(
            "INSERT INTO yt_matches (track_id, video_id, matched_title, matched_artist, duration_ms, score, manual, resolved_at, cover_url)
             VALUES (?1, ?2, ?3, ?4, ?5, 1.0, 1, ?6, ?7)
             ON CONFLICT (track_id) DO NOTHING",
        )
        .bind(track_id)
        .bind(&t.video_id)
        .bind(&t.title)
        .bind(&t.artists)
        .bind(t.duration_ms)
        .bind(ts)
        .bind(&t.cover_url)
        .execute(&mut *tx)
        .await?;

        if present.insert(track_id) {
            ids.push(track_id);
        }
    }
    write_order(&mut tx, id, &ids).await?;
    tx.commit().await?;
    summary(pool, id).await
}

/// Añade pistas que ya existen en la base (p. ej. de una playlist importada).
pub async fn add_existing_tracks(pool: &SqlitePool, id: i64, track_ids: &[i64]) -> AppResult<PlaylistSummary> {
    let mut tx = pool.begin().await?;
    ensure_local(&mut tx, id).await?;
    let mut ids = order(&mut tx, id).await?;
    let exist: Vec<(i64,)> = sqlx::query_as("SELECT t.id FROM json_each(?1) j JOIN tracks t ON t.id = j.value ORDER BY j.key")
        .bind(super::json(track_ids))
        .fetch_all(&mut *tx)
        .await?;
    let mut present: HashSet<i64> = ids.iter().copied().collect();
    ids.extend(exist.into_iter().map(|r| r.0).filter(|t| present.insert(*t)));
    write_order(&mut tx, id, &ids).await?;
    tx.commit().await?;
    summary(pool, id).await
}

/// Una pista de la lista tal como la ve el usuario: dónde estaba y cuál era.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Slot {
    pub position: i64,
    pub track_id: i64,
}

impl Slot {
    /// Dónde está ahora: normalmente en su sitio, pero la lista pudo cambiar mientras tanto.
    fn find(&self, ids: &[i64]) -> Option<usize> {
        let at = usize::try_from(self.position).ok().filter(|&i| ids.get(i) == Some(&self.track_id));
        at.or_else(|| ids.iter().position(|t| *t == self.track_id))
    }
}

fn moved_away() -> AppError {
    AppError::Other("Esa canción ya no está en la playlist".into())
}

pub async fn remove_tracks(pool: &SqlitePool, id: i64, slots: &[Slot]) -> AppResult<PlaylistSummary> {
    let mut tx = pool.begin().await?;
    ensure_local(&mut tx, id).await?;
    let ids = order(&mut tx, id).await?;
    let gone: HashSet<usize> = slots.iter().filter_map(|s| s.find(&ids)).collect();
    if gone.is_empty() {
        return Err(moved_away());
    }
    let left: Vec<i64> = ids.into_iter().enumerate().filter(|(i, _)| !gone.contains(i)).map(|(_, t)| t).collect();
    write_order(&mut tx, id, &left).await?;
    tx.commit().await?;
    summary(pool, id).await
}

pub async fn move_track(pool: &SqlitePool, id: i64, slot: Slot, to: i64) -> AppResult<()> {
    let mut tx = pool.begin().await?;
    ensure_local(&mut tx, id).await?;
    let mut ids = order(&mut tx, id).await?;
    let from = slot.find(&ids).ok_or_else(moved_away)?;
    let item = ids.remove(from);
    ids.insert((to.max(0) as usize).min(ids.len()), item);
    write_order(&mut tx, id, &ids).await?;
    tx.commit().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{get_playlist_tracks, open_in_memory};

    fn nt(v: &str) -> NewTrack {
        NewTrack {
            video_id: v.into(),
            title: format!("t-{v}"),
            artists: "a".into(),
            album: None,
            duration_ms: 1000,
            cover_url: Some(format!("https://i.ytimg.com/vi/{v}/mq.jpg")),
        }
    }

    #[tokio::test]
    async fn local_playlist_lifecycle() {
        let pool = open_in_memory().await.unwrap();
        let pl = create_playlist(&pool, "  Mix  ").await.unwrap();
        assert_eq!((pl.name.as_str(), pl.source.as_str(), pl.track_count), ("Mix", "local", 0));
        assert!(create_playlist(&pool, "   ").await.is_err());

        let s = add_new_tracks(&pool, pl.id, &[nt("aaaaaaaaaaa"), nt("bbbbbbbbbbb"), nt("ccccccccccc")]).await.unwrap();
        assert_eq!(s.track_count, 3);
        assert_eq!(s.cover_url.as_deref(), Some("https://i.ytimg.com/vi/aaaaaaaaaaa/mq.jpg"));
        // Duplicados ignorados.
        assert_eq!(add_new_tracks(&pool, pl.id, &[nt("aaaaaaaaaaa")]).await.unwrap().track_count, 3);

        let at = async |i: usize| Slot { position: i as i64, track_id: get_playlist_tracks(&pool, pl.id).await.unwrap()[i].id };
        move_track(&pool, pl.id, at(2).await, 0).await.unwrap();
        let rows = get_playlist_tracks(&pool, pl.id).await.unwrap();
        let titles: Vec<_> = rows.iter().map(|r| r.title.as_str()).collect();
        assert_eq!(titles, ["t-ccccccccccc", "t-aaaaaaaaaaa", "t-bbbbbbbbbbb"]);
        assert_eq!(rows[0].video_id.as_deref(), Some("ccccccccccc"), "la coincidencia ya está fijada");
        assert_eq!(rows.iter().map(|r| r.position).collect::<Vec<_>>(), [0, 1, 2]);

        // Aunque la posición ya no sea esa (la lista cambió), se quita la que el usuario eligió.
        let stale = Slot { position: 0, ..at(1).await };
        assert_eq!(remove_tracks(&pool, pl.id, &[stale]).await.unwrap().track_count, 2);
        let titles: Vec<_> = get_playlist_tracks(&pool, pl.id).await.unwrap().into_iter().map(|r| r.title).collect();
        assert_eq!(titles, ["t-ccccccccccc", "t-bbbbbbbbbbb"]);
        assert!(remove_tracks(&pool, pl.id, &[stale]).await.is_err(), "ya no está");

        let r = rename_playlist(&pool, pl.id, "Otro").await.unwrap();
        assert_eq!(r.name, "Otro");

        // Misma pista en dos playlists; al borrar una, la otra la conserva.
        let pl2 = create_playlist(&pool, "Dos").await.unwrap();
        add_existing_tracks(&pool, pl2.id, &[rows[0].id]).await.unwrap();
        delete_playlist(&pool, pl.id).await.unwrap();
        assert_eq!(get_playlist_tracks(&pool, pl2.id).await.unwrap().len(), 1);
        delete_playlist(&pool, pl2.id).await.unwrap();
        let (n,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM tracks").fetch_one(&pool).await.unwrap();
        assert_eq!(n, 0, "no quedan pistas huérfanas");
    }

    #[tokio::test]
    async fn downloaded_tracks_keep_their_data_after_deleting_the_playlist() {
        let pool = open_in_memory().await.unwrap();
        let pl = create_playlist(&pool, "Mix").await.unwrap();
        add_new_tracks(&pool, pl.id, &[nt("aaaaaaaaaaa"), nt("bbbbbbbbbbb")]).await.unwrap();
        sqlx::query("INSERT INTO downloads (video_id, path, bytes, created_at) VALUES ('aaaaaaaaaaa', 'aaaaaaaaaaa.webm', 1, 0)").execute(&pool).await.unwrap();
        delete_playlist(&pool, pl.id).await.unwrap();
        let left: Vec<(String,)> = sqlx::query_as("SELECT title FROM tracks").fetch_all(&pool).await.unwrap();
        assert_eq!(left, [("t-aaaaaaaaaaa".to_string(),)]);
    }

    #[tokio::test]
    async fn liked_playlist_is_unique_and_protected() {
        let pool = open_in_memory().await.unwrap();
        let a = ensure_liked(&pool).await.unwrap();
        let b = ensure_liked(&pool).await.unwrap();
        assert_eq!((a.id, a.name.as_str(), a.source_id.as_str()), (b.id, "Me gusta", "liked"));
        assert!(rename_playlist(&pool, a.id, "otro").await.is_err());
        assert!(delete_playlist(&pool, a.id).await.is_err());
        let s = add_new_tracks(&pool, a.id, &[nt("aaaaaaaaaaa")]).await.unwrap();
        assert_eq!(s.track_count, 1);
    }

    #[tokio::test]
    async fn imported_playlists_are_read_only() {
        let pool = open_in_memory().await.unwrap();
        let (id,): (i64,) = sqlx::query_as(
            "INSERT INTO playlists (source, source_id, name, imported_at, updated_at) VALUES ('spotify','x','S',0,0) RETURNING id",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(rename_playlist(&pool, id, "no").await.is_err());
        assert!(add_new_tracks(&pool, id, &[nt("aaaaaaaaaaa")]).await.is_err());
    }
}
