use crate::error::{AppError, AppResult};

/// Extrae el id base62 (22 caracteres) de una playlist a partir de:
/// - `https://open.spotify.com/playlist/<id>?si=…`
/// - `https://open.spotify.com/intl-es/playlist/<id>`
/// - `https://open.spotify.com/embed/playlist/<id>`
/// - `spotify:playlist:<id>` / `spotify:user:<u>:playlist:<id>`
/// - `<id>` a secas
pub fn parse_playlist_id(input: &str) -> AppResult<String> {
    let s = input.trim();
    let invalid = || AppError::InvalidPlaylistUrl(s.to_owned());

    let candidate = if let Some(rest) = s.strip_prefix("spotify:") {
        let parts: Vec<&str> = rest.split(':').collect();
        let i = parts.iter().position(|p| *p == "playlist").ok_or_else(invalid)?;
        parts.get(i + 1).copied().ok_or_else(invalid)?
    } else if s.contains('/') {
        let no_scheme = s
            .strip_prefix("https://")
            .or_else(|| s.strip_prefix("http://"))
            .unwrap_or(s);
        let (host, path) = no_scheme.split_once('/').ok_or_else(invalid)?;
        if !host.eq_ignore_ascii_case("open.spotify.com") {
            return Err(invalid());
        }
        let path = path.split(['?', '#']).next().unwrap_or_default();
        let segs: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
        let i = segs.iter().position(|p| *p == "playlist").ok_or_else(invalid)?;
        segs.get(i + 1).copied().ok_or_else(invalid)?
    } else {
        s
    };

    if is_base62_id(candidate) {
        Ok(candidate.to_owned())
    } else {
        Err(invalid())
    }
}

pub fn is_base62_id(s: &str) -> bool {
    s.len() == 22 && s.bytes().all(|b| b.is_ascii_alphanumeric())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "37i9dQZF1DXcBWIGoYBM5M";

    #[test]
    fn accepts_common_forms() {
        for input in [
            format!("https://open.spotify.com/playlist/{ID}"),
            format!("https://open.spotify.com/playlist/{ID}?si=abc123&pt=x"),
            format!("https://open.spotify.com/intl-es/playlist/{ID}"),
            format!("https://open.spotify.com/embed/playlist/{ID}?utm_source=generator"),
            format!("open.spotify.com/playlist/{ID}"),
            format!("  spotify:playlist:{ID}  "),
            format!("spotify:user:spotify:playlist:{ID}"),
            ID.to_owned(),
        ] {
            assert_eq!(parse_playlist_id(&input).unwrap(), ID, "input: {input}");
        }
    }

    #[test]
    fn rejects_garbage() {
        for input in [
            "",
            "hola",
            "https://open.spotify.com/album/37i9dQZF1DXcBWIGoYBM5M",
            "https://evil.example/playlist/37i9dQZF1DXcBWIGoYBM5M",
            "https://open.spotify.com/playlist/short",
            "spotify:track:37i9dQZF1DXcBWIGoYBM5M",
            "37i9dQZF1DXcBWIGoYBM5M!",
        ] {
            assert!(parse_playlist_id(input).is_err(), "input: {input}");
        }
    }
}
