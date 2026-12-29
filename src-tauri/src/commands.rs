//! Comandos IPC expuestos al frontend del núcleo (no a los temas externos).

use tauri::State;

use crate::AppState;
use crate::db::{self, PlaylistSummary, TrackRow};
use crate::error::{AppError, AppResult};
use crate::ytm::browse::{Collection, SearchResults};
use crate::{media, spotify};

/// Importa (o re-sincroniza) una playlist pública de Spotify.
#[tauri::command]
pub async fn import_spotify_playlist(state: State<'_, AppState>, url: String) -> AppResult<PlaylistSummary> {
    let playlist = spotify::fetch_playlist(&state.http, &url).await?;
    db::save_playlist(&state.db, &playlist).await
}

/// Canciones que Spotify dice que tiene una playlist pública (la importación trae hasta 100).
#[tauri::command]
pub async fn spotify_playlist_total(state: State<'_, AppState>, url: String) -> AppResult<Option<u32>> {
    spotify::playlist_total(&state.http, &url).await
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackListResult {
    pub playlist: PlaylistSummary,
    /// Se completó una playlist que se había importado a medias.
    pub completed: bool,
    /// Canciones que Spotify no quiso dar.
    pub failed: usize,
}

/// Tope de enlaces por importación.
const MAX_LINKS: usize = 10_000;
/// Fallos de red seguidos con los que se da por perdida la conexión.
const MAX_OFFLINE: usize = 12;

/// Importa canciones sueltas de Spotify por su id, sin límite de 100. Si son las de una playlist
/// importada a medias, la completa. Progreso: evento `import-progress` `{ done, total }`.
#[tauri::command]
pub async fn import_spotify_tracks(app: tauri::AppHandle, state: State<'_, AppState>, ids: Vec<String>, name: String) -> AppResult<TrackListResult> {
    use tauri::Emitter;
    let mut seen = std::collections::HashSet::new();
    let uris: Vec<String> = ids
        .into_iter()
        .filter(|i| spotify::is_base62_id(i))
        .map(|i| format!("spotify:track:{i}"))
        .filter(|u| seen.insert(u.clone()))
        .take(MAX_LINKS)
        .collect();
    if uris.is_empty() {
        return Err(AppError::Other("No hay enlaces de canciones en ese texto".into()));
    }
    let target = db::truncated_within(&state.db, &seen).await?;
    let known = db::known_tracks(&state.db, &uris).await?;
    let missing: Vec<&String> = uris.iter().filter(|u| !known.contains_key(*u)).collect();
    let total = missing.len();
    let mut fetched = Vec::with_capacity(total);
    let (mut done, mut failed, mut last) = (0usize, 0usize, None);
    let mut offline = 0;
    // De seis en seis: rápido sin agobiar a Spotify.
    let gate = std::sync::Arc::new(tokio::sync::Semaphore::new(6));
    let mut set = tokio::task::JoinSet::new();
    for u in missing {
        let (http, gate, id) = (state.http.clone(), gate.clone(), u.rsplit(':').next().unwrap_or_default().to_owned());
        set.spawn(async move {
            let _slot = gate.acquire_owned().await;
            spotify::fetch_track(&http, &id).await.map(|mut t| {
                // Spotify puede redirigir a otra edición: manda el id pedido.
                t.uri = format!("spotify:track:{id}");
                t
            })
        });
    }
    while let Some(r) = set.join_next().await {
        done += 1;
        match r {
            Ok(Ok(t)) => {
                offline = 0;
                fetched.push(t);
            }
            Ok(Err(e)) => {
                failed += 1;
                offline = if matches!(e, AppError::Offline(_) | AppError::Http(_)) { offline + 1 } else { 0 };
                last = Some(e);
            }
            Err(_) => failed += 1,
        }
        // Se fue la conexión: no se hace esperar por las que quedan; al pegarlas otra vez siguen.
        if offline >= MAX_OFFLINE {
            failed += total - done;
            set.shutdown().await;
        }
        let _ = app.emit("import-progress", serde_json::json!({ "done": done, "total": total }));
    }
    if fetched.is_empty() && known.is_empty() {
        return Err(last.unwrap_or_else(|| AppError::Other("Spotify no dio ninguna de esas canciones".into())));
    }
    let name = name.trim();
    let name = if name.is_empty() { "Canciones de Spotify" } else { name };
    let playlist = db::save_track_list(&state.db, target, name, &uris, &fetched, offline >= MAX_OFFLINE).await?;
    Ok(TrackListResult { playlist, completed: target.is_some(), failed })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResyncResult {
    pub playlist: PlaylistSummary,
    pub added: usize,
    pub removed: usize,
}

/// Vuelve a leer una playlist importada de Spotify. Las coincidencias con YouTube Music de
/// las pistas que siguen se conservan (van por pista, no por playlist).
#[tauri::command]
pub async fn resync_playlist(state: State<'_, AppState>, playlist_id: i64) -> AppResult<ResyncResult> {
    let (source, source_id) = db::playlist_source(&state.db, playlist_id).await?;
    if source != "spotify" {
        return Err(AppError::Other("Solo se pueden sincronizar las playlists importadas de Spotify".into()));
    }
    let before: std::collections::HashSet<String> = db::playlist_uris(&state.db, playlist_id).await?.into_iter().collect();
    let fetched = spotify::fetch_playlist(&state.http, &format!("spotify:playlist:{source_id}")).await?;
    let playlist = db::save_playlist(&state.db, &fetched).await?;
    let after: std::collections::HashSet<String> = db::playlist_uris(&state.db, playlist.id).await?.into_iter().collect();
    Ok(ResyncResult {
        added: after.difference(&before).count(),
        removed: before.difference(&after).count(),
        playlist,
    })
}

/// Encola descargas para escuchar sin conexión (eventos `download-queue` y `download-progress`).
#[tauri::command]
pub async fn download_tracks(app: tauri::AppHandle, items: Vec<crate::downloads::Item>) {
    crate::downloads::enqueue(&app, items).await;
}

/// Descargas en cola o en marcha, para pintarlas al cargar la interfaz.
#[tauri::command]
pub fn pending_downloads(state: State<'_, AppState>) -> Vec<crate::downloads::Entry> {
    state.downloads.pending()
}

#[tauri::command]
pub async fn list_downloads(state: State<'_, AppState>) -> AppResult<Vec<crate::downloads::Download>> {
    crate::downloads::list(&state.db).await
}

/// Cancela descargas en cola o en marcha (claves `t:<id>` / `v:<videoId>`); sin claves, todas.
#[tauri::command]
pub async fn cancel_downloads(app: tauri::AppHandle, keys: Vec<String>) -> AppResult<usize> {
    crate::downloads::cancel(&app, &keys).await
}

/// Borra descargas; sin ids, todas. Devuelve cuántas.
#[tauri::command]
pub async fn delete_downloads(state: State<'_, AppState>, video_ids: Vec<String>) -> AppResult<usize> {
    crate::downloads::remove(&state.db, &video_ids).await
}

/// Letra de una canción (caché o proveedores públicos). `None` si nadie la tiene.
#[tauri::command]
pub async fn get_lyrics(state: State<'_, AppState>, query: crate::lyrics::Query, force: Option<bool>) -> AppResult<Option<crate::lyrics::Lyrics>> {
    crate::lyrics::get(&state.db, &state.http, &state.ytm, &query, force.unwrap_or(false)).await
}

#[tauri::command]
pub async fn list_playlists(state: State<'_, AppState>) -> AppResult<Vec<PlaylistSummary>> {
    db::list_playlists(&state.db).await
}

/// Una precarga (`ahead`) no le quita el turno a la canción que se acaba de pulsar.
// En el montón: un futuro grande dentro de un comando infla la pila del hilo principal (ver `ytm::calm`).
fn in_turn<'a, F: Future + Send + 'a>(ahead: bool, work: F) -> std::pin::Pin<Box<dyn Future<Output = F::Output> + Send + 'a>> {
    if ahead { Box::pin(crate::ytdlp::later(work)) } else { Box::pin(work) }
}

/// Busca la pista en YouTube Music (si hace falta) y cachea su URL de audio.
/// La UI reproduce después `stream://localhost/<videoId>`. El comienzo de una precarga (`ahead`)
/// se pide aparte, con [`warm_audio`], cuando lo que suena tenga margen.
#[tauri::command]
pub async fn prepare_track(state: State<'_, AppState>, track_id: i64, ahead: Option<bool>) -> AppResult<media::PreparedTrack> {
    let ahead = ahead.unwrap_or(false);
    in_turn(ahead, media::prepare_track(&state, track_id, !ahead)).await
}

#[tauri::command]
pub async fn get_playlist_tracks(state: State<'_, AppState>, playlist_id: i64) -> AppResult<Vec<TrackRow>> {
    db::get_playlist_tracks(&state.db, playlist_id).await
}

#[tauri::command]
pub async fn search_ytm(state: State<'_, AppState>, query: String) -> AppResult<SearchResults> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(SearchResults::default());
    }
    state.ytm.search_all(q).await
}

