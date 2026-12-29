//! Letras de canciones desde varios proveedores públicos, sin claves ni cuentas.
//!
//! Orden (el primero con letra sincronizada gana; si ninguno la tiene, el primer texto):
//! 1. **LRCLIB** (`lrclib.net`): base abierta, sincronizadas y texto. `get` exacto y `search`.
//! 2. **NetEase Cloud Music**: muchas sincronizadas (sobre todo catálogo asiático y latino).
//! 3. **YouTube Music** (rustypipe): solo texto, pero cubre casi todo lo que suena.
//! 4. **lyrics.ovh**: texto, último recurso.
//!
//! Cada proveedor tiene su propio tiempo límite: uno caído no bloquea a los demás. Si LRCLIB
//! tarda, NetEase empieza ya sin esperarlo.
//! El resultado (también «no hay letra») se guarda en SQLite.

use std::pin::pin;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

use crate::error::{AppError, AppResult};
use crate::ytm::matching::{self, Candidate, Wanted};

/// Solo ASCII: es una cabecera HTTP.
const UA: &str = "Muiska/0.1 (open-source music player)";
const TIMEOUT: Duration = Duration::from_secs(7);
/// Ventaja de LRCLIB (el que más acierta) antes de preguntar también a NetEase.
const HEAD_START: Duration = Duration::from_millis(1500);
/// Una búsqueda sin resultado se repite pasado este tiempo (los proveedores crecen).
const MISS_TTL: i64 = 3 * 24 * 3600;
/// Si algún proveedor no contestó, «no hay letra» vale por poco tiempo.
const UNSURE_TTL: i64 = 3600;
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

type Row = (Option<String>, Option<String>, Option<String>, Option<String>, i64);

impl Lyrics {
    fn from_row((provider, synced, plain, source, _): Row) -> Option<Self> {
        Some(Self { provider: provider?, synced, plain, source })
    }

    fn has_text(&self) -> bool {
        self.synced.as_deref().is_some_and(|s| !s.trim().is_empty()) || self.plain.as_deref().is_some_and(|s| !s.trim().is_empty())
    }
}

/// Clave de caché: artista principal + título limpio + duración en bloques de 2 s.
pub fn cache_key(q: &Query) -> String {
    let artist = matching::split_artists_raw(&q.artists).first().map(|a| a.to_lowercase()).unwrap_or_default();
    format!("{}|{}|{}", artist, matching::strip_noise(&q.title).to_lowercase(), q.duration_ms / 2000)
}

/// Letra de la caché o de los proveedores. `force` pregunta de nuevo aunque ya esté guardada.
pub async fn get(pool: &SqlitePool, http: &reqwest::Client, ytm: &crate::ytm::YtMusic, q: &Query, force: bool) -> AppResult<Option<Lyrics>> {
    let key = cache_key(q);
    let row: Option<Row> = sqlx::query_as("SELECT provider, synced, plain, source, fetched_at FROM lyrics_cache WHERE key = ?1")
        .bind(&key)
        .fetch_optional(pool)
        .await?;
    let fresh_miss = row.as_ref().is_some_and(|r| r.0.is_none() && crate::db::now() - r.4 < MISS_TTL);
    let old = row.and_then(Lyrics::from_row);
    if !force && (old.is_some() || fresh_miss) {
        return Ok(old);
    }
    let (found, missing) = Box::pin(fetch(http, ytm, q)).await;
    let at = match (&found, missing) {
        (Some(_), _) | (None, Missing::None) => crate::db::now(),
        (None, Missing::Some) => crate::db::now() - MISS_TTL + UNSURE_TTL,
        // Sin conexión no se sabe si hay letra: ni se apunta ni se pierde la que hubiera.
        (None, Missing::All) if old.is_none() => return Err(AppError::Offline("ningún proveedor de letras respondió".into())),
        (None, Missing::All) => return Ok(old),
    };
    if found.is_none() && old.is_some() {
        return Ok(old);
    }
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
    .bind(at)
    .execute(pool)
    .await?;
    Ok(found)
}

/// Proveedores que no contestaron (caídos, sin conexión…).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Missing {
    None,
    Some,
    All,
}

