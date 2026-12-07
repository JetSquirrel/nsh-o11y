/**
 * Pure-TS shared foundation for engines and canvas renderers: binary search, pub/sub store base,
 * scroll/viewport state, batched rectangles, text fitting, tooltips, and canvas chrome helpers.
 */
import { fontOf, measureCached, type Ctx2D, type PathFactory } from "./render";
import type { ChartTheme } from "./types";

export function r1(v: number): number { return Math.round(v * 10) / 10; }
export function crisp(v: number): number { return Math.round(v) + 0.5; }

/** Binary search in `[0, len)`: first index where `pred(i)` is true, or `len`. */
export function bsearch(len: number, pred: (i: number) => boolean): number {
  let lo = 0, hi = len;
  while (lo < hi) { const m = (lo + hi) >>> 1; if (pred(m)) hi = m; else lo = m + 1; }
  return lo;
}

/** Zero-closure binary search on a sorted numeric array: first index `>= target` (or `> target` when `upper`). */
export function bsearchNum(arr: ArrayLike<number>, target: number, len = arr.length, upper = false): number {
  let lo = 0, hi = len;
  while (lo < hi) { const m = (lo + hi) >>> 1; if (upper ? arr[m] <= target : arr[m] < target) lo = m + 1; else hi = m; }
  return lo;
}

/** Pub/sub base for reactive stores: tracks `version` and notifies subscribers on change. */
export class Observable {
  version = 0;
  protected listeners = new Set<() => void>();
  subscribe(fn: () => void): () => void { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  protected notify(onError?: string | boolean): void {
    this.version++;
    let firstErr: unknown, threw = false;
    for (const fn of this.listeners) {
      try { fn(); } catch (err) {
        if (typeof onError === "string") console.error(onError, err);
        else if (onError && !threw) { threw = true; firstErr = err; }
      }
    }
    if (threw) throw firstErr;
  }
}

/** Vertical scroll state for virtualized row/depth views. */
export class ScrollState {
  y = 0;
  clamp(contentH: number, viewH: number): void { this.y = Math.max(0, Math.min(Math.max(0, contentH - Math.max(0, viewH)), this.y)); }
  by(dy: number, contentH: number, viewH: number): void { this.y += dy; this.clamp(contentH, viewH); }
  reveal(row: number, rh: number, contentH: number, viewH: number): void {
    const top = row * rh;
    if (top < this.y) this.y = top;
    else if (top + rh > this.y + viewH) this.y = top + rh - viewH;
    this.clamp(contentH, viewH);
  }
  rowAt(py: number, header: number, rh: number, count: number): number {
    if (py < header) return -1;
    const i = Math.floor((py - header + this.y) / rh);
    return i >= 0 && i < count ? i : -1;
  }
  rowTop(i: number, header: number, rh: number): number { return header + i * rh - this.y; }
  visibleRange(count: number, rh: number, viewH: number): [number, number] {
    return [Math.max(0, Math.floor(this.y / rh)), Math.min(count - 1, Math.ceil((this.y + Math.max(0, viewH)) / rh))];
  }
}

/** 1D linear mapper between domain `[v0, v1]` and pixel span `[left, left + width]`. */
export class Viewport1D {
  v0 = 0; v1 = 1;
  toPx(v: number, left: number, width: number): number {
    const span = this.v1 - this.v0;
    return span === 0 ? left : left + ((v - this.v0) / span) * width;
  }
  fromPx(px: number, left: number, width: number): number {
    return width === 0 ? this.v0 : this.v0 + ((px - left) / width) * (this.v1 - this.v0);
  }
  zoomRange(factor: number, px: number, left: number, width: number): [number, number] | null {
    if (!(factor > 0) || !isFinite(factor)) return null;
    const at = this.fromPx(Math.max(left, Math.min(left + width, px)), left, width);
    return [at - (at - this.v0) / factor, at + (this.v1 - at) / factor];
  }
  panRange(dx: number, width: number): [number, number] | null {
    if (!(width > 0)) return null;
    const d = (dx / width) * (this.v1 - this.v0);
    return [this.v0 - d, this.v1 - d];
  }
  selectionRange(sel: { from: number; to: number } | null, left: number, width: number, minPx = 4): [number, number] | null {
    if (!sel || Math.abs(sel.to - sel.from) < minPx) return null;
    const a = this.fromPx(Math.max(left, Math.min(sel.from, sel.to)), left, width);
    const b = this.fromPx(Math.min(left + width, Math.max(sel.from, sel.to)), left, width);
    return b > a ? [a, b] : null;
  }
}

export function inRect(x: number, y: number, r: { left: number; top: number; width: number; height: number }): boolean {
  return x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height;
}

/** `text` cut with an ellipsis to fit `max` points, or "" when not even one letter and the ellipsis fit. */
export function fitText(cx: Pick<Ctx2D, "measureText">, font: string, text: string, max: number): string {
  if (max <= 0 || !text) return "";
  const w = measureCached(cx, font, text);
  if (w <= max) return text;
  const ell = measureCached(cx, font, "…");
  if (max < ell * 2.5) return "";
  for (let n = Math.floor((text.length * (max - ell)) / w); n > 0; n -= Math.max(1, Math.floor(n * 0.1))) {
    const t = text.slice(0, n) + "…";
    if (measureCached(cx, font, t) <= max) return t;
  }
  return "";
}

interface RectBucket { buf: string; count: number; chunks: string[] }

/** Rectangles batched by color into tenths-of-a-point SVG paths (chunked every 64 rects). */
export class RectBatch {
  private paths = new Map<string, RectBucket>();
  private lastColor = "";
  private last: RectBucket | null = null;