/// Más resultados de un solo tipo: "tracks" | "albums" | "artists" | "playlists".
#[tauri::command]
pub async fn search_ytm_kind(state: State<'_, AppState>, kind: String, query: String, limit: usize) -> AppResult<SearchResults> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(SearchResults::default());
    }
    state.ytm.search_kind(&kind, q, limit).await
}

/// Artista de YouTube Music con este nombre exacto, si lo hay (Perfil → artistas).
#[tauri::command]
pub async fn find_artist(state: State<'_, AppState>, name: String) -> AppResult<Option<crate::ytm::browse::YtArtist>> {
    state.ytm.find_artist(name.trim()).await
}

/// `kind`: "album" | "playlist" | "artist".
#[tauri::command]
pub async fn open_collection(state: State<'_, AppState>, kind: String, id: String) -> AppResult<Collection> {
    match kind.as_str() {
        "album" => state.ytm.open_album(&id).await,
        "playlist" => state.ytm.open_playlist(&id).await,
        "artist" => state.ytm.open_artist(&id).await,
        "radio" => state.ytm.open_radio(&id, None).await,
        other => Err(AppError::Other(format!("Tipo desconocido: {other}"))),
    }
}

#[tauri::command]
pub async fn prepare_video(
    state: State<'_, AppState>,
    video_id: String,
    cover_url: Option<String>,
    ahead: Option<bool>,
) -> AppResult<media::PreparedTrack> {
    let ahead = ahead.unwrap_or(false);
    in_turn(ahead, media::prepare_video(&state, &video_id, cover_url, !ahead)).await
}

