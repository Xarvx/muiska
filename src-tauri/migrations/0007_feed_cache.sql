-- Recomendaciones y exploración ya calculadas (Inicio, géneros…), en JSON.
CREATE TABLE feed_cache (
    key        TEXT PRIMARY KEY,   -- "home", "genres", "genre:<id>"…
    json       TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
);
