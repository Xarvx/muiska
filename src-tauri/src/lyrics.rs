//! Letras de canciones desde varios proveedores públicos, sin claves ni cuentas.
//!
//! Orden (el primero con letra sincronizada gana; si ninguno la tiene, el primer texto):
//! 1. **LRCLIB** (`lrclib.net`): base abierta, sincronizadas y texto. `get` exacto y `search`.
//! 2. **NetEase Cloud Music**: muchas sincronizadas (sobre todo catálogo asiático y latino).
//! 3. **YouTube Music** (rustypipe): solo texto, pero cubre casi todo lo que suena.
//! 4. **lyrics.ovh**: texto, último recurso.
//!
//! Cada proveedor tiene su propio tiempo límite: uno caído no bloquea a los demás.
//! El resultado (también «no hay letra») se guarda en SQLite.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

use crate::error::AppResult;
use crate::ytm::matching::{self, Candidate, Wanted};

/// Solo ASCII: es una cabecera HTTP.
const UA: &str = "Muiska/0.1 (open-source music player)";
const TIMEOUT: Duration = Duration::from_secs(7);
/// Una búsqueda sin resultado se repite pasado este tiempo (los proveedores crecen).
const MISS_TTL: i64 = 3 * 24 * 3600;
const MIN_SCORE: f64 = 0.62;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Query {
    pub title: String,
    pub artists: String,
    pub album: Option<String>,
    pub duration_ms: i64,
    pub video_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Lyrics {
    pub provider: String,
    /// LRC (`[mm:ss.xx] línea`).
    pub synced: Option<String>,
    pub plain: Option<String>,
    /// Crédito que conviene mostrar (p. ej. el pie de YouTube Music).
    pub source: Option<String>,
}

impl Lyrics {
    fn has_text(&self) -> bool {
        self.synced.as_deref().is_some_and(|s| !s.trim().is_empty()) || self.plain.as_deref().is_some_and(|s| !s.trim().is_empty())
    }
}

/// Clave de caché: artista principal + título limpio + duración en bloques de 2 s.
pub fn cache_key(q: &Query) -> String {
    let artist = matching::split_artists_raw(&q.artists).first().map(|a| a.to_lowercase()).unwrap_or_default();
    format!("{}|{}|{}", artist, matching::strip_noise(&q.title).to_lowercase(), q.duration_ms / 2000)
}

/// Letra de la caché o de los proveedores. `force` ignora la caché.
pub async fn get(pool: &SqlitePool, http: &reqwest::Client, ytm: &crate::ytm::YtMusic, q: &Query, force: bool) -> AppResult<Option<Lyrics>> {
    let key = cache_key(q);
    if !force {
        let row: Option<(Option<String>, Option<String>, Option<String>, Option<String>, i64)> =
            sqlx::query_as("SELECT provider, synced, plain, source, fetched_at FROM lyrics_cache WHERE key = ?1")
                .bind(&key)
                .fetch_optional(pool)
                .await?;
        match row {
            Some((Some(provider), synced, plain, source, _)) => return Ok(Some(Lyrics { provider, synced, plain, source })),
            Some((None, .., at)) if crate::db::now() - at < MISS_TTL => return Ok(None),
            _ => {}
        }
    }
    let found = fetch(http, ytm, q).await;
    sqlx::query(
        "INSERT INTO lyrics_cache (key, provider, synced, plain, source, fetched_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT (key) DO UPDATE SET provider = excluded.provider, synced = excluded.synced,
             plain = excluded.plain, source = excluded.source, fetched_at = excluded.fetched_at",
    )
    .bind(&key)
    .bind(found.as_ref().map(|l| &l.provider))
    .bind(found.as_ref().and_then(|l| l.synced.as_ref()))
    .bind(found.as_ref().and_then(|l| l.plain.as_ref()))
    .bind(found.as_ref().and_then(|l| l.source.as_ref()))
    .bind(crate::db::now())
    .execute(pool)
    .await?;
    Ok(found)
}

/// Recorre los proveedores. Nunca falla: un proveedor con error cuenta como «sin letra».
pub async fn fetch(http: &reqwest::Client, ytm: &crate::ytm::YtMusic, q: &Query) -> Option<Lyrics> {
    let mut plain_fallback: Option<Lyrics> = None;
    let mut consider = |l: Option<Lyrics>| -> Option<Lyrics> {
        let l = l.filter(Lyrics::has_text)?;
        if l.synced.is_some() {
            return Some(l);
        }
        if plain_fallback.is_none() {
            plain_fallback = Some(l);
        }
        None
    };

    if let Some(l) = consider(within(lrclib(http, q)).await) {
        return Some(l);
    }
    if let Some(l) = consider(within(netease(http, q)).await) {
        return Some(l);
    }
    // Ya no hay más sincronizadas: con un texto basta.
    if plain_fallback.is_some() {
        return plain_fallback;
    }
    if let Some(id) = &q.video_id {
        if let Some(l) = within(youtube(ytm, id)).await.filter(Lyrics::has_text) {
            return Some(l);
        }
    }
    within(lyrics_ovh(http, q)).await.filter(Lyrics::has_text)
}

async fn within<F: std::future::Future<Output = Result<Option<Lyrics>, String>>>(f: F) -> Option<Lyrics> {
    match tokio::time::timeout(TIMEOUT, f).await {
        Ok(Ok(l)) => l,
        Ok(Err(e)) => {
            crate::applog!("[letras] {e}");
            None
        }
        Err(_) => None,
    }
}

fn wanted(q: &Query) -> Wanted<'_> {
    Wanted { title: &q.title, artists: &q.artists, duration_ms: q.duration_ms.max(0) as u64 }
}

