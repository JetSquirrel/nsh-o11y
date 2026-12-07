/**
 * Formal invariant verification & regression tests across all TypeScript modules of nsh-o11y.
 *
 * - "proven:" tests run bounded exhaustive / randomized checks backing the formal proofs in `INVARIANTS.md`.
 * - "CE-TS-*" tests verify that fixed counterexamples now uphold their invariants permanently,
 *   while documenting any parity-deferred open items (CE-TS-3a/3b, aligned with Rust `lod.rs`).
 */
import { describe, expect, test } from "nsh/test";
import { effect } from "nsh";
import { TimeSeries, type TraceOptions } from "../src/store";
import { niceRange, niceStep, timeTicks, valueTicks } from "../src/scale";
import { ChartEngine } from "../src/chart";
import type { Ctx2D } from "../src/render";
import { drawTooltip, fitText } from "../src/draw";
import { HeatmapEngine, HeatmapStore } from "../src/distribution";
import { LogStore, LOG_LEVELS, type LogEntry } from "../src/logs";
import { LogVolumeEngine } from "../src/logvolume";
import { TraceModel, type Span } from "../src/traces";
import { WaterfallEngine } from "../src/waterfall";
import { compareTraces, ComparisonEngine } from "../src/tracediff";
import { serviceGraph, ServiceMapEngine, type ServiceGraph } from "../src/servicegraph";
import {
  diffProfiles, diffRatio, profileFromFolded, profileFromFoldedAsync, profileFromStacks,
  profileFromTree, sandwichProfile, sortProfile, type ProfileNode,
} from "../src/profile";
import { diffColor, FlameEngine } from "../src/flame";
import { createChartController, createChartSync } from "../src/controller";
import { PALETTE_LIGHT } from "../src/palette";
import type { ChartTheme } from "../src/types";

const THEME: ChartTheme = {
  background: "#ffffff", text: "#111111", muted: "#666666", grid: "#00000022",
  cursor: "#00000088", selection: "#2563eb", surface: "#ffffff",
  palette: PALETTE_LIGHT, fontFamily: "system-ui", fontSize: 11,
};
const VIEW: Omit<TraceOptions, "x0" | "x1" | "y0" | "y1"> = { left: 0, top: 0, width: 10, height: 100 };
const makeSpan = (o: Partial<Span> & { spanId: string; service: string; start: number; duration: number }): Span => ({ name: o.spanId, ...o });

function lcg(seed: number) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 0x100000000; };
}

