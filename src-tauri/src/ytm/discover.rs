//! Descubrir en YouTube Music: radio de una canción, relacionados, géneros y
//! estados de ánimo, novedades, listas de éxitos y sugerencias de búsqueda.
//! Todo es de solo lectura; la caché y la mezcla viven en [`crate::recs`].

use serde::Serialize;

use super::browse::{Collection, YtAlbum, YtArtist, YtPlaylist, YtTrack, album, artist, playlist, track};
use super::{YtMusic, yt_err};
use crate::error::AppResult;

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Genre {
    pub id: String,
    pub name: String,
    pub is_mood: bool,
    /// Color de la tarjeta en YouTube Music, `#rrggbb`.
    pub color: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GenreSection {
    pub name: String,
    pub playlists: Vec<YtPlaylist>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GenrePage {
    pub id: String,
    pub name: String,
    pub sections: Vec<GenreSection>,
}

#[derive(Debug, Clone, Default, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Related {
    pub tracks: Vec<YtTrack>,
    pub albums: Vec<YtAlbum>,
    pub artists: Vec<YtArtist>,
    pub playlists: Vec<YtPlaylist>,
}

#[derive(Debug, Clone, Default, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Charts {
    pub top: Vec<YtTrack>,
    pub trending: Vec<YtTrack>,
    pub artists: Vec<YtArtist>,
    pub playlists: Vec<YtPlaylist>,
}

/// Una radio de YouTube Music trae ~50 pistas; con eso basta para una sesión.
const RADIO_MAX: usize = 50;

impl YtMusic {
    /// Consultas de descubrimiento en el idioma de la interfaz (nombres de géneros, secciones,
    /// listas). El emparejado de pistas sigue con el idioma por defecto, que es el que mejor se prueba.
    fn es(&self) -> rustypipe::client::RustyPipeQuery {
        use rustypipe::param::Language;
        self.rp.query().lang(if super::content_lang() == "en" { Language::En } else { Language::Es })
    }

    /// Pistas parecidas a `video_id` (la «radio» de la canción). La primera es la propia semilla.
    pub async fn radio(&self, video_id: &str) -> AppResult<Vec<YtTrack>> {
        let p = self.rp.query().music_radio_track(video_id).await.map_err(yt_err)?;
        Ok(p.items.into_iter().take(RADIO_MAX).map(|t| track(t, None)).collect())
    }

    /// La radio como colección, para abrirla como una playlist más.
    pub async fn open_radio(&self, video_id: &str, name: Option<&str>) -> AppResult<Collection> {
        let tracks = self.radio(video_id).await?;
        let seed = tracks.first();
        Ok(Collection {
            kind: "radio",
            id: video_id.to_owned(),
            name: name
                .map(str::to_owned)
                .or_else(|| seed.map(|t| format!("Mix de {}", t.title)))
                .unwrap_or_else(|| "Mix".into()),
            subtitle: Some("Radio a partir de una canción".into()),
            cover_url: seed.and_then(|t| t.cover_url.clone()),
            tracks,
            albums: vec![],
        })
    }

    /// Canciones, artistas, álbumes y playlists relacionados con una canción.
    pub async fn related(&self, video_id: &str) -> AppResult<Related> {
        let q = self.rp.query();
        let details = q.music_details(video_id).await.map_err(yt_err)?;
        let Some(rid) = details.related_id else { return Ok(Related::default()) };
        let r = q.music_related(&rid).await.map_err(yt_err)?;
        Ok(Related {
            tracks: r.tracks.into_iter().map(|t| track(t, None)).collect(),
            albums: r.albums.into_iter().map(album).collect(),
            artists: r.artists.into_iter().map(artist).collect(),
            playlists: r.playlists.into_iter().map(playlist).collect(),
        })
    }

    pub async fn genres(&self) -> AppResult<Vec<Genre>> {
        let v = self.es().music_genres().await.map_err(yt_err)?;
        Ok(v
            .into_iter()
            .map(|g| Genre { id: g.id, name: g.name, is_mood: g.is_mood, color: format!("#{:06x}", g.color & 0xff_ffff) })
            .collect())
    }

    pub async fn genre(&self, id: &str) -> AppResult<GenrePage> {
        let g = self.es().music_genre(id).await.map_err(yt_err)?;
        Ok(GenrePage {
            id: g.id,
            name: g.name,
            sections: g
                .sections
                .into_iter()
                .filter(|s| !s.playlists.is_empty())
                .map(|s| GenreSection { name: s.name, playlists: s.playlists.into_iter().map(playlist).collect() })
                .collect(),
        })
    }

    pub async fn new_albums(&self) -> AppResult<Vec<YtAlbum>> {
        let v = self.es().music_new_albums().await.map_err(yt_err)?;
        Ok(v.into_iter().map(album).collect())
    }

    pub async fn charts(&self) -> AppResult<Charts> {
        // Las pistas de las listas de éxitos ya no vienen en la página (YouTube las pasó a\r
        // playlists): se usan esas playlists y los artistas.\r
        let c = self.es().music_charts(None).await.map_err(yt_err)?;
        Ok(Charts {
            top: c.top_tracks.into_iter().map(|t| track(t, None)).collect(),
            trending: c.trending_tracks.into_iter().map(|t| track(t, None)).collect(),
            artists: c.artists.into_iter().map(artist).collect(),
            playlists: c.playlists.into_iter().map(playlist).collect(),
        })
    }

    /// Términos sugeridos mientras se escribe.
    pub async fn suggest(&self, query: &str) -> AppResult<Vec<String>> {
        let s = self.rp.query().music_search_suggestion(query).await.map_err(yt_err)?;
        Ok(s.terms.into_iter().take(8).collect())
    }
}
