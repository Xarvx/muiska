//! Pruebas contra YouTube Music real. Ejecutar con:
//! `cargo test --test ytm_resolve -- --ignored --nocapture`

use muiska_lib::spotify;
use muiska_lib::ytdlp::YtDlp;
use muiska_lib::ytm::YtMusic;
use muiska_lib::ytm::matching::{self, Wanted};

#[tokio::test]
#[ignore = "requiere red"]
async fn finds_and_streams_known_tracks() {
    let ytm = YtMusic::new(None).unwrap();
    let ytdlp = YtDlp::locate(None);
    println!("yt-dlp: {}", ytdlp.binary().display());
    let http = spotify::http_client().unwrap();

    let cases = [
        ("Cradles", "Sub Urban", 209_829),
        ("Notion", "The Rare Occasions", 195_120),
        ("Hungry Like the Wolf - 2009 Remaster", "Duran Duran", 220_626),
    ];

    for (i, (title, artists, duration_ms)) in cases.into_iter().enumerate() {
        let w = Wanted { title, artists, duration_ms };
        let m = ytm.find_match(i as i64, &w, &ytdlp, &[]).await.unwrap().expect("debería encontrar coincidencia");
        println!(
            "{title} → {} «{}» {:?} score={:.2}",
            m.video_id,
            m.matched_title.as_deref().unwrap_or(""),
            m.matched_artist,
            m.score.unwrap_or(0.0)
        );

        // YouTube da a veces una URL recortada: 403 a todo menos al comienzo. La app pide otra.
        let mut tries = 1;
        let r = loop {
            let r = ytdlp.resolve(&http, &m.video_id).await.unwrap();
            let len = r.stream.content_length.unwrap_or(2_200_000) as u64;
            if range(&http, &r.stream, len - 1024, len - 1).await.status() != reqwest::StatusCode::FORBIDDEN {
                break r;
            }
            println!("   URL recortada ({tries})");
            if let Some(id) = &r.session {
                ytdlp.drop_session(id).await;
            }
            tries += 1;
            assert!(tries < 8, "todas las URL de {} vienen recortadas", m.video_id);
        };
        println!("   carátula: {:?} · miniatura: {:?}", m.cover_url, r.thumbnail);
        let s = r.stream;
        println!(
            "   {} {:?} {} kbps, {:?} bytes, caduca en {} min",
            s.codec.as_deref().unwrap_or("?"),
            s.mime,
            s.bitrate.unwrap_or(0) / 1000,
            s.content_length,
            (s.expires_at - db_now()) / 60
        );

        // Primer trozo y uno pasado el primer MiB (donde fallaba el cliente iOS de rustypipe).
        let total = s.content_length.unwrap_or(2_200_000) as u64;
        for (a, b) in [(0u64, 65_535u64), (1_048_576, 1_114_111), (total - 65_536, total - 1)] {
            let res = range(&http, &s, a, b).await;
            let status = res.status();
            let len = res.bytes().await.unwrap().len();
            println!("   googlevideo bytes={a}-{b} → {status}, {len} B");
            assert!(status.is_success(), "googlevideo devolvió {status} en {a}-{b}");
            assert_eq!(len as u64, b - a + 1);
        }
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
    let ytdlp = YtDlp::locate(None);

    let mut found = 0;
    for (i, t) in pl.tracks.iter().take(take).enumerate() {
        let w = Wanted { title: &t.title, artists: &t.artists, duration_ms: t.duration_ms };
        match ytm.find_match(i as i64, &w, &ytdlp, &[]).await.unwrap() {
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

/// Los bytes `a..=b` del audio, como los pide la app.
async fn range(http: &reqwest::Client, s: &muiska_lib::db::CachedStream, a: u64, b: u64) -> reqwest::Response {
    let mut req = http.get(&s.url).header("Range", format!("bytes={a}-{b}"));
    if let Some(ua) = &s.user_agent {
        req = req.header("User-Agent", ua);
    }
    req.send().await.unwrap()
}

fn db_now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64
}


#[tokio::test]
#[ignore = "requiere red"]
async fn search_and_open_collections() {
    let ytm = YtMusic::new(None).unwrap();
    let r = ytm.search_all("Daft Punk").await.unwrap();
    assert!(!r.tracks.is_empty() && !r.albums.is_empty() && !r.artists.is_empty() && !r.playlists.is_empty(), "{r:?}");
    assert!(r.tracks[0].cover_url.is_some());

    let album = ytm.open_album(&r.albums[0].id).await.unwrap();
    assert!(!album.tracks.is_empty());
    assert!(album.tracks[0].cover_url.is_some(), "las pistas de álbum heredan la portada");

    let artist = ytm.open_artist(&r.artists[0].id).await.unwrap();
    assert!(!artist.tracks.is_empty());

    let pl = ytm.open_playlist(&r.playlists[0].id).await.unwrap();
    assert!(!pl.tracks.is_empty());
}

#[tokio::test]
#[ignore = "requiere red"]
async fn ytdlp_search_fallback_finds_a_match() {
    let ytdlp = YtDlp::locate(None);
    let artists = "Daft Punk";
    let w = Wanted { title: "Get Lucky", artists, duration_ms: 369_000 };
    let q = matching::search_query(&w);
    let mut c = ytdlp.search(&q, 8).await.expect("búsqueda con yt-dlp");
    matching::split_uploader_title(&w, &mut c);
    assert!(!c.is_empty());
    for x in &c { println!("  cand: {} | {:?} | song={} | {:?}", x.title, x.artists, x.is_song, x.duration_ms); }
    let (best, score) = matching::best(&w, &c).expect("alguna coincidencia");
    println!("{} — {:?} ({score:.2}) {}", best.title, best.artists, best.video_id);
    assert!(score >= 0.5);
}

#[tokio::test]
#[ignore = "requiere red (descarga ~23 MiB)"]
async fn ytdlp_updater_installs_latest_over_broken_copy() {
    let root = std::env::temp_dir().join(format!("muiska-ytdlp-upd-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let exe = if cfg!(windows) { "yt-dlp.exe" } else { "yt-dlp" };
    std::fs::create_dir_all(root.join("2000.01.01")).unwrap();
    std::fs::write(root.join("2000.01.01").join(exe), b"no soy un ejecutable").unwrap();
    std::fs::write(root.join("current"), "2000.01.01").unwrap();

    let ytdlp = YtDlp::locate_with(None, Some(root.clone()));
    assert!(ytdlp.binary().starts_with(&root), "debe preferir la copia gestionada");
    let http = spotify::http_client().unwrap();
    let t = std::time::Instant::now();
    let out = muiska_lib::ytdlp_update::update(&http, &ytdlp, true).await.unwrap().unwrap();
    println!("actualizado: {:?} → {} en {:.1}s", out.previous, out.latest, t.elapsed().as_secs_f32());
    assert!(out.updated);
    assert_eq!(ytdlp.version().await.unwrap(), out.latest);
    assert_eq!(std::fs::read_to_string(root.join("current")).unwrap(), out.latest);

    // Segunda vez: ya está al día; y sin `force` no vuelve a consultar.
    let again = muiska_lib::ytdlp_update::update(&http, &ytdlp, true).await.unwrap().unwrap();
    assert!(!again.updated);
    assert!(muiska_lib::ytdlp_update::update(&http, &ytdlp, false).await.unwrap().is_none());

    muiska_lib::ytdlp_update::tidy(&ytdlp).await;
    assert!(!root.join("2000.01.01").exists());
    std::fs::remove_dir_all(&root).unwrap();
}
