// Comandos de temas del núcleo (Rust: src-tauri/src/themes.rs). Los temas NO los ven.
import { lang, t } from "../i18n";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";

export type ThemeKind = "css" | "player" | "app";

export type SettingDef =
  | { id: string; type: "toggle"; label?: string; hint?: string; default?: boolean }
  | { id: string; type: "color"; label?: string; hint?: string; default?: string }
  | { id: string; type: "select"; label?: string; hint?: string; default?: string; options: (string | { value: string; label?: string })[] }
  | { id: string; type: "range"; label?: string; hint?: string; default?: number; min?: number; max?: number; step?: number; unit?: string }
  | { id: string; type: "text"; label?: string; hint?: string; default?: string; maxLength?: number };

export interface Manifest {
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  api: number;
  kind: ThemeKind;
  entry?: string;
  styles?: string;
  /** SVG con un `<symbol id>` por icono de la app (docs/temas/partes.md). */
  icons?: string;
  /** Temas `app`: «hidden» quita el botón «Muiska» una vez confirmado el tema. */
  exitButton?: "auto" | "hidden";
  tokens?: Partial<Record<"dark" | "light", Record<string, string>>>;
  settings?: SettingDef[];
  preview?: string;
  /** Traducciones del propio tema: `{ "en": { "texto original": "translation" } }`. */
  i18n?: Record<string, Record<string, string>>;
}

export interface ThemeInfo {
  id: string;
  manifest: Manifest | null;
  bundled: boolean;
  error: string | null;
}

export type ThemeFiles = Record<string, string>;

export const PREVIEW_ID = "_vista-previa";

export const themesApi = {
  list: () => invoke<ThemeInfo[]>("theme_list"),
  files: (id: string) => invoke<ThemeFiles>("theme_files", { id }),
  read: (id: string, path: string) => invoke<string>("theme_read", { id, path }),
  save: (id: string, files: ThemeFiles, create = false) => invoke<ThemeInfo>("theme_save", { id, files, create }),
  preview: (files: ThemeFiles) => invoke<void>("theme_preview", { files }),
  remove: (id: string) => invoke<void>("theme_delete", { id }),
  duplicate: (id: string, name?: string) => invoke<ThemeInfo>("theme_duplicate", { id, name }),
  exportTheme: (id: string) => invoke<string | null>("theme_export", { id }),
  importTheme: () => invoke<ThemeInfo | null>("theme_import"),
  openFolder: () => invoke<void>("theme_open_folder"),
};

/** URL de un archivo de tema por el protocolo aislado `theme://`. */
/** Base del protocolo de temas: `theme://localhost/` o `http://theme.localhost/` (Windows/Android). */
const THEME_BASE = convertFileSrc("", "theme").replace(/\/?$/, "/");
/** URL de un archivo de tema. Cada segmento se codifica por separado: con `%2F` las rutas
 *  relativas del tema (style.css, fonts/…) dejarían de resolverse dentro de su carpeta. */
export const themeUrl = (id: string, path: string) =>
  THEME_BASE + [id, ...path.split("/")].map(encodeURIComponent).join("/");

/** Valores por defecto de las opciones de un manifest. */
export function defaultSettings(defs: SettingDef[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const d of defs) {
    if (d.type === "toggle") out[d.id] = d.default ?? false;
    else if (d.type === "range") out[d.id] = d.default ?? d.min ?? 0;
    else if (d.type === "select") out[d.id] = d.default ?? optionValue(d.options[0]);
    else out[d.id] = d.default ?? (d.type === "color" ? "#8a7df2" : "");
  }
  return out;
}

export const optionValue = (o: string | { value: string }) => (typeof o === "string" ? o : o.value);

/** Ajusta un valor guardado a lo que permite su definición (por si el tema cambió). */
export function cleanSettings(defs: SettingDef[] = [], saved: Record<string, unknown>): Record<string, unknown> {
  const out = defaultSettings(defs);
  for (const d of defs) {
    const v = saved[d.id];
    if (v === undefined) continue;
    if (d.type === "toggle" && typeof v === "boolean") out[d.id] = v;
    else if (d.type === "color" && typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v)) out[d.id] = v;
    else if (d.type === "select" && typeof v === "string" && d.options.some((o) => optionValue(o) === v)) out[d.id] = v;
    else if (d.type === "range" && typeof v === "number" && Number.isFinite(v)) out[d.id] = Math.min(d.max ?? v, Math.max(d.min ?? v, v));
    else if (d.type === "text" && typeof v === "string") out[d.id] = v.slice(0, d.maxLength ?? 200);
  }
  return out;
}

/** Opciones como variables CSS (`--setting-<id>`) para temas que reaccionan solo con CSS. */
export function settingsCss(defs: SettingDef[] = [], values: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const d of defs) {
    const v = values[d.id];
    if (d.type === "color" || d.type === "select") out[`--setting-${d.id}`] = String(v);
    else if (d.type === "range") out[`--setting-${d.id}`] = String(v);
    else if (d.type === "toggle") out[`--setting-${d.id}`] = v ? "1" : "0";
  }
  return out;
}

/** Texto de un manifest en el idioma actual: su propio diccionario «i18n» y, si no, el de Muiska. */
export function themeText(m: Manifest | null | undefined, s: string): string {
  if (!s) return s;
  return m?.i18n?.[lang()]?.[s] ?? t(s);
}

/** Su nombre solo lo traduce el propio tema. */
export const themeName = (m: Manifest) => m.i18n?.[lang()]?.[m.name] ?? m.name;
