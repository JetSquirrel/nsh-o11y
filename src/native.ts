/**
 * Optional Rust backend (`native/`, imported as `nsh-o11y/native`). Pure TS (zero NSH imports).
 * Register once via `setNativeBackend(native)`; without it, `createTimeSeries` uses `TimeSeries`.
 */
import { Observable } from "./draw";
import { copySlice, TimeSeries, type SeriesStore, type TimeSeriesOptions, type TraceOptions, type TraceStats } from "./store";

export interface NativeSeriesBuffer {
  seriesCount(): number; length(): number; reserve?(additional: number): void;
  setData(x: Uint8Array, ys: Uint8Array): void; append(x: Uint8Array, ys: Uint8Array): void; appendRow(x: number, ys: number[]): void;
  clear(): void; release?(): void;
  x(i: number): number; y(s: number, i: number): number; row(i: number): number[];
  lowerBound(x: number): number; upperBound(x: number): number; nearest(x: number): number;
  extent(s: number, i0: number, i1: number): number[];
  rangeExtent?(x0: number, x1: number, series: number[]): number[];
  trace(s: number, o: number[]): string;
  traceBatch?(shared: number[], specs: number[]): string[];
  stats(): number[];
}

export interface NativeBackend { SeriesBuffer: new (series: number, maxPoints: number) => NativeSeriesBuffer; }

let backend: NativeBackend | null = null;
export function setNativeBackend(native: NativeBackend | null) { backend = native; }
export function nativeBackend(): NativeBackend | null { return backend; }

export interface WritableSeriesStore extends SeriesStore {
  append(x: number | ArrayLike<number>, ys: ArrayLike<number> | ArrayLike<number>[]): void;
  setData(x: ArrayLike<number>, ys: ArrayLike<number>[]): void;
  clear(): void;
  dispose?(): void;
  readonly backend: "ts" | "rust";
  readonly stats: TraceStats;
}

const toBytes = (f: Float64Array, len = f.byteLength) => new Uint8Array(f.buffer, f.byteOffset, len);

function bytes(values: ArrayLike<number>): Uint8Array {
  if (values instanceof Float64Array) return toBytes(values);
  const f = new Float64Array(values.length);
  copySlice(f, 0, values, 0, values.length);
  return toBytes(f);
}

function packColumns(ys: ArrayLike<number>[], series: number, k: number): Uint8Array {
  if (series === 1 && ys[0] instanceof Float64Array && ys[0].length >= k) return toBytes(ys[0], k * 8);
  const f = new Float64Array(series * k);
  for (let s = 0; s < series; s++) copySlice(f, s * k, ys[s], 0, k);
  return toBytes(f);
}

/** A store whose samples live in Rust, using batched FFI (`rangeExtent`, `traceBatch`) when available. */
export class NativeTimeSeries extends Observable implements WritableSeriesStore {
  readonly backend = "rust" as const;
  readonly seriesCount: number;
  readonly stats: TraceStats = { samples: 0, points: 0, decimated: false };
  private buf: NativeSeriesBuffer;
  private n = 0;
  private opts = new Array<number>(13);
  private sh = new Array<number>(8);
  private sp = new Array<number>(6);
  private rowBuf: number[];

  constructor(native: NativeBackend, options: TimeSeriesOptions = {}) {
    super();
    const { series: s, maxPoints: mp, capacity: cap } = options;
    this.buf = new native.SeriesBuffer(
      s !== undefined && Number.isFinite(s) ? Math.max(1, Math.floor(s)) : 1,
      mp !== undefined && Number.isFinite(mp) && mp >= 1 ? Math.floor(mp) : 0,
    );
    this.seriesCount = this.buf.seriesCount();
    this.rowBuf = new Array<number>(this.seriesCount);
    if (cap !== undefined && Number.isFinite(cap) && cap > 0 && this.buf.reserve) this.buf.reserve(Math.floor(cap));
  }

  private changed() { this.n = this.buf.length(); this.notify("nsh-o11y: NativeTimeSeries subscriber failed"); }

  setData(x: ArrayLike<number>, ys: ArrayLike<number>[]) {
    this.buf.setData(bytes(x), packColumns(ys, this.seriesCount, x.length));
    this.changed();
  }

  append(x: number | ArrayLike<number>, ys: ArrayLike<number> | ArrayLike<number>[]) {
    if (typeof x === "number") {
      const row = ys as ArrayLike<number>, vals = this.rowBuf;
      for (let s = 0; s < this.seriesCount; s++) { const v = row[s]; vals[s] = v === undefined || v === null ? NaN : v; }
      this.buf.appendRow(x, vals);
    } else {
      if (x.length === 0) return;
      this.buf.append(bytes(x), packColumns(ys as ArrayLike<number>[], this.seriesCount, x.length));
    }
    this.changed();
  }

