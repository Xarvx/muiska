-- Muiska · esquema inicial
-- Separa tres capas con ciclos de vida distintos:
--   1. Catálogo (playlists, tracks)      → estable, viene de Spotify.
--   2. Coincidencias YT Music (yt_matches) → estable salvo corrección manual.
--   3. Caché de streams (stream_cache)   → efímero, URLs firmadas que expiran.
-- Todos los timestamps son segundos UNIX (UTC).

CREATE TABLE playlists (
    id            INTEGER PRIMARY KEY,
    source        TEXT    NOT NULL DEFAULT 'spotify',
    source_id     TEXT    NOT NULL,              -- id base62 de Spotify
    name          TEXT    NOT NULL,
    owner         TEXT,
    cover_url     TEXT,
    -- La página embed sirve como máximo 100 pistas; marcamos cuando llegamos al tope.
    maybe_truncated INTEGER NOT NULL DEFAULT 0 CHECK (maybe_truncated IN (0, 1)),
    imported_at   INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    UNIQUE (source, source_id)
);

CREATE TABLE tracks (
    id            INTEGER PRIMARY KEY,
    -- URI completa (spotify:track:… o spotify:local:…): clave natural para deduplicar.
    spotify_uri   TEXT    NOT NULL UNIQUE,
    title         TEXT    NOT NULL,
    artists       TEXT    NOT NULL,              -- texto mostrado, "A, B"
    album         TEXT,
    duration_ms   INTEGER NOT NULL DEFAULT 0,
    explicit      INTEGER NOT NULL DEFAULT 0 CHECK (explicit IN (0, 1)),
    cover_url     TEXT,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL
);

CREATE TABLE playlist_tracks (
    playlist_id   INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
    position      INTEGER NOT NULL,
    track_id      INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    PRIMARY KEY (playlist_id, position)
) WITHOUT ROWID;

CREATE INDEX idx_playlist_tracks_track ON playlist_tracks(track_id);

-- Resultado de buscar la pista en YouTube Music.
CREATE TABLE yt_matches (
    track_id       INTEGER PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
    video_id       TEXT    NOT NULL,
    matched_title  TEXT,
    matched_artist TEXT,
    duration_ms    INTEGER,
    score          REAL,                          -- confianza 0..1 del algoritmo de matching
    manual         INTEGER NOT NULL DEFAULT 0 CHECK (manual IN (0, 1)),
    resolved_at    INTEGER NOT NULL
);

CREATE INDEX idx_yt_matches_video ON yt_matches(video_id);

-- URLs de audio resueltas. Si expiran o responden 403 se re-resuelven en segundo plano.
CREATE TABLE stream_cache (
    video_id       TEXT    PRIMARY KEY,
    url            TEXT    NOT NULL,
    mime           TEXT,
    codec          TEXT,
    bitrate        INTEGER,
    content_length INTEGER,
    expires_at     INTEGER NOT NULL,
    fetched_at     INTEGER NOT NULL,
    failures       INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE INDEX idx_stream_cache_expires ON stream_cache(expires_at);
