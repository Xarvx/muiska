//! Protocolo `cover://localhost/<url codificada>`: carátulas con caché en disco.
//!
//! El WebView pedía las imágenes directamente a YouTube/Spotify: sin reintentos,
//! sin caché persistente y con decenas de peticiones a la vez. Aquí se descargan
//! con límite de concurrencia, se reintentan y se guardan en
//! `$APPDATA/studio.kxtudios.muiska/covers/`.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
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
    if !allowed(&url) {
        return Err(StatusCode::FORBIDDEN);
    }

    let file = dir.map(|d| d.join(format!("{:016x}", fnv1a(&url))));
    if let Some(f) = &file {
        if let Ok(bytes) = tokio::fs::read(f).await {
            if let Some(mime) = sniff(&bytes) {
                return Ok((bytes, mime));
            }
        }
    }

    let _permit = gate().acquire().await.map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let mut last = StatusCode::BAD_GATEWAY;
    for attempt in 0..ATTEMPTS {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(400 * 2u64.pow(attempt))).await;
        }
        let res = match state.http.get(&url).timeout(Duration::from_secs(12)).send().await {
            Ok(r) => r,
            Err(_) => continue,
        };
        let status = res.status();
        if status == StatusCode::NOT_FOUND || status == StatusCode::FORBIDDEN {
            return Err(StatusCode::NOT_FOUND); // no tiene sentido reintentar
        }
        if !status.is_success() {
            continue;
        }
        let Ok(bytes) = res.bytes().await else { continue };
        if bytes.len() > MAX_BYTES {
            last = StatusCode::PAYLOAD_TOO_LARGE;
            break;
        }
        let Some(mime) = sniff(&bytes) else {
            last = StatusCode::UNSUPPORTED_MEDIA_TYPE;
            break;
        };
        if let Some(f) = &file {
            persist(f, &bytes).await;
        }
        return Ok((bytes.to_vec(), mime));
    }
    Err(last)
}

async fn persist(file: &PathBuf, bytes: &[u8]) {
    if let Some(parent) = file.parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }
    // Escritura atómica: un corte no deja una imagen a medias.
    let tmp = file.with_extension("tmp");
    if tokio::fs::write(&tmp, bytes).await.is_ok() {
        let _ = tokio::fs::rename(&tmp, file).await;
    }
}

fn allowed(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else { return false };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = host.split('@').next_back().unwrap_or(host).split(':').next().unwrap_or(host);
    ALLOWED.iter().any(|d| host == *d || host.ends_with(&format!(".{d}")))
}

fn sniff(b: &[u8]) -> Option<&'static str> {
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
    s.bytes().fold(0xcbf2_9ce4_8422_2325, |h, b| (h ^ b as u64).wrapping_mul(0x0100_0000_01b3))
}

#[cfg(test)]
mod tests {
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
