//! Protocolo `stream://localhost/<video_id>`: proxy de audio por rangos.
//!
//! El `<audio>` del WebView pide rangos de bytes a este protocolo; nosotros los pedimos a
//! googlevideo con las cabeceras que indicó yt-dlp al generar la URL. Si googlevideo responde
//! 403/410 (URL caducada o revocada), se re-resuelve la URL y se reintenta, sin que la UI se
//! entere.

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

/// Rango pedido: `inicio-` o `inicio-fin`.
pub(crate) type Range = (u64, Option<u64>);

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
    pub(crate) mime: String,
    start: u64,
    /// Tamaño del audio completo, si se sabe.
    pub(crate) total: Option<u64>,
}

#[cfg(test)]
impl Chunk {
    pub(crate) fn new(body: Vec<u8>, mime: &str, start: u64, total: Option<u64>) -> Self {
        Self { body, mime: mime.into(), start, total }
    }
}

/// Primeros trozos de las pistas precargadas: el primer sonido no espera a googlevideo.
#[derive(Default)]
pub struct Warm(std::sync::Mutex<Vec<(String, Chunk)>>);

impl Warm {
    const CAP: usize = 4;

    fn has(&self, video_id: &str) -> bool {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).iter().any(|(v, _)| v == video_id)
    }

    fn get(&self, video_id: &str) -> Option<Chunk> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|(v, _)| v == video_id).map(|(_, c)| c.clone())
    }

    /// Con otra URL puede venir otro archivo: el comienzo guardado ya no valdría.
    fn keep_if_same(&self, video_id: &str, total: Option<u64>) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).retain(|(v, c)| v != video_id || total.is_none() || c.total == total);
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

/// ¿Está ya aquí el comienzo de `video_id`?
pub(crate) fn has_start(state: &AppState, video_id: &str) -> bool {
    state.audio_warm.has(video_id)
}

