/**
 * Columnar time series storage with a min/max pyramid (8^L blocks) and an M4 SVG path tracer.
 * Pure TypeScript (zero NSH imports); hot loops use `var` locals and chunked string assembly for QuickJS.
 */
import { bsearchNum, Observable } from "./draw";

const FAN_BITS = 3, FAN = 1 << FAN_BITS, MASK = FAN - 1, MAX_LEVELS = 10;

export interface SeriesStore {
  readonly version: number;
  readonly seriesCount: number;
  length(): number;
  x(i: number): number;
  y(s: number, i: number): number;
  lowerBound(x: number): number;
  upperBound(x: number): number;
  nearest(x: number): number;
  extent(s: number, i0: number, i1: number): [number, number];
  rangeExtent?(x0: number, x1: number, series: number[]): [number, number];
  trace(s: number, o: TraceOptions): string;
  traceBatch?(shared: number[], specs: number[]): string[];
  readonly stats?: TraceStats;
  subscribe(fn: () => void): () => void;
}

export interface TraceOptions {
  x0: number; x1: number; y0: number; y1: number;
  left: number; top: number; width: number; height: number;
  density?: number; baseline?: number; spanGaps?: boolean; step?: boolean; scale?: number;
}

export interface TraceStats { samples: number; points: number; decimated: boolean; }
export interface TimeSeriesOptions { series?: number; capacity?: number; maxPoints?: number; }

function grow(a: Float64Array, cap: number): Float64Array { const b = new Float64Array(cap); b.set(a); return b; }

/** Copies `count` items from `src[srcOff..]` into `dst[dstOff..]`, turning null/undefined into NaN and padding with NaN. */
export function copySlice(dst: Float64Array, dstOff: number, src: ArrayLike<number> | undefined, srcOff: number, count: number): void {
  if (!src || srcOff >= src.length) { dst.fill(NaN, dstOff, dstOff + count); return; }
  const m = Math.min(count, src.length - srcOff);
  if (ArrayBuffer.isView(src)) {
    const view = src as unknown as Float64Array;
    dst.set(srcOff === 0 && m === view.length ? view : view.subarray(srcOff, srcOff + m), dstOff);
  } else {
    for (let i = 0; i < m; i++) { const v = src[srcOff + i]; dst[dstOff + i] = v === null || v === undefined ? NaN : v; }
  }
  if (m < count) dst.fill(NaN, dstOff + m, dstOff + count);
}

/** Columnar TypeScript store with monotonic times, a min/max pyramid, and M4 tracing. */
export class TimeSeries extends Observable implements SeriesStore {
  readonly seriesCount: number;
  readonly stats: TraceStats = { samples: 0, points: 0, decimated: false };
  private n = 0;
  private cap: number;
  private xs: Float64Array;
  private ys: Float64Array[] = [];
  private mins: Float64Array[][] = [];
  private maxs: Float64Array[][] = [];
  private levels = 0;
  private readonly maxPoints: number;
  private extentOut: [number, number] = [Infinity, -Infinity];

  constructor(options: TimeSeriesOptions = {}) {
    super();
    const { series: s, maxPoints: mp, capacity: c } = options;
    this.seriesCount = s !== undefined && Number.isFinite(s) ? Math.max(1, Math.floor(s)) : 1;
    this.maxPoints = mp !== undefined && Number.isFinite(mp) && mp >= 1 ? Math.floor(mp) : Infinity;
    this.cap = c !== undefined && Number.isFinite(c) ? Math.max(16, Math.floor(c)) : 1024;
    this.xs = new Float64Array(this.cap);
    for (let i = 0; i < this.seriesCount; i++) {
      this.ys.push(new Float64Array(this.cap));
      this.mins.push([]);
      this.maxs.push([]);
    }
  }

  static from(x: ArrayLike<number>, ys: ArrayLike<number>[], options: Omit<TimeSeriesOptions, "series"> = {}) {
    const cap = options.capacity !== undefined && Number.isFinite(options.capacity) ? Math.max(options.capacity, x.length) : x.length;
    const t = new TimeSeries({ ...options, series: ys.length, capacity: cap });
    t.setData(x, ys);
    return t;
  }

