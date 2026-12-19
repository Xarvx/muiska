//! Recomendaciones: estanterías del Inicio a partir de lo que escuchas.
//!
//! Sin cuentas ni servidores propios: las semillas salen del historial local
//! (`play_history`) y de «Me gusta»; YouTube Music aporta las radios, lo
//! relacionado, las novedades y las listas de éxitos. El resultado se guarda en
//! `feed_cache` unas horas para que el Inicio abra al instante.

use std::collections::HashSet;
use std::future::Future;

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sqlx::SqlitePool;

use crate::db::now;
use crate::error::AppResult;
use crate::ytm::YtMusic;
use crate::ytm::browse::{YtAlbum, YtArtist, YtPlaylist, YtTrack};

/// Tarjeta de un mix: se abre como la radio de su canción semilla.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mix {
    pub video_id: String,
    pub name: String,
    pub subtitle: String,
    pub cover_url: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Shelf {
    pub key: String,
    pub title: String,
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mixes: Vec<Mix>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tracks: Vec<YtTrack>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub albums: Vec<YtAlbum>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artists: Vec<YtArtist>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub playlists: Vec<YtPlaylist>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Feed {
    pub shelves: Vec<Shelf>,
    pub generated_at: i64,
    /// Sin historial todavía: el Inicio enseña lo general (novedades, éxitos).
    pub cold_start: bool,
}

const HOME_TTL: i64 = 6 * 3600;
const GENRES_TTL: i64 = 7 * 24 * 3600;
const GENRE_TTL: i64 = 24 * 3600;

/// Una semilla: canción escuchada (o con «Me gusta») y cuánto pesa.
#[derive(Debug, Clone, sqlx::FromRow)]
struct Seed {
    video_id: String,
    title: String,
    artists: String,
    cover_url: Option<String>,
}

/// Lo más escuchado en 30 días, con las escuchas recientes pesando el doble.
async fn seeds(pool: &SqlitePool) -> AppResult<Vec<Seed>> {
    let since = now() - 30 * 86_400;
    let week = now() - 7 * 86_400;
    let mut out: Vec<Seed> = sqlx::query_as(
        "SELECT video_id, MAX(title) AS title, MAX(artists) AS artists, MAX(cover_url) AS cover_url,
                SUM(CASE WHEN played_at >= ?2 THEN 2 ELSE 1 END) AS plays
         FROM play_history
         WHERE video_id IS NOT NULL AND played_at >= ?1
         GROUP BY video_id ORDER BY plays DESC, MAX(played_at) DESC LIMIT 12",
    )
    .bind(since)
    .bind(week)
    .fetch_all(pool)
    .await?;
    if out.len() < 3 {
        // Poco historial: «Me gusta» (su emparejamiento con YouTube) completa las semillas.
        let liked: Vec<Seed> = sqlx::query_as(
            "SELECT m.video_id, t.title, t.artists, COALESCE(t.cover_url, m.cover_url) AS cover_url
             FROM playlists p JOIN playlist_tracks pt ON pt.playlist_id = p.id
             JOIN tracks t ON t.id = pt.track_id JOIN yt_matches m ON m.track_id = t.id
             WHERE p.source = 'local' AND p.source_id = 'liked' ORDER BY pt.position DESC LIMIT 12",
        )
        .fetch_all(pool)
        .await
        .unwrap_or_default();
        for s in liked {
            if !out.iter().any(|o| o.video_id == s.video_id) {
                out.push(s);
            }
        }
    }
    Ok(out)
}

/// Videos escuchados en los últimos días: no se recomiendan otra vez enseguida.
async fn recently_played(pool: &SqlitePool) -> HashSet<String> {
    sqlx::query_scalar::<_, String>("SELECT DISTINCT video_id FROM play_history WHERE video_id IS NOT NULL AND played_at >= ?1")
        .bind(now() - 3 * 86_400)
        .fetch_all(pool)
        .await
        .unwrap_or_default()
        .into_iter()
        .collect()
}

fn first_artist(s: &str) -> &str {
    s.split([',', '&']).next().unwrap_or(s).trim()
}

/// Intercala varias listas (una pista de cada radio por turno) sin repetir.
fn interleave(lists: Vec<Vec<YtTrack>>, skip: &HashSet<String>, max: usize) -> Vec<YtTrack> {
    let mut seen: HashSet<String> = skip.clone();
    let mut out = Vec::new();
    let longest = lists.iter().map(Vec::len).max().unwrap_or(0);
    for i in 0..longest {
        for l in &lists {
            if let Some(t) = l.get(i) {
                if seen.insert(t.video_id.clone()) {
                    out.push(t.clone());
                    if out.len() >= max {
                        return out;
                    }
                }
            }
        }
    }
    out
}

pub async fn home(pool: &SqlitePool, yt: &YtMusic, force: bool) -> AppResult<Feed> {
    let key = format!("home:{}", crate::ytm::content_lang());
    cached(pool, &key, HOME_TTL, force, || build_home(pool, yt)).await
}

async fn build_home(pool: &SqlitePool, yt: &YtMusic) -> AppResult<Feed> {
    let seeds = seeds(pool).await?;
    let skip = recently_played(pool).await;
    let mut shelves = Vec::new();

    // Radios de las tres semillas más fuertes + lo relacionado con la primera.
    let top: Vec<&Seed> = seeds.iter().take(3).collect();
    let radios = {
        let seed = |i: usize| top.get(i).map(|s| s.video_id.clone());
        let one = |id: Option<String>| async move {
            match id {
                Some(id) => yt.radio(&id).await,
                None => Ok(Vec::new()),
            }
        };
        let (a, b, c) = tokio::join!(one(seed(0)), one(seed(1)), one(seed(2)));
        [a, b, c]
    };
    let related = match seeds.first() {
        Some(s) => yt.related(&s.video_id).await.ok(),
        None => None,
    };
    let (new_albums, charts) = tokio::join!(yt.new_albums(), yt.charts());

    let radio_lists: Vec<Vec<YtTrack>> = radios
        .into_iter()
        // La primera pista de una radio es la semilla misma.
        .map(|r| r.map(|v| v.into_iter().skip(1).collect()).unwrap_or_default())
        .collect();
    let for_you = interleave(radio_lists, &skip, 24);
    if !for_you.is_empty() {
        shelves.push(Shelf {
            key: "for-you".into(),
            title: "Para ti".into(),
            subtitle: Some("A partir de lo que más escuchas".into()),
            tracks: for_you,
            ..Default::default()
        });
    }

    // Un mix por semilla (hasta 6): cada uno es la radio de esa canción.
    let mut artists_seen = HashSet::new();
    let mixes: Vec<Mix> = seeds
        .iter()
        .filter(|s| artists_seen.insert(first_artist(&s.artists).to_lowercase()))
        .take(6)
        .map(|s| Mix {
            video_id: s.video_id.clone(),
            name: format!("Mix de {}", first_artist(&s.artists)),
            subtitle: format!("Con {} y más", s.title),
            cover_url: s.cover_url.clone(),
        })
        .collect();
    if !mixes.is_empty() {
        shelves.push(Shelf { key: "mixes".into(), title: "Tus mixes".into(), mixes, ..Default::default() });
    }

    if let (Some(r), Some(s)) = (related, seeds.first()) {
        let artist = first_artist(&s.artists).to_owned();
        let tracks: Vec<YtTrack> = r.tracks.into_iter().filter(|t| !skip.contains(&t.video_id)).take(20).collect();
        if !tracks.is_empty() {
            shelves.push(Shelf {
                key: "because".into(),
                title: format!("Porque escuchas a {artist}"),
                subtitle: Some(s.title.clone()),
                tracks,
                ..Default::default()
            });
        }
        if !r.artists.is_empty() {
            shelves.push(Shelf { key: "similar-artists".into(), title: "Artistas parecidos".into(), artists: r.artists, ..Default::default() });
        }
        if !r.playlists.is_empty() {
            shelves.push(Shelf { key: "playlists".into(), title: "Playlists que te pueden gustar".into(), playlists: r.playlists, ..Default::default() });
        }
        if !r.albums.is_empty() {
            shelves.push(Shelf { key: "albums".into(), title: "Álbumes recomendados".into(), albums: r.albums, ..Default::default() });
        }
    }

    if let Ok(albums) = new_albums {
        if !albums.is_empty() {
            shelves.push(Shelf { key: "new".into(), title: "Novedades".into(), albums: albums.into_iter().take(16).collect(), ..Default::default() });
        }
    }
    if let Ok(c) = charts {
        let list = if c.trending.is_empty() { c.top } else { c.trending };
        if !list.is_empty() {
            shelves.push(Shelf { key: "charts".into(), title: "Tendencias".into(), tracks: list.into_iter().take(20).collect(), ..Default::default() });
        }
        if !c.playlists.is_empty() {
            shelves.push(Shelf { key: "chart-lists".into(), title: "Listas de éxitos".into(), playlists: c.playlists.into_iter().take(16).collect(), ..Default::default() });
        }
        if !c.artists.is_empty() {
            shelves.push(Shelf { key: "chart-artists".into(), title: "Artistas del momento".into(), artists: c.artists.into_iter().take(16).collect(), ..Default::default() });
        }
    }

    Ok(Feed { shelves, generated_at: now(), cold_start: seeds.is_empty() })
}

pub async fn genres(pool: &SqlitePool, yt: &YtMusic) -> AppResult<Vec<crate::ytm::discover::Genre>> {
    cached(pool, &format!("genres:{}", crate::ytm::content_lang()), GENRES_TTL, false, || yt.genres()).await
}

pub async fn genre(pool: &SqlitePool, yt: &YtMusic, id: &str) -> AppResult<serde_json::Value> {
    let key = format!("genre:{}:{id}", crate::ytm::content_lang());
    cached(pool, &key, GENRE_TTL, false, || async {
        Ok(serde_json::to_value(yt.genre(id).await?).unwrap_or_default())
    })
    .await
}

/// Devuelve lo guardado si es reciente; si no, lo calcula y lo guarda.
/// Si el cálculo falla y hay algo guardado (aunque viejo), se usa eso.
async fn cached<T, F, Fut>(pool: &SqlitePool, key: &str, ttl: i64, force: bool, make: F) -> AppResult<T>
where
    T: Serialize + DeserializeOwned,
    F: FnOnce() -> Fut,
    Fut: Future<Output = AppResult<T>>,
{
    let row: Option<(String, i64)> = sqlx::query_as("SELECT json, fetched_at FROM feed_cache WHERE key = ?1")
        .bind(key)
        .fetch_optional(pool)
        .await?;
    let old = row.and_then(|(j, at)| serde_json::from_str::<T>(&j).ok().map(|v| (v, at)));
    let old = match old {
        Some((v, at)) if !force && now() - at < ttl => return Ok(v),
        o => o,
    };
    match make().await {
        Ok(v) => {
            if let Ok(j) = serde_json::to_string(&v) {
                let _ = sqlx::query("INSERT OR REPLACE INTO feed_cache (key, json, fetched_at) VALUES (?1, ?2, ?3)")
                    .bind(key)
                    .bind(j)
                    .bind(now())
                    .execute(pool)
                    .await;
            }
            Ok(v)
        }
        Err(e) => match old {
            Some((v, _)) => Ok(v),
            None => Err(e),
        },
    }
}

/// Olvida el Inicio calculado (p. ej. tras importar un respaldo).
pub async fn invalidate_home(pool: &SqlitePool) {
    let _ = sqlx::query("DELETE FROM feed_cache WHERE key = 'home' OR key LIKE 'home:%'").execute(pool).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(id: &str) -> YtTrack {
        YtTrack { video_id: id.into(), title: id.into(), artists: "A".into(), album: None, duration_ms: 0, cover_url: None }
    }

    #[test]
    fn interleaves_without_repeats_or_skipped() {
        let skip: HashSet<String> = ["x".to_string()].into();
        let out = interleave(vec![vec![t("a"), t("b"), t("x")], vec![t("c"), t("a"), t("d")]], &skip, 10);
        let ids: Vec<_> = out.iter().map(|t| t.video_id.as_str()).collect();
        assert_eq!(ids, ["a", "c", "b", "d"]);
    }

    #[test]
    fn first_artist_splits_credits() {
        assert_eq!(first_artist("TV Girl, Mac DeMarco"), "TV Girl");
        assert_eq!(first_artist("Surf Curse"), "Surf Curse");
    }

    /// Red real: cargo test --lib recs -- --ignored --nocapture.
    #[tokio::test]
    #[ignore]
    async fn builds_home_online() {
        let pool = crate::db::open_in_memory().await.unwrap();
        let yt = YtMusic::new(None).unwrap();
        let found = yt.rp.query().music_search_tracks("Freaks Surf Curse").await.unwrap();
        let vid = found.items.items[0].id.clone();
        crate::db::record_play(&pool, &crate::db::NewPlay {
            track_id: None, video_id: Some(vid.clone()), title: "Freaks".into(), artists: "Surf Curse".into(),
            album: None, cover_url: None, duration_ms: 147_000,
        }).await.unwrap();
        let f = build_home(&pool, &yt).await.unwrap();
        for s in &f.shelves {
            println!("{} · {} mixes {} tracks {} albums {} artists {} playlists", s.title, s.mixes.len(), s.tracks.len(), s.albums.len(), s.artists.len(), s.playlists.len());
        }
        assert!(f.shelves.len() >= 3);
        let g = yt.genres().await.unwrap();
        println!("{} géneros, p. ej. {:?}", g.len(), g.first());
        println!("related: {:?}", yt.related(&vid).await.map(|r| (r.tracks.len(), r.artists.len(), r.playlists.len(), r.albums.len())));
        println!("charts: {:?}", yt.charts().await.map(|c| (c.top.len(), c.playlists.len(), c.artists.len())));
        let s = yt.suggest("tv gi").await.unwrap();
        println!("sugerencias: {s:?}");
    }

    #[tokio::test]
    async fn cache_roundtrip_and_fallback() {
        let pool = crate::db::open_in_memory().await.unwrap();
        let v: Vec<i32> = cached(&pool, "k", 100, false, || async { Ok(vec![1, 2]) }).await.unwrap();
        assert_eq!(v, [1, 2]);
        // Reciente: no se recalcula.
        let v: Vec<i32> = cached(&pool, "k", 100, false, || async { Ok(vec![9]) }).await.unwrap();
        assert_eq!(v, [1, 2]);
        // Forzado pero falla: se queda lo guardado.
        let v: Vec<i32> = cached(&pool, "k", 100, true, || async { Err(crate::error::AppError::Other("x".into())) }).await.unwrap();
        assert_eq!(v, [1, 2]);
    }
}