  add(color: string, x: number, y: number, w: number, h: number) {
    if (w <= 0 || h <= 0) return;
    let b = color === this.lastColor ? this.last : this.paths.get(color);
    if (!b) this.paths.set(color, (b = { buf: "", count: 0, chunks: [] }));
    this.lastColor = color; this.last = b;
    const x0 = Math.round(x * 10), y0 = Math.round(y * 10);
    const ww = Math.max(1, Math.round((x + w) * 10) - x0), hh = Math.max(1, Math.round((y + h) * 10) - y0);
    b.buf += `M${x0} ${y0}h${ww}v${hh}h-${ww}z`;
    if (++b.count === 64) { b.chunks.push(b.buf); b.buf = ""; b.count = 0; }
  }

  fill(cx: Ctx2D, path: PathFactory, alpha = 1) {
    if (this.paths.size === 0) return;
    if (alpha !== 1) cx.globalAlpha = alpha;
    cx.save();
    try {
      cx.scale(0.1, 0.1);
      for (const [color, b] of this.paths) {
        if (b.buf) b.chunks.push(b.buf);
        cx.fillStyle = color;
        cx.fill(path(b.chunks.length === 1 ? b.chunks[0] : b.chunks.join("")));
      }
    } finally {
      cx.restore();
      if (alpha !== 1) cx.globalAlpha = 1;
      this.paths.clear(); this.last = null; this.lastColor = "";
    }
  }
}

export function fillBg(cx: Ctx2D, bg: string | null, w: number, h: number): void {
  if (!bg) return;
  cx.fillStyle = bg; cx.fillRect(0, 0, w, h);
}

export function withClip(cx: Ctx2D, x: number, y: number, w: number, h: number, fn: () => void): void {
  cx.save();
  try { cx.beginPath(); cx.rect(x, y, w, h); cx.clip(); fn(); } finally { cx.restore(); }
}

export function roundRectPath(cx: Ctx2D, x: number, y: number, w: number, h: number, r: number): void {
  cx.beginPath();
  if (cx.roundRect) cx.roundRect(x, y, w, h, r);
  else cx.rect(x, y, w, h);
}

export function drawSelection(
  cx: Ctx2D, from: number, to: number, top: number, height: number,
  color: string, alpha = 0.14, edges = false, minX = -Infinity, maxX = Infinity,
): void {
  const a = Math.max(minX, Math.min(from, to)), b = Math.min(maxX, Math.max(from, to));
  if (!(b > a) && !edges) return;
  cx.globalAlpha = alpha; cx.fillStyle = color;
  cx.fillRect(r1(a), top, r1(Math.max(0, b - a)), height);
  cx.globalAlpha = 1;
  if (!edges) return;
  cx.strokeStyle = color; cx.lineWidth = 1;
  cx.beginPath();
  cx.moveTo(crisp(a), top); cx.lineTo(crisp(a), top + height);
  cx.moveTo(crisp(b), top); cx.lineTo(crisp(b), top + height);
  cx.stroke();
}

export function drawDashedLine(cx: Ctx2D, x1: number, y1: number, x2: number, y2: number, color: string, dash: number[] = [3, 3]): void {
  cx.strokeStyle = color; cx.lineWidth = 1; cx.setLineDash(dash);
  cx.beginPath(); cx.moveTo(x1, y1); cx.lineTo(x2, y2); cx.stroke();
  cx.setLineDash([]);
}

export const diamondPath = (x: number, y: number, r: number) =>
  `M${r1(x)} ${r1(y - r)}L${r1(x + r)} ${r1(y)}L${r1(x)} ${r1(y + r)}L${r1(x - r)} ${r1(y)}Z`;

export function drawDiamonds(cx: Ctx2D, path: PathFactory, d: string, fill: string, stroke: string, lineWidth = 1.5): void {
  if (!d) return;
  const p = path(d);
  cx.fillStyle = fill; cx.fill(p);
  cx.strokeStyle = stroke; cx.lineWidth = lineWidth; cx.stroke(p);
}

export function drawRowHover(cx: Ctx2D, top: number, width: number, rowHeight: number, color: string, alpha = 0.07): void {
  cx.globalAlpha = alpha; cx.fillStyle = color;
  cx.fillRect(0, r1(top), width, rowHeight);
  cx.globalAlpha = 1;
}

export interface TimelineBodyOpts {
  width: number; height: number; header: number; rowHeight: number;
  first: number; last: number; rowTop: (i: number) => number;
  ticks: readonly number[]; toPx: (v: number) => number;
  minX: number; maxX: number; dividerX?: number; selected?: number;
}

/** Shared zebra striping, optional selected-row shade, and vertical tick grid for split-pane timelines. */
export function drawTimelineBodyChrome(cx: Ctx2D, path: PathFactory, theme: ChartTheme, o: TimelineBodyOpts): void {
  const zebra = new RectBatch();
  for (let i = o.first; i <= o.last; i++) if (i % 2) zebra.add(theme.grid, 0, o.rowTop(i), o.width, o.rowHeight);
  zebra.fill(cx, path, 0.5);
  if (o.selected !== undefined && o.selected >= o.first && o.selected <= o.last) {
    drawRowHover(cx, o.rowTop(o.selected), o.width, o.rowHeight, theme.selection, 0.14);
  }
  let grid = "";
  for (const v of o.ticks) {
    const x = crisp(o.toPx(v));
    if (x >= o.minX - 0.5 && x <= o.maxX + 0.5) grid += `M${x} ${o.header}V${o.height}`;
  }
  if (o.dividerX !== undefined) grid += `M${crisp(o.dividerX)} 0V${o.height}`;
  if (grid) { cx.strokeStyle = theme.grid; cx.lineWidth = 1; cx.stroke(path(grid)); }
}

/** Draws centered timeline header tick labels, skipping overlaps. */
export function drawTimelineTicks(
  cx: Ctx2D, ticks: readonly number[], toPx: (v: number) => number, format: (v: number) => string,
  y: number, minX: number, maxX: number, font: string, minGap = 6,
): void {
  cx.textAlign = "center"; cx.textBaseline = "middle";
  let lastRight = minX - 4;
  for (const v of ticks) {
    const label = format(v), w = measureCached(cx, font, label);
    const x = Math.max(minX + w / 2, Math.min(maxX - w / 2, toPx(v)));
    if (x - w / 2 < lastRight + minGap) continue;
    cx.fillText(label, r1(x), r1(y));
    lastRight = x + w / 2;
  }
}

export interface TooltipLine { text: string; color?: string; muted?: boolean }

/** Tooltip box near `(x, y)`, kept inside `width × height`. */
export function drawTooltip(cx: Ctx2D, theme: ChartTheme, lines: TooltipLine[], x: number, y: number, width: number, height: number) {
  if (!lines.length) return;
  const font = fontOf(theme), fs = theme.fontSize, lh = Math.round(fs * 1.45), pad = 8, sw = 10;
  cx.font = font;
  let w = 0;
  for (const l of lines) w = Math.max(w, measureCached(cx, font, l.text) + (l.color ? sw + 6 : 0));
  w = Math.min(w + pad * 2, Math.max(120, width - 8));
  const h = lines.length * lh + pad * 2 - (lh - fs) + 2;
  const left = Math.max(4, x + 14 + w > width - 4 ? x - 14 - w : x + 14);
  const top = Math.max(4, Math.min(y + 14 + h > height - 4 ? y - 14 - h : y + 14, height - h - 4));
  cx.globalAlpha = 0.94; cx.fillStyle = theme.text;
  roundRectPath(cx, r1(left), r1(top), r1(w), r1(h), 6); cx.fill();
  cx.globalAlpha = 1; cx.textAlign = "left"; cx.textBaseline = "top";
  let ty = top + pad;
  for (const l of lines) {
    let tx = left + pad;
    if (l.color) { cx.fillStyle = l.color; cx.fillRect(r1(tx), r1(ty + fs / 2 - 2), sw, 4); tx += sw + 6; }
    cx.globalAlpha = l.muted ? 0.7 : 1; cx.fillStyle = theme.surface;
    cx.fillText(fitText(cx, font, l.text, left + w - pad - tx), r1(tx), r1(ty));
    cx.globalAlpha = 1; ty += lh;
  }
}

/** Stable FNV-1a string hash for deterministic name-based coloring. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}
