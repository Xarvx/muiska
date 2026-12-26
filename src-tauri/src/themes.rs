//! Temas personalizados: carpetas con `manifest.json` + HTML/CSS/JS en
//! `$APPDATA/studio.kxtudios.muiska/themes/<id>/`.
//!
//! Seguridad (ver docs/temas/README.md, «Seguridad»):
//! - Los archivos de un tema se sirven SOLO por el protocolo `theme://localhost/<id>/…`
//!   (`http://theme.localhost/…` en Windows/Android) con una CSP que prohíbe red, frames,
//!   formularios y workers. La UI los carga en un `<iframe sandbox="allow-scripts">`
//!   (origen opaco): sin acceso al DOM de la app, a `window.__TAURI__`, a cookies ni a
//!   almacenamiento. Lo único que ven es `window.MuiskaAPI`, que habla con la app por
//!   `postMessage` y solo puede pedir lo que la app acepta (src/themes/host.ts).
//! - Las rutas se validan (sin `..`, sin rutas absolutas, solo dentro de la carpeta del tema).
//! - Los temas «solo CSS» se inyectan como `<style>` en la app: el CSS no ejecuta código y la
//!   CSP de la app no deja cargar nada de fuera.

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

use base64::Engine as _;
use include_dir::{Dir, include_dir};
use serde::{Deserialize, Serialize};
use tauri::http::{Request, Response, StatusCode, header};
use tauri::{Runtime, UriSchemeContext, UriSchemeResponder};

use crate::error::{AppError, AppResult};

pub const SCHEME: &str = "theme";
/// Versión de `window.MuiskaAPI` que entiende esta app.
pub const API_VERSION: u32 = 2;
/// Temas incluidos con la app (carpeta `themes/` del repositorio).
static BUNDLED: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/../themes");
/// El puente que se inyecta en cada página de tema.
const API_JS: &str = include_str!("../assets/muiska-api.js");
/// Marca de los temas incluidos: contiene su versión. Si cambia, se reinstalan.
const BUNDLED_MARK: &str = ".muiska-incluido";
/// Carpeta de la vista previa del editor de plantillas (no aparece en la lista).
pub const PREVIEW_ID: &str = "_vista-previa";

const MAX_FILE: u64 = 8 * 1024 * 1024;
const MAX_TEXT: u64 = 2 * 1024 * 1024;
const MAX_FILES: usize = 300;
const MAX_TOTAL: u64 = 24 * 1024 * 1024;

/// CSP de todo lo que sirve el protocolo: nada de red, frames, formularios ni workers.
const CSP: &str = "default-src 'none'; \
script-src 'self' 'unsafe-inline' http://theme.localhost theme:; \
style-src 'self' 'unsafe-inline' http://theme.localhost theme:; \
img-src 'self' data: blob: http://theme.localhost theme: http://cover.localhost cover:; \
font-src 'self' data: http://theme.localhost theme:; \
media-src 'none'; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; \
object-src 'none'; manifest-src 'none'; base-uri 'none'; form-action 'none'";

static DIR: OnceLock<PathBuf> = OnceLock::new();

/// Prepara la carpeta e instala o actualiza los temas incluidos.
pub fn init(data_dir: &Path) {
    let dir = data_dir.join("themes");
    let _ = std::fs::create_dir_all(&dir);
    let _ = DIR.set(dir.clone());
    // Restos de instalaciones o importaciones interrumpidas.
    for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if [".install-", ".old-", ".import-"].iter().any(|p| name.starts_with(p)) {
            let _ = remove_tree(&e.path());
        }
    }
    for sub in BUNDLED.dirs() {
        if let Err(e) = install_bundled(&dir, sub) {
            crate::applog!("[temas] no se pudo instalar {}: {e}", sub.path().display());
        }
    }
}

/// Los cambios van de uno en uno: dos «duplicar» seguidos no pueden elegir el mismo id.
fn writing() -> MutexGuard<'static, ()> {
    static WRITING: Mutex<()> = Mutex::new(());
    WRITING.lock().unwrap_or_else(|e| e.into_inner())
}

fn root() -> AppResult<&'static PathBuf> {
    DIR.get().ok_or_else(|| AppError::Other("La carpeta de temas no está lista".into()))
}

