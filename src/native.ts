/**
 * The optional Rust backend (`native/`, imported as `nsh-o11y/native`). An app that adds the nsh-o11y
 * nshm registers it once; from then on `createTimeSeries` keeps samples in Rust:
 *
 * ```ts
 * import * as native from "nsh-o11y/native";
 * import { setNativeBackend } from "nsh-o11y";
 * setNativeBackend(native);
 * ```
 *
 * Without it nothing changes: the TypeScript store runs. nsh-o11y never imports the crate itself, so apps
 * without Rust (and pure-TS hosts such as the tests) keep working.
 */
import { TimeSeries, type SeriesStore, type TimeSeriesOptions, type TraceOptions, type TraceStats } from "./store";

/** What `nsh-o11y/native`'s `SeriesBuffer` offers (see `native/src/lib.rs`). */
export interface NativeSeriesBuffer {
  seriesCount(): number;
  length(): number;
  reserve?(additional: number): void;
  setData(x: Uint8Array, ys: Uint8Array): void;
  append(x: Uint8Array, ys: Uint8Array): void;
  appendRow(x: number, ys: number[]): void;
  clear(): void;
  /** Frees every sample's memory now; the buffer stays usable. */
  release?(): void;
  x(i: number): number;
  y(s: number, i: number): number;
  row(i: number): number[];
  lowerBound(x: number): number;
  upperBound(x: number): number;
  nearest(x: number): number;
  extent(s: number, i0: number, i1: number): number[];
  trace(s: number, o: number[]): string;
  stats(): number[];
}

/** The module `nsh-o11y/native` exports. */
export interface NativeBackend {
  SeriesBuffer: new (series: number, maxPoints: number) => NativeSeriesBuffer;
}

let backend: NativeBackend | null = null;

/** Uses the Rust backend for the stores made from now on (null goes back to TypeScript). */
export function setNativeBackend(native: NativeBackend | null) {
  backend = native;
}

/** The registered backend, or null. */
export function nativeBackend(): NativeBackend | null {
  return backend;
}

/** The writing side every store from `createTimeSeries` has, on top of what charts read. */
export interface WritableSeriesStore extends SeriesStore {
  /** One sample (`append(t, [a, b])`) or several (`append([t0, t1], [[a0, a1], [b0, b1]])`). */
  append(x: number | ArrayLike<number>, ys: ArrayLike<number> | ArrayLike<number>[]): void;
  /** Replaces everything. */
  setData(x: ArrayLike<number>, ys: ArrayLike<number>[]): void;
  clear(): void;
  /** Releases backing storage and clears subscribers (optional; implemented by native stores). */
  dispose?(): void;
  /** Where the samples live. */
  readonly backend: "ts" | "rust";
  readonly stats: TraceStats;
}

/** Indices into the flat numeric options array expected by `NativeSeriesBuffer.trace`. */
const OPT_X0 = 0;
const OPT_X1 = 1;
const OPT_Y0 = 2;
const OPT_Y1 = 3;
const OPT_LEFT = 4;
const OPT_TOP = 5;
const OPT_WIDTH = 6;
const OPT_HEIGHT = 7;
const OPT_DENSITY = 8;
const OPT_BASELINE = 9;
const OPT_SPAN_GAPS = 10;
const OPT_STEP = 11;
const OPT_SCALE = 12;
const OPT_LEN = 13;

function bytes(values: ArrayLike<number>): Uint8Array {
  if (values instanceof Float64Array) {
    return new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
  }
  const f = new Float64Array(values.length);
  if (ArrayBuffer.isView(values)) {
    f.set(values as unknown as ArrayLike<number>);
  } else {
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      f[i] = v === null || v === undefined ? NaN : v;
    }
  }
  return new Uint8Array(f.buffer, f.byteOffset, f.byteLength);
}

/** Series one after another, `k` values each, as f64 bytes. */
function packColumns(ys: ArrayLike<number>[], series: number, k: number): Uint8Array {
  if (series === 1 && ys[0] instanceof Float64Array && ys[0].length >= k) {
    const col = ys[0];
    return new Uint8Array(col.buffer, col.byteOffset, k * 8);
  }
  const f = new Float64Array(series * k);
  for (let s = 0; s < series; s++) {
    const off = s * k;
    const col = ys[s];
    if (!col) {
      f.fill(NaN, off, off + k);
      continue;
    }
    const m = Math.min(k, col.length);
    if (col instanceof Float64Array) {
      f.set(m === col.length ? col : col.subarray(0, m), off);
    } else if (ArrayBuffer.isView(col)) {
      const view = col as unknown as Float64Array;
      f.set(m === view.length ? view : view.subarray(0, m), off);
    } else {
      for (let i = 0; i < m; i++) {
        const v = col[i];
        f[off + i] = v === null || v === undefined ? NaN : v;
      }
    }
    if (m < k) f.fill(NaN, off + m, off + k);
  }
  return new Uint8Array(f.buffer, f.byteOffset, f.byteLength);
}

