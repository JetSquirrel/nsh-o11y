/**
 * Distribution heatmap over time: bucketed observation store, adaptive column-merging engine,
 * percentile lines, thinned exemplars and Canvas 2D renderer. Pure TypeScript, zero NSH imports.
 */
import {
  bsearch, crisp, diamondPath, drawDashedLine, drawDiamonds, drawTooltip, fillBg, inRect,
  Observable, r1, RectBatch, Viewport1D, withClip, type TooltipLine,
} from "./draw";
import { ERROR_COLOR, mixHex, parseHex } from "./palette";
import { drawXAxisTicks, fontOf, type Ctx2D, type PathFactory } from "./render";
import { formatTimeFull, formatValue, timeTicks, valueTicks as scaleValueTicks, type Tick, type TimeZone, type Unit } from "./scale";
import type { ChartTheme } from "./types";

export interface HeatmapOptions { step?: number; min?: number; max?: number; scale?: "log" | "linear"; buckets?: number; maxColumns?: number; }
export interface Exemplar { time: number; value: number; id: string; error?: boolean; attributes?: Record<string, string | number | boolean>; }
export interface HeatmapViewColumn { time: number; span: number; counts: ArrayLike<number>; total: number; first: number; last: number; }
export interface HeatmapColumn { time: number; counts: Float64Array; total: number; exemplars?: (Exemplar | undefined)[]; }

export class HeatmapStore extends Observable {
  readonly step: number; readonly min: number; readonly max: number;
  readonly scale: "log" | "linear"; readonly buckets: number; readonly maxColumns: number;
  readonly edges: Float64Array;
  private readonly isLog: boolean;
  private readonly logMin: number; private readonly logSpan: number;
  private readonly invSpan: number; private readonly bucketScale: number; private readonly lastBucket: number;
  private cols: HeatmapColumn[] = [];

  constructor(o: HeatmapOptions = {}) {
    super();
    this.step = o.step ?? 1000;
    this.scale = o.scale ?? "log";
    this.isLog = this.scale === "log";
    this.min = o.min ?? (this.isLog ? 1 : 0);
    this.max = o.max ?? 10_000;
    const rawB = o.buckets ?? 40, rawM = o.maxColumns;
    this.buckets = isFinite(rawB) ? Math.max(1, Math.round(rawB)) : 40;
    this.maxColumns = rawM && isFinite(rawM) && rawM > 0 ? Math.max(1, Math.floor(rawM)) : Infinity;
    if (!(this.step > 0) || !isFinite(this.step)) throw new RangeError(`HeatmapStore: step (${this.step}) must be positive and finite`);
    if (!(this.max > this.min) || !isFinite(this.max) || !isFinite(this.min)) throw new RangeError(`HeatmapStore: max (${this.max}) must be greater than min (${this.min})`);
    if (this.isLog && !(this.min > 0)) throw new RangeError(`HeatmapStore: a log scale needs min > 0 (got ${this.min}); use scale: "linear" for a range from 0`);
    this.logMin = this.isLog ? Math.log(this.min) : this.min;
    this.logSpan = this.isLog ? Math.log(this.max) - this.logMin : this.max - this.min;
    this.invSpan = 1 / this.logSpan;
    this.bucketScale = this.buckets * this.invSpan;
    this.lastBucket = this.buckets - 1;
    this.edges = new Float64Array(this.buckets + 1);
    for (let i = 0; i <= this.buckets; i++) this.edges[i] = this.valueAt(i / this.buckets);
  }

