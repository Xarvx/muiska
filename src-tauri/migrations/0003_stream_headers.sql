-- Cabeceras HTTP (JSON) que el proxy debe repetir al pedir la URL de audio.
ALTER TABLE stream_cache ADD COLUMN headers TEXT;

-- Las URLs resueltas antes con rustypipe (cliente iOS) se cortan a 1 MiB: descartarlas.
DELETE FROM stream_cache;
