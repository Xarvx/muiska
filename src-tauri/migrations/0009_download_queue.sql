-- Descargas pendientes: si la app se cierra antes de acabar, siguen al volver a abrirla.
CREATE TABLE download_queue (
    key      TEXT PRIMARY KEY,   -- t:<pista> o v:<video>
    track_id INTEGER REFERENCES tracks(id) ON DELETE CASCADE,
    video_id TEXT,
    title    TEXT NOT NULL,
    artists  TEXT NOT NULL,
    added_at INTEGER NOT NULL
);
