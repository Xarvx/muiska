#[macro_use]
pub mod applog;
pub mod app_update;
#[cfg(any(target_os = "linux", test))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
mod audio_http;
pub mod audio_proxy;
pub mod commands;
pub mod covers;
pub mod ytdlp_update;
pub mod cover_proxy;
pub mod db;
pub mod error;
pub mod media;
pub mod native;
mod outside;
pub mod backup_io;
pub mod lan;
pub mod lyrics;
pub mod recs;
pub mod romanize;
mod japanese;
pub mod downloads;
pub mod spotify;
pub mod themes;
pub mod ytdlp;
pub mod ytm;
mod visibility;

use std::collections::HashMap;
use std::sync::Arc;

use sqlx::SqlitePool;
use tauri::Manager;

/// Estado compartido por todos los comandos.
pub struct AppState {
    pub db: SqlitePool,
    pub http: reqwest::Client,
    pub ytm: ytm::YtMusic,
    pub ytdlp: ytdlp::YtDlp,
    /// Un candado por video_id: evita resolver la misma URL varias veces en paralelo.
    resolve_locks: std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Estado del relleno de carátulas en segundo plano.
    pub covers: covers::Jobs,
    /// Primeros trozos de audio de las pistas precargadas.
    pub audio_warm: audio_proxy::Warm,
    /// Qué canción suena y por dónde va.
    pub audio_now: audio_proxy::Playing,
    /// Solo Linux: dirección del audio por HTTP, sin el `video_id` (ver `audio_http`).
    pub audio_base: std::sync::OnceLock<String>,
    /// Descargas en marcha.
    pub downloads: downloads::Jobs,
    /// Vinculación con otros equipos de la red local.
    pub lan: lan::Lan,
    /// Versión nueva de Muiska encontrada, si la hay.
    pub updates: app_update::Updates,
    /// La biblioteca se recuperó al arrancar: la UI lo cuenta una vez.
    pub notice: std::sync::Mutex<Option<String>>,
}

impl AppState {
    pub fn new(db: SqlitePool, http: reqwest::Client, ytm: ytm::YtMusic, ytdlp: ytdlp::YtDlp, lan: lan::Lan) -> Self {
        Self { db, http, ytm, ytdlp, resolve_locks: Default::default(), covers: Default::default(), audio_warm: Default::default(), audio_now: Default::default(), audio_base: Default::default(), downloads: Default::default(), lan, updates: Default::default(), notice: Default::default() }
    }

