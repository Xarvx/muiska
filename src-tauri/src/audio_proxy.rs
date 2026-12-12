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
                eprintln!("[audio] {} → {e}", req.uri());
                error_response(&e)
            }
        };
        responder.respond(res);
    });
}

async fn serve(state: &AppState, req: &Request<Vec<u8>>) -> AppResult<Response<Vec<u8>>> {
    let video_id = req.uri().path().trim_matches('/');
    if video_id.len() != 11 || !video_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        return Err(AppError::Other(format!("video_id no válido: {video_id}")));
    }

    let range = req
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .and_then(parse_range);

    let (mut stream, _) = media::ensure_stream(state, video_id, false).await?;
    let mut last_err = String::new();
    for attempt in 0..MAX_ATTEMPTS {
        let (start, end) = match range {
            Some((s, e)) => (s, e.unwrap_or(s + CHUNK - 1).min(s + CHUNK - 1)),
            None => (0, CHUNK - 1),
        };
        let end = match stream.content_length {
            Some(len) if len > 0 => end.min(len as u64 - 1),
            _ => end,
        };

        let mut upstream = state.http.get(&stream.url);
        let extra: std::collections::BTreeMap<String, String> =
            stream.headers.as_deref().and_then(|h| serde_json::from_str(h).ok()).unwrap_or_default();
        for (k, v) in &extra {
            upstream = upstream.header(k.as_str(), v.as_str());
        }
        if let (Some(ua), false) = (&stream.user_agent, extra.contains_key("User-Agent")) {
            upstream = upstream.header(header::USER_AGENT, ua);
        }
        upstream = upstream.header(header::RANGE, format!("bytes={start}-{end}"));
        let res = match upstream.send().await {
            Ok(r) => r,
            Err(e) => {
                // Corte de red puntual: reintenta el mismo trozo con la misma URL.
                last_err = e.to_string();
                eprintln!("[audio] {video_id}: fallo de red ({e}), reintento {}", attempt + 1);
                tokio::time::sleep(backoff(attempt)).await;
                continue;
            }
        };
        let status = res.status();

        if status == StatusCode::FORBIDDEN || status == StatusCode::GONE || status == StatusCode::NOT_FOUND {
            eprintln!("[audio] {video_id}: googlevideo {status}, re-resolviendo");
            last_err = format!("googlevideo respondió {status}");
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
            return Ok(Response::builder().status(status).body(Vec::new()).unwrap());
        }
        if !status.is_success() {
            return Err(AppError::YouTube(format!("googlevideo respondió {status}")));
        }

        let content_range = res.headers().get(header::CONTENT_RANGE).cloned();
        let body = match res.bytes().await {
            Ok(b) => b.to_vec(),
            Err(e) => {
                // Se cortó a mitad del trozo: se vuelve a pedir completo.
                last_err = e.to_string();
                eprintln!("[audio] {video_id}: trozo incompleto ({e}), reintento {}", attempt + 1);
                tokio::time::sleep(backoff(attempt)).await;
                continue;
            }
        };
        let mime = stream.mime.as_deref().unwrap_or("audio/webm");
        // Quita parámetros ("audio/webm; codecs=\"opus\"") que algunos WebViews rechazan.
        let mime = mime.split(';').next().unwrap_or(mime).trim();

        let mut b = Response::builder()
            .header(header::CONTENT_TYPE, mime)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_LENGTH, body.len())
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");

        b = match (content_range, range) {
            (Some(cr), _) => b.status(StatusCode::PARTIAL_CONTENT).header(header::CONTENT_RANGE, cr),
            (None, Some(_)) => {
                let total = stream.content_length.map(|l| l.to_string()).unwrap_or_else(|| "*".into());
                b.status(StatusCode::PARTIAL_CONTENT)
                    .header(header::CONTENT_RANGE, format!("bytes {start}-{}/{total}", start + body.len() as u64 - 1))
            }
            (None, None) => b.status(StatusCode::OK),
        };
        return Ok(b.body(body).unwrap());
    }
    Err(AppError::YouTube(format!("googlevideo no respondió tras {MAX_ATTEMPTS} intentos ({last_err})")))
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
