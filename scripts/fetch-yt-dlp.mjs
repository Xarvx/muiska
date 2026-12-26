#!/usr/bin/env node
// Descarga yt-dlp (release oficial de GitHub) como sidecar de Tauri y verifica
// su SHA-256 contra el archivo SHA2-256SUMS publicado en el mismo release.
//
//   node scripts/fetch-yt-dlp.mjs            → binario para el host actual
//   node scripts/fetch-yt-dlp.mjs <triple>   → p. ej. x86_64-unknown-linux-gnu
//
// Se usa la variante "onedir" (yt-dlp_win.zip, yt-dlp_linux.zip): la de un solo archivo se
// descomprime en cada arranque (~25 s en Windows, 1-2 s en Linux); la carpeta arranca en ~1 s.
//   Windows → src-tauri/binaries/yt-dlp-dir/yt-dlp.exe + _internal/  (recurso, ver tauri.windows.conf.json)
//   Linux   → src-tauri/binaries/yt-dlp-dir/yt-dlp + _internal/  (recurso: como sidecar acabaría en
//             /usr/bin/yt-dlp, que es del paquete yt-dlp de la distribución, y chocarían)
//   macOS   → src-tauri/binaries/yt-dlp-<triple>
// Todo ignorado por git.
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const RELEASE = "https://github.com/yt-dlp/yt-dlp/releases/latest/download";

// Nombre del asset de yt-dlp para cada target de Rust.
const ASSETS = {
  "x86_64-pc-windows-msvc": "yt-dlp_win.zip",
  "x86_64-pc-windows-gnu": "yt-dlp_win.zip",
  "aarch64-pc-windows-msvc": "yt-dlp_win_arm64.zip",
  "x86_64-unknown-linux-gnu": "yt-dlp_linux.zip",
  "aarch64-unknown-linux-gnu": "yt-dlp_linux_aarch64.zip",
  "x86_64-apple-darwin": "yt-dlp_macos",
  "aarch64-apple-darwin": "yt-dlp_macos",
};

const triple =
  process.argv[2] ??
  execSync("rustc -vV", { encoding: "utf8" })
    .split("\n")
    .find((l) => l.startsWith("host:"))
    ?.slice(5)
    .trim();

const asset = ASSETS[triple];
if (!asset) {
  console.error(`Target sin binario de yt-dlp conocido: ${triple}`);
  process.exit(1);
}

async function get(url) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Descomprime un zip normal (ni cifrado ni zip64) sin programas externos. */
function unzip(buf, dir) {
  const end = buf.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
  if (end < 0) throw new Error("El archivo descargado no es un zip");
  let at = buf.readUInt32LE(end + 16);
  for (let left = buf.readUInt16LE(end + 10); left > 0; left--) {
    const [method, size] = [buf.readUInt16LE(at + 10), buf.readUInt32LE(at + 20)];
    const [nameLen, extraLen, noteLen] = [28, 30, 32].map((o) => buf.readUInt16LE(at + o));
    const mode = buf.readUInt16LE(at + 40) & 0o777;
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLen);
    at += 46 + nameLen + extraLen + noteLen;
    if (name.endsWith("/")) continue;
    const out = resolve(dir, name);
    if (!out.startsWith(resolve(dir) + sep)) throw new Error(`Ruta no válida en el zip: ${name}`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, method === 8 ? inflateRawSync(data) : data, { mode: mode || 0o644 });
  }
}

const sums = (await get(`${RELEASE}/SHA2-256SUMS`)).toString("utf8");
const expected = sums
  .split("\n")
  .map((l) => l.trim().split(/\s+/))
  .find(([, name]) => name === asset)?.[0];
if (!expected) throw new Error(`SHA2-256SUMS no lista ${asset}`);

console.log(`Descargando ${asset} para ${triple}…`);
const bin = await get(`${RELEASE}/${asset}`);
const actual = createHash("sha256").update(bin).digest("hex");
if (actual !== expected) {
  throw new Error(`SHA-256 no coincide para ${asset}\n  esperado ${expected}\n  obtenido ${actual}`);
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const binDir = join(root, "src-tauri", "binaries");
mkdirSync(binDir, { recursive: true });

if (asset.endsWith(".zip")) {
  const dir = join(binDir, "yt-dlp-dir");
  rmSync(dir, { recursive: true, force: true });
  unzip(bin, dir);
  // Fuera de Windows el programa se llama como el paquete (`yt-dlp_linux`); la app busca `yt-dlp`.
  const program = join(dir, asset.slice(0, -4));
  if (existsSync(program)) renameSync(program, join(dir, "yt-dlp"));
  // Una instalación antigua de un solo archivo se elimina: es la lenta.
  rmSync(join(binDir, `yt-dlp-${triple}.exe`), { force: true });
  console.log(`OK ${(bin.length / 1048576).toFixed(1)} MiB · sha256 ${actual.slice(0, 16)}… → ${dir}`);
} else {
  const out = join(binDir, `yt-dlp-${triple}`);
  writeFileSync(out, bin);
  chmodSync(out, 0o755);
  console.log(`OK ${(bin.length / 1048576).toFixed(1)} MiB · sha256 ${actual.slice(0, 16)}… → ${out}`);
}
