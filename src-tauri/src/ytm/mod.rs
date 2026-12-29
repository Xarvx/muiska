//! Búsqueda en YouTube Music (InnerTube vía `rustypipe`).
//!
//! La extracción de audio vive en [`crate::ytdlp`]: rustypipe 0.11.4 ya no
//! desofusca las firmas de YouTube.

pub mod browse;
pub mod discover;
pub mod matching;

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

/// Idioma del contenido de descubrimiento (Inicio, géneros, listas): sigue al de la interfaz.
static CONTENT_EN: AtomicBool = AtomicBool::new(false);

/// "es" o "en": el idioma en que se piden géneros, secciones y listas a YouTube Music.
pub fn content_lang() -> &'static str {
    if CONTENT_EN.load(Ordering::Relaxed) { "en" } else { "es" }
}

/// Cambia el idioma del contenido. Devuelve `true` si cambió.
pub fn set_content_lang(lang: &str) -> bool {
    let en = lang == "en";
    CONTENT_EN.swap(en, Ordering::Relaxed) != en
}

use rustypipe::client::{RustyPipe, RustyPipeQuery};
use rustypipe::model::TrackItem;

use crate::db::YtMatch;
use crate::error::{AppError, AppResult};
use matching::{Candidate, Wanted};

/// Cuántos resultados por búsqueda se evalúan.
const CANDIDATES_PER_SEARCH: usize = 8;

pub struct YtMusic {
    rp: RustyPipe,
    /// Ya se consiguió el identificador de visitante que llevan las consultas.
    visitor: tokio::sync::OnceCell<()>,
}

impl YtMusic {
    /// `storage_dir`: donde rustypipe cachea datos de desofuscación entre sesiones.
    pub fn new(storage_dir: Option<&Path>) -> AppResult<Self> {
        let mut b = RustyPipe::builder()
            // No ejecutar binarios externos ni escribir informes de depuración.
            .no_botguard()
            .no_reporter()
            .timeout(Duration::from_secs(20));
        b = match storage_dir {
            Some(dir) => b.storage_dir(dir),
            None => b.no_storage(),
        };
        Ok(Self { rp: b.build().map_err(yt_err)?, visitor: Default::default() })
    }

    /// Una consulta lista para usar; hay que esperarla con [`calm`].
    ///
    /// Las consultas llevan un identificador de visitante que rustypipe saca de la portada de YouTube
    /// Music. Con varias a la vez nada más abrir, cada una lo pedía por su cuenta y YouTube contestaba
    /// a alguna con una redirección. Aquí se pide una sola vez para todas, y se insiste.
    pub(crate) async fn query(&self) -> AppResult<RustyPipeQuery> {
        let q = self.rp.query();
        let visitor = self.visitor.get_or_try_init(async || {
            let mut waits = [400, 1500].into_iter();
            loop {
                match (calm(q.get_visitor_data(false)).await, waits.next()) {
                    (Ok(_), _) => return Ok(()),
                    (Err(AppError::YouTube(_)), Some(ms)) => tokio::time::sleep(Duration::from_millis(ms)).await,
                    (Err(e), _) => return Err(e),
                }
            }
        });
        // Si la red no contesta, las que hacen cola no esperan una detrás de otra.
        let offline = |_| Err(AppError::Offline("no hay conexión con YouTube".into()));
        tokio::time::timeout(Duration::from_secs(25), visitor).await.unwrap_or_else(offline)?;
        Ok(q)
    }

    /// Busca la pista y devuelve la mejor coincidencia, si supera el umbral.
    /// Primero en "canciones" (audio oficial); si no convence, en "videos".
    /// Si rustypipe falla (p. ej. YouTube cambió algo), `fallback` busca con yt-dlp.
    /// `exclude`: videos que ya se sabe que no sirven (p. ej. borrados).
    pub async fn find_match(
        &self,
        track_id: i64,
        w: &Wanted<'_>,
        fallback: &crate::ytdlp::YtDlp,
        exclude: &[String],
    ) -> AppResult<Option<YtMatch>> {
        let q = matching::search_query(w);
        let mut candidates = match self.candidates(&q, w).await {
            Ok(c) => c,
            // Sin conexión, yt-dlp tampoco va a poder; y en móvil no existe.
            Err(e) if matches!(e, AppError::Offline(_)) || cfg!(mobile) => return Err(e),
            Err(e) => {
                crate::applog!("[ytm] rustypipe falló ({e}); busco con yt-dlp");
                let mut c = fallback.search(&q, 8).await?;
                matching::split_uploader_title(w, &mut c);
                c
            }
        };
        candidates.retain(|c| !exclude.contains(&c.video_id));
        Ok(matching::best(w, &candidates).map(|(c, score)| YtMatch {
            track_id,
            video_id: c.video_id.clone(),
            matched_title: Some(c.title.clone()),
            matched_artist: Some(c.artists.join(", ")),
            duration_ms: c.duration_ms.map(|d| d as i64),
            score: Some(score),
            manual: false,
            cover_url: c.cover_url.clone(),
        }))
    }

