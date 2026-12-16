//! Capa de persistencia SQLite.

mod backup;
mod history;
mod local;
mod media;
mod playlists;

pub use media::{
    CachedStream, TrackInfo, YtMatch, fresh_stream, get_match, invalidate_stream, save_match, save_stream,
    set_track_cover_if_missing, track_info, tracks_without_cover,
};
pub use history::{NewPlay, ProfileSummary, profile_summary, record_play};
pub use backup::{Backup, ImportSummary, clean_app as clean_backup_app, export as export_backup, import as import_backup};
pub use local::{
    NewTrack, add_existing_tracks, add_new_tracks, create_playlist, delete_playlist, move_track, remove_track,
    rename_playlist, ensure_liked,
};
pub use playlists::{PlaylistSummary, TrackRow, get_playlist_tracks, list_playlists, playlist_source, playlist_uris, save_playlist};

use std::path::Path;
use std::str::FromStr;
use std::time::Duration;

use sqlx::SqlitePool;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};

use crate::error::AppResult;

static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("./migrations");

/// Abre (o crea) la base de datos en `path` y aplica migraciones pendientes.
pub async fn open(path: &Path) -> AppResult<SqlitePool> {
    let opts = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(true);
    connect(opts, 4).await
}

/// Base de datos en memoria, para pruebas.
pub async fn open_in_memory() -> AppResult<SqlitePool> {
    let opts = SqliteConnectOptions::from_str("sqlite::memory:")?;
    // Una sola conexión: cada conexión `:memory:` es una base distinta.
    connect(opts, 1).await
}

async fn connect(opts: SqliteConnectOptions, max: u32) -> AppResult<SqlitePool> {
    let opts = opts
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(5));
    let pool = SqlitePoolOptions::new()
        .max_connections(max)
        .connect_with(opts)
        .await?;
    MIGRATOR.run(&pool).await?;
    Ok(pool)
}

pub(crate) fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_default()
}