/** A store whose samples live in Rust. */
export class NativeTimeSeries implements WritableSeriesStore {
  readonly backend = "rust" as const;
  readonly seriesCount: number;
  readonly stats: TraceStats = { samples: 0, points: 0, decimated: false };
  version = 0;
  private buf: NativeSeriesBuffer;
  private listeners = new Set<() => void>();
  private n = 0;
  private opts = new Array<number>(OPT_LEN);
  private rowBuf: number[];

  constructor(native: NativeBackend, options: TimeSeriesOptions = {}) {
    const wantSeries = Math.max(1, Math.floor(options.series ?? 1));
    const mp = options.maxPoints;
    const maxPoints = mp !== undefined && Number.isFinite(mp) && mp >= 1 ? Math.floor(mp) : 0;
    this.buf = new native.SeriesBuffer(wantSeries, maxPoints);
    this.seriesCount = this.buf.seriesCount();
    this.rowBuf = new Array<number>(this.seriesCount);
    const cap = options.capacity;
    if (cap !== undefined && Number.isFinite(cap) && cap > 0 && this.buf.reserve) {
      this.buf.reserve(Math.floor(cap));
    }
  }

  private changed() {
    this.n = this.buf.length();
    this.version++;
    for (const fn of this.listeners) {
      try {
        fn();
      } catch (err) {
        console.error("nsh-o11y: NativeTimeSeries subscriber failed", err);
      }
    }
  }

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  setData(x: ArrayLike<number>, ys: ArrayLike<number>[]) {
    this.buf.setData(bytes(x), packColumns(ys, this.seriesCount, x.length));
    this.changed();
  }

  append(x: number | ArrayLike<number>, ys: ArrayLike<number> | ArrayLike<number>[]) {
    if (typeof x === "number") {
      const row = ys as ArrayLike<number>;
      const vals = this.rowBuf;
      for (let s = 0; s < this.seriesCount; s++) {
        const v = row[s];
        vals[s] = v === undefined || v === null ? NaN : v;
      }
      this.buf.appendRow(x, vals);
    } else {
      if (x.length === 0) return;
      this.buf.append(bytes(x), packColumns(ys as ArrayLike<number>[], this.seriesCount, x.length));
    }
    this.changed();
  }

  clear() {
    this.buf.clear();
    this.changed();
  }

  dispose() {
    if (this.buf.release) this.buf.release();
    else this.buf.clear();
    this.n = 0;
    this.listeners.clear();
  }

  length() {
    return this.n;
  }

  x(i: number) {
    return this.buf.x(i);
  }

  y(s: number, i: number) {
    return this.buf.y(s, i);
  }

  lowerBound(x: number) {
    return this.buf.lowerBound(x);
  }

  upperBound(x: number) {
    return this.buf.upperBound(x);
  }

  nearest(x: number) {
    return this.buf.nearest(x);
  }

  extent(s: number, i0: number, i1: number): [number, number] {
    const e = this.buf.extent(s, i0, i1);
    return [e[0], e[1]];
  }

  trace(s: number, o: TraceOptions): string {
    const a = this.opts;
    a[OPT_X0] = o.x0;
    a[OPT_X1] = o.x1;
    a[OPT_Y0] = o.y0;
    a[OPT_Y1] = o.y1;
    a[OPT_LEFT] = o.left;
    a[OPT_TOP] = o.top;
    a[OPT_WIDTH] = o.width;
    a[OPT_HEIGHT] = o.height;
    a[OPT_DENSITY] = o.density ?? 1;
    a[OPT_BASELINE] = o.baseline ?? NaN;
    a[OPT_SPAN_GAPS] = o.spanGaps ? 1 : 0;
    a[OPT_STEP] = o.step ? 1 : 0;
    a[OPT_SCALE] = o.scale ?? 0;
    const d = this.buf.trace(s, a);
    const st = this.buf.stats();
    this.stats.samples = st[0];
    this.stats.points = st[1];
    this.stats.decimated = st[2] !== 0;
    return d;
  }
}

class TsStore extends TimeSeries implements WritableSeriesStore {
  readonly backend = "ts" as const;
}

/**
 * A store for a chart's samples: in Rust when the backend is registered (`setNativeBackend`), else in
 * TypeScript. Pass `backend` to choose.
 */
export function createTimeSeries(options: TimeSeriesOptions & { backend?: "auto" | "ts" | "rust" } = {}): WritableSeriesStore {
  const want = options.backend ?? "auto";
  if (want !== "ts" && backend) return new NativeTimeSeries(backend, options);
  if (want === "rust") throw new Error("nsh-o11y: no Rust backend registered (setNativeBackend)");
  return new TsStore(options);
}
