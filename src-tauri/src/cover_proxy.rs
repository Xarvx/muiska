//! Protocolo `cover://localhost/<url codificada>`: carátulas con caché en disco.
//!
//! El WebView pedía las imágenes directamente a YouTube/Spotify: sin reintentos,
//! sin caché persistente y con decenas de peticiones a la vez. Aquí se descargan
//! con límite de concurrencia, se reintentan y se guardan en
//! `$APPDATA/studio.kxtudios.muiska/covers/`.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use tauri::http::{Request, Response, StatusCode, header};
use tauri::{Manager, Runtime, UriSchemeContext, UriSchemeResponder};
use tokio::sync::Semaphore;

use crate::AppState;

pub const SCHEME: &str = "cover";

/// Solo se descargan imágenes de estos hosts (el esquema no es un proxy abierto).
const ALLOWED: &[&str] = &["ytimg.com", "googleusercontent.com", "ggpht.com", "scdn.co", "spotifycdn.com"];
const MAX_BYTES: usize = 6 * 1024 * 1024;
const ATTEMPTS: u32 = 3;
/// Tope de la caché en disco; al pasarlo se borran las menos usadas hasta quedar en el 80 %.
#[cfg(mobile)]
pub const CACHE_LIMIT: u64 = 150 * 1024 * 1024;
#[cfg(not(mobile))]
pub const CACHE_LIMIT: u64 = 400 * 1024 * 1024;
/// Subcarpeta con las carátulas de las descargas (el recorte de la caché no la toca).
const PINNED: &str = "fijas";
/// Cada cuántas carátulas nuevas se revisa el tope (además de al arrancar).
const PRUNE_EVERY: u32 = 300;
/// Una lectura renueva la fecha del archivo (LRU) como mucho una vez al día.
const TOUCH_AFTER: Duration = Duration::from_secs(24 * 3600);

fn gate() -> &'static Semaphore {
    static G: OnceLock<Semaphore> = OnceLock::new();
    G.get_or_init(|| Semaphore::new(6))
}

pub fn handle<R: Runtime>(ctx: UriSchemeContext<'_, R>, req: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let app = ctx.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        let dir = app.path().app_data_dir().map(|d| d.join("covers")).ok();
        let res = match serve(&state, dir.as_deref(), &req).await {
            Ok((bytes, mime)) => Response::builder()
                .header(header::CONTENT_TYPE, mime)
                .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .body(bytes)
                .unwrap(),
            Err(status) => Response::builder()
                .status(status)
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .body(Vec::new())
                .unwrap(),
        };
        responder.respond(res);
    });
}

async fn serve(
    state: &AppState,
    dir: Option<&Path>,
    req: &Request<Vec<u8>>,
) -> Result<(Vec<u8>, &'static str), StatusCode> {
    let raw = req.uri().path().trim_start_matches('/');
    let url = urlencoding::decode(raw).map_err(|_| StatusCode::BAD_REQUEST)?.into_owned();
    // Portada elegida por el usuario: vive en la biblioteca, no en Internet.
    if let Some(hash) = url.strip_prefix(crate::db::CUSTOM_COVER_PREFIX) {
        let bytes = crate::db::custom_cover(&state.db, hash).await.ok().flatten().ok_or(StatusCode::NOT_FOUND)?;
        let mime = sniff(&bytes).ok_or(StatusCode::UNSUPPORTED_MEDIA_TYPE)?;
        return Ok((bytes, mime));
    }
    if !allowed(&url) {
        return Err(StatusCode::FORBIDDEN);
    }

    let Some(dir) = dir else {
        let bytes = download(state, &url).await?;
        let mime = sniff(&bytes).ok_or(StatusCode::UNSUPPORTED_MEDIA_TYPE)?;
        return Ok((bytes, mime));
    };
    if let Some(hit) = cached(dir, &url).await {
        return Ok(hit);
    }
    // La misma carátula en varias filas a la vez (un álbum entero): se baja una sola vez.
    let lock = state.resolve_lock_for(&format!("c:{}", file_name(&url)));
    let _one = lock.lock().await;
    if let Some(hit) = cached(dir, &url).await {
        return Ok(hit);
    }
    let bytes = download(state, &url).await?;
    let mime = sniff(&bytes).ok_or(StatusCode::UNSUPPORTED_MEDIA_TYPE)?;
    persist(&dir.join(file_name(&url)), &bytes).await;
    static WRITES: AtomicU32 = AtomicU32::new(0);
    if WRITES.fetch_add(1, Ordering::Relaxed) % PRUNE_EVERY == PRUNE_EVERY - 1 {
        let dir = dir.to_path_buf();
        tokio::task::spawn_blocking(move || prune(&dir, CACHE_LIMIT));
    }
    Ok((bytes, mime))
}

