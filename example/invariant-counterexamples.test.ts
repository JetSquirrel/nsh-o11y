/**
 * Formal invariant verification & minimal executable counterexamples across all TypeScript modules
 * of nsh-o11y.
 *
 * - "proven:" tests run bounded exhaustive / randomized checks backing the formal proofs in
 *   `INVARIANTS.md`.
 * - "CE-TS-*" tests execute minimal concrete counterexamples and assert that each invariant
 *   violation genuinely reproduces on HEAD. (Phase 2 authors can invert these assertions as they
 *   fix each bug.)
 */
import { describe, expect, test } from "nsh/test";
import { effect, OffscreenCanvas, Path2D } from "nsh";
import { TimeSeries, type TraceOptions } from "../src/store";
import { formatValue, niceRange, niceStep, timeTicks, valueTicks } from "../src/scale";
import { ChartEngine } from "../src/chart";
import { renderPlot, type Ctx2D } from "../src/render";
import { drawTooltip, fitText } from "../src/draw";
import { HeatmapEngine, HeatmapStore } from "../src/distribution";
import { LogStore, LOG_LEVELS, type LogEntry } from "../src/logs";
import { LogVolumeEngine } from "../src/logvolume";
import { TraceModel, type Span } from "../src/traces";
import { WaterfallEngine } from "../src/waterfall";
import { compareTraces, ComparisonEngine } from "../src/tracediff";
import { serviceGraph, ServiceMapEngine, type ServiceGraph } from "../src/servicegraph";
import {
  diffProfiles,
  diffRatio,
  profileFromFolded,
  profileFromFoldedAsync,
  profileFromStacks,
  profileFromTree,
  sandwichProfile,
  sortProfile,
  topFunctions,
  type ProfileNode,
} from "../src/profile";
import { diffColor, FlameEngine } from "../src/flame";
import { createChartSync } from "../src/sync";
import { createChartController } from "../src/controller";
import { PALETTE_LIGHT } from "../src/palette";
import type { ChartTheme } from "../src/types";

const THEME: ChartTheme = {
  background: "#ffffff",
  text: "#111111",
  muted: "#666666",
  grid: "#00000022",
  cursor: "#00000088",
  selection: "#2563eb",
  surface: "#ffffff",
  palette: PALETTE_LIGHT,
  fontFamily: "system-ui",
  fontSize: 11,
};

const VIEW: Omit<TraceOptions, "x0" | "x1" | "y0" | "y1"> = { left: 0, top: 0, width: 10, height: 100 };

function makeSpan(overrides: Partial<Span> & { spanId: string; service: string; start: number; duration: number }): Span {
  return { name: overrides.spanId, ...overrides };
}

function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

// ============================================================================
// 1. src/store.ts
// ============================================================================
describe("store.ts invariants & counterexamples", () => {
  test("proven: pyramid extent matches brute scan across NaN/Inf/chunks/trims", () => {
    const r = lcg(42);
    const n = 1200;
    const x = new Float64Array(n);
    const y = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      x[i] = i * 5;
      const k = Math.floor(r() * 15);
      y[i] = k === 0 ? NaN : k === 1 ? Infinity : k === 2 ? -Infinity : (r() - 0.5) * 1000;
    }
    const ts = new TimeSeries({ series: 1, maxPoints: 256 });
    for (let i = 0; i < n; i += 31) {
      const e = Math.min(n, i + 31);
      ts.append(x.subarray(i, e), [y.subarray(i, e)]);
    }
    const m = ts.length();
    const tail = y.subarray(n - m);
    const brute = (a: number, b: number): [number, number] => {
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = a; i < b; i++) {
        if (tail[i] < lo) lo = tail[i];
        if (tail[i] > hi) hi = tail[i];
      }
      return [lo, hi];
    };
    for (const [a, b] of [[0, m], [0, 1], [7, 9], [1, 17], [13, m - 5]]) {
      expect(ts.extent(0, a, b)).toEqual(brute(a, b));
    }
  });

  test("CE-TS-1: extent() throws on out-of-bounds series and corrupts results on fractional indices", () => {
    const ts = TimeSeries.from(
      Array.from({ length: 20 }, (_, i) => i),
      [Array.from({ length: 20 }, (_, i) => (i === 2 ? 999 : 1))],
    );
    // Out-of-bounds series index throws TypeError instead of returning [Infinity, -Infinity] like Rust.
    expect(() => ts.extent(99, 0, 5)).toThrow();
    // Fractional i0 = 1.5 reads y[1.5], y[2.5], ... (all undefined!) and completely misses the spike 999 at index 2!
    const [lo, hi] = ts.extent(0, 1.5, 20);
    expect(lo).toBe(1);
    expect(hi).toBe(1); // missed 999 at index 2!
  });

  test("CE-TS-2: NaN capacity or series silently creates a broken TimeSeries that drops all data", () => {
    const badCap = new TimeSeries({ capacity: NaN });
    badCap.setData([1, 2, 3], [[10, 20, 30]]);
    expect(badCap.length()).toBe(3);
    // Backing Float64Array has length 0 because `while (NaN < n)` never ran!
    expect(badCap.x(0)).toBeUndefined();
    expect(badCap.y(0, 0)).toBeUndefined();

    const badSeries = new TimeSeries({ series: NaN });
    expect(Number.isNaN(badSeries.seriesCount)).toBe(true);
  });

  test("CE-TS-3: decimated right-edge spike teleportation, ±Infinity SVG corruption, and x1-x0=Inf empty path", () => {
    // 3a. Right-edge spike at x == x1 teleported off-screen to xs[i1 - 1]
    const x = Array.from({ length: 101 }, (_, i) => i);
    const y = new Array<number>(101).fill(0);
    y[100] = 100; // spike right at x == x1 == 100
    x.push(200);
    y.push(0);
    const ts = TimeSeries.from(x, [y]);
    const d = ts.trace(0, { ...VIEW, x0: 0, x1: 100, y0: 0, y1: 100 });
    expect(ts.stats.decimated).toBe(true);
    // Spike (py=0) appears only at off-screen px=20, never inside [0, 10].
    expect(d.includes("L20 0") || d.includes("L20 100V0")).toBe(true);
    const visiblePrefix = d.split("L20 ")[0];
    expect(visiblePrefix.includes("V0") || visiblePrefix.includes(" 0")).toBe(false);

    // 3b. y = Infinity emits invalid "Infinity" in SVG path
    const infTs = TimeSeries.from([0, 1, 2], [[1, Infinity, 2]]);
    const dInf = infTs.trace(0, { left: 0, top: 0, width: 100, height: 100, x0: 0, x1: 2, y0: 0, y1: 10 });
    expect(dInf.includes("Infinity")).toBe(true);

    // 3c. Huge finite x0=-1e308, x1=1e308 with xs in [9e307, 1e308] in decimated mode: xs[0]-x0 = Inf, colW = Inf, c0 = NaN -> empty path ""!
    const bigX = Array.from({ length: 20 }, (_, i) => 9e307 + i * 1e305);
    const bigY = new Array<number>(20).fill(5);
    const bigTs = TimeSeries.from(bigX, [bigY]);
    const dBig = bigTs.trace(0, { left: 0, top: 0, width: 2, height: 100, x0: -1e308, x1: 1e308, y0: 0, y1: 10 });
    expect(bigTs.stats.decimated).toBe(true);
    expect(dBig).toBe("");
  });

  test("CE-TS-4: setData() with maxPoints truncation turns null x into 0 instead of NaN", () => {
    const ts = new TimeSeries({ series: 1, maxPoints: 2 });
    ts.setData([1, null as unknown as number, 3], [[10, 20, 30]]);
    // skip = 1 -> takes the non-copyValues branch `this.xs[i] = x[skip + i]`, storing 0 instead of NaN!
    expect(ts.x(0)).toBe(0);
  });
});

