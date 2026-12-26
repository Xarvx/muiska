//! Puntuación de candidatos de YouTube Music frente a una pista de Spotify.
//!
//! Lógica pura (sin red) para poder probarla de forma exhaustiva.

/// Lo que sabemos de la pista original.
#[derive(Debug, Clone)]
pub struct Wanted<'a> {
    pub title: &'a str,
    pub artists: &'a str,
    pub duration_ms: u64,
}

/// Un resultado devuelto por YouTube Music.
#[derive(Debug, Clone)]
pub struct Candidate {
    pub video_id: String,
    pub title: String,
    pub artists: Vec<String>,
    pub duration_ms: Option<u64>,
    /// `true` si es una "canción" de YTM (audio oficial) y no un videoclip.
    pub is_song: bool,
    /// Carátula (la miniatura más grande disponible).
    pub cover_url: Option<String>,
}

/// Umbral por debajo del cual consideramos que no hay coincidencia fiable.
pub const MIN_SCORE: f64 = 0.55;

/// Devuelve una puntuación 0..1.
pub fn score(w: &Wanted<'_>, c: &Candidate) -> f64 {
    let title = similarity(&clean_title(w.title), &clean_candidate_title(&c.title, &c.artists));

    let wanted_artists = split_artists(w.artists);
    let artist = if wanted_artists.is_empty() {
        0.5
    } else {
        let cand: Vec<String> = c.artists.iter().map(|a| normalize(a)).collect();
        // Videoclips subidos por terceros: "Artista - Canción". Solo miramos ese
        // prefijo, no todo el título ("(made popular by Joji)" no cuenta).
        let cand_title = c.title.split_once(" - ").map(|(l, _)| normalize(l)).unwrap_or_default();
        let hits = wanted_artists
            .iter()
            .filter(|a| cand.iter().any(|ca| ca == *a || similarity(ca, a) > 0.85) || contains_words(&cand_title, a))
            .count();
        // Basta con acertar el artista principal para casi todo el crédito.
        let primary = if hits > 0 && (cand.iter().any(|ca| similarity(ca, &wanted_artists[0]) > 0.85)
            || contains_words(&cand_title, &wanted_artists[0]))
        {
            0.7
        } else {
            0.0
        };
        primary + 0.3 * hits as f64 / wanted_artists.len() as f64
    };

    let duration = match (w.duration_ms, c.duration_ms) {
        (0, _) | (_, None) => 0.6,
        (a, Some(b)) => {
            let diff = (a as i64 - b as i64).unsigned_abs() as f64 / 1000.0;
            // 0–3 s: perfecto; decae hasta 0 a los 30 s.
            if diff <= 3.0 { 1.0 } else { (1.0 - (diff - 3.0) / 27.0).max(0.0) }
        }
    };

    let kind = if c.is_song { 1.0 } else { 0.75 };

    // Penaliza versiones que el usuario no pidió (live, cover, remix…).
    let unwanted = version_penalty(w.title, &c.title);

    (0.45 * title + 0.30 * artist + 0.20 * duration + 0.05 * kind) * unwanted
}

/// Elige el mejor candidato que supere [`MIN_SCORE`].
pub fn best<'c>(w: &Wanted<'_>, candidates: &'c [Candidate]) -> Option<(&'c Candidate, f64)> {
    candidates
        .iter()
        .map(|c| (c, score(w, c)))
        .filter(|(_, s)| *s >= MIN_SCORE)
        // En empate gana el primero: el orden de YouTube ya es una señal útil.
        .fold(None, |acc: Option<(&Candidate, f64)>, x| match acc {
            Some(a) if a.1 >= x.1 => Some(a),
            _ => Some(x),
        })
}

/// En YouTube "normal" los títulos suelen ser "Artista - Canción (Official Audio)" y el canal es
/// otro (VEVO, un subidor): si el título empieza por un artista buscado, se separa para que la
/// puntuación compare solo la canción y se acredita al artista.
pub fn split_uploader_title(w: &Wanted<'_>, cands: &mut [Candidate]) {
    let wanted = split_artists_raw(w.artists);
    for c in cands {
        let Some((head, tail)) = c.title.split_once(" - ") else { continue };
        let head = head.trim();
        if wanted.iter().any(|a| a.eq_ignore_ascii_case(head)) {
            c.artists = vec![head.to_owned()];
            c.title = tail.trim().to_owned();
        }
    }
}

/// Construye la consulta de búsqueda: título limpio + artista principal.
pub fn search_query(w: &Wanted<'_>) -> String {
    let title = strip_noise(w.title);
    match split_artists_raw(w.artists).first() {
        Some(a) => format!("{title} {a}"),
        None => title,
    }
}

// --- Normalización -------------------------------------------------------