/// La carátula en disco, si está. Las fijadas (descargas) primero: no dependen de la caché.
async fn cached(dir: &Path, url: &str) -> Option<(Vec<u8>, &'static str)> {
    let name = file_name(url);
    let files = [dir.join(PINNED).join(&name), dir.join(&name)];
    tokio::task::spawn_blocking(move || {
        files.iter().find_map(|f| {
            let bytes = std::fs::read(f).ok()?;
            let mime = sniff(&bytes)?;
            touch_if_stale(f);
            Some((bytes, mime))
        })
    })
    .await
    .ok()?
}

fn file_name(url: &str) -> String {
    format!("{:016x}", fnv1a(url))
}

/// Deja en `dir/fijas/` exactamente las carátulas de `urls`: baja las que falten y borra el resto.
pub async fn pin(state: &AppState, dir: &Path, urls: &[String]) {
    let pinned = dir.join(PINNED);
    let keep: std::collections::HashSet<String> = urls.iter().map(|u| file_name(u)).collect();
    if let Ok(rd) = std::fs::read_dir(&pinned) {
        for e in rd.flatten().filter(|e| !keep.contains(&*e.file_name().to_string_lossy())) {
            let _ = std::fs::remove_file(e.path());
        }
    }
    for url in urls {
        if !pin_one(state, dir, url).await {
            return; // sin conexión: la próxima vez
        }
    }
}

/// Guarda una carátula en `dir/fijas/` si no estaba. `false` si no hay conexión.
pub async fn pin_one(state: &AppState, dir: &Path, url: &str) -> bool {
    let dest = dir.join(PINNED).join(file_name(url));
    if !allowed(url) || dest.exists() {
        return true;
    }
    let cached = tokio::fs::read(dir.join(file_name(url))).await.ok().filter(|b| sniff(b).is_some());
    let bytes = match cached {
        Some(b) => b,
        None => match download(state, url).await {
            Ok(b) => b,
            Err(status) => return status != StatusCode::BAD_GATEWAY,
        },
    };
    persist(&dest, &bytes).await;
    true
}

/// Descarga una imagen con límite de concurrencia y reintentos. El turno se suelta mientras
/// espera para reintentar: una dirección que no contesta no frena a las demás.
async fn download(state: &AppState, url: &str) -> Result<Vec<u8>, StatusCode> {
    let mut last = StatusCode::BAD_GATEWAY;
    for attempt in 0..ATTEMPTS {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(400 * 2u64.pow(attempt))).await;
        }
        let _permit = gate().acquire().await.map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        let mut res = match state.http.get(url).timeout(Duration::from_secs(12)).send().await {
            Ok(r) => r,
            Err(_) => continue,
        };
        let status = res.status();
        if status == StatusCode::NOT_FOUND || status == StatusCode::FORBIDDEN {
            return Err(StatusCode::NOT_FOUND); // no tiene sentido reintentar
        }
        if !status.is_success() {
            last = StatusCode::SERVICE_UNAVAILABLE;
            continue;
        }
        // Con tope mientras llega: nada de guardar en memoria algo que no es una carátula.
        let mut bytes = Vec::with_capacity(res.content_length().unwrap_or(0).min(MAX_BYTES as u64) as usize);
        let whole = loop {
            match res.chunk().await {
                Ok(Some(c)) if bytes.len() + c.len() > MAX_BYTES => return Err(StatusCode::PAYLOAD_TOO_LARGE),
                Ok(Some(c)) => bytes.extend_from_slice(&c),
                Ok(None) => break true,
                Err(_) => break false,
            }
        };
        if !whole {
            continue;
        }
        return if sniff(&bytes).is_some() { Ok(bytes) } else { Err(StatusCode::UNSUPPORTED_MEDIA_TYPE) };
    }
    Err(last)
}

async fn persist(file: &Path, bytes: &[u8]) {
    static SEQ: AtomicU32 = AtomicU32::new(0);
    if let Some(parent) = file.parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }
    // Escritura atómica: ni un corte ni dos escrituras a la vez dejan una imagen a medias.
    let tmp = file.with_extension(format!("{}.tmp", SEQ.fetch_add(1, Ordering::Relaxed)));
    if tokio::fs::write(&tmp, bytes).await.is_err() || tokio::fs::rename(&tmp, file).await.is_err() {
        let _ = tokio::fs::remove_file(&tmp).await;
    }
}

