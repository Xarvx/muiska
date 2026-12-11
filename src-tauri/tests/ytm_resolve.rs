//! Pruebas contra YouTube Music real. Ejecutar con:
//! `cargo test --test ytm_resolve -- --ignored --nocapture`

use muiska_lib::db;
use muiska_lib::spotify;
use muiska_lib::ytm::YtMusic;
use muiska_lib::ytm::matching::Wanted;

#[tokio::test]
#[ignore = "requiere red"]
async fn finds_and_streams_known_tracks() {
    let ytm = YtMusic::new(None).unwrap();
    let http = spotify::http_client().unwrap();

    let cases = [
        ("Cradles", "Sub Urban", 209_829),
        ("Notion", "The Rare Occasions", 195_120),
        ("Hungry Like the Wolf - 2009 Remaster", "Duran Duran", 220_626),
    ];

    for (i, (title, artists, duration_ms)) in cases.into_iter().enumerate() {
        let w = Wanted { title, artists, duration_ms };
        let m = ytm.find_match(i as i64, &w).await.unwrap().expect("debería encontrar coincidencia");
        println!(
            "{title} → {} «{}» {:?} score={:.2}",
            m.video_id,
            m.matched_title.as_deref().unwrap_or(""),
            m.matched_artist,
            m.score.unwrap_or(0.0)
        );

        let s = ytm.resolve_stream(&m.video_id).await.unwrap();
        println!(
            "   {} {:?} {} kbps, {:?} bytes, caduca en {} min",
            s.codec.as_deref().unwrap_or("?"),
            s.mime,
            s.bitrate.unwrap_or(0) / 1000,
            s.content_length,
            (s.expires_at - db_now()) / 60
        );

        let mut req = http.get(&s.url).header("Range", "bytes=0-65535");
        if let Some(ua) = &s.user_agent {
            req = req.header("User-Agent", ua);
        }
        let res = req.send().await.unwrap();
        let status = res.status();
        let len = res.bytes().await.unwrap().len();
        println!("   googlevideo → {status}, {len} bytes");
        assert!(status.is_success(), "googlevideo devolvió {status}");
        assert_eq!(len, 65_536);
    }
}

#[tokio::test]
#[ignore = "requiere red"]
async fn matches_users_playlist_sample() {
    let url = std::env::var("MUISKA_TEST_PLAYLIST")
        .unwrap_or_else(|_| "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M".into());
    let take: usize = std::env::var("MUISKA_TEST_TAKE").ok().and_then(|v| v.parse().ok()).unwrap_or(12);

    let http = spotify::http_client().unwrap();
    let pl = spotify::fetch_playlist(&http, &url).await.unwrap();
    let ytm = YtMusic::new(None).unwrap();

    let mut found = 0;
    for (i, t) in pl.tracks.iter().take(take).enumerate() {
        let w = Wanted { title: &t.title, artists: &t.artists, duration_ms: t.duration_ms };
        match ytm.find_match(i as i64, &w).await.unwrap() {
            Some(m) => {
                found += 1;
                println!(
                    "✓ {:.2}  {} — {}  ⇒  {} — {}",
                    m.score.unwrap_or(0.0),
                    t.title,
                    t.artists,
                    m.matched_title.unwrap_or_default(),
                    m.matched_artist.unwrap_or_default()
                );
            }
            None => println!("✗       {} — {}", t.title, t.artists),
        }
    }
    let n = take.min(pl.tracks.len());
    println!("{found}/{n} coincidencias");
    assert!(found * 10 >= n * 8, "menos del 80% de coincidencias");
}

/// Diagnóstico: qué rangos acepta googlevideo para una URL recién resuelta.
#[tokio::test]
#[ignore = "requiere red"]
async fn probe_range_limits() {
    let ytm = YtMusic::new(None).unwrap();
    let http = spotify::http_client().unwrap();
    let s = ytm.resolve_stream("dgKVWq165wU").await.unwrap();
    println!("UA: {:?}\nlen: {:?}", s.user_agent, s.content_length);
    let host = s.url.split('/').nth(2).unwrap_or("");
    let c_param = s.url.split(['?', '&']).find(|p| p.starts_with("c=")).unwrap_or("c=?");
    println!("host: {host} {c_param}");

    let ranges = [(0u64, 65_535u64), (0, 524_287), (0, 1_048_575), (1_048_576, 2_097_151), (2_500_000, 2_600_000)];
    for (a, b) in ranges {
        for via_param in [false, true] {
            let mut req = if via_param {
                http.get(format!("{}&range={a}-{b}", s.url))
            } else {
                http.get(&s.url).header("Range", format!("bytes={a}-{b}"))
            };
            if let Some(ua) = &s.user_agent {
                req = req.header("User-Agent", ua);
            }
            let res = req.send().await.unwrap();
            let st = res.status();
            let n = res.bytes().await.map(|b| b.len()).unwrap_or(0);
            println!("{a:>8}-{b:<8} {} → {st} ({n} B)", if via_param { "&range" } else { "Range " });
        }
    }
}

/// Diagnóstico: qué clientes InnerTube sirven el archivo completo sin PO token.
#[tokio::test]
#[ignore = "requiere red"]
async fn probe_clients_beyond_first_mib() {
    use rustypipe::client::{ClientType, RustyPipe};
    let rp = RustyPipe::builder().no_botguard().no_reporter().no_storage().build().unwrap();
    let http = spotify::http_client().unwrap();
    for client in [ClientType::Tv, ClientType::Android, ClientType::Mobile, ClientType::Ios, ClientType::Desktop] {
        let q = rp.query();
        match q.player_from_client("dgKVWq165wU", client).await {
            Ok(p) => {
                let Some(a) = p.audio_streams.iter().max_by_key(|s| s.bitrate) else {
                    println!("{client:?}: sin audio");
                    continue;
                };
                let ua = q.user_agent(client).into_owned();
                let mut line = format!("{client:?}: {} {}kbps", a.mime, a.bitrate / 1000);
                for (s, e) in [(0u64, 1_048_575u64), (1_048_576, 2_097_151), (3_000_000, 3_100_000)] {
                    let st = http
                        .get(&a.url)
                        .header("Range", format!("bytes={s}-{e}"))
                        .header("User-Agent", &ua)
                        .send()
                        .await
                        .map(|r| r.status().as_u16())
                        .unwrap_or(0);
                    line += &format!(" | {s}: {st}");
                }
                println!("{line}");
            }
            Err(e) => println!("{client:?}: ERROR {e}"),
        }
    }
}

fn db_now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64
}

#[allow(dead_code)]
fn _uses_db(_: db::YtMatch) {}