const VERSION_WORDS: &[&str] = &[
    "live", "en vivo", "cover", "remix", "acoustic", "acustico", "instrumental", "karaoke", "sped up",
    "slowed", "nightcore", "8d", "reverb", "extended", "made popular by", "originally performed",
    "in the style of", "backing", "tribute", "432hz", "528hz", "1 hour", "1hour",
];

fn version_penalty(wanted: &str, cand: &str) -> f64 {
    let w = normalize(wanted);
    let c = normalize(cand);
    let extra = VERSION_WORDS
        .iter()
        .filter(|v| contains_words(&c, v) && !contains_words(&w, v))
        .count();
    0.75_f64.powi(extra as i32)
}

/// Quita sufijos que Spotify y YouTube escriben distinto: "(feat. …)",
/// " - 2009 Remaster", "[Official Video]", etc. Si no queda nada («(Untitled)»), lo deja como está.
pub(crate) fn strip_noise(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut depth = 0u32;
    for ch in s.chars() {
        match ch {
            '(' | '[' => depth += 1,
            ')' | ']' => depth = depth.saturating_sub(1),
            _ if depth == 0 => out.push(ch),
            _ => {}
        }
    }
    // " - Remastered 2011", " - From \"Película\"", etc.
    let out = match out.find(" - ") {
        Some(i) => &out[..i],
        None => &out,
    };
    let out = out.split_whitespace().collect::<Vec<_>>().join(" ");
    if out.is_empty() { s.trim().to_owned() } else { out }
}

fn clean_title(s: &str) -> String {
    let base = normalize(&strip_noise(s));
    if base.is_empty() { normalize(s) } else { base }
}

/// Los videoclips suelen titularse "Artista - Canción": si la parte izquierda
/// es un artista del candidato, nos quedamos con la derecha.
fn clean_candidate_title(title: &str, artists: &[String]) -> String {
    if let Some((left, right)) = title.split_once(" - ") {
        let left_n = normalize(left);
        let is_artist = artists.iter().any(|a| {
            let a = normalize(a);
            a == left_n || contains_words(&left_n, &a)
        });
        if is_artist {
            return clean_title(right);
        }
    }
    clean_title(title)
}

/// minúsculas, sin acentos comunes, solo alfanuméricos y espacios.
fn normalize(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars().flat_map(char::to_lowercase) {
        let ch = match ch {
            'á' | 'à' | 'ä' | 'â' | 'ã' => 'a',
            'é' | 'è' | 'ë' | 'ê' => 'e',
            'í' | 'ì' | 'ï' | 'î' => 'i',
            'ó' | 'ò' | 'ö' | 'ô' | 'õ' => 'o',
            'ú' | 'ù' | 'ü' | 'û' => 'u',
            'ñ' => 'n',
            'ç' => 'c',
            '&' => ' ',
            c => c,
        };
        if ch.is_alphanumeric() {
            out.push(ch);
        } else if !out.ends_with(' ') {
            out.push(' ');
        }
    }
    out.trim().to_owned()
}

pub(crate) fn split_artists_raw(s: &str) -> Vec<&str> {
    s.split(',').map(str::trim).filter(|a| !a.is_empty()).collect()
}

fn split_artists(s: &str) -> Vec<String> {
    split_artists_raw(s).into_iter().map(normalize).filter(|a| !a.is_empty()).collect()
}

fn contains_words(haystack: &str, needle: &str) -> bool {
    !needle.is_empty() && format!(" {haystack} ").contains(&format!(" {needle} "))
}

