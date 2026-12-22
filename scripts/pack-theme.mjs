// Empaqueta una carpeta de tema en un `.muiska-tema` importable desde Ajustes → Apariencia.
//   node scripts/pack-theme.mjs temas-extra/cristal [salida.muiska-tema]
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [dir, out] = process.argv.slice(2);
if (!dir) {
  console.error("Uso: node scripts/pack-theme.mjs <carpeta del tema> [salida.muiska-tema]");
  process.exit(1);
}
const TEXT = /\.(html?|css|m?js|json|txt|md|svg)$/i;
const id = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).id;
const files = {};
const walk = (rel) => {
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (e.name.startsWith(".")) continue;
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walk(p);
    else {
      const raw = readFileSync(join(dir, p));
      files[p] = TEXT.test(p) ? { text: raw.toString("utf8").replace(/\r\n/g, "\n") } : { base64: raw.toString("base64") };
    }
  }
};
walk("");
const dest = resolve(out ?? join(dir, "..", `${id}.muiska-tema`));
const json = JSON.stringify({ format: "muiska-tema", version: 1, id, files });
writeFileSync(dest, json);
console.log(`${dest} · ${Object.keys(files).length} archivos · ${Math.round(json.length / 1024)} KB`);
