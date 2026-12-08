/** Series colors (eight CVD-separated hues for light/dark surfaces) and shared hex helpers. */

export const PALETTE_LIGHT = [
  "#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#6250d6", "#e34948",
] as const;

export const PALETTE_DARK = [
  "#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#0ca30c", "#9085e9", "#e66767",
] as const;

/** Default failure/error accent color when a theme omits `error`. */
export const ERROR_COLOR = "#e34948";

const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** Clamps `n` to 0..255 and formats as a 2-digit lowercase hex byte. */
export function hex2(n: number): string {
  return Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, "0");
}

/** Parses `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa` into channels (r/g/b in 0..255, a in 0..1), or null. */
export function parseHex(color: string): { r: number; g: number; b: number; a: number } | null {
  const m = HEX_RE.exec(color.trim());
  if (!m) return null;
  const h = m[1];
  const short = h.length <= 4;
  const ch = (i: number) => (short ? parseInt(h[i], 16) * 17 : parseInt(h.slice(i * 2, i * 2 + 2), 16));
  return { r: ch(0), g: ch(1), b: ch(2), a: h.length === 4 || h.length === 8 ? ch(3) / 255 : 1 };
}

/** `color` at `alpha` (multiplied by its own alpha) as `#rrggbbaa`; non-hex colors returned unchanged. */
export function withAlpha(color: string, alpha: number): string {
  const p = parseHex(color);
  return p ? `#${hex2(p.r)}${hex2(p.g)}${hex2(p.b)}${hex2(alpha * p.a * 255)}` : color;
}

/** Linearly blends hex colors `a` and `b` by `t` (0..1) into `#rrggbb`, or null if either is not hex. */
export function mixHex(a: string, b: string, t: number): string | null {
  const pa = parseHex(a);
  const pb = parseHex(b);
  if (!pa || !pb) return null;
  return `#${hex2(pa.r + (pb.r - pa.r) * t)}${hex2(pa.g + (pb.g - pa.g) * t)}${hex2(pa.b + (pb.b - pa.b) * t)}`;
}
