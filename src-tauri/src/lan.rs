//! Vinculación por red local: descubrir otros Muiska, vincularlos con un código y pasarles
//! mensajes (órdenes de control y estado de reproducción).
//!
//! - Descubrimiento: anuncio UDP por broadcast cada pocos segundos en `DISCOVERY_PORT`.
//! - Control: TCP en `CONTROL_PORT` (o el siguiente libre), una línea JSON por mensaje.
//! - Vinculación: quien recibe muestra un código de 4 cifras durante 2 minutos; quien se
//!   conecta lo envía y recibe un token. Desde entonces se saludan con ese token.
//!
//! Rust no interpreta las órdenes: las reenvía a la interfaz (evento `lan-message`), que es
//! quien maneja el reproductor. Así el protocolo puede crecer sin tocar este módulo.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::sync::mpsc;

use crate::error::{AppError, AppResult};

pub const DISCOVERY_PORT: u16 = 47820;
pub const CONTROL_PORT: u16 = 47821;
const ANNOUNCE_EVERY: Duration = Duration::from_secs(3);
/// Sin anuncios durante este tiempo, el equipo se da por desconectado.
const STALE_AFTER: Duration = Duration::from_secs(10);
const CODE_TTL: Duration = Duration::from_secs(120);
const MAX_LINE: usize = 512 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Peer {
    pub id: String,
    pub name: String,
    pub token: String,
    /// Última dirección conocida (ip:puerto de control).
    pub addr: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Saved {
    id: String,
    name: String,
    enabled: bool,
    peers: Vec<Peer>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    pub platform: String,
    pub addr: Option<String>,
    pub online: bool,
    pub paired: bool,
    pub connected: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub enabled: bool,
    pub id: String,
    pub name: String,
    pub port: Option<u16>,
    pub ips: Vec<String>,
    pub code: Option<String>,
}

struct Seen {
    name: String,
    platform: String,
    addr: SocketAddr,
    at: Instant,
}

#[derive(Default)]
struct Inner {
    saved: Saved,
    seen: HashMap<String, Seen>,
    links: HashMap<String, mpsc::UnboundedSender<String>>,
    code: Option<(String, Instant)>,
    port: Option<u16>,
    /// Se incrementa al apagar: las tareas de una sesión anterior terminan solas.
    epoch: u64,
}

#[derive(Clone)]
pub struct Lan {
    inner: Arc<Mutex<Inner>>,
    file: PathBuf,
}

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    if getrandom::fill(&mut buf).is_err() {
        // Muy improbable; algo único por proceso y momento es suficiente como reserva.
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
        buf = sha2_bytes(&format!("{t}{:p}", &buf));
    }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

fn sha2_bytes(s: &str) -> Vec<u8> {
    use sha2::Digest;
    sha2::Sha256::digest(s.as_bytes()).to_vec()
}

fn platform() -> &'static str {
    if cfg!(target_os = "android") {
        "android"
    } else if cfg!(windows) {
        "windows"
    } else {
        "linux"
    }
}

fn default_name() -> String {
    if cfg!(target_os = "android") {
        return "Teléfono Android".into();
    }
    std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_else(|_| "Ordenador".into())
}

/// Redes IPv4 de este equipo: (ip, dirección de broadcast). Sin loopback ni enlace local
/// (169.254.x: adaptadores sin red) ni VPN punto a punto (Tailscale, etc.).
fn interfaces() -> Vec<(Ipv4Addr, Ipv4Addr)> {
    let mut out = Vec::new();
    for i in if_addrs::get_if_addrs().unwrap_or_default() {
        let if_addrs::IfAddr::V4(a) = i.addr else { continue };
        if a.ip.is_loopback() || a.ip.is_link_local() || i.is_p2p || a.prefixlen >= 31 {
            continue;
        }
        let bcast = a.broadcast.unwrap_or_else(|| Ipv4Addr::from(u32::from(a.ip) | !u32::from(a.netmask)));
        out.push((a.ip, bcast));
    }
    // Primero las redes domésticas (192.168/10/172.16): son las que importan aquí.
    out.sort_by_key(|(ip, _)| !ip.is_private());
    out.dedup();
    out
}

