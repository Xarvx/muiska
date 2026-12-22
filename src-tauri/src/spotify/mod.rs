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
pub use url::parse_playlist_id;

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
    let res = client
        .get(format!("https://open.spotify.com/embed/playlist/{id}"))
        .header(reqwest::header::ACCEPT_LANGUAGE, "en")
        .send()
        .await?;

    match res.status() {
        s if s == reqwest::StatusCode::NOT_FOUND || s == reqwest::StatusCode::BAD_REQUEST => {
            return Err(AppError::PlaylistNotFound);
        }
        s if !s.is_success() => {
            return Err(AppError::Other(format!("Spotify respondió HTTP {s}")));
        }
        _ => {}
    }

    let html = res.text().await?;
    let mut playlist = parse_embed_html(&html)?;
    if playlist.id != id {
        // Spotify a veces redirige; confiamos en el id pedido por el usuario.
        playlist.id = id;
    }
    Ok(playlist)
}