  length() { return this.n; }
  x(i: number) { return this.xs[i]; }
  y(s: number, i: number) { return this.ys[s][i]; }
  times(): Float64Array { return this.xs.subarray(0, this.n); }
  values(s: number): Float64Array { return this.ys[s].subarray(0, this.n); }
  lowerBound(x: number) { return bsearchNum(this.xs, x, this.n); }
  upperBound(x: number) { return bsearchNum(this.xs, x, this.n, true); }

  nearest(x: number) {
    const n = this.n;
    if (n === 0) return -1;
    const i = this.lowerBound(x);
    if (i <= 0) return 0;
    if (i >= n) return n - 1;
    return x - this.xs[i - 1] <= this.xs[i] - x ? i - 1 : i;
  }

  private reserve(n: number) {
    if (n <= this.cap) return;
    let cap = this.cap;
    while (cap < n) cap *= 2;
    this.cap = cap;
    this.xs = grow(this.xs, cap);
    for (let s = 0; s < this.seriesCount; s++) this.ys[s] = grow(this.ys[s], cap);
  }

  setData(x: ArrayLike<number>, ys: ArrayLike<number>[]) {
    const total = x.length, skip = total > this.maxPoints ? total - this.maxPoints : 0, n = total - skip;
    this.reserve(n);
    copySlice(this.xs, 0, x, skip, n);
    for (let s = 0; s < this.seriesCount; s++) copySlice(this.ys[s], 0, ys[s], skip, n);
    this.n = n;
    this.rebuild(0);
    this.notify("nsh-o11y: TimeSeries subscriber failed");
  }

  append(x: number | ArrayLike<number>, ys: ArrayLike<number> | ArrayLike<number>[]) {
    const start = this.n;
    if (typeof x === "number") {
      this.reserve(start + 1);
      this.xs[start] = x;
      const row = ys as ArrayLike<number>;
      for (let s = 0; s < this.seriesCount; s++) { const v = row[s]; this.ys[s][start] = v === undefined || v === null ? NaN : v; }
      this.n = start + 1;
    } else {
      const k = x.length;
      if (k === 0) return;
      if (k >= this.maxPoints) { this.setData(x, ys as ArrayLike<number>[]); return; }
      this.reserve(start + k);
      copySlice(this.xs, start, x, 0, k);
      const cols = ys as ArrayLike<number>[];
      for (let s = 0; s < this.seriesCount; s++) copySlice(this.ys[s], start, cols[s], 0, k);
      this.n = start + k;
    }
    this.extend(start);
    this.trim();
    this.notify("nsh-o11y: TimeSeries subscriber failed");
  }

  clear() { this.n = 0; this.rebuild(0); this.notify("nsh-o11y: TimeSeries subscriber failed"); }

  private shiftFront(drop: number) {
    this.xs.copyWithin(0, drop, this.n);
    for (let s = 0; s < this.seriesCount; s++) this.ys[s].copyWithin(0, drop, this.n);
    this.n -= drop;
  }

  private trim() {
    const over = this.n - this.maxPoints;
    if (over <= 0) return;
    const slop = Math.max(64, Math.floor(this.maxPoints / 8));
    if (over < slop) return;
    if (over >= this.maxPoints) { this.shiftFront(over); this.rebuild(0); return; }
    const maxBlock = Math.min(slop, over);
    let keep = 0;
    while (keep < this.levels && (FAN << (FAN_BITS * keep)) <= maxBlock) keep++;
    const drop = over - (over % (1 << (FAN_BITS * keep)));
    this.shiftFront(drop);
    if (keep === 0 || drop === 0) { this.rebuild(0); return; }
    const validKeep = Math.min(keep, this.levelsFor(this.n));
    for (let s = 0; s < this.seriesCount; s++) {
      for (let L = 1; L <= validKeep; L++) {
        const shift = drop >>> (FAN_BITS * L), count = this.blocks(L);
        this.mins[s][L - 1].copyWithin(0, shift, shift + count);
        this.maxs[s][L - 1].copyWithin(0, shift, shift + count);
      }
    }
    this.rebuild(validKeep);
  }

