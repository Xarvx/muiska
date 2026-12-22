//! Protocolo `stream://localhost/<video_id>`: proxy de audio por rangos.
//!
//! El `<audio>` del WebView pide rangos de bytes a este protocolo; nosotros los
//! pedimos a googlevideo con las cabeceras que indicó yt-dlp al generar la URL. Si googlevideo responde 403/410 (URL caducada o revocada), se re-resuelve
//! la URL y se reintenta una vez, sin que la UI se entere.

use tauri::http::{Request, Response, StatusCode, header};
use tauri::{Manager, Runtime, UriSchemeContext, UriSchemeResponder};

use crate::AppState;
use crate::db;
use crate::error::{AppError, AppResult};
use crate::media;

pub const SCHEME: &str = "stream";

/// Tamaño máximo de cada trozo servido. googlevideo limita las peticiones
/// grandes, y trozos pequeños permiten empezar a sonar antes.
const CHUNK: u64 = 1024 * 1024;

/// Primer trozo de cada pista: ~15 s de Opus; arranca antes que 1 MiB (~60 s).
const FIRST_CHUNK: u64 = 256 * 1024;

/// Intentos por trozo ante errores transitorios (red, 5xx, URL caducada).
const MAX_ATTEMPTS: u32 = 4;

fn backoff(attempt: u32) -> std::time::Duration {
    std::time::Duration::from_millis(250 * 2u64.pow(attempt))
}

pub fn handle<R: Runtime>(ctx: UriSchemeContext<'_, R>, req: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let app = ctx.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        let res = match serve(&state, &req).await {
            Ok(r) => r,
            Err(e) => {
                crate::applog!("[audio] {} → {e}", req.uri());
                error_response(&e)
            }
        };
        responder.respond(res);
    });
}

/// Un trozo de audio ya descargado.
#[derive(Clone)]
pub struct Chunk {
    pub(crate) body: Vec<u8>,
    /// `Content-Range` de googlevideo, si lo envió.
    content_range: Option<String>,
    pub(crate) mime: String,
    start: u64,
    pub(crate) total: Option<i64>,
}

/// Primeros trozos de las pistas precargadas: el primer sonido no espera a googlevideo.
#[derive(Default)]
pub struct Warm(std::sync::Mutex<Vec<(String, Chunk)>>);

impl Warm {
    const CAP: usize = 4;

    fn get(&self, video_id: &str) -> Option<Chunk> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|(v, _)| v == video_id).map(|(_, c)| c.clone())
    }

    fn put(&self, video_id: &str, chunk: Chunk) {
        let mut v = self.0.lock().unwrap_or_else(|e| e.into_inner());
        v.retain(|(id, _)| id != video_id);
        v.push((video_id.to_owned(), chunk));
        if v.len() > Self::CAP {
            v.remove(0);
        }
    }
}

/// Descarga el primer trozo de `video_id` para tenerlo listo (pista precargada).
pub async fn warm(state: &AppState, video_id: &str) -> AppResult<()> {
    check_id(video_id)?;
    if state.audio_warm.get(video_id).is_some() || crate::downloads::local(&state.db, video_id).await?.is_some() {
        return Ok(());
    }
    let chunk = fetch_chunk(state, video_id, 0, FIRST_CHUNK - 1).await?;
    state.audio_warm.put(video_id, chunk);
    Ok(())
}

fn check_id(video_id: &str) -> AppResult<()> {
    if video_id.len() != 11 || !video_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        return Err(AppError::Other(format!("video_id no válido: {video_id}")));
    }
    Ok(())
}

/// Petición de `start..=end` con las cabeceras que espera el cliente que firmó la URL.
fn request(state: &AppState, stream: &db::CachedStream, start: u64, end: u64) -> reqwest::RequestBuilder {
    let mut r = state.http.get(&stream.url);
    let extra: std::collections::BTreeMap<String, String> =
        stream.headers.as_deref().and_then(|h| serde_json::from_str(h).ok()).unwrap_or_default();
    for (k, v) in &extra {
        r = r.header(k.as_str(), v.as_str());
    }
    if let (Some(ua), false) = (&stream.user_agent, extra.contains_key("User-Agent")) {
        r = r.header(header::USER_AGENT, ua);
    }
    if stream.url.contains("&c=WEB") && !extra.contains_key("Origin") {
        r = r.header(header::ORIGIN, "https://www.youtube.com").header(header::REFERER, "https://www.youtube.com/");
    }
    r.header(header::RANGE, format!("bytes={start}-{end}"))
}