fn primary_artist(q: &Query) -> String {
    matching::split_artists_raw(&q.artists).first().map(|s| s.to_string()).unwrap_or_default()
}

// ---------- LRCLIB ----------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LrclibTrack {
    track_name: String,
    artist_name: String,
    duration: Option<f64>,
    #[serde(default)]
    instrumental: bool,
    plain_lyrics: Option<String>,
    synced_lyrics: Option<String>,
}

impl LrclibTrack {
    fn candidate(&self) -> Candidate {
        Candidate {
            video_id: String::new(),
            title: self.track_name.clone(),
            artists: vec![self.artist_name.clone()],
            duration_ms: self.duration.map(|d| (d * 1000.0) as u64),
            is_song: true,
            cover_url: None,
        }
    }
    fn into_lyrics(self) -> Option<Lyrics> {
        if self.instrumental {
            return None;
        }
        Some(Lyrics { provider: "LRCLIB".into(), synced: nonempty(self.synced_lyrics), plain: nonempty(self.plain_lyrics), source: None })
    }
}

async fn lrclib(http: &reqwest::Client, q: &Query) -> Result<Option<Lyrics>, String> {
    let artist = primary_artist(q);
    let title = matching::strip_noise(&q.title);
    // 1) Coincidencia exacta (incluye duración: distingue versiones).
    let mut req = http
        .get("https://lrclib.net/api/get")
        .header(reqwest::header::USER_AGENT, UA)
        .query(&[("track_name", q.title.as_str()), ("artist_name", artist.as_str())])
        .query(&[("duration", (q.duration_ms / 1000).to_string())]);
    if let Some(album) = &q.album {
        req = req.query(&[("album_name", album.as_str())]);
    }
    let res = req.send().await.map_err(|e| format!("LRCLIB: {e:?}"))?;
    if res.status().is_success() {
        let t: LrclibTrack = res.json().await.map_err(|e| format!("LRCLIB: {e:?}"))?;
        if let Some(l) = t.into_lyrics() {
            return Ok(Some(l));
        }
    }
    // 2) Búsqueda flexible y la mejor puntuada.
    let res = http
        .get("https://lrclib.net/api/search")
        .header(reqwest::header::USER_AGENT, UA)
        .query(&[("track_name", title.as_str()), ("artist_name", artist.as_str())])
        .send()
        .await
        .map_err(|e| format!("LRCLIB: {e:?}"))?;
    if !res.status().is_success() {
        return Ok(None);
    }
    let list: Vec<LrclibTrack> = res.json().await.map_err(|e| format!("LRCLIB: {e:?}"))?;
    Ok(pick(q, list, LrclibTrack::candidate).and_then(LrclibTrack::into_lyrics))
}