// ---------- Playlists propias ----------

#[tauri::command]
pub async fn create_playlist(state: State<'_, AppState>, name: String) -> AppResult<PlaylistSummary> {
    db::create_playlist(&state.db, &name).await
}

#[tauri::command]
pub async fn rename_playlist(state: State<'_, AppState>, playlist_id: i64, name: String) -> AppResult<PlaylistSummary> {
    db::rename_playlist(&state.db, playlist_id, &name).await
}

/// Portada propia: imagen en base64, o nada para volver a la de siempre.
#[tauri::command]
pub async fn set_playlist_cover(state: State<'_, AppState>, playlist_id: i64, image: Option<String>) -> AppResult<PlaylistSummary> {
    db::set_playlist_cover(&state.db, playlist_id, image.as_deref()).await
}

#[tauri::command]
pub async fn delete_playlist(state: State<'_, AppState>, playlist_id: i64) -> AppResult<()> {
    db::delete_playlist(&state.db, playlist_id).await
}

/// Añade pistas de YouTube Music (resultados de búsqueda, álbumes…).
#[tauri::command]
pub async fn add_yt_tracks(
    state: State<'_, AppState>,
    playlist_id: i64,
    tracks: Vec<db::NewTrack>,
) -> AppResult<PlaylistSummary> {
    db::add_new_tracks(&state.db, playlist_id, &tracks).await
}

/// Añade pistas que ya están en la base (de otra playlist).
#[tauri::command]
pub async fn add_library_tracks(
    state: State<'_, AppState>,
    playlist_id: i64,
    track_ids: Vec<i64>,
) -> AppResult<PlaylistSummary> {
    db::add_existing_tracks(&state.db, playlist_id, &track_ids).await
}

/// Quita pistas de una playlist propia, todas a la vez.
#[tauri::command]
pub async fn remove_playlist_tracks(state: State<'_, AppState>, playlist_id: i64, slots: Vec<db::Slot>) -> AppResult<PlaylistSummary> {
    db::remove_tracks(&state.db, playlist_id, &slots).await
}

#[tauri::command]
pub async fn move_playlist_track(state: State<'_, AppState>, playlist_id: i64, slot: db::Slot, to: i64) -> AppResult<()> {
    db::move_track(&state.db, playlist_id, slot, to).await
}

/// Playlist especial «Me gusta» (se crea la primera vez).
#[tauri::command]
pub async fn ensure_liked_playlist(state: State<'_, AppState>) -> AppResult<PlaylistSummary> {
    db::ensure_liked(&state.db).await
}

// ---------- Respaldo ----------