/// ¿YouTube dio una URL recortada? En algunos videos, una de cada cinco solo sirve los primeros
/// 256 KB y responde 403 a todo lo demás durante toda su vida. Pedir el último KB lo delata
/// antes de guardarla. Si no se puede saber (sin tamaño, sin red), se da por buena.
pub(crate) async fn is_truncated(state: &AppState, stream: &db::CachedStream) -> bool {
    let len = stream.content_length.filter(|n| *n > 0).or_else(|| {
        stream.url.split(['?', '&']).find_map(|kv| kv.strip_prefix("clen=")).and_then(|v| v.parse().ok())
    });
    let Some(len) = len.filter(|n| *n > FIRST_CHUNK as i64) else { return false };
    let len = len as u64;
    match request(state, stream, len - 1024, len - 1).timeout(std::time::Duration::from_secs(8)).send().await {
        Ok(r) => r.status() == StatusCode::FORBIDDEN,
        Err(_) => false,
    }
}

/// Pide `start..=end` a googlevideo con reintentos. Un 403 suelto se reintenta tal cual
/// (a veces responde otro servidor de la CDN); solo el segundo 403 seguido re-resuelve la URL.
pub(crate) async fn fetch_chunk(state: &AppState, video_id: &str, start: u64, end: u64) -> AppResult<Chunk> {
    let (mut stream, _) = media::ensure_stream(state, video_id, false).await?;
    let mut last_err = String::new();
    let mut soft_retry_used = false;
    let mut offline = false;
    for attempt in 0..MAX_ATTEMPTS {
        let end = match stream.content_length {
            Some(len) if len > 0 => end.min(len as u64 - 1),
            _ => end,
        };

        // El tope por defecto (20 s) cortaba trozos enteros con conexiones lentas; una conexión
        // muerta la detecta el tope de lectura del cliente.
        let upstream = request(state, &stream, start, end).timeout(std::time::Duration::from_secs(90));
        let res = match upstream.send().await {
            Ok(r) => r,
            Err(e) => {
                // Corte de red puntual: reintenta el mismo trozo con la misma URL.
                offline = true;
                let e = AppError::from(e);
                last_err = e.to_string();
                crate::applog!("[audio] {video_id}: {e}, reintento {}", attempt + 1);
                tokio::time::sleep(backoff(attempt)).await;
                continue;
            }
        };
        offline = false;
        let status = res.status();

        if status == StatusCode::FORBIDDEN || status == StatusCode::GONE || status == StatusCode::NOT_FOUND {
            last_err = format!("googlevideo respondió {status}");
            if !soft_retry_used && status == StatusCode::FORBIDDEN {
                soft_retry_used = true;
                crate::applog!("[audio] {video_id}: 403 suelto, reintento inmediato");
                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                continue;
            }
            crate::applog!("[audio] {video_id}: googlevideo {status}, re-resolviendo");
            db::invalidate_stream(&state.db, video_id).await?;
            stream = media::ensure_stream(state, video_id, true).await?.0;
            continue;
        }
        if status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
            last_err = format!("googlevideo respondió {status}");
            tokio::time::sleep(backoff(attempt)).await;
            continue;
        }
        if status == StatusCode::RANGE_NOT_SATISFIABLE {
            return Ok(Chunk { body: Vec::new(), content_range: None, mime: String::new(), start, total: stream.content_length });
        }
        if !status.is_success() {
            return Err(AppError::YouTube(format!("googlevideo respondió {status}")));
        }

        let content_range = res.headers().get(header::CONTENT_RANGE).and_then(|v| v.to_str().ok()).map(str::to_owned);
        let body = match res.bytes().await {
            Ok(b) => b.to_vec(),
            Err(e) => {
                // Se cortó a mitad del trozo: se vuelve a pedir completo.
                offline = true;
                let e = AppError::from(e);
                last_err = e.to_string();
                crate::applog!("[audio] {video_id}: trozo incompleto ({e}), reintento {}", attempt + 1);
                tokio::time::sleep(backoff(attempt)).await;
                continue;
            }
        };
        let mime = stream.mime.as_deref().unwrap_or("audio/webm");
        // Quita parámetros ("audio/webm; codecs=\"opus\"") que algunos WebViews rechazan.
        let mime = mime.split(';').next().unwrap_or(mime).trim().to_owned();
        let total = content_range
            .as_deref()
            .and_then(|cr| cr.rsplit('/').next())
            .and_then(|t| t.parse::<i64>().ok())
            .or(stream.content_length);
        return Ok(Chunk { body, content_range, mime, start, total });
    }
    if offline {
        return Err(AppError::Offline("se cortó la conexión con YouTube".into()));
    }
    Err(AppError::YouTube(format!("googlevideo no respondió tras {MAX_ATTEMPTS} intentos ({last_err})")))
}