/// El resultado mejor puntuado, prefiriendo los que traen letra sincronizada si empatan.
fn pick<T>(q: &Query, list: Vec<T>, cand: impl Fn(&T) -> Candidate) -> Option<T> {
    let w = wanted(q);
    list.into_iter()
        .map(|t| (matching::score(&w, &cand(&t)), t))
        .filter(|(s, _)| *s >= MIN_SCORE)
        .max_by(|a, b| a.0.total_cmp(&b.0))
        .map(|(_, t)| t)
}

// ---------- NetEase ----------

#[derive(Deserialize)]
struct NeSearch {
    result: Option<NeResult>,
}
#[derive(Deserialize)]
struct NeResult {
    #[serde(default)]
    songs: Vec<NeSong>,
}
#[derive(Deserialize)]
struct NeSong {
    id: i64,
    name: String,
    // `cloudsearch` usa nombres cortos (`ar`, `dt`); la API antigua, los largos.
    #[serde(default, alias = "ar")]
    artists: Vec<NeArtist>,
    #[serde(default, alias = "dt")]
    duration: Option<u64>,
}
#[derive(Deserialize)]
struct NeArtist {
    name: String,
}
#[derive(Deserialize)]
struct NeLyric {
    lrc: Option<NeLrc>,
    #[serde(default)]
    nolyric: bool,
    #[serde(default)]
    uncollected: bool,
}
#[derive(Deserialize)]
struct NeLrc {
    lyric: Option<String>,
}

async fn netease(http: &reqwest::Client, q: &Query) -> Result<Option<Lyrics>, String> {
    let s = format!("{} {}", matching::strip_noise(&q.title), primary_artist(q));
    // `search/get/web` ya devuelve el resultado cifrado; `cloudsearch/pc` sigue en claro.
    let res: NeSearch = http
        .post("https://music.163.com/api/cloudsearch/pc")
        .header(reqwest::header::REFERER, "https://music.163.com/")
        .query(&[("s", s.as_str()), ("type", "1"), ("limit", "8")])
        .send()
        .await
        .map_err(|e| format!("NetEase: {e}"))?
        .json()
        .await
        .map_err(|e| format!("NetEase: {e}"))?;
    let songs = res.result.map(|r| r.songs).unwrap_or_default();
    let Some(song) = pick(q, songs, |s| Candidate {
        video_id: String::new(),
        title: s.name.clone(),
        artists: s.artists.iter().map(|a| a.name.clone()).collect(),
        duration_ms: s.duration,
        is_song: true,
        cover_url: None,
    }) else {
        return Ok(None);
    };
    let ly: NeLyric = http
        .get("https://music.163.com/api/song/lyric")
        .header(reqwest::header::REFERER, "https://music.163.com/")
        .query(&[("id", song.id.to_string().as_str()), ("lv", "1"), ("kv", "1"), ("tv", "-1")])
        .send()
        .await
        .map_err(|e| format!("NetEase: {e}"))?
        .json()
        .await
        .map_err(|e| format!("NetEase: {e}"))?;
    if ly.nolyric || ly.uncollected {
        return Ok(None);
    }
    let Some(lrc) = ly.lrc.and_then(|l| nonempty(l.lyric)) else { return Ok(None) };
    let synced = clean_netease_lrc(&lrc);
    if !synced.lines().any(|l| l.starts_with('[') && l.len() > 11) {
        // Sin marcas de tiempo útiles: es texto.
        return Ok(Some(Lyrics { provider: "NetEase".into(), synced: None, plain: nonempty(Some(lrc)), source: None }));
    }
    Ok(Some(Lyrics { provider: "NetEase".into(), plain: Some(strip_lrc(&synced)), synced: Some(synced), source: None }))
}