  clear() { this.buf.clear(); this.changed(); }
  dispose() { if (this.buf.release) this.buf.release(); else this.buf.clear(); this.n = 0; this.listeners.clear(); }
  length() { return this.n; }
  x(i: number) { return this.buf.x(i); }
  y(s: number, i: number) { return this.buf.y(s, i); }
  lowerBound(x: number) { return this.buf.lowerBound(x); }
  upperBound(x: number) { return this.buf.upperBound(x); }
  nearest(x: number) { return this.buf.nearest(x); }
  extent(s: number, i0: number, i1: number): [number, number] { const e = this.buf.extent(s, i0, i1); return [e[0], e[1]]; }

  rangeExtent(x0: number, x1: number, series: number[]): [number, number] {
    if (this.n === 0 || series.length === 0) return [Infinity, -Infinity];
    if (this.buf.rangeExtent) { const e = this.buf.rangeExtent(x0, x1, series); return [e[0], e[1]]; }
    let i0 = this.buf.lowerBound(x0), i1 = this.buf.upperBound(x1), lo = Infinity, hi = -Infinity;
    if (i0 > 0) i0--;
    if (i1 < this.n) i1++;
    for (let k = 0; k < series.length; k++) { const e = this.buf.extent(series[k], i0, i1); if (e[0] < lo) lo = e[0]; if (e[1] > hi) hi = e[1]; }
    return [lo, hi];
  }

  private parseBatchStats(meta: string | undefined) {
    if (!meta) return;
    const c1 = meta.indexOf(","), c2 = meta.indexOf(",", c1 + 1);
    this.stats.samples = +meta.slice(0, c1);
    this.stats.points = +meta.slice(c1 + 1, c2);
    this.stats.decimated = meta.charCodeAt(c2 + 1) === 49;
  }

  traceBatch(shared: number[], specs: number[]): string[] {
    if (this.buf.traceBatch) { const res = this.buf.traceBatch(shared, specs); this.parseBatchStats(res.pop()); return res; }
    const out: string[] = [];
    let samples = 0, points = 0, decimated = false;
    for (let i = 0; i < specs.length; i += 6) {
      out.push(this.trace(specs[i], {
        x0: shared[0], x1: shared[1], left: shared[2], top: shared[3], width: shared[4], height: shared[5],
        density: shared[6], scale: shared[7], y0: specs[i + 1], y1: specs[i + 2], baseline: specs[i + 3],
        spanGaps: specs[i + 4] !== 0, step: specs[i + 5] !== 0,
      }));
      samples += this.stats.samples; points += this.stats.points; decimated ||= this.stats.decimated;
    }
    this.stats.samples = samples; this.stats.points = points; this.stats.decimated = decimated;
    return out;
  }

  trace(s: number, o: TraceOptions): string {
    if (this.buf.traceBatch) {
      const sh = this.sh, sp = this.sp;
      sh[0] = o.x0; sh[1] = o.x1; sh[2] = o.left; sh[3] = o.top; sh[4] = o.width; sh[5] = o.height; sh[6] = o.density ?? 1; sh[7] = o.scale ?? 0;
      sp[0] = s; sp[1] = o.y0; sp[2] = o.y1; sp[3] = o.baseline ?? NaN; sp[4] = o.spanGaps ? 1 : 0; sp[5] = o.step ? 1 : 0;
      const res = this.buf.traceBatch(sh, sp);
      this.parseBatchStats(res[1]);
      return res[0];
    }
    const a = this.opts;
    a[0] = o.x0; a[1] = o.x1; a[2] = o.y0; a[3] = o.y1; a[4] = o.left; a[5] = o.top; a[6] = o.width; a[7] = o.height;
    a[8] = o.density ?? 1; a[9] = o.baseline ?? NaN; a[10] = o.spanGaps ? 1 : 0; a[11] = o.step ? 1 : 0; a[12] = o.scale ?? 0;
    const d = this.buf.trace(s, a), st = this.buf.stats();
    this.stats.samples = st[0]; this.stats.points = st[1]; this.stats.decimated = st[2] !== 0;
    return d;
  }
}

class TsStore extends TimeSeries implements WritableSeriesStore { readonly backend = "ts" as const; }

export function createTimeSeries(options: TimeSeriesOptions & { backend?: "auto" | "ts" | "rust" } = {}): WritableSeriesStore {
  const want = options.backend ?? "auto";
  if (want !== "ts" && backend) return new NativeTimeSeries(backend, options);
  if (want === "rust") throw new Error("nsh-o11y: no Rust backend registered (setNativeBackend)");
  return new TsStore(options);
}