// ============================================================================
// 2. src/scale.ts, src/chart.ts, src/render.ts, src/draw.ts
// ============================================================================
describe("scale.ts, chart.ts, render.ts & draw.ts invariants & counterexamples", () => {
  test("proven: niceStep(raw) >= raw for all positive finite raw (outside subnormal underflow)", () => {
    for (const raw of [1e-6, 0.001, 0.1, 0.25, 0.3, 1, 2, 2.5, 5, 7.3, 99.9, 1e12]) {
      const s = niceStep(raw);
      expect(s).toBeGreaterThanOrEqual(raw * (1 - 1e-12));
    }
  });

  test("proven: fitText always terminates and fits within max width for positive max", () => {
    const fakeCx = {
      measureText: (t: string) => ({ width: [...t].reduce((a, ch) => a + (ch === "W" ? 12 : ch === "…" ? 7 : 4), 0) }),
    };
    for (const max of [1, 5, 10, 20, 35, 100]) {
      for (const s of ["", "a", "hello world", "WWWWWWWWWW", "iiiiiiWWWWWW"]) {
        const res = fitText(fakeCx, "11px test", s, max);
        expect(fakeCx.measureText(res).width).toBeLessThanOrEqual(max);
      }
    }
  });

  test("CE-TS-5: niceRange returns inverted [nlo, nhi] on empty+softMin/softMax AND excludes lo/hi via IEEE-754 rounding", () => {
    // Inverted ranges:
    const [a1, b1] = niceRange(Infinity, -Infinity, 200, 100);
    expect(a1).toBeGreaterThan(b1); // [100, 1]

    const [a2, b2] = niceRange(Infinity, -Infinity, 200, undefined, -50);
    expect(a2).toBeGreaterThan(b2); // [0, -50]

    const [a3, b3] = niceRange(Infinity, -Infinity, 200, 10, 5);
    expect(a3).toBeGreaterThan(b3); // [10, 5]

    // IEEE-754 containment violations (`nlo > lo` and `nhi < hi`) when step = 0.1:
    // (0.5 * 32) / 200 = 0.08 -> niceStep = 0.1; Math.floor(1.7 / 0.1) * 0.1 = 1.7000000000000002 > 1.7!
    const [nlo, nhi] = niceRange(1.7, 2.2, 200);
    expect(nlo).toBeGreaterThan(1.7); // 1.7000000000000002 > 1.7!
    expect(nhi).toBeGreaterThanOrEqual(2.2);

    const [nlo2, nhi2] = niceRange(-2.2, -1.7, 200);
    expect(nhi2).toBeLessThan(-1.7); // -1.7000000000000002 < -1.7!
    expect(nlo2).toBeLessThanOrEqual(-2.2);
  });

  test("CE-TS-6: valueTicks emits 200 identical duplicate ticks past 2^53 and ignores non-finite bounds", () => {
    // 1e17 / 5 = 2e16 > Number.MAX_SAFE_INTEGER, so `k++` is a no-op!
    const dups = valueTicks(1e17, 1e17 + 16, 100);
    expect(dups.length).toBe(200);
    expect(new Set(dups).size).toBe(1);

    // Non-finite v1 = Infinity generates 200 bogus ticks [0..199].
    const infTicks = valueTicks(0, Infinity, 200);
    expect(infTicks.length).toBe(200);
  });

  test("CE-TS-7: timeTicks emits 1000 duplicate ticks on huge timestamps, breaks on years 0..99, and truncates on minGap<=0", () => {
    // 1e16 + 1 === 1e16 in f64 -> step=1ms never advances t -> 1000 identical ticks!
    const huge = timeTicks(1e16, 1e16 + 5, 500, 80, "utc");
    expect(huge.ticks.length).toBe(1000);
    expect(new Set(huge.ticks.map((t) => t.value)).size).toBe(1);

    // minGap <= 0 picks 1ms step and hits the 1000-tick guard covering only 10% of [0, 10000].
    const zeroGap = timeTicks(0, 10_000, 500, 0, "utc");
    expect(zeroGap.ticks.length).toBe(1000);
    expect(zeroGap.ticks[zeroGap.ticks.length - 1].value).toBeLessThan(1000);

    // Years 0..99: Date.UTC(50, 0, 1) maps to year 1950 > t1 -> 0 ticks!
    const y40 = new Date(0);
    y40.setUTCFullYear(40, 0, 1);
    const y60 = new Date(0);
    y60.setUTCFullYear(60, 0, 1);
    const early = timeTicks(y40.getTime(), y60.getTime(), 500, 80, "utc");
    expect(early.ticks.length).toBe(0);
  });

  test("CE-TS-8: ChartEngine accepts non-finite x0/x1, NaN yMin, overflows plot on narrow width, and zoomAt -> Infinity", () => {
    const engine = new ChartEngine();
    engine.setSize(400, 200);
    engine.update();

    // setXRange accepts [-Infinity, Infinity] -> toPx/fromPx become NaN.
    engine.setXRange(-Infinity, Infinity);
    expect(engine.x0).toBe(-Infinity);
    expect(engine.x1).toBe(Infinity);
    expect(Number.isNaN(engine.toPx(0))).toBe(true);

    // NaN yMin poisons y0 and y1 to NaN (violating y1 > y0).
    const e2 = new ChartEngine();
    e2.setSize(400, 200);
    e2.setOptions({ yMin: NaN });
    e2.update();
    expect(Number.isNaN(e2.y0)).toBe(true);
    expect(Number.isNaN(e2.y1)).toBe(true);

    // Narrow viewport: plot.left + plot.width exceeds canvas width.
    const e3 = new ChartEngine();
    e3.setStore(TimeSeries.from([0, 1000], [[100000, 200000]]));
    e3.setSeries([{ label: "a" }], PALETTE_LIGHT);
    e3.setSize(30, 100);
    e3.update();
    expect(e3.plot.left + e3.plot.width).toBeGreaterThan(e3.width);

    // zoomAt with store === null and tiny factor sets x1 = Infinity.
    const e4 = new ChartEngine();
    e4.setSize(400, 200);
    e4.setXRange(0, 1000, false);
    e4.update();
    e4.zoomAt(1e-308, e4.plot.left);
    expect(e4.x1).toBe(Infinity);
  });

  test("CE-TS-9: drawTooltip overflows canvas on narrow width and omits upper clamp for large x", () => {
    const rects: { x: number; y: number; w: number; h: number }[] = [];
    const mockCx = {
      font: "",
      globalAlpha: 1,
      fillStyle: "",
      textAlign: "left",
      textBaseline: "top",
      measureText: (t: string) => ({ width: t.length * 8 }),
      fillRect: (x: number, y: number, w: number, h: number) => rects.push({ x, y, w, h }),
      fillText: () => {},
    } as unknown as Ctx2D;

    // 9a. Narrow canvas width=100: tooltip width forced up to 120 > 100.
    drawTooltip(mockCx, THEME, [{ text: "a fairly long tooltip line here" }], 50, 50, 100, 100);
    expect(rects[0].w).toBeGreaterThan(100);

    // 9b. Large x=500 on width=200: left is not clamped to width - w - 4!
    rects.length = 0;
    drawTooltip(mockCx, THEME, [{ text: "hi" }], 500, 50, 200, 100);
    expect(rects[0].x).toBeGreaterThan(200);
  });
});

