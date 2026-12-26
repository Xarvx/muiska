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

/// Lo primero que se pide de una pista: con una conexión floja, de esto depende lo que tarda en
/// sonar. WebKitGTK no arranca con menos de ~248 KB (medido); con 256 lo hace al momento.
const FIRST_PIECE: u64 = if cfg!(target_os = "linux") { 256 * 1024 } else { 96 * 1024 };

/// Lo primero que se pide al saltar: ~7 s de Opus.
const JUMP_PIECE: u64 = 128 * 1024;

/// Luego se pide cada vez tanto como lo que ya se ha dado seguido (ver [`Playing`]), hasta este tope:
/// lo que se baja para algo que ya nadie espera le quita sitio a lo siguiente.
const MAX_PIECE: u64 = 512 * 1024;

/// Lo que llega a servir una URL recortada (ver [`is_truncated`]).
const TRUNCATED_LEN: u64 = 256 * 1024;

/// Intentos por trozo ante errores transitorios (red, 5xx, URL caducada).
const MAX_ATTEMPTS: u32 = 4;

/// Rango pedido: `inicio-` o `inicio-fin`.
pub(crate) type Range = (u64, Option<u64>);

fn backoff(attempt: u32) -> std::time::Duration {
    std::time::Duration::from_millis(250 * 2u64.pow(attempt))
}