/// Deja lista una pista precargada: una URL que sirva y su primer trozo. En Android basta la URL:
/// el reproductor nativo descarga por su cuenta.
pub async fn warm(state: &AppState, video_id: &str) -> AppResult<()> {
    check_id(video_id)?;
    if crate::downloads::local(&state.db, video_id).await?.is_some() {
        return Ok(());
    }
    // Aunque el comienzo ya esté: pudo salir de una URL recortada (ver `media::ensure_stream`).
    media::ensure_stream(state, video_id, false).await?;
    if cfg!(target_os = "android") || has_start(state, video_id) {
        return Ok(());
    }
    let chunk = fetch_chunk(state, video_id, 0, FIRST_CHUNK - 1).await?;
    if !chunk.body.is_empty() {
        state.audio_warm.put(video_id, chunk);
    }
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

/// Tamaño del audio según yt-dlp o la propia URL (`clen=`).
fn known_len(stream: &db::CachedStream) -> Option<u64> {
    let len = stream.content_length.filter(|n| *n > 0).or_else(|| {
        stream.url.split(['?', '&']).find_map(|kv| kv.strip_prefix("clen=")).and_then(|v| v.parse().ok())
    });
    len.and_then(|n| u64::try_from(n).ok()).filter(|n| *n > 0)
}

/// ¿YouTube dio una URL recortada? En algunas sesiones todas lo están: solo sirven los primeros
/// 256 KB y responden 403 a lo demás durante toda su vida. Pedir el último KB lo delata antes de
/// guardarla. Si no se puede saber (sin tamaño, sin red), se da por buena.
///
/// Con `warm`, la pista va a sonar: mientras se comprueba se trae ya el primer trozo, que es
/// bueno aunque la URL esté recortada.
pub(crate) async fn is_truncated(state: &AppState, stream: &db::CachedStream, warm: bool) -> bool {
    let len = known_len(stream);
    state.audio_warm.keep_if_same(&stream.video_id, len);
    let probe = async {
        let Some(len) = len.filter(|n| *n > FIRST_CHUNK) else { return false };
        match request(state, stream, len - 1024, len - 1).timeout(std::time::Duration::from_secs(6)).send().await {
            Ok(r) => r.status() == StatusCode::FORBIDDEN,
            Err(_) => false,
        }
    };
    let first = async {
        if !warm || has_start(state, &stream.video_id) {
            return;
        }
        if let Ok(Got::Chunk(c)) = fetch_once(state, stream, 0, FIRST_CHUNK - 1).await {
            if !c.body.is_empty() {
                state.audio_warm.put(&stream.video_id, c);
            }
        }
    };
    tokio::join!(probe, first).0
}

/// Lo que contestó googlevideo a una petición.
enum Got {
    Chunk(Chunk),
    /// 403, 404 o 410: URL caducada o revocada.
    Refused(StatusCode),
    /// 429 o 5xx: pasajero.
    Busy(StatusCode),
    /// Corte de red.
    Cut(AppError),
}

/// Pide `start..=end` una sola vez.
async fn fetch_once(state: &AppState, stream: &db::CachedStream, start: u64, end: u64) -> AppResult<Got> {
    let known = known_len(stream);
    let nothing = |total| Got::Chunk(Chunk { body: Vec::new(), mime: String::new(), start, total });
    // Más allá del final no hay nada: un rango imposible se contestaría con el archivo entero.
    if known.is_some_and(|len| start >= len) {
        return Ok(nothing(known));
    }
    let end = known.map_or(end, |len| end.min(len - 1));
    // El tope por defecto (20 s) cortaba trozos enteros con conexiones lentas; una conexión
    // muerta la detecta el tope de lectura del cliente.
    let res = match request(state, stream, start, end).timeout(std::time::Duration::from_secs(90)).send().await {
        Ok(r) => r,
        Err(e) => return Ok(Got::Cut(e.into())),
    };
    let status = res.status();
    match status {
        StatusCode::FORBIDDEN | StatusCode::GONE | StatusCode::NOT_FOUND => return Ok(Got::Refused(status)),
        StatusCode::RANGE_NOT_SATISFIABLE => return Ok(nothing(known)),
        s if s == StatusCode::TOO_MANY_REQUESTS || s.is_server_error() => return Ok(Got::Busy(s)),
        s if !s.is_success() => return Err(AppError::YouTube(format!("googlevideo respondió {s}"))),
        _ => {}
    }
    let total = res
        .headers()
        .get(header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .and_then(|cr| cr.rsplit('/').next())
        .and_then(|t| t.parse::<u64>().ok());
    let whole = status != StatusCode::PARTIAL_CONTENT;
    let mut body = match res.bytes().await {
        Ok(b) => b.to_vec(),
        Err(e) => return Ok(Got::Cut(e.into())), // se cortó a mitad del trozo
    };
    let total = if whole { Some(body.len() as u64) } else { total.or(known) };
    if whole {
        // No hizo caso del rango: de todo lo que mandó se sirve solo lo pedido.
        let from = (start as usize).min(body.len());
        let to = (end as usize).saturating_add(1).min(body.len());
        body = body[from..to].to_vec();
    }
    Ok(Got::Chunk(Chunk { body, mime: plain_mime(stream.mime.as_deref()), start, total }))
}

/// Sin parámetros ("audio/webm; codecs=\"opus\""), que algunos WebViews rechazan.
fn plain_mime(mime: Option<&str>) -> String {
    let mime = mime.unwrap_or("audio/webm");
    mime.split(';').next().unwrap_or(mime).trim().to_owned()
}

/// Pide `start..=end` a googlevideo con reintentos. Un 403 suelto se reintenta tal cual
/// (a veces responde otro servidor de la CDN); solo el segundo 403 seguido re-resuelve la URL.
pub(crate) async fn fetch_chunk(state: &AppState, video_id: &str, start: u64, end: u64) -> AppResult<Chunk> {
    let mut stream = media::ensure_stream(state, video_id, false).await?.0;
    let mut refused = 0;
    let mut last = AppError::YouTube("googlevideo no respondió".into());
    for attempt in 1..=MAX_ATTEMPTS {
        let again = attempt < MAX_ATTEMPTS;
        match fetch_once(state, &stream, start, end).await? {
            Got::Chunk(c) => return Ok(c),
            Got::Cut(e) => {
                // Corte de red puntual: reintenta el mismo trozo con la misma URL.
                crate::applog!("[audio] {video_id}: {e} (intento {attempt})");
                last = AppError::Offline("se cortó la conexión con YouTube".into());
                if again {
                    tokio::time::sleep(backoff(attempt - 1)).await;
                }
            }
            Got::Busy(s) => {
                last = AppError::YouTube(format!("googlevideo respondió {s}"));
                if again {
                    tokio::time::sleep(backoff(attempt - 1)).await;
                }
            }
            Got::Refused(s) => {
                last = AppError::YouTube(format!("googlevideo respondió {s}"));
                refused += 1;
                if refused == 1 && s == StatusCode::FORBIDDEN {
                    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                    continue;
                }
                // Solo si sigue siendo la misma: otra petición pudo renovarla ya.
                db::drop_stream(&state.db, video_id, Some(&stream.url)).await?;
                if again {
                    crate::applog!("[audio] {video_id}: googlevideo {s}, pido otra URL");
                    stream = media::ensure_stream(state, video_id, false).await?.0;
                }
            }
        }
    }
    Err(last)
}

/// El audio de `video_id` desde el byte `start`, sin pasar de `end`: del disco si está descargado;
/// si no, de googlevideo. Suele ser solo el comienzo de lo pedido; vacío si ahí ya no hay nada.
pub(crate) async fn chunk_at(state: &AppState, video_id: &str, start: u64, end: Option<u64>) -> AppResult<Chunk> {
    check_id(video_id)?;
    if let Some((d, path)) = crate::downloads::local(&state.db, video_id).await? {
        return read_file(&path, d.mime.as_deref(), start, end).await;
    }
    // El primer trozo es corto para empezar a sonar antes; el resto, de 1 MiB.
    let size = if start == 0 { FIRST_CHUNK } else { CHUNK };
    let last = start.saturating_add(size - 1);
    let end = end.map_or(last, |e| e.min(last));
    let warm = if start == 0 { state.audio_warm.get(video_id) } else { None };
    match warm {
        Some(c) if (c.body.len() as u64) <= end + 1 => Ok(c),
        _ => fetch_chunk(state, video_id, start, end).await,
    }
}

/// Respuesta a lo que pide el `<audio>`.
async fn serve(state: &AppState, req: &Request<Vec<u8>>) -> AppResult<Response<Vec<u8>>> {
    let range = req.headers().get(header::RANGE).and_then(|v| v.to_str().ok()).and_then(parse_range);
    let (start, end) = range.unwrap_or((0, None));
    let chunk = chunk_at(state, req.uri().path().trim_matches('/'), start, end).await?;
    if chunk.body.is_empty() {
        return Ok(no_such_range(chunk.total));
    }
    let total = chunk.total.map_or_else(|| "*".to_owned(), |t| t.to_string());
    let last = chunk.start + chunk.body.len() as u64 - 1;
    // Siempre parcial, también sin `Range`: así el WebView sabe que hay más y lo pide.
    Ok(partial(&chunk.mime, format!("bytes {}-{last}/{total}", chunk.start), chunk.body))
}

fn partial(mime: &str, content_range: String, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::PARTIAL_CONTENT)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, body.len())
        .header(header::CONTENT_RANGE, content_range)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(body)
        .unwrap()
}