// ============================================================================
// 3. src/distribution.ts
// ============================================================================
describe("distribution.ts invariants & counterexamples", () => {
  test("proven: quantileOf is monotone in q in [0, 1] and stays within [min, max]", () => {
    for (const scale of ["log", "linear"] as const) {
      const store = new HeatmapStore({ min: scale === "log" ? 1 : 0, max: 1000, buckets: 25, scale });
      store.add(1000, [1, 2, 5, 10, 10, 10, 50, 200, 999]);
      const qs = [0, 0.01, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99, 1];
      let prev = -Infinity;
      for (const q of qs) {
        const v = store.quantile(0, q);
        expect(v).toBeGreaterThanOrEqual(store.min - 1e-9);
        expect(v).toBeLessThanOrEqual(store.max + 1e-9);
        expect(v).toBeGreaterThanOrEqual(prev - 1e-9);
        prev = v;
      }
    }
  });

  test("CE-TS-10: HeatmapStore.quantileOf returns < min for q < 0 and returns max for q = NaN", () => {
    const store = new HeatmapStore({ min: 0, max: 100, buckets: 10, scale: "linear" });
    store.add(1000, [5, 50, 95]);

    const neg = store.quantile(0, -0.5);
    expect(neg).toBeLessThan(store.min); // negative latency when min = 0!

    const nanQ = store.quantile(0, NaN);
    expect(nanQ).toBe(store.max); // returns 100 instead of NaN!
  });

  test("CE-TS-11: HeatmapStore log ratio overflow, buckets=NaN total mismatch, maxColumns=0.5, empty add, and empty log yTicks", () => {
    // 11a. Extreme log range: max / min = Infinity -> all edges[1..] = Infinity, all finite values collapse to bucket 0.
    const extreme = new HeatmapStore({ min: 1e-200, max: 1e200, scale: "log", buckets: 10 });
    expect(extreme.edges[1]).toBe(Infinity);
    expect(extreme.bucketOf(1e100)).toBe(0);

    // 11b. buckets: NaN -> c.total increments while sum(c.counts) stays 0!
    const badBuckets = new HeatmapStore({ buckets: NaN });
    badBuckets.add(1000, 50);
    const col = badBuckets.column(0);
    const sum = Array.from(col.counts).reduce((a, b) => a + b, 0);
    expect(col.total).toBe(1);
    expect(sum).toBe(0);

    // 11c. maxColumns: 0.5 -> floors to 0 and drops every column immediately!
    const zeroMax = new HeatmapStore({ maxColumns: 0.5 });
    zeroMax.add(1000, 10);
    expect(zeroMax.length()).toBe(0);

    // 11d. add(t, NaN) creates an empty column with total === 0.
    const emptyCol = new HeatmapStore();
    emptyCol.add(1000, NaN);
    expect(emptyCol.length()).toBe(1);
    expect(emptyCol.column(0).total).toBe(0);

    // 11e. HeatmapEngine log scale over [1.1, 1.9] produces zero yTicks.
    const narrowLog = new HeatmapStore({ min: 1.1, max: 1.9, scale: "log" });
    const eng = new HeatmapEngine();
    eng.store = narrowLog;
    eng.setSize(400, 200);
    eng.update(0, 10_000);
    expect(eng.yTicks.length).toBe(0);
  });
});