    async fn candidates(&self, q: &str, w: &Wanted<'_>) -> AppResult<Vec<Candidate>> {
        let query = self.query().await?;
        let songs = calm(query.music_search_tracks(q)).await?;
        let mut candidates: Vec<Candidate> =
            songs.items.items.into_iter().take(CANDIDATES_PER_SEARCH).map(to_candidate).collect();
        let good_enough = matching::best(w, &candidates).is_some_and(|(_, s)| s >= 0.8);
        if !good_enough {
            if let Ok(videos) = calm(query.music_search_videos(q)).await {
                candidates.extend(videos.items.items.into_iter().take(CANDIDATES_PER_SEARCH).map(to_candidate));
            }
        }
        Ok(candidates)
    }
}

fn to_candidate(t: TrackItem) -> Candidate {
    let cover_url = t.cover.iter().max_by_key(|th| th.width).map(|th| upscale_thumbnail(&th.url));
    Candidate {
        cover_url,
        is_song: t.track_type.is_track(),
        video_id: t.id,
        title: t.name,
        artists: t.artists.into_iter().map(|a| a.name).collect(),
        duration_ms: t.duration.map(|s| s as u64 * 1000),
    }
}

/// Las miniaturas de googleusercontent llevan el tamaño en la URL
/// (`…=w120-h120-l90-rj`): pedimos 544 px, suficiente para la barra y Media Session.
pub(crate) fn upscale_thumbnail(url: &str) -> String {
    match url.rsplit_once('=') {
        Some((base, params)) if url.contains("googleusercontent.com") && params.starts_with('w') => {
            format!("{base}=w544-h544-l90-rj")
        }
        _ => url.to_owned(),
    }
}

fn yt_err(e: rustypipe::error::Error) -> AppError {
    let msg = e.to_string();
    if crate::error::looks_offline(&msg) { AppError::Offline("no hay conexión con YouTube".into()) } else { AppError::YouTube(msg) }
}

/// Espera una respuesta de rustypipe. Cuando no consigue su identificador de visitante (sin conexión,
/// por ejemplo) no da un error: se cae con un `unwrap`, y quien esperase el comando se quedaría
/// esperando para siempre. Aquí esa caída pasa a ser un error más.
///
/// Va en el montón a propósito: estos futuros ocupan decenas de KB cada uno y, dentro de los
/// comandos, desbordaban la pila del hilo principal en Windows (1 MB) nada más abrir la 0.7.0.
pub(crate) fn calm<'a, T: 'a>(
    answer: impl Future<Output = Result<T, rustypipe::error::Error>> + Send + 'a,
) -> std::pin::Pin<Box<dyn Future<Output = AppResult<T>> + Send + 'a>> {
    use std::panic::{AssertUnwindSafe, catch_unwind};
    let mut answer = Box::pin(answer);
    Box::pin(std::future::poll_fn(move |cx| match catch_unwind(AssertUnwindSafe(|| answer.as_mut().poll(cx))) {
        Ok(poll) => poll.map(|r| r.map_err(yt_err)),
        Err(panic) => {
            let why = panic.downcast_ref::<String>().map_or("", String::as_str);
            // `reqwest::Error { kind: Request, … }`: no se pudo ni hacer la petición.
            let offline = why.contains("kind: Request") || crate::error::looks_offline(why);
            std::task::Poll::Ready(Err(if offline {
                AppError::Offline("no hay conexión con YouTube".into())
            } else {
                AppError::YouTube("no contestó como se esperaba; inténtalo de nuevo".into())
            }))
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_crash_inside_rustypipe_is_just_an_error() {
        let crash = async |why: &str| {
            calm(async {
                tokio::task::yield_now().await;
                panic!("called `Result::unwrap()` on an `Err` value: {why}");
                #[allow(unreachable_code)]
                Ok(())
            })
            .await
        };
        let e = crash("Extraction(InvalidData(\"Could not get visitor data, status: 302 Found\"))").await;
        assert!(matches!(e, Err(AppError::YouTube(_))));
        let e = crash("Http(reqwest::Error { kind: Request, url: \"https://music.youtube.com/\" })").await;
        assert!(matches!(e, Err(AppError::Offline(_))));
        assert_eq!(calm(async { Ok(7) }).await.unwrap(), 7);
    }

    /// Lo primero que se hace al abrir: una búsqueda (4 consultas) con sugerencias a la vez.
    #[tokio::test]
    #[ignore = "usa la red"]
    async fn survives_a_burst_right_after_opening() {
        let yt = YtMusic::new(None).unwrap();
        let (a, b, c) = tokio::join!(yt.search_all("Daft Punk"), yt.suggest("daft"), yt.charts());
        assert!(!a.unwrap().tracks.is_empty() && !b.unwrap().is_empty());
        c.unwrap();
    }
}