  valueAt(f: number) { return f === 0 ? this.min : f === 1 ? this.max : this.isLog ? Math.exp(this.logMin + this.logSpan * f) : this.min + this.logSpan * f; }
  fractionOf(v: number) {
    if (v <= this.min) return 0; if (v >= this.max) return 1;
    const f = ((this.isLog ? Math.log(v) : v) - this.logMin) * this.invSpan;
    return f <= 0 ? 0 : f >= 1 ? 1 : f;
  }
  bucketOf(v: number) {
    if (v <= this.min) return 0; if (v >= this.max) return this.lastBucket;
    const b = (((this.isLog ? Math.log(v) : v) - this.logMin) * this.bucketScale) | 0;
    return b <= 0 ? 0 : b >= this.lastBucket ? this.lastBucket : b;
  }
  length() { return this.cols.length; }
  column(i: number): HeatmapColumn { return this.cols[i]; }
  extent(): [number, number] | null { const n = this.cols.length; return n ? [this.cols[0].time, this.cols[n - 1].time + this.step] : null; }
  lower(t: number) { return bsearch(this.cols.length, (i) => this.cols[i].time >= t); }

  private col(t: number): HeatmapColumn {
    const time = Math.floor(t / this.step) * this.step, n = this.cols.length;
    if (n && this.cols[n - 1].time === time) return this.cols[n - 1];
    let i = n;
    if (n && this.cols[n - 1].time > time) { i = this.lower(time); if (i < n && this.cols[i].time === time) return this.cols[i]; }
    const c: HeatmapColumn = { time, counts: new Float64Array(this.buckets), total: 0 };
    if (i === n) this.cols.push(c); else this.cols.splice(i, 0, c);
    return c;
  }

  add(t: number, values: number | ArrayLike<number>) {
    if (!isFinite(t)) return;
    if (typeof values === "number") {
      if (values !== values) return;
      const c = this.col(t); c.counts[this.bucketOf(values)]++; c.total++; this.changed(); return;
    }
    const len = values.length;
    let i = 0; while (i < len && values[i] !== values[i]) i++;
    if (i === len) return;
    const c = this.col(t), counts = c.counts, { min, max, lastBucket: last, bucketScale: scale, logMin: base, isLog } = this;
    let added = 0;
    for (; i < len; i++) {
      const v = values[i]; if (v !== v) continue;
      let b = v <= min ? 0 : v >= max ? last : (((isLog ? Math.log(v) : v) - base) * scale) | 0;
      if (b < 0) b = 0; else if (b > last) b = last;
      counts[b]++; added++;
    }
    c.total += added; this.changed();
  }

  addExemplar(ex: Exemplar, count = false) {
    if (!isFinite(ex.time) || !isFinite(ex.value)) return;
    const c = this.col(ex.time), b = this.bucketOf(ex.value);
    (c.exemplars ??= [])[b] = ex;
    if (count) { c.counts[b]++; c.total++; }
    this.changed();
  }

  exemplars(i0 = 0, i1 = this.cols.length): Exemplar[] {
    const out: Exemplar[] = [];
    for (let i = Math.max(0, i0), end = Math.min(i1, this.cols.length); i < end; i++) {
      const ex = this.cols[i].exemplars;
      if (ex) for (const e of ex) if (e) out.push(e);
    }
    return out;
  }

  addCounts(t: number, counts: ArrayLike<number>) {
    if (!isFinite(t)) return;
    let c: HeatmapColumn | null = null;
    for (let i = 0, end = Math.min(this.buckets, counts.length); i < end; i++) {
      const v = counts[i]; if (!isFinite(v) || v <= 0) continue;
      c ??= this.col(t); c.counts[i] += v; c.total += v;
    }
    if (c) this.changed();
  }

  clear() { this.cols = []; this.changed(); }
  private changed() {
    if (this.cols.length > this.maxColumns * 1.1 || (this.maxColumns < 50 && this.cols.length > this.maxColumns)) this.cols.splice(0, this.cols.length - this.maxColumns);
    this.notify(true);
  }

