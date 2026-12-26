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
use crate::error::{AppError, AppResult};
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
    /// Es el de la última vez y ya toca renovarlo: la UI lo enseña y pide otro por detrás.
    #[serde(default)]
    pub stale: bool,
}

const HOME_TTL: i64 = 6 * 3600;
/// Un Inicio al que le faltan secciones (YouTube falló a medias) se renueva pronto.
const PARTIAL_TTL: i64 = 10 * 60;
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
    home_with(pool, force, || build_home(pool, yt)).await
}

/// Lo guardado sale al instante, aunque haya caducado (`stale`). Un Inicio sin nada de YouTube
/// nunca se guarda ni se da por bueno: antes, abrir la app con la red aún despertando dejaba el
/// Inicio vacío durante horas.
async fn home_with<F, Fut>(pool: &SqlitePool, force: bool, make: F) -> AppResult<Feed>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = AppResult<(Feed, bool)>>,
{
    let key = format!("home:{}", crate::ytm::content_lang());
    let asked = now();
    if let (Some((f, at)), false) = (saved_home(pool, &key).await?, force) {
        return Ok(Feed { stale: asked - at >= HOME_TTL, ..f });
    }
    // Se calcula una vez aunque lo pidan varios a la vez: el segundo se lleva el del primero.
    static BUILDING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = BUILDING.lock().await;
    let old = saved_home(pool, &key).await?;
    if let Some((f, _)) = old.as_ref().filter(|(_, at)| *at > asked) {
        return Ok(f.clone());
    }
    let (feed, complete) = match (make().await, old) {
        (Ok((f, complete)), old) => match old {
            // A medias y con menos que antes: mejor lo que ya había.
            Some((o, _)) if !complete && f.shelves.len() < o.shelves.len() => return Ok(o),
            _ => (f, complete),
        },
        (Err(_), Some((o, _))) => return Ok(o),
        (Err(e), None) => return Err(e),
    };
    if feed.has_online() {
        if let Ok(j) = serde_json::to_string(&feed) {
            let at = if complete { now() } else { now() - HOME_TTL + PARTIAL_TTL };
            let _ = sqlx::query("INSERT OR REPLACE INTO feed_cache (key, json, fetched_at) VALUES (?1, ?2, ?3)")
                .bind(&key)
                .bind(j)
                .bind(at)
                .execute(pool)
                .await;
        }
    }
    Ok(feed)
}

/// El último Inicio guardado que trae algo de YouTube Music, y cuándo se calculó.
async fn saved_home(pool: &SqlitePool, key: &str) -> AppResult<Option<(Feed, i64)>> {
    let row: Option<(String, i64)> =
        sqlx::query_as("SELECT json, fetched_at FROM feed_cache WHERE key = ?1").bind(key).fetch_optional(pool).await?;
    Ok(row.and_then(|(j, at)| Some((serde_json::from_str::<Feed>(&j).ok()?, at))).filter(|(f, _)| f.has_online()))
}

impl Feed {
    /// ¿Trae algo de YouTube Music? («Tus mixes» sale solo del historial.)
    fn has_online(&self) -> bool {
        self.shelves.iter().any(|s| s.key != "mixes")
    }
}

/// Al abrir la app la red puede tardar en estar lista: un segundo intento tras una pausa.
async fn twice<T, F, Fut>(f: F) -> AppResult<T>
where
    F: Fn() -> Fut,
    Fut: Future<Output = AppResult<T>>,
{
    match f().await {
        Ok(v) => Ok(v),
        Err(_) => {
            tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
            f().await
        }
    }
}

