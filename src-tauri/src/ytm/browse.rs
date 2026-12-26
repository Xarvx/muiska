//! Búsqueda y exploración en YouTube Music (canciones, álbumes, artistas, playlists).
//! Todo lo que devuelve es de solo lectura y no toca la base de datos.

use rustypipe::model::{AlbumItem, ArtistItem, MusicPlaylistItem, Thumbnail, TrackItem};
use serde::Serialize;

use super::{YtMusic, calm, upscale_thumbnail};
use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtTrack {
    pub video_id: String,
    pub title: String,
    pub artists: String,
    pub album: Option<String>,
    pub duration_ms: i64,
    pub cover_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtAlbum {
    pub id: String,
    pub name: String,
    pub artists: String,
    pub year: Option<u16>,
    pub cover_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtArtist {
    pub id: String,
    pub name: String,
    pub subscribers: Option<u64>,
    pub avatar_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtPlaylist {
    pub id: String,
    pub name: String,
    pub owner: Option<String>,
    pub track_count: Option<u64>,
    pub cover_url: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResults {
    pub tracks: Vec<YtTrack>,
    pub albums: Vec<YtAlbum>,
    pub artists: Vec<YtArtist>,
    pub playlists: Vec<YtPlaylist>,
}

/// Álbum, playlist o artista abiertos: cabecera + pistas (+ álbumes si es artista).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Collection {
    /// "album" | "playlist" | "artist"
    pub kind: &'static str,
    pub id: String,
    pub name: String,
    pub subtitle: Option<String>,
    pub cover_url: Option<String>,
    pub tracks: Vec<YtTrack>,
    pub albums: Vec<YtAlbum>,
}

const MAX_PER_KIND: usize = 12;

pub(crate) fn best_cover(v: &[Thumbnail]) -> Option<String> {
    v.iter().max_by_key(|t| t.width).map(|t| upscale_thumbnail(&t.url))
}

fn names(v: &[rustypipe::model::ArtistId]) -> String {
    v.iter().map(|a| a.name.as_str()).collect::<Vec<_>>().join(", ")
}

pub(crate) fn track(t: TrackItem, fallback_cover: Option<&str>) -> YtTrack {
    YtTrack {
        cover_url: best_cover(&t.cover).or_else(|| fallback_cover.map(str::to_owned)),
        video_id: t.id,
        title: t.name,
        artists: names(&t.artists),
        album: t.album.map(|a| a.name),
        duration_ms: t.duration.map_or(0, |s| s as i64 * 1000),
    }
}

pub(crate) fn album(a: AlbumItem) -> YtAlbum {
    YtAlbum { cover_url: best_cover(&a.cover), artists: names(&a.artists), id: a.id, name: a.name, year: a.year }
}

pub(crate) fn artist(a: ArtistItem) -> YtArtist {
    YtArtist { avatar_url: best_cover(&a.avatar), id: a.id, name: a.name, subscribers: a.subscriber_count }
}

pub(crate) fn playlist(p: MusicPlaylistItem) -> YtPlaylist {
    YtPlaylist {
        cover_url: best_cover(&p.thumbnail),
        owner: p.channel.map(|c| c.name),
        id: p.id,
        name: p.name,
        track_count: p.track_count,
    }
}

impl YtMusic {
    /// Cuatro búsquedas en paralelo. Si alguna falla pero otra no, se devuelve lo que haya.
    pub async fn search_all(&self, query: &str) -> AppResult<SearchResults> {
        let q = self.query().await?;
        let (tracks, albums, artists, playlists) = tokio::join!(
            calm(q.music_search_tracks(query)),
            calm(q.music_search_albums(query)),
            calm(q.music_search_artists(query)),
            calm(q.music_search_playlists(query, false)),
        );

        let tracks = match tracks {
            Err(e) if albums.is_err() && artists.is_err() && playlists.is_err() => return Err(e),
            r => r,
        };

        Ok(SearchResults {
            tracks: tracks
                .map(|r| r.items.items.into_iter().take(MAX_PER_KIND * 2).map(|t| track(t, None)).collect())
                .unwrap_or_default(),
            albums: albums
                .map(|r| r.items.items.into_iter().take(MAX_PER_KIND).map(album).collect())
                .unwrap_or_default(),
            artists: artists
                .map(|r| r.items.items.into_iter().take(MAX_PER_KIND).map(artist).collect())
                .unwrap_or_default(),
            playlists: playlists
                .map(|r| r.items.items.into_iter().take(MAX_PER_KIND).map(playlist).collect())
                .unwrap_or_default(),
        })
    }

    /// Un solo tipo con más resultados (pestaña de la búsqueda → «Ver más»). Pide páginas
    /// hasta tener `limit` (como mucho 300); si una página falla, se queda con lo que haya.
    pub async fn search_kind(&self, kind: &str, query: &str, limit: usize) -> AppResult<SearchResults> {
        let q = self.query().await?;
        let limit = limit.clamp(1, 300);
        let mut out = SearchResults::default();
        match kind {
            "tracks" => {
                let mut r = calm(q.music_search_tracks(query)).await?.items;
                let _ = calm(r.extend_limit(&q, limit)).await;
                out.tracks = r.items.into_iter().take(limit).map(|t| track(t, None)).collect();
            }
            "albums" => {
                let mut r = calm(q.music_search_albums(query)).await?.items;
                let _ = calm(r.extend_limit(&q, limit)).await;
                out.albums = r.items.into_iter().take(limit).map(album).collect();
            }
            "artists" => {
                let mut r = calm(q.music_search_artists(query)).await?.items;
                let _ = calm(r.extend_limit(&q, limit)).await;
                out.artists = r.items.into_iter().take(limit).map(artist).collect();
            }
            "playlists" => {
                // Primero las de YouTube Music; si se quedan cortas, las de la comunidad.
                let mut r = calm(q.music_search_playlists(query, false)).await?.items;
                let _ = calm(r.extend_limit(&q, limit)).await;
                out.playlists = r.items.into_iter().take(limit).map(playlist).collect();
                if out.playlists.len() < limit {
                    if let Ok(c) = calm(q.music_search_playlists(query, true)).await {
                        let mut c = c.items;
                        let _ = calm(c.extend_limit(&q, limit - out.playlists.len())).await;
                        let seen: std::collections::HashSet<String> = out.playlists.iter().map(|p| p.id.clone()).collect();
                        let rest = limit - out.playlists.len();
                        out.playlists.extend(c.items.into_iter().map(playlist).filter(|p| !seen.contains(&p.id)).take(rest));
                    }
                }
            }
            other => return Err(AppError::Other(format!("Tipo de búsqueda desconocido: {other}"))),
        }
        Ok(out)
    }

    /// Artista cuyo nombre coincide (sin mayúsculas ni espacios de más) con `name`.
    pub async fn find_artist(&self, name: &str) -> AppResult<Option<YtArtist>> {
        let r = calm(self.query().await?.music_search_artists(name)).await?;
        let norm = |s: &str| s.trim().to_lowercase();
        let want = norm(name);
        Ok(r.items.items.into_iter().map(artist).find(|a| norm(&a.name) == want))
    }

    pub async fn open_album(&self, id: &str) -> AppResult<Collection> {
        let a = calm(self.query().await?.music_album(id)).await?;
        let cover = best_cover(&a.cover);
        let subtitle = [Some(names(&a.artists)), a.year.map(|y| y.to_string())]
            .into_iter()
            .flatten()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" · ");
        // Las pistas de un álbum no traen portada propia: usan la del álbum.
        let tracks = a.tracks.into_iter().map(|t| track(t, cover.as_deref())).collect();
        Ok(Collection {
            kind: "album",
            id: a.id,
            name: a.name,
            subtitle: Some(subtitle),
            cover_url: cover,
            tracks,
            albums: vec![],
        })
    }

    pub async fn open_playlist(&self, id: &str) -> AppResult<Collection> {
        let q = self.query().await?;
        let mut p = calm(q.music_playlist(id)).await?;
        // La primera respuesta trae ~100 pistas: se piden las demás (tope 5000).
        if let Err(e) = calm(p.tracks.extend_limit(&q, 5000)).await {
            crate::applog!("[ytm] playlist {id}: solo la primera página ({e})");
        }
        let cover = best_cover(&p.thumbnail);
        Ok(Collection {
            kind: "playlist",
            id: p.id,
            name: p.name,
            subtitle: p.channel.map(|c| c.name),
            cover_url: cover.clone(),
            tracks: p.tracks.items.into_iter().map(|t| track(t, cover.as_deref())).collect(),
            albums: vec![],
        })
    }

    pub async fn open_artist(&self, id: &str) -> AppResult<Collection> {
        let a = calm(self.query().await?.music_artist(id, false)).await?;
        let cover = best_cover(&a.header_image);
        Ok(Collection {
            kind: "artist",
            id: a.id,
            name: a.name,
            subtitle: a.subscriber_count.map(|n| format!("{n} suscriptores")),
            cover_url: cover.clone(),
            tracks: a.tracks.into_iter().map(|t| track(t, cover.as_deref())).collect(),
            albums: a.albums.into_iter().map(album).collect(),
        })
    }
}