/// Guarda un respaldo (biblioteca, historial y los ajustes `app` de la UI) donde el usuario
/// elija con el diálogo del sistema. Devuelve el nombre del archivo, o `None` si canceló.
#[tauri::command]
pub async fn save_backup(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    app: Option<std::collections::BTreeMap<String, String>>,
    date: Option<String>,
) -> AppResult<Option<String>> {
    let b = db::export_backup(&state.db, app).await?;
    let json = serde_json::to_string_pretty(&b).map_err(|e| AppError::Other(e.to_string()))?;
    // La fecha local la pone la UI (Rust solo sabe UTC sin más dependencias).
    let date = date
        .filter(|d| d.len() == 10 && d.chars().all(|c| c.is_ascii_digit() || c == '-'))
        .unwrap_or_else(crate::backup_io::today);
    let name = format!("muiska-respaldo-{date}.json");
    crate::backup_io::save(&window, &name, json).await
}

/// Abre un respaldo con el diálogo del sistema y lo restaura. `None` si el usuario canceló.
/// El resultado trae los ajustes de la UI (`app`) para que el frontend los vuelva a escribir.
#[tauri::command]
pub async fn open_backup(window: tauri::WebviewWindow, state: State<'_, AppState>) -> AppResult<Option<db::ImportSummary>> {
    let Some(json) = crate::backup_io::open(&window).await? else { return Ok(None) };
    let b: db::Backup = serde_json::from_str(&json)
        .map_err(|_| AppError::Other("El archivo no es un respaldo válido de Muiska".into()))?;
    let app = db::clean_backup_app(b.app.clone())?;
    let mut sum = db::import_backup(&state.db, &b).await?;
    sum.app = app;
    // Las recomendaciones salen del historial, que acaba de cambiar.
    crate::recs::invalidate_home(&state.db).await;
    Ok(Some(sum))
}

/// Rellena en segundo plano las carátulas que falten en la playlist (emite `covers-progress`).
#[tauri::command]
pub fn start_cover_fill(app: tauri::AppHandle, playlist_id: i64) {
    crate::covers::start(&app, playlist_id);
}

/// Deja lista de antemano una pista precargada. Los fallos se ignoran.
#[tauri::command]
pub async fn warm_audio(state: State<'_, AppState>, video_id: String) -> AppResult<()> {
    in_turn(true, crate::audio_proxy::warm(&state, &video_id)).await
}

/// Android: orden al reproductor nativo (cargar, pausar, buscar, volumen…).
#[tauri::command]
pub async fn native_call(cmd: String, args: Option<serde_json::Value>) -> AppResult<serde_json::Value> {
    crate::native::call_from_ui(&cmd, args.unwrap_or(serde_json::Value::Object(Default::default()))).await
}

/// URL de audio nueva (ignora la caché): la anterior dio 403 o caducó a mitad de pista.
#[tauri::command]
pub async fn refresh_stream(state: State<'_, AppState>, video_id: String) -> AppResult<media::PreparedTrack> {
    media::renew(&state, &video_id).await
}

/// Versiones de YouTube Music que podrían ser la pista `track_id` (para elegir a mano).
#[tauri::command]
pub async fn match_alternatives(state: State<'_, AppState>, track_id: i64) -> AppResult<Vec<crate::ytm::browse::YtTrack>> {
    let info = db::track_info(&state.db, track_id).await?;
    let wanted = crate::ytm::matching::Wanted { title: &info.title, artists: &info.artists, duration_ms: info.duration_ms.max(0) as u64 };
    let q = crate::ytm::matching::search_query(&wanted);
    Ok(state.ytm.search_kind("tracks", &q, 20).await?.tracks)
}

/// Fija a mano la versión de YouTube Music de una pista (no se vuelve a re-emparejar sola).
#[tauri::command]
pub async fn set_match(state: State<'_, AppState>, track_id: i64, track: crate::ytm::browse::YtTrack) -> AppResult<()> {
    let m = db::YtMatch {
        track_id,
        video_id: track.video_id,
        matched_title: Some(track.title),
        matched_artist: Some(track.artists),
        duration_ms: Some(track.duration_ms),
        score: Some(1.0),
        manual: true,
        cover_url: track.cover_url.clone(),
    };
    db::save_match(&state.db, &m).await?;
    if let Some(url) = track.cover_url {
        db::set_track_cover_if_missing(&state.db, track_id, &url).await?;
    }
    Ok(())
}

