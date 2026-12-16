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

    #[error("Error de red: {0}")]
    Http(#[from] reqwest::Error),

    #[error("Error de base de datos: {0}")]
    Db(#[from] sqlx::Error),

    #[error("Error de migración: {0}")]
    Migrate(#[from] sqlx::migrate::MigrateError),

    #[error("Error de E/S: {0}")]
    Io(#[from] std::io::Error),

    #[error("{0}")]
    Other(String),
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
            Self::Http(_) => "network",
            Self::Db(_) | Self::Migrate(_) => "database",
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
