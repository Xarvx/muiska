use muiska_lib::db;
use muiska_lib::spotify::{self, SpotifyPlaylist, SpotifyTrack};

fn track(n: u32) -> SpotifyTrack {
    SpotifyTrack {
        uri: format!("spotify:track:{n:0>22}"),
        title: format!("Canción {n}"),
        artists: "Artista".into(),
        duration_ms: 180_000 + n as u64,
        explicit: n % 2 == 0,
        cover_url: None,
    }
}

fn playlist(tracks: Vec<SpotifyTrack>) -> SpotifyPlaylist {
    SpotifyPlaylist {
        id: "0pqaZ4wBZ7vQpdMLvdpZ6m".into(),
        name: "Prueba".into(),
        owner: Some("Lucía".into()),
        cover_url: None,
        tracks,
        maybe_truncated: false,
    }
}

#[tokio::test]
async fn save_is_idempotent_and_replaces_track_order() {
    let pool = db::open_in_memory().await.unwrap();

    let first = db::save_playlist(&pool, &playlist(vec![track(1), track(2), track(3)])).await.unwrap();
    assert_eq!(first.track_count, 3);
    assert_eq!(first.duration_ms, 540_006);

    // Re-importar con orden distinto, una pista quitada y una repetida.
    let second = db::save_playlist(&pool, &playlist(vec![track(3), track(1), track(3)])).await.unwrap();
    assert_eq!(second.id, first.id, "misma playlist, mismo id");
    assert_eq!(second.track_count, 3);

    let rows = db::get_playlist_tracks(&pool, second.id).await.unwrap();
    let titles: Vec<_> = rows.iter().map(|r| r.title.as_str()).collect();
    assert_eq!(titles, ["Canción 3", "Canción 1", "Canción 3"]);
    assert_eq!(rows[0].id, rows[2].id, "la pista repetida se deduplica en `tracks`");

    assert_eq!(db::list_playlists(&pool).await.unwrap().len(), 1);
}

/// Prueba contra Spotify real. Ejecutar con:
/// `cargo test --test spotify_import -- --ignored --nocapture`
/// Opcional: `MUISKA_TEST_PLAYLIST=<url>` para probar otra playlist.
#[tokio::test]
#[ignore = "requiere red"]
async fn imports_real_public_playlist() {
    let url = std::env::var("MUISKA_TEST_PLAYLIST")
        .unwrap_or_else(|_| "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=test".into());

    let client = spotify::http_client().unwrap();
    let pl = spotify::fetch_playlist(&client, &url).await.unwrap();
    println!("«{}» de {:?}: {} pistas (¿truncada? {})", pl.name, pl.owner, pl.tracks.len(), pl.maybe_truncated);
    for t in pl.tracks.iter().take(5) {
        println!("  {:>6}ms  {} — {}", t.duration_ms, t.title, t.artists);
    }
    assert!(!pl.tracks.is_empty());
    assert!(pl.tracks.iter().all(|t| !t.title.is_empty() && t.duration_ms > 0));

    let pool = db::open_in_memory().await.unwrap();
    let saved = db::save_playlist(&pool, &pl).await.unwrap();
    assert_eq!(saved.track_count as usize, pl.tracks.len());
}

#[tokio::test]
#[ignore = "requiere red"]
async fn nonexistent_playlist_is_reported() {
    let client = spotify::http_client().unwrap();
    let err = spotify::fetch_playlist(&client, "zzzzzzzzzzzzzzzzzzzzzz").await.unwrap_err();
    println!("{err:?}");
    assert!(matches!(err, muiska_lib::error::AppError::PlaylistNotFound));
}
