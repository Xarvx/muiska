//! Resolución de URLs de audio con yt-dlp (programa auxiliar / sidecar).
//!
//! rustypipe ya no desofusca las firmas de YouTube, así que delegamos la
//! extracción en yt-dlp, que se actualiza en cuanto YouTube cambia algo.
//! La búsqueda y el catálogo (álbumes, artistas) siguen en rustypipe porque responde en
//! <1 s, pero la búsqueda de coincidencias tiene aquí un respaldo (`search`): si rustypipe
//! se rompe por un cambio de YouTube, reproducir pistas importadas no deja de funcionar.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;
use tokio::sync::{Semaphore, SemaphorePermit};

use crate::db::CachedStream;
use crate::error::{AppError, AppResult};
use crate::ytm::matching::Candidate;

const EXE: &str = if cfg!(windows) { "yt-dlp.exe" } else { "yt-dlp" };
const TIMEOUT: Duration = Duration::from_secs(45);
/// Opus (WebM) primero; AAC (M4A) como respaldo.
const FORMAT: &str = "bestaudio[acodec=opus]/bestaudio[ext=m4a]/bestaudio";
/// Lo que Muiska no puede usar: sin pedir estas listas, cada canción nueva suena ~0,5 s antes.
const SKIP: &str = "youtube:skip=hls,dash,translated_subs";
/// Con una sesión ya dada tampoco hacen falta la página del video ni sus capítulos, comentarios…:
/// otros ~0,9 s menos.
const SKIP_PAGES: &str = "player_skip=webpage,configs,initial_data";
/// Canciones por sesión: YouTube para a los invitados a las ~300 por hora.
const SESSION_USES: u32 = 100;
/// Fallos seguidos con los que se deja de usar sesiones hasta reiniciar la app.
const SESSION_FAILURES: u32 = 3;
/// yt-dlp a la vez como mucho: saltar muchas canciones seguidas no amontona procesos de Python.
const MAX_RUNNING: usize = 4;
/// De ellos, los que pueden ocupar las precargas y las descargas (ver [`later`]).
const MAX_LATER: usize = 2;
/// Windows: CREATE_NO_WINDOW (sin consola parpadeando) | BELOW_NORMAL_PRIORITY_CLASS
/// (un juego o lo que esté en primer plano tiene preferencia; tarda lo mismo con CPU libre).
#[cfg(windows)]
const CREATION_FLAGS: u32 = 0x0800_0000 | 0x0000_4000;

pub struct YtDlp {
    /// Puede cambiar en caliente cuando el actualizador instala una versión nueva.
    bin: std::sync::RwLock<PathBuf>,
    cache_dir: Option<PathBuf>,
    /// Carpeta de copias gestionadas por el actualizador (`$APPDATA/…/yt-dlp/`).
    pub(crate) managed_root: Option<PathBuf>,
    pub(crate) updating: tokio::sync::Mutex<()>,
    running: Semaphore,
    later: Semaphore,
    session: tokio::sync::Mutex<Session>,
}

/// Identificador de visitante con el que se piden las canciones (solo en memoria).
///
/// Que YouTube dé el audio entero o solo el comienzo (ver `audio_proxy::is_truncated`) no depende de
/// la canción, sino de la sesión: con unas recorta todas y con otras ninguna. yt-dlp estrena una en
/// cada consulta, así que un tercio de las canciones había que pedirlas dos veces o más. Con la
/// misma mientras vaya bien, solo pasa al cambiarla.
#[derive(Default)]
struct Session {
    id: Option<String>,
    uses: u32,
    /// Veces seguidas que con sesión falló lo que sin ella funcionó.
    failures: u32,
}

tokio::task_local! {
    /// Lo que se está haciendo puede esperar.
    static LATER: ();
}

/// Para precargas, descargas y demás trabajo de fondo: `work` no ocupa todos los turnos de yt-dlp,
/// así que la canción que se acaba de pulsar no hace cola detrás.
pub async fn later<F: Future>(work: F) -> F::Output {
    LATER.scope((), work).await
}