/// Versión de yt-dlp en uso y de dónde sale (instalador o actualizada por la app).
#[tauri::command]
pub async fn ytdlp_status(state: State<'_, AppState>) -> AppResult<crate::ytdlp_update::Status> {
    Ok(crate::ytdlp_update::status(&state.ytdlp).await)
}

/// Busca e instala ya la última versión de yt-dlp.
#[tauri::command]
pub async fn ytdlp_update(state: State<'_, AppState>) -> AppResult<Option<crate::ytdlp_update::Outcome>> {
    crate::ytdlp_update::update(&state.http, &state.ytdlp, true).await
}

/// Apunta una escucha en el historial local (el Perfil se construye con esto).
#[tauri::command]
pub async fn record_play(state: State<'_, AppState>, play: db::NewPlay) -> AppResult<()> {
    db::record_play(&state.db, &play).await
}

/// Artistas y canciones más escuchados desde `since` (segundos UNIX) y escuchas recientes.
#[tauri::command]
pub async fn profile_summary(state: State<'_, AppState>, since: i64) -> AppResult<db::ProfileSummary> {
    db::profile_summary(&state.db, since).await
}

// ---------- Descubrir y recomendaciones ----------

/// Idioma de la interfaz: el contenido de descubrimiento (Inicio, géneros) se pide en ese idioma.
#[tauri::command]
pub fn set_content_lang(lang: String) -> bool {
    crate::ytm::set_content_lang(&lang)
}

#[tauri::command]
pub async fn home_feed(state: State<'_, AppState>, force: Option<bool>) -> AppResult<crate::recs::Feed> {
    crate::recs::home(&state.db, &state.ytm, force.unwrap_or(false)).await
}

#[tauri::command]
pub async fn explore_genres(state: State<'_, AppState>) -> AppResult<Vec<crate::ytm::discover::Genre>> {
    crate::recs::genres(&state.db, &state.ytm).await
}

#[tauri::command]
pub async fn explore_genre(state: State<'_, AppState>, id: String) -> AppResult<serde_json::Value> {
    crate::recs::genre(&state.db, &state.ytm, &id).await
}

/// Radio de una canción: para seguir sonando cuando se acaba la cola.
#[tauri::command]
pub async fn radio_tracks(state: State<'_, AppState>, video_id: String) -> AppResult<Vec<crate::ytm::browse::YtTrack>> {
    state.ytm.radio(&video_id).await
}

#[tauri::command]
pub async fn search_suggest(state: State<'_, AppState>, query: String) -> AppResult<Vec<String>> {
    if query.trim().is_empty() {
        return Ok(vec![]);
    }
    state.ytm.suggest(query.trim()).await
}

// ---------- Red local ----------

#[tauri::command(async)]
pub fn lan_status(state: State<'_, AppState>) -> crate::lan::Status {
    state.lan.status()
}

#[tauri::command]
pub async fn lan_enable(app: tauri::AppHandle, state: State<'_, AppState>, on: bool) -> AppResult<crate::lan::Status> {
    state.lan.set_enabled(&app, on).await?;
    Ok(state.lan.status())
}

#[tauri::command(async)]
pub fn lan_set_name(state: State<'_, AppState>, name: String) -> crate::lan::Status {
    state.lan.set_name(&name);
    state.lan.status()
}

#[tauri::command]
pub fn lan_devices(state: State<'_, AppState>) -> Vec<crate::lan::Device> {
    state.lan.devices()
}

#[tauri::command]
pub fn lan_start_pairing(state: State<'_, AppState>) -> String {
    state.lan.start_pairing()
}

#[tauri::command]
pub async fn lan_pair(app: tauri::AppHandle, state: State<'_, AppState>, addr: String, code: String) -> AppResult<crate::lan::Peer> {
    state.lan.pair(&app, &addr, &code).await
}

#[tauri::command]
pub async fn lan_connect(app: tauri::AppHandle, state: State<'_, AppState>, id: String) -> AppResult<()> {
    state.lan.connect(&app, &id).await
}

#[tauri::command]
pub fn lan_send(state: State<'_, AppState>, id: String, msg: serde_json::Value) -> AppResult<()> {
    state.lan.send(&id, &msg)
}

#[tauri::command(async)]
pub fn lan_forget(state: State<'_, AppState>, id: String) {
    state.lan.forget(&id);
}

// ---------- Temas (solo la interfaz del núcleo; los temas no ven estos comandos) ----------
// `(async)`: leen y escriben en disco, y sin eso correrían en el hilo de la ventana.