  quantile(i: number, q: number): number { const c = this.cols[i]; return c ? this.quantileOf(c.counts, c.total, q) : NaN; }
  quantileFractionOf(counts: ArrayLike<number>, total: number, q: number): number {
    if (!(total > 0) || q !== q) return NaN;
    const want = (q < 0 ? 0 : q > 1 ? 1 : q) * total;
    let acc = 0;
    for (let b = 0; b < this.buckets; b++) {
      const n = counts[b];
      if (acc + n >= want && n > 0) return (b + (want - acc) / n) / this.buckets;
      acc += n;
    }
    return 1;
  }
  quantileOf(counts: ArrayLike<number>, total: number, q: number): number {
    const f = this.quantileFractionOf(counts, total, q);
    return f === f ? this.valueAt(f) : NaN;
  }
}

export function heatRamp(dark: boolean, stops?: [string, string, string]): string[] {
  const g = stops ?? (dark ? ["#16263d", "#2a78d6", "#bfe0ff"] : ["#e6f0fb", "#3987e5", "#0d2a57"]);
  const ok = g.every((c) => parseHex(c) !== null);
  return Array.from({ length: 16 }, (_, i) => {
    const t = i / 15;
    return !ok ? g[t < 1 / 3 ? 0 : t < 2 / 3 ? 1 : 2] : (t < 0.5 ? mixHex(g[0], g[1], t * 2) : mixHex(g[1], g[2], (t - 0.5) * 2))!;
  });
}

export const PERCENTILE_COLORS = ["#eda100", "#e34948", "#e87ba4"];

interface PathCache { key: string; pathFn: PathFactory; ramp: string[]; store: HeatmapStore; cells: [string, unknown][]; pcts: [string, unknown][]; }

export class HeatmapEngine {
  private view = new Viewport1D();
  private mergeBuf = new Float64Array(0);
  private viewStore: HeatmapStore | null = null;
  private tableMax = -1; private tableRamp: string[] | null = null; private shownKey = "";
  /** @internal */ _viewKey = "";
  /** @internal */ _colorTable: (string | null)[] | null = null;
  /** @internal */ _pathCache: PathCache | null = null;

  width = 0; height = 0; store: HeatmapStore | null = null;
  plot = { left: 0, top: 4, width: 1, height: 1 };
  xTicks: Tick[] = []; yTicks: number[] = [];
  unit: Unit = "ms"; timeZone: TimeZone = "local"; fontSize = 11;
  percentiles: number[] = [0.5, 0.99]; ramp: string[] = heatRamp(false);
  i0 = 0; i1 = 0; maxCount = 0;
  hover: { col: number; bucket: number } | null = null; pointer = { x: 0, y: 0 };
  syncTime: number | null = null; showExemplars = true; hoverExemplar: Exemplar | null = null;
  shown: Exemplar[] = []; exemplarSpacing = 12;
  measure: (t: string) => number = (t) => t.length * 6;
  cols: HeatmapViewColumn[] = []; merge = 1;

  get x0() { return this.view.v0; } set x0(v: number) { this.view.v0 = v; }
  get x1() { return this.view.v1; } set x1(v: number) { this.view.v1 = v; }
  setSize(width: number, height: number) { this.width = width; this.height = height; }
  toPx(t: number) { return this.view.toPx(t, this.plot.left, this.plot.width); }
  fromPx(px: number) { return this.view.fromPx(px, this.plot.left, this.plot.width); }
  toPy(v: number) { const s = this.store; return this.plot.top + this.plot.height - (s ? s.fractionOf(v) : 0) * this.plot.height; }
  inPlot(x: number, y: number) { return inRect(x, y, this.plot); }
  exemplarPoint(ex: Exemplar) { return { x: this.toPx(ex.time), y: this.toPy(ex.value) }; }

