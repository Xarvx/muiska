//! Capa de persistencia SQLite.

mod backup;
mod custom_cover;
mod history;
mod local;
mod media;
mod playlists;
mod safety;

pub use media::{
    CachedStream, TrackInfo, YtMatch, drop_stream, fresh_stream, get_match, save_match, save_stream,
    set_track_cover_if_missing, track_info, tracks_without_cover,
};
pub use history::{NewPlay, ProfileSummary, profile_summary, record_play};
pub use backup::{Backup, ImportSummary, clean_app as clean_backup_app, export as export_backup, import as import_backup};
pub use local::{
    NewTrack, Slot, add_existing_tracks, add_new_tracks, create_playlist, delete_playlist, move_track, remove_tracks,
    rename_playlist, ensure_liked,
};
pub use custom_cover::{URL_PREFIX as CUSTOM_COVER_PREFIX, custom_cover, set_playlist_cover};
pub(crate) use safety::insist;
pub use safety::{Opened, daily as daily_copy, open_safe};
pub use playlists::{PlaylistSummary, TrackRow, get_playlist_tracks, list_playlists, playlist_source, playlist_uris, save_playlist, known_tracks, truncated_within, save_track_list};

use std::path::Path;
use std::str::FromStr;
use std::time::Duration;

use sqlx::SqlitePool;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};

use crate::error::AppResult;

fn migrator() -> sqlx::migrate::Migrator {
    let mut m = sqlx::migrate!("./migrations");
    // Volver a una versión anterior de la app no debe impedir abrir la biblioteca.
    m.set_ignore_missing(true);
    m
}

async fn migrate(pool: &SqlitePool) -> AppResult<()> {
    migrator().run(pool).await?;
    Ok(())
}

/// ¿La base existente necesita cambios de esquema de esta versión?
async fn pending_migrations(pool: &SqlitePool) -> AppResult<bool> {
    let known: Option<String> =
        sqlx::query_scalar("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_sqlx_migrations'").fetch_optional(pool).await?;
    if known.is_none() {
        return Ok(false);
    }
    let done: Option<i64> = sqlx::query_scalar("SELECT MAX(version) FROM _sqlx_migrations").fetch_one(pool).await?;
    Ok(migrator().iter().any(|m| m.version > done.unwrap_or(0)))
}

/// Abre (o crea) la base de datos en `path` y aplica migraciones pendientes.
pub async fn open(path: &Path) -> AppResult<SqlitePool> {
    let pool = connect_file(path).await?;
    migrate(&pool).await?;
    Ok(pool)
}

async fn connect_file(path: &Path) -> AppResult<SqlitePool> {
    connect(SqliteConnectOptions::new().filename(path).create_if_missing(true), 4).await
}

/// Base de datos en memoria, para pruebas.
pub async fn open_in_memory() -> AppResult<SqlitePool> {
    let opts = SqliteConnectOptions::from_str("sqlite::memory:")?;
    // Una sola conexión: cada conexión `:memory:` es una base distinta.
    let pool = connect(opts, 1).await?;
    migrate(&pool).await?;
    Ok(pool)
}

async fn connect(opts: SqliteConnectOptions, max: u32) -> AppResult<SqlitePool> {
    // Con el disco saturado, abrir la base o esperar a otra escritura puede tardar más que los 30 s
    // y 5 s de fábrica. Es lentitud, no un fallo: mejor esperar que no arrancar o perder un cambio.
    let opts = opts
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(30));
    Ok(SqlitePoolOptions::new().max_connections(max).acquire_timeout(Duration::from_secs(120)).connect_with(opts).await?)
}

/// Una lista como parámetro de `json_each(?)`: una sola consulta en vez de una por elemento.
pub(crate) fn json<T: serde::Serialize + ?Sized>(list: &T) -> String {
    serde_json::to_string(list).unwrap_or_else(|_| "[]".into())
}

/// Borra lo caducado de las cachés: sin esto solo crecen.
pub async fn purge_caches(pool: &SqlitePool) -> AppResult<()> {
    let ts = now();
    for (sql, before) in [
        ("DELETE FROM stream_cache WHERE expires_at < ?1", ts),
        ("DELETE FROM feed_cache WHERE fetched_at < ?1", ts - 30 * 86_400),
        ("DELETE FROM lyrics_cache WHERE provider IS NULL AND fetched_at < ?1", ts - 7 * 86_400),
    ] {
        sqlx::query(sql).bind(before).execute(pool).await?;
    }
    Ok(())
}

pub(crate) fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_default()
}
