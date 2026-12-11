pub mod commands;
pub mod db;
pub mod error;
pub mod spotify;

use sqlx::SqlitePool;
use tauri::Manager;

/// Estado compartido por todos los comandos.
pub struct AppState {
    pub db: SqlitePool,
    pub http: reqwest::Client,
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            // $APPDATA/studio.kxtudios.muiska/ en Windows, ~/.local/share/… en Linux.
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let db_path = dir.join("muiska.db");

            let db = tauri::async_runtime::block_on(db::open(&db_path))?;
            let http = spotify::http_client()?;
            app.manage(AppState { db, http });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::import_spotify_playlist,
            commands::list_playlists,
            commands::get_playlist_tracks,
        ])
        .run(tauri::generate_context!())
        .expect("error al iniciar Muiska");
}
