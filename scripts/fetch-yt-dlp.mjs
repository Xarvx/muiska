#!/usr/bin/env node
// Descarga yt-dlp (release oficial de GitHub) como sidecar de Tauri y verifica
// su SHA-256 contra el archivo SHA2-256SUMS publicado en el mismo release.
//
//   node scripts/fetch-yt-dlp.mjs            → binario para el host actual
//   node scripts/fetch-yt-dlp.mjs <triple>   → p. ej. x86_64-unknown-linux-gnu
//
// En Windows se usa la variante "onedir" (yt-dlp_win.zip): el .exe de un solo archivo
// se descomprime en cada arranque y tarda ~25 s; la carpeta arranca en ~1 s.
//   Windows → src-tauri/binaries/yt-dlp-dir/yt-dlp.exe (+ _internal/)  (recurso de Tauri, ver tauri.windows.conf.json)
//   resto   → src-tauri/binaries/yt-dlp-<triple>
// Todo ignorado por git.
import { createHash } from "node:crypto";
import { execFileSync, execSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RELEASE = "https://github.com/yt-dlp/yt-dlp/releases/latest/download";

// Nombre del asset de yt-dlp para cada target de Rust.
const ASSETS = {
  "x86_64-pc-windows-msvc": "yt-dlp_win.zip",
  "x86_64-pc-windows-gnu": "yt-dlp_win.zip",
  "aarch64-pc-windows-msvc": "yt-dlp_win_arm64.zip",
  "x86_64-unknown-linux-gnu": "yt-dlp_linux",
  "aarch64-unknown-linux-gnu": "yt-dlp_linux_aarch64",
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
  const zip = join(binDir, `${asset}`);
  writeFileSync(zip, bin);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  // bsdtar de Windows 10+ sabe leer zip. Ruta explícita: el `tar` de Git Bash (GNU)
  // interpreta "X:" como un host remoto.
  const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  execFileSync(tar, ["-xf", zip, "-C", dir], { stdio: "inherit" });
  rmSync(zip, { force: true });
  // Una instalación antigua de un solo archivo se elimina: es la lenta.
  rmSync(join(binDir, `yt-dlp-${triple}.exe`), { force: true });
  console.log(`OK ${(bin.length / 1048576).toFixed(1)} MiB · sha256 ${actual.slice(0, 16)}… → ${dir}`);
} else {
  const out = join(binDir, `yt-dlp-${triple}`);
  writeFileSync(out, bin);
  chmodSync(out, 0o755);
  console.log(`OK ${(bin.length / 1048576).toFixed(1)} MiB · sha256 ${actual.slice(0, 16)}… → ${out}`);
}