  private thin(s: HeatmapStore): Exemplar[] {
    if (!this.showExemplars) return [];
    const all = s.exemplars(this.i0, this.i1).filter((ex) => ex.time >= this.x0 && ex.time <= this.x1);
    if (all.length === 0) return [];
    all.sort((a, b) => (a.error === b.error ? b.value - a.value : a.error ? -1 : 1));
    const g = this.exemplarSpacing, g2 = g * g, invG = 1 / g, grid = new Map<number, number[]>(), kept: Exemplar[] = [];
    for (const ex of all) {
      const x = this.toPx(ex.time), y = this.toPy(ex.value), gx = Math.floor(x * invG), gy = Math.floor(y * invG);
      let clear = true;
      for (let i = -1; i <= 1 && clear; i++) {
        const bx = (gx + i) << 16;
        for (let j = -1; j <= 1 && clear; j++) {
          const pts = grid.get(bx ^ ((gy + j) & 0xffff));
          if (pts) for (let p = 0; p < pts.length; p += 2) if ((pts[p] - x) ** 2 + (pts[p + 1] - y) ** 2 < g2) { clear = false; break; }
        }
      }
      if (!clear) continue;
      kept.push(ex);
      const key = (gx << 16) ^ (gy & 0xffff), list = grid.get(key);
      if (list) list.push(x, y); else grid.set(key, [x, y]);
    }
    return kept;
  }

  exemplarAt(x: number, y: number, radius = 7): Exemplar | null {
    if (!this.store || !this.showExemplars) return null;
    let best: Exemplar | null = null, bestD = radius * radius;
    for (const ex of this.shown) { const p = this.exemplarPoint(ex), d = (p.x - x) ** 2 + (p.y - y) ** 2; if (d <= bestD) { bestD = d; best = ex; } }
    return best;
  }

  exemplarLines(ex: Exemplar, errorColor = ERROR_COLOR): TooltipLine[] {
    const lines: TooltipLine[] = [
      { text: `${formatValue(ex.value, this.unit)} · ${formatTimeFull(ex.time, 1, this.timeZone)}`, color: ex.error ? errorColor : undefined },
      { text: `trace ${ex.id.slice(0, 16)}`, muted: true },
    ];
    for (const k in ex.attributes ?? {}) lines.push({ text: `${k} ${String(ex.attributes![k])}`, muted: true });
    lines.push({ text: "Press to open", muted: true });
    return lines;
  }

  update(x0: number, x1: number) {
    const s = this.store;
    this.view.v0 = isFinite(x0) ? x0 : 0;
    this.view.v1 = isFinite(x1) && x1 > this.view.v0 ? x1 : this.view.v0 + 1;
    this.yTicks = s ? this.valueTicks(s) : [];
    let wy = 0;
    for (const v of this.yTicks) wy = Math.max(wy, this.measure(formatValue(v, this.unit)));
    const left = Math.round(wy + 10);
    this.plot = { left, top: 4, width: Math.max(1, this.width - left - 4), height: Math.max(1, this.height - 4 - Math.round(this.fontSize * 1.9)) };
    this.xTicks = timeTicks(this.x0, this.x1, this.plot.width, 90, this.timeZone).ticks;
    if (!s) {
      this.i0 = this.i1 = this.maxCount = 0; this.cols = []; this.merge = 1; this.shown = [];
      this.hover = null; this.hoverExemplar = null; this._colorTable = null; this._pathCache = null;
      this._viewKey = ""; this.viewStore = null; this.shownKey = ""; this.tableMax = -1;
      return;
    }
    const cw = (s.step / (this.x1 - this.x0)) * this.plot.width, k = (this.merge = cw >= 2 ? 1 : Math.ceil(2 / cw)), span = s.step * k;
    const alignedStart = Math.floor(this.x0 / span) * span, alignedEnd = Math.ceil(this.x1 / span) * span;
    this.i0 = s.lower(alignedStart); this.i1 = s.lower(alignedEnd);
    const vKey = `${s.version}:${this.i0}:${this.i1}:${k}`;
    if (this.viewStore !== s || this._viewKey !== vKey) {
      this.viewStore = s; this._viewKey = vKey;
      this.buildViewColumns(s, k, span, Math.min(this.i1 - this.i0, Math.ceil((alignedEnd - alignedStart) / span) + 2));
    }
    if (this.maxCount !== this.tableMax || this.ramp !== this.tableRamp) {
      this.tableMax = this.maxCount; this.tableRamp = this.ramp;
      if (this.maxCount <= 4096) {
        const len = Math.floor(this.maxCount) + 1, table: (string | null)[] = new Array(len);
        for (let n = 0; n < len; n++) table[n] = this.colorFor(n);
        this._colorTable = table;
      } else this._colorTable = null;
    }
    const sKey = `${vKey}:${this.x0}:${this.x1}:${this.plot.left}:${this.plot.width}:${this.plot.height}:${this.showExemplars}:${this.exemplarSpacing}`;
    if (this.shownKey !== sKey) { this.shownKey = sKey; this.shown = this.thin(s); }
    if (this.hover || this.hoverExemplar) {
      this.hoverExemplar = this.hoverExemplar ? this.exemplarAt(this.pointer.x, this.pointer.y) : null;
      this.hover = this.hoverExemplar ? null : this.cellAt(this.pointer.x, this.pointer.y);
    }
  }