fn install_bundled(root: &Path, src: &Dir<'_>) -> std::io::Result<()> {
    let Some(id) = src.path().file_name().and_then(|n| n.to_str()) else { return Ok(()) };
    let version = src
        .get_file(src.path().join("manifest.json"))
        .and_then(|f| serde_json::from_slice::<serde_json::Value>(f.contents()).ok())
        .and_then(|m| m.get("version").and_then(|v| v.as_str()).map(str::to_owned))
        .unwrap_or_default();
    // Versión + huella del contenido: una corrección en un tema incluido se reinstala al
    // actualizar Muiska aunque el tema no cambie de versión.
    let version = format!("{version}+{:016x}", fingerprint(src));
    let dest = root.join(id);
    if dest.exists() {
        // Solo se tocan las copias que siguen siendo «incluidas» (las duplicadas no tienen marca).
        match std::fs::read_to_string(dest.join(BUNDLED_MARK)) {
            Ok(v) if v.trim() == version => return Ok(()),
            Ok(_) => {}
            Err(_) => return Ok(()),
        }
    }
    // Se escribe aparte y se intercambia: si Windows tiene archivos abiertos (el WebView, otra
    // instancia), el tema anterior queda intacto y se reintenta en el próximo arranque.
    let fresh = root.join(format!(".install-{id}"));
    let old = root.join(format!(".old-{id}"));
    let _ = remove_tree(&fresh);
    let _ = remove_tree(&old);
    write_dir(&fresh, src, src.path())?;
    std::fs::write(fresh.join(BUNDLED_MARK), &version)?;
    if dest.exists() {
        if let Err(e) = std::fs::rename(&dest, &old) {
            let _ = remove_tree(&fresh);
            return Err(e);
        }
    }
    if let Err(e) = std::fs::rename(&fresh, &dest) {
        let _ = std::fs::rename(&old, &dest);
        return Err(e);
    }
    let _ = remove_tree(&old);
    Ok(())
}

/// FNV-1a de las rutas y el contenido de una carpeta incluida (estable entre compilaciones).
fn fingerprint(dir: &Dir<'_>) -> u64 {
    fn walk(dir: &Dir<'_>, h: &mut u64) {
        let mut eat = |bytes: &[u8]| {
            for b in bytes {
                *h ^= u64::from(*b);
                *h = h.wrapping_mul(0x0100_0000_01b3);
            }
        };
        let mut files: Vec<_> = dir.files().collect();
        files.sort_by_key(|f| f.path());
        for f in files {
            eat(f.path().to_string_lossy().as_bytes());
            eat(f.contents());
        }
        let mut dirs: Vec<_> = dir.dirs().collect();
        dirs.sort_by_key(|d| d.path());
        for d in dirs {
            walk(d, h);
        }
    }
    let mut h = 0xcbf2_9ce4_8422_2325;
    walk(dir, &mut h);
    h
}

fn write_dir(dest: &Path, dir: &Dir<'_>, base: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dest)?;
    for f in dir.files() {
        let rel = f.path().strip_prefix(base).unwrap_or(f.path());
        let out = dest.join(rel);
        if let Some(p) = out.parent() {
            std::fs::create_dir_all(p)?;
        }
        std::fs::write(out, f.contents())?;
    }
    for d in dir.dirs() {
        write_dir(dest, d, base)?;
    }
    Ok(())
}

// ---------- Manifest ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// Solo CSS sobre la interfaz normal (tokens y estilos).
    Css,
    /// HTML/CSS/JS que sustituye la pantalla «Reproduciendo» / pantalla completa.
    Player,
    /// HTML/CSS/JS que sustituye toda la interfaz (la normal queda a un toque).
    App,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_api")]
    pub api: u32,
    pub kind: Kind,
    /// Página de entrada de los temas `player`/`app` (por defecto `index.html`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
    /// CSS que se aplica a la interfaz normal (cualquier tipo de tema).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub styles: Option<String>,
    /// SVG con un `<symbol id="…">` por icono de la interfaz (docs/temas/partes.md).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icons: Option<String>,
    /// Temas `app`: `"hidden"` quita el botón «Muiska» cuando el usuario ya aceptó el tema.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_button: Option<String>,
    /// Tokens de color: `{ "dark": { "--accent": "#…" }, "light": { … } }`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens: Option<BTreeMap<String, BTreeMap<String, String>>>,
    /// Opciones que el usuario puede cambiar desde Ajustes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub settings: Vec<serde_json::Value>,
    /// Imagen de muestra (relativa a la carpeta).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    /// Traducciones del propio tema: `{ "en": { "texto original": "translation" } }`. Se aplican a
    /// nombre, descripción y opciones en Ajustes, y el tema las recibe para traducir su interfaz.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub i18n: BTreeMap<String, BTreeMap<String, String>>,
}

fn default_api() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeInfo {
    pub id: String,
    /// `None` si el manifest no se pudo leer (entonces `error` dice por qué).
    pub manifest: Option<Manifest>,
    /// Viene con la app: se actualiza sola y no se puede editar ni borrar (sí duplicar).
    pub bundled: bool,
    pub error: Option<String>,
}

pub fn valid_id(id: &str) -> bool {
    (1..=48).contains(&id.len())
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
        && !id.starts_with(['-', '_'])
}

