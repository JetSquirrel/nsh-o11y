/** Two-layer Canvas 2D renderer for `ChartEngine`: plot layer and interactive overlay layer. */
import type { ChartEngine } from "./chart";
import { crisp, drawDashedLine, drawSelection, fillBg, r1, roundRectPath, withClip } from "./draw";
import type { Tick } from "./scale";
import type { TraceOptions } from "./store";
import type { AxisSide, ChartTheme, ResolvedSeries } from "./types";

export { r1 };

export interface Ctx2D {
  save(): void; restore(): void; scale(x: number, y: number): void;
  beginPath(): void; closePath(): void; moveTo(x: number, y: number): void; lineTo(x: number, y: number): void;
  rect(x: number, y: number, w: number, h: number): void;
  arc(x: number, y: number, r: number, a0: number, a1: number, ccw?: boolean): void;
  clip(path?: unknown): void; fill(path?: unknown): void; stroke(path?: unknown): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  roundRect?(x: number, y: number, w: number, h: number, r: number): void;
  fillText(text: string, x: number, y: number, maxWidth?: number): void;
  measureText(text: string): { width: number };
  setLineDash(segments: number[]): void;
  fillStyle: unknown; strokeStyle: unknown; lineWidth: number; globalAlpha: number; font: string;
  lineCap: "butt" | "round" | "square"; lineJoin: "miter" | "round" | "bevel";
  textAlign: "start" | "end" | "left" | "right" | "center";
  textBaseline: "alphabetic" | "top" | "hanging" | "middle" | "ideographic" | "bottom";
}

export type PathFactory = (d: string) => unknown;

const WIDTH_CACHE_MAX = 16_384, WIDTH_CACHE_EVICT = 4_096, TRACE_SCALE = 10;
const widthCache = new Map<string, Map<string, number>>();
let widthCacheSize = 0, lastFont = "", lastFontMap: Map<string, number> | undefined;

export function measureCached(cx: Pick<Ctx2D, "measureText"> & { font?: string }, font: string, text: string): number {
  let byText = font === lastFont ? lastFontMap : widthCache.get(font);
  let w = byText?.get(text);
  if (w !== undefined) { lastFont = font; lastFontMap = byText; return w; }
  if (widthCacheSize >= WIDTH_CACHE_MAX) {
    let left = WIDTH_CACHE_EVICT;
    for (const [f, m] of widthCache) {
      if (m.size <= left) {
        left -= m.size; widthCacheSize -= m.size; widthCache.delete(f);
        if (f === lastFont) { lastFont = ""; lastFontMap = undefined; }
      } else for (const k of m.keys()) { m.delete(k); widthCacheSize--; if (--left <= 0) break; }
      if (left <= 0) break;
    }
    byText = widthCache.get(font);
  }
  if (!byText) widthCache.set(font, (byText = new Map()));
  if ("font" in cx && cx.font !== font) cx.font = font;
  w = cx.measureText(text).width;
  byText.set(text, w); widthCacheSize++; lastFont = font; lastFontMap = byText;
  return w;
}

export const fontOf = (theme: ChartTheme) => `${theme.fontSize}px ${theme.fontFamily}`;

function closeFillPath(d: string, baseline: number): string {
  let out = "";
  for (let i = 0, n = d.length; i < n; ) {
    const m = d.indexOf("M", i);
    if (m < 0) break;
    const next = d.indexOf("M", m + 1), end = next < 0 ? n : next, sp = d.indexOf(" ", m + 1);
    if (sp > m + 1 && sp < end) { const runX = d.slice(m + 1, sp); out += `M${runX} ${baseline}V${d.slice(sp + 1, end)}V${baseline}H${runX}Z`; }
    i = end;
  }
  return out;
}

export function drawXAxisTicks(
  cx: Ctx2D, ticks: readonly Tick[], toPx: (value: number) => number, y: number, width: number, font: string, minGap = 8,
) {
  cx.textAlign = "center"; cx.textBaseline = "top";
  let lastRight = -Infinity;
  for (const t of ticks) {
    const w = measureCached(cx, font, t.label), x = Math.max(w / 2 + 1, Math.min(width - w / 2 - 1, toPx(t.value)));
    if (x - w / 2 < lastRight + minGap) continue;
    cx.fillText(t.label, r1(x), y); lastRight = x + w / 2;
  }
}

export interface RenderStats { traceMs: number; points: number; samples: number }
export const renderStats: RenderStats = { traceMs: 0, points: 0, samples: 0 };