/// Avisos de YouTube que se pasan solos (límite de peticiones, comprobación anti-bots): cambiar
/// de video por ellos estropearía una buena coincidencia.
pub(crate) fn is_temporary(msg: &str) -> bool {
    let m = msg.to_lowercase();
    ["not a bot", "try again later", "rate-limit", "rate limit", "too many requests", "needs to be reloaded"].iter().any(|p| m.contains(p))
}

/// Errores que significan «este video no se puede reproducir y no va a poderse»: borrado,
/// privado, bloqueado en el país, con edad o solo para miembros. Hay que buscar otro.
pub(crate) fn is_gone_message(line: &str) -> bool {
    if is_temporary(line) {
        return false;
    }
    let l = line.to_lowercase();
    [
        "video unavailable",
        "video is unavailable",
        "video is not available",
        "private video",
        "video is private",
        "has been removed",
        "no longer available",
        "account associated with this video has been terminated",
        "in your country",
        "copyright",
        "confirm your age",
        "age-restricted",
        "members-only",
        "channel's members",
        "music premium",
        "requires payment",
    ]
    .iter()
    .any(|p| l.contains(p))
}

/// Subconjunto del JSON de `yt-dlp -J`.
#[derive(Deserialize)]
struct Info {
    url: Option<String>,
    ext: Option<String>,
    acodec: Option<String>,
    abr: Option<f64>,
    filesize: Option<i64>,
    #[serde(default)]
    http_headers: BTreeMap<String, String>,
    thumbnail: Option<String>,
    #[serde(default)]
    thumbnails: Vec<Thumb>,
}

#[derive(Deserialize)]
struct Thumb {
    url: String,
    width: Option<u32>,
}

/// Resultado de yt-dlp: URL de audio + miniatura del video.
pub struct Resolved {
    pub stream: CachedStream,
    pub thumbnail: Option<String>,
    /// La sesión con la que se pidió; si el audio vino recortado, no sirve ([`YtDlp::drop_session`]).
    pub session: Option<String>,
}

impl YtDlp {
    /// Busca el binario, de más a menos preferido:
    /// 1. `MUISKA_YTDLP` (ruta explícita);
    /// 2. carpeta `yt-dlp/` junto al ejecutable (Windows) o en `usr/libexec/Muiska/` (Linux), o
    ///    `binaries/yt-dlp-dir/` en desarrollo. Es la variante "onedir": arranca en ~1 s, y la de
    ///    un solo archivo se descomprime cada vez (~25 s en Windows);
    /// 3. ejecutable suelto junto al ejecutable o en `binaries/`;
    /// 4. el PATH.
    pub fn locate(cache_dir: Option<PathBuf>) -> Self {
        Self::locate_with(cache_dir, None)
    }