  private buildViewColumns(s: HeatmapStore, k: number, span: number, maxGroups: number) {
    const out: HeatmapViewColumn[] = [], B = s.buckets;
    let max = 0;
    if (k === 1) {
      for (let i = this.i0; i < this.i1; i++) {
        const c = s.column(i), counts = c.counts;
        for (let b = 0; b < B; b++) if (counts[b] > max) max = counts[b];
        out.push({ time: c.time, span: s.step, counts, total: c.total, first: i, last: i });
      }
      this.cols = out; this.maxCount = max; return;
    }
    if (this.mergeBuf.length < maxGroups * B) this.mergeBuf = new Float64Array(Math.max(maxGroups * B, 1024));
    const buf = this.mergeBuf;
    let gIdx = -1, cur: HeatmapViewColumn | null = null, off = 0;
    for (let i = this.i0; i < this.i1; i++) {
      const c = s.column(i), t = Math.floor(c.time / span) * span;
      if (!cur || cur.time !== t) {
        off = ++gIdx * B; buf.fill(0, off, off + B);
        cur = { time: t, span, counts: buf.subarray(off, off + B), total: 0, first: i, last: i };
        out.push(cur);
      }
      const src = c.counts;
      for (let b = 0; b < B; b++) { const v = (buf[off + b] += src[b]); if (v > max) max = v; }
      cur.total += c.total; cur.last = i;
    }
    this.cols = out; this.maxCount = max;
  }

  private valueTicks(s: HeatmapStore): number[] {
    const h = Math.max(1, this.height - 30), want = Math.max(2, Math.floor(h / 28));
    if (s.scale === "linear") { const ticks = scaleValueTicks(s.min, s.max, h, 28); return ticks.length ? ticks : [s.min, s.max]; }
    const all: number[] = [], e0 = Math.floor(Math.log10(s.min)), e1 = Math.min(e0 + 30, Math.ceil(Math.log10(s.max)));
    for (let e = e0; e <= e1; e++) for (const m of [1, 2, 5]) { const v = m * Math.pow(10, e); if (v >= s.min * 0.999 && v <= s.max * 1.001) all.push(v); }
    if (all.length < 2) return [s.min, s.max];
    if (all.length <= want) return all;
    const decades = all.filter((v) => Math.abs(Math.log10(v) - Math.round(Math.log10(v))) < 1e-9);
    return decades.length >= 2 ? decades : all.filter((_, i) => i % Math.ceil(all.length / want) === 0);
  }

  cellAt(x: number, y: number): { col: number; bucket: number } | null {
    const s = this.store;
    if (!s || !this.inPlot(x, y)) return null;
    const t = this.fromPx(x), lo = bsearch(this.cols.length, (m) => this.cols[m].time + this.cols[m].span > t), vc = this.cols[lo];
    if (!vc || vc.time > t) return null;
    return { col: lo, bucket: Math.max(0, Math.min(s.buckets - 1, Math.floor(((this.plot.top + this.plot.height - y) / this.plot.height) * s.buckets))) };
  }