    pub fn resolve_lock_for(&self, video_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut map = self.resolve_locks.lock().unwrap_or_else(|e| e.into_inner());
        // Limpieza barata: descarta candados que nadie está usando.
        if map.len() > 64 {
            map.retain(|_, l| Arc::strong_count(l) > 1);
        }
        map.entry(video_id.to_owned()).or_default().clone()
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    // Una sola copia abierta: dos a la vez compartirían biblioteca, descargas y puertos. La
    // segunda solo trae al frente la primera.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
    }));
    builder
        .plugin(native::plugin())
        .register_asynchronous_uri_scheme_protocol(audio_proxy::SCHEME, audio_proxy::handle)
        .register_asynchronous_uri_scheme_protocol(cover_proxy::SCHEME, cover_proxy::handle)
        .register_asynchronous_uri_scheme_protocol(themes::SCHEME, themes::handle)
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::Resized(_) => visibility::sync(window),
            tauri::WindowEvent::Focused(true) => visibility::focused(window),
            _ => {}
        })
        .setup(|app| {
            let res = setup(app);
            if let Err(e) = &res {
                applog!("[muiska] no se pudo iniciar: {e}");
                // Aún no hay interfaz (ni idioma elegido) con la que contarlo.
                #[cfg(desktop)]
                rfd::MessageDialog::new()
                    .set_level(rfd::MessageLevel::Error)
                    .set_title("Muiska")
                    .set_description(format!("Muiska no se pudo iniciar.\nMuiska couldn't start.\n\n{e}"))
                    .show();
            }
            res
        })
        .invoke_handler(tauri::generate_handler![
            commands::import_spotify_playlist,
            commands::list_playlists,
            romanize::romanize_texts,
            commands::import_spotify_tracks,
            commands::spotify_playlist_total,
            commands::resync_playlist,
            commands::get_lyrics,
            commands::download_tracks,
            commands::list_downloads,
            commands::delete_downloads,
            commands::cancel_downloads,
            commands::pending_downloads,
            commands::get_playlist_tracks,
            commands::prepare_track,
            commands::search_ytm,
            commands::open_collection,
            commands::search_ytm_kind,
            commands::find_artist,
            commands::prepare_video,
            commands::create_playlist,
            commands::rename_playlist,
            commands::set_playlist_cover,
            commands::delete_playlist,
            commands::add_yt_tracks,
            commands::add_library_tracks,
            commands::remove_playlist_tracks,
            commands::move_playlist_track,
            commands::ensure_liked_playlist,
            commands::start_cover_fill,
            commands::warm_audio,
            commands::native_call,
            commands::refresh_stream,
            commands::record_play,
            commands::profile_summary,
            commands::ytdlp_status,
            commands::ytdlp_update,
            commands::match_alternatives,
            commands::set_match,
            commands::save_backup,
            commands::open_backup,
            commands::home_feed,
            commands::set_content_lang,
            commands::explore_genres,
            commands::explore_genre,
            commands::radio_tracks,
            commands::search_suggest,
            commands::lan_status,
            commands::lan_enable,
            commands::lan_set_name,
            commands::lan_devices,
            commands::lan_start_pairing,
            commands::lan_pair,
            commands::lan_connect,
            commands::lan_send,
            commands::lan_forget,
            commands::theme_list,
            commands::theme_files,
            commands::theme_read,
            commands::theme_save,
            commands::theme_preview,
            commands::theme_delete,
            commands::theme_duplicate,
            commands::theme_export,
            commands::theme_import,
            commands::theme_open_folder,
            commands::app_update_check,
            commands::app_update_install,
            commands::app_update_page,
            commands::startup_notice,
            commands::diagnostics,
            commands::log_error,
        ])
        .run(tauri::generate_context!())
        .expect("error al iniciar Muiska");
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    // $APPDATA/studio.kxtudios.muiska/ en Windows, ~/.local/share/… en Linux.
    let dir = app.path().app_data_dir()?;
    std::fs::create_dir_all(&dir)?;
    applog::init(&dir);
    applog!("[muiska] {} en {} ({})", app.package_info().version, std::env::consts::OS, std::env::consts::ARCH);
    app_update::cleanup(app.handle());
    downloads::init(&dir);
    themes::init(&dir);

    let (db, opened) = tauri::async_runtime::block_on(db::open_safe(&dir))?;
    let http = spotify::http_client()?;
    let ytm = ytm::YtMusic::new(Some(&dir.join("rustypipe")))?;
    let ytdlp = ytdlp::YtDlp::locate_with(Some(dir.join("yt-dlp-cache")), Some(dir.join("yt-dlp")));
    applog!("[muiska] yt-dlp: {}", ytdlp.binary().display());
    // Recién instalado no hay yt-dlp: se descarga ya, sin esperar a la comprobación diaria.
    #[cfg(desktop)]
    let ytdlp_missing = !ytdlp.binary().is_file();
    let lan = lan::Lan::load(&dir);
    if lan.enabled() {
        let (lan, handle) = (lan.clone(), app.handle().clone());
        tauri::async_runtime::spawn(async move {
            if let Err(e) = lan.set_enabled(&handle, true).await {
                applog!("[lan] {e}");
            }
        });
    }
    if opened != db::Opened::Fine {
        // La biblioteca es otra, pero lo descargado sigue en su carpeta.
        if let Err(e) = tauri::async_runtime::block_on(downloads::adopt(&db)) {
            applog!("[descargas] no se pudieron recuperar: {e}");
        }
    }
    let state = AppState::new(db, http, ytm, ytdlp, lan);
    *state.notice.lock().unwrap_or_else(|e| e.into_inner()) = match opened {
        db::Opened::Fine => None,
        db::Opened::Restored(_) => Some("restored".into()),
        db::Opened::Reset => Some("reset".into()),
    };
    app.manage(state);
    #[cfg(target_os = "linux")]
    match tauri::async_runtime::block_on(audio_http::start(app.handle().clone())) {
        Ok(base) => app.state::<AppState>().audio_base.set(base).unwrap_or_default(),
        Err(e) => applog!("[audio] sin servidor local, no sonará nada: {e}"),
    }

    // Descargas que quedaron pendientes y mantenimiento de la biblioteca, cuando ya no estorban.
    {
        let (handle, dir) = (app.handle().clone(), dir.clone());
        tauri::async_runtime::spawn(async move {
            let state = handle.state::<AppState>();
            tokio::time::sleep(std::time::Duration::from_secs(8)).await;
            if let Err(e) = downloads::resume(&handle).await {
                applog!("[descargas] no se pudo seguir con las pendientes: {e}");
            }
            tokio::time::sleep(std::time::Duration::from_secs(37)).await;
            if let Err(e) = db::purge_caches(&state.db).await {
                applog!("[base] cachés sin limpiar: {e}");
            }
            if let Err(e) = db::daily_copy(&state.db, &dir).await {
                applog!("[base] sin copia diaria: {e}");
            }
            if let Err(e) = downloads::adopt(&state.db).await {
                applog!("[descargas] sin revisar: {e}");
            }
            downloads::pin_covers(&handle).await;
        });
    }
    // Windows: deja de pintar si un juego o video a pantalla completa tapa a Muiska.
    visibility::watch(app.handle().clone());

    // Caché de carátulas con tope (las menos usadas se borran primero).
    let covers = dir.join("covers");
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(20)).await;
        let _ = tokio::task::spawn_blocking(move || cover_proxy::prune(&covers, cover_proxy::CACHE_LIMIT)).await;
    });

    // Comprobación diaria de yt-dlp, con retraso para no competir con la primera pista.
    #[cfg(desktop)]
    {
        let handle = app.handle().clone();
        tauri::async_runtime::spawn(async move {
            if !ytdlp_missing {
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            }
            let state = handle.state::<AppState>();
            ytdlp_update::tidy(&state.ytdlp).await;
            if let Err(e) = ytdlp_update::update(&state.http, &state.ytdlp, false).await {
                applog!("[yt-dlp] no se pudo comprobar la actualización: {e}");
            }
        });
    }
    Ok(())
}
