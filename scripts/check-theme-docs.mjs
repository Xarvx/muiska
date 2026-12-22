// Comprueba que docs/temas/partes.md no promete nada que la app no tenga: cada clase, id e
// icono documentado debe existir en el código, y cada icono de la app debe estar documentado.
//   node scripts/check-theme-docs.mjs
import { readFileSync, readdirSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const ts = ["src", "src/themes"].flatMap((d) => readdirSync(new URL(`../${d}`, import.meta.url)).filter((f) => f.endsWith(".ts")).map((f) => `${d}/${f}`));
const code = ["index.html", ...ts].map(read).join("\n");
const doc = read("docs/temas/partes.md");
const has = (word) => new RegExp(`(?<![\\w-])${word}(?![\\w-])`).test(code);
const bad = [];

const inline = doc.replace(/```[\s\S]*?```/g, "").match(/`[^`\n]+`/g) ?? [];
const names = new Set();
for (const s of inline) for (const m of s.matchAll(/(?:^`|[\s:(])?([.#])([a-z][\w-]*)/g)) if (!/\.(json|css|svg|md|mjs|html|js)$/.test(s.slice(0, -1))) names.add(m[1] + m[2]);
for (const n of names) if (!has(n.slice(1))) bad.push(`No existe en la app: ${n}`);

const used = new Set([...code.matchAll(/data-icon=\\?"([\w-]+)"/g)].map((m) => m[1]));
const table = doc.slice(doc.indexOf("| Grupo | Nombres |"), doc.indexOf("## Recetas"));
const documented = new Set([...table.matchAll(/`([\w-]+)`/g)].map((m) => m[1]));
for (const i of used) if (!documented.has(i)) bad.push(`Icono sin documentar: ${i}`);
for (const i of documented) if (!used.has(i)) bad.push(`Icono documentado que no existe: ${i}`);

console.log(bad.length ? bad.join("\n") : `Correcto: ${names.size} partes y ${documented.size} iconos.`);
process.exitCode = bad.length ? 1 : 0;