/// El Inicio y si está completo. Falla solo si YouTube no respondió a nada.
async fn build_home(pool: &SqlitePool, yt: &YtMusic) -> AppResult<(Feed, bool)> {
    let seeds = seeds(pool).await?;
    let skip = recently_played(pool).await;
    let mut shelves = Vec::new();

    // Todo a la vez: radios de las tres semillas más fuertes, lo relacionado con la primera,
    // novedades y éxitos.
    let radio = |i: usize| {
        let seed = seeds.get(i);
        async move {
            match seed {
                Some(s) => twice(|| yt.radio(&s.video_id)).await,
                None => Ok(Vec::new()),
            }
        }
    };
    let related = async {
        match seeds.first() {
            Some(s) => twice(|| yt.related(&s.video_id)).await.map(Some),
            None => Ok(None),
        }
    };
    let (a, b, c, related, new_albums, charts) =
        tokio::join!(radio(0), radio(1), radio(2), related, twice(|| yt.new_albums()), twice(|| yt.charts()));

    let mut errors: Vec<AppError> = Vec::new();
    let radios: Vec<Vec<YtTrack>> = [a, b, c].into_iter().map(|r| r.unwrap_or_else(|e| (errors.push(e), vec![]).1)).collect();
    let related = related.unwrap_or_else(|e| (errors.push(e), None).1);
    let new_albums = new_albums.unwrap_or_else(|e| (errors.push(e), vec![]).1);
    let charts = charts.unwrap_or_else(|e| (errors.push(e), Default::default()).1);

    let radio_lists: Vec<Vec<YtTrack>> = radios
        .into_iter()
        // La primera pista de una radio es la semilla misma.
        .map(|v| v.into_iter().skip(1).collect())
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

    if !new_albums.is_empty() {
        shelves.push(Shelf { key: "new".into(), title: "Novedades".into(), albums: new_albums.into_iter().take(16).collect(), ..Default::default() });
    }
    {
        let c = charts;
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

    let feed = Feed { shelves, generated_at: now(), cold_start: seeds.is_empty(), stale: false };
    if let Some(e) = errors.first() {
        crate::applog!("[inicio] {} peticiones fallidas: {e}", errors.len());
    }
    match errors.into_iter().next() {
        Some(e) if !feed.has_online() => Err(e),
        e => Ok((feed, e.is_none())),
    }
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
        let found = yt.query().await.unwrap().music_search_tracks("Freaks Surf Curse").await.unwrap();
        let vid = found.items.items[0].id.clone();
        crate::db::record_play(&pool, &crate::db::NewPlay {
            track_id: None, video_id: Some(vid.clone()), title: "Freaks".into(), artists: "Surf Curse".into(),
            album: None, cover_url: None, duration_ms: 147_000,
        }).await.unwrap();
        let (f, complete) = build_home(&pool, &yt).await.unwrap();
        assert!(complete);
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

    fn feed(keys: &[&str]) -> Feed {
        Feed { shelves: keys.iter().map(|k| Shelf { key: (*k).into(), ..Default::default() }).collect(), ..Default::default() }
    }
    fn keys(f: &Feed) -> Vec<&str> {
        f.shelves.iter().map(|s| s.key.as_str()).collect()
    }

    #[tokio::test]
    async fn home_never_sticks_to_an_empty_or_partial_feed() {
        let pool = crate::db::open_in_memory().await.unwrap();
        let fail = || async { Err(AppError::Offline("x".into())) };
        // Sin red la primera vez: error, y la siguiente se vuelve a pedir.
        assert!(home_with(&pool, false, fail).await.is_err());
        // Vacío guardado por una versión anterior: no cuenta.
        sqlx::query("INSERT INTO feed_cache VALUES ('home:es', '{\"shelves\":[],\"generatedAt\":0,\"coldStart\":false}', ?1)").bind(now()).execute(&pool).await.unwrap();
        let f = home_with(&pool, false, || async { Ok((feed(&["mixes", "new", "charts"]), true)) }).await.unwrap();
        assert_eq!(keys(&f), ["mixes", "new", "charts"]);
        // Forzar sin red, o con menos de lo que había, conserva lo bueno.
        assert_eq!(home_with(&pool, true, fail).await.unwrap().shelves.len(), 3);
        assert_eq!(home_with(&pool, true, || async { Ok((feed(&["new"]), false)) }).await.unwrap().shelves.len(), 3);
        // Caducado: sale al momento y avisa de que hay que renovarlo.
        sqlx::query("UPDATE feed_cache SET fetched_at = 0").execute(&pool).await.unwrap();
        let f = home_with(&pool, false, || async { unreachable!() }).await.unwrap();
        assert!(f.stale && f.shelves.len() == 3);
        // A medias pero mejor que nada: se guarda por poco tiempo.
        sqlx::query("DELETE FROM feed_cache").execute(&pool).await.unwrap();
        home_with(&pool, false, || async { Ok((feed(&["new"]), false)) }).await.unwrap();
        let at: i64 = sqlx::query_scalar("SELECT fetched_at FROM feed_cache").fetch_one(&pool).await.unwrap();
        assert!(at + HOME_TTL - now() <= PARTIAL_TTL);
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