// ============================================================================
// 1. src/store.ts
// ============================================================================
describe("store.ts invariants & counterexamples", () => {
  test("proven: pyramid extent matches brute scan across NaN/Inf/chunks/trims", () => {
    const r = lcg(42), n = 1200, x = new Float64Array(n), y = new Float64Array(n);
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
    const m = ts.length(), tail = y.subarray(n - m);
    const brute = (a: number, b: number): [number, number] => {
      let lo = Infinity, hi = -Infinity;
      for (let i = a; i < b; i++) { if (tail[i] < lo) lo = tail[i]; if (tail[i] > hi) hi = tail[i]; }
      return [lo, hi];
    };
    for (const [a, b] of [[0, m], [0, 1], [7, 9], [1, 17], [13, m - 5]]) expect(ts.extent(0, a, b)).toEqual(brute(a, b));
  });

  test("CE-TS-1 (FIXED): extent() safely handles out-of-bounds series and floors fractional indices", () => {
    const ts = TimeSeries.from(
      Array.from({ length: 20 }, (_, i) => i),
      [Array.from({ length: 20 }, (_, i) => (i === 2 ? 999 : 1))],
    );
    expect(ts.extent(99, 0, 5)).toEqual([Infinity, -Infinity]);
    expect(ts.extent(0, 1.5, 20)).toEqual([1, 999]);
  });

  test("CE-TS-2 (FIXED): NaN capacity or series safely falls back to valid defaults", () => {
    const badCap = new TimeSeries({ capacity: NaN });
    badCap.setData([1, 2, 3], [[10, 20, 30]]);
    expect(badCap.length()).toBe(3);
    expect(badCap.x(0)).toBe(1);
    expect(badCap.y(0, 0)).toBe(10);

    const badSeries = new TimeSeries({ series: NaN });
    expect(badSeries.seriesCount).toBe(1);
  });

  test("CE-TS-3 (3c FIXED; 3a/3b OPEN parity-deferred with Rust lod.rs)", () => {
    // 3a (OPEN, parity-deferred with Rust lod.rs): right-edge spike at x == x1 falls in c == cols.
    const x = Array.from({ length: 101 }, (_, i) => i);
    const y = new Array<number>(101).fill(0);
    y[100] = 100;
    x.push(200); y.push(0);
    const ts = TimeSeries.from(x, [y]);
    const d = ts.trace(0, { ...VIEW, x0: 0, x1: 100, y0: 0, y1: 100 });
    expect(ts.stats.decimated).toBe(true);
    expect(d.includes("L20 0") || d.includes("L20 100V0")).toBe(true);

    // 3b (OPEN, parity-deferred with Rust lod.rs): y = Infinity passes through to path.
    const infTs = TimeSeries.from([0, 1, 2], [[1, Infinity, 2]]);
    const dInf = infTs.trace(0, { left: 0, top: 0, width: 100, height: 100, x0: 0, x1: 2, y0: 0, y1: 10 });
    expect(dInf.includes("Infinity")).toBe(true);

    // 3c (FIXED): huge finite x0=-1e308, x1=1e308 guards NaN c0 to 0 (matches Rust) and draws non-empty geometry.
    const bigX = Array.from({ length: 20 }, (_, i) => 9e307 + i * 1e305);
    const bigY = new Array<number>(20).fill(5);
    const bigTs = TimeSeries.from(bigX, [bigY]);
    const dBig = bigTs.trace(0, { left: 0, top: 0, width: 2, height: 100, x0: -1e308, x1: 1e308, y0: 0, y1: 10 });
    expect(bigTs.stats.decimated).toBe(true);
    expect(dBig.startsWith("M")).toBe(true);
  });

  test("CE-TS-4 (FIXED): setData() with maxPoints truncation normalizes null x to NaN", () => {
    const ts = new TimeSeries({ series: 1, maxPoints: 2 });
    ts.setData([1, null as unknown as number, 3], [[10, 20, 30]]);
    expect(Number.isNaN(ts.x(0))).toBe(true);
  });
});