  private blocks(L: number) { return (this.n + (1 << (FAN_BITS * L)) - 1) >>> (FAN_BITS * L); }
  private levelsFor(n: number) { let L = 0; while (n > 1 << (FAN_BITS * L) && L < MAX_LEVELS) L++; return L; }

  private ensureLevel(s: number, L: number, count: number) {
    const mins = this.mins[s], maxs = this.maxs[s];
    if (mins.length < L) {
      const cap = Math.max(8, count * 2);
      mins.push(new Float64Array(cap)); maxs.push(new Float64Array(cap));
    } else if (mins[L - 1].length < count) {
      let cap = mins[L - 1].length;
      while (cap < count) cap *= 2;
      mins[L - 1] = grow(mins[L - 1], cap); maxs[L - 1] = grow(maxs[L - 1], cap);
    }
  }

  /** Folds blocks `[from..count)` at pyramid level `L` from level `L - 1` (L1 unrolled by 8). */
  private foldLevel(s: number, L: number, from: number) {
    var srcLen = L === 1 ? this.n : this.blocks(L - 1), count = (srcLen + MASK) >>> FAN_BITS;
    this.ensureLevel(s, L, count);
    var mn = this.mins[s][L - 1], mx = this.maxs[s][L - 1];
    if (L === 1) {
      var y = this.ys[s], full = srcLen >>> FAN_BITS, i = from << FAN_BITS;
      for (var b = from; b < full; b++, i += 8) {
        var lo = Infinity, hi = -Infinity;
        var v = y[i]; if (v < lo) lo = v; if (v > hi) hi = v;
        v = y[i + 1]; if (v < lo) lo = v; if (v > hi) hi = v;
        v = y[i + 2]; if (v < lo) lo = v; if (v > hi) hi = v;
        v = y[i + 3]; if (v < lo) lo = v; if (v > hi) hi = v;
        v = y[i + 4]; if (v < lo) lo = v; if (v > hi) hi = v;
        v = y[i + 5]; if (v < lo) lo = v; if (v > hi) hi = v;
        v = y[i + 6]; if (v < lo) lo = v; if (v > hi) hi = v;
        v = y[i + 7]; if (v < lo) lo = v; if (v > hi) hi = v;
        mn[b] = lo; mx[b] = hi;
      }
      if (full < count) {
        var lo = Infinity, hi = -Infinity;
        for (var j = full << FAN_BITS; j < srcLen; j++) { var v = y[j]; if (v < lo) lo = v; if (v > hi) hi = v; }
        mn[full] = lo; mx[full] = hi;
      }
    } else {
      var cmn = this.mins[s][L - 2], cmx = this.maxs[s][L - 2];
      for (var b = from; b < count; b++) {
        var lo = Infinity, hi = -Infinity, end = Math.min(srcLen, (b + 1) << FAN_BITS);
        for (var j = b << FAN_BITS; j < end; j++) { var u = cmn[j], w = cmx[j]; if (u < lo) lo = u; if (w > hi) hi = w; }
        mn[b] = lo; mx[b] = hi;
      }
    }
  }

  private rebuild(from: number) {
    const levels = this.levelsFor(this.n);
    for (let s = 0; s < this.seriesCount; s++) {
      if (this.mins[s].length > levels) { this.mins[s].length = levels; this.maxs[s].length = levels; }
      for (let L = Math.min(from, this.mins[s].length) + 1; L <= levels; L++) this.foldLevel(s, L, 0);
    }
    this.levels = levels;
  }

  private extend(start: number) {
    if (start >= this.n) return;
    const levels = this.levelsFor(this.n), old = this.levels, upd = Math.min(levels, old);
    for (let s = 0; s < this.seriesCount; s++) {
      let first = start;
      for (let L = 1; L <= upd; L++) { first >>>= FAN_BITS; this.foldLevel(s, L, first); }
    }
    if (levels > old) this.rebuild(old);
  }