/// Recorre los proveedores. Nunca falla: dice además si alguno no contestó.
pub async fn fetch(http: &reqwest::Client, ytm: &crate::ytm::YtMusic, q: &Query) -> (Option<Lyrics>, Missing) {
    let synced = |a: &Answer| a.as_ref().is_ok_and(|l| l.as_ref().is_some_and(|l| l.synced.is_some()));
    let (mut first, mut second) = (pin!(within(lrclib(http, q))), pin!(within(netease(http, q))));
    let answers = match tokio::time::timeout(HEAD_START, &mut first).await {
        Ok(a) if synced(&a) => [a, Ok(None)],
        Ok(a) => [a, second.await],
        // Los dos a la vez: gana el primero que la traiga sincronizada.
        Err(_) => tokio::select! {
            a = &mut first => if synced(&a) { [a, Ok(None)] } else { [a, second.await] },
            b = &mut second => if synced(&b) { [Ok(None), b] } else { [first.await, b] },
        },
    };
    let (mut asked, mut failed) = (0, 0);
    let mut plain = None;
    for a in answers {
        asked += 1;
        match a {
            Ok(Some(l)) if l.synced.is_some() => return (Some(l), Missing::None),
            Ok(l) => plain = plain.or(l),
            Err(()) => failed += 1,
        }
    }
    // Ya no hay más sincronizadas: con un texto basta.
    if plain.is_some() {
        return (plain, Missing::None);
    }
    if let Some(id) = &q.video_id {
        asked += 1;
        match within(youtube(ytm, id)).await {
            Ok(Some(l)) => return (Some(l), Missing::None),
            Ok(None) => {}
            Err(()) => failed += 1,
        }
    }
    asked += 1;
    match within(lyrics_ovh(http, q)).await {
        Ok(Some(l)) => return (Some(l), Missing::None),
        Ok(None) => {}
        Err(()) => failed += 1,
    }
    (None, if failed == 0 { Missing::None } else if failed < asked { Missing::Some } else { Missing::All })
}

/// Lo que dijo un proveedor: su letra (si tiene), o que no contestó.
type Answer = Result<Option<Lyrics>, ()>;

async fn within<F: std::future::Future<Output = Result<Option<Lyrics>, String>>>(f: F) -> Answer {
    match tokio::time::timeout(TIMEOUT, f).await {
        Ok(Ok(l)) => Ok(l.filter(Lyrics::has_text)),
        Ok(Err(e)) => {
            crate::applog!("[letras] {e}");
            Err(())
        }
        Err(_) => Err(()),
    }
}

/// `true` si trae datos, `false` si no conoce la canción; otra respuesta es que está caído.
fn answered(name: &str, res: &reqwest::Response) -> Result<bool, String> {
    match res.status() {
        s if s.is_success() => Ok(true),
        s if s.is_client_error() && s != reqwest::StatusCode::TOO_MANY_REQUESTS => Ok(false),
        s => Err(format!("{name}: respondió {s}")),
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
    let res = req.send().await.map_err(|e| format!("LRCLIB: {e}"))?;
    if answered("LRCLIB", &res)? {
        let t: LrclibTrack = res.json().await.map_err(|e| format!("LRCLIB: {e}"))?;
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
        .map_err(|e| format!("LRCLIB: {e}"))?;
    if !answered("LRCLIB", &res)? {
        return Ok(None);
    }
    let list: Vec<LrclibTrack> = res.json().await.map_err(|e| format!("LRCLIB: {e}"))?;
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
    use crate::ytm::calm;
    let q = ytm.query().await.map_err(|e| e.to_string())?;
    let details = calm(q.music_details(video_id)).await.map_err(|e| e.to_string())?;
    let Some(id) = details.lyrics_id else { return Ok(None) };
    let l = calm(q.music_lyrics(&id)).await.map_err(|e| e.to_string())?;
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
    if !answered("lyrics.ovh", &res)? {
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
        assert!(l.unwrap().synced.is_some());
        let l = within(netease(&http, &q())).await;
        println!("NetEase: {:?}", l.map(|l| l.is_some_and(|l| l.synced.is_some())));
        let ovh = within(lyrics_ovh(&http, &q())).await;
        println!("lyrics.ovh: {:?}", ovh.map(|l| l.is_some()));
        let ytm = crate::ytm::YtMusic::new(None).unwrap();
        let id = ytm.query().await.unwrap().music_search_tracks("Cradles Sub Urban").await.unwrap().items.items[0].id.clone();
        let yt = within(youtube(&ytm, &id)).await;
        println!("YT Music: {:?}", yt.map(|l| l.map(|l| (l.plain.map(|p| p.len()), l.source))));
        println!("todos: {:?}", fetch(&http, &ytm, &q()).await.1);
    }
}