  colorOf(count: number) {
    const t = this._colorTable;
    return t && count >= 0 && count < t.length && count === (count | 0) ? t[count] : this.colorFor(count);
  }
  private colorFor(count: number) {
    if (count <= 0 || this.maxCount <= 0) return null;
    const t = Math.log1p(count) / Math.log1p(this.maxCount);
    return this.ramp[Math.max(0, Math.min(this.ramp.length - 1, Math.round(t * (this.ramp.length - 1))))];
  }

  cellLines(h: { col: number; bucket: number }): TooltipLine[] {
    const s = this.store, c = s ? this.cols[h.col] : undefined;
    if (!s || !c) return [];
    const n = c.counts[h.bucket], when = c.span > s.step ? `${formatTimeFull(c.time, c.span, this.timeZone)} + ${formatValue(c.span, "ms")}` : formatTimeFull(c.time, s.step, this.timeZone);
    const lines: TooltipLine[] = [
      { text: `${when} · ${c.total.toLocaleString()} observations`, muted: true },
      { text: `${formatValue(s.edges[h.bucket], this.unit)} – ${formatValue(s.edges[h.bucket + 1], this.unit)}: ${n.toLocaleString()} (${c.total ? ((n / c.total) * 100).toFixed(1) : "0"}%)`, color: this.colorOf(n) ?? undefined },
    ];
    this.percentiles.forEach((q, k) => lines.push({ text: `p${+(q * 100).toFixed(1)} ${formatValue(s.quantileOf(c.counts, c.total, q), this.unit)}`, color: PERCENTILE_COLORS[k % PERCENTILE_COLORS.length] }));
    return lines;
  }
}

