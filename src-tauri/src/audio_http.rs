//! Audio por HTTP en 127.0.0.1, solo para Linux: WebKitGTK reproduce con GStreamer, que no conoce
//! los protocolos propios del WebView, y con `stream://` no suena nada.
//!
//! Da lo mismo que [`crate::audio_proxy`], pero de corrido hasta el final: GStreamer no pide el
//! resto por su cuenta, toma el cierre de la conexión por el final de la canción.
//!
//! Solo se oye desde la propia máquina, y la dirección lleva una clave al azar
//! (`http://127.0.0.1:PUERTO/CLAVE/<video_id>`): ni otros usuarios ni una página web pueden usarlo.

use std::net::Ipv4Addr;
use std::time::Duration;

use tauri::Manager;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::ReadHalf;
use tokio::net::{TcpListener, TcpStream};

use crate::AppState;
use crate::audio_proxy::{self, Chunk, Range};
use crate::error::{AppError, AppResult};

/// De dónde sale el audio.
trait Source: Sync {
    /// Lo que haya desde el byte `start`, sin pasar de `end`; puede ser solo el comienzo.
    fn chunk(&self, id: &str, start: u64, end: Option<u64>) -> impl Future<Output = AppResult<Chunk>> + Send;
}

impl Source for AppState {
    fn chunk(&self, id: &str, start: u64, end: Option<u64>) -> impl Future<Output = AppResult<Chunk>> + Send {
        audio_proxy::chunk_at(self, id, start, end)
    }
}

const MAX_HEAD: usize = 16 * 1024;
const NOT_FOUND: &[u8] = b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
const BAD_GATEWAY: &[u8] = b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

/// Empieza a atender y devuelve la dirección, a la que solo le falta el `video_id`.
pub async fn start(app: tauri::AppHandle) -> AppResult<String> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let mut key = [0u8; 16];
    getrandom::fill(&mut key).map_err(|e| AppError::Other(e.to_string()))?;
    let key: String = key.iter().map(|b| format!("{b:02x}")).collect();
    let base = format!("http://{}/{key}/", listener.local_addr()?);
    tauri::async_runtime::spawn(async move {
        loop {
            let Ok((sock, _)) = listener.accept().await else {
                tokio::time::sleep(Duration::from_millis(200)).await;
                continue;
            };
            let (app, key) = (app.clone(), key.clone());
            tauri::async_runtime::spawn(async move {
                // Un error aquí es lo normal: el WebView corta al saltar o cambiar de pista.
                let _ = answer(sock, &key, app.state::<AppState>().inner()).await;
            });
        }
    });
    Ok(base)
}

/// Contesta una petición.
async fn answer(mut sock: TcpStream, key: &str, source: &impl Source) -> std::io::Result<()> {
    let Ok(Ok(Some(head))) = tokio::time::timeout(Duration::from_secs(10), read_head(&mut sock)).await else {
        return Ok(());
    };
    let Some((id, range)) = parse(&head, key) else {
        return sock.write_all(NOT_FOUND).await;
    };
    let (start, end) = range.unwrap_or((0, None));
    let (mut asks, mut sock) = sock.split();
    let Some(first) = wanted(&mut asks, source.chunk(id, start, end)).await else { return Ok(()) };
    let (mut chunk, total) = match first {
        Ok(Chunk { total: None, .. }) => return sock.write_all(BAD_GATEWAY).await, // sin tamaño no hay barra
        Ok(c) => {
            let total = c.total.unwrap_or_default();
            (c, total)
        }
        Err(e) => {
            crate::applog!("[audio] {id} → {e}");
            return sock.write_all(BAD_GATEWAY).await;
        }
    };
    if chunk.body.is_empty() {
        let none = format!("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return sock.write_all(none.as_bytes()).await;
    }

    let last = end.map_or(total - 1, |e| e.min(total - 1));
    let status = if range.is_some() { format!("206 Partial Content\r\nContent-Range: bytes {start}-{last}/{total}") } else { "200 OK".into() };
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {}\r\nContent-Length: {}\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        chunk.mime,
        last + 1 - start
    );
    sock.write_all(head.as_bytes()).await?;
    let mut at = start;
    loop {
        let n = chunk.body.len().min((last + 1 - at) as usize);
        sock.write_all(&chunk.body[..n]).await?;
        at += n as u64;
        if at > last {
            return sock.shutdown().await;
        }
        let Some(next) = wanted(&mut asks, source.chunk(id, at, Some(last))).await else { return Ok(()) };
        chunk = match next {
            Ok(c) if !c.body.is_empty() && c.total == Some(total) => c,
            // Cortar antes de lo anunciado es un error de red para el WebView: lo volverá a pedir.
            r => {
                if let Err(e) = r {
                    crate::applog!("[audio] {id} → {e}");
                }
                return Ok(());
            }
        };
    }
}

/// Lo que dé `work`, o nada si el WebView cierra antes la conexión (saltó o cambió de pista): seguir
/// bajando ese trozo le quitaría sitio a lo que ha pedido después.
async fn wanted<T>(asks: &mut ReadHalf<'_>, work: impl Future<Output = T>) -> Option<T> {
    let gone = async { while matches!(asks.read(&mut [0; 256]).await, Ok(1..)) {} };
    tokio::select! {
        r = work => Some(r),
        () = gone => None,
    }
}