    /// Como [`locate`](Self::locate), pero antes que nada prueba la copia que haya instalado
    /// el actualizador en `managed_root` (ver [`crate::ytdlp_update`]).
    pub fn locate_with(cache_dir: Option<PathBuf>, managed_root: Option<PathBuf>) -> Self {
        let managed = managed_root.as_deref().and_then(crate::ytdlp_update::managed_binary);
        let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf));
        // No en `usr/lib`: al hacer el AppImage, `linuxdeploy` lo revisa entero y falla con las
        // bibliotecas propias de yt-dlp.
        let libexec = exe_dir.as_ref().and_then(|d| Some(d.parent()?.join("libexec/Muiska"))).filter(|_| cfg!(target_os = "linux"));
        let from_env = std::env::var_os("MUISKA_YTDLP").map(PathBuf::from);
        let candidates = from_env
            .into_iter()
            .chain(managed)
            .chain(exe_dir.iter().chain(&libexec).map(|d| d.join("yt-dlp").join(EXE)))
            .chain(dev_dir().map(|d| d.join(EXE)))
            .chain(exe_dir.iter().map(|d| d.join(EXE)))
            .chain(dev_binary());
        let bin = candidates.into_iter().find(|p| p.is_file()).unwrap_or_else(|| PathBuf::from(EXE));
        Self {
            bin: std::sync::RwLock::new(bin),
            cache_dir,
            managed_root,
            updating: Default::default(),
            running: Semaphore::new(MAX_RUNNING),
            later: Semaphore::new(MAX_LATER),
            session: Default::default(),
        }
    }

    pub fn binary(&self) -> PathBuf {
        self.bin.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub(crate) fn set_binary(&self, bin: PathBuf) {
        *self.bin.write().unwrap_or_else(|e| e.into_inner()) = bin;
    }

    /// Espera a que no quede ningún yt-dlp en marcha (el instalador no puede reemplazar un
    /// ejecutable en uso); mientras se conserve el permiso no arranca ninguno más.
    pub async fn drain(&self, max: Duration) -> Option<SemaphorePermit<'_>> {
        tokio::time::timeout(max, self.running.acquire_many(MAX_RUNNING as u32)).await.ok()?.ok()
    }

    /// Lo que puede esperar (ver [`later`]) hace cola aquí; lo demás pasa de largo. El turno dura lo
    /// que se conserve lo que devuelve. Hay que pedirlo antes de coger el candado de una canción: si
    /// se pulsa justo esa, no se queda detrás de una precarga que ni ha empezado.
    pub async fn queue(&self) -> AppResult<Option<SemaphorePermit<'_>>> {
        match LATER.try_with(|()| ()) {
            Ok(()) => Ok(Some(self.later.acquire().await.map_err(closed)?)),
            Err(_) => Ok(None),
        }
    }

    /// La sesión en uso o, si no hay o ya se usó bastante, la que dé `new`. Sin ninguna, yt-dlp
    /// estrena la suya.
    async fn session(&self, new: impl Future<Output = AppResult<String>>) -> Option<String> {
        let mut s = self.session.lock().await;
        if s.failures >= SESSION_FAILURES {
            return None;
        }
        if s.id.is_none() || s.uses >= SESSION_USES {
            // Va dentro de un argumento de yt-dlp, donde `;` y `,` separan opciones.
            let plain = |id: &String| !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_%=".contains(&b));
            s.id = new.await.ok().filter(plain);
            s.uses = 0;
        }
        s.uses += 1;
        s.id.clone()
    }

    /// Esa sesión no sirve: la siguiente canción estrena otra.
    pub async fn drop_session(&self, id: &str) {
        self.session.lock().await.id.take_if(|now| now == id);
    }

    /// Apunta si lo pedido con sesión salió bien.
    async fn session_worked(&self, ok: bool) {
        let mut s = self.session.lock().await;
        s.failures = if ok { 0 } else { s.failures + 1 };
    }

    /// `yt-dlp --version` (p. ej. "2025.12.08").
    pub async fn version(&self) -> AppResult<String> {
        version_of(&self.binary()).await
    }

    /// yt-dlp con lo común a todas las consultas: respuesta en JSON, sin leer la configuración del
    /// usuario, sin consola y con poca prioridad.
    fn command(&self, args: &[&str]) -> tokio::process::Command {
        let mut cmd = tokio::process::Command::new(self.binary());
        cmd.args(["-J", "--no-warnings", "--no-progress", "--ignore-config"]).args(args);
        cmd.stdin(std::process::Stdio::null()).kill_on_drop(true);
        #[cfg(windows)]
        {
            cmd.creation_flags(CREATION_FLAGS);
        }
        cmd
    }

    /// Busca en YouTube con yt-dlp (respaldo de rustypipe). ~3 s por consulta.
    pub async fn search(&self, query: &str, limit: usize) -> AppResult<Vec<Candidate>> {
        if cfg!(target_os = "android") || cfg!(target_os = "ios") {
            return Err(AppError::Unsupported("yt-dlp no está disponible en móvil.".into()));
        }
        let mut cmd = self.command(&["--flat-playlist", "--no-cache-dir"]);
        cmd.arg(format!("ytsearch{limit}:{query}"));
        let _later = self.queue().await?;
        let _turn = self.running.acquire().await.map_err(closed)?;
        let out = tokio::time::timeout(TIMEOUT, cmd.output())
            .await
            .map_err(|_| AppError::YouTube("yt-dlp tardó demasiado buscando".into()))??;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(AppError::YouTube(format!("búsqueda con yt-dlp falló: {}", err.lines().last().unwrap_or("").trim())));
        }
        parse_search(&out.stdout)
    }

    /// La mejor URL de solo audio para `video_id`.
    pub async fn resolve(&self, http: &reqwest::Client, video_id: &str) -> AppResult<Resolved> {
        if cfg!(target_os = "android") || cfg!(target_os = "ios") {
            // En Android lo resuelve NewPipeExtractor en el servicio nativo (`native.rs`).
            return Err(AppError::Unsupported("yt-dlp no está disponible en móvil.".into()));
        }
        let Some(id) = self.session(new_session(http)).await else { return self.ask(video_id, None).await };
        match self.ask(video_id, Some(&id)).await {
            Ok(r) => {
                self.session_worked(true).await;
                Ok(Resolved { session: Some(id), ..r })
            }
            Err(e @ AppError::Offline(_)) => Err(e),
            // Antes de dar la canción por perdida se pregunta sin sesión, como lo hace yt-dlp por su
            // cuenta: podría ser cosa de la sesión, o de un cambio en YouTube o en yt-dlp.
            Err(e) => {
                let r = self.ask(video_id, None).await?;
                crate::applog!("[yt-dlp] {video_id}: con sesión falló y sin ella no ({e})");
                self.drop_session(&id).await;
                self.session_worked(false).await;
                Ok(r)
            }
        }
    }

    /// Ejecuta yt-dlp con la sesión dada o, sin ella, con una que estrena él.
    async fn ask(&self, video_id: &str, session: Option<&str>) -> AppResult<Resolved> {
        let args = session.map_or_else(|| SKIP.to_owned(), |id| format!("{SKIP};visitor_data={id};{SKIP_PAGES}"));
        let mut cmd = self.command(&["--no-playlist", "-f", FORMAT, "--extractor-args", &args]);
        match &self.cache_dir {
            Some(dir) => cmd.arg("--cache-dir").arg(dir),
            None => cmd.arg("--no-cache-dir"),
        };
        cmd.arg(format!("https://music.youtube.com/watch?v={video_id}"));

        let _turn = self.running.acquire().await.map_err(closed)?;
        let out = tokio::time::timeout(TIMEOUT, cmd.output())
            .await
            .map_err(|_| AppError::Offline("YouTube tardó demasiado en responder".into()))?
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    AppError::YouTube("no se encontró yt-dlp (ejecuta `node scripts/fetch-yt-dlp.mjs`)".into())
                } else {
                    AppError::Io(e)
                }
            })?;

        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            let line = err.lines().rev().find(|l| l.contains("ERROR")).unwrap_or(err.trim());
            if is_gone_message(line) {
                return Err(AppError::VideoGone(format!("{video_id}: {}", line.trim())));
            }
            if crate::error::looks_offline(line) {
                return Err(AppError::Offline("no hay conexión con YouTube".into()));
            }
            return Err(AppError::YouTube(format!("{video_id}: {}", line.trim())));
        }

        parse_info(video_id, &out.stdout)
    }
}

