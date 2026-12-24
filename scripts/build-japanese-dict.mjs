// Genera src-tauri/data/japanese.dict.br, el diccionario que usa romanize.rs para leer kanji.
//
//   npm pack mecab-ipadic-seed   (IPADIC 2.7.0 en CSV y UTF-8; licencia en src-tauri/data/IPADIC-LICENSE.txt)
//   node scripts/build-japanese-dict.mjs <carpeta lib/dict del paquete>
//
// Solo se guarda lo necesario para segmentar y leer: superficie, id de contexto, coste y lectura.
import { readFileSync, readdirSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";

const dir = process.argv[2];
if (!dir) throw new Error("Falta la carpeta con los CSV de IPADIC");
const utf8 = new TextDecoder("utf-8", { fatal: true });
const text = (f) => utf8.decode(readFileSync(join(dir, f)));
const utf = new TextEncoder();

const toKata = (s) => [...s].map((c) => (c >= "ぁ" && c <= "ゖ" ? String.fromCharCode(c.charCodeAt(0) + 0x60) : c)).join("");
const isKata = (s) => /^[ァ-ヺー]+$/.test(s);

// ---------- Entradas ----------
const best = new Map(); // superficie + contexto → la lectura más barata
let ids = 0;
for (const f of readdirSync(dir).filter((f) => f.endsWith(".csv")).sort()) {
  for (const line of text(f).split("\n")) {
    if (!line.trim()) continue;
    const c = line.split(",");
    const [surface, left, right, cost] = [c[0], +c[1], +c[2], +c[3]];
    if (left !== right) throw new Error(`contextos distintos: ${line}`);
    ids = Math.max(ids, left + 1);
    // Las partículas は/へ/を se leen «wa/e/o»: para ellas vale la pronunciación.
    const particle = c[4] === "助詞";
    let reading = (particle ? c[12] : c[11]) ?? "";
    if (!isKata(reading)) reading = "";
    if (utf.encode(surface).length > 255 || reading.length > 254) continue;
    const key = `${surface}\t${left}`;
    const old = best.get(key);
    if (!old || cost < old.cost) best.set(key, { surface, id: left, cost, reading });
  }
}
const cmp = (a, b) => Buffer.compare(a.bytes, b.bytes) || a.id - b.id;
const entries = [...best.values()].map((e) => ({ ...e, bytes: Buffer.from(e.surface) })).sort(cmp);

// ---------- Clases por contexto (para juntar terminaciones a su verbo) ----------
const CLASS = { other: 0, verb: 1, aux: 2, conn: 3, dependent: 4, suffix: 5, prefix: 6, noun: 7 };
const classes = Buffer.alloc(ids);
for (const line of text("right-id.def").split("\n")) {
  const m = /^(\d+) (.*)$/.exec(line.trim());
  if (!m || +m[1] >= ids) continue;
  const [p, q] = m[2].split(",");
  classes[+m[1]] =
    CLASS[
      p === "助動詞" ? "aux"
      : p === "助詞" && q === "接続助詞" ? "conn"
      : (p === "動詞" || p === "形容詞") && q !== "自立" ? "dependent"
      : p === "動詞" || p === "形容詞" ? "verb"
      : p === "接頭詞" ? "prefix"
      : p === "名詞" && q === "接尾" ? "suffix"
      : p === "名詞" ? "noun"
      : "other"
    ];
}

// ---------- Matriz de conexión ----------
const matrixLines = text("matrix.def").split("\n");
const [rows, cols] = matrixLines[0].split(" ").map(Number);
if (rows !== cols || rows < ids) throw new Error("matriz inesperada");
const matrix = new Int16Array(rows * cols);
for (const l of matrixLines.slice(1)) {
  const [r, c, v] = l.split(" ").map(Number);
  if (l.trim()) matrix[r * cols + c] = v;
}
const unk = {};
for (const line of text("unk.def").split("\n")) {
  const c = line.split(",");
  if (c.length > 4 && (!unk[c[0]] || +c[3] < unk[c[0]][1])) unk[c[0]] = [+c[1], +c[3]];
}

// ---------- Escritura: columnas separadas, que comprimen mucho mejor ----------
const n = entries.length;
const shared = Buffer.alloc(n), rest = Buffer.alloc(n), idCol = Buffer.alloc(n * 2), costCol = Buffer.alloc(n * 2), readLen = Buffer.alloc(n);
const surf = [], read = [];
let prev = Buffer.alloc(0);
entries.forEach((e, i) => {
  let k = 0;
  while (k < prev.length && k < e.bytes.length && prev[k] === e.bytes[k]) k++;
  shared[i] = k;
  rest[i] = e.bytes.length - k;
  surf.push(e.bytes.subarray(k));
  prev = e.bytes;
  // Bytes altos y bajos por separado.
  idCol[i] = e.id & 255; idCol[n + i] = e.id >> 8;
  const cost = e.cost + 32768;
  costCol[i] = cost & 255; costCol[n + i] = cost >> 8;
  if (e.reading === toKata(e.surface)) readLen[i] = 255; // se lee como se escribe
  else {
    readLen[i] = e.reading.length;
    read.push(Buffer.from([...e.reading].map((c) => c.charCodeAt(0) - 0x30a0)));
  }
});
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
const surfB = Buffer.concat(surf), readB = Buffer.concat(read);
const m = Buffer.alloc(rows * cols * 2);
// Cada fila guarda la diferencia con la anterior.
for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
  const d = (matrix[r * cols + c] - (r ? matrix[(r - 1) * cols + c] : 0)) & 0xffff;
  m[r * cols + c] = d & 255;
  m[rows * cols + r * cols + c] = d >> 8;
}
const cats = ["KANJI", "HIRAGANA", "KATAKANA", "DEFAULT"].flatMap((k) => unk[k]).map((v) => u32(v + 32768));
const raw = Buffer.concat([Buffer.from("MJD1"), u32(n), u32(rows), u32(ids), u32(surfB.length), u32(readB.length), ...cats, classes, shared, rest, surfB, idCol, costCol, readLen, readB, m]);
const out = brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } });
mkdirSync("src-tauri/data", { recursive: true });
writeFileSync("src-tauri/data/japanese.dict.br", out);
copyFileSync(join(dir, "COPYING"), "src-tauri/data/IPADIC-LICENSE.txt");
console.log(`${n} entradas · ${(raw.length / 1e6).toFixed(1)} MB → ${(out.length / 1e6).toFixed(2)} MB`, unk);