/// Coeficiente de Dice sobre bigramas de caracteres (robusto a typos y orden).
fn similarity(a: &str, b: &str) -> f64 {
    if a == b {
        return 1.0;
    }
    let bigrams = |s: &str| -> Vec<(char, char)> {
        let cs: Vec<char> = s.chars().filter(|c| !c.is_whitespace()).collect();
        cs.windows(2).map(|w| (w[0], w[1])).collect()
    };
    let (x, mut y) = (bigrams(a), bigrams(b));
    if x.is_empty() || y.is_empty() {
        return 0.0;
    }
    let total = x.len() + y.len();
    let mut hits = 0;
    for bg in &x {
        if let Some(i) = y.iter().position(|o| o == bg) {
            y.swap_remove(i);
            hits += 1;
        }
    }
    2.0 * hits as f64 / total as f64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cand(id: &str, title: &str, artists: &[&str], secs: u64, is_song: bool) -> Candidate {
        Candidate {
            video_id: id.into(),
            title: title.into(),
            artists: artists.iter().map(|s| s.to_string()).collect(),
            duration_ms: Some(secs * 1000),
            is_song,
            cover_url: None,
        }
    }

    #[test]
    fn normalizes_and_strips_noise() {
        assert_eq!(clean_title("Hungry Like the Wolf - 2009 Remaster"), "hungry like the wolf");
        assert_eq!(clean_title("VOGUE (feat. Tame Impala & FKA Twigs)"), "vogue");
        assert_eq!(clean_title("Canción Bonita [Official Video]"), "cancion bonita");
        assert_eq!(clean_title("(Untitled)"), "untitled");
        assert_eq!(
            clean_candidate_title("Sub Urban - Cradles [OFFICIAL MUSIC VIDEO]", &["Sub Urban".into()]),
            "cradles"
        );
    }

    #[test]
    fn query_uses_primary_artist() {
        let w = Wanted { title: "VOGUE (feat. Tame Impala)", artists: "Don Toliver, Tame Impala", duration_ms: 0 };
        assert_eq!(search_query(&w), "VOGUE Don Toliver");
        let w = Wanted { title: "(Untitled)", artists: "Yo", duration_ms: 0 };
        assert_eq!(search_query(&w), "(Untitled) Yo");
    }

    #[test]
    fn prefers_official_song_with_matching_duration() {
        let w = Wanted { title: "Cradles", artists: "Sub Urban", duration_ms: 209_829 };
        let cs = [
            cand("live", "Cradles (Live)", &["Sub Urban"], 230, false),
            cand("video", "Sub Urban - Cradles [OFFICIAL MUSIC VIDEO]", &["Sub Urban"], 214, false),
            cand("song", "Cradles", &["Sub Urban"], 210, true),
            cand("cover", "Cradles (Cover)", &["Random Guy"], 205, false),
        ];
        let (c, s) = best(&w, &cs).unwrap();
        assert_eq!(c.video_id, "song", "score {s}");
        assert!(score(&w, &cs[1]) > score(&w, &cs[3]), "el videoclip oficial supera al cover");
    }

    #[test]
    fn rejects_unrelated_results() {
        let w = Wanted { title: "Notion", artists: "The Rare Occasions", duration_ms: 195_120 };
        let cs = [cand("x", "Despacito", &["Luis Fonsi"], 229, true)];
        assert!(best(&w, &cs).is_none());
    }

    #[test]
    fn handles_accents_and_feat_artists() {
        let w = Wanted { title: "BbY WOW", artists: "KAROL G, Judeline, rusowsky", duration_ms: 225_834 };
        let c = cand("k", "BbY WOW", &["KAROL G", "Judeline", "Rusowsky"], 226, true);
        assert!(score(&w, &c) > 0.95, "{}", score(&w, &c));

        let w = Wanted { title: "Canción del Mariachi", artists: "Antonio Banderas", duration_ms: 0 };
        let c = cand("m", "Cancion Del Mariachi", &["Antonio Banderas", "Los Lobos"], 200, true);
        assert!(best(&w, std::slice::from_ref(&c)).is_some());
    }

    #[test]
    fn artist_mentioned_inside_title_is_not_enough() {
        let w = Wanted { title: "SLOW DANCING IN THE DARK", artists: "Joji", duration_ms: 209_000 };
        let karaoke = cand(
            "k",
            "Slow Dancing in the Dark (made popular by Joji) [backing version]",
            &["Party Tyme"],
            209,
            true,
        );
        let real = cand("r", "SLOW DANCING IN THE DARK", &["Joji"], 209, true);
        assert!(score(&w, &karaoke) < MIN_SCORE, "karaoke: {}", score(&w, &karaoke));
        assert_eq!(best(&w, &[karaoke, real]).unwrap().0.video_id, "r");

        let w = Wanted { title: "my twenty first reason </3", artists: "wifiskeleton", duration_ms: 120_000 };
        let reup = cand("x", "my twenty first reason wifiskeleton 432hz", &["Oldnite"], 120, false);
        assert!(score(&w, &reup) < MIN_SCORE, "432hz: {}", score(&w, &reup));
    }

    #[test]
    fn ties_keep_youtube_order() {
        let w = Wanted { title: "Kids", artists: "Current Joys", duration_ms: 0 };
        let a = cand("first", "Kids", &["Current Joys"], 200, true);
        let b = cand("second", "Kids", &["Current Joys"], 200, true);
        assert_eq!(best(&w, &[a, b]).unwrap().0.video_id, "first");
    }

    #[test]
    fn explicitly_requested_versions_are_not_penalized() {
        let w = Wanted { title: "Tek It - Sped Up", artists: "Cafuné", duration_ms: 150_000 };
        let sped = cand("s", "Tek It (Sped Up)", &["Cafuné"], 150, true);
        let orig = cand("o", "Tek It", &["Cafuné"], 191, true);
        assert_eq!(best(&w, &[orig, sped]).unwrap().0.video_id, "s");
    }
}