fn closed(e: tokio::sync::AcquireError) -> AppError {
    AppError::Other(e.to_string())
}

/// Un identificador de visitante nuevo, como el que recibe un navegador que entra por primera vez.
async fn new_session(http: &reqwest::Client) -> AppResult<String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Answer {
        response_context: Context,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Context {
        visitor_data: String,
    }
    let who = serde_json::json!({ "context": { "client": { "clientName": "WEB", "clientVersion": "2.20250122.04.00", "hl": "en", "gl": "US" } } });
    let ask = http.post("https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false").json(&who).timeout(Duration::from_secs(5));
    let answer: Answer = ask.send().await?.error_for_status()?.json().await?;
    Ok(answer.response_context.visitor_data)
}

#[derive(Deserialize)]
struct SearchInfo {
    #[serde(default)]
    entries: Vec<SearchEntry>,
}

#[derive(Deserialize)]
struct SearchEntry {
    id: String,
    title: Option<String>,
    channel: Option<String>,
    uploader: Option<String>,
    duration: Option<f64>,
}

fn parse_search(json: &[u8]) -> AppResult<Vec<Candidate>> {
    let info: SearchInfo =
        serde_json::from_slice(json).map_err(|e| AppError::YouTube(format!("JSON de búsqueda inesperado: {e}")))?;
    Ok(info
        .entries
        .into_iter()
        .filter(|e| e.id.len() == 11)
        .map(|e| {
            // Los canales de artista llevan " - Topic": es audio generado por YouTube (equivale a "canción").
            let channel = e.channel.or(e.uploader).unwrap_or_default();
            let is_song = channel.ends_with(" - Topic");
            let artist = channel.trim_end_matches(" - Topic").to_owned();
            Candidate {
                cover_url: Some(format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", e.id)),
                video_id: e.id,
                title: e.title.unwrap_or_default(),
                artists: if artist.is_empty() { vec![] } else { vec![artist] },
                duration_ms: e.duration.map(|d| (d * 1000.0) as u64),
                is_song,
            }
        })
        .collect())
}

fn parse_info(video_id: &str, json: &[u8]) -> AppResult<Resolved> {
    let info: Info =
        serde_json::from_slice(json).map_err(|e| AppError::YouTube(format!("JSON de yt-dlp inesperado: {e}")))?;
    let url = info.url.ok_or_else(|| AppError::YouTube(format!("{video_id}: yt-dlp no devolvió URL")))?;

    let expires_at = url_param(&url, "expire")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or_else(|| crate::db::now() + 5 * 3600);

    let mime = match info.ext.as_deref() {
        Some("webm") => "audio/webm",
        Some("m4a" | "mp4") => "audio/mp4",
        Some("mp3") => "audio/mpeg",
        _ => "audio/webm",
    };
    let codec = info.acodec.as_deref().map(|c| match c {
        c if c.starts_with("mp4a") => "aac".to_owned(),
        c => c.to_owned(),
    });
    let user_agent = info.http_headers.get("User-Agent").cloned();
    let headers = (!info.http_headers.is_empty()).then(|| serde_json::to_string(&info.http_headers).unwrap_or_default());
    // JPG más grande con tamaño conocido (WebP no siempre lo decodifica Media Session).
    let thumbnail = info
        .thumbnails
        .iter()
        .filter(|t| t.width.is_some() && t.url.contains(".jpg"))
        .max_by_key(|t| t.width)
        .map(|t| t.url.clone())
        .or(info.thumbnail);

    let stream = CachedStream {
        video_id: video_id.to_owned(),
        url,
        mime: Some(mime.to_owned()),
        codec,
        bitrate: info.abr.map(|k| (k * 1000.0).round() as i64),
        // Solo el tamaño exacto: `filesize_approx` es una estimación y, usada como tope,
        // cortaba la pista a los pocos segundos (el total real llega en Content-Range).
        content_length: info.filesize.filter(|n| *n > 0),
        expires_at,
        user_agent,
        headers,
    };
    Ok(Resolved { stream, thumbnail, session: None })
}

/// Versión de un binario concreto de yt-dlp.
pub(crate) async fn version_of(bin: &Path) -> AppResult<String> {
    let mut cmd = tokio::process::Command::new(bin);
    cmd.arg("--version").stdin(std::process::Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }
    let out = tokio::time::timeout(Duration::from_secs(30), cmd.output())
        .await
        .map_err(|_| AppError::YouTube("yt-dlp --version no respondió".into()))??;
    let v = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    if !out.status.success() || v.is_empty() {
        return Err(AppError::YouTube("yt-dlp no devolvió su versión".into()));
    }
    Ok(v)
}

fn url_param<'a>(url: &'a str, key: &str) -> Option<&'a str> {
    let query = url.split_once('?')?.1;
    query.split('&').find_map(|kv| kv.strip_prefix(key)?.strip_prefix('='))
}