#[tauri::command(async)]
pub fn theme_list() -> AppResult<Vec<crate::themes::ThemeInfo>> {
    crate::themes::list()
}

/// Archivos de texto de un tema (editor y CSS de los temas que retocan la interfaz).
#[tauri::command(async)]
pub fn theme_files(id: String) -> AppResult<std::collections::BTreeMap<String, String>> {
    crate::themes::files(&id)
}

#[tauri::command(async)]
pub fn theme_read(id: String, path: String) -> AppResult<String> {
    crate::themes::read_text(&id, &path)
}

/// Guarda archivos de texto en un tema propio; `create` falla si el id ya existe.
#[tauri::command(async)]
pub fn theme_save(id: String, files: std::collections::BTreeMap<String, String>, create: Option<bool>) -> AppResult<crate::themes::ThemeInfo> {
    crate::themes::save(&id, &files, create.unwrap_or(false))
}

/// Vista previa del editor de plantillas: siempre en la misma carpeta oculta.
#[tauri::command(async)]
pub fn theme_preview(files: std::collections::BTreeMap<String, String>) -> AppResult<()> {
    crate::themes::save(crate::themes::PREVIEW_ID, &files, false).map(|_| ())
}

#[tauri::command(async)]
pub fn theme_delete(id: String) -> AppResult<()> {
    crate::themes::delete(&id)
}

#[tauri::command(async)]
pub fn theme_duplicate(id: String, name: Option<String>) -> AppResult<crate::themes::ThemeInfo> {
    crate::themes::duplicate(&id, name.as_deref().unwrap_or(""))
}

#[tauri::command]
pub async fn theme_export(window: tauri::WebviewWindow, id: String) -> AppResult<Option<String>> {
    let (name, text) = crate::themes::export(&id)?;
    crate::backup_io::save_as(&window, crate::backup_io::THEME, &name, text).await
}

#[tauri::command]
pub async fn theme_import(window: tauri::WebviewWindow) -> AppResult<Option<crate::themes::ThemeInfo>> {
    let Some(text) = crate::backup_io::open_as(&window, crate::backup_io::THEME).await? else { return Ok(None) };
    crate::themes::import(&text).map(Some)
}

/// Escritorio: abre la carpeta de temas en el explorador de archivos.
#[tauri::command(async)]
pub fn theme_open_folder(app: tauri::AppHandle) -> AppResult<()> {
    use tauri::Manager;
    let dir = app.path().app_data_dir().map_err(|e| AppError::Other(e.to_string()))?.join("themes");
    crate::outside::open(&dir).map_err(|_| AppError::Other(format!("No se pudo abrir la carpeta. Está en {}", dir.display())))
}

// ---------- Actualizaciones y diagnóstico ----------

/// Versión más nueva publicada en GitHub, si la hay.
#[tauri::command]
pub async fn app_update_check(app: tauri::AppHandle) -> AppResult<Option<crate::app_update::Update>> {
    crate::app_update::check(&app).await
}

/// Descarga e instala la versión encontrada (progreso: evento `app-update-progress`).
#[tauri::command]
pub async fn app_update_install(app: tauri::AppHandle) -> AppResult<crate::app_update::Started> {
    crate::app_update::install(&app).await
}

#[tauri::command]
pub async fn app_update_page() -> AppResult<()> {
    crate::app_update::open_page().await
}

/// `restored` / `reset` si la biblioteca estaba dañada al arrancar (se cuenta una vez).
#[tauri::command]
pub fn startup_notice(state: State<'_, AppState>) -> Option<String> {
    state.notice.lock().unwrap_or_else(|e| e.into_inner()).take()
}

/// Versión, sistema y últimas líneas del registro, sin datos personales, para copiar.
#[tauri::command]
pub async fn diagnostics(app: tauri::AppHandle, state: State<'_, AppState>) -> AppResult<String> {
    let ytdlp = state.ytdlp.version().await.unwrap_or_else(|_| "—".into());
    Ok(format!(
        "Muiska {} · {} {} · yt-dlp {ytdlp}\n\n{}",
        app.package_info().version,
        std::env::consts::OS,
        std::env::consts::ARCH,
        crate::applog::tail(200)
    ))
}

/// Error inesperado de la interfaz: al registro.
#[tauri::command(async)]
pub fn log_error(message: String) {
    let m: String = message.chars().take(1000).collect();
    crate::applog!("[ui] {m}");
}