/// Ruta relativa segura dentro de un tema: sin `..`, sin raíz, sin archivos ocultos.
fn safe_rel(rel: &str) -> Option<PathBuf> {
    // `:` es una unidad (`C:/x`) o un flujo oculto (`a.css:b`) en Windows: fuera en todos los sistemas.
    if rel.is_empty() || rel.len() > 200 || rel.contains(['\\', ':', '\0']) {
        return None;
    }
    let p = Path::new(rel);
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::Normal(s) => {
                let s = s.to_str()?;
                if s.starts_with('.') {
                    return None;
                }
                out.push(s);
            }
            _ => return None,
        }
    }
    (!out.as_os_str().is_empty()).then_some(out)
}

const SETTING_TYPES: &[&str] = &["toggle", "color", "select", "range", "text"];

pub fn validate(m: &Manifest, folder: Option<&Path>) -> Result<(), String> {
    if !valid_id(&m.id) {
        return Err("«id» solo admite minúsculas, números, - y _ (máximo 48)".into());
    }
    let name_len = m.name.trim().chars().count();
    if name_len == 0 || name_len > 60 {
        return Err("«name» es obligatorio (máximo 60 caracteres)".into());
    }
    if m.api == 0 || m.api > API_VERSION {
        return Err(format!("Este tema pide la API {} y esta versión de Muiska trae la {API_VERSION}", m.api));
    }
    let check_file = |field: &str, rel: &str| -> Result<(), String> {
        let p = safe_rel(rel).ok_or_else(|| format!("«{field}» no es una ruta válida"))?;
        if let Some(dir) = folder {
            if !dir.join(&p).is_file() {
                return Err(format!("Falta el archivo «{rel}» ({field})"));
            }
        }
        Ok(())
    };
    match m.kind {
        Kind::Css => {
            if m.styles.is_none() && m.tokens.is_none() {
                return Err("Un tema «css» necesita «styles» o «tokens»".into());
            }
        }
        Kind::Player | Kind::App => check_file("entry", m.entry.as_deref().unwrap_or("index.html"))?,
    }
    if let Some(s) = &m.styles {
        check_file("styles", s)?;
    }
    if let Some(p) = &m.preview {
        check_file("preview", p)?;
    }
    if let Some(p) = &m.icons {
        if !p.to_ascii_lowercase().ends_with(".svg") {
            return Err("«icons» debe ser un archivo .svg".into());
        }
        check_file("icons", p)?;
    }
    if m.exit_button.as_deref().is_some_and(|v| v != "auto" && v != "hidden") {
        return Err("«exitButton» solo admite \"auto\" o \"hidden\"".into());
    }
    if let Some(tokens) = &m.tokens {
        for (scheme, map) in tokens {
            if scheme != "dark" && scheme != "light" {
                return Err(format!("«tokens» solo admite «dark» y «light», no «{scheme}»"));
            }
            for (k, v) in map {
                let name_ok = k.starts_with("--") && k.len() < 64 && k[2..].bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
                let value_ok = v.len() < 200 && !v.contains([';', '{', '}', '<', '>', '\\']);
                if !name_ok || !value_ok {
                    return Err(format!("Token no válido: {k}"));
                }
            }
        }
    }
    if m.i18n.len() > 32 || m.i18n.iter().any(|(l, d)| l.len() > 16 || d.len() > 400) {
        return Err("«i18n» es demasiado grande (máximo 32 idiomas y 400 textos por idioma)".into());
    }
    if m.settings.len() > 40 {
        return Err("Demasiadas opciones en «settings» (máximo 40)".into());
    }
    for s in &m.settings {
        let id = s.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let ty = s.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let id_ok = (1..=40).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
        if !id_ok {
            return Err("Cada opción de «settings» necesita un «id» (letras, números, - y _)".into());
        }
        if !SETTING_TYPES.contains(&ty) {
            return Err(format!("La opción «{id}» tiene un «type» desconocido: «{ty}»"));
        }
        if ty == "select" && s.get("options").and_then(|o| o.as_array()).is_none_or(|a| a.is_empty()) {
            return Err(format!("La opción «{id}» (select) necesita «options»"));
        }
    }
    Ok(())
}

fn read_manifest(dir: &Path) -> Result<Manifest, String> {
    let text = std::fs::read_to_string(dir.join("manifest.json")).map_err(|_| "Falta manifest.json".to_owned())?;
    let m: Manifest = serde_json::from_str(&text).map_err(|e| format!("manifest.json no es válido: {e}"))?;
    let folder = dir.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if m.id != folder {
        return Err(format!("El «id» del manifest ({}) no coincide con la carpeta ({folder})", m.id));
    }
    validate(&m, Some(dir))?;
    Ok(m)
}

