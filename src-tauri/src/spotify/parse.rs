use scraper::{Html, Selector};
use serde::Deserialize;

use super::{EMBED_TRACK_LIMIT, SpotifyPlaylist, SpotifyTrack};
use crate::error::{AppError, AppResult};

// --- Forma (parcial) del JSON `__NEXT_DATA__` del embed -------------------
// Todo es opcional / con default: preferimos importar datos parciales a
// fallar por un campo nuevo o renombrado.

#[derive(Deserialize)]
struct NextData {
    props: Props,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Props {
    page_props: PageProps,
}

#[derive(Deserialize)]
struct PageProps {
    #[serde(default)]
    state: Option<State>,
}

#[derive(Deserialize)]
struct State {
    #[serde(default)]
    data: Option<Data>,
}

#[derive(Deserialize)]
struct Data {
    #[serde(default)]
    entity: Option<Entity>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entity {
    #[serde(rename = "type", default)]
    kind: Option<String>,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    subtitle: Option<String>,
    #[serde(default)]
    cover_art: Option<CoverArt>,
    #[serde(default)]
    track_list: Vec<EmbedTrack>,
}

#[derive(Deserialize)]
struct CoverArt {
    #[serde(default)]
    sources: Vec<ImageSource>,
}

#[derive(Deserialize)]
struct ImageSource {
    url: String,
    #[serde(default)]
    width: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EmbedTrack {
    #[serde(default)]
    uri: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    subtitle: Option<String>,
    #[serde(default)]
    duration: Option<u64>,
    #[serde(default)]
    is_explicit: Option<bool>,
    #[serde(default)]
    entity_type: Option<String>,
}

/// Parsea el HTML de `open.spotify.com/embed/playlist/<id>`.
pub fn parse_embed_html(html: &str) -> AppResult<SpotifyPlaylist> {
    let doc = Html::parse_document(html);
    let selector = Selector::parse(r#"script#__NEXT_DATA__"#).expect("selector estático válido");
    let json = doc
        .select(&selector)
        .next()
        .map(|el| el.text().collect::<String>())
        .ok_or_else(|| AppError::SpotifyFormat("no se encontró __NEXT_DATA__".into()))?;

    let data: NextData = serde_json::from_str(&json)
        .map_err(|e| AppError::SpotifyFormat(format!("JSON inesperado: {e}")))?;

    let entity = data
        .props
        .page_props
        .state
        .and_then(|s| s.data)
        .and_then(|d| d.entity)
        .ok_or(AppError::PlaylistNotFound)?;

    if let Some(kind) = entity.kind.as_deref() {
        if kind != "playlist" {
            return Err(AppError::SpotifyFormat(format!("se esperaba una playlist, llegó «{kind}»")));
        }
    }

    let id = entity
        .id
        .ok_or_else(|| AppError::SpotifyFormat("la playlist no tiene id".into()))?;
    let name = entity
        .name
        .or(entity.title)
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| "Playlist sin nombre".into());

    // La fuente más grande disponible; si no hay ancho, la primera.
    let cover_url = entity.cover_art.and_then(|c| {
        c.sources
            .into_iter()
            .max_by_key(|s| s.width.unwrap_or(0))
            .map(|s| s.url)
    });

    let raw_count = entity.track_list.len();
    let tracks: Vec<SpotifyTrack> = entity
        .track_list
        .into_iter()
        .filter_map(|t| {
            // Ignora episodios de podcast u otros tipos.
            if t.entity_type.as_deref().is_some_and(|k| k != "track") {
                return None;
            }
            let uri = t.uri.filter(|u| u.starts_with("spotify:track:") || u.starts_with("spotify:local:"))?;
            let title = t.title.filter(|s| !s.trim().is_empty())?;
            Some(SpotifyTrack {
                uri,
                title: title.trim().to_owned(),
                artists: normalize_artists(t.subtitle.as_deref().unwrap_or_default()),
                duration_ms: t.duration.unwrap_or(0),
                explicit: t.is_explicit.unwrap_or(false),
            })
        })
        .collect();

    Ok(SpotifyPlaylist {
        id,
        name: name.trim().to_owned(),
        owner: entity.subtitle.filter(|s| !s.trim().is_empty()),
        cover_url,
        maybe_truncated: raw_count >= EMBED_TRACK_LIMIT,
        tracks,
    })
}

/// El embed mezcla `"A, B"` y `"A,B"`; unificamos a `"A, B"`.
fn normalize_artists(raw: &str) -> String {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(", ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_artist_separators() {
        assert_eq!(normalize_artists("Justice,Tame Impala , SZA"), "Justice, Tame Impala, SZA");
        assert_eq!(normalize_artists("  "), "");
    }

    /// Fixture sintético que reproduce la forma del embed real.
    fn fixture(track_list: &str) -> String {
        format!(
            r#"<!DOCTYPE html><html><head><title>x</title></head><body>
<div id="__next"></div>
<script id="__NEXT_DATA__" type="application/json">{{
  "props": {{ "pageProps": {{ "state": {{ "data": {{ "entity": {{
    "type": "playlist",
    "id": "0pqaZ4wBZ7vQpdMLvdpZ6m",
    "name": "Cumbia & Noche",
    "title": "Cumbia & Noche",
    "subtitle": "Lucía",
    "coverArt": {{ "sources": [
      {{ "url": "https://i.scdn.co/image/small", "width": 60 }},
      {{ "url": "https://i.scdn.co/image/large", "width": 640 }}
    ] }},
    "trackList": [{track_list}]
  }} }} }} }} }},
  "page": "/embed/playlist/[id]"
}}</script></body></html>"#
        )
    }

    const TRACKS: &str = r#"
      { "uri": "spotify:track:4uLU6hMCjMI75M1A2tKUQC", "title": "La Pollera Colorá",
        "subtitle": "Wilson Choperena, Pedro Salcedo", "duration": 183000, "isExplicit": false, "entityType": "track" },
      { "uri": "spotify:episode:1111111111111111111111", "title": "Un podcast", "entityType": "episode" },
      { "uri": "spotify:track:7ouMYWpwJ422jRcDASZB7P", "title": "  Explícita  ",
        "subtitle": "Artista", "duration": 200500, "isExplicit": true, "entityType": "track" },
      { "uri": "spotify:local:Artista:Album:Demo:180", "title": "Demo local", "subtitle": "Yo", "duration": 180000 },
      { "uri": "spotify:track:0000000000000000000000", "title": "", "subtitle": "Sin título" }
    "#;

    #[test]
    fn parses_playlist_and_tracks() {
        let pl = parse_embed_html(&fixture(TRACKS)).unwrap();
        assert_eq!(pl.id, "0pqaZ4wBZ7vQpdMLvdpZ6m");
        assert_eq!(pl.name, "Cumbia & Noche");
        assert_eq!(pl.owner.as_deref(), Some("Lucía"));
        assert_eq!(pl.cover_url.as_deref(), Some("https://i.scdn.co/image/large"));
        assert!(!pl.maybe_truncated);

        let titles: Vec<_> = pl.tracks.iter().map(|t| t.title.as_str()).collect();
        assert_eq!(titles, ["La Pollera Colorá", "Explícita", "Demo local"]);
        assert_eq!(pl.tracks[0].artists, "Wilson Choperena, Pedro Salcedo");
        assert_eq!(pl.tracks[0].duration_ms, 183_000);
        assert!(pl.tracks[1].explicit);
        assert!(pl.tracks[2].uri.starts_with("spotify:local:"));
    }

    #[test]
    fn flags_possible_truncation_at_embed_limit() {
        let one = r#"{ "uri": "spotify:track:4uLU6hMCjMI75M1A2tKUQC", "title": "x", "subtitle": "y", "duration": 1 }"#;
        let many = vec![one; EMBED_TRACK_LIMIT].join(",");
        let pl = parse_embed_html(&fixture(&many)).unwrap();
        assert_eq!(pl.tracks.len(), EMBED_TRACK_LIMIT);
        assert!(pl.maybe_truncated);
    }

    #[test]
    fn missing_entity_means_not_found() {
        let html = r#"<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"state":{"data":{}}}}}</script>"#;
        assert!(matches!(parse_embed_html(html), Err(AppError::PlaylistNotFound)));
    }

    #[test]
    fn missing_script_is_format_error() {
        assert!(matches!(parse_embed_html("<html></html>"), Err(AppError::SpotifyFormat(_))));
    }
}