export function renderHeatmap(cx: Ctx2D, e: HeatmapEngine, theme: ChartTheme, path: PathFactory) {
  const s = e.store, { plot } = e, font = fontOf(theme), bottom = plot.top + plot.height;
  fillBg(cx, theme.background, e.width, e.height);
  withClip(cx, plot.left, plot.top, plot.width, plot.height, () => {
    if (!s) return;
    const key = `${e._viewKey}:${e.x0}:${e.x1}:${plot.left}:${plot.top}:${plot.width}:${plot.height}:${e.percentiles.join(",")}`;
    let cache = e._pathCache;
    if (!cache || cache.key !== key || cache.pathFn !== path || cache.ramp !== e.ramp || cache.store !== s) {
      const B = s.buckets, ch = plot.height / B, kx = plot.width / (e.x1 - e.x0), x0 = e.x0, left = plot.left;
      const table = e._colorTable, tableLen = table ? table.length : 0, batch = new RectBatch();
      for (const c of e.cols) {
        const counts = c.counts, x = left + (c.time - x0) * kx, w = Math.max(0.6, c.span * kx + 0.25);
        let run: string | null = null, from = 0;
        for (let b = 0; b <= B; b++) {
          let color: string | null = null;
          if (b < B) { const n = counts[b]; if (n > 0) color = table && n < tableLen && n === (n | 0) ? table[n] : e.colorOf(n); }
          if (color === run) continue;
          if (run) batch.add(run, x, bottom - b * ch, w, (b - from) * ch + 0.25);
          run = color; from = b;
        }
      }
      const cells: [string, unknown][] = [];
      const cap = { save() {}, restore() {}, scale() {}, fillStyle: "", globalAlpha: 1, fill(p: unknown) { cells.push([cap.fillStyle, p]); } };
      batch.fill(cap as unknown as Ctx2D, path);
      const pcts: [string, unknown][] = [];
      for (let k = 0; k < e.percentiles.length; k++) {
        const q = e.percentiles[k], chunks: string[] = [];
        let buf = "", count = 0, pen = false;
        for (const c of e.cols) {
          const f = s.quantileFractionOf(c.counts, c.total, q);
          if (f !== f) { pen = false; continue; }
          buf += `${pen ? "L" : "M"}${r1(left + (c.time + c.span * 0.5 - x0) * kx)} ${r1(bottom - f * plot.height)}`;
          pen = true;
          if (++count === 64) { chunks.push(buf); buf = ""; count = 0; }
        }
        if (buf) chunks.push(buf);
        if (chunks.length) pcts.push([PERCENTILE_COLORS[k % PERCENTILE_COLORS.length], path(chunks.length === 1 ? chunks[0] : chunks.join(""))]);
      }
      cache = e._pathCache = { key, pathFn: path, ramp: e.ramp, store: s, cells, pcts };
    }
    if (cache.cells.length) {
      cx.save();
      try { cx.scale(0.1, 0.1); for (const [color, p] of cache.cells) { cx.fillStyle = color; cx.fill(p); } } finally { cx.restore(); }
    }
    cx.lineWidth = 1.5; cx.lineJoin = "round";
    for (const [color, p] of cache.pcts) { cx.strokeStyle = color; cx.stroke(p); }
    if (e.showExemplars) {
      let ok = "", bad = "";
      for (const ex of e.shown) { const p = e.exemplarPoint(ex), d = diamondPath(p.x, p.y, 4.5); if (ex.error) bad += d; else ok += d; }
      drawDiamonds(cx, path, ok, theme.surface, theme.text, 1.25);
      drawDiamonds(cx, path, bad, theme.surface, theme.error ?? ERROR_COLOR, 1.25);
    }
  });
  cx.font = font; cx.fillStyle = theme.muted; cx.textAlign = "right"; cx.textBaseline = "middle";
  for (const v of e.yTicks) cx.fillText(formatValue(v, e.unit), plot.left - 6, r1(e.toPy(v)));
  drawXAxisTicks(cx, e.xTicks, (v) => e.toPx(v), bottom + Math.round(theme.fontSize * 0.5), e.width, font);
}

export function renderHeatmapOverlay(cx: Ctx2D, e: HeatmapEngine, theme: ChartTheme) {
  const s = e.store, { plot } = e;
  if (!s) return;
  const hx = e.hoverExemplar;
  if (hx) {
    const errColor = theme.error ?? ERROR_COLOR, { x, y } = e.exemplarPoint(hx);
    cx.strokeStyle = hx.error ? errColor : theme.text; cx.lineWidth = 2;
    cx.beginPath(); cx.moveTo(r1(x), r1(y - 7)); cx.lineTo(r1(x + 7), r1(y)); cx.lineTo(r1(x), r1(y + 7)); cx.lineTo(r1(x - 7), r1(y)); cx.closePath(); cx.stroke();
    drawTooltip(cx, theme, e.exemplarLines(hx, errColor), e.pointer.x, e.pointer.y, e.width, e.height);
    return;
  }
  const h = e.hover, c = h ? e.cols[h.col] : undefined;
  if (h && c) {
    const cw = Math.max(2, (c.span / (e.x1 - e.x0)) * plot.width), ch = plot.height / s.buckets;
    cx.strokeStyle = theme.text; cx.lineWidth = 1.5;
    cx.beginPath(); cx.rect(r1(e.toPx(c.time)), r1(plot.top + plot.height - (h.bucket + 1) * ch), r1(cw), r1(ch)); cx.stroke();
    drawTooltip(cx, theme, e.cellLines(h), e.pointer.x, e.pointer.y, e.width, e.height);
  } else if (e.syncTime !== null) {
    const x = e.toPx(e.syncTime);
    if (x >= plot.left && x <= plot.left + plot.width) drawDashedLine(cx, crisp(x), plot.top, crisp(x), plot.top + plot.height, theme.cursor);
  }
}
