pub mod audio_proxy;
pub mod commands;
pub mod db;
pub mod error;
pub mod media;
pub mod spotify;
pub mod ytdlp;
pub mod ytm;

use sqlx::SqlitePool;
use tauri::Manager;

/// Estado compartido por todos los comandos.
pub struct AppState {
    pub db: SqlitePool,
    pub http: reqwest::Client,
    pub ytm: ytm::YtMusic,
    pub ytdlp: ytdlp::YtDlp,
    /// Evita resolver la misma URL de audio varias veces en paralelo.
    pub resolve_lock: tokio::sync::Mutex<()>,
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol(audio_proxy::SCHEME, audio_proxy::handle)
        .setup(|app| {
            // $APPDATA/studio.kxtudios.muiska/ en Windows, ~/.local/share/… en Linux.
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;

            let db = tauri::async_runtime::block_on(db::open(&dir.join("muiska.db")))?;
            let http = spotify::http_client()?;
            let ytm = ytm::YtMusic::new(Some(&dir.join("rustypipe")))?;
            let ytdlp = ytdlp::YtDlp::locate(Some(dir.join("yt-dlp-cache")));
            eprintln!("[muiska] yt-dlp: {}", ytdlp.binary().display());
            app.manage(AppState { db, http, ytm, ytdlp, resolve_lock: Default::default() });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::import_spotify_playlist,
            commands::list_playlists,
            commands::get_playlist_tracks,
            commands::prepare_track,
        ])
        .run(tauri::generate_context!())
        .expect("error al iniciar Muiska");
}
