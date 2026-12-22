use serde::{Serialize, Serializer};

pub type AppResult<T> = Result<T, AppError>;

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("URL de playlist no válida: {0}")]
    InvalidPlaylistUrl(String),

    #[error("La playlist no existe o no es pública")]
    PlaylistNotFound,

    #[error("Spotify cambió el formato de su página: {0}")]
    SpotifyFormat(String),

    #[error("No se encontró en YouTube Music: {0}")]
    NoMatch(String),

    #[error("YouTube: {0}")]
    YouTube(String),

    /// El video ya no se puede reproducir (borrado, privado, bloqueado…): hay que buscar otro.
    #[error("El video ya no está disponible: {0}")]
    VideoGone(String),

    /// Función que esta plataforma todavía no soporta.
    #[error("{0}")]
    Unsupported(String),

    /// Sin conexión (o cortada): no es culpa de la pista, se reintenta cuando vuelva.
    #[error("Error de red: {0}")]
    Offline(String),

    #[error("Error de red: {}", net_message(.0))]
    Http(#[from] reqwest::Error),

    #[error("La biblioteca está dañada: {0}")]
    DbCorrupt(String),

    #[error("Error de base de datos: {0}")]
    Db(#[from] sqlx::Error),

    #[error("Error de migración: {0}")]
    Migrate(#[from] sqlx::migrate::MigrateError),

    #[error("Error de E/S: {0}")]
    Io(#[from] std::io::Error),

    #[error("{0}")]
    Other(String),
}

/// Mensaje corto y sin la URL (las de audio llevan la IP y la firma del usuario).
fn net_message(e: &reqwest::Error) -> String {
    if let Some(s) = e.status() {
        format!("el servidor respondió {s}")
    } else if e.is_timeout() {
        "el servidor tardó demasiado en responder".into()
    } else if e.is_connect() {
        "no hay conexión con el servidor".into()
    } else if e.is_decode() {
        "respuesta inesperada del servidor".into()
    } else {
        "se cortó la conexión".into()
    }
}

/// Textos de yt-dlp, NewPipe y el sistema que significan «no hay internet».
pub(crate) fn looks_offline(msg: &str) -> bool {
    let m = msg.to_lowercase();
    [
        "error sending request",
        "getaddrinfo failed",
        "name or service not known",
        "temporary failure in name resolution",
        "nodename nor servname",
        "failed to resolve",
        "unable to resolve host",
        "network is unreachable",
        "no route to host",
        "connection refused",
        "connection reset",
        "connection aborted",
        "winerror 10",
        "timed out",
        "timeout",
        "net:",
    ]
    .iter()
    .any(|p| m.contains(p))
}

impl AppError {
    fn kind(&self) -> &'static str {
        match self {
            Self::InvalidPlaylistUrl(_) => "invalidPlaylistUrl",
            Self::PlaylistNotFound => "playlistNotFound",
            Self::SpotifyFormat(_) => "spotifyFormat",
            Self::NoMatch(_) => "noMatch",
            Self::YouTube(_) => "youtube",
            Self::VideoGone(_) => "videoGone",
            Self::Unsupported(_) => "unsupported",
            Self::Offline(_) => "network",
            // Un código HTTP de error es del servicio, no de la conexión.
            Self::Http(e) if e.is_status() || e.is_decode() => "service",
            Self::Http(_) => "network",
            Self::Db(_) | Self::Migrate(_) | Self::DbCorrupt(_) => "database",
            Self::Io(_) => "io",
            Self::Other(_) => "other",
        }
    }
}

/// Los errores cruzan el puente IPC como `{ kind, message }` para que la UI
/// pueda mostrar mensajes amigables según el tipo.
impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut st = s.serialize_struct("AppError", 2)?;
        st.serialize_field("kind", self.kind())?;
        st.serialize_field("message", &self.to_string())?;
        st.end()
    }
}