// ============================================================================
// 2. src/scale.ts, src/chart.ts, src/render.ts, src/draw.ts
// ============================================================================
describe("scale.ts, chart.ts, render.ts & draw.ts invariants & counterexamples", () => {
  test("proven: niceStep(raw) >= raw for all positive finite raw (outside subnormal underflow)", () => {
    for (const raw of [1e-6, 0.001, 0.1, 0.25, 0.3, 1, 2, 2.5, 5, 7.3, 99.9, 1e12]) {
      expect(niceStep(raw)).toBeGreaterThanOrEqual(raw * (1 - 1e-12));
    }
  });

  test("proven: fitText always terminates and fits within max width for positive max", () => {
    const fakeCx = {
      measureText: (t: string) => ({ width: [...t].reduce((a, ch) => a + (ch === "W" ? 12 : ch === "…" ? 7 : 4), 0) }),
    };
    for (const max of [1, 5, 10, 20, 35, 100]) {
      for (const s of ["", "a", "hello world", "WWWWWWWWWW", "iiiiiiWWWWWW"]) {
        expect(fakeCx.measureText(fitText(fakeCx, "11px test", s, max)).width).toBeLessThanOrEqual(max);
      }
    }
  });

  test("CE-TS-5 (FIXED): niceRange never returns inverted ranges and preserves containment under IEEE-754 rounding", () => {
    const [a1, b1] = niceRange(Infinity, -Infinity, 200, 100);
    expect(a1).toBeLessThan(b1);

    const [a2, b2] = niceRange(Infinity, -Infinity, 200, undefined, -50);
    expect(a2).toBeLessThan(b2);

    const [a3, b3] = niceRange(Infinity, -Infinity, 200, 10, 5);
    expect(a3).toBeLessThan(b3);

    const [nlo, nhi] = niceRange(1.7, 2.2, 200);
    expect(nlo).toBeLessThanOrEqual(1.7);
    expect(nhi).toBeGreaterThanOrEqual(2.2);

    const [nlo2, nhi2] = niceRange(-2.2, -1.7, 200);
    expect(nlo2).toBeLessThanOrEqual(-2.2);
    expect(nhi2).toBeGreaterThanOrEqual(-1.7);
  });

  test("CE-TS-6 (FIXED): valueTicks avoids duplicates past 2^53 and returns [] on non-finite bounds", () => {
    const dups = valueTicks(1e17, 1e17 + 16, 100);
    expect(dups.length).toBeLessThan(200);
    expect(new Set(dups).size).toBe(dups.length);

    expect(valueTicks(0, Infinity, 200)).toEqual([]);
  });

  test("CE-TS-7 (FIXED): timeTicks avoids duplicate ticks on huge timestamps, handles years 0..99, and guards minGap<=0", () => {
    const huge = timeTicks(1e16, 1e16 + 5, 500, 80, "utc");
    expect(huge.ticks.length).toBeLessThan(1000);
    expect(new Set(huge.ticks.map((t) => t.value)).size).toBe(huge.ticks.length);

    const zeroGap = timeTicks(0, 10_000, 500, 0, "utc");
    expect(zeroGap.ticks.length).toBeLessThan(1000);
    expect(zeroGap.ticks[zeroGap.ticks.length - 1].value).toBeGreaterThanOrEqual(8000);

    const y40 = new Date(0); y40.setUTCFullYear(40, 0, 1);
    const y60 = new Date(0); y60.setUTCFullYear(60, 0, 1);
    const early = timeTicks(y40.getTime(), y60.getTime(), 500, 80, "utc");
    expect(early.ticks.length).toBeGreaterThan(0);
  });

  test("CE-TS-8 (FIXED): ChartEngine rejects non-finite x0/x1, ignores NaN yMin, clamps narrow plot, and guards zoomAt overflow", () => {
    const engine = new ChartEngine();
    engine.setSize(400, 200); engine.update();
    engine.setXRange(-Infinity, Infinity);
    expect(Number.isFinite(engine.x0)).toBe(true);
    expect(Number.isFinite(engine.x1)).toBe(true);
    expect(Number.isFinite(engine.toPx(0))).toBe(true);

    const e2 = new ChartEngine();
    e2.setSize(400, 200); e2.setOptions({ yMin: NaN }); e2.update();
    expect(Number.isFinite(e2.y0)).toBe(true);
    expect(e2.y1).toBeGreaterThan(e2.y0);

    const e3 = new ChartEngine();
    e3.setStore(TimeSeries.from([0, 1000], [[100000, 200000]]));
    e3.setSeries([{ label: "a" }], PALETTE_LIGHT);
    e3.setSize(30, 100); e3.update();
    expect(e3.plot.left + e3.plot.width).toBeLessThanOrEqual(e3.width);

    const e4 = new ChartEngine();
    e4.setSize(400, 200); e4.setXRange(0, 1000, false); e4.update();
    e4.zoomAt(1e-308, e4.plot.left);
    expect(Number.isFinite(e4.x0)).toBe(true);
    expect(Number.isFinite(e4.x1)).toBe(true);
  });

  test("CE-TS-9 (FIXED): drawTooltip stays within canvas bounds on narrow width and large x", () => {
    const rects: { x: number; y: number; w: number; h: number }[] = [];
    const mockCx = {
      font: "", globalAlpha: 1, fillStyle: "", textAlign: "left", textBaseline: "top",
      measureText: (t: string) => ({ width: t.length * 8 }),
      beginPath: () => {}, fill: () => {},
      rect: (x: number, y: number, w: number, h: number) => rects.push({ x, y, w, h }),
      fillRect: (x: number, y: number, w: number, h: number) => rects.push({ x, y, w, h }),
      fillText: () => {},
    } as unknown as Ctx2D;

    drawTooltip(mockCx, THEME, [{ text: "a fairly long tooltip line here" }], 50, 50, 100, 100);
    expect(rects[0].w).toBeLessThanOrEqual(100);
    expect(rects[0].x).toBeGreaterThanOrEqual(0);
    expect(rects[0].x + rects[0].w).toBeLessThanOrEqual(100);

    rects.length = 0;
    drawTooltip(mockCx, THEME, [{ text: "hi" }], 500, 50, 200, 100);
    expect(rects[0].x).toBeGreaterThanOrEqual(0);
    expect(rects[0].x + rects[0].w).toBeLessThanOrEqual(200);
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
      let prev = -Infinity;
      for (const q of [0, 0.01, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99, 1]) {
        const v = store.quantile(0, q);
        expect(v).toBeGreaterThanOrEqual(store.min - 1e-9);
        expect(v).toBeLessThanOrEqual(store.max + 1e-9);
        expect(v).toBeGreaterThanOrEqual(prev - 1e-9);
        prev = v;
      }
    }
  });

  test("CE-TS-10 (FIXED): HeatmapStore.quantileOf clamps q < 0 to min and returns NaN for q = NaN", () => {
    const store = new HeatmapStore({ min: 0, max: 100, buckets: 10, scale: "linear" });
    store.add(1000, [5, 50, 95]);
    expect(store.quantile(0, -0.5)).toBeGreaterThanOrEqual(store.min);
    expect(Number.isNaN(store.quantile(0, NaN))).toBe(true);
  });

  test("CE-TS-11 (FIXED): HeatmapStore guards log overflow, buckets=NaN, maxColumns=0.5, NaN adds, and narrow log yTicks", () => {
    const extreme = new HeatmapStore({ min: 1e-200, max: 1e200, scale: "log", buckets: 10 });
    expect(Number.isFinite(extreme.edges[1])).toBe(true);
    expect(extreme.bucketOf(1e100)).toBeGreaterThan(0);

    const badBuckets = new HeatmapStore({ buckets: NaN });
    badBuckets.add(1000, 50);
    const col = badBuckets.column(0);
    expect(col.total).toBe(1);
    expect(Array.from(col.counts).reduce((a, b) => a + b, 0)).toBe(1);

    const zeroMax = new HeatmapStore({ maxColumns: 0.5 });
    zeroMax.add(1000, 10);
    expect(zeroMax.length()).toBe(1);

    const emptyCol = new HeatmapStore();
    emptyCol.add(1000, NaN);
    expect(emptyCol.length()).toBe(0);

    const narrowLog = new HeatmapStore({ min: 1.1, max: 1.9, scale: "log" });
    const eng = new HeatmapEngine();
    eng.store = narrowLog; eng.setSize(400, 200); eng.update(0, 10_000);
    expect(eng.yTicks.length).toBeGreaterThanOrEqual(2);
  });
});