// ============================================================================
// 4. src/logs.ts & src/logvolume.ts
// ============================================================================
describe("logs.ts & logvolume.ts invariants & counterexamples", () => {
  test("proven: for finite sorted logs with t1 not on a bucket edge, sum(histogram) === query().length", () => {
    const entries: LogEntry[] = [
      { time: 100, level: "info", message: "a" },
      { time: 500, level: "warn", message: "b" },
      { time: 1200, level: "error", message: "a" },
      { time: 2500, level: "fatal", message: "c" },
    ];
    const store = LogStore.from(entries);
    const h = store.histogram(0, 2600, 1000);
    let total = 0;
    for (const l of LOG_LEVELS) for (let k = 0; k < h.buckets; k++) total += h.counts[l][k];
    expect(total).toBe(store.query({ from: 0, to: 2600 }).length);
  });

  test("CE-TS-12: LogStore.histogram drops entries at t1 when (t1 - start) % effStep === 0, and exceeds MAX_BUCKETS", () => {
    const store = LogStore.from([{ time: 1000, level: "error", message: "boom" }]);
    const matchedAll = store.query({ from: 0, to: 1000 });
    expect(matchedAll.length).toBe(1);

    // Without text filter:
    const h1 = store.histogram(0, 1000, 1000);
    let sum1 = 0;
    for (const l of LOG_LEVELS) for (let k = 0; k < h1.buckets; k++) sum1 += h1.counts[l][k];
    expect(sum1).toBe(0); // DROPPED! Expected 1!

    // With text filter:
    const h2 = store.histogram(0, 1000, 1000, { text: "boom" });
    let sum2 = 0;
    for (const l of LOG_LEVELS) for (let k = 0; k < h2.buckets; k++) sum2 += h2.counts[l][k];
    expect(sum2).toBe(0); // DROPPED! Expected 1!

    // MAX_BUCKETS exceeded by 1 when t0 is not aligned to effStep:
    const hBig = store.histogram(500, 100_000_500, 1);
    expect(hBig.buckets).toBe(100_001);
  });

  test("CE-TS-13: LogStore.query() cache poisoning via JSON.stringify turning Infinity/-Infinity/NaN into null", () => {
    const store = LogStore.from([
      { time: 100, level: "info", message: "hello" },
      { time: 200, level: "error", message: "world" },
    ]);
    // Query with from: Infinity returns [] and poisons cache key `[-1,"",null,null]`.
    expect(store.query({ from: Infinity }).length).toBe(0);
    // Subsequent unfiltered query hits the poisoned cache and returns [] instead of 2 logs!
    expect(store.query({}).length).toBe(0);
  });

  test("CE-TS-14: LogStore.levelCounts() returns NEGATIVE counts when from > to", () => {
    const store = LogStore.from([
      { time: 100, level: "info", message: "a" },
      { time: 200, level: "info", message: "b" },
      { time: 300, level: "error", message: "c" },
    ]);
    expect(store.query({ from: 350, to: 150 }).length).toBe(0);
    const counts = store.levelCounts({ from: 350, to: 150 });
    // c[l][b] - c[l][a] where b=1 < a=3 -> NEGATIVE!
    expect(counts.info).toBe(-1);
    expect(counts.error).toBe(-1);
  });

  test("CE-TS-15: LogStore append with time: NaN breaks sorted order, and maxEntries: 0.5 drops all logs", () => {
    const store = new LogStore();
    store.append({ time: 100, level: "info", message: "first" });
    store.append({ time: NaN, level: "info", message: "nan" });
    store.append({ time: 50, level: "info", message: "earlier" });
    // Entries are now [100, NaN, 50] — unsorted!
    expect(store.get(0).time).toBe(100);
    expect(Number.isNaN(store.get(1).time)).toBe(true);
    expect(store.get(2).time).toBe(50);

    const zeroMax = new LogStore({ maxEntries: 0.5 });
    zeroMax.append({ time: 100, level: "info", message: "gone" });
    expect(zeroMax.length()).toBe(0);
  });

  test("CE-TS-16: LogVolumeEngine.update leaves x1 < x0 inverted when x0 - x1 >= 60_000", () => {
    const store = LogStore.from([{ time: 50_000, level: "info", message: "hi" }]);
    const eng = new LogVolumeEngine();
    eng.setSize(400, 120);
    eng.update(store, {}, 100_000, 0);
    // Adjusted by ±30_000 -> [70_000, 30_000], STILL INVERTED!
    expect(eng.x1).toBeLessThan(eng.x0);
    expect(eng.hist!.buckets).toBe(0);
  });
});