async fn serve(state: &AppState, req: &Request<Vec<u8>>) -> AppResult<Response<Vec<u8>>> {
    let video_id = req.uri().path().trim_matches('/');
    check_id(video_id)?;

    let range = req.headers().get(header::RANGE).and_then(|v| v.to_str().ok()).and_then(parse_range);
    let start = range.map_or(0, |(s, _)| s);
    // El primer trozo es corto para empezar a sonar antes; el resto, de 1 MiB.
    let size = if start == 0 { FIRST_CHUNK } else { CHUNK };
    let end = match range {
        Some((s, e)) => e.unwrap_or(s + size - 1).min(s + size - 1),
        None => size - 1,
    };

    // Descargada: se sirve del disco (sin red).
    if let Some((d, path)) = crate::downloads::local(&state.db, video_id).await? {
        return serve_file(&path, d.mime.as_deref(), range).await;
    }

    let warm = if start == 0 { state.audio_warm.get(video_id) } else { None };
    let chunk = match warm {
        Some(c) if (c.body.len() as u64) <= end + 1 => c,
        _ => fetch_chunk(state, video_id, start, end).await?,
    };

    if chunk.body.is_empty() {
        return Ok(Response::builder().status(StatusCode::RANGE_NOT_SATISFIABLE).body(Vec::new()).unwrap());
    }
    let mut b = Response::builder()
        .header(header::CONTENT_TYPE, chunk.mime.as_str())
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, chunk.body.len())
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");

    b = match (&chunk.content_range, range) {
        (Some(cr), _) => b.status(StatusCode::PARTIAL_CONTENT).header(header::CONTENT_RANGE, cr.as_str()),
        (None, Some(_)) => {
            let total = chunk.total.map(|l| l.to_string()).unwrap_or_else(|| "*".into());
            b.status(StatusCode::PARTIAL_CONTENT).header(
                header::CONTENT_RANGE,
                format!("bytes {}-{}/{total}", chunk.start, chunk.start + chunk.body.len() as u64 - 1),
            )
        }
        (None, None) => b.status(StatusCode::OK),
    };
    Ok(b.body(chunk.body).unwrap())
}

async fn serve_file(path: &std::path::Path, mime: Option<&str>, range: Option<(u64, Option<u64>)>) -> AppResult<Response<Vec<u8>>> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    let mut f = tokio::fs::File::open(path).await?;
    let total = f.metadata().await?.len();
    let start = range.map_or(0, |(s, _)| s);
    if start >= total {
        return Ok(Response::builder().status(StatusCode::RANGE_NOT_SATISFIABLE).body(Vec::new()).unwrap());
    }
    // Trozos de 4 MiB: el WebView pide el resto según lo necesita.
    let end = range.and_then(|(_, e)| e).unwrap_or(total - 1).min(total - 1).min(start + 4 * CHUNK - 1);
    f.seek(std::io::SeekFrom::Start(start)).await?;
    let mut body = vec![0u8; (end - start + 1) as usize];
    f.read_exact(&mut body).await?;
    let mime = mime.unwrap_or("audio/webm");
    let mime = mime.split(';').next().unwrap_or(mime).trim();
    Ok(Response::builder()
        .status(StatusCode::PARTIAL_CONTENT)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, body.len())
        .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{total}"))
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(body)
        .unwrap())
}

/// `bytes=START-` o `bytes=START-END` (no admitimos multi-rango ni sufijos).
fn parse_range(v: &str) -> Option<(u64, Option<u64>)> {
    let spec = v.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (s, e) = spec.split_once('-')?;
    let start = s.trim().parse().ok()?;
    let end = match e.trim() {
        "" => None,
        e => Some(e.parse().ok()?),
    };
    Some((start, end))
}

fn error_response(e: &AppError) -> Response<Vec<u8>> {
    let status = match e {
        AppError::NoMatch(_) => StatusCode::NOT_FOUND,
        AppError::Other(_) => StatusCode::BAD_REQUEST,
        _ => StatusCode::BAD_GATEWAY,
    };
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(e.to_string().into_bytes())
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::parse_range;

    #[test]
    fn parses_ranges() {
        assert_eq!(parse_range("bytes=0-"), Some((0, None)));
        assert_eq!(parse_range("bytes=100-199"), Some((100, Some(199))));
        assert_eq!(parse_range("bytes=0-1,5-9"), None);
        assert_eq!(parse_range("items=0-1"), None);
        assert_eq!(parse_range("bytes=-500"), None);
    }
}