// ============================================================================
// 4. src/logs.ts & src/logvolume.ts
// ============================================================================
describe("logs.ts & logvolume.ts invariants & counterexamples", () => {
  test("proven: for finite sorted logs, sum(histogram) === query().length", () => {
    const entries: LogEntry[] = [
      { time: 100, level: "info", message: "a" }, { time: 500, level: "warn", message: "b" },
      { time: 1200, level: "error", message: "a" }, { time: 2500, level: "fatal", message: "c" },
    ];
    const store = LogStore.from(entries), h = store.histogram(0, 2600, 1000);
    let total = 0;
    for (const l of LOG_LEVELS) for (let k = 0; k < h.buckets; k++) total += h.counts[l][k];
    expect(total).toBe(store.query({ from: 0, to: 2600 }).length);
  });

  test("CE-TS-12 (FIXED): LogStore.histogram includes entries at t1 on bucket boundaries and respects MAX_BUCKETS", () => {
    const store = LogStore.from([{ time: 1000, level: "error", message: "boom" }]);
    expect(store.query({ from: 0, to: 1000 }).length).toBe(1);

    const h1 = store.histogram(0, 1000, 1000);
    let sum1 = 0;
    for (const l of LOG_LEVELS) for (let k = 0; k < h1.buckets; k++) sum1 += h1.counts[l][k];
    expect(sum1).toBe(1);

    const h2 = store.histogram(0, 1000, 1000, { text: "boom" });
    let sum2 = 0;
    for (const l of LOG_LEVELS) for (let k = 0; k < h2.buckets; k++) sum2 += h2.counts[l][k];
    expect(sum2).toBe(1);

    expect(store.histogram(500, 100_000_500, 1).buckets).toBeLessThanOrEqual(100_000);
  });

  test("CE-TS-13 (FIXED): LogStore.query() does not poison cache on Infinity/-Infinity/NaN bounds", () => {
    const store = LogStore.from([
      { time: 100, level: "info", message: "hello" },
      { time: 200, level: "error", message: "world" },
    ]);
    expect(store.query({ from: Infinity }).length).toBe(0);
    expect(store.query({}).length).toBe(2);
  });

  test("CE-TS-14 (FIXED): LogStore.levelCounts() returns non-negative zeros when from > to", () => {
    const store = LogStore.from([
      { time: 100, level: "info", message: "a" },
      { time: 200, level: "info", message: "b" },
      { time: 300, level: "error", message: "c" },
    ]);
    expect(store.query({ from: 350, to: 150 }).length).toBe(0);
    const counts = store.levelCounts({ from: 350, to: 150 });
    expect(counts.info).toBe(0);
    expect(counts.error).toBe(0);
  });

  test("CE-TS-15 (FIXED): LogStore ignores NaN timestamps to preserve sorted order and clamps maxEntries >= 1", () => {
    const store = new LogStore();
    store.append({ time: 100, level: "info", message: "first" });
    store.append({ time: NaN, level: "info", message: "nan" });
    store.append({ time: 50, level: "info", message: "earlier" });
    expect(store.length()).toBe(2);
    expect(store.get(0).time).toBe(50);
    expect(store.get(1).time).toBe(100);

    const zeroMax = new LogStore({ maxEntries: 0.5 });
    zeroMax.append({ time: 100, level: "info", message: "kept" });
    expect(zeroMax.length()).toBe(1);
  });

  test("CE-TS-16 (FIXED): LogVolumeEngine.update normalizes inverted ranges so x1 > x0", () => {
    const store = LogStore.from([{ time: 50_000, level: "info", message: "hi" }]);
    const eng = new LogVolumeEngine();
    eng.setSize(400, 120);
    eng.update(store, {}, 100_000, 0);
    expect(eng.x1).toBeGreaterThan(eng.x0);
    expect(eng.hist!.buckets).toBeGreaterThan(0);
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
    const m = new TraceModel(spans), rows = m.rows();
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
      makeSpan({ spanId: "g2", parentId: "c2", service: "db", name: "scan", start: 25, duration: 50 }),
    ]);
    const rows = compareTraces(a, b);
    expect(rows.filter((r) => r.a).length).toBe(4);
    expect(rows.filter((r) => r.b).length).toBe(4);
    const ce = new ComparisonEngine();
    ce.set(a, b); ce.changedOnly = true;
    expect(ce.rows.map((r) => r.name)).toEqual(["req", "query", "scan"]);
  });

  test("CE-TS-17 (FIXED): TraceModel only detaches actual cycle members, deduplicates spanIds, and clamps negative/NaN bounds", () => {
    const m = new TraceModel([
      makeSpan({ spanId: "A", parentId: "B", service: "svc", start: 100, duration: 10 }),
      makeSpan({ spanId: "B", parentId: "A", service: "svc", start: 200, duration: 10 }),
      makeSpan({ spanId: "C", parentId: "A", service: "svc", start: 50, duration: 10 }),
    ]);
    expect(m.cycles).toEqual(["A"]);
    expect(m.parent(m.span("C")!)?.spanId).toBe("A");

    const dup = new TraceModel([
      makeSpan({ spanId: "x", service: "svc", start: 0, duration: 10 }),
      makeSpan({ spanId: "x", service: "svc", start: 5, duration: 20 }),
    ]);
    expect(dup.spans.length).toBe(dup.rows().length);

    const neg = new TraceModel([makeSpan({ spanId: "n", service: "svc", start: 100, duration: -20 })]);
    expect(neg.duration).toBeGreaterThanOrEqual(0);
    expect(neg.self(neg.span("n")!)).toBe(0);

    const nanM = new TraceModel([makeSpan({ spanId: "u", service: "svc", start: NaN, duration: 10 })]);
    expect(Number.isFinite(nanM.start)).toBe(true);
    expect(Number.isFinite(nanM.end)).toBe(true);
    expect(nanM.end).toBeGreaterThanOrEqual(nanM.start);
  });

  test("CE-TS-18 (FIXED): TraceModel.criticalPath picks trace-ending root; WaterfallEngine guards setView(NaN) & narrow viewport", () => {
    const m = new TraceModel([
      makeSpan({ spanId: "R1", service: "a", start: 0, duration: 50 }),
      makeSpan({ spanId: "R2", service: "b", start: 40, duration: 40 }),
    ]);
    const cp = m.criticalPath();
    expect(m.end).toBe(80);
    expect(cp.has("R2")).toBe(true);

    const wf = new WaterfallEngine();
    wf.setModel(m, PALETTE_LIGHT); wf.setSize(100, 200);
    expect(wf.timeline.left + wf.timeline.width).toBeLessThanOrEqual(wf.width);
    wf.setView(NaN, 50);
    expect(Number.isFinite(wf.v0)).toBe(true);
    expect(Number.isFinite(wf.v1)).toBe(true);
  });

  test("CE-TS-19 (FIXED): ComparisonEngine classifies NaN duration as 'same' and keeps finite span", () => {
    const a = new TraceModel([makeSpan({ spanId: "1", service: "s", name: "op", start: 0, duration: 10 })]);
    const b = new TraceModel([makeSpan({ spanId: "1", service: "s", name: "op", start: 0, duration: NaN })]);
    const ce = new ComparisonEngine();
    ce.set(a, b);
    expect(ce.kind(ce.all[0])).toBe("same");

    const c = new TraceModel([makeSpan({ spanId: "1", service: "s", name: "op", start: Infinity, duration: 0 })]);
    ce.set(a, c);
    expect(Number.isFinite(ce.span)).toBe(true);
    expect(ce.span).toBeGreaterThan(0);
  });
});