/// NetEase añade al principio créditos con marca de tiempo («作词 : …», «作曲 : …»): fuera.
fn clean_netease_lrc(lrc: &str) -> String {
    lrc.lines()
        .filter(|l| {
            let text = l.rsplit(']').next().unwrap_or("").trim();
            !(text.contains(" : ") || text.contains('：') && text.chars().count() < 40 || text.starts_with('{'))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

// ---------- YouTube Music ----------

async fn youtube(ytm: &crate::ytm::YtMusic, video_id: &str) -> Result<Option<Lyrics>, String> {
    let q = ytm.rp.query();
    let details = q.music_details(video_id).await.map_err(|e| format!("YT Music: {e}"))?;
    let Some(id) = details.lyrics_id else { return Ok(None) };
    let l = q.music_lyrics(&id).await.map_err(|e| format!("YT Music: {e}"))?;
    Ok(Some(Lyrics { provider: "YouTube Music".into(), synced: None, plain: nonempty(Some(l.body)), source: nonempty(Some(l.footer)) }))
}

// ---------- lyrics.ovh ----------

#[derive(Deserialize)]
struct Ovh {
    lyrics: Option<String>,
}

async fn lyrics_ovh(http: &reqwest::Client, q: &Query) -> Result<Option<Lyrics>, String> {
    let url = format!(
        "https://api.lyrics.ovh/v1/{}/{}",
        urlencoding::encode(&primary_artist(q)),
        urlencoding::encode(&matching::strip_noise(&q.title))
    );
    let res = http.get(url).header(reqwest::header::USER_AGENT, UA).send().await.map_err(|e| format!("lyrics.ovh: {e}"))?;
    if !res.status().is_success() {
        return Ok(None);
    }
    let o: Ovh = res.json().await.map_err(|e| format!("lyrics.ovh: {e}"))?;
    Ok(Some(Lyrics { provider: "lyrics.ovh".into(), synced: None, plain: nonempty(o.lyrics.map(|s| s.replace("\r\n", "\n"))), source: None }))
}

// ---------- utilidades ----------

fn nonempty(s: Option<String>) -> Option<String> {
    s.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

/// Texto de un LRC sin marcas de tiempo.
pub fn strip_lrc(lrc: &str) -> String {
    lrc.lines()
        .map(|l| {
            let mut rest = l;
            while rest.starts_with('[') {
                match rest.find(']') {
                    Some(i) => rest = &rest[i + 1..],
                    None => break,
                }
            }
            rest.trim()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q() -> Query {
        Query { title: "Cradles".into(), artists: "Sub Urban".into(), album: None, duration_ms: 209_000, video_id: None }
    }

    #[test]
    fn cache_key_ignores_noise_and_small_duration_changes() {
        let mut a = q();
        a.title = "Cradles (Official Audio)".into();
        let mut b = q();
        b.duration_ms = 209_900;
        assert_eq!(cache_key(&a), cache_key(&q()));
        assert_eq!(cache_key(&b), cache_key(&q()));
    }

    #[test]
    fn strips_lrc_timestamps_and_netease_credits() {
        let lrc = "[00:00.00] 作词 : Someone\n[00:01.00] 作曲 : Other\n[00:12.34]Hola mundo\n[00:15.00][00:30.00]Coro";
        let clean = clean_netease_lrc(lrc);
        assert!(!clean.contains("作词"));
        assert_eq!(strip_lrc(&clean), "Hola mundo\nCoro");
    }

    #[test]
    fn picks_best_scored_result() {
        let list = vec![("Cradles", "Sub Urban", 209_000u64), ("Cradles (Remix)", "Otro", 180_000), ("Nada que ver", "X", 100_000)];
        let best = pick(&q(), list, |(t, a, d)| Candidate {
            video_id: String::new(),
            title: t.to_string(),
            artists: vec![a.to_string()],
            duration_ms: Some(*d),
            is_song: true,
            cover_url: None,
        });
        assert_eq!(best.unwrap().0, "Cradles");
    }

    /// Red real: `cargo test --lib lyrics -- --ignored`.
    #[tokio::test]
    #[ignore]
    async fn finds_lyrics_online() {
        let http = crate::spotify::http_client().unwrap();
        let l = within(lrclib(&http, &q())).await.expect("LRCLIB");
        assert!(l.synced.is_some());
        let l = within(netease(&http, &q())).await;
        println!("NetEase: {:?}", l.as_ref().map(|l| l.synced.is_some()));
        let ovh = within(lyrics_ovh(&http, &q())).await;
        println!("lyrics.ovh: {:?}", ovh.is_some());
        let ytm = crate::ytm::YtMusic::new(None).unwrap();
        let id = ytm.rp.query().music_search_tracks("Cradles Sub Urban").await.unwrap().items.items[0].id.clone();
        let yt = within(youtube(&ytm, &id)).await;
        println!("YT Music: {:?}", yt.map(|l| (l.plain.map(|p| p.len()), l.source)));
    }
}
