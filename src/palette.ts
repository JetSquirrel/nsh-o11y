/**
 * Series colors.
 *
 * Eight hues in a fixed order, stepped separately for light and dark surfaces (the same palette as
 * nsh-graph). The order was validated for color-vision-deficiency separation between neighbors, so
 * series 1 and 2 always tell apart; past the eighth, set `color` on the series.
 */

export const PALETTE_LIGHT = [
  "#2a78d6", // blue
  "#eb6834", // orange
  "#1baf7a", // aqua
  "#eda100", // yellow
  "#e87ba4", // magenta
  "#008300", // green
  "#6250d6", // violet
  "#e34948", // red
] as const;

export const PALETTE_DARK = [
  "#3987e5",
  "#d95926",
  "#199e70",
  "#c98500",
  "#d55181",
  "#0ca30c",
  "#9085e9",
  "#e66767",
] as const;

const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

function hex2(n: number): string {
  return Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, "0");
}

/** Parses `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa` into channels (r/g/b in 0..255, a in 0..1), or null. */
export function parseHex(color: string): { r: number; g: number; b: number; a: number } | null {
  const m = HEX_RE.exec(color.trim());
  if (!m) return null;
  const h = m[1];
  if (h.length === 3 || h.length === 4) {
    const r = parseInt(h[0] + h[0], 16);
    const g = parseInt(h[1] + h[1], 16);
    const b = parseInt(h[2] + h[2], 16);
    const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
    return { r, g, b, a };
  }
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
  return { r, g, b, a };
}

/** `color` (#rgb, #rgba, #rrggbb or #rrggbbaa) at `alpha` (times its own), as #rrggbbaa; other colors as they are. */
export function withAlpha(color: string, alpha: number): string {
  const p = parseHex(color);
  if (!p) return color;
  return `#${hex2(p.r)}${hex2(p.g)}${hex2(p.b)}${hex2(alpha * p.a * 255)}`;
}