const batchShared = new Array<number>(8);
const batchSpecs: number[] = [];
const reusableOpts: TraceOptions = { x0: 0, x1: 0, y0: 0, y1: 0, left: 0, top: 0, width: 0, height: 0, density: 1, scale: TRACE_SCALE };

function strokeSeries(cx: Ctx2D, engine: ChartEngine, path: PathFactory, s: ResolvedSeries, d: string, y0: number, y1: number, bottom: number) {
  if (!d) return;
  if (s.fill > 0) {
    const fillD = closeFillPath(d, Math.round((y0 <= 0 && y1 >= 0 ? engine.toPy(0, s.axis) : bottom) * TRACE_SCALE));
    if (fillD) { cx.globalAlpha = s.fill; cx.fillStyle = s.color; cx.fill(path(fillD)); cx.globalAlpha = 1; }
  }
  cx.strokeStyle = s.color; cx.lineWidth = s.width * TRACE_SCALE;
  if (s.dash) cx.setLineDash(s.dash.map((v) => v * TRACE_SCALE));
  cx.stroke(path(d));
  if (s.dash) cx.setLineDash([]);
}

export function renderPlot(cx: Ctx2D, engine: ChartEngine, theme: ChartTheme, path: PathFactory, density = 1): RenderStats {
  const { plot, options: o } = engine, font = fontOf(theme), right = plot.left + plot.width, bottom = plot.top + plot.height;
  fillBg(cx, theme.background, engine.width, engine.height);
  let grid = "";
  for (const v of engine.yTicks) { const y = crisp(engine.toPy(v)); if (y >= plot.top - 1 && y <= bottom + 1) grid += `M${plot.left} ${y}H${right}`; }
  for (const t of engine.xTicks) grid += `M${crisp(engine.toPx(t.value))} ${plot.top}V${bottom}`;
  if (grid) { cx.strokeStyle = theme.grid; cx.lineWidth = 1; cx.stroke(path(grid)); }

  for (const a of o.annotations) {
    if ((a.end ?? a.time) < engine.x0 || a.time > engine.x1) continue;
    const color = a.color ?? theme.muted, x = engine.toPx(a.time);
    if (a.end !== undefined && a.end > a.time) drawSelection(cx, x, engine.toPx(a.end), plot.top, plot.height, color, 0.1, false, plot.left, right);
    if (x >= plot.left && x <= right) drawDashedLine(cx, crisp(x), plot.top, crisp(x), bottom, color, [2, 3]);
  }

  let points = 0, samples = 0, traceMs = 0;
  const t0 = Date.now();
  withClip(cx, plot.left, plot.top, plot.width, plot.height, () => {
    const st = engine.store;
    if (st) {
      cx.scale(1 / TRACE_SCALE, 1 / TRACE_SCALE);
      cx.lineJoin = "round"; cx.lineCap = "butt";
      if (st.traceBatch) {
        const vis: ResolvedSeries[] = [];
        batchSpecs.length = 0;
        for (const s of engine.series) {
          if (!s.show || s.index >= st.seriesCount) continue;
          const [y0, y1] = engine.yRange(s.axis);
          vis.push(s);
          batchSpecs.push(s.index, y0, y1, NaN, s.spanGaps ? 1 : 0, s.step ? 1 : 0);
        }
        if (vis.length) {
          batchShared[0] = engine.x0; batchShared[1] = engine.x1; batchShared[2] = plot.left; batchShared[3] = plot.top;
          batchShared[4] = plot.width; batchShared[5] = plot.height; batchShared[6] = density; batchShared[7] = TRACE_SCALE;
          const paths = st.traceBatch(batchShared, batchSpecs);
          if (st.stats) { points = st.stats.points; samples = st.stats.samples; }
          for (let i = 0; i < vis.length; i++) strokeSeries(cx, engine, path, vis[i], paths[i], batchSpecs[i * 6 + 1], batchSpecs[i * 6 + 2], bottom);
        }
      } else {
        reusableOpts.x0 = engine.x0; reusableOpts.x1 = engine.x1; reusableOpts.left = plot.left; reusableOpts.top = plot.top;
        reusableOpts.width = plot.width; reusableOpts.height = plot.height; reusableOpts.density = density;
        for (const s of engine.series) {
          if (!s.show || s.index >= st.seriesCount) continue;
          const [y0, y1] = engine.yRange(s.axis);
          reusableOpts.y0 = y0; reusableOpts.y1 = y1; reusableOpts.spanGaps = s.spanGaps; reusableOpts.step = s.step;
          const d = st.trace(s.index, reusableOpts);
          if (!d) continue;
          if (st.stats) { points += st.stats.points; samples += st.stats.samples; }
          strokeSeries(cx, engine, path, s, d, y0, y1, bottom);
        }
      }
      cx.scale(TRACE_SCALE, TRACE_SCALE);
    }
    traceMs = Date.now() - t0;
    for (const t of o.thresholds) {
      const axis = t.axis ?? "left", [y0, y1] = engine.yRange(axis);
      if (t.value >= y0 && t.value <= y1) drawDashedLine(cx, plot.left, crisp(engine.toPy(t.value, axis)), right, crisp(engine.toPy(t.value, axis)), t.color ?? theme.muted, t.dash ?? [4, 4]);
    }
  });
  renderStats.traceMs = traceMs; renderStats.points = points; renderStats.samples = samples;

  cx.font = font; cx.fillStyle = theme.muted; cx.textBaseline = "middle";
  const drawYLabels = (ticks: number[], axis: AxisSide, align: "left" | "right", x: number, fmt: (v: number) => string) => {
    cx.textAlign = align;
    for (const v of ticks) { const y = engine.toPy(v, axis); if (y >= plot.top - 1 && y <= bottom + 1) cx.fillText(fmt(v), x, r1(y)); }
  };
  drawYLabels(engine.yTicks, "left", "right", plot.left - 6, (v) => engine.formatY(v));
  if (engine.hasY2) drawYLabels(engine.y2Ticks, "right", "left", right + 6, (v) => engine.formatY2(v));
  drawXAxisTicks(cx, engine.xTicks, (v) => engine.toPx(v), bottom + Math.round(theme.fontSize * 0.5), engine.width, font);

  const fs = theme.fontSize;
  const label = (text: string, x: number, y: number, w: number, color: string) => {
    cx.globalAlpha = 0.85; cx.fillStyle = theme.surface; cx.fillRect(r1(x - 2), r1(y - 1), r1(w + 4), fs + 3);
    cx.globalAlpha = 1; cx.fillStyle = color; cx.fillText(text, r1(x), r1(y));
  };
  cx.textBaseline = "top"; cx.textAlign = "left";
  for (const t of o.thresholds) {
    const axis = t.axis ?? "left", [y0, y1] = engine.yRange(axis);
    if (!t.label || t.value < y0 || t.value > y1) continue;
    const w = measureCached(cx, font, t.label);
    label(t.label, right - 4 - w, engine.toPy(t.value, axis) - fs - 3, w, t.color ?? theme.muted);
  }
  for (const a of o.annotations) {
    if (!a.label || a.time < engine.x0 || a.time > engine.x1) continue;
    label(a.label, engine.toPx(a.time) + 4, plot.top + 2, measureCached(cx, font, a.label), a.color ?? theme.muted);
  }
  return { traceMs, points, samples };
}

