-- Letras ya buscadas (también las que no se encontraron, para no preguntar en cada escucha).
CREATE TABLE lyrics_cache (
    key        TEXT PRIMARY KEY,   -- artista|título|duración (normalizado), ver lyrics::cache_key
    provider   TEXT,               -- NULL = no se encontró en ningún proveedor
    synced     TEXT,               -- LRC con marcas [mm:ss.xx]
    plain      TEXT,
    source     TEXT,               -- crédito que pide mostrar el proveedor
    fetched_at INTEGER NOT NULL
);

-- Audio descargado para escuchar sin conexión (un archivo por video).
CREATE TABLE downloads (
    video_id   TEXT PRIMARY KEY,
    path       TEXT NOT NULL,      -- relativo a la carpeta de descargas
    mime       TEXT,
    codec      TEXT,
    bitrate    INTEGER,
    bytes      INTEGER NOT NULL,
    title      TEXT,
    artists    TEXT,
    created_at INTEGER NOT NULL
);
