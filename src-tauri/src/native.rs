//! Puente con la parte nativa de Android (`MuiskaPlugin.kt`): resolución de audio con
//! NewPipeExtractor y reproducción en un servicio Media3 en primer plano.
//!
//! En escritorio no existe: todo lo que expone devuelve `Unsupported`.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::db::CachedStream;
use crate::error::{AppError, AppResult};
use crate::ytdlp::Resolved;

/// Comandos del plugin que el frontend puede usar (el resto se rechaza).
const ALLOWED: &[&str] = &["load", "next", "play", "pause", "seek", "volume", "stop", "bars", "metadata", "leave"];

#[cfg(target_os = "android")]
mod imp {
    use std::sync::OnceLock;
    use tauri::plugin::PluginHandle;
    use tauri::Wry;

    pub static HANDLE: OnceLock<PluginHandle<Wry>> = OnceLock::new();
}

/// Plugin de Tauri que registra la clase Kotlin. Solo hace algo en Android.
pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("muiska-native")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle = _api.register_android_plugin("studio.kxtudios.muiska", "MuiskaPlugin")?;
                let _ = imp::HANDLE.set(handle);
            }
            Ok(())
        })
        .build()
}

/// Cuánto se espera a la parte nativa. Lo que depende del usuario (elegir un archivo, dar un
/// permiso) no tiene tope.
fn timeout_of(cmd: &str) -> Option<Duration> {
    match cmd {
        "resolve" => Some(Duration::from_secs(60)), // NewPipe hace varias peticiones
        c if ALLOWED.contains(&c) => Some(Duration::from_secs(20)),
        _ => None,
    }
}

/// Llama a un comando del plugin (ocupa un hilo aparte el tiempo que tarde).
pub async fn call<T: serde::de::DeserializeOwned + Send + 'static>(cmd: &str, args: Value) -> AppResult<T> {
    call_raw(cmd, args).await.map_err(|e| match e {
        // `YtResolver.kt` marca con «GONE:» los videos que NewPipe da por no disponibles.
        AppError::Other(m) if m.contains("GONE:") => {
            let why = m.replace("nativo: ", "").replace("GONE:", "").trim().to_owned();
            // NewPipe mete en el mismo saco avisos pasajeros («prueba más tarde»).
            if crate::ytdlp::is_temporary(&why) { AppError::YouTube(why) } else { AppError::VideoGone(why) }
        }
        // Y con «NET:» los fallos de conexión, que no son culpa de la pista.
        AppError::Other(m) if m.contains("NET:") => AppError::Offline("no hay conexión con YouTube".into()),
        e => e,
    })
}

async fn call_raw<T: serde::de::DeserializeOwned + Send + 'static>(cmd: &str, args: Value) -> AppResult<T> {
    let max = timeout_of(cmd);
    #[cfg(target_os = "android")]
    {
        let handle = imp::HANDLE.get().ok_or_else(|| AppError::Other("plugin nativo no iniciado".into()))?.clone();
        let resolving = cmd == "resolve";
        let cmd = cmd.to_owned();
        let job = tokio::task::spawn_blocking(move || handle.run_mobile_plugin::<T>(&cmd, args));
        let done = match max {
            // Si no contesta nunca, quien llama no se queda esperando para siempre.
            Some(max) => tokio::time::timeout(max, job).await.map_err(|_| {
                if resolving {
                    AppError::Offline("YouTube tardó demasiado en responder".into())
                } else {
                    AppError::Other("el reproductor del sistema no respondió".into())
                }
            })?,
            None => job.await,
        };
        return done.map_err(|e| AppError::Other(e.to_string()))?.map_err(|e| AppError::Other(format!("nativo: {e}")));
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (args, max);
        Err(AppError::Unsupported("Solo disponible en Android.".into()))
    }
}

/// Puerta para el frontend: solo comandos de reproducción conocidos.
pub async fn call_from_ui(cmd: &str, args: Value) -> AppResult<Value> {
    if !ALLOWED.contains(&cmd) {
        return Err(AppError::Other(format!("comando nativo no permitido: {cmd}")));
    }
    call::<Value>(cmd, args).await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeStream {
    url: String,
    mime: Option<String>,
    codec: Option<String>,
    /// kbps
    bitrate: Option<i64>,
    content_length: Option<i64>,
    user_agent: Option<String>,
    thumbnail: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ResolveArgs<'a> {
    video_id: &'a str,
}

/// Caducidad de una URL de googlevideo (`expire=<unix>`); 5 h si no la trae.
fn expiry_of(url: &str) -> i64 {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    url.split(['?', '&'])
        .find_map(|kv| kv.strip_prefix("expire="))
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(now + 5 * 3600)
}

/// URL de audio de `video_id` resuelta en el lado nativo (NewPipeExtractor).
pub async fn resolve(video_id: &str) -> AppResult<Resolved> {
    let args = serde_json::to_value(ResolveArgs { video_id }).map_err(|e| AppError::Other(e.to_string()))?;
    let s: NativeStream = call("resolve", args).await?;
    Ok(Resolved {
        stream: CachedStream {
            video_id: video_id.to_owned(),
            expires_at: expiry_of(&s.url),
            url: s.url,
            mime: s.mime,
            codec: s.codec,
            bitrate: s.bitrate.map(|k| k * 1000),
            content_length: s.content_length,
            user_agent: s.user_agent,
            headers: None,
        },
        thumbnail: s.thumbnail,
        session: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_expiry_from_googlevideo_url() {
        assert_eq!(expiry_of("https://rr1.googlevideo.com/videoplayback?expire=1765000000&ei=x"), 1765000000);
        assert!(expiry_of("https://example.com/a") > 0);
    }

    #[test]
    fn waits_for_the_user_without_limit() {
        assert!(timeout_of("resolve").is_some() && timeout_of("load").is_some());
        for cmd in ["installApk", "saveDocument", "openDocument"] {
            assert!(timeout_of(cmd).is_none(), "{cmd}");
        }
    }

    #[tokio::test]
    async fn rejects_unknown_commands() {
        assert!(call_from_ui("resolve", Value::Null).await.is_err());
    }
}
