-- Las URLs de googlevideo quedan ligadas al cliente InnerTube que las pidió;
-- el proxy de audio debe repetir su User-Agent o recibirá 403.
ALTER TABLE stream_cache ADD COLUMN user_agent TEXT;
