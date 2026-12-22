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

use crate::db::CachedStream;
use crate::error::{AppError, AppResult};
use crate::ytm::matching::Candidate;

const EXE: &str = if cfg!(windows) { "yt-dlp.exe" } else { "yt-dlp" };
const TIMEOUT: Duration = Duration::from_secs(45);
/// Opus (WebM) primero; AAC (M4A) como respaldo.
const FORMAT: &str = "bestaudio[acodec=opus]/bestaudio[ext=m4a]/bestaudio";
/// yt-dlp a la vez como mucho: la pista que arranca más las dos precargadas. Saltar
/// muchas canciones seguidas ya no amontona procesos de Python.
const MAX_RUNNING: usize = 3;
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
    running: tokio::sync::Semaphore,
}

/// Subconjunto del JSON de `yt-dlp -J`.
/// Errores de yt-dlp que significan «este video ya no se puede reproducir» (y no un fallo
/// pasajero ni el aviso anti-bots, que se arreglan solos o actualizando yt-dlp).
pub(crate) fn is_gone_message(line: &str) -> bool {
    let l = line.to_lowercase();
    if l.contains("not a bot") {
        return false;
    }
    [
        "video unavailable",
        "private video",
        "has been removed",
        "no longer available",
        "account associated with this video has been terminated",
        "is not available in your country",
        "copyright",
    ]
    .iter()
    .any(|p| l.contains(p))
}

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
}

impl YtDlp {
    /// Busca el binario, de más a menos preferido:
    /// 1. `MUISKA_YTDLP` (ruta explícita);
    /// 2. carpeta "onedir" `yt-dlp/` junto al ejecutable, o `binaries/yt-dlp-dir/` en desarrollo
    ///    (arranca en ~1 s; el `.exe` de un solo archivo tarda ~25 s en descomprimirse);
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
        let from_env = std::env::var_os("MUISKA_YTDLP").map(PathBuf::from);
        let candidates = from_env
            .into_iter()
            .chain(managed)
            .chain(exe_dir.iter().map(|d| d.join("yt-dlp").join(EXE)))
            .chain(dev_dir().map(|d| d.join(EXE)))
            .chain(exe_dir.iter().map(|d| d.join(EXE)))
            .chain(dev_binary());
        let bin = candidates.into_iter().find(|p| p.is_file()).unwrap_or_else(|| PathBuf::from(EXE));
        Self { bin: std::sync::RwLock::new(bin), cache_dir, managed_root, updating: Default::default(), running: tokio::sync::Semaphore::new(MAX_RUNNING) }
    }

    pub fn binary(&self) -> PathBuf {
        self.bin.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub(crate) fn set_binary(&self, bin: PathBuf) {
        *self.bin.write().unwrap_or_else(|e| e.into_inner()) = bin;
    }

    /// Espera a que no quede ningún yt-dlp en marcha (el instalador no puede reemplazar un
    /// ejecutable en uso); mientras se conserve el permiso no arranca ninguno más.
    pub async fn drain(&self, max: Duration) -> Option<tokio::sync::SemaphorePermit<'_>> {
        tokio::time::timeout(max, self.running.acquire_many(MAX_RUNNING as u32)).await.ok()?.ok()
    }

    /// `yt-dlp --version` (p. ej. "2025.12.08").
    pub async fn version(&self) -> AppResult<String> {
        version_of(&self.binary()).await
    }

    /// Busca en YouTube con yt-dlp (respaldo de rustypipe). ~3 s por consulta.
    pub async fn search(&self, query: &str, limit: usize) -> AppResult<Vec<Candidate>> {
        if cfg!(target_os = "android") || cfg!(target_os = "ios") {
            return Err(AppError::Unsupported("yt-dlp no está disponible en móvil.".into()));
        }
        let mut cmd = tokio::process::Command::new(self.binary());
        cmd.args(["-J", "--flat-playlist", "--no-warnings", "--no-progress", "--ignore-config", "--no-cache-dir"])
            .arg(format!("ytsearch{limit}:{query}"))
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            cmd.creation_flags(CREATION_FLAGS);
        }
        let _slot = self.running.acquire().await.map_err(|e| AppError::Other(e.to_string()))?;
        let out = tokio::time::timeout(TIMEOUT, cmd.output())
            .await
            .map_err(|_| AppError::YouTube("yt-dlp tardó demasiado buscando".into()))??;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(AppError::YouTube(format!("búsqueda con yt-dlp falló: {}", err.lines().last().unwrap_or("").trim())));
        }
        parse_search(&out.stdout)
    }

    /// Ejecuta yt-dlp y devuelve la mejor URL de solo audio para `video_id`.
    pub async fn resolve(&self, video_id: &str) -> AppResult<Resolved> {
        if cfg!(target_os = "android") || cfg!(target_os = "ios") {
            // yt-dlp no corre en móvil; Fase 2: NewPipeExtractor en el servicio nativo.
            let _ = video_id;
            return Err(AppError::Unsupported(
                "La reproducción en Android todavía no está disponible.".into(),
            ));
        }
        let mut cmd = tokio::process::Command::new(self.binary());
        cmd.args(["-J", "--no-playlist", "--no-warnings", "--no-progress", "--ignore-config", "-f", FORMAT]);
        match &self.cache_dir {
            Some(dir) => cmd.arg("--cache-dir").arg(dir),
            None => cmd.arg("--no-cache-dir"),
        };
        cmd.arg(format!("https://music.youtube.com/watch?v={video_id}"))
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            cmd.creation_flags(CREATION_FLAGS);
        }

        let _slot = self.running.acquire().await.map_err(|e| AppError::Other(e.to_string()))?;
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
    Ok(Resolved { stream, thumbnail })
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

    #[test]
    fn tells_gone_videos_from_temporary_errors() {
        use super::is_gone_message;
        assert!(is_gone_message("ERROR: [youtube] abc: Video unavailable. This video has been removed by the uploader"));
        assert!(is_gone_message("ERROR: [youtube] abc: Private video. Sign in if you've been granted access"));
        assert!(!is_gone_message("ERROR: [youtube] abc: Sign in to confirm you’re not a bot"));
        assert!(!is_gone_message("ERROR: unable to download webpage: HTTP Error 503"));
        use crate::error::looks_offline;
        assert!(looks_offline("ERROR: [youtube] abc: Unable to download API page: [Errno 11001] getaddrinfo failed"));
        assert!(looks_offline("NET: Unable to resolve host \"www.youtube.com\""));
        assert!(!looks_offline("ERROR: unable to download webpage: HTTP Error 503"));
    }

    use super::*;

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