// ============================================================================
// 5. src/traces.ts, src/waterfall.ts, src/tracediff.ts
// ============================================================================
describe("traces.ts, waterfall.ts & tracediff.ts invariants & counterexamples", () => {
  test("proven: TraceModel cycle-breaking always yields a forest visiting every unique span once", () => {
    const spans: Span[] = [
      makeSpan({ spanId: "a", parentId: "b", service: "s", start: 10, duration: 5 }),
      makeSpan({ spanId: "b", parentId: "c", service: "s", start: 20, duration: 5 }),
      makeSpan({ spanId: "c", parentId: "a", service: "s", start: 30, duration: 5 }),
      makeSpan({ spanId: "d", parentId: "b", service: "s", start: 40, duration: 5 }),
      makeSpan({ spanId: "self", parentId: "self", service: "s", start: 5, duration: 2 }),
    ];
    const m = new TraceModel(spans);
    const rows = m.rows();
    expect(rows.length).toBe(5);
    expect(new Set(rows.map((r) => r.span.spanId)).size).toBe(5);
    for (const r of rows) expect(m.depth(r.span)).toBe(r.depth);
  });

  test("proven: compareTraces bijectively covers every unique span of a and b, and changedOnly keeps exact ancestors", () => {
    const a = new TraceModel([
      makeSpan({ spanId: "r", service: "gw", name: "req", start: 0, duration: 100 }),
      makeSpan({ spanId: "c1", parentId: "r", service: "auth", name: "check", start: 10, duration: 10 }),
      makeSpan({ spanId: "c2", parentId: "r", service: "db", name: "query", start: 20, duration: 20 }),
      makeSpan({ spanId: "g2", parentId: "c2", service: "db", name: "scan", start: 25, duration: 5 }),
    ]);
    const b = new TraceModel([
      makeSpan({ spanId: "r", service: "gw", name: "req", start: 0, duration: 100 }),
      makeSpan({ spanId: "c1", parentId: "r", service: "auth", name: "check", start: 10, duration: 10 }),
      makeSpan({ spanId: "c2", parentId: "r", service: "db", name: "query", start: 20, duration: 20 }),
      makeSpan({ spanId: "g2", parentId: "c2", service: "db", name: "scan", start: 25, duration: 50 }), // slower
    ]);
    const rows = compareTraces(a, b);
    expect(rows.filter((r) => r.a).length).toBe(4);
    expect(rows.filter((r) => r.b).length).toBe(4);
    const ce = new ComparisonEngine();
    ce.set(a, b);
    ce.changedOnly = true;
    // Keeps r -> c2 -> g2, hides c1!
    expect(ce.rows.map((r) => r.name)).toEqual(["req", "query", "scan"]);
  });

  test("CE-TS-17: TraceModel detaches non-cycle clock-skewed child into cycles[], mismatches duplicate spanIds, and allows negative/NaN bounds", () => {
    // 17a. Non-cycle child C starts earlier than cycle A <-> B: C is falsely detached & added to cycles[]!
    const m = new TraceModel([
      makeSpan({ spanId: "A", parentId: "B", service: "svc", start: 100, duration: 10 }),
      makeSpan({ spanId: "B", parentId: "A", service: "svc", start: 200, duration: 10 }),
      makeSpan({ spanId: "C", parentId: "A", service: "svc", start: 50, duration: 10 }),
    ]);
    expect(m.cycles).toEqual(["C", "A"]); // C is NOT in any cycle!
    expect(m.parent(m.span("C")!)).toBeUndefined(); // C was severed from its valid parent A!

    // 17b. Duplicate spanId: spans.length !== rows().length
    const dup = new TraceModel([
      makeSpan({ spanId: "x", service: "svc", start: 0, duration: 10 }),
      makeSpan({ spanId: "x", service: "svc", start: 5, duration: 20 }),
    ]);
    expect(dup.spans.length).toBe(2);
    expect(dup.rows().length).toBe(1);

    // 17c. Negative duration -> model.end < model.start & self > duration
    const neg = new TraceModel([makeSpan({ spanId: "n", service: "svc", start: 100, duration: -20 })]);
    expect(neg.duration).toBe(-20);
    expect(neg.self(neg.span("n")!)).toBe(0); // 0 > -20!

    // 17d. NaN start -> model.start = Infinity, model.end = -Infinity
    const nanM = new TraceModel([makeSpan({ spanId: "u", service: "svc", start: NaN, duration: 10 })]);
    expect(nanM.start).toBe(Infinity);
    expect(nanM.end).toBe(-Infinity);
  });

  test("CE-TS-18: TraceModel.criticalPath misses trace-ending root; WaterfallEngine setView(NaN) & narrow viewport overflow", () => {
    // 18a. Multi-root trace: R2 ends at 80 (trace end), R1 ends at 50 (longer duration), criticalPath omits R2!
    const m = new TraceModel([
      makeSpan({ spanId: "R1", service: "a", start: 0, duration: 50 }),
      makeSpan({ spanId: "R2", service: "b", start: 40, duration: 40 }),
    ]);
    const cp = m.criticalPath();
    expect(m.end).toBe(80);
    expect(cp.has("R1")).toBe(true);
    expect(cp.has("R2")).toBe(false);

    // 18b. WaterfallEngine setView(NaN, 100) poisons v0/v1 to NaN; narrow width=100 overflows timeline.
    const wf = new WaterfallEngine();
    wf.setModel(m, PALETTE_LIGHT);
    wf.setSize(100, 200);
    expect(wf.timeline.left + wf.timeline.width).toBeGreaterThan(wf.width);
    wf.setView(NaN, 50);
    expect(Number.isNaN(wf.v0)).toBe(true);
    expect(Number.isNaN(wf.v1)).toBe(true);
  });

  test("CE-TS-19: ComparisonEngine misclassifies NaN duration as 'faster' and poisons span to NaN on Infinite start", () => {
    const a = new TraceModel([makeSpan({ spanId: "1", service: "s", name: "op", start: 0, duration: 10 })]);
    const b = new TraceModel([makeSpan({ spanId: "1", service: "s", name: "op", start: 0, duration: NaN })]);
    const ce = new ComparisonEngine();
    ce.set(a, b);
    expect(ce.kind(ce.all[0])).toBe("faster"); // NaN duration classified as "faster"!

    const c = new TraceModel([makeSpan({ spanId: "1", service: "s", name: "op", start: Infinity, duration: 0 })]);
    ce.set(a, c);
    expect(Number.isNaN(ce.span)).toBe(true);
  });
});