export function renderOverlay(cx: Ctx2D, engine: ChartEngine, theme: ChartTheme) {
  const { plot } = engine, bottom = plot.top + plot.height;
  if (engine.selection) drawSelection(cx, engine.selection.from, engine.selection.to, plot.top, plot.height, theme.selection, 0.14, true);
  const st = engine.store, i = engine.cursorIndex;
  if (!st || i < 0 || i >= st.length()) return;
  const x = engine.toPx(st.x(i));
  if (x < plot.left - 0.5 || x > plot.left + plot.width + 0.5) return;
  drawDashedLine(cx, crisp(x), plot.top, crisp(x), bottom, theme.cursor, [3, 3]);
  const dot = (y: number, r: number, color: string) => { cx.beginPath(); cx.arc(r1(x), r1(y), r, 0, Math.PI * 2); cx.fillStyle = color; cx.fill(); };
  for (const s of engine.series) {
    if (!s.show || s.index >= st.seriesCount) continue;
    const v = st.y(s.index, i), [y0, y1] = engine.yRange(s.axis);
    if (v !== v || v < y0 || v > y1) continue;
    const y = engine.toPy(v, s.axis); dot(y, 4, theme.surface); dot(y, 2.75, s.color);
  }
  const text = engine.cursorTimeText();
  if (!text) return;
  const font = fontOf(theme); cx.font = font;
  const w = measureCached(cx, font, text) + 12, h = theme.fontSize + 8;
  const left = Math.max(0, Math.min(engine.width - w, x - w / 2)), top = bottom + 2;
  cx.fillStyle = theme.text; roundRectPath(cx, r1(left), r1(top), r1(w), h, 4); cx.fill();
  cx.fillStyle = theme.surface; cx.textAlign = "center"; cx.textBaseline = "middle";
  cx.fillText(text, r1(left + w / 2), r1(top + h / 2));
}