/// Renueva la fecha de modificación (la usa `prune` como «último uso»).
fn touch_if_stale(f: &Path) {
    let now = std::time::SystemTime::now();
    let stale = std::fs::metadata(f)
        .and_then(|m| m.modified())
        .map(|t| now.duration_since(t).unwrap_or_default() > TOUCH_AFTER)
        .unwrap_or(false);
    if stale {
        if let Ok(file) = std::fs::File::options().write(true).open(f) {
            let _ = file.set_modified(now);
        }
    }
}

/// Si la caché pasa de `limit`, borra las carátulas usadas hace más tiempo hasta quedar
/// en el 80 %. Devuelve los bytes que ocupa al terminar.
pub fn prune(dir: &Path, limit: u64) -> u64 {
    let Ok(rd) = std::fs::read_dir(dir) else { return 0 };
    let mut files: Vec<(std::time::SystemTime, u64, PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            m.is_file().then(|| (m.modified().unwrap_or(std::time::UNIX_EPOCH), m.len(), e.path()))
        })
        .collect();
    let mut total: u64 = files.iter().map(|f| f.1).sum();
    if total <= limit {
        return total;
    }
    files.sort_by_key(|f| f.0);
    let target = limit / 10 * 8;
    for (_, len, path) in files {
        if total <= target {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total -= len;
        }
    }
    total
}

fn allowed(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else { return false };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = host.split('@').next_back().unwrap_or(host).split(':').next().unwrap_or(host);
    ALLOWED.iter().any(|d| host == *d || host.ends_with(&format!(".{d}")))
}

pub(crate) fn sniff(b: &[u8]) -> Option<&'static str> {
    match b {
        [0xFF, 0xD8, 0xFF, ..] => Some("image/jpeg"),
        [0x89, b'P', b'N', b'G', ..] => Some("image/png"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("image/webp"),
        [b'G', b'I', b'F', b'8', ..] => Some("image/gif"),
        _ => None,
    }
}

/// FNV-1a: estable entre versiones de Rust (a diferencia de `DefaultHasher`).
fn fnv1a(s: &str) -> u64 {
    fnv1a_bytes(s.as_bytes())
}

pub(crate) fn fnv1a_bytes(b: &[u8]) -> u64 {
    b.iter().fold(0xcbf2_9ce4_8422_2325, |h, b| (h ^ *b as u64).wrapping_mul(0x0100_0000_01b3))
}

#[cfg(test)]
mod tests {

    #[test]
    fn prune_removes_least_recently_used_first() {
        let dir = std::env::temp_dir().join(format!("muiska-covers-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let base = std::time::SystemTime::now() - std::time::Duration::from_secs(1000);
        for i in 0..10u64 {
            let p = dir.join(format!("{i:016x}"));
            std::fs::write(&p, vec![0u8; 100]).unwrap();
            let f = std::fs::File::options().write(true).open(&p).unwrap();
            f.set_modified(base + std::time::Duration::from_secs(i * 10)).unwrap();
        }
        assert_eq!(super::prune(&dir, 2000), 1000, "por debajo del tope no borra nada");
        // Tope 500 → objetivo 400: quedan las 4 más recientes.
        assert_eq!(super::prune(&dir, 500), 400);
        let mut left: Vec<String> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name().into_string().unwrap()).collect();
        left.sort();
        assert_eq!(left, (6..10u64).map(|i| format!("{i:016x}")).collect::<Vec<_>>());
        let _ = std::fs::remove_dir_all(&dir);
    }

    use super::*;

    #[test]
    fn host_allowlist() {
        assert!(allowed("https://i.ytimg.com/vi/x/mq.jpg"));
        assert!(allowed("https://lh3.googleusercontent.com/a=w544"));
        assert!(allowed("https://i.scdn.co/image/abc"));
        assert!(!allowed("http://i.ytimg.com/x"));
        assert!(!allowed("https://evil.com/ytimg.com"));
        assert!(!allowed("https://ytimg.com.evil.com/x"));
        assert!(!allowed("https://i.ytimg.com@evil.com/x"));
        assert!(!allowed("file:///c:/x"));
    }

    #[test]
    fn sniffs_images() {
        assert_eq!(sniff(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("image/jpeg"));
        assert_eq!(sniff(b"<html>"), None);
    }
}