  extent(s: number, i0: number, i1: number): [number, number] {
    if (!Number.isFinite(s) || i0 !== i0 || i1 !== i1) return [Infinity, -Infinity];
    const si = Math.floor(s);
    if (si < 0 || si >= this.seriesCount) return [Infinity, -Infinity];
    this.rangeMinMax(si, i0 <= 0 ? 0 : i0 >= this.n ? this.n : Math.floor(i0), i1 <= 0 ? 0 : i1 >= this.n ? this.n : Math.floor(i1));
    return [this.extentOut[0], this.extentOut[1]];
  }

  private rangeMinMax(s: number, a: number, b: number) {
    var lo = Infinity, hi = -Infinity, y = this.ys[s], mins = this.mins[s], maxs = this.maxs[s], top = this.levels, L = 0;
    while (a < b) {
      var mn = L === 0 ? y : mins[L - 1], mx = L === 0 ? y : maxs[L - 1];
      if (L < top && b - a >= FAN * 2) {
        while ((a & MASK) !== 0) { var u = mn[a], w = mx[a++]; if (u < lo) lo = u; if (w > hi) hi = w; }
        while ((b & MASK) !== 0) { var u = mn[--b], w = mx[b]; if (u < lo) lo = u; if (w > hi) hi = w; }
        a >>>= FAN_BITS; b >>>= FAN_BITS; L++;
      } else {
        for (; a < b; a++) { var u = mn[a], w = mx[a]; if (u < lo) lo = u; if (w > hi) hi = w; }
      }
    }
    this.extentOut[0] = lo; this.extentOut[1] = hi;
  }