fn info(dir: &Path) -> ThemeInfo {
    let id = dir.file_name().and_then(|n| n.to_str()).unwrap_or("").to_owned();
    let bundled = dir.join(BUNDLED_MARK).is_file();
    match read_manifest(dir) {
        Ok(m) => ThemeInfo { id, manifest: Some(m), bundled, error: None },
        Err(e) => ThemeInfo { id, manifest: None, bundled, error: Some(e) },
    }
}

fn theme_dir(id: &str) -> AppResult<PathBuf> {
    if !(valid_id(id) || id == PREVIEW_ID) {
        return Err(AppError::Other("Identificador de tema no válido".into()));
    }
    Ok(root()?.join(id))
}

// ---------- Operaciones (comandos en commands.rs) ----------

pub fn list() -> AppResult<Vec<ThemeInfo>> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(root()?)?.flatten() {
        let p = e.path();
        let Some(name) = p.file_name().and_then(|n| n.to_str()) else { continue };
        if p.is_dir() && valid_id(name) {
            out.push(info(&p));
        }
    }
    out.sort_by(|a, b| {
        let key = |t: &ThemeInfo| (!t.bundled, t.manifest.as_ref().map(|m| m.name.to_lowercase()).unwrap_or_else(|| t.id.clone()));
        key(a).cmp(&key(b))
    });
    Ok(out)
}

/// Archivos de texto del tema (para el editor), con su contenido.
pub fn files(id: &str) -> AppResult<BTreeMap<String, String>> {
    let dir = theme_dir(id)?;
    let mut out = BTreeMap::new();
    walk(&dir, &dir, &mut |rel, path| {
        if is_text(rel) && std::fs::metadata(path).map(|m| m.len() <= MAX_TEXT).unwrap_or(false) {
            if let Ok(t) = std::fs::read_to_string(path) {
                out.insert(rel.to_owned(), t);
            }
        }
    })?;
    Ok(out)
}

pub fn read_text(id: &str, rel: &str) -> AppResult<String> {
    let p = theme_dir(id)?.join(safe_rel(rel).ok_or_else(|| AppError::Other("Ruta no válida".into()))?);
    if std::fs::metadata(&p).map(|m| m.len() > MAX_TEXT).unwrap_or(true) {
        return Err(AppError::Other("Archivo no encontrado o demasiado grande".into()));
    }
    Ok(std::fs::read_to_string(p)?)
}

fn walk(base: &Path, dir: &Path, f: &mut dyn FnMut(&str, &Path)) -> AppResult<()> {
    for e in std::fs::read_dir(dir)?.flatten() {
        let p = e.path();
        let name = e.file_name();
        if name.to_string_lossy().starts_with('.') {
            continue;
        }
        if p.is_dir() {
            walk(base, &p, f)?;
        } else if let Ok(rel) = p.strip_prefix(base) {
            let rel = rel.to_string_lossy().replace('\\', "/");
            f(&rel, &p);
        }
    }
    Ok(())
}

fn is_text(rel: &str) -> bool {
    matches!(
        rel.rsplit('.').next().map(str::to_ascii_lowercase).as_deref(),
        Some("html" | "htm" | "css" | "js" | "mjs" | "json" | "txt" | "md" | "svg")
    )
}

/// Escribe archivos de texto en un tema propio (lo crea si no existe). `manifest.json` debe
/// quedar válido; si no, no se escribe nada.
pub fn save(id: &str, files: &BTreeMap<String, String>, create: bool) -> AppResult<ThemeInfo> {
    let _one = writing();
    let dir = theme_dir(id)?;
    if dir.join(BUNDLED_MARK).is_file() {
        return Err(AppError::Other("Los temas incluidos no se editan: duplícalo primero".into()));
    }
    if create && dir.exists() && id != PREVIEW_ID {
        return Err(AppError::Other(format!("Ya existe un tema con el id «{id}»")));
    }
    if files.len() > MAX_FILES {
        return Err(AppError::Other("Demasiados archivos".into()));
    }
    let mut checked = Vec::new();
    for (rel, text) in files {
        let p = safe_rel(rel).ok_or_else(|| AppError::Other(format!("Ruta no válida: {rel}")))?;
        if !is_text(rel) || text.len() as u64 > MAX_TEXT {
            return Err(AppError::Other(format!("«{rel}» no es un archivo de texto admitido o es demasiado grande")));
        }
        checked.push((p, text));
    }
    // El manifest se valida contra la carpeta tal como quedará.
    let manifest_text = match files.get("manifest.json") {
        Some(t) => t.clone(),
        None => std::fs::read_to_string(dir.join("manifest.json")).map_err(|_| AppError::Other("Falta manifest.json".into()))?,
    };
    let m: Manifest = serde_json::from_str(&manifest_text).map_err(|e| AppError::Other(format!("manifest.json no es válido: {e}")))?;
    if m.id != id && id != PREVIEW_ID {
        return Err(AppError::Other("El «id» del manifest no coincide con el del tema".into()));
    }
    let exists = |rel: &str| files.contains_key(rel) || safe_rel(rel).is_some_and(|p| dir.join(p).is_file());
    let mut probe = m.clone();
    probe.id = if id == PREVIEW_ID { "vista-previa".into() } else { m.id.clone() };
    validate(&probe, None).map_err(AppError::Other)?;
    for rel in [m.styles.as_deref(), m.icons.as_deref(), m.preview.as_deref(), matches!(m.kind, Kind::Player | Kind::App).then(|| m.entry.as_deref().unwrap_or("index.html"))]
        .into_iter()
        .flatten()
    {
        if !exists(rel) {
            return Err(AppError::Other(format!("Falta el archivo «{rel}»")));
        }
    }
    std::fs::create_dir_all(&dir)?;
    for (p, text) in checked {
        let out = dir.join(p);
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent)?;
        }
        write_file(&out, text.as_bytes())?;
    }
    Ok(info(&dir))
}