// ============================================================================
// 6. src/servicegraph.ts
// ============================================================================
describe("servicegraph.ts invariants & counterexamples", () => {
  test("proven: ServiceMapEngine.rank() produces a DAG over non-back edges so layer[from] < layer[to] for all non-back edges", () => {
    const g: ServiceGraph = {
      nodes: ["a", "b", "c", "d"].map((service, i) => ({
        service,
        requests: 10,
        errors: 0,
        p50: 5,
        p95: 10,
        rate: 1,
        entry: i === 0,
      })),
      edges: [
        { from: "a", to: "b", calls: 10, errors: 0, p50: 2, p95: 4, rate: 1 },
        { from: "b", to: "c", calls: 10, errors: 0, p50: 2, p95: 4, rate: 1 },
        { from: "c", to: "a", calls: 2, errors: 0, p50: 2, p95: 4, rate: 0.2 }, // cycle back edge
        { from: "b", to: "b", calls: 1, errors: 0, p50: 1, p95: 1, rate: 0.1 }, // self-loop
        { from: "c", to: "d", calls: 5, errors: 0, p50: 2, p95: 4, rate: 0.5 },
      ],
      traces: 10,
      seconds: 10,
    };
    const eng = new ServiceMapEngine();
    eng.setGraph(g, PALETTE_LIGHT);
    eng.setSize(800, 400);
    eng.layout();
    expect(eng.nodes.length).toBe(4);
    for (const pe of eng.edges) {
      if (!pe.back) expect(pe.from.layer).toBeLessThan(pe.to.layer);
    }
  });

  test("CE-TS-20: serviceGraph() produces dangling edges & drops services on intra-service cycles, and NaN start gives seconds=Infinity", () => {
    // 20a. Intra-service cycle in A calling B -> A is missing from nodes[], edge A->B is dangling!
    const g = serviceGraph([
      [
        makeSpan({ spanId: "1", parentId: "2", service: "A", start: 0, duration: 10 }),
        makeSpan({ spanId: "2", parentId: "1", service: "A", start: 1, duration: 10 }),
        makeSpan({ spanId: "3", parentId: "2", service: "B", start: 2, duration: 5 }),
      ],
    ]);
    const nodeNames = new Set(g.nodes.map((n) => n.service));
    expect(nodeNames.has("B")).toBe(true);
    expect(nodeNames.has("A")).toBe(false); // Service A dropped!
    expect(g.edges.length).toBe(1);
    expect(g.edges[0].from).toBe("A"); // Dangling edge!

    // 20b. Pure intra-service cycle -> traces === 1 yet nodes === []
    const g2 = serviceGraph([
      [
        makeSpan({ spanId: "1", parentId: "2", service: "A", start: 0, duration: 10 }),
        makeSpan({ spanId: "2", parentId: "1", service: "A", start: 1, duration: 10 }),
      ],
    ]);
    expect(g2.traces).toBe(1);
    expect(g2.nodes.length).toBe(0);

    // 20c. Trace with start: NaN -> seconds === Infinity, rate === 0 instead of NaN.
    const g3 = serviceGraph([
      [makeSpan({ spanId: "1", service: "A", start: 1000, duration: 10 })],
      [makeSpan({ spanId: "2", service: "A", start: NaN, duration: 10 })],
    ]);
    expect(g3.seconds).toBe(Infinity);
    expect(g3.nodes[0].rate).toBe(0);
  });

  test("CE-TS-21: ServiceMapEngine.layout() overlaps column boxes on narrow viewports despite 'Columns never overlap'", () => {
    const g = serviceGraph([
      [
        makeSpan({ spanId: "1", service: "A", start: 0, duration: 100 }),
        makeSpan({ spanId: "2", parentId: "1", service: "B", start: 10, duration: 80 }),
        makeSpan({ spanId: "3", parentId: "2", service: "C", start: 20, duration: 60 }),
        makeSpan({ spanId: "4", parentId: "3", service: "D", start: 30, duration: 40 }),
      ],
    ]);
    const eng = new ServiceMapEngine();
    eng.setGraph(g, PALETTE_LIGHT);
    eng.setSize(160, 200); // 4 layers * 36 + 24 = 168 > 160
    eng.layout();
    const byLayer = [...eng.nodes].sort((a, b) => a.layer - b.layer);
    // Column 0 box [12, 48] overlaps Column 1 box [45, 81]!
    expect(byLayer[0].x + byLayer[0].w).toBeGreaterThan(byLayer[1].x);
  });
});