// ============================================================================
// 6. src/servicegraph.ts
// ============================================================================
describe("servicegraph.ts invariants & counterexamples", () => {
  test("proven: ServiceMapEngine.rank() produces a DAG over non-back edges so layer[from] < layer[to] for all non-back edges", () => {
    const g: ServiceGraph = {
      nodes: ["a", "b", "c", "d"].map((service, i) => ({ service, requests: 10, errors: 0, p50: 5, p95: 10, rate: 1, entry: i === 0 })),
      edges: [
        { from: "a", to: "b", calls: 10, errors: 0, p50: 2, p95: 4, rate: 1 },
        { from: "b", to: "c", calls: 10, errors: 0, p50: 2, p95: 4, rate: 1 },
        { from: "c", to: "a", calls: 2, errors: 0, p50: 2, p95: 4, rate: 0.2 },
        { from: "b", to: "b", calls: 1, errors: 0, p50: 1, p95: 1, rate: 0.1 },
        { from: "c", to: "d", calls: 5, errors: 0, p50: 2, p95: 4, rate: 0.5 },
      ],
      traces: 10, seconds: 10,
    };
    const eng = new ServiceMapEngine();
    eng.setGraph(g, PALETTE_LIGHT); eng.setSize(800, 400); eng.layout();
    expect(eng.nodes.length).toBe(4);
    for (const pe of eng.edges) if (!pe.back) expect(pe.from.layer).toBeLessThan(pe.to.layer);
  });

  test("CE-TS-20 (FIXED): serviceGraph() retains services in intra-service cycles without dangling edges and handles NaN start", () => {
    const g = serviceGraph([[
      makeSpan({ spanId: "1", parentId: "2", service: "A", start: 0, duration: 10 }),
      makeSpan({ spanId: "2", parentId: "1", service: "A", start: 1, duration: 10 }),
      makeSpan({ spanId: "3", parentId: "2", service: "B", start: 2, duration: 5 }),
    ]]);
    const nodeNames = new Set(g.nodes.map((n) => n.service));
    expect(nodeNames.has("A")).toBe(true);
    expect(nodeNames.has("B")).toBe(true);
    expect(g.edges.length).toBe(1);
    expect(nodeNames.has(g.edges[0].from)).toBe(true);

    const g2 = serviceGraph([[
      makeSpan({ spanId: "1", parentId: "2", service: "A", start: 0, duration: 10 }),
      makeSpan({ spanId: "2", parentId: "1", service: "A", start: 1, duration: 10 }),
    ]]);
    expect(g2.traces).toBe(1);
    expect(g2.nodes.length).toBe(1);

    const g3 = serviceGraph([
      [makeSpan({ spanId: "1", service: "A", start: 1000, duration: 10 })],
      [makeSpan({ spanId: "2", service: "A", start: NaN, duration: 10 })],
    ]);
    expect(Number.isFinite(g3.seconds)).toBe(true);
    expect(Number.isNaN(g3.nodes[0].rate)).toBe(true);
  });

  test("CE-TS-21 (FIXED): ServiceMapEngine.layout() keeps adjacent column boxes non-overlapping on narrow viewports", () => {
    const g = serviceGraph([[
      makeSpan({ spanId: "1", service: "A", start: 0, duration: 100 }),
      makeSpan({ spanId: "2", parentId: "1", service: "B", start: 10, duration: 80 }),
      makeSpan({ spanId: "3", parentId: "2", service: "C", start: 20, duration: 60 }),
      makeSpan({ spanId: "4", parentId: "3", service: "D", start: 30, duration: 40 }),
    ]]);
    const eng = new ServiceMapEngine();
    eng.setGraph(g, PALETTE_LIGHT); eng.setSize(160, 200); eng.layout();
    const byLayer = [...eng.nodes].sort((a, b) => a.layer - b.layer);
    for (let i = 1; i < byLayer.length; i++) expect(byLayer[i - 1].x + byLayer[i - 1].w).toBeLessThanOrEqual(byLayer[i].x);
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
      for (const c of n.children) { expect(c.depth).toBe(n.depth + 1); checkTree(c); }
    };
    checkTree(p1);
    const sw = sandwichProfile(p1, "b")!;
    checkTree(sw.callers); checkTree(sw.callees);
    const diff = diffProfiles(p1, p2);
    checkTree(diff);
    const walkDiff = (n: ProfileNode) => {
      const r = diffRatio(n, diff);
      expect(r).toBeGreaterThanOrEqual(-1); expect(r).toBeLessThanOrEqual(1);
      for (const c of n.children) walkDiff(c);
    };
    walkDiff(diff);

    const fe = new FlameEngine();
    fe.setRoot(p1); fe.setSize(600, 300); fe.layout();
    const byDepth = new Map<number, { x: number; w: number }[]>();
    for (const fr of fe.frames) {
      expect(fr.x).toBeGreaterThanOrEqual(-1e-9);
      expect(fr.x + fr.w).toBeLessThanOrEqual(600 + 1e-9);
      const list = byDepth.get(fr.depth) ?? []; list.push(fr); byDepth.set(fr.depth, list);
    }
    for (const list of byDepth.values()) {
      list.sort((a, b) => a.x - b.x);
      for (let i = 1; i < list.length; i++) expect(list[i].x).toBeGreaterThanOrEqual(list[i - 1].x + list[i - 1].w - 1e-9);
    }
  });

  test("CE-TS-22 (FIXED): profileFromStacks rejects Infinity, profileFromTree handles overflow, profileFromFoldedAsync clamps linesPerSlice", async () => {
    const infProf = profileFromStacks([{ frames: ["main"], value: Infinity }]);
    expect(infProf.value).toBe(0);
    const fe = new FlameEngine();
    fe.setRoot(infProf); fe.setSize(400, 200); fe.layout();
    for (const fr of fe.frames) expect(Number.isFinite(fr.w)).toBe(true);

    const bigTree = profileFromTree({ name: "root", children: [{ name: "a", value: 1e308 }, { name: "b", value: 1e308 }] });
    expect(bigTree.self).toBe(0);

    const ac = new AbortController();
    let yields = 0;
    const prof = await profileFromFoldedAsync("a;b 1\nc;d 2\n", {
      linesPerSlice: 0,
      signal: ac.signal,
      yieldTo: async () => { yields++; if (yields >= 10) ac.abort(new Error("stuck-in-infinite-loop")); },
    });
    expect(prof.value).toBe(3);
    expect(yields).toBeLessThan(10);
  });

  test("CE-TS-23 (FIXED): diffColor clamps out-of-range/NaN, FlameEngine.maxDepth includes above frames, moveCursor('child') works after sortProfile('name')", () => {
    expect(diffColor(2)).toMatch(/^#[0-9a-f]{6}$/);
    expect(diffColor(-2)).toMatch(/^#[0-9a-f]{6}$/);
    expect(diffColor(NaN)).toMatch(/^#[0-9a-f]{6}$/);

    const prof = profileFromFolded("a;b;c 100\n");
    const deep = prof.children[0].children[0].children[0];
    const fe = new FlameEngine();
    fe.setRoot(prof); fe.zoomTo(deep); fe.setSize(0.2, 100); fe.layout();
    expect(fe.frames.length).toBe(3);
    expect(fe.maxDepth).toBe(2);

    const before = profileFromFolded("alpha 50\nbeta 50\n"), after = profileFromFolded("beta 100\n");
    const diff = diffProfiles(before, after);
    sortProfile(diff, "name");
    const fe2 = new FlameEngine();
    fe2.setRoot(diff); fe2.moveCursor("parent");
    expect(fe2.moveCursor("child")).toBe(true);
    expect(fe2.cursor?.name).toBe("beta");
  });
});

// ============================================================================
// 8. src/controller.ts (ChartSync & ChartController)
// ============================================================================
describe("controller.ts (ChartSync & ChartController) invariants & counterexamples", () => {
  test("proven: ChartSync prevents self-echo via `from` id and deduplicates identical finite updates", () => {
    const sync = createChartSync();
    const id1 = sync._join(), id2 = sync._join();
    expect(id1).not.toBe(id2);
    let fires = 0;
    effect(() => { sync._range(); fires++; });
    expect(fires).toBe(1);
    sync._setRange([100, 200], id1);
    expect(fires).toBe(2);
    sync._setRange([100, 200], id1);
    expect(fires).toBe(2);
  });

  test("CE-TS-24 (FIXED): ChartSync honors zoom:false on reset(), deduplicates NaN, rejects inverted ranges, and toImage rejects invalid scale", async () => {
    const noZoom = createChartSync({ zoom: false });
    let rangeFires = 0;
    effect(() => { noZoom._range(); rangeFires++; });
    expect(rangeFires).toBe(1);
    noZoom._setRange([10, 20], 1);
    noZoom.reset();
    expect(rangeFires).toBe(1);

    const sync = createChartSync();
    let cursorFires = 0;
    effect(() => { sync._cursor(); cursorFires++; });
    sync._setCursor(NaN, 1); sync._setCursor(NaN, 1); sync._setCursor(NaN, 1);
    expect(cursorFires).toBe(2);

    sync._setRange([200, 100], 1);
    expect(sync.range()).toBeNull();

    const ctrl = createChartController(), engine = new ChartEngine();
    engine.setSize(200, 100); engine.update();
    ctrl._attach(engine, () => {}, () => THEME);
    let threwRangeError = false;
    try { await ctrl.toImage({ width: 100, height: 50, scale: -1 }); } catch (e) { threwRangeError = e instanceof RangeError; }
    expect(threwRangeError).toBe(true);
  });
});
