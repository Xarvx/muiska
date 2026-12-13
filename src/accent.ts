import { coverSrc } from "./api";

// Utilidades de color: extracción del color dominante de una carátula y ajuste de
// contraste WCAG AA (≥ 4.5:1) contra el fondo del esquema activo.

export type RGB = [number, number, number];

const luminance = ([r, g, b]: RGB) => {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};

export const contrast = (a: RGB, b: RGB) => {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
};

function rgbToHsl([r, g, b]: RGB): [number, number, number] {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, s, l];
}

function hslToRgb(h: number, s: number, l: number): RGB {
  if (s === 0) return [l * 255, l * 255, l * 255];
  const hue = (p: number, q: number, t: number) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [hue(p, q, h + 1 / 3) * 255, hue(p, q, h) * 255, hue(p, q, h - 1 / 3) * 255];
}

/** Color más "vivo" de la imagen, ponderando saturación sobre frecuencia. */
function dominant(img: HTMLImageElement): RGB | null {
  const size = 32;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, size, size);
  let data: Uint8ClampedArray;
  try {
    data = ctx.getImageData(0, 0, size, size).data;
  } catch {
    return null; // imagen sin CORS: el canvas queda "contaminado"
  }

  // Cubetas de tono (12) acumulando peso = saturación × luminosidad media.
  const buckets = Array.from({ length: 12 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
  for (let i = 0; i < data.length; i += 4) {
    const px: RGB = [data[i], data[i + 1], data[i + 2]];
    const [h, s, l] = rgbToHsl(px);
    if (l < 0.12 || l > 0.92 || s < 0.18) continue;
    const w = s * (1 - Math.abs(l - 0.55));
    const bk = buckets[Math.floor(h * 12) % 12];
    bk.w += w; bk.r += px[0] * w; bk.g += px[1] * w; bk.b += px[2] * w;
  }
  const top = buckets.reduce((a, b) => (b.w > a.w ? b : a));
  if (top.w < 2) return null; // portada casi monocroma
  return [top.r / top.w, top.g / top.w, top.b / top.w];
}

/** Color dominante de una carátula (null si no tiene color claro o no carga). */
export function coverColor(url: string): Promise<RGB | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.onload = () => resolve(dominant(img));
    img.onerror = () => resolve(null);
    img.src = coverSrc(url);
  });
}

/**
 * Ajusta el color para que cumpla AA sobre `bg`: en fondo oscuro lo aclara, en fondo
 * claro lo oscurece. Limita la saturación para que no grite.
 */
export function legibleOn(rgb: RGB, bg: RGB): RGB {
  const darkBg = luminance(bg) < 0.3;
  let [h, s, l] = rgbToHsl(rgb);
  s = Math.min(s, darkBg ? 0.75 : 0.6);
  l = darkBg ? Math.max(l, 0.5) : Math.min(l, 0.45);
  let out = hslToRgb(h, s, l);
  while (contrast(out, bg) < 4.5 && l > 0.03 && l < 0.97) {
    l += darkBg ? 0.03 : -0.03;
    out = hslToRgb(h, s, l);
  }
  return out.map(Math.round) as RGB;
}

export const toHex = (rgb: RGB) => "#" + rgb.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("");

export function parseHex(hex: string): RGB | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