// ============================================================================
// 7. src/profile.ts & src/flame.ts
// ============================================================================
describe("profile.ts & flame.ts invariants & counterexamples", () => {
  test("proven: valid profiles satisfy parent.value >= sum(children.value), containment, and |diffRatio| <= 1", () => {
    const p1 = profileFromFolded("a;b;c 10\na;b;d 20\na;e 30\n");
    const p2 = profileFromFolded("a;b;c 25\na;f 15\n");
    const checkTree = (n: ProfileNode) => {
      const childSum = n.children.reduce((acc, c) => acc + c.value, 0);
      expect(n.value).toBeGreaterThanOrEqual(childSum - 1e-9);
      expect(n.self).toBeGreaterThanOrEqual(-1e-9);
      for (const c of n.children) {
        expect(c.depth).toBe(n.depth + 1);
        checkTree(c);
      }
    };
    checkTree(p1);
    const sw = sandwichProfile(p1, "b")!;
    checkTree(sw.callers);
    checkTree(sw.callees);
    const diff = diffProfiles(p1, p2);
    checkTree(diff);
    const walkDiff = (n: ProfileNode) => {
      const r = diffRatio(n, diff);
      expect(r).toBeGreaterThanOrEqual(-1);
      expect(r).toBeLessThanOrEqual(1);
      for (const c of n.children) walkDiff(c);
    };
    walkDiff(diff);

    // FlameEngine containment & non-overlap at every depth
    const fe = new FlameEngine();
    fe.setRoot(p1);
    fe.setSize(600, 300);
    fe.layout();
    const byDepth = new Map<number, { x: number; w: number }[]>();
    for (const fr of fe.frames) {
      expect(fr.x).toBeGreaterThanOrEqual(-1e-9);
      expect(fr.x + fr.w).toBeLessThanOrEqual(600 + 1e-9);
      const list = byDepth.get(fr.depth) ?? [];
      list.push(fr);
      byDepth.set(fr.depth, list);
    }
    for (const list of byDepth.values()) {
      list.sort((a, b) => a.x - b.x);
      for (let i = 1; i < list.length; i++) {
        expect(list[i].x).toBeGreaterThanOrEqual(list[i - 1].x + list[i - 1].w - 1e-9);
      }
    }
  });

  test("CE-TS-22: profileFromStacks accepts Infinity (-> w:NaN in FlameEngine), profileFromTree overflow -> self:NaN, profileFromFoldedAsync infinite loop on linesPerSlice=0", async () => {
    // 22a. profileFromStacks accepts Infinity (unlike profileFromFolded) -> FlameEngine emits w: NaN!
    const infProf = profileFromStacks([{ frames: ["main"], value: Infinity }]);
    expect(infProf.value).toBe(Infinity);
    const fe = new FlameEngine();
    fe.setRoot(infProf);
    fe.setSize(400, 200);
    fe.layout();
    expect(fe.frames.length).toBeGreaterThan(0);
    expect(Number.isNaN(fe.frames[0].w)).toBe(true);

    // 22b. profileFromTree finite overflow -> root.self = Infinity - Infinity = NaN!
    const bigTree = profileFromTree({
      name: "root",
      children: [
        { name: "a", value: 1e308 },
        { name: "b", value: 1e308 },
      ],
    });
    expect(bigTree.value).toBe(Infinity);
    expect(Number.isNaN(bigTree.self)).toBe(true);

    // 22c. profileFromFoldedAsync with linesPerSlice = 0 makes zero progress forever!
    const ac = new AbortController();
    let yields = 0;
    let progressValues: number[] = [];
    let aborted = false;
    try {
      await profileFromFoldedAsync("a;b 1\nc;d 2\n", {
        linesPerSlice: 0,
        signal: ac.signal,
        onProgress: (p) => progressValues.push(p),
        yieldTo: async () => {
          yields++;
          if (yields >= 5) ac.abort(new Error("stuck-in-infinite-loop"));
        },
      });
    } catch (e) {
      aborted = (e as Error).message === "stuck-in-infinite-loop";
    }
    expect(aborted).toBe(true);
    expect(yields).toBe(5);
    expect(progressValues.every((p) => p === 0)).toBe(true);
  });

  test("CE-TS-23: diffColor returns undefined out-of-range/NaN, FlameEngine.maxDepth ignores above frames on narrow width, moveCursor('child') stuck after sortProfile('name')", () => {
    // 23a. diffColor lacks clamping to DIFF_STEPS and NaN guard.
    expect(diffColor(2)).toBeUndefined();
    expect(diffColor(-2)).toBeUndefined();
    expect(diffColor(NaN)).toBeUndefined();

    // 23b. Narrow width < 0.35 culls focus frame, leaving `above` frames at depth 0..2 while maxDepth === 0!
    const prof = profileFromFolded("a;b;c 100\n");
    const deep = prof.children[0].children[0].children[0]; // depth 3
    const fe = new FlameEngine();
    fe.setRoot(prof);
    fe.zoomTo(deep);
    fe.setSize(0.2, 100);
    fe.layout();
    expect(fe.frames.length).toBe(3); // depths 0, 1, 2 (all `above`)
    expect(fe.maxDepth).toBe(0); // < max frame depth 2!

    // 23c. After sortProfile(diff, "name"), children[0] has value 0 (gone), blocking moveCursor("child")!
    const before = profileFromFolded("alpha 50\nbeta 50\n");
    const after = profileFromFolded("beta 100\n");
    const diff = diffProfiles(before, after);
    sortProfile(diff, "name");
    expect(diff.children[0].name).toBe("alpha");
    expect(diff.children[0].value).toBe(0);
    expect(diff.children[1].name).toBe("beta");
    expect(diff.children[1].value).toBe(100);

    const fe2 = new FlameEngine();
    fe2.setRoot(diff);
    fe2.moveCursor("parent"); // initializes cursor to root
    expect(fe2.cursor).toBe(diff);
    // Refuses to descend into beta even though beta has 100% of root's value!
    expect(fe2.moveCursor("child")).toBe(false);
  });
});

