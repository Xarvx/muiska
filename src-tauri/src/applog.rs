//! Registro de la app en un archivo pequeño con rotación.
//!
//! Una versión instalada no tiene consola: sin esto, los avisos y los pánicos se pierden y
//! no hay forma de saber qué falló. Vive en `$APPDATA/…/logs/` y nunca sale del equipo salvo
//! que el usuario copie el diagnóstico (Ajustes → Acerca de). Antes de escribir se quitan los
//! parámetros de las URLs (las de audio llevan la IP del usuario), las IPs y su carpeta.

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// Al pasar de aquí, el archivo pasa a `muiska.1.log` y se empieza otro.
const MAX_BYTES: u64 = 512 * 1024;

struct Log {
    path: PathBuf,
    file: Option<File>,
    size: u64,
}

static LOG: OnceLock<Mutex<Log>> = OnceLock::new();

/// Como `eprintln!`, pero además queda en el archivo de registro.
#[macro_export]
macro_rules! applog {
    ($($arg:tt)*) => { $crate::applog::write(&format!($($arg)*)) };
}

/// Abre el registro y anota también los pánicos.
pub fn init(data_dir: &Path) {
    let dir = data_dir.join("logs");
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("muiska.log");
    let (file, size) = open(&path);
    let _ = LOG.set(Mutex::new(Log { path, file, size }));
    let before = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        write(&format!("[pánico] {info}"));
        before(info);
    }));
}

fn open(path: &Path) -> (Option<File>, u64) {
    let file = OpenOptions::new().create(true).append(true).open(path).ok();
    let size = file.as_ref().and_then(|f| f.metadata().ok()).map_or(0, |m| m.len());
    (file, size)
}

pub fn write(msg: &str) {
    let msg = redact(msg);
    eprintln!("{msg}");
    let Some(log) = LOG.get() else { return };
    let mut l = log.lock().unwrap_or_else(|e| e.into_inner());
    if l.size > MAX_BYTES {
        l.file = None; // Windows no deja renombrar un archivo abierto
        let _ = std::fs::rename(&l.path, l.path.with_file_name("muiska.1.log"));
        (l.file, l.size) = open(&l.path);
    }
    let line = format!("{} {msg}\n", stamp());
    if let Some(f) = l.file.as_mut() {
        if f.write_all(line.as_bytes()).is_ok() {
            l.size += line.len() as u64;
        }
    }
}

/// Fecha y hora UTC: `2026-12-22 08:30:05Z`.
fn stamp() -> String {
    let now = crate::db::now();
    let s = now.rem_euclid(86_400);
    format!("{} {:02}:{:02}:{:02}Z", crate::backup_io::today(), s / 3600, s / 60 % 60, s % 60)
}

/// Últimas `lines` líneas del registro.
pub fn tail(lines: usize) -> String {
    let Some(log) = LOG.get() else { return String::new() };
    let path = log.lock().unwrap_or_else(|e| e.into_inner()).path.clone();
    let text = std::fs::read(&path).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    let all: Vec<&str> = text.lines().collect();
    all[all.len().saturating_sub(lines)..].join("\n")
}

/// Quita lo que identifica al usuario: parámetros de URLs, direcciones IPv4 y su carpeta.
pub fn redact(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find("http") {
        let (head, tail) = rest.split_at(i);
        out.push_str(head);
        let end = tail.find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ')' | '>' | '»')).unwrap_or(tail.len());
        let url = &tail[..end];
        match url.find('?') {
            Some(q) if url.contains("://") => {
                out.push_str(&url[..q]);
                out.push_str("?…");
            }
            _ => out.push_str(url),
        }
        rest = &tail[end..];
    }
    out.push_str(rest);
    let out = mask_ips(&out);
    match std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        Ok(home) if home.len() > 3 => out.replace(&home, "~"),
        _ => out,
    }
}

fn mask_ips(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut run = String::new();
    let flush = |run: &mut String, out: &mut String| {
        let core = run.trim_end_matches('.');
        if core.parse::<std::net::Ipv4Addr>().is_ok() {
            out.push_str("x.x.x.x");
            out.push_str(&run[core.len()..]);
        } else {
            out.push_str(run);
        }
        run.clear();
    };
    for c in s.chars() {
        if c.is_ascii_digit() || c == '.' {
            run.push(c);
        } else {
            flush(&mut run, &mut out);
            out.push(c);
        }
    }
    flush(&mut run, &mut out);
    out
}

#[cfg(test)]
mod tests {
    use super::redact;

    #[test]
    fn hides_query_strings_and_ips() {
        assert_eq!(
            redact("fallo en https://rr1.googlevideo.com/videoplayback?ip=1.2.3.4&sig=abc (reintento)"),
            "fallo en https://rr1.googlevideo.com/videoplayback?… (reintento)"
        );
        assert_eq!(redact("conecta con 192.168.1.20:47821."), "conecta con x.x.x.x:47821.");
        assert_eq!(redact("yt-dlp 2026.12.12 listo"), "yt-dlp 2026.12.12 listo");
        assert_eq!(redact("https://github.com/a/b y nada más"), "https://github.com/a/b y nada más");
    }
}