fn local_ips() -> Vec<String> {
    interfaces().into_iter().map(|(ip, _)| ip.to_string()).collect()
}

impl Lan {
    pub fn load(dir: &std::path::Path) -> Self {
        let file = dir.join("lan.json");
        let mut saved: Saved = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        if saved.id.is_empty() {
            saved.id = random_hex(8);
        }
        if saved.name.trim().is_empty() {
            saved.name = default_name();
        }
        let lan = Self { inner: Arc::new(Mutex::new(Inner { saved, ..Default::default() })), file };
        lan.save();
        lan
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn save(&self) {
        let s = self.lock().saved.clone();
        if let Ok(b) = serde_json::to_vec_pretty(&s) {
            let _ = std::fs::write(&self.file, b);
        }
    }

    pub fn enabled(&self) -> bool {
        self.lock().saved.enabled
    }

    pub fn status(&self) -> Status {
        let mut i = self.lock();
        if i.code.as_ref().is_some_and(|(_, at)| at.elapsed() > CODE_TTL) {
            i.code = None;
        }
        Status {
            enabled: i.saved.enabled,
            id: i.saved.id.clone(),
            name: i.saved.name.clone(),
            port: i.port,
            ips: local_ips(),
            code: i.code.as_ref().map(|(c, _)| c.clone()),
        }
    }

    pub fn set_name(&self, name: &str) {
        let n = name.trim();
        if n.is_empty() {
            return;
        }
        self.lock().saved.name = n.chars().take(40).collect();
        self.save();
    }

    pub fn devices(&self) -> Vec<Device> {
        let i = self.lock();
        let mut out: Vec<Device> = Vec::new();
        for p in &i.saved.peers {
            let seen = i.seen.get(&p.id).filter(|s| s.at.elapsed() < STALE_AFTER);
            out.push(Device {
                id: p.id.clone(),
                name: seen.map(|s| s.name.clone()).unwrap_or_else(|| p.name.clone()),
                platform: seen.map(|s| s.platform.clone()).unwrap_or_default(),
                addr: seen.map(|s| s.addr.to_string()).or_else(|| p.addr.clone()),
                online: seen.is_some() || i.links.contains_key(&p.id),
                paired: true,
                connected: i.links.contains_key(&p.id),
            });
        }
        for (id, s) in &i.seen {
            if s.at.elapsed() >= STALE_AFTER || out.iter().any(|d| &d.id == id) {
                continue;
            }
            out.push(Device {
                id: id.clone(),
                name: s.name.clone(),
                platform: s.platform.clone(),
                addr: Some(s.addr.to_string()),
                online: true,
                paired: false,
                connected: false,
            });
        }
        out
    }

    /// Código para que otro equipo se vincule con este (válido 2 minutos).
    pub fn start_pairing(&self) -> String {
        let n = u16::from_str_radix(&random_hex(2), 16).unwrap_or(4321) % 9000 + 1000;
        let code = n.to_string();
        self.lock().code = Some((code.clone(), Instant::now()));
        code
    }

    pub fn forget(&self, id: &str) {
        {
            let mut i = self.lock();
            i.saved.peers.retain(|p| p.id != id);
            i.links.remove(id);
        }
        self.save();
    }

    pub fn send(&self, id: &str, msg: &Value) -> AppResult<()> {
        let line = msg.to_string();
        let i = self.lock();
        let tx = i.links.get(id).ok_or_else(|| AppError::Other("Ese dispositivo no está conectado".into()))?;
        tx.send(line).map_err(|_| AppError::Other("La conexión se cerró".into()))
    }

    /// Enciende o apaga el servicio (descubrimiento + servidor).
    pub async fn set_enabled(&self, app: &AppHandle, on: bool) -> AppResult<()> {
        let epoch = {
            let mut i = self.lock();
            i.saved.enabled = on;
            i.epoch += 1;
            i.links.clear();
            i.seen.clear();
            i.port = None;
            i.epoch
        };
        self.save();
        #[cfg(target_os = "android")]
        if let Err(e) = crate::native::call::<Value>("lanLock", json!({ "on": on })).await {
            eprintln!("[lan] bloqueo de multicast: {e}");
        }
        if on {
            self.start(app.clone(), epoch).await?;
        }
        let _ = app.emit("lan-devices", ());
        Ok(())
    }

    fn alive(&self, epoch: u64) -> bool {
        let i = self.lock();
        i.epoch == epoch && i.saved.enabled
    }

    async fn start(&self, app: AppHandle, epoch: u64) -> AppResult<()> {
        // Servidor de control: el primer puerto libre de una pequeña franja.
        let mut listener = None;
        for p in CONTROL_PORT..CONTROL_PORT + 6 {
            if let Ok(l) = TcpListener::bind((Ipv4Addr::UNSPECIFIED, p)).await {
                listener = Some((l, p));
                break;
            }
        }
        let (listener, port) = listener.ok_or_else(|| AppError::Other("No hay un puerto libre para la red local".into()))?;
        self.lock().port = Some(port);

        let me = self.clone();
        let app2 = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                let accepted = tokio::select! {
                    a = listener.accept() => a,
                    _ = tokio::time::sleep(Duration::from_secs(2)) => {
                        if !me.alive(epoch) { break; }
                        continue;
                    }
                };
                if !me.alive(epoch) {
                    break;
                }
                if let Ok((sock, _)) = accepted {
                    let me = me.clone();
                    let app = app2.clone();
                    tauri::async_runtime::spawn(async move { me.serve(app, sock, epoch).await });
                }
            }
        });

        // Descubrimiento.
        let udp = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, DISCOVERY_PORT))
            .or_else(|_| std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)))
            .map_err(|e| AppError::Other(format!("Red local: {e}")))?;
        udp.set_broadcast(true).ok();
        udp.set_nonblocking(true).ok();
        let udp = Arc::new(UdpSocket::from_std(udp).map_err(|e| AppError::Other(e.to_string()))?);

        let me = self.clone();
        let tx_sock = udp.clone();
        tauri::async_runtime::spawn(async move {
            while me.alive(epoch) {
                let (id, name) = {
                    let i = me.lock();
                    (i.saved.id.clone(), i.saved.name.clone())
                };
                let msg = json!({ "muiska": 1, "id": id, "name": name, "platform": platform(), "port": port }).to_string();
                // Por cada red (con varias interfaces, 255.255.255.255 solo sale por una).
                let mut targets: Vec<Ipv4Addr> = interfaces().into_iter().map(|(_, b)| b).collect();
                targets.push(Ipv4Addr::BROADCAST);
                targets.dedup();
                for t in targets {
                    let _ = tx_sock.send_to(msg.as_bytes(), (t, DISCOVERY_PORT)).await;
                }
                tokio::time::sleep(ANNOUNCE_EVERY).await;
            }
        });

        let me = self.clone();
        tauri::async_runtime::spawn(async move {
            let udp_reply = udp.clone();
            let mut buf = vec![0u8; 2048];
            while me.alive(epoch) {
                let got = tokio::time::timeout(Duration::from_secs(2), udp.recv_from(&mut buf)).await;
                let Ok(Ok((n, from))) = got else { continue };
                let Ok(v) = serde_json::from_slice::<Value>(&buf[..n]) else { continue };
                if v["muiska"].as_i64() != Some(1) {
                    continue;
                }
                let (Some(id), Some(name), Some(port)) = (v["id"].as_str(), v["name"].as_str(), v["port"].as_u64()) else { continue };
                let changed = {
                    let mut i = me.lock();
                    if id == i.saved.id {
                        continue;
                    }
                    let addr = SocketAddr::new(from.ip(), port as u16);
                    let fresh = i.seen.get(id).is_none_or(|s| s.at.elapsed() >= STALE_AFTER || s.name != name || s.addr != addr);
                    i.seen.insert(id.to_owned(), Seen { name: name.to_owned(), platform: v["platform"].as_str().unwrap_or("").to_owned(), addr, at: Instant::now() });
                    if let Some(p) = i.saved.peers.iter_mut().find(|p| p.id == id) {
                        p.addr = Some(addr.to_string());
                    }
                    fresh
                };
                // Respuesta directa (unicast) a cada anuncio: basta con que uno de los dos reciba
                // broadcast para que ambos se vean (Android a veces los filtra).
                if v["r"].as_i64() != Some(1) {
                    let (my_id, my_name) = {
                        let i = me.lock();
                        (i.saved.id.clone(), i.saved.name.clone())
                    };
                    let reply = json!({ "muiska": 1, "r": 1, "id": my_id, "name": my_name, "platform": platform(), "port": me.lock().port.unwrap_or(CONTROL_PORT) }).to_string();
                    let _ = udp_reply.send_to(reply.as_bytes(), SocketAddr::new(from.ip(), DISCOVERY_PORT)).await;
                }
                if changed {
                    let _ = app.emit("lan-devices", ());
                }
            }
        });
        Ok(())
    }

    /// Conexión entrante: saludo con token o vinculación con código.
    async fn serve(&self, app: AppHandle, sock: TcpStream, epoch: u64) {
        let (r, mut w) = sock.into_split();
        let mut lines = BufReader::new(r).lines();
        let Ok(Ok(Some(first))) = tokio::time::timeout(Duration::from_secs(10), lines.next_line()).await else { return };
        let Ok(v) = serde_json::from_str::<Value>(&first) else { return };
        let peer_id = v["id"].as_str().unwrap_or_default().to_owned();
        let peer_name = v["name"].as_str().unwrap_or("Dispositivo").to_owned();
        let (my_id, my_name) = {
            let i = self.lock();
            (i.saved.id.clone(), i.saved.name.clone())
        };
        let ok = match v["type"].as_str() {
            Some("hello") => {
                let token = v["token"].as_str().unwrap_or_default();
                self.lock().saved.peers.iter().any(|p| p.id == peer_id && !token.is_empty() && p.token == token)
            }
            Some("pair") => {
                let code = v["code"].as_str().unwrap_or_default();
                let valid = {
                    let mut i = self.lock();
                    let valid = i.code.as_ref().is_some_and(|(c, at)| c == code && at.elapsed() < CODE_TTL);
                    if valid {
                        i.code = None;
                    }
                    valid
                };
                if valid {
                    let token = random_hex(24);
                    {
                        let mut i = self.lock();
                        i.saved.peers.retain(|p| p.id != peer_id);
                        i.saved.peers.push(Peer { id: peer_id.clone(), name: peer_name.clone(), token: token.clone(), addr: None });
                    }
                    self.save();
                    let reply = json!({ "type": "pairOk", "id": my_id, "name": my_name, "token": token }).to_string() + "\n";
                    if w.write_all(reply.as_bytes()).await.is_err() {
                        return;
                    }
                    let _ = app.emit("lan-paired", json!({ "id": peer_id, "name": peer_name }));
                    true
                } else {
                    let _ = w.write_all(b"{\"type\":\"pairFail\"}\n").await;
                    false
                }
            }
            _ => false,
        };
        if !ok || peer_id.is_empty() {
            let _ = w.write_all(b"{\"type\":\"denied\"}\n").await;
            return;
        }
        if v["type"] == "hello" {
            let reply = json!({ "type": "welcome", "id": my_id, "name": my_name }).to_string() + "\n";
            if w.write_all(reply.as_bytes()).await.is_err() {
                return;
            }
        }
        self.run_link(app, peer_id, lines, w, epoch).await;
    }

    /// Bucle de una conexión ya autenticada (en ambos sentidos).
    async fn run_link(
        &self,
        app: AppHandle,
        peer: String,
        mut lines: tokio::io::Lines<BufReader<tokio::net::tcp::OwnedReadHalf>>,
        mut w: tokio::net::tcp::OwnedWriteHalf,
        epoch: u64,
    ) {
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        self.lock().links.insert(peer.clone(), tx.clone());
        let _ = app.emit("lan-devices", ());
        let writer = tauri::async_runtime::spawn(async move {
            while let Some(line) = rx.recv().await {
                if w.write_all(line.as_bytes()).await.is_err() || w.write_all(b"\n").await.is_err() {
                    break;
                }
            }
        });
        loop {
            let next = tokio::time::timeout(Duration::from_secs(45), lines.next_line()).await;
            if !self.alive(epoch) {
                break;
            }
            match next {
                Ok(Ok(Some(line))) if line.len() <= MAX_LINE => {
                    if line == "ping" {
                        continue;
                    }
                    if let Ok(msg) = serde_json::from_str::<Value>(&line) {
                        let _ = app.emit("lan-message", json!({ "from": peer, "msg": msg }));
                    }
                }
                Ok(Ok(Some(_))) => continue,
                Err(_) => {
                    // Silencio largo: se comprueba que el otro lado sigue ahí.
                    if tx.send("ping".into()).is_err() {
                        break;
                    }
                }
                _ => break,
            }
        }
        writer.abort();
        {
            let mut i = self.lock();
            if i.links.get(&peer).is_some_and(|t| t.same_channel(&tx)) {
                i.links.remove(&peer);
            }
        }
        let _ = app.emit("lan-devices", ());
    }

    fn addr_of(&self, id: &str) -> Option<String> {
        let i = self.lock();
        i.seen
            .get(id)
            .filter(|s| s.at.elapsed() < STALE_AFTER)
            .map(|s| s.addr.to_string())
            .or_else(|| i.saved.peers.iter().find(|p| p.id == id).and_then(|p| p.addr.clone()))
    }

    async fn dial(addr: &str) -> AppResult<TcpStream> {
        let addr = normalize_addr(addr)?;
        tokio::time::timeout(Duration::from_secs(5), TcpStream::connect(addr))
            .await
            .map_err(|_| AppError::Other("El dispositivo no responde".into()))?
            .map_err(|e| AppError::Other(format!("No se pudo conectar: {e}")))
    }

    /// Vincula con el equipo en `addr` usando el código que muestra.
    pub async fn pair(&self, app: &AppHandle, addr: &str, code: &str) -> AppResult<Peer> {
        let sock = Self::dial(addr).await?;
        let (r, mut w) = sock.into_split();
        let (my_id, my_name, epoch) = {
            let i = self.lock();
            (i.saved.id.clone(), i.saved.name.clone(), i.epoch)
        };
        let hello = json!({ "type": "pair", "id": my_id, "name": my_name, "code": code.trim() }).to_string() + "\n";
        w.write_all(hello.as_bytes()).await.map_err(|e| AppError::Other(e.to_string()))?;
        let mut lines = BufReader::new(r).lines();
        let reply = tokio::time::timeout(Duration::from_secs(10), lines.next_line())
            .await
            .map_err(|_| AppError::Other("Sin respuesta".into()))?
            .map_err(|e| AppError::Other(e.to_string()))?
            .ok_or_else(|| AppError::Other("Conexión cerrada".into()))?;
        let v: Value = serde_json::from_str(&reply).map_err(|e| AppError::Other(e.to_string()))?;
        if v["type"] != "pairOk" {
            return Err(AppError::Other("Código incorrecto o caducado".into()));
        }
        let peer = Peer {
            id: v["id"].as_str().unwrap_or_default().to_owned(),
            name: v["name"].as_str().unwrap_or("Dispositivo").to_owned(),
            token: v["token"].as_str().unwrap_or_default().to_owned(),
            addr: Some(normalize_addr(addr)?.to_string()),
        };
        {
            let mut i = self.lock();
            i.saved.peers.retain(|p| p.id != peer.id);
            i.saved.peers.push(peer.clone());
        }
        self.save();
        let me = self.clone();
        let app2 = app.clone();
        let id = peer.id.clone();
        tauri::async_runtime::spawn(async move { me.run_link(app2, id, lines, w, epoch).await });
        Ok(peer)
    }

    /// Abre (si no lo está) la conexión con un equipo ya vinculado.
    pub async fn connect(&self, app: &AppHandle, id: &str) -> AppResult<()> {
        if self.lock().links.contains_key(id) {
            return Ok(());
        }
        let (token, my_id, my_name, epoch) = {
            let i = self.lock();
            let p = i.saved.peers.iter().find(|p| p.id == id).ok_or_else(|| AppError::Other("Ese dispositivo no está vinculado".into()))?;
            (p.token.clone(), i.saved.id.clone(), i.saved.name.clone(), i.epoch)
        };
        let addr = self.addr_of(id).ok_or_else(|| AppError::Other("No se encuentra el dispositivo en la red".into()))?;
        let sock = Self::dial(&addr).await?;
        let (r, mut w) = sock.into_split();
        let hello = json!({ "type": "hello", "id": my_id, "name": my_name, "token": token }).to_string() + "\n";
        w.write_all(hello.as_bytes()).await.map_err(|e| AppError::Other(e.to_string()))?;
        let mut lines = BufReader::new(r).lines();
        let reply = tokio::time::timeout(Duration::from_secs(8), lines.next_line())
            .await
            .map_err(|_| AppError::Other("Sin respuesta".into()))?
            .map_err(|e| AppError::Other(e.to_string()))?
            .ok_or_else(|| AppError::Other("Conexión cerrada".into()))?;
        let v: Value = serde_json::from_str(&reply).unwrap_or(Value::Null);
        if v["type"] != "welcome" {
            return Err(AppError::Other("El otro equipo ya no reconoce esta vinculación; vuelve a vincularlos".into()));
        }
        let me = self.clone();
        let app2 = app.clone();
        let link_id = id.to_owned();
        tauri::async_runtime::spawn(async move { me.run_link(app2, link_id, lines, w, epoch).await });
        // Hasta que el enlace quede registrado.
        let me = self.clone();
        let id = v["id"].as_str().unwrap_or_default().to_owned();
        for _ in 0..20 {
            if me.lock().links.contains_key(&id) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        Ok(())
    }
}

/// «192.168.1.5» → 192.168.1.5:47821; acepta también «ip:puerto».
fn normalize_addr(addr: &str) -> AppResult<SocketAddr> {
    let a = addr.trim();
    if let Ok(s) = a.parse::<SocketAddr>() {
        return Ok(s);
    }
    a.parse::<IpAddr>()
        .map(|ip| SocketAddr::new(ip, CONTROL_PORT))
        .map_err(|_| AppError::Other("Dirección no válida (ej. 192.168.1.20)".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addr_forms() {
        assert_eq!(normalize_addr("192.168.1.5").unwrap().port(), CONTROL_PORT);
        assert_eq!(normalize_addr("10.0.0.2:5000").unwrap().port(), 5000);
        assert!(normalize_addr("hola").is_err());
    }

    #[test]
    fn interfaces_skip_link_local() {
        let ifs = interfaces();
        println!("{ifs:?}");
        assert!(ifs.iter().all(|(ip, _)| !ip.is_loopback() && !ip.is_link_local()));
    }

    #[test]
    fn random_is_hex_and_varies() {
        let a = random_hex(8);
        assert_eq!(a.len(), 16);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, random_hex(8));
    }
}