// ============================================================================
// 8. src/sync.ts & src/controller.ts
// ============================================================================
describe("sync.ts & controller.ts invariants & counterexamples", () => {
  test("proven: ChartSync prevents self-echo via `from` id and deduplicates identical finite updates", () => {
    const sync = createChartSync();
    const id1 = sync._join();
    const id2 = sync._join();
    expect(id1).not.toBe(id2);
    let fires = 0;
    effect(() => {
      sync._range();
      fires++;
    });
    expect(fires).toBe(1);
    sync._setRange([100, 200], id1);
    expect(fires).toBe(2);
    // Duplicate range from same sender is deduplicated (no extra signal firing).
    sync._setRange([100, 200], id1);
    expect(fires).toBe(2);
  });

  test("CE-TS-24: ChartSync reset() ignores zoom:false, NaN defeats dedup, unvalidated inverted range, and ChartController.toImage ignores invalid scale", async () => {
    // 24a. zoom: false ignores _setRange, yet reset() still fires rangeSignal with from: 0!
    const noZoom = createChartSync({ zoom: false });
    let rangeFires = 0;
    effect(() => {
      noZoom._range();
      rangeFires++;
    });
    expect(rangeFires).toBe(1);
    noZoom._setRange([10, 20], 1);
    expect(rangeFires).toBe(1); // correctly blocked
    noZoom.reset();
    expect(rangeFires).toBe(2); // unexpectedly fired despite zoom: false!

    // 24b. _setCursor(NaN, 1) defeats dedup (`NaN === NaN` is false) -> fires every call!
    const sync = createChartSync();
    let cursorFires = 0;
    effect(() => {
      sync._cursor();
      cursorFires++;
    });
    sync._setCursor(NaN, 1);
    sync._setCursor(NaN, 1);
    sync._setCursor(NaN, 1);
    expect(cursorFires).toBe(4); // initial + 3 redundant fires!

    // 24c. _setRange accepts inverted range [200, 100] and NaN range without validation.
    sync._setRange([200, 100], 1);
    expect(sync.range()).toEqual([200, 100]);

    // 24d. ChartController.toImage validates width/height but does NOT reject scale <= 0 or NaN before rendering.
    const ctrl = createChartController();
    const engine = new ChartEngine();
    engine.setSize(200, 100);
    engine.update();
    ctrl._attach(engine, () => {}, () => THEME);
    let threwRangeError = false;
    try {
      await ctrl.toImage({ width: 100, height: 50, scale: -1 });
    } catch (e) {
      threwRangeError = e instanceof RangeError;
    }
    // Unlike invalid width/height (which throw RangeError), scale: -1 passes right past validation!
    expect(threwRangeError).toBe(false);
  });
});