#[cfg(debug_assertions)]
fn dev_dir() -> Option<PathBuf> {
    Some(Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries").join("yt-dlp-dir"))
}

#[cfg(not(debug_assertions))]
fn dev_dir() -> Option<PathBuf> {
    None
}

#[cfg(debug_assertions)]
fn dev_binary() -> Option<PathBuf> {
    let triple = env!("MUISKA_TARGET_TRIPLE");
    let ext = if cfg!(windows) { ".exe" } else { "" };
    Some(Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries").join(format!("yt-dlp-{triple}{ext}")))
}

#[cfg(not(debug_assertions))]
fn dev_binary() -> Option<PathBuf> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn what_you_press_does_not_queue_behind_preloads() {
        async fn waits<T>(turn: impl Future<Output = T>) -> bool {
            tokio::time::timeout(Duration::from_millis(30), turn).await.is_err()
        }
        let y = YtDlp::locate(None);
        let first = later(y.queue()).await.unwrap();
        let _second = later(y.queue()).await.unwrap();
        assert!(waits(later(y.queue())).await, "las precargas no pasan de dos");
        assert!(!waits(y.queue()).await, "lo que se pulsa no espera");
        drop(first);
        assert!(!waits(later(y.queue())).await, "al acabar una precarga entra otra");
    }

    #[tokio::test]
    async fn keeps_a_session_while_it_works() {
        let y = YtDlp::locate(None);
        let made = std::cell::Cell::new(0);
        let new = async || {
            made.set(made.get() + 1);
            AppResult::Ok(format!("s{}%3D", made.get()))
        };
        assert_eq!(y.session(new()).await.as_deref(), Some("s1%3D"));
        y.drop_session("otra").await; // de una canción que se pidió con la anterior
        for _ in 1..SESSION_USES {
            assert_eq!(y.session(new()).await.as_deref(), Some("s1%3D"));
        }
        assert_eq!(y.session(new()).await.as_deref(), Some("s2%3D"), "se cambia tras muchas canciones");
        y.drop_session("s2%3D").await;
        assert_eq!(y.session(async { Err(AppError::Offline("".into())) }).await, None);
        assert_eq!(y.session(async { Ok("a;b".into()) }).await, None, "no cabe en un argumento");
        assert_eq!(y.session(new()).await.as_deref(), Some("s3%3D"));

        for ok in [false, false, true, false, false] {
            y.session_worked(ok).await;
        }
        assert!(y.session(new()).await.is_some());
        y.session_worked(false).await;
        assert_eq!(y.session(new()).await, None, "si siempre fallan, se deja de usarlas");
    }

    #[test]
    fn tells_gone_videos_from_temporary_errors() {
        assert!(is_gone_message("ERROR: [youtube] abc: Video unavailable. This video has been removed by the uploader"));
        assert!(is_gone_message("ERROR: [youtube] abc: Private video. Sign in if you've been granted access"));
        assert!(!is_gone_message("ERROR: [youtube] abc: Sign in to confirm you’re not a bot"));
        assert!(!is_gone_message("ERROR: unable to download webpage: HTTP Error 503"));
        assert!(!is_gone_message(
            "ERROR: [youtube] abc: Video unavailable. This content isn't available, try again later. The current session has been rate-limited by YouTube for up to an hour."
        ));
        for gone in [
            "ERROR: [youtube] abc: Video unavailable. The uploader has not made this video available in your country",
            "ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate for some users.",
            "ERROR: [youtube] abc: Join this channel to get access to members-only content like this video",
            "ERROR: [youtube] abc: This video is only available to Music Premium members",
        ] {
            assert!(is_gone_message(gone), "{gone}");
        }
        use crate::error::looks_offline;
        assert!(looks_offline("ERROR: [youtube] abc: Unable to download API page: [Errno 11001] getaddrinfo failed"));
        assert!(looks_offline("NET: Unable to resolve host \"www.youtube.com\""));
        assert!(!looks_offline("ERROR: unable to download webpage: HTTP Error 503"));
    }

    #[test]
    fn parses_flat_search() {
        let json = br#"{"entries":[
            {"id":"abcdefghijk","title":"Song","channel":"Band - Topic","duration":200.5},
            {"id":"short","title":"x"},
            {"id":"lmnopqrstuv","title":"Clip","uploader":"VEVO","duration":null}]}"#;
        let c = parse_search(json).unwrap();
        assert_eq!(c.len(), 2);
        assert!(c[0].is_song);
        assert_eq!(c[0].artists, vec!["Band"]);
        assert_eq!(c[0].duration_ms, Some(200_500));
        assert!(!c[1].is_song);
    }

    #[test]
    fn parses_ytdlp_json() {
        let json = br#"{
            "id": "dgKVWq165wU", "format_id": "251", "ext": "webm", "acodec": "opus", "abr": 140.674,
            "filesize": 3689915,
            "url": "https://rr5---sn-x.googlevideo.com/videoplayback?expire=1796999587&ei=abc&itag=251&c=VISIONOS",
            "http_headers": { "User-Agent": "Mozilla/5.0 Test", "Accept-Language": "en-us,en;q=0.5" },
            "thumbnail": "https://i.ytimg.com/vi_webp/dgKVWq165wU/maxresdefault.webp",
            "thumbnails": [
                { "url": "https://i.ytimg.com/vi/dgKVWq165wU/hqdefault.jpg", "width": 480 },
                { "url": "https://i.ytimg.com/vi/dgKVWq165wU/hq720.jpg", "width": 1280 },
                { "url": "https://i.ytimg.com/vi_webp/dgKVWq165wU/maxresdefault.webp", "width": 1920 }
            ]
        }"#;
        assert_eq!(
            parse_info("dgKVWq165wU", json).unwrap().thumbnail.as_deref(),
            Some("https://i.ytimg.com/vi/dgKVWq165wU/hq720.jpg")
        );
        let s = parse_info("dgKVWq165wU", json).unwrap().stream;
        assert_eq!(s.expires_at, 1_796_999_587);
        assert_eq!(s.mime.as_deref(), Some("audio/webm"));
        assert_eq!(s.codec.as_deref(), Some("opus"));
        assert_eq!(s.bitrate, Some(140_674));
        assert_eq!(s.content_length, Some(3_689_915));
        assert_eq!(s.user_agent.as_deref(), Some("Mozilla/5.0 Test"));
        assert!(s.headers.unwrap().contains("Accept-Language"));
    }

    #[test]
    fn aac_and_missing_fields() {
        let json = br#"{ "ext": "m4a", "acodec": "mp4a.40.2", "url": "https://x/videoplayback?itag=140" }"#;
        let r = parse_info("x", json).unwrap();
        assert!(r.thumbnail.is_none());
        let s = r.stream;
        assert_eq!(s.mime.as_deref(), Some("audio/mp4"));
        assert_eq!(s.codec.as_deref(), Some("aac"));
        assert!(s.expires_at > crate::db::now());
        assert!(parse_info("x", br#"{ "ext": "webm" }"#).is_err());
    }

    #[test]
    fn reads_url_params() {
        assert_eq!(url_param("https://a/b?x=1&expire=99&y=2", "expire"), Some("99"));
        assert_eq!(url_param("https://a/b?expired=1", "expire"), None);
    }
}
