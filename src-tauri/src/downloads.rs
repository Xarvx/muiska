//! Descargas para escuchar sin conexión (escritorio y Android, mismo código).
//!
//! El audio se baja por trozos con la misma lógica que el proxy de reproducción
//! (`audio_proxy::fetch_chunk`: reintentos y re-resolución con 403) a
//! `$APPDATA/…/downloads/<videoId>.<ext>`. Al reproducir, si hay archivo, se usa ese:
//! en escritorio lo sirve `stream://`, en Android ExoPlayer lo abre como `file://`.
//!
//! La cola se guarda en `download_queue`: si la app se cierra a medias, sigue al abrirla.
//! Eventos: `download-queue` (varias entran en la cola o se cancelan de golpe) y
//! `download-progress` (una avanza, acaba o falla).

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};
use tokio::sync::watch;

use crate::error::{AppError, AppResult};
use crate::{media, AppState};

const CHUNK: u64 = 2 * 1024 * 1024;
const PARALLEL: usize = 2;

static DIR: OnceLock<PathBuf> = OnceLock::new();

/// Carpeta de descargas (se fija al arrancar).
pub fn init(data_dir: &Path) {
    let d = data_dir.join("downloads");
    let _ = std::fs::create_dir_all(&d);
    // Restos de descargas cortadas a medias.
    if let Ok(rd) = std::fs::read_dir(&d) {
        for e in rd.flatten() {
            if e.path().extension().is_some_and(|x| x == "part") {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    let _ = DIR.set(d);
}

pub fn dir() -> Option<&'static Path> {
    DIR.get().map(PathBuf::as_path)
}

#[derive(Debug, Clone, Deserialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    /// Pista de la biblioteca (id > 0): se empareja con YouTube si hace falta.
    pub track_id: Option<i64>,
    pub video_id: Option<String>,
    pub title: String,
    pub artists: String,
}

/// Una descarga y la clave con la que la UI la identifica: `t:<pista>` o `v:<video>`.
#[derive(Debug, Clone)]
struct Job {
    key: String,
    item: Item,
}

impl Job {
    fn new(item: Item) -> Option<Self> {
        let key = match (item.track_id, &item.video_id) {
            (Some(id), _) if id > 0 => format!("t:{id}"),
            (_, Some(v)) => format!("v:{v}"),
            _ => return None,
        };
        Some(Self { key, item })
    }
}

/// Cola de descargas y las que están en marcha.
#[derive(Default)]
pub struct Jobs(Mutex<Queue>);

#[derive(Default)]
struct Queue {
    waiting: VecDeque<Job>,
    /// En marcha; el canal les avisa de que el usuario las canceló.
    running: HashMap<String, watch::Sender<bool>>,
    workers: usize,
}

impl Jobs {
    fn lock(&self) -> MutexGuard<'_, Queue> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Mete en la cola las que no estén ya; devuelve las nuevas. Una que se acaba de cancelar y
    /// aún está parando vuelve a contar como nueva.
    fn add(&self, items: Vec<Item>) -> Vec<Job> {
        let mut q = self.lock();
        let mut have: HashSet<String> = q.waiting.iter().map(|j| j.key.clone()).collect();
        have.extend(q.running.iter().filter(|(_, stop)| !*stop.borrow()).map(|(k, _)| k.clone()));
        let fresh: Vec<Job> = items.into_iter().filter_map(Job::new).filter(|j| have.insert(j.key.clone())).collect();
        q.waiting.extend(fresh.iter().cloned());
        fresh
    }

    /// Cuántos trabajadores más hacen falta (quedan apuntados como en marcha).
    fn hire(&self) -> usize {
        let mut q = self.lock();
        let more = (q.waiting.len() + q.running.len()).min(PARALLEL).saturating_sub(q.workers);
        q.workers += more;
        more
    }

    /// Siguiente descarga, o `None` si no queda trabajo (y el que pregunta se despide).
    fn next(&self) -> Option<(Job, watch::Receiver<bool>)> {
        let mut q = self.lock();
        // La misma clave puede estar todavía parando tras cancelarla: espera su turno.
        let at = q.waiting.iter().position(|j| !q.running.contains_key(&j.key));
        let Some(job) = at.and_then(|i| q.waiting.remove(i)) else {
            q.workers = q.workers.saturating_sub(1);
            return None;
        };
        let (stop, stopped) = watch::channel(false);
        q.running.insert(job.key.clone(), stop);
        Some((job, stopped))
    }

    fn finish(&self, key: &str) {
        self.lock().running.remove(key);
    }

    /// Saca de la cola las de `keys` (sin claves, todas) y avisa a las que están en marcha.
    /// Devuelve las que salen de la cola y cuántas en marcha van a parar.
    fn cancel(&self, keys: &[String]) -> (Vec<Job>, usize) {
        let all = keys.is_empty();
        let keys: HashSet<&str> = keys.iter().map(String::as_str).collect();
        let mut q = self.lock();
        let (out, stay) = std::mem::take(&mut q.waiting).into_iter().partition(|j: &Job| all || keys.contains(j.key.as_str()));
        q.waiting = stay;
        let stopping = q.running.iter().filter(|(k, _)| all || keys.contains(k.as_str())).filter(|(_, stop)| !stop.send_replace(true)).count();
        (Vec::from(out), stopping)
    }

    /// Claves en cola o en marcha, para pintar la interfaz al (re)cargarla.
    pub fn pending(&self) -> Vec<Entry> {
        let q = self.lock();
        let running = q.running.iter().filter(|(_, stop)| !*stop.borrow()).map(|(k, _)| Entry { key: k.clone(), video_id: None });
        running.chain(q.waiting.iter().map(Entry::from)).collect()
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    key: String,
    video_id: Option<String>,
}

impl From<&Job> for Entry {
    fn from(j: &Job) -> Self {
        Self { key: j.key.clone(), video_id: j.item.video_id.clone() }
    }
}

#[derive(Debug, Clone, Serialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Download {
    pub video_id: String,
    pub path: String,
    pub mime: Option<String>,
    pub codec: Option<String>,
    pub bitrate: Option<i64>,
    pub bytes: i64,
    pub title: Option<String>,
    pub artists: Option<String>,
    pub created_at: i64,
    /// De la pista de la biblioteca emparejada con este video, si la hay.
    #[sqlx(default)]
    pub track_id: Option<i64>,
    #[sqlx(default)]
    pub duration_ms: Option<i64>,
    #[sqlx(default)]
    pub cover_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress<'a> {
    key: &'a str,
    video_id: Option<&'a str>,
    /// `downloading` | `done` | `error` | `cancelled`
    state: &'a str,
    received: u64,
    total: Option<u64>,
    error: Option<String>,
}

/// Varias de golpe entran en la cola (`queued`) o salen de ella (`cancelled`).
fn announce(app: &AppHandle, state: &str, jobs: &[Job]) {
    if !jobs.is_empty() {
        let items: Vec<Entry> = jobs.iter().map(Entry::from).collect();
        let _ = app.emit("download-queue", serde_json::json!({ "state": state, "items": items }));
    }
}

/// Encola descargas y vuelve enseguida. Devuelve cuántas no estaban ya en la cola.
pub async fn enqueue(app: &AppHandle, items: Vec<Item>) -> usize {
    let state = app.state::<AppState>();
    let fresh = state.downloads.add(items);
    if let Err(e) = remember(&state.db, &fresh).await {
        crate::applog!("[descargas] la cola no se pudo guardar: {e}"); // se bajan igual
    }
    announce(app, "queued", &fresh);
    for _ in 0..state.downloads.hire() {
        tauri::async_runtime::spawn(work(app.clone()));
    }
    fresh.len()
}

/// Sigue con lo que quedó pendiente la última vez.
pub async fn resume(app: &AppHandle) -> AppResult<()> {
    let state = app.state::<AppState>();
    let left: Vec<Item> = sqlx::query_as("SELECT track_id, video_id, title, artists FROM download_queue ORDER BY rowid").fetch_all(&state.db).await?;
    let n = enqueue(app, left).await;
    if n > 0 {
        crate::applog!("[descargas] siguen {n} pendientes");
    }
    Ok(())
}

/// Cancela descargas en cola o en marcha; sin claves, todas. Devuelve cuántas.
pub async fn cancel(app: &AppHandle, keys: &[String]) -> AppResult<usize> {
    let state = app.state::<AppState>();
    let (out, stopping) = state.downloads.cancel(keys);
    announce(app, "cancelled", &out);
    let gone: Vec<&str> = out.iter().map(|j| j.key.as_str()).collect();
    forget(&state.db, &gone).await?;
    Ok(out.len() + stopping)
}

async fn remember(pool: &SqlitePool, jobs: &[Job]) -> AppResult<()> {
    if jobs.is_empty() {
        return Ok(());
    }
    let rows: Vec<_> = jobs
        .iter()
        .map(|j| serde_json::json!([j.key, j.item.track_id.filter(|id| *id > 0), j.item.video_id, j.item.title, j.item.artists]))
        .collect();
    // Una pista que ya no está en la biblioteca no se puede apuntar (ni descargar): se ignora.
    sqlx::query(
        "INSERT OR IGNORE INTO download_queue (key, track_id, video_id, title, artists, added_at)
         SELECT value ->> 0, value ->> 1, value ->> 2, value ->> 3, value ->> 4, ?2 FROM json_each(?1)
         WHERE value ->> 1 IS NULL OR EXISTS (SELECT 1 FROM tracks WHERE id = value ->> 1)",
    )
    .bind(serde_json::to_string(&rows).unwrap_or_default())
    .bind(crate::db::now())
    .execute(pool)
    .await?;
    Ok(())
}

async fn forget(pool: &SqlitePool, keys: &[&str]) -> AppResult<()> {
    if !keys.is_empty() {
        sqlx::query("DELETE FROM download_queue WHERE key IN (SELECT value FROM json_each(?1))")
            .bind(serde_json::to_string(keys).unwrap_or_default())
            .execute(pool)
            .await?;
    }
    Ok(())
}

/// Baja lo que haya en la cola, de una en una, hasta vaciarla.
async fn work(app: AppHandle) {
    let state = app.state::<AppState>();
    while let Some((job, stopped)) = state.downloads.next() {
        // En su propia tarea: si algo entrara en pánico, solo falla esa descarga.
        let res = {
            let (app, job) = (app.clone(), job.clone());
            tauri::async_runtime::spawn(async move { crate::ytdlp::later(run(&app, &job, stopped)).await }).await
        };
        let res = res.unwrap_or_else(|e| Err(AppError::Other(format!("error interno: {e}"))));
        state.downloads.finish(&job.key);
        let key = job.key.as_str();
        let end = |state, error| Progress { key, video_id: job.item.video_id.as_deref(), state, received: 0, total: None, error };
        // Sin conexión se conserva en la cola: se vuelve a intentar al abrir la app.
        let keep = matches!(res, Err(AppError::Offline(_) | AppError::Http(_)));
        match res {
            Ok(Some((video_id, bytes))) => {
                let done = Progress { key, video_id: Some(&video_id), state: "done", received: bytes, total: Some(bytes), error: None };
                let _ = app.emit("download-progress", done);
            }
            Ok(None) => {
                let _ = app.emit("download-progress", end("cancelled", None));
            }
            Err(e) => {
                crate::applog!("[descargas] {}: {e}", job.item.title);
                let _ = app.emit("download-progress", end("error", Some(e.to_string())));
            }
        }
        if !keep {
            let _ = forget(&state.db, &[key]).await;
        }
    }
}

/// Descarga una pista: su video y cuánto ocupa, o `None` si se canceló. Si algo falla a medias
/// (red, disco lleno…) no deja restos.
async fn run(app: &AppHandle, job: &Job, mut stopped: watch::Receiver<bool>) -> AppResult<Option<(String, u64)>> {
    let state = app.state::<AppState>();
    let mut part = None;
    let res = tokio::select! {
        r = fetch(app, &state, job, &mut part) => r.map(Some),
        r = stopped.wait_for(|stop| *stop) => match r {
            Ok(_) => Ok(None),
            Err(e) => Err(AppError::Other(e.to_string())),
        },
    };
    if let (Err(_) | Ok(None), Some(p)) = (&res, part) {
        let _ = tokio::fs::remove_file(p).await;
    }
    res
}

async fn fetch(app: &AppHandle, state: &AppState, job: &Job, part_out: &mut Option<PathBuf>) -> AppResult<(String, u64)> {
    let dir = dir().ok_or_else(|| AppError::Other("carpeta de descargas no disponible".into()))?;
    // De una pista de la biblioteca, la versión que suena (si ese video desapareció, otra).
    let video_id = match (job.item.track_id, &job.item.video_id) {
        (Some(id), _) if id > 0 => media::track_audio(state, id, false).await?.0.video_id,
        (_, Some(v)) => v.clone(),
        _ => return Err(AppError::Other("pista sin identificador".into())),
    };
    // La misma canción pedida desde dos sitios se baja una vez.
    let lock = state.resolve_lock_for(&format!("d:{video_id}"));
    let _one = lock.lock().await;
    if let Some((d, _)) = local(&state.db, &video_id).await? {
        return Ok((video_id, d.bytes as u64));
    }
    let stream = media::ensure_stream(state, &video_id, false).await?.0;
    let part = dir.join(format!("{video_id}.part"));
    *part_out = Some(part.clone());
    let mut f = tokio::fs::File::create(&part).await?;

    let mut pos: u64 = 0;
    let mut total: Option<u64> = None;
    let mut mime = stream.mime.clone();
    let mut restarts = 0;
    let mut last_emit: Option<Instant> = None;
    while total.is_none_or(|t| pos < t) {
        let chunk = patient_chunk(state, &video_id, pos).await?;
        if total.is_some() && chunk.total.is_some() && chunk.total != total {
            // A media descarga YouTube dio otra URL con otro formato: mezclar los dos no suena.
            restarts += 1;
            if restarts > 2 {
                return Err(AppError::YouTube("YouTube cambió el audio a mitad de la descarga".into()));
            }
            crate::applog!("[descargas] {video_id}: el audio cambió de tamaño, empiezo de nuevo");
            f.set_len(0).await?;
            f.seek(std::io::SeekFrom::Start(0)).await?;
            (pos, total, mime) = (0, None, None);
            continue;
        }
        if chunk.body.is_empty() {
            break;
        }
        total = total.or(chunk.total);
        if mime.is_none() && !chunk.mime.is_empty() {
            mime = Some(chunk.mime);
        }
        f.write_all(&chunk.body).await?;
        pos += chunk.body.len() as u64;
        if last_emit.is_none_or(|t| t.elapsed() > Duration::from_millis(250)) {
            last_emit = Some(Instant::now());
            let now = Progress { key: &job.key, video_id: Some(&video_id), state: "downloading", received: pos, total, error: None };
            let _ = app.emit("download-progress", now);
        }
        // Sin longitud conocida, un trozo corto es el último.
        if total.is_none() && (chunk.body.len() as u64) < CHUNK {
            break;
        }
    }
    f.flush().await?;
    f.sync_all().await?;
    drop(f);
    // Nunca se da por buena una descarga cortada: sonaría a medias y sin arreglo sin conexión.
    if total.is_some_and(|t| pos < t) {
        return Err(AppError::Offline("la descarga se cortó antes de terminar".into()));
    }
    if pos == 0 {
        return Err(AppError::YouTube("el audio llegó vacío".into()));
    }
    // Los datos técnicos, de la URL que se usó al final.
    let used = crate::db::fresh_stream(&state.db, &video_id).await?.unwrap_or(stream);
    let file_name = format!("{video_id}.{}", ext_for(mime.as_deref()));
    tokio::fs::rename(&part, dir.join(&file_name)).await?;
    sqlx::query(
        "INSERT INTO downloads (video_id, path, mime, codec, bitrate, bytes, title, artists, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT (video_id) DO UPDATE SET path = excluded.path, mime = excluded.mime, codec = excluded.codec,
             bitrate = excluded.bitrate, bytes = excluded.bytes, title = excluded.title, artists = excluded.artists,
             created_at = excluded.created_at",
    )
    .bind(&video_id)
    .bind(&file_name)
    .bind(&mime)
    .bind(&used.codec)
    .bind(used.bitrate)
    .bind(pos as i64)
    .bind(&job.item.title)
    .bind(&job.item.artists)
    .bind(crate::db::now())
    .execute(&state.db)
    .await?;
    // Su carátula se guarda aparte sin hacer esperar a la siguiente descarga.
    let (app, id) = (app.clone(), video_id.clone());
    tauri::async_runtime::spawn(async move { pin_cover(&app, &id).await });
    Ok((video_id, pos))
}

/// Un trozo con más paciencia que al reproducir: `fetch_chunk` ya reintenta, y aquí además se
/// espera ante una racha de 403 o un cambio de Wi-Fi a datos.
async fn patient_chunk(state: &AppState, video_id: &str, pos: u64) -> AppResult<crate::audio_proxy::Chunk> {
    let mut tries = 0;
    loop {
        let wait = match crate::audio_proxy::fetch_chunk(state, video_id, pos, pos + CHUNK - 1, None).await {
            Err(AppError::YouTube(_)) if tries < 2 => 2,
            Err(AppError::Offline(_)) if tries < 5 => 3,
            r => return r,
        };
        tries += 1;
        tokio::time::sleep(Duration::from_secs(wait * tries)).await;
    }
}

/// Portada con la que la UI pinta una descarga.
fn cover_of(d: &Download) -> String {
    d.cover_url.clone().unwrap_or_else(|| format!("https://i.ytimg.com/vi/{}/mqdefault.jpg", d.video_id))
}

/// Una sola puesta al día de las carátulas fijas a la vez.
static PINNING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Guarda aparte (fuera de la caché, que se recorta) las carátulas de lo descargado: sin
/// conexión también se ven. Las que ya no hacen falta se borran.
pub async fn pin_covers(app: &AppHandle) {
    let state = app.state::<AppState>();
    let _one = PINNING.lock().await;
    let Ok(dir) = app.path().app_data_dir() else { return };
    let Ok(rows) = list(&state.db).await else { return };
    let urls: Vec<String> = rows.iter().map(cover_of).collect();
    crate::cover_proxy::pin(&state, &dir.join("covers"), &urls).await;
}

/// La carátula de una sola descarga recién hecha.
async fn pin_cover(app: &AppHandle, video_id: &str) {
    let state = app.state::<AppState>();
    let _one = PINNING.lock().await;
    let Ok(dir) = app.path().app_data_dir() else { return };
    if let Ok(Some(d)) = sqlx::query_as::<_, Download>(ONE).bind(video_id).fetch_optional(&state.db).await {
        crate::cover_proxy::pin_one(&state, &dir.join("covers"), &cover_of(&d)).await;
    }
}

fn ext_for(mime: Option<&str>) -> &'static str {
    match mime.unwrap_or("") {
        m if m.contains("mp4") || m.contains("m4a") => "m4a",
        m if m.contains("mpeg") => "mp3",
        _ => "webm",
    }
}