/// Escribe al lado y cambia el nombre: un corte no deja el archivo vacío o a medias.
fn write_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_file_name(format!(".{}.tmp", path.file_name().unwrap_or_default().to_string_lossy()));
    std::fs::write(&tmp, bytes)?;
    let done = retry(|| std::fs::rename(&tmp, path));
    if done.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    done
}

pub fn delete(id: &str) -> AppResult<()> {
    let _one = writing();
    let dir = theme_dir(id)?;
    if dir.join(BUNDLED_MARK).is_file() {
        return Err(AppError::Other("Los temas incluidos con Muiska no se pueden borrar".into()));
    }
    if dir.is_dir() {
        remove_tree(&dir)?;
    }
    Ok(())
}

/// Borra una carpeta archivo por archivo. En Windows `remove_dir_all` abre las carpetas de
/// forma exclusiva y falla (os error 32) si el WebView u otro proceso tiene un identificador
/// abierto; borrar con DeleteFile/RemoveDirectory sí funciona, con unos reintentos breves.
fn remove_tree(dir: &Path) -> std::io::Result<()> {
    fn go(dir: &Path) -> std::io::Result<()> {
        for e in std::fs::read_dir(dir)?.flatten() {
            let p = e.path();
            if e.file_type()?.is_dir() {
                go(&p)?;
            } else {
                gone(retry(|| std::fs::remove_file(&p)))?;
            }
        }
        gone(retry(|| std::fs::remove_dir(dir)))
    }
    fn gone(r: std::io::Result<()>) -> std::io::Result<()> {
        r.or_else(|e| if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(e) })
    }
    go(dir)
}

/// Unos intentos breves: el WebView o un antivirus pueden tener el archivo abierto un momento.
fn retry(mut f: impl FnMut() -> std::io::Result<()>) -> std::io::Result<()> {
    for i in 0..5 {
        match f() {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => std::thread::sleep(std::time::Duration::from_millis(40 << i)),
            r => return r,
        }
    }
    f()
}

/// Id libre a partir de `base` (`base`, `base-2`, `base-3`…).
fn free_id(base: &str) -> AppResult<String> {
    let root = root()?;
    let mut base: String = base.chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '-' || *c == '_').take(40).collect();
    while base.starts_with(['-', '_']) {
        base.remove(0);
    }
    if base.is_empty() {
        base = "tema".into();
    }
    if !root.join(&base).exists() {
        return Ok(base);
    }
    (2..1000).map(|n| format!("{base}-{n}")).find(|c| !root.join(c).exists()).ok_or_else(|| AppError::Other("No hay un id libre".into()))
}

/// Copia un tema (p. ej. uno incluido) para poder editarlo.
pub fn duplicate(id: &str, name: &str) -> AppResult<ThemeInfo> {
    let _one = writing();
    let src = theme_dir(id)?;
    let new_id = free_id(&format!("{id}-copia"))?;
    // En una carpeta aparte: si algo falla no queda medio tema en la lista.
    let tmp = root()?.join(format!(".import-{new_id}"));
    let _ = remove_tree(&tmp);
    let copied = (|| -> AppResult<()> {
        copy_dir(&src, &tmp)?;
        let _ = std::fs::remove_file(tmp.join(BUNDLED_MARK));
        let path = tmp.join("manifest.json");
        let mut v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path)?).map_err(|e| AppError::Other(e.to_string()))?;
        v["id"] = new_id.clone().into();
        let name = name.trim();
        v["name"] = (if name.is_empty() { format!("{} (copia)", v["name"].as_str().unwrap_or(id)) } else { name.chars().take(60).collect() }).into();
        std::fs::write(&path, serde_json::to_string_pretty(&v).unwrap_or_default())?;
        let dest = root()?.join(&new_id);
        Ok(retry(|| std::fs::rename(&tmp, &dest))?)
    })();
    if copied.is_err() {
        let _ = remove_tree(&tmp);
    }
    copied?;
    Ok(info(&root()?.join(new_id)))
}