/// 416: piden más allá del final.
fn no_such_range(total: Option<u64>) -> Response<Vec<u8>> {
    let mut b = Response::builder().status(StatusCode::RANGE_NOT_SATISFIABLE).header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");
    if let Some(t) = total {
        b = b.header(header::CONTENT_RANGE, format!("bytes */{t}"));
    }
    b.body(Vec::new()).unwrap()
}

async fn read_file(path: &std::path::Path, mime: Option<&str>, start: u64, end: Option<u64>) -> AppResult<Chunk> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    let mut f = tokio::fs::File::open(path).await?;
    let total = f.metadata().await?.len();
    let mut body = Vec::new();
    if start < total {
        // Trozos de 4 MiB: el WebView pide el resto según lo necesita.
        let end = end.unwrap_or(total - 1).min(total - 1).min(start + 4 * CHUNK - 1);
        f.seek(std::io::SeekFrom::Start(start)).await?;
        body = vec![0u8; (end - start + 1) as usize];
        f.read_exact(&mut body).await?;
    }
    Ok(Chunk { body, mime: plain_mime(mime), start, total: Some(total) })
}

/// `bytes=START-` o `bytes=START-END` (no admitimos multi-rango ni sufijos, ni rangos del revés:
/// como si no hubiera).
pub(crate) fn parse_range(v: &str) -> Option<Range> {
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
    if end.is_some_and(|e| e < start) {
        return None;
    }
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
    use super::*;

    #[test]
    fn forgets_the_start_of_another_file() {
        let (a, b) = ("aaaaaaaaaaa", "bbbbbbbbbbb");
        let warm = Warm::default();
        warm.put(a, Chunk::new(vec![1], "audio/webm", 0, Some(10)));
        warm.keep_if_same(a, Some(10));
        warm.keep_if_same(a, None);
        warm.keep_if_same(b, Some(5));
        assert!(warm.has(a));
        warm.keep_if_same(a, Some(11));
        assert!(!warm.has(a));
    }

    #[test]
    fn parses_ranges() {
        assert_eq!(parse_range("bytes=0-"), Some((0, None)));
        assert_eq!(parse_range("bytes=100-199"), Some((100, Some(199))));
        assert_eq!(parse_range("bytes=0-1,5-9"), None);
        assert_eq!(parse_range("items=0-1"), None);
        assert_eq!(parse_range("bytes=-500"), None);
        assert_eq!(parse_range("bytes=500-100"), None);
    }
}