fn mime_for(ext: &str) -> Option<&'static str> {
    match ext {
        "webm" => Some("audio/webm"),
        "m4a" => Some("audio/mp4"),
        "mp3" => Some("audio/mpeg"),
        _ => None,
    }
}

/// Descarga existente, y cuyo archivo sigue entero en disco, con su ruta absoluta.
pub async fn local(pool: &SqlitePool, video_id: &str) -> AppResult<Option<(Download, PathBuf)>> {
    let Some(dir) = dir() else { return Ok(None) };
    let row: Option<Download> = sqlx::query_as("SELECT * FROM downloads WHERE video_id = ?1").bind(video_id).fetch_optional(pool).await?;
    let Some(row) = row else { return Ok(None) };
    let path = dir.join(&row.path);
    match tokio::fs::metadata(&path).await {
        Ok(m) if m.len() == row.bytes as u64 => return Ok(Some((row, path))),
        Ok(m) => {
            // Recortado (disco lleno, apagón…): sonaría a medias.
            crate::applog!("[descargas] {video_id}: el archivo mide {} y debería medir {}; ya no vale", m.len(), row.bytes);
            let _ = tokio::fs::remove_file(&path).await;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {} // alguien borró el archivo
        Err(_) => return Ok(None), // disco no disponible ahora mismo: suena desde la red
    }
    sqlx::query("DELETE FROM downloads WHERE video_id = ?1").bind(video_id).execute(pool).await?;
    Ok(None)
}

/// Descargas con los datos de la pista de la biblioteca o, si ya no está, los del historial.
macro_rules! select_downloads {
    ($tail:literal) => {
        concat!(
            "SELECT d.video_id, d.path, d.mime, d.codec, d.bitrate, d.bytes, COALESCE(d.title, t.title, h.title) AS title,
                    COALESCE(d.artists, t.artists, h.artists) AS artists, d.created_at, t.id AS track_id,
                    COALESCE(NULLIF(t.duration_ms, 0), m.duration_ms, NULLIF(h.duration_ms, 0)) AS duration_ms,
                    COALESCE(t.cover_url, h.cover_url) AS cover_url
             FROM downloads d
             LEFT JOIN yt_matches m ON m.track_id = (SELECT MIN(track_id) FROM yt_matches WHERE video_id = d.video_id)
             LEFT JOIN tracks t ON t.id = m.track_id
             LEFT JOIN play_history h ON h.id = (SELECT MAX(id) FROM play_history WHERE video_id = d.video_id) ",
            $tail
        )
    };
}
const ONE: &str = select_downloads!("WHERE d.video_id = ?1");

pub async fn list(pool: &SqlitePool) -> AppResult<Vec<Download>> {
    Ok(sqlx::query_as(select_downloads!("ORDER BY d.created_at DESC")).fetch_all(pool).await?)
}

/// Borra descargas (archivo y fila). Lista vacía = todas. Devuelve cuántas; las que el sistema
/// no deje borrar siguen en la lista.
pub async fn remove(pool: &SqlitePool, video_ids: &[String]) -> AppResult<usize> {
    let rows: Vec<(String, String)> = if video_ids.is_empty() {
        sqlx::query_as("SELECT video_id, path FROM downloads").fetch_all(pool).await?
    } else {
        sqlx::query_as("SELECT video_id, path FROM downloads WHERE video_id IN (SELECT value FROM json_each(?1))")
            .bind(serde_json::to_string(video_ids).unwrap_or_default())
            .fetch_all(pool)
            .await?
    };
    let mut gone = Vec::with_capacity(rows.len());
    for (id, name) in rows {
        // Solo nombres planos dentro de la carpeta de descargas.
        let flat = !name.contains(['/', '\\']) && !name.contains("..");
        let ok = match dir() {
            Some(dir) if flat => delete_file(&dir.join(&name)).await,
            _ => true,
        };
        if ok {
            gone.push(id);
        }
    }
    sqlx::query("DELETE FROM downloads WHERE video_id IN (SELECT value FROM json_each(?1))")
        .bind(serde_json::to_string(&gone).unwrap_or_default())
        .execute(pool)
        .await?;
    Ok(gone.len())
}

/// `true` si el archivo ya no está. Reintenta un poco: un antivirus puede tenerlo abierto.
async fn delete_file(path: &Path) -> bool {
    for wait in [60, 200, 0] {
        match tokio::fs::remove_file(path).await {
            Ok(()) => return true,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return true,
            Err(e) if wait == 0 => crate::applog!("[descargas] no se pudo borrar un archivo: {e}"),
            Err(_) => tokio::time::sleep(Duration::from_millis(wait)).await,
        }
    }
    false
}

/// Vuelve a apuntar los archivos descargados que la biblioteca no conoce (se recuperó una copia
/// anterior o se empezó de cero): el audio sigue ahí. Devuelve cuántos.
pub async fn adopt(pool: &SqlitePool) -> AppResult<usize> {
    let Some(dir) = dir() else { return Ok(0) };
    let mut files = HashMap::new();
    let mut rd = tokio::fs::read_dir(dir).await?;
    while let Some(e) = rd.next_entry().await? {
        let name = e.file_name().to_string_lossy().into_owned();
        let Some((id, mime)) = name.rsplit_once('.').and_then(|(id, ext)| Some((id.to_owned(), mime_for(ext)?))) else { continue };
        let len = e.metadata().await.map(|m| m.len()).unwrap_or(0);
        if id.len() == 11 && len > 0 {
            files.insert(id, (name, mime, len));
        }
    }
    let known: Vec<(String,)> = sqlx::query_as("SELECT video_id FROM downloads").fetch_all(pool).await?;
    for (id,) in known {
        files.remove(&id);
    }
    for (id, (name, mime, len)) in &files {
        sqlx::query("INSERT OR IGNORE INTO downloads (video_id, path, mime, bytes, created_at) VALUES (?1, ?2, ?3, ?4, ?5)")
            .bind(id)
            .bind(name)
            .bind(mime)
            .bind(*len as i64)
            .bind(crate::db::now())
            .execute(pool)
            .await?;
    }
    if !files.is_empty() {
        crate::applog!("[descargas] recuperadas {} que la biblioteca no conocía", files.len());
    }
    Ok(files.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(track_id: Option<i64>, video_id: Option<&str>) -> Item {
        Item { track_id, video_id: video_id.map(str::to_owned), title: "T".into(), artists: "A".into() }
    }

    #[test]
    fn picks_extension_from_mime() {
        assert_eq!(ext_for(Some("audio/webm; codecs=\"opus\"")), "webm");
        assert_eq!(ext_for(Some("audio/mp4")), "m4a");
        assert_eq!(ext_for(None), "webm");
        for ext in ["webm", "m4a", "mp3"] {
            assert_eq!(ext_for(mime_for(ext)), ext);
        }
    }

    #[test]
    fn queue_dedupes_cancels_and_requeues() {
        let jobs = Jobs::default();
        assert_eq!(jobs.add(vec![item(Some(1), None), item(Some(1), None), item(None, Some("v")), item(None, None)]).len(), 2);
        assert_eq!(jobs.add(vec![item(Some(1), Some("x"))]).len(), 0, "ya estaba en la cola");
        assert_eq!(jobs.hire(), 2);
        assert_eq!(jobs.hire(), 0, "no más trabajadores que descargas a la vez");

        let (first, stopped) = jobs.next().unwrap();
        assert_eq!(first.key, "t:1");
        assert_eq!(jobs.add(vec![item(Some(1), None)]).len(), 0, "ya está en marcha");
        assert_eq!(jobs.pending().len(), 2);

        // Cancelar todo: la que espera sale ya; a la que está en marcha se le avisa (una vez).
        let (out, stopping) = jobs.cancel(&[]);
        assert_eq!((out.len(), stopping), (1, 1));
        assert!(*stopped.borrow());
        assert_eq!(jobs.cancel(&["t:1".into()]).1, 0);
        assert!(jobs.pending().is_empty());

        // Se vuelve a pedir mientras la cancelada aún está parando: espera a que acabe.
        assert_eq!(jobs.add(vec![item(Some(1), None)]).len(), 1);
        assert!(jobs.next().is_none());
        jobs.finish("t:1");
        assert_eq!(jobs.hire(), 0, "sigue vivo el otro trabajador");
        assert_eq!(jobs.next().unwrap().0.key, "t:1");
        jobs.finish("t:1");
        assert!(jobs.next().is_none());
    }

    #[tokio::test]
    async fn queue_survives_a_restart() {
        let pool = crate::db::open_in_memory().await.unwrap();
        let (id,): (i64,) = sqlx::query_as(
            "INSERT INTO tracks (spotify_uri, title, artists, created_at, updated_at) VALUES ('spotify:track:1', 'T', 'A', 0, 0) RETURNING id",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        let jobs: Vec<Job> = [item(Some(id), None), item(None, Some("abc")), item(Some(999), None)].into_iter().filter_map(Job::new).collect();
        remember(&pool, &jobs).await.unwrap();
        remember(&pool, &jobs).await.unwrap();
        let left = async || -> Vec<Item> {
            sqlx::query_as("SELECT track_id, video_id, title, artists FROM download_queue ORDER BY rowid").fetch_all(&pool).await.unwrap()
        };
        let rows = left().await;
        assert_eq!(rows.len(), 2, "sin repetir y sin la pista que ya no existe");
        assert_eq!((rows[0].track_id, rows[1].video_id.as_deref()), (Some(id), Some("abc")));
        forget(&pool, &["v:abc"]).await.unwrap();
        // Al borrar la pista de la biblioteca, su descarga pendiente se va con ella.
        sqlx::query("DELETE FROM tracks").execute(&pool).await.unwrap();
        assert!(left().await.is_empty());
    }
}