fn copy_dir(src: &Path, dest: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dest)?;
    for e in std::fs::read_dir(src)?.flatten() {
        let p = e.path();
        if p.is_dir() {
            copy_dir(&p, &dest.join(e.file_name()))?;
        } else {
            std::fs::copy(&p, dest.join(e.file_name()))?;
        }
    }
    Ok(())
}

// ---------- Paquete .muiska-tema (exportar / importar) ----------

#[derive(Serialize, Deserialize)]
struct Package {
    format: String,
    version: u32,
    id: String,
    /// ruta → `{ "text": … }` o `{ "base64": … }`.
    files: BTreeMap<String, PackageFile>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum PackageFile {
    Text(String),
    Base64(String),
}

pub fn export(id: &str) -> AppResult<(String, String)> {
    let dir = theme_dir(id)?;
    let mut files = BTreeMap::new();
    let mut total = 0u64;
    let mut err = None;
    walk(&dir, &dir, &mut |rel, path| {
        let Ok(bytes) = std::fs::read(path) else { return };
        total += bytes.len() as u64;
        if total > MAX_TOTAL || files.len() >= MAX_FILES {
            err = Some("El tema es demasiado grande para exportarlo");
            return;
        }
        let f = if is_text(rel) {
            match String::from_utf8(bytes) {
                Ok(t) => PackageFile::Text(t),
                Err(e) => PackageFile::Base64(base64::engine::general_purpose::STANDARD.encode(e.into_bytes())),
            }
        } else {
            PackageFile::Base64(base64::engine::general_purpose::STANDARD.encode(bytes))
        };
        files.insert(rel.to_owned(), f);
    })?;
    if let Some(e) = err {
        return Err(AppError::Other(e.into()));
    }
    let pkg = Package { format: "muiska-tema".into(), version: 1, id: id.to_owned(), files };
    Ok((format!("{id}.muiska-tema"), serde_json::to_string(&pkg).map_err(|e| AppError::Other(e.to_string()))?))
}

pub fn import(text: &str) -> AppResult<ThemeInfo> {
    let pkg: Package = serde_json::from_str(text).map_err(|_| AppError::Other("El archivo no es un tema de Muiska (.muiska-tema)".into()))?;
    if pkg.format != "muiska-tema" || pkg.version != 1 {
        return Err(AppError::Other("Formato de tema desconocido".into()));
    }
    if pkg.files.len() > MAX_FILES {
        return Err(AppError::Other("El tema tiene demasiados archivos".into()));
    }
    let mut decoded = Vec::new();
    let mut total = 0u64;
    for (rel, f) in pkg.files {
        let p = safe_rel(&rel).ok_or_else(|| AppError::Other(format!("Ruta no válida en el paquete: {rel}")))?;
        let bytes = match f {
            PackageFile::Text(t) => t.into_bytes(),
            PackageFile::Base64(b) => base64::engine::general_purpose::STANDARD.decode(b).map_err(|_| AppError::Other(format!("«{rel}» está dañado")))?,
        };
        total += bytes.len() as u64;
        if bytes.len() as u64 > MAX_FILE || total > MAX_TOTAL {
            return Err(AppError::Other("El tema es demasiado grande".into()));
        }
        decoded.push((rel, p, bytes));
    }
    let manifest = decoded
        .iter()
        .find(|(rel, ..)| rel == "manifest.json")
        .ok_or_else(|| AppError::Other("Al tema le falta manifest.json".into()))?;
    let mut m: Manifest = serde_json::from_slice(&manifest.2).map_err(|e| AppError::Other(format!("manifest.json no es válido: {e}")))?;
    let _one = writing();
    let id = free_id(if valid_id(&pkg.id) { &pkg.id } else { &m.id })?;
    m.id = id.clone();
    // Se escribe en una carpeta temporal y solo se mueve si el resultado es válido.
    let tmp = root()?.join(format!(".import-{id}"));
    let _ = remove_tree(&tmp);
    let result = (|| -> AppResult<()> {
        for (rel, p, bytes) in &decoded {
            let out = tmp.join(p);
            if let Some(parent) = out.parent() {
                std::fs::create_dir_all(parent)?;
            }
            if rel == "manifest.json" {
                std::fs::write(out, serde_json::to_string_pretty(&m).map_err(|e| AppError::Other(e.to_string()))?)?;
            } else {
                std::fs::write(out, bytes)?;
            }
        }
        validate(&m, Some(&tmp)).map_err(AppError::Other)?;
        let dest = root()?.join(&id);
        Ok(retry(|| std::fs::rename(&tmp, &dest))?)
    })();
    if result.is_err() {
        let _ = remove_tree(&tmp);
    }
    result?;
    Ok(info(&root()?.join(id)))
}

// ---------- Protocolo theme:// ----------

pub fn handle<R: Runtime>(_ctx: UriSchemeContext<'_, R>, req: Request<Vec<u8>>, responder: UriSchemeResponder) {
    tauri::async_runtime::spawn_blocking(move || responder.respond(serve(&req)));
}

fn respond(status: StatusCode, mime: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_SECURITY_POLICY, CSP)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "no-cache")
        .header("Referrer-Policy", "no-referrer")
        .body(body)
        .unwrap()
}

