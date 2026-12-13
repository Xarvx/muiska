-- Historial de escuchas (local): alimenta el Perfil (artistas y canciones del mes, recientes).
-- Se guarda una copia de título/artistas/carátula: una pista ad-hoc (búsqueda) no tiene
-- fila en `tracks`, y una pista borrada de la biblioteca sigue contando en el historial.
CREATE TABLE play_history (
    id          INTEGER PRIMARY KEY,
    track_id    INTEGER REFERENCES tracks(id) ON DELETE SET NULL,
    video_id    TEXT,
    title       TEXT NOT NULL,
    artists     TEXT NOT NULL,
    album       TEXT,
    cover_url   TEXT,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    played_at   INTEGER NOT NULL
);
CREATE INDEX play_history_played_at ON play_history (played_at);
