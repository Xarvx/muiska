-- Portada elegida por el usuario para una playlist (JPEG/PNG/WebP ya recortado).
-- En la base y no en la caché de carátulas: esa se recorta, y así entra en las copias diarias.
CREATE TABLE playlist_covers (
    playlist_id INTEGER PRIMARY KEY REFERENCES playlists(id) ON DELETE CASCADE,
    hash        TEXT NOT NULL,   -- va en la URL: al cambiar la imagen cambia la dirección
    data        BLOB NOT NULL
);
CREATE INDEX playlist_covers_hash ON playlist_covers(hash);
