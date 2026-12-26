//! Importador de playlists públicas de Spotify sin API keys.
//!
//! Estrategia: la página pública `open.spotify.com/embed/playlist/<id>` se
//! renderiza en el servidor e incluye el estado inicial como JSON dentro de
//! `<script id="__NEXT_DATA__">`. Lo extraemos con un parser HTML y lo
//! deserializamos con tolerancia (todos los campos opcionales) para resistir
//! cambios menores del formato.
//!
//! Limitación conocida: el embed sirve como máximo [`EMBED_TRACK_LIMIT`] pistas.

mod parse;
mod url;

pub use parse::parse_embed_html;
pub use url::{is_base62_id, parse_playlist_id};

use serde::Serialize;

use crate::error::{AppError, AppResult};

/// Tope de pistas que Spotify incluye en la página embed.
pub const EMBED_TRACK_LIMIT: usize = 100;

const USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotifyPlaylist {
    pub id: String,
    pub name: String,
    pub owner: Option<String>,
    pub cover_url: Option<String>,
    pub tracks: Vec<SpotifyTrack>,
    /// `true` si alcanzamos el tope del embed y podría haber más pistas.
    pub maybe_truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotifyTrack {
    pub uri: String,
    pub title: String,
    pub artists: String,
    pub duration_ms: u64,
    pub explicit: bool,
    /// Solo la trae la página de cada canción; la de la playlist no.
    #[serde(default)]
    pub cover_url: Option<String>,
}

/// Página embed de Spotify. Si pide calma (429), falla (5xx) o la red se corta un momento, se
/// reintenta esperando 1, 2, 4… segundos, hasta `max_wait`.
async fn embed_page(client: &reqwest::Client, path: &str, max_wait: u64) -> AppResult<String> {
    let mut wait = 1;
    loop {
        let res = client
            .get(format!("https://open.spotify.com/embed/{path}"))
            .header(reqwest::header::ACCEPT_LANGUAGE, "en")
            .send()
            .await;
        let err = match res {
            Ok(r) if r.status().is_success() => match r.text().await {
                Ok(html) => return Ok(html),
                Err(e) => e.into(),
            },
            Ok(r) => match r.status() {
                reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::BAD_REQUEST => return Err(AppError::PlaylistNotFound),
                s if s == reqwest::StatusCode::TOO_MANY_REQUESTS || s.is_server_error() => AppError::Other(format!("Spotify respondió HTTP {s}")),
                s => return Err(AppError::Other(format!("Spotify respondió HTTP {s}"))),
            },
            Err(e) => e.into(),
        };
        if wait > max_wait {
            return Err(err);
        }
        tokio::time::sleep(std::time::Duration::from_secs(wait)).await;
        wait *= 2;
    }
}

/// Datos de una canción a partir de su id (página embed de la propia canción).
pub async fn fetch_track(client: &reqwest::Client, id: &str) -> AppResult<SpotifyTrack> {
    // Muchas canciones seguidas: aquí es normal que pida calma.
    match embed_page(client, &format!("track/{id}"), 8).await {
        Err(AppError::PlaylistNotFound) => Err(AppError::Other("Spotify no tiene esa canción".into())),
        r => parse::parse_track_html(&r?),
    }
}

/// Cuántas canciones dice Spotify que tiene la playlist (la página embed solo enseña 100).
pub async fn playlist_total(client: &reqwest::Client, input: &str) -> AppResult<Option<u32>> {
    let id = parse_playlist_id(input)?;
    // Sin cabecera de navegador Spotify sirve la página con sus metadatos ya escritos.
    let html = client
        .get(format!("https://open.spotify.com/playlist/{id}"))
        .header(reqwest::header::USER_AGENT, "Muiska")
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    Ok(parse::song_count(&html))
}

/// Cliente HTTP compartido con cabeceras de navegador.
pub fn http_client() -> AppResult<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .timeout(std::time::Duration::from_secs(20))
        // Un servidor que no contesta se detecta pronto, aunque una descarga larga suba el tope.
        .connect_timeout(std::time::Duration::from_secs(10))
        .read_timeout(std::time::Duration::from_secs(15))
        .build()?)
}

/// Descarga y parsea una playlist pública a partir de su URL, URI o id.
pub async fn fetch_playlist(client: &reqwest::Client, input: &str) -> AppResult<SpotifyPlaylist> {
    let id = parse_playlist_id(input)?;
    let html = embed_page(client, &format!("playlist/{id}"), 2).await?;
    let mut playlist = parse_embed_html(&html)?;
    if playlist.id != id {
        // Spotify a veces redirige; confiamos en el id pedido por el usuario.
        playlist.id = id;
    }
    Ok(playlist)
}

#[cfg(test)]
mod live {
    /// Red real: `cargo test live_track_list -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn live_track_list() {
        let http = super::http_client().unwrap();
        let p = super::fetch_playlist(&http, "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M").await.unwrap();
        // La app pregunta el total con el id a secas.
        let total = super::playlist_total(&http, "37i9dQZF1DXcBWIGoYBM5M").await.unwrap();
        println!("{} pistas, total {total:?}", p.tracks.len());
        assert!(total.is_some_and(|n| n as usize >= p.tracks.len()));
        for t in p.tracks.iter().take(8) {
            let got = super::fetch_track(&http, t.uri.rsplit(':').next().unwrap()).await.unwrap();
            println!("{} / {} / {} ms / {:?}", got.title, got.artists, got.duration_ms, got.cover_url.is_some());
            assert_eq!(got.title, t.title);
        }
    }
}