fn serve(req: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let not_found = || respond(StatusCode::NOT_FOUND, "text/plain", b"no encontrado".to_vec());
    if req.method() != tauri::http::Method::GET {
        return respond(StatusCode::METHOD_NOT_ALLOWED, "text/plain", Vec::new());
    }
    let Ok(path) = urlencoding::decode(req.uri().path()) else { return not_found() };
    let path = path.trim_start_matches('/');
    if path == "__api/muiska-api.js" {
        return respond(StatusCode::OK, "text/javascript; charset=utf-8", API_JS.as_bytes().to_vec());
    }
    let Some((id, rel)) = path.split_once('/') else { return not_found() };
    let (Ok(dir), Some(rel_path)) = (theme_dir(id), safe_rel(rel)) else { return not_found() };
    let file = dir.join(rel_path);
    // Defensa extra: tras resolver enlaces, el archivo tiene que seguir dentro de la carpeta.
    let (Ok(real), Ok(real_dir)) = (file.canonicalize(), dir.canonicalize()) else { return not_found() };
    if !real.starts_with(&real_dir) || !real.is_file() {
        return not_found();
    }
    if std::fs::metadata(&real).map(|m| m.len() > MAX_FILE).unwrap_or(true) {
        return not_found();
    }
    let Ok(mut bytes) = std::fs::read(&real) else { return not_found() };
    let mime = mime_of(rel);
    if mime.starts_with("text/html") {
        bytes = inject_api(&bytes);
    }
    respond(StatusCode::OK, mime, bytes)
}

fn mime_of(rel: &str) -> &'static str {
    match rel.rsplit('.').next().map(str::to_ascii_lowercase).as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("json") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("avif") => "image/avif",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("txt" | "md") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Mete `<script src="/__api/muiska-api.js">` al principio del `<head>`: el tema no tiene