pub fn handle<R: Runtime>(ctx: UriSchemeContext<'_, R>, req: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let app = ctx.app_handle().clone();
    let (video_id, (start, _)) = asked(&req);
    if let (0, Some(state)) = (start, app.try_state::<AppState>()) {
        // Aquí y no en la tarea: cuenta el orden en que las pide el WebView.
        state.audio_now.put_on(video_id, true);
    }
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

/// El video y el rango que pide el `<audio>`; sin rango, desde el principio.
fn asked(req: &Request<Vec<u8>>) -> (&str, Range) {
    let range = req.headers().get(header::RANGE).and_then(|v| v.to_str().ok()).and_then(parse_range);
    (req.uri().path().trim_matches('/'), range.unwrap_or((0, None)))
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

/// Por dónde va lo que suena: decide cuánto pedir y qué ha dejado de hacer falta. Con una
/// conexión floja, todo lo que se baje de más se lo quita a lo que el usuario espera oír.
#[derive(Default)]
pub struct Playing(std::sync::Mutex<Now>);

#[derive(Default)]
struct Now {
    /// La canción puesta, y si el WebView la está pidiendo ya (antes de eso, se está preparando).
    video: String,
    asked: bool,
    /// Veces que se ha cambiado de canción o saltado: lo que se bajaba para antes ya no urge.
    jumps: u32,
    /// Lo que se va dando seguido: (video, primer byte, el siguiente).
    runs: Vec<(String, u64, u64)>,
}

impl Playing {
    const CAP: usize = 6;
    const LOOK: std::time::Duration = std::time::Duration::from_millis(100);

    fn now(&self) -> std::sync::MutexGuard<'_, Now> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Va a sonar `video_id`; `asked`, si el WebView lo está pidiendo ya.
    pub(crate) fn put_on(&self, video_id: &str, asked: bool) {
        let mut now = self.now();
        if now.video != video_id {
            now.video = video_id.to_owned();
            now.asked = false;
            now.jumps = now.jumps.wrapping_add(1);
        }
        now.asked |= asked;
    }

    fn is_on(&self, video_id: &str) -> bool {
        self.now().video == video_id
    }

    /// ¿Hace falta todavía lo que pide el WebView de `video_id`? Al poner otra canción, la de antes
    /// (ya en pausa) querría seguir bajando: espera a que la nueva esté lista y entonces ya no.
    async fn still_on(&self, video_id: &str) -> bool {
        for _ in 0..200 {
            let (same, asked) = {
                let now = self.now();
                (now.video == video_id, now.asked)
            };
            if same || asked {
                return same;
            }
            tokio::time::sleep(Self::LOOK).await;
        }
        true
    }

    /// Termina cuando se pone otra canción que no sea `video_id`.
    async fn another(&self, video_id: &str) {
        let before = self.now().video.clone();
        while [before.as_str(), video_id].contains(&self.now().video.as_str()) {
            tokio::time::sleep(Self::LOOK).await;
        }
    }

    /// Cuánto pedir desde `start`: poco al empezar o al saltar; después, tanto como lo ya dado.
    /// Así, mientras suena lo anterior da tiempo a que llegue lo siguiente aunque la red vaya justa.
    fn next_len(&self, video_id: &str, start: u64) -> u64 {
        let mut now = self.now();
        if now.video != video_id {
            return JUMP_PIECE; // la de antes: no estorba a la que suena
        }
        if let Some((_, from, _)) = now.runs.iter().rfind(|(v, _, next)| v == video_id && *next == start) {
            return (start - from).clamp(JUMP_PIECE, MAX_PIECE);
        }
        now.jumps = now.jumps.wrapping_add(1);
        if start == 0 { FIRST_PIECE } else { JUMP_PIECE }
    }

    fn jumps(&self) -> u32 {
        self.now().jumps
    }

    fn gave(&self, video_id: &str, start: u64, len: u64) {
        let runs = &mut self.now().runs;
        let from = match runs.iter().rposition(|(v, _, next)| v == video_id && *next == start) {
            Some(i) => runs.remove(i).1,
            None => start,
        };
        if runs.len() >= Self::CAP {
            runs.remove(0);
        }
        runs.push((video_id.to_owned(), from, start + len));
    }
}

/// Primeros trozos de las pistas precargadas: el primer sonido no espera a googlevideo.
#[derive(Default)]
pub struct Warm(std::sync::Mutex<Vec<(String, Chunk)>>);

impl Warm {
    const CAP: usize = 4;

    fn list(&self) -> std::sync::MutexGuard<'_, Vec<(String, Chunk)>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn has(&self, video_id: &str) -> bool {
        self.list().iter().any(|(v, _)| v == video_id)
    }

    fn get(&self, video_id: &str) -> Option<Chunk> {
        self.list().iter().find(|(v, _)| v == video_id).map(|(_, c)| c.clone())
    }

    /// Con otra URL puede venir otro archivo: el comienzo guardado ya no valdría.
    fn keep_if_same(&self, video_id: &str, total: Option<u64>) {
        self.list().retain(|(v, c)| v != video_id || total.is_none() || c.total == total);
    }

    fn put(&self, video_id: &str, chunk: Chunk) {
        let mut v = self.list();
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
    let fetch = async {
        let start = start_lock(state, video_id);
        let _start = start.lock().await;
        if state.audio_now.is_on(video_id) {
            return Ok(()); // ya se ha puesto: el WebView la está pidiendo
        }
        let chunk = fetch_chunk(state, video_id, 0, FIRST_PIECE - 1, None).await?;
        if !chunk.body.is_empty() {
            state.audio_warm.put(video_id, chunk);
        }
        Ok(())
    };
    tokio::select! {
        done = fetch => done,
        () = state.audio_now.another(video_id) => Ok(()), // esa va primero
    }
}

/// Ocupado mientras se baja de antemano el comienzo de `video_id`.
fn start_lock(state: &AppState, video_id: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    state.resolve_lock_for(&format!("w:{video_id}"))
}

/// El comienzo de `video_id`, si ya está aquí. Si se está bajando, espera a que llegue en vez de
/// pedirlo otra vez.
async fn ready_start(state: &AppState, video_id: &str) -> Option<Chunk> {
    let start = start_lock(state, video_id);
    let _ = tokio::time::timeout(std::time::Duration::from_secs(10), start.lock()).await;
    state.audio_warm.get(video_id)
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
/// bueno aunque la URL esté recortada. Si lo está, se traen los 256 KB: es lo que hay para sonar
/// hasta dar con otra.
pub(crate) async fn is_truncated(state: &AppState, stream: &db::CachedStream, warm: bool) -> bool {
    let len = known_len(stream);
    state.audio_warm.keep_if_same(&stream.video_id, len);
    let warm = warm && state.audio_now.is_on(&stream.video_id) && !has_start(state, &stream.video_id);
    let probe = async {
        let Some(len) = len.filter(|n| *n > TRUNCATED_LEN) else { return (false, None) };
        let last = request(state, stream, len - 1024, len - 1).timeout(std::time::Duration::from_secs(6)).send().await;
        let truncated = last.is_ok_and(|r| r.status() == StatusCode::FORBIDDEN);
        let more = truncated && warm && FIRST_PIECE < TRUNCATED_LEN;
        (truncated, if more { piece(state, stream, FIRST_PIECE, TRUNCATED_LEN).await } else { None })
    };
    let first = async { if warm { piece(state, stream, 0, FIRST_PIECE).await } else { None } };
    let ((truncated, more), first) = tokio::join!(probe, first);
    if let Some(mut c) = first {
        if let Some(more) = more.filter(|m| m.start == c.body.len() as u64) {
            c.body.extend_from_slice(&more.body);
        }
        state.audio_warm.put(&stream.video_id, c);
    }
    truncated
}

/// El audio de `from` a `to` (sin incluirlo), si llega a la primera y nadie pone otra canción.
async fn piece(state: &AppState, stream: &db::CachedStream, from: u64, to: u64) -> Option<Chunk> {
    tokio::select! {
        got = fetch_once(state, stream, from, to - 1, None) => match got {
            Ok(Got::Chunk(c)) if !c.body.is_empty() => Some(c),
            _ => None,
        },
        () = state.audio_now.another(&stream.video_id) => None,
    }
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

/// Lee la respuesta. Con `partial`, un trozo a medias también vale (quien lo quiera entero sigue
/// desde ahí): si se corta la red, o si ya nadie lo espera (`unwanted`).
async fn read_body(mut res: reqwest::Response, partial: bool, unwanted: impl Fn() -> bool) -> reqwest::Result<Vec<u8>> {
    let mut body = Vec::new();
    loop {
        match res.chunk().await {
            Ok(Some(part)) => body.extend_from_slice(&part),
            Ok(None) => return Ok(body),
            Err(e) if body.is_empty() || !partial => return Err(e),
            Err(_) => return Ok(body),
        }
        if partial && unwanted() {
            return Ok(body);
        }
    }
}

/// Pide `start..=end` una sola vez; puede dar solo el comienzo. `jumps`: si es para lo que suena,
/// los saltos que iban (ver [`Playing`]); con otro más, se deja a medias.
async fn fetch_once(state: &AppState, stream: &db::CachedStream, start: u64, end: u64, jumps: Option<u32>) -> AppResult<Got> {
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
        .and_then(|t| t.parse::<u64>().ok())
        .or(known);
    let whole = status != StatusCode::PARTIAL_CONTENT;
    // Sin saber el tamaño, un trozo a medias parecería el final de la canción.
    let unwanted = || jumps.is_some_and(|n| n != state.audio_now.jumps());
    let mut body = match read_body(res, !whole && total.is_some(), unwanted).await {
        Ok(b) => b,
        Err(e) => return Ok(Got::Cut(e.into())),
    };
    let total = if whole { Some(body.len() as u64) } else { total };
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
/// Puede dar solo el comienzo (ver [`fetch_once`]).
pub(crate) async fn fetch_chunk(state: &AppState, video_id: &str, start: u64, end: u64, jumps: Option<u32>) -> AppResult<Chunk> {
    let mut stream = media::ensure_stream(state, video_id, false).await?.0;
    let mut refused = 0;
    let mut last = AppError::YouTube("googlevideo no respondió".into());
    for attempt in 1..=MAX_ATTEMPTS {
        let again = attempt < MAX_ATTEMPTS;
        match fetch_once(state, &stream, start, end, jumps).await? {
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
    if start == 0 {
        state.audio_now.put_on(video_id, true);
    }
    if let Some((d, path)) = crate::downloads::local(&state.db, video_id).await? {
        return read_file(&path, d.mime.as_deref(), start, end).await;
    }
    if !state.audio_now.still_on(video_id).await {
        return Ok(Chunk { body: Vec::new(), mime: String::new(), start, total: None });
    }
    let last = start.saturating_add(state.audio_now.next_len(video_id, start) - 1);
    let jumps = state.audio_now.jumps();
    let ready = if start == 0 { ready_start(state, video_id).await } else { None };
    let chunk = match ready {
        Some(c) if end.is_none_or(|e| c.body.len() as u64 <= e + 1) => c,
        _ => fetch_chunk(state, video_id, start, end.map_or(last, |e| e.min(last)), Some(jumps)).await?,
    };
    state.audio_now.gave(video_id, start, chunk.body.len() as u64);
    Ok(chunk)
}

/// Respuesta a lo que pide el `<audio>`.
async fn serve(state: &AppState, req: &Request<Vec<u8>>) -> AppResult<Response<Vec<u8>>> {
    let (video_id, (start, end)) = asked(req);
    let chunk = chunk_at(state, video_id, start, end).await?;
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
        let end = end.unwrap_or(total - 1).min(total - 1).min(start + 4 * 1024 * 1024 - 1);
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
    fn pieces_grow_as_it_plays_and_start_over_after_a_jump() {
        let now = Playing::default();
        now.put_on("a", true);
        assert_eq!(now.next_len("a", 0), FIRST_PIECE);
        now.gave("a", 0, FIRST_PIECE);
        let jumps = now.jumps();
        let (mut at, mut last) = (FIRST_PIECE, 0);
        while last < MAX_PIECE {
            let n = now.next_len("a", at);
            assert!(n >= last && n <= at.max(JUMP_PIECE), "{n} desde {at}");
            now.gave("a", at, n);
            (at, last) = (at + n, n);
        }
        assert_eq!(now.jumps(), jumps);
        assert_eq!(now.next_len("a", at + 1), JUMP_PIECE); // saltó
        assert_eq!(now.jumps(), jumps + 1);
        now.gave("a", 5_000_000, 10);
        assert_eq!(now.next_len("a", at), MAX_PIECE); // y lo de antes sigue por donde iba
    }

    #[tokio::test]
    async fn the_song_just_chosen_goes_first() {
        let now = Playing::default();
        now.put_on("a", true);
        let jumps = now.jumps();
        assert!(now.still_on("a").await);

        // Mientras "b" se prepara, "a" espera; y lo que se bajaba para "a" se deja a medias.
        now.put_on("b", false);
        assert_eq!(now.jumps(), jumps + 1);
        let short = std::time::Duration::from_millis(250);
        assert!(tokio::time::timeout(short, now.still_on("a")).await.is_err());
        assert!(now.still_on("b").await);
        // El WebView ya está con "b": lo de "a" no hace falta, y si llega tarde no estorba.
        now.put_on("b", true);
        assert!(!now.still_on("a").await);
        assert_eq!(now.next_len("a", 700), JUMP_PIECE);
        assert_eq!(now.jumps(), jumps + 1);

        // Una precarga sigue si es la que se acaba poniendo, y se deja si se pone otra.
        let (c, d) = (now.another("c"), now.another("d"));
        tokio::pin!(c, d);
        assert!(tokio::time::timeout(short, async { tokio::join!(&mut c, &mut d) }).await.is_err());
        now.put_on("c", false);
        assert!(tokio::time::timeout(short, d).await.is_ok());
        assert!(tokio::time::timeout(short, c).await.is_err());
    }

    #[tokio::test]
    async fn half_a_piece_is_better_than_none() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        // Anuncia 1000 bytes, manda 300 y corta (`hang`: o se queda callado).
        let ask = async |hang: bool| {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/", listener.local_addr().unwrap());
            tokio::spawn(async move {
                let (mut sock, _) = listener.accept().await.unwrap();
                let _ = sock.read(&mut [0; 1024]).await;
                sock.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Length: 1000\r\n\r\n").await.unwrap();
                sock.write_all(&[7; 300]).await.unwrap();
                if hang {
                    std::future::pending::<()>().await;
                }
            });
            reqwest::get(url).await.unwrap()
        };
        assert_eq!(read_body(ask(false).await, true, || false).await.unwrap(), [7; 300]);
        assert!(read_body(ask(false).await, false, || true).await.is_err());
        let left = tokio::time::timeout(std::time::Duration::from_secs(5), read_body(ask(true).await, true, || true)).await;
        assert!(!left.expect("esperó a lo que ya no hacía falta").unwrap().is_empty());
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