  trace(s: number, o: TraceOptions): string {
    var n = this.n, stats = this.stats;
    stats.samples = 0; stats.points = 0; stats.decimated = false;
    if (
      n === 0 || !(s >= 0 && s < this.seriesCount) || !(o.x1 > o.x0) || !(o.width > 0) || !(o.height > 0) ||
      !Number.isFinite(o.x0) || !Number.isFinite(o.x1) || !Number.isFinite(o.y0) || !Number.isFinite(o.y1) ||
      !Number.isFinite(o.left) || !Number.isFinite(o.top) || !Number.isFinite(o.width) || !Number.isFinite(o.height)
    ) return "";
    var xs = this.xs, y = this.ys[s], x0 = o.x0, left = o.left;
    var S = o.scale !== undefined && Number.isFinite(o.scale) && o.scale > 0 ? o.scale : 0;
    var intMode = S > 0, mul = intMode ? S : 10;
    var kx = o.width / (o.x1 - x0), ky = o.y1 === o.y0 ? 0 : o.height / (o.y1 - o.y0);
    var bottom = o.top + o.height, yb = o.y0;
    var midY = Math.round((o.top + o.height / 2) * mul); if (!intMode) midY /= 10;
    var baseline = o.baseline !== undefined && Number.isFinite(o.baseline) ? Math.round(o.baseline * mul) : NaN;
    if (!intMode && baseline === baseline) baseline /= 10;
    var fill = baseline === baseline, spanGaps = !!o.spanGaps, step = !!o.step;
    var i0 = this.lowerBound(x0); if (i0 > 0) i0--;
    var i1 = this.upperBound(o.x1); if (i1 < n) i1++;
    stats.samples = i1 - i0;
    var density = o.density !== undefined && Number.isFinite(o.density) && o.density > 0 ? o.density : 1;
    var cols = Math.max(1, Math.ceil(o.width * density));
    var chunks: string[] | null = null, buf = "", points = 0, open = false, runX = 0;
    if (i1 - i0 <= cols * 2) {
      for (var i = i0; i < i1; i++) {
        var v = y[i];
        if (v !== v) { if (!spanGaps && open) { if (fill) buf += "V" + baseline + "H" + runX + "Z"; open = false; } continue; }
        var px = Math.round((left + (xs[i] - x0) * kx) * mul);
        var py = ky === 0 ? midY : Math.round((bottom - (v - yb) * ky) * mul);
        if (!intMode) { px /= 10; if (ky !== 0) py /= 10; }
        if (!open) { buf += fill ? "M" + px + " " + baseline + "V" + py : "M" + px + " " + py; open = true; runX = px; }
        else buf += step ? "H" + px + "V" + py : "L" + px + " " + py;
        points++;
        if (buf.length > 1024) { (chunks ??= []).push(buf); buf = ""; }
      }
    } else {
      stats.decimated = true;
      var colW = (o.x1 - x0) / cols, pxW = o.width / cols, a = i0, out = this.extentOut;
      if (xs[a] < x0) {
        if (y[a] === y[a]) {
          var px = Math.round((left + (xs[a] - x0) * kx) * mul);
          var py = ky === 0 ? midY : Math.round((bottom - (y[a] - yb) * ky) * mul);
          if (!intMode) { px /= 10; if (ky !== 0) py /= 10; }
          buf += fill ? "M" + px + " " + baseline + "V" + py : "M" + px + " " + py;
          open = true; runX = px; points++;
        }
        a++;
      }
      var c0 = a < i1 ? Math.floor((xs[a] - x0) / colW) : cols + 1;
      for (var c = c0 > 0 ? c0 : 0; c <= cols && a < i1; c++) {
        var b: number;
        if (c === cols) b = i1;
        else {
          var edge = x0 + (c + 1) * colW, guess = a + Math.floor((i1 - a) / (cols - c + 1));
          if (guess >= i1) guess = i1 - 1;
          var lo2 = a, hi2 = i1, stride = 1;
          if (xs[guess] < edge) {
            lo2 = hi2 = guess + 1;
            while (hi2 < i1 && xs[hi2] < edge) { lo2 = hi2 + 1; hi2 += stride; stride *= 2; }
            if (hi2 > i1) hi2 = i1;
          } else {
            hi2 = guess; lo2 = guess - 1;
            while (lo2 > a && xs[lo2] >= edge) { hi2 = lo2; lo2 -= stride; stride *= 2; }
            if (lo2 < a) lo2 = a;
          }
          while (lo2 < hi2) { var mid = (lo2 + hi2) >>> 1; if (xs[mid] < edge) lo2 = mid + 1; else hi2 = mid; }
          b = lo2;
        }
        if (b === a) continue;
        var px = Math.round((c === cols ? left + (xs[b - 1] - x0) * kx : left + (c + 0.5) * pxW) * mul);
        if (!intMode) px /= 10;
        var first = y[a], last = y[b - 1], lo: number, hi: number;
        if (b - a === 1) { lo = first; hi = first; }
        else { this.rangeMinMax(s, a, b); lo = out[0]; hi = out[1]; }
        a = b;
        if (!(lo <= hi)) { if (!spanGaps && open) { if (fill) buf += "V" + baseline + "H" + runX + "Z"; open = false; } continue; }
        var yFirst = midY, yLo = midY, yHi = midY, yLast = midY;
        if (ky !== 0) {
          yFirst = Math.round((bottom - ((first === first ? first : lo) - yb) * ky) * mul);
          yLo = Math.round((bottom - (lo - yb) * ky) * mul);
          yHi = Math.round((bottom - (hi - yb) * ky) * mul);
          yLast = Math.round((bottom - ((last === last ? last : hi) - yb) * ky) * mul);
          if (!intMode) { yFirst /= 10; yLo /= 10; yHi /= 10; yLast /= 10; }
        }
        if (!open) { buf += fill ? "M" + px + " " + baseline + "V" + yFirst : "M" + px + " " + yFirst; open = true; runX = px; }
        else buf += step ? "H" + px + "V" + yFirst : "L" + px + " " + yFirst;
        points++;
        if (yLo !== yHi) {
          if (yFirst !== yLo) { buf += "V" + yLo; points++; }
          buf += "V" + yHi; points++;
          if (yLast !== yHi) { buf += "V" + yLast; points++; }
        } else if (yLast !== yFirst) { buf += "V" + yLast; points++; }
        if (buf.length > 1024) { (chunks ??= []).push(buf); buf = ""; }
      }
    }
    if (open && fill) buf += "V" + baseline + "H" + runX + "Z";
    stats.points = points;
    return chunks ? (chunks.push(buf), chunks.join("")) : buf;
  }
}