async fn read_head(sock: &mut TcpStream) -> std::io::Result<Option<String>> {
    let mut buf = Vec::with_capacity(1024);
    while buf.len() < MAX_HEAD && sock.read_buf(&mut buf).await? > 0 {
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            return Ok(Some(String::from_utf8_lossy(&buf).into_owned()));
        }
    }
    Ok(None)
}

/// `GET /CLAVE/<video_id>[?…]` → el video y el rango pedido.
fn parse<'a>(head: &'a str, key: &str) -> Option<(&'a str, Option<Range>)> {
    let mut lines = head.split("\r\n");
    let path = lines.next()?.strip_prefix("GET /")?.split(' ').next()?;
    let id = path.strip_prefix(key)?.strip_prefix('/')?.split('?').next()?;
    let range = lines.filter_map(|l| l.split_once(':')).find(|(k, _)| k.eq_ignore_ascii_case("range"));
    Some((id, range.and_then(|(_, v)| audio_proxy::parse_range(v))))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Una canción que se da a trozos de 100 bytes y se corta en `fail_at`.
    struct Song {
        audio: Vec<u8>,
        fail_at: u64,
    }

    impl Source for Song {
        async fn chunk(&self, _: &str, start: u64, end: Option<u64>) -> AppResult<Chunk> {
            if start >= self.fail_at {
                return Err(AppError::Other("se cortó".into()));
            }
            let total = self.audio.len() as u64;
            let to = end.map_or(total, |e| (e + 1).min(total)).min(start + 100);
            let body = self.audio.get(start as usize..to as usize).unwrap_or_default().to_vec();
            Ok(Chunk::new(body, "audio/webm", start, Some(total)))
        }
    }

    #[tokio::test]
    async fn stops_downloading_when_nobody_waits() {
        struct Slow;
        impl Source for Slow {
            async fn chunk(&self, _: &str, _: u64, _: Option<u64>) -> AppResult<Chunk> {
                std::future::pending().await
            }
        }
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let mut client = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
        client.write_all(b"GET /clave/abcdefghijk HTTP/1.1\r\n\r\n").await.unwrap();
        let (sock, _) = listener.accept().await.unwrap();
        let answering = tokio::spawn(async move { answer(sock, "clave", &Slow).await });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!answering.is_finished());
        drop(client);
        let ended = tokio::time::timeout(Duration::from_secs(5), answering).await;
        assert!(ended.is_ok(), "siguió bajando");
    }

    /// Respuesta a `request`: cabecera y cuerpo.
    async fn ask(audio: Vec<u8>, fail_at: u64, request: &str) -> (String, Vec<u8>) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (sock, _) = listener.accept().await.unwrap();
            let _ = answer(sock, "clave", &Song { audio, fail_at }).await;
        });
        let mut sock = TcpStream::connect(addr).await.unwrap();
        sock.write_all(request.as_bytes()).await.unwrap();
        let mut got = Vec::new();
        sock.read_to_end(&mut got).await.unwrap();
        server.await.unwrap();
        let cut = got.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        (String::from_utf8(got[..cut].to_vec()).unwrap(), got[cut + 4..].to_vec())
    }

    #[tokio::test]
    async fn serves_whole_songs_and_ranges() {
        let audio: Vec<u8> = (0..1234u32).map(|i| (i % 251) as u8).collect();
        let get = |path: &str, extra: &str| format!("GET /{path} HTTP/1.1\r\nHost: x\r\n{extra}\r\n");
        let whole = u64::MAX;

        let (head, body) = ask(audio.clone(), whole, &get("clave/abcdefghijk?retry=1", "")).await;
        assert!(head.starts_with("HTTP/1.1 200") && head.contains("Content-Length: 1234"), "{head}");
        assert_eq!(body, audio);

        let (head, body) = ask(audio.clone(), whole, &get("clave/abcdefghijk", "range: bytes=1000-\r\n")).await;
        assert!(head.starts_with("HTTP/1.1 206") && head.contains("bytes 1000-1233/1234"), "{head}");
        assert_eq!(body, audio[1000..]);

        let (head, body) = ask(audio.clone(), whole, &get("clave/abcdefghijk", "Range: bytes=10-219\r\n")).await;
        assert!(head.contains("bytes 10-219/1234") && head.contains("Content-Length: 210"), "{head}");
        assert_eq!(body, audio[10..220]);

        assert!(ask(audio.clone(), whole, &get("clave/abcdefghijk", "Range: bytes=5000-\r\n")).await.0.starts_with("HTTP/1.1 416"));
        assert!(ask(audio.clone(), whole, &get("otra/abcdefghijk", "")).await.0.starts_with("HTTP/1.1 404"));
        assert!(ask(audio.clone(), 0, &get("clave/abcdefghijk", "")).await.0.starts_with("HTTP/1.1 502"));

        // Un corte a medias se nota: llega menos de lo anunciado.
        let (head, body) = ask(audio, 300, &get("clave/abcdefghijk", "")).await;
        assert!(head.contains("Content-Length: 1234"));
        assert_eq!(body.len(), 300);
    }
}