/// que incluirlo y `MuiskaAPI` existe antes que cualquier script suyo.
fn inject_api(html: &[u8]) -> Vec<u8> {
    const TAG: &[u8] = b"<script src=\"/__api/muiska-api.js\"></script>";
    let lower = html.to_ascii_lowercase();
    let at = find(&lower, b"<head")
        .and_then(|i| lower[i..].iter().position(|&b| b == b'>').map(|j| i + j + 1))
        .or_else(|| find(&lower, b"<html").and_then(|i| lower[i..].iter().position(|&b| b == b'>').map(|j| i + j + 1)))
        .unwrap_or(0);
    let mut out = Vec::with_capacity(html.len() + TAG.len());
    out.extend_from_slice(&html[..at]);
    out.extend_from_slice(TAG);
    out.extend_from_slice(&html[at..]);
    out
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unsafe_paths() {
        for bad in ["../x", "/etc/passwd", "a/../../b", "C:/x", "a.css:b", ".hidden", "a\\b", ""] {
            assert!(safe_rel(bad).is_none(), "{bad}");
        }
        assert_eq!(safe_rel("img/fondo.png").unwrap(), PathBuf::from("img").join("fondo.png"));
    }

    #[test]
    fn ids() {
        assert!(valid_id("vinilo"));
        assert!(valid_id("mi-tema_2"));
        assert!(!valid_id("Mayus"));
        assert!(!valid_id("_vista-previa"));
        assert!(!valid_id("../x"));
    }

    #[test]
    fn injects_api_in_head() {
        let out = String::from_utf8(inject_api(b"<!doctype html><HTML><Head lang=x><title>t</title>")).unwrap();
        assert!(out.contains("<Head lang=x><script src=\"/__api/muiska-api.js\"></script><title>"));
        let bare = String::from_utf8(inject_api(b"<p>hola</p>")).unwrap();
        assert!(bare.starts_with("<script"));
    }

    #[test]
    fn bundled_themes_are_valid() {
        assert!(BUNDLED.dirs().count() >= 3, "faltan temas incluidos");
        for d in BUNDLED.dirs() {
            let tmp = std::env::temp_dir().join(format!("muiska-theme-test-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&tmp);
            let id = d.path().file_name().unwrap().to_str().unwrap();
            write_dir(&tmp.join(id), d, d.path()).unwrap();
            let m = read_manifest(&tmp.join(id)).unwrap_or_else(|e| panic!("{id}: {e}"));
            assert_eq!(m.id, id);
            let _ = std::fs::remove_dir_all(&tmp);
        }
    }

    #[test]
    fn token_values_cannot_escape() {
        let mut m: Manifest = serde_json::from_str(r#"{"id":"t","name":"T","kind":"css","tokens":{"dark":{"--accent":"red"}}}"#).unwrap();
        assert!(validate(&m, None).is_ok());
        m.tokens.as_mut().unwrap().get_mut("dark").unwrap().insert("--bg".into(), "red; } body { display:none".into());
        assert!(validate(&m, None).is_err());
    }
    /// Ciclo completo sobre una carpeta temporal: incluidos → duplicar → guardar → exportar →
    /// importar → eliminar. (Usa la carpeta global, por eso es una sola prueba.)
    #[test]
    fn full_cycle() {
        let base = std::env::temp_dir().join(format!("muiska-temas-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        init(&base);
        let ids: Vec<_> = list().unwrap().into_iter().map(|t| t.id).collect();
        assert!(ids.contains(&"vinilo".to_string()), "{ids:?}");
        assert!(list().unwrap().iter().all(|t| t.bundled && t.error.is_none()));

        // Los incluidos no se pueden sobrescribir ni borrar desde la app.
        assert!(save("vinilo", &files("vinilo").unwrap(), false).is_err());

        let copy = duplicate("vinilo", "Mi vinilo").unwrap();
        assert_eq!(copy.id, "vinilo-copia");
        assert!(!copy.bundled);
        assert_eq!(copy.manifest.as_ref().unwrap().name, "Mi vinilo");

        let mut f = files(&copy.id).unwrap();
        f.insert("extra.css".into(), "body{color:red}".into());
        save(&copy.id, &f, false).unwrap();
        assert_eq!(read_text(&copy.id, "extra.css").unwrap(), "body{color:red}");

        // Un manifest roto no se guarda (y no se pierde el anterior).
        let mut bad = f.clone();
        bad.insert("manifest.json".into(), "{ nope".into());
        assert!(save(&copy.id, &bad, false).is_err());
        assert!(read_text(&copy.id, "manifest.json").unwrap().contains("vinilo-copia"));

        let (name, pkg) = export(&copy.id).unwrap();
        assert_eq!(name, "vinilo-copia.muiska-tema");
        assert!(!pkg.contains(BUNDLED_MARK));
        let imported = import(&pkg).unwrap();
        assert_eq!(imported.id, "vinilo-copia-2");
        assert!(imported.error.is_none(), "{:?}", imported.error);
        assert!(root().unwrap().join("vinilo-copia-2/fonts/jetbrains-mono.woff2").is_file());

        // Los temas de `temas-extra/` no vienen con la app, pero sus paquetes se importan tal cual
        // y están al día con su carpeta.
        let extra = Path::new(env!("CARGO_MANIFEST_DIR")).join("../temas-extra");
        for id in ["cristal", "holo"] {
            assert!(BUNDLED.get_dir(id).is_none(), "{id} no debe ir incluido");
            let pkg = std::fs::read_to_string(extra.join(format!("{id}.muiska-tema"))).unwrap();
            let t = import(&pkg).unwrap();
            assert_eq!((t.id.as_str(), t.bundled, t.error.as_deref()), (id, false, None));
            for rel in ["manifest.json", "base.css", "icons.svg", "preview.svg"] {
                let src = std::fs::read_to_string(extra.join(id).join(rel)).unwrap().replace("\r\n", "\n");
                if rel == "manifest.json" {
                    let json = |s: &str| serde_json::from_str::<serde_json::Value>(s).unwrap();
                    assert_eq!(json(&read_text(id, rel).unwrap()), json(&src));
                } else {
                    assert_eq!(read_text(id, rel).unwrap(), src, "{id}/{rel}: ejecuta scripts/pack-theme.mjs");
                }
            }
            delete(id).unwrap();
        }

        // Paquetes maliciosos: rutas que escapan y paquetes que no son temas.
        let evil = r#"{"format":"muiska-tema","version":1,"id":"x","files":{"../fuera.txt":{"text":"a"},"manifest.json":{"text":"{}"}}}"#;
        assert!(import(evil).is_err());
        assert!(!base.join("fuera.txt").exists());
        assert!(import("hola").is_err());

        delete(&imported.id).unwrap();
        delete(&copy.id).unwrap();
        assert!(delete("vinilo").is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

}
