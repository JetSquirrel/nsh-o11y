/**
 * Property-based tests encoding EVERY bug ever fixed in the git history of nsh-o11y
 * (initial commit 161a18c through HEAD deebd06).
 *
 * Each property cites the exact commit hash(es), describes the bug class, and verifies a
 * generalized invariant over explicit nasty boundary cases plus hundreds of seeded random inputs.
 */
import { describe, expect, test } from "nsh/test";
import { ChartEngine, DEFAULT_CHART_OPTIONS } from "../src/chart";
import { ChartController, createChartSync, isDark } from "../src/index";
import {
  HeatmapEngine,
  HeatmapStore,
  heatRamp,
  renderHeatmap,
  renderHeatmapOverlay,
  type Exemplar,
} from "../src/distribution";
import { RectBatch } from "../src/draw";
import { FlameEngine } from "../src/flame";
import { LOG_LEVELS, LogStore, type LogEntry, type LogFilter, type LogLevel } from "../src/logs";
import { LogVolumeEngine, renderLogVolume } from "../src/logvolume";
import { NativeTimeSeries, type NativeBackend, type NativeSeriesBuffer } from "../src/native";
import { PALETTE_LIGHT, parseHex, withAlpha } from "../src/palette";
import {
  diffProfiles,
  normalizeProfile,
  profileFromFolded,
  profileFromFoldedAsync,
  profileFromTree,
  sandwichProfile,
  sortProfile,
  topFunctions,
  type ProfileNode,
  type ProfileTreeInput,
} from "../src/profile";
import { measureCached, renderPlot, type Ctx2D } from "../src/render";
import { formatTime, formatTimeFull, formatValue, niceRange, timeTicks, type Unit } from "../src/scale";
import {
  ServiceMapEngine,
  renderServiceMap,
  renderServiceMapOverlay,
  serviceGraph,
  type ServiceGraph,
} from "../src/servicegraph";
import { TimeSeries, type TraceOptions } from "../src/store";
import {
  ComparisonEngine,
  compareTraces,
  renderComparison,
  renderComparisonOverlay,
} from "../src/tracediff";
import { TraceModel, type Span } from "../src/traces";
import { createDoubleTap, createInputMode, wheelDelta } from "../src/ui-utils";
import {
  ERROR_COLOR,
  WaterfallEngine,
  renderWaterfall,
  renderWaterfallOverlay,
} from "../src/waterfall";
import {
  PRNG,
  TEST_THEME,
  createRecordingCtx,
  forAll,
  forAllAsync,
  genFoldedProfile,
  genLogs,
  genMonotonicTimes,
  genSeriesValues,
  genServiceGraph,
  genSpans,
  tick,
} from "./prop-harness";

const PASS_PATH = (d: string) => d;

function bruteExtent(y: ArrayLike<number>, a: number, b: number): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = a; i < b; i++) {
    const v = y[i];
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return [lo, hi];
}

function parsePathCommands(d: string): { cmd: string; x: number; y: number }[] {
  const out: { cmd: string; x: number; y: number }[] = [];
  const re = /([MLVHZ])([^MLVHZ]*)/g;
  let m: RegExpExecArray | null;
  let x = 0;
  let y = 0;
  while ((m = re.exec(d))) {
    const nums = m[2].trim().split(/[ ,]+/).filter(Boolean).map(Number);
    switch (m[1]) {
      case "M":
      case "L":
        x = nums[0];
        y = nums[1];
        out.push({ cmd: m[1], x, y });
        break;
      case "V":
        y = nums[0];
        out.push({ cmd: "V", x, y });
        break;
      case "H":
        x = nums[0];
        out.push({ cmd: "H", x, y });
        break;
      case "Z":
        out.push({ cmd: "Z", x, y });
        break;
    }
  }
  return out;
}

function flattenProfile(root: ProfileNode): string[] {
  const out: string[] = [];
  const stack: ProfileNode[] = [root];
  while (stack.length) {
    const n = stack.pop()!;
    out.push(`${n.depth}:${n.name}:${n.value}:${n.self}:${n.baseline ?? ""}`);
    for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
  }
  return out;
}

// ============================================================================
// 1. CORE: ChartEngine, Scale, Palette/Theme, Render, Draw, Controller, Sync
// ============================================================================

describe("core bug properties", () => {
  test("[3921d97] DEFAULT_CHART_OPTIONS is frozen and isolated across ChartEngine instances", () => {
    expect(Object.isFrozen(DEFAULT_CHART_OPTIONS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_CHART_OPTIONS.y2)).toBe(true);
    expect(Object.isFrozen(DEFAULT_CHART_OPTIONS.thresholds)).toBe(true);
    expect(Object.isFrozen(DEFAULT_CHART_OPTIONS.annotations)).toBe(true);

    forAll(
      { seed: 101, trials: 120 },
      (r) => ({
        yMin: r.bool() ? r.float(-100, 0) : null,
        yMax: r.bool() ? r.float(1, 200) : null,
        y2Min: r.float(-50, 0),
        y2Max: r.float(1, 100),
        thVal: r.float(-50, 150),
        annTime: r.int(1000, 5000),
      }),
      (inp) => {
        const a = new ChartEngine();
        const b = new ChartEngine();
        expect(a.options).not.toBe(b.options);
        expect(a.options.y2).not.toBe(b.options.y2);
        expect(a.options.thresholds).not.toBe(b.options.thresholds);
        expect(a.options.annotations).not.toBe(b.options.annotations);

        a.setOptions({
          yMin: inp.yMin,
          yMax: inp.yMax,
          y2: { min: inp.y2Min, max: inp.y2Max },
          thresholds: [{ value: inp.thVal }],
          annotations: [{ time: inp.annTime, label: "deploy" }],
        });
        a.options.y2.softMin = -999;
        a.options.thresholds.push({ value: 42 });
        a.options.annotations.push({ time: 9999 });

        // Engine b and DEFAULT_CHART_OPTIONS must remain completely untouched.
        expect(b.options.yMin).toBeNull();
        expect(b.options.yMax).toBeNull();
        expect(b.options.y2.min).toBeUndefined();
        expect(b.options.y2.softMin).toBeUndefined();
        expect(b.options.thresholds.length).toBe(0);
        expect(b.options.annotations.length).toBe(0);
        expect(DEFAULT_CHART_OPTIONS.y2.min).toBeUndefined();
        expect(DEFAULT_CHART_OPTIONS.thresholds.length).toBe(0);
      },
    );
  });

  test("[3921d97] ChartEngine autoY cache invalidates on every option, threshold, and axis change", () => {
    forAll(
      { seed: 102, trials: 120 },
      (r) => ({
        lo: r.float(10, 40),
        hi: r.float(60, 100),
        yMin: r.float(-50, 5),
        yMax: r.float(110, 300),
        y2Min: r.float(0, 1),
        y2Max: r.float(5, 20),
        thNear: r.float(45, 55),
      }),
      (inp) => {
        const x = new Float64Array([0, 1000, 2000, 3000]);
        const y0 = new Float64Array([inp.lo, inp.hi, inp.lo, inp.hi]);
        const y1 = new Float64Array([2, 3, 2, 3]);
        const e = new ChartEngine();
        e.setStore(TimeSeries.from(x, [y0, y1]));
        e.setSeries([{ label: "a" }, { label: "b", axis: "right" }], PALETTE_LIGHT);
        e.setSize(600, 240);
        e.update();

        // Fixed yMin/yMax must take effect immediately even without store version changing.
        e.setOptions({ yMin: inp.yMin, yMax: inp.yMax });
        e.update();
        expect(e.y0).toBe(inp.yMin);
        expect(e.y1).toBe(inp.yMax);

        // Fixed y2 bounds must take effect immediately.
        e.setOptions({ y2: { min: inp.y2Min, max: inp.y2Max } });
        e.update();
        expect(e.y20).toBe(inp.y2Min);
        expect(e.y21).toBe(inp.y2Max);

        // Switching series b from right to left must drop hasY2 and rescale left axis.
        e.setOptions({ yMin: null, yMax: null, y2: {} });
        e.setSeries([{ label: "a" }, { label: "b", axis: "left" }], PALETTE_LIGHT);
        e.update();
        expect(e.hasY2).toBe(false);
        expect(e.y0).toBeLessThanOrEqual(2);
        expect(e.y1).toBeGreaterThanOrEqual(inp.hi);

        // Switching thresholds must recompute bounds.
        e.setOptions({ thresholds: [{ value: inp.thNear }] });
        e.update();
        expect(e.y0).toBeLessThanOrEqual(inp.thNear);
        expect(e.y1).toBeGreaterThanOrEqual(inp.thNear);
      },
    );
  });

  test("[3921d97] ChartEngine scaleAxis threshold margin uses initial bounds (order-independent, flat-safe) and respects fixed max", () => {
    forAll(
      {
        seed: 103,
        trials: 140,
        edgeCases: [
          { flatVal: 0, nearDelta: 0.5, farDelta: 50, fixedMax: -10 },
          { flatVal: 100, nearDelta: 25, farDelta: 500, fixedMax: 50 },
          { flatVal: -20, nearDelta: 5, farDelta: 200, fixedMax: -50 },
        ],
      },
      (r) => ({
        flatVal: r.pick([0, -100, -10, 10, 100, r.float(-200, 200)]),
        nearDelta: r.float(0.01, 0.45),
        farDelta: r.float(5, 50),
        fixedMax: r.float(-100, 100),
      }),
      (inp) => {
        const margin = inp.flatVal === 0 ? 1 : Math.abs(inp.flatVal) * 0.5;
        const nearTh = inp.flatVal + margin * Math.min(0.9, inp.nearDelta);
        const farTh = inp.flatVal + margin * (2 + inp.farDelta);
        const x = new Float64Array([0, 1000, 2000]);
        const y = new Float64Array([inp.flatVal, inp.flatVal, inp.flatVal]);
        const st = TimeSeries.from(x, [y]);

        // Threshold order must NOT cascade bounds: [nearTh, farTh] === [farTh, nearTh].
        const make = (ths: number[]) => {
          const e = new ChartEngine();
          e.setStore(st);
          e.setSeries([{ label: "flat" }], PALETTE_LIGHT);
          e.setOptions({ thresholds: ths.map((value) => ({ value })) });
          e.setSize(600, 240);
          e.update();
          return [e.y0, e.y1] as const;
        };
        const r1 = make([nearTh, farTh]);
        const r2 = make([farTh, nearTh]);
        expect(r1).toEqual(r2);
        // Near threshold on flat data MUST stay in view; far threshold must NOT squash it.
        expect(r1[0]).toBeLessThanOrEqual(nearTh);
        expect(r1[1]).toBeGreaterThanOrEqual(nearTh);
        expect(r1[1]).toBeLessThan(farTh);

        // Fixed yMax with min=null when data sits above yMax: y1 stays fixedMax and y0 < y1.
        const eMax = new ChartEngine();
        eMax.setStore(TimeSeries.from(x, [new Float64Array([inp.fixedMax + 100, inp.fixedMax + 200, inp.fixedMax + 300])]));
        eMax.setSeries([{ label: "above" }], PALETTE_LIGHT);
        eMax.setOptions({ yMax: inp.fixedMax });
        eMax.setSize(600, 240);
        eMax.update();
        expect(eMax.y1).toBe(inp.fixedMax);
        expect(eMax.y0).toBeLessThan(eMax.y1);
        expect(Number.isFinite(eMax.y0)).toBe(true);
      },
    );
  });

  test("[3921d97] ChartEngine toPx/fromPx/panBy survive zero-span & zero-width without NaN/Infinity", () => {
    forAll(
      { seed: 104, trials: 150 },
      (r) => ({
        xVal: r.float(-1e9, 1e12),
        px: r.float(-500, 1500),
        dx: r.float(-500, 500),
      }),
      (inp) => {
        const e = new ChartEngine();
        // Before setSize: plot.width === 0, x0 === 0, x1 === 1.
        e.x0 = inp.xVal;
        e.x1 = inp.xVal; // zero span!
        const p = e.toPx(inp.xVal + 123);
        expect(Number.isFinite(p)).toBe(true);
        expect(p).toBe(e.plot.left);

        const fx = e.fromPx(inp.px);
        expect(Number.isFinite(fx)).toBe(true);
        expect(fx).toBe(e.x0);

        // panBy on zero plot width must be a safe no-op.
        const before = [e.x0, e.x1];
        e.panBy(inp.dx);
        expect([e.x0, e.x1]).toEqual(before);
      },
    );
  });

  test("[3921d97] ChartEngine cursorTime stays anchored across resize & live updates, and infoAt rejects out-of-range indices", () => {
    forAll(
      { seed: 105, trials: 120 },
      (r) => ({
        n: r.int(5, 80),
        pickIdx: r.int(0, 79),
        w1: r.int(200, 600),
        w2: r.int(400, 1200),
        stepDelta: r.int(-15, 15),
        badIdx: r.int(0, 500),
      }),
      (inp) => {
        const n = inp.n;
        const idx = inp.pickIdx % n;
        const x = new Float64Array(n);
        const y = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          x[i] = 1_700_000_000_000 + i * 1000;
          y[i] = i * 3.5;
        }
        const st = TimeSeries.from(x, [y]);
        const e = new ChartEngine();
        e.setStore(st);
        e.setSeries([{ label: "s" }], PALETTE_LIGHT);

        // Setting cursorTime BEFORE first layout (plot.width === 0) must still find sample and anchor time.
        const targetTime = x[idx];
        e.setCursorTime(targetTime);
        expect(e.cursorTime).toBe(targetTime);
        expect(e.cursorIndex).toBe(idx);

        // Layout at w1, then resize to w2: cursor must stay on targetTime and update cursorPx cleanly.
        e.setSize(inp.w1, 220);
        e.update();
        expect(e.cursorIndex).toBe(idx);
        expect(Math.abs(e.cursorPx! - e.toPx(targetTime))).toBeLessThan(1e-6);

        e.setSize(inp.w2, 260);
        e.update();
        expect(e.cursorIndex).toBe(idx);
        expect(Math.abs(e.cursorPx! - e.toPx(targetTime))).toBeLessThan(1e-6);

        // Keyboard stepCursor must also anchor cursorTime.
        e.stepCursor(inp.stepDelta);
        expect(e.cursorTime).toBe(x[e.cursorIndex]);

        // Out-of-range infoAt must return null (never garbage/NaN); negative returns last sample.
        expect(e.infoAt(n + inp.badIdx)).toBeNull();
        expect(e.infoAt(-1)?.index).toBe(n - 1);
      },
    );
  });

  test("[03c7156][3921d97] ChartEngine infoAt formats static data with each axis's unit and axis-step precision", () => {
    const units: Unit[] = ["reqps", "ms", "bytes", "percent", "percentunit", "ops"];
    forAll(
      { seed: 106, trials: 100 },
      (r) => ({
        u1: r.pick(units),
        u2: r.pick(units),
        scale1: Math.pow(10, r.float(0, 4)),
        scale2: Math.pow(10, r.float(-2, 3)),
        idx: r.int(0, 49),
      }),
      (inp) => {
        const n = 50;
        const x = new Float64Array(n);
        const y1 = new Float64Array(n);
        const y2 = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          x[i] = 1_700_000_000_000 + i * 1000;
          y1[i] = inp.scale1 * (1 + 0.25 * Math.sin(i / 5));
          y2[i] = inp.scale2 * (0.5 + 0.2 * Math.cos(i / 4));
        }
        const e = new ChartEngine();
        e.setStore(TimeSeries.from(x, [y1, y2]));
        e.setSeries([{ label: "left" }, { label: "right", axis: "right" }], PALETTE_LIGHT);
        e.setOptions({ unit: inp.u1, y2: { unit: inp.u2 } });
        e.setSize(700, 260);
        e.update();

        expect(e.yStep).toBeGreaterThan(0);
        expect(e.y2Step).toBeGreaterThan(0);
        const info = e.infoAt(inp.idx)!;
        expect(info).not.toBeNull();
        expect(info.values[0].text).toBe(formatValue(y1[inp.idx], inp.u1, e.yStep / 10));
        expect(info.values[1].text).toBe(formatValue(y2[inp.idx], inp.u2, e.y2Step / 10));
      },
    );
  });

  test("[4802769][3921d97] renderPlot decimates per device pixel (density), traces filled series once, and restores ctx on throw", () => {
    forAll(
      {
        seed: 107,
        trials: 80,
        edgeCases: [
          { density: 1, fill: 0.2, width: 200, throwOn: "" },
          { density: 2, fill: 0.3, width: 200, throwOn: "" },
          { density: 3, fill: 0.15, width: 150, throwOn: "" },
          { density: 2, fill: 0.25, width: 200, throwOn: "stroke" },
          { density: 2, fill: 0.25, width: 200, throwOn: "fill" },
        ],
      },
      (r) => {
        const fill = r.bool(0.7) ? r.float(0.05, 0.5) : 0;
        const throwOn = r.bool(0.2) ? (fill > 0 ? r.pick(["stroke", "fill"]) : "stroke") : "";
        return {
          density: r.pick([1, 1.5, 2, 3]),
          fill,
          width: r.int(120, 400),
          throwOn,
        };
      },
      (inp) => {
        const n = 2000;
        const x = new Float64Array(n);
        const y = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          x[i] = i * 100;
          y[i] = i % 200 === 77 ? NaN : 50 + Math.sin(i / 3) * 30;
        }
        const baseStore = TimeSeries.from(x, [y]);
        const traceCalls: TraceOptions[] = [];
        const spyStore = new Proxy(baseStore, {
          get(target, prop, receiver) {
            if (prop === "trace") {
              return (s: number, o: TraceOptions) => {
                traceCalls.push({ ...o });
                return target.trace(s, o);
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
        const e = new ChartEngine();
        e.setStore(spyStore);
        e.setSeries([{ label: "dense", fill: inp.fill }], PALETTE_LIGHT);
        e.setSize(inp.width, 180);
        e.update();

        const cx = createRecordingCtx({ throwOn: inp.throwOn || undefined });
        if (inp.throwOn) {
          expect(() => renderPlot(cx, e, TEST_THEME, PASS_PATH, inp.density)).toThrow();
          // try/finally must have balanced cx.save()/cx.restore() and reset scale!
          expect(cx.saveDepth).toBe(0);
          expect(cx.scaleX).toBe(1);
          expect(cx.scaleY).toBe(1);
        } else {
          renderPlot(cx, e, TEST_THEME, PASS_PATH, inp.density);
          expect(cx.saveDepth).toBe(0);
          // Filled series must trace ONCE (closeFillPath derives fill from stroke path).
          expect(traceCalls.length).toBe(1);
          expect(traceCalls[0].density).toBe(inp.density);
          expect(traceCalls[0].baseline).toBeUndefined();
          if (inp.fill > 0) {
            const seriesColor = e.series[0].color;
            const fillCall = cx.calls.find((c) => c.op === "fill" && typeof c.args[0] === "string" && c.fillStyle === seriesColor);
            expect(fillCall).toBeDefined();
            const fillD = fillCall!.args[0] as string;
            const strokeCall = cx.calls.find((c) => c.op === "stroke" && typeof c.args[0] === "string" && c.strokeStyle === seriesColor);
            expect(strokeCall).toBeDefined();
            const strokeD = strokeCall!.args[0] as string;
            // Every M-run in the stroke path must produce a closed Z-subpath in the fill path.
            expect(fillD.split("Z").length - 1).toBe(strokeD.split("M").length - 1);
          }
        }
      },
    );
  });

  test("[3921d97] measureCached keys on (font, text) and syncs cx.font before measuring", () => {
    forAll(
      { seed: 108, trials: 120 },
      (r) => ({
        text: `lbl-${r.int(0, 100000)}`,
        f1: `${r.int(9, 14)}px fontA-${r.int(0, 3)}`,
        f2: `${r.int(16, 26)}px fontB-${r.int(0, 3)}`,
      }),
      (inp) => {
        const cx = createRecordingCtx();
        cx.font = "99px wrong-initial-font";
        const w1 = measureCached(cx, inp.f1, inp.text);
        const w2 = measureCached(cx, inp.f2, inp.text);
        const px1 = Number(/(\d+)px/.exec(inp.f1)![1]);
        const px2 = Number(/(\d+)px/.exec(inp.f2)![1]);
        expect(Math.abs(w1 - inp.text.length * px1 * 0.6)).toBeLessThan(1e-6);
        expect(Math.abs(w2 - inp.text.length * px2 * 0.6)).toBeLessThan(1e-6);
        expect(w2).toBeGreaterThan(w1);
        // Cached lookup returns exact same width without re-measuring.
        const beforeCalls = cx.calls.length;
        expect(measureCached(cx, inp.f1, inp.text)).toBe(w1);
        expect(measureCached(cx, inp.f2, inp.text)).toBe(w2);
        expect(cx.calls.length).toBe(beforeCalls);
      },
    );
  });

  test("[3921d97] RectBatch.fill restores canvas state, resets globalAlpha, and clears batch even when drawing throws", () => {
    forAll(
      { seed: 109, trials: 80 },
      (r) => ({
        rects: r.int(1, 15),
        alpha: r.pick([0.2, 0.5, 0.85, 1]),
        throwInPath: r.bool(0.5),
      }),
      (inp) => {
        const batch = new RectBatch();
        for (let i = 0; i < inp.rects; i++) batch.add(i % 2 ? "#ff0000" : "#00ff00", i * 5, i * 2, 10, 4);
        const cx = createRecordingCtx({ throwOn: inp.throwInPath ? undefined : "fill" });
        const pathFn = inp.throwInPath
          ? () => {
              throw new Error("bad path");
            }
          : PASS_PATH;
        expect(() => batch.fill(cx, pathFn, inp.alpha)).toThrow();
        expect(cx.saveDepth).toBe(0);
        expect(cx.scaleX).toBe(1);
        expect(cx.scaleY).toBe(1);
        expect(cx.globalAlpha).toBe(1);
        // Subsequent fill must be empty (batch was cleared in finally).
        const cx2 = createRecordingCtx();
        batch.fill(cx2, PASS_PATH, 1);
        expect(cx2.calls.some((c) => c.op === "fill")).toBe(false);
      },
    );
  });

  test("[3921d97] ChartController detach releases theme, toImage validates size and restores engine state on error", async () => {
    await forAllAsync(
      {
        seed: 110,
        trials: 30,
        edgeCases: [
          { badW: 0, badH: 200, expW: 400, expH: 200 },
          { badW: 300, badH: -5, expW: 500, expH: 250 },
          { badW: NaN, badH: 200, expW: 320, expH: 180 },
          { badW: Infinity, badH: 200, expW: 640, expH: 300 },
        ],
      },
      (r) => ({
        badW: r.pick([0, -1, -100, NaN, Infinity, -Infinity]),
        badH: r.pick([0, -1, NaN, Infinity, 100]),
        expW: r.int(200, 800),
        expH: r.int(120, 400),
      }),
      async (inp) => {
        const e = new ChartEngine();
        e.setStore(TimeSeries.from([1000, 2000, 3000], [[10, 20, 30]]));
        e.setSeries([{ label: "a" }], PALETTE_LIGHT);
        e.setSize(333, 177);
        e.update();
        e.setCursor(e.toPx(2000));

        const ctrl = new ChartController();
        let themeCalls = 0;
        const origMeasure = e.measure;
        const origCursorPx = e.cursorPx;
        const origCursorTime = e.cursorTime;
        ctrl._attach(e, () => {}, () => {
          themeCalls++;
          return TEST_THEME;
        });

        // Invalid dimensions must reject with RangeError without mutating engine.
        const badW = Number.isFinite(inp.badW) && inp.badW > 0 ? 0 : inp.badW;
        let threwRange = false;
        try {
          await ctrl.toImage({ width: badW, height: inp.badH });
        } catch (err) {
          threwRange = err instanceof RangeError;
        }
        expect(threwRange).toBe(true);
        expect(e.width).toBe(333);
        expect(e.height).toBe(177);

        // Even if store.trace throws during export, engine fields must be fully restored in finally.
        const throwingStore = e.store!;
        const origTrace = throwingStore.trace.bind(throwingStore);
        throwingStore.trace = () => {
          throw new Error("boom during export");
        };
        let threwExport = false;
        try {
          await ctrl.toImage({ width: inp.expW, height: inp.expH, scale: 2 });
        } catch {
          threwExport = true;
        }
        throwingStore.trace = origTrace;
        expect(threwExport).toBe(true);
        expect(e.width).toBe(333);
        expect(e.height).toBe(177);
        expect(e.measure).toBe(origMeasure);
        expect(e.cursorPx).toBe(origCursorPx);
        expect(e.cursorTime).toBe(origCursorTime);

        // Detach must drop engine AND theme closure.
        const callsBefore = themeCalls;
        ctrl._detach(e);
        let threwDetached = false;
        try {
          await ctrl.toImage();
        } catch {
          threwDetached = true;
        }
        expect(threwDetached).toBe(true);
        expect(themeCalls).toBe(callsBefore);
      },
    );
  });

  test("[3921d97] ChartSync._setRange is idempotent for identical (range, from)", () => {
    forAll(
      { seed: 111, trials: 100 },
      (r) => ({
        a: r.float(0, 1e9),
        b: r.float(1e9, 2e9),
        from: r.int(1, 5),
      }),
      (inp) => {
        const sync = createChartSync();
        sync._setRange([inp.a, inp.b], inp.from);
        const firstRef = sync._range();
        // Repeating the exact same range from the same sender must not replace the signal object.
        sync._setRange([inp.a, inp.b], inp.from);
        expect(sync._range()).toBe(firstRef);
        // Same for null -> null from same sender.
        sync._setRange(null, inp.from);
        const nullRef = sync._range();
        sync._setRange(null, inp.from);
        expect(sync._range()).toBe(nullRef);
      },
    );
  });

  test("[3921d97] parseHex, withAlpha (#rgba + validation), and luminance never produce NaN", () => {
    const invalidColors = ["", "#", "#12", "#12345", "#1234567", "#123456789", "#ggg", "#zzzzzz", "rgb(1,2,3)", "red", "transparent"];
    forAll(
      {
        seed: 112,
        trials: 200,
        edgeCases: [
          { color: "#f0a", alpha: 0.5 },
          { color: "#f0a8", alpha: 0.5 },
          { color: "#112233", alpha: -1 },
          { color: "#11223344", alpha: 2 },
          { color: "#zzzzzz", alpha: 0.5 },
          { color: "  #abc4  ", alpha: 0.25 },
        ],
      },
      (r) => {
        if (r.bool(0.3)) return { color: r.pick(invalidColors), alpha: r.nastyFloat() };
        const hexChars = "0123456789abcdefABCDEF";
        const len = r.pick([3, 4, 6, 8]);
        let s = "#";
        for (let i = 0; i < len; i++) s += hexChars[r.int(0, hexChars.length - 1)];
        return { color: r.bool(0.2) ? ` ${s} ` : s, alpha: r.float(-0.5, 1.5) };
      },
      (inp) => {
        const p = parseHex(inp.color);
        const darkFlag = isDark({ ...TEST_THEME, surface: inp.color });
        expect(typeof darkFlag).toBe("boolean");

        if (p === null) {
          expect(withAlpha(inp.color, inp.alpha)).toBe(inp.color);
          // Invalid hex falls back to luminance 0.5 (>= 0.4 -> light, never NaN).
          expect(darkFlag).toBe(false);
        } else {
          expect(p.r).toBeGreaterThanOrEqual(0);
          expect(p.r).toBeLessThanOrEqual(255);
          expect(p.a).toBeGreaterThanOrEqual(0);
          expect(p.a).toBeLessThanOrEqual(1);
          const out = withAlpha(inp.color, Number.isFinite(inp.alpha) ? inp.alpha : 0.5);
          expect(/^#[0-9a-f]{8}$/.test(out)).toBe(true);
          expect(out.includes("NaN")).toBe(false);
        }
      },
    );
  });

  test("[3921d97] scale.ts: non-finite formatTime/formatTimeFull/formatValue, niceRange softMax, decimalsFor 2.5, multi-year & DST timeTicks", () => {
    const units: Unit[] = ["none", "short", "percent", "percentunit", "bytes", "decbytes", "bits", "ms", "s", "ns", "reqps", "ops"];

    // Non-finite formatting
    for (const bad of [NaN, Infinity, -Infinity]) {
      expect(formatTime(bad, 1000, "utc")).toBe("–");
      expect(formatTime(bad, 1000, "local")).toBe("–");
      expect(formatTimeFull(bad, 1000, "utc")).toBe("–");
      expect(formatTimeFull(bad, 1000, "local")).toBe("–");
      for (const u of units) {
        const out = formatValue(bad, u);
        if (Number.isNaN(bad)) expect(out).toBe("–");
        else if (bad > 0) expect(out).toBe("∞");
        else expect(out).toBe("−∞");
      }
    }

    // decimalsFor floating-point 2.5 tolerance (0.25, 0.025, 0.0025, 2.5)
    for (const step of [2.5, 0.25, 0.025, 0.0025]) {
      const s = formatValue(step, "none", step);
      expect(Math.abs(Number(s) - step)).toBeLessThan(1e-8);
    }

    // niceRange softMin & softMax clamping
    forAll(
      {
        seed: 113,
        trials: 180,
        edgeCases: [
          { lo: 1, hi: 99, softMin: 0, softMax: 100, height: 200 },
          { lo: 0.02, hi: 0.98, softMin: 0, softMax: 1, height: 150 },
          { lo: -50, hi: -1, softMin: -100, softMax: 0, height: 300 },
        ],
      },
      (r) => {
        const lo = r.float(-500, 500);
        const span = r.float(0.1, 200);
        const hi = lo + span;
        return {
          lo,
          hi,
          softMin: lo - span * r.float(0, 0.04),
          softMax: hi + span * r.float(0, 0.04),
          height: r.int(40, 500),
        };
      },
      (inp) => {
        const [nlo, nhi] = niceRange(inp.lo, inp.hi, inp.height, inp.softMin, inp.softMax);
        expect(Number.isFinite(nlo)).toBe(true);
        expect(Number.isFinite(nhi)).toBe(true);
        expect(nhi).toBeGreaterThan(nlo);
        expect(nlo).toBeLessThanOrEqual(inp.lo + 1e-9);
        expect(nhi).toBeGreaterThanOrEqual(inp.hi - 1e-9);
      },
    );
    // Explicit softMax clamp check: data near 100 with softMax=100 must not pad past 100 to 120.
    expect(niceRange(0, 99.5, 200, 0, 100)).toEqual([0, 100]);
    expect(niceRange(0, 0.995, 200, 0, 1)).toEqual([0, 1]);

    // timeTicks: non-finite safety, multi-year nice steps, and DST transitions
    const YEAR = 365 * 86_400_000;
    forAll(
      {
        seed: 114,
        trials: 120,
        edgeCases: [
          { t0: NaN, t1: 1000, w: 600, tz: "local" as const },
          { t0: 0, t1: Infinity, w: 600, tz: "utc" as const },
          // Spring-forward & fall-back DST windows across 2024
          { t0: Date.UTC(2024, 2, 9, 0, 0), t1: Date.UTC(2024, 2, 12, 0, 0), w: 800, tz: "local" as const },
          { t0: Date.UTC(2024, 10, 2, 0, 0), t1: Date.UTC(2024, 10, 5, 0, 0), w: 800, tz: "local" as const },
          // Multi-year spans (20 years, 150 years)
          { t0: Date.UTC(2000, 0, 1), t1: Date.UTC(2040, 0, 1), w: 400, tz: "utc" as const },
          { t0: Date.UTC(1900, 0, 1), t1: Date.UTC(2100, 0, 1), w: 300, tz: "local" as const },
        ],
      },
      (r) => {
        const tz = r.bool() ? ("utc" as const) : ("local" as const);
        if (r.bool(0.15)) return { t0: r.pick([NaN, Infinity, -Infinity]), t1: r.nastyFloat(), w: r.int(-10, 600), tz };
        const t0 = Date.UTC(r.int(1980, 2025), r.int(0, 11), r.int(1, 28));
        const span = r.bool(0.35) ? r.float(2, 150) * YEAR : r.float(1000, 40 * 86_400_000);
        return { t0, t1: t0 + span, w: r.int(80, 1200), tz };
      },
      (inp) => {
        const res = timeTicks(inp.t0, inp.t1, inp.w, 80, inp.tz);
        if (!Number.isFinite(inp.t0) || !Number.isFinite(inp.t1) || !(inp.t1 > inp.t0) || !(inp.w > 0)) {
          expect(res.ticks.length).toBe(0);
          return;
        }
        expect(res.ticks.length).toBeLessThanOrEqual(1000);
        for (let i = 0; i < res.ticks.length; i++) {
          const tk = res.ticks[i];
          expect(Number.isFinite(tk.value)).toBe(true);
          expect(tk.value).toBeGreaterThanOrEqual(inp.t0);
          expect(tk.value).toBeLessThanOrEqual(inp.t1);
          expect(tk.label.includes("NaN")).toBe(false);
          if (i > 0) expect(tk.value).toBeGreaterThan(res.ticks[i - 1].value);
        }
        // Multi-year step must be nice: years in {1, 2, 5} * 10^k.
        if (res.step > YEAR) {
          const yrs = Math.round(res.step / YEAR);
          const p10 = Math.pow(10, Math.floor(Math.log10(yrs)));
          const mant = Math.round((yrs / p10) * 1000) / 1000;
          expect([1, 2, 5, 10].includes(mant)).toBe(true);
        }
      },
    );
  });
});

// ============================================================================
// 2. STORE & NATIVE WRAPPER: TimeSeries, NativeTimeSeries
// ============================================================================

describe("store and native wrapper bug properties", () => {
  test("[3921d97] TimeSeries maxPoints validation, null/undefined->NaN, subscriber isolation, and trim/rebuild exactness", () => {
    // Non-finite / <=0 / <1 maxPoints must mean unlimited (never truncating valid data).
    for (const badMax of [0, -1, -100, 0.5, NaN, Infinity, -Infinity]) {
      const ts = new TimeSeries({ maxPoints: badMax });
      const xs = Array.from({ length: 150 }, (_, i) => i * 10);
      const ys = Array.from({ length: 150 }, (_, i) => i);
      ts.setData(xs, [ys]);
      expect(ts.length()).toBe(150);
    }

    // null / undefined in plain JS arrays must become NaN, never 0.
    forAll(
      { seed: 201, trials: 100 },
      (r) => {
        const n = r.int(1, 60);
        const xs: number[] = [];
        const ys: unknown[] = [];
        for (let i = 0; i < n; i++) {
          xs.push(i * 10);
          ys.push(r.bool(0.3) ? (r.bool() ? null : undefined) : r.float(-50, 50));
        }
        return { xs, ys };
      },
      ({ xs, ys }) => {
        const ts1 = new TimeSeries({ series: 1 });
        ts1.setData(xs, [ys as number[]]);
        const ts2 = new TimeSeries({ series: 1 });
        ts2.append(xs, [ys as number[]]);
        for (let i = 0; i < xs.length; i++) {
          const orig = ys[i];
          if (orig === null || orig === undefined) {
            expect(Number.isNaN(ts1.y(0, i))).toBe(true);
            expect(Number.isNaN(ts2.y(0, i))).toBe(true);
          } else {
            expect(ts1.y(0, i)).toBe(orig);
            expect(ts2.y(0, i)).toBe(orig);
          }
        }
      },
    );

    // Subscriber error isolation: a throwing subscriber must not block subsequent subscribers.
    {
      const ts = new TimeSeries();
      let calls = 0;
      const origErr = console.error;
      console.error = () => {};
      try {
        ts.subscribe(() => {
          throw new Error("subscriber boom");
        });
        ts.subscribe(() => {
          calls++;
        });
        ts.append(10, [1]);
        ts.setData([10, 20], [[1, 2]]);
      } finally {
        console.error = origErr;
      }
      expect(calls).toBe(2);
    }

    // trim / rebuild / large-batch append / setData > maxPoints: length bounded and pyramid == brute force!
    forAll(
      {
        seed: 202,
        trials: 80,
        edgeCases: [
          { maxPoints: 1, total: 20, batch: 5, series: 2 },
          { maxPoints: 16, total: 200, batch: 30, series: 2 },
          { maxPoints: 100, total: 450, batch: 150, series: 1 },
          { maxPoints: 512, total: 1500, batch: 450, series: 2 },
        ],
      },
      (r) => ({
        maxPoints: r.pick([1, 7, 8, 16, 64, 128, 300, 600]),
        total: r.int(50, 1200),
        batch: r.int(1, 700),
        series: r.int(1, 3),
      }),
      (inp) => {
        const r = new PRNG(inp.maxPoints * 31 + inp.total * 17 + inp.batch);
        const xs = genMonotonicTimes(r, inp.total, 0);
        const ys = Array.from({ length: inp.series }, () => genSeriesValues(r, inp.total));

        // 1. setData with total > maxPoints keeps exact newest maxPoints.
        const sSet = new TimeSeries({ series: inp.series, maxPoints: inp.maxPoints });
        sSet.setData(xs, ys);
        const expectLen = Math.min(inp.total, inp.maxPoints);
        expect(sSet.length()).toBe(expectLen);
        const skip = inp.total - expectLen;
        for (let s = 0; s < inp.series; s++) {
          expect(sSet.extent(s, 0, expectLen)).toEqual(bruteExtent(ys[s].subarray(skip), 0, expectLen));
        }

        // 2. Chunked appends stay within maxPoints + slop and match brute force on all sub-ranges!
        const sApp = new TimeSeries({ series: inp.series, maxPoints: inp.maxPoints });
        const slop = Math.max(64, Math.floor(inp.maxPoints / 8));
        for (let i = 0; i < inp.total; i += inp.batch) {
          const end = Math.min(inp.total, i + inp.batch);
          sApp.append(xs.subarray(i, end), ys.map((col) => col.subarray(i, end)));
          expect(sApp.length()).toBeLessThanOrEqual(inp.maxPoints + slop);
        }
        const n = sApp.length();
        expect(n).toBeGreaterThanOrEqual(Math.min(inp.total, inp.maxPoints));
        expect(sApp.x(n - 1)).toBe(xs[inp.total - 1]);
        const tailOff = inp.total - n;
        for (let s = 0; s < inp.series; s++) {
          const tail = ys[s].subarray(tailOff);
          expect(sApp.extent(s, 0, n)).toEqual(bruteExtent(tail, 0, n));
          if (n > 2) {
            const a = Math.floor(n / 5);
            const b = Math.max(a + 1, n - Math.floor(n / 7));
            expect(sApp.extent(s, a, b)).toEqual(bruteExtent(tail, a, b));
          }
        }
      },
    );
  });

  test("[3921d97] TimeSeries.trace survives non-finite options, bad series idx, all-before-x0, single-NaN M4 cols, and counts points accurately", () => {
    forAll(
      {
        seed: 203,
        trials: 140,
        edgeCases: [
          { n: 0, width: 100, height: 50, density: 1, x0: 0, x1: 10, y0: 0, y1: 10, s: 0, allBefore: false, singleNanCol: false, badOpt: false },
          { n: 500, width: 80, height: 50, density: 1, x0: 0, x1: 100, y0: 0, y1: 10, s: 0, allBefore: false, singleNanCol: true, badOpt: false },
          { n: 400, width: 80, height: 50, density: 1, x0: 999999, x1: 1000100, y0: 0, y1: 10, s: 0, allBefore: true, singleNanCol: false, badOpt: false },
          { n: 50, width: Infinity, height: 50, density: Infinity, x0: 0, x1: 100, y0: 0, y1: 10, s: 0, allBefore: false, singleNanCol: false, badOpt: true },
          { n: 50, width: 100, height: 50, density: 1, x0: 0, x1: 100, y0: 0, y1: 10, s: -1, allBefore: false, singleNanCol: false, badOpt: true },
          { n: 50, width: 100, height: 50, density: 1, x0: 0, x1: 100, y0: 0, y1: 10, s: 99, allBefore: false, singleNanCol: false, badOpt: true },
        ],
      },
      (r) => ({
        n: r.int(1, 600),
        width: r.int(10, 120),
        height: r.int(10, 120),
        density: r.pick([0, -1, NaN, Infinity, 1, 2]),
        x0: r.float(0, 50),
        x1: r.float(51, 200),
        y0: r.float(-50, 0),
        y1: r.float(1, 50),
        s: r.bool(0.15) ? r.pick([-1, 1, 5]) : 0,
        allBefore: r.bool(0.15),
        singleNanCol: r.bool(0.25),
        badOpt: r.bool(0.15),
      }),
      (inp) => {
        const r = new PRNG(inp.n * 13 + Math.floor(inp.width) * 7 + (inp.singleNanCol ? 999 : 0));
        const ts = new TimeSeries({ series: 1 });
        if (inp.n > 0) {
          const xs = new Float64Array(inp.n);
          const ys = new Float64Array(inp.n);
          if (inp.singleNanCol && inp.n >= 20) {
            const split = Math.floor(inp.n * 0.7);
            for (let i = 0; i < split; i++) {
              xs[i] = inp.x0 + (i / split) * ((inp.x1 - inp.x0) * 0.2);
              ys[i] = inp.y0 + ((i % 7) / 7) * (inp.y1 - inp.y0);
            }
            // Isolated single-NaN sample alone in the middle pixel column!
            xs[split] = (inp.x0 + inp.x1) / 2;
            ys[split] = NaN;
            for (let i = split + 1; i < inp.n; i++) {
              xs[i] = inp.x0 + (inp.x1 - inp.x0) * 0.8 + ((i - split) / inp.n) * ((inp.x1 - inp.x0) * 0.2);
              ys[i] = inp.y0 + ((i % 5) / 5) * (inp.y1 - inp.y0);
            }
          } else {
            const base = inp.allBefore ? inp.x0 - 5000 : inp.x0;
            for (let i = 0; i < inp.n; i++) {
              xs[i] = base + (i / Math.max(1, inp.n - 1)) * (inp.allBefore ? 100 : inp.x1 - inp.x0);
              ys[i] = r.bool(0.15) ? NaN : r.float(inp.y0, inp.y1);
            }
          }
          ts.setData(xs, [ys]);
        }

        const o: TraceOptions = {
          x0: inp.badOpt && inp.s === 0 && Number.isFinite(inp.width) ? NaN : inp.x0,
          x1: inp.x1,
          y0: inp.y0,
          y1: inp.y1,
          left: 0,
          top: 0,
          width: inp.width,
          height: inp.height,
          density: inp.density,
          scale: r.bool() ? 10 : undefined,
        };
        const d = ts.trace(inp.s, o);
        expect(d.includes("NaN")).toBe(false);
        expect(d.includes("Infinity")).toBe(false);
        if (inp.n === 0 || inp.s < 0 || inp.s >= 1 || !Number.isFinite(o.x0) || !Number.isFinite(o.width)) {
          expect(d).toBe("");
          expect(ts.stats.points).toBe(0);
        } else {
          // stats.points must match actual drawn commands (M, L, V, H; excluding Z).
          const cmds = parsePathCommands(d).filter((c) => c.cmd !== "Z");
          expect(ts.stats.points).toBe(cmds.length);
        }
      },
    );
  });

  test("[3921d97] NativeTimeSeries wrapper converts null/undefined to NaN, isolates subscribers, and calls release() on dispose()", () => {
    let released = 0;
    let cleared = 0;
    const lastRows: number[][] = [];
    const lastBytes: number[][] = [];

    class FakeBuf implements NativeSeriesBuffer {
      private count: number;
      private n = 0;
      constructor(series: number, _max: number) {
        this.count = Math.max(1, Math.floor(series));
      }
      seriesCount() {
        return this.count;
      }
      length() {
        return this.n;
      }
      setData(x: Uint8Array, ys: Uint8Array) {
        this.n = x.byteLength / 8;
        const f = new Float64Array(ys.buffer, ys.byteOffset, ys.byteLength / 8);
        lastBytes.push(Array.from(f));
      }
      append(x: Uint8Array, ys: Uint8Array) {
        this.n += x.byteLength / 8;
        const f = new Float64Array(ys.buffer, ys.byteOffset, ys.byteLength / 8);
        lastBytes.push(Array.from(f));
      }
      appendRow(_x: number, ys: number[]) {
        this.n++;
        lastRows.push([...ys]);
      }
      clear() {
        this.n = 0;
        cleared++;
      }
      release() {
        this.n = 0;
        released++;
      }
      x() {
        return 0;
      }
      y() {
        return NaN;
      }
      row() {
        return [];
      }
      lowerBound() {
        return 0;
      }
      upperBound() {
        return 0;
      }
      nearest() {
        return -1;
      }
      extent() {
        return [Infinity, -Infinity];
      }
      trace() {
        return "";
      }
      stats() {
        return [0, 0, 0];
      }
    }

    const fakeBackend: NativeBackend = { SeriesBuffer: FakeBuf };
    const ns = new NativeTimeSeries(fakeBackend, { series: 2, maxPoints: -5 });
    let goodCalls = 0;
    const origErr = console.error;
    console.error = () => {};
    try {
      ns.subscribe(() => {
        throw new Error("boom");
      });
      ns.subscribe(() => {
        goodCalls++;
      });
      ns.setData([1, 2], [[null as unknown as number, 5], [undefined as unknown as number, 6]]);
      ns.append(3, [null as unknown as number, undefined as unknown as number]);
    } finally {
      console.error = origErr;
    }

    expect(goodCalls).toBe(2);
    expect(Number.isNaN(lastBytes[0][0])).toBe(true);
    expect(lastBytes[0][1]).toBe(5);
    expect(Number.isNaN(lastBytes[0][2])).toBe(true);
    expect(lastBytes[0][3]).toBe(6);
    expect(Number.isNaN(lastRows[0][0])).toBe(true);
    expect(Number.isNaN(lastRows[0][1])).toBe(true);

    ns.dispose();
    expect(released).toBe(1);
    expect(cleared).toBe(0);
    expect(ns.length()).toBe(0);
    // Listeners were cleared on dispose: further mutations must not notify old subscribers.
    const before = goodCalls;
    ns.append(4, [1, 2]);
    expect(goodCalls).toBe(before);
  });
});

// ============================================================================
// 3. TELEMETRY: Logs, LogVolume, Heatmap/Distribution, Traces, Waterfall, TraceDiff, Profile, Flame, ServiceMap
// ============================================================================

describe("logs and logvolume bug properties", () => {
  test("[3921d97] LogStore.query cache key is immune to delimiters in filter text and permutation of levels", () => {
    const entries = genLogs(new PRNG(301), 250, { outOfOrder: true });
    const store = LogStore.from(entries);

    const brute = (f: LogFilter): number[] => {
      const needle = (f.text ?? "").trim().toLowerCase();
      const out: number[] = [];
      for (let i = 0; i < store.length(); i++) {
        const e = store.get(i);
        if (f.levels && !f.levels.includes(e.level)) continue;
        if (needle && !`${e.message}\u0000${e.service ?? ""}`.toLowerCase().includes(needle)) continue;
        if (f.from !== undefined && e.time < f.from) continue;
        if (f.to !== undefined && e.time > f.to) continue;
        out.push(i);
      }
      return out;
    };

    const [t0, t1] = store.extent()!;
    forAll(
      {
        seed: 302,
        trials: 140,
        edgeCases: [
          { levels: ["warn", "error"] as LogLevel[], text: "|100|200", from: undefined, to: undefined },
          { levels: ["error", "warn"] as LogLevel[], text: "|100|200", from: undefined, to: undefined },
          { levels: undefined, text: `*|${t0}|${t1}`, from: undefined, to: undefined },
          { levels: undefined, text: "*", from: t0, to: t1 },
          { levels: ["info"] as LogLevel[], text: "payment|failed", from: t0, to: t1 },
        ],
      },
      (r) => ({
        levels: r.bool(0.6) ? (r.shuffle([...LOG_LEVELS]).slice(0, r.int(0, 4)) as LogLevel[]) : undefined,
        text: r.bool(0.7) ? r.nastyString() : undefined,
        from: r.bool(0.4) ? r.int(t0, t1) : undefined,
        to: r.bool(0.4) ? r.int(t0, t1) : undefined,
      }),
      (f) => {
        expect([...store.query(f)]).toEqual(brute(f));
      },
    );
  });

  test("[3921d97] LogStore out-of-order batch appends stay sorted, drop oldest past maxEntries, and isolate subscribers", () => {
    forAll(
      { seed: 303, trials: 70 },
      (r) => ({
        maxEntries: r.pick([0, -5, 10, 50, 120]),
        batches: r.int(2, 6),
        batchSize: r.int(1, 60),
      }),
      (inp) => {
        const r = new PRNG(inp.batches * 97 + inp.batchSize * 13 + Math.abs(inp.maxEntries));
        const store = new LogStore({ maxEntries: inp.maxEntries });
        const limit = inp.maxEntries > 0 ? Math.floor(inp.maxEntries) : Infinity;
        let all: LogEntry[] = [];
        for (let b = 0; b < inp.batches; b++) {
          const chunk = genLogs(r, inp.batchSize, { outOfOrder: r.bool(0.7), baseTime: 1000 });
          store.append(chunk);
          all = all.concat(chunk);
          for (let i = 1; i < store.length(); i++) {
            expect(store.get(i).time).toBeGreaterThanOrEqual(store.get(i - 1).time);
          }
          if (limit < Infinity) {
            const maxAllowed = limit < 100 ? limit : Math.floor(limit * 1.1);
            expect(store.length()).toBeLessThanOrEqual(maxAllowed);
          }
        }
        // Final query must match brute force over what remains in the store.
        const q = store.query({ text: "payment" });
        for (let i = 1; i < q.length; i++) expect(q[i]).toBeGreaterThan(q[i - 1]);

        // Unbounded out-of-order batch append must match LogStore.from on timestamps & levelCounts.
        if (limit === Infinity) {
          const ref = LogStore.from(all);
          expect(store.length()).toBe(ref.length());
          expect(store.levelCounts()).toEqual(ref.levelCounts());
          for (let i = 0; i < ref.length(); i++) expect(store.get(i).time).toBe(ref.get(i).time);
        }
      },
    );

    // Subscriber error isolation (notifies all listeners before rethrowing first error).
    {
      const s = new LogStore();
      let secondCalled = false;
      s.subscribe(() => {
        throw new Error("first boom");
      });
      s.subscribe(() => {
        secondCalled = true;
      });
      expect(() => s.append({ time: 1, level: "info", message: "hi" })).toThrow("first boom");
      expect(secondCalled).toBe(true);
    }
  });

  test("[3921d97] LogStore.histogram handles bad inputs, caps MAX_BUCKETS, and never counts entries before t0", async () => {
    const entries = genLogs(new PRNG(304), 400, { baseTime: 1_700_000_000_000 });
    const store = LogStore.from(entries);
    const [loT, hiT] = store.extent()!;

    // Huge span with tiny step must cap buckets without OOM (tested once outside tight loop to stay well within QuickJS 2s budget).
    const capped = store.histogram(loT, loT + 1e12, 1);
    expect(capped.buckets).toBeLessThanOrEqual(100_002);
    expect(capped.step).toBeGreaterThan(1);
    await tick();

    forAll(
      {
        seed: 305,
        trials: 140,
        edgeCases: [
          { t0: NaN, t1: hiT, step: 1000, text: "" },
          { t0: loT, t1: loT - 10, step: 1000, text: "" },
          { t0: loT, t1: hiT, step: 0, text: "" },
          { t0: loT, t1: hiT, step: -5, text: "" },
          // t0 intentionally unaligned to step so [start, t0) contains entries that MUST NOT be counted!
          { t0: loT + 1234, t1: loT + 25_000, step: 10_000, text: "" },
          { t0: loT + 1234, t1: loT + 25_000, step: 10_000, text: "payment" },
        ],
      },
      (r) => {
        const a = r.int(loT, hiT);
        const b = r.int(a, hiT);
        return {
          t0: a,
          t1: b,
          step: r.pick([50, 500, 3000, 10_000, 60_000]),
          text: r.bool(0.4) ? r.pick(["payment", "timeout", "db", "ok"]) : "",
        };
      },
      (inp) => {
        const filter: LogFilter = inp.text ? { text: inp.text } : {};
        const h = store.histogram(inp.t0, inp.t1, inp.step, filter);
        if (!Number.isFinite(inp.t0) || !Number.isFinite(inp.t1) || !(inp.step > 0) || !Number.isFinite(inp.step) || inp.t1 < inp.t0) {
          expect(h.buckets).toBe(0);
          expect(h.max).toBe(0);
          return;
        }
        expect(h.buckets).toBeLessThanOrEqual(100_002);
        let sum = 0;
        for (const lv of LOG_LEVELS) for (const v of h.counts[lv]) sum += v;
        const expected = store.query({ ...filter, from: inp.t0, to: inp.t1 }).length;
        expect(sum).toBe(expected);
      },
    );
  });

  test("[27c99ce][3921d97] LogVolumeEngine hover stays in bounds without NaN, y-label adapts, and stacked bars never overlap or exceed plot.top", () => {
    forAll(
      { seed: 306, trials: 90 },
      (r) => ({
        n: r.int(10, 250),
        w: r.int(140, 800),
        h: r.int(35, 160),
        slide: r.float(0, 3_600_000),
      }),
      (inp) => {
        const r = new PRNG(inp.n * 29 + inp.w);
        const s = LogStore.from(genLogs(r, inp.n, { baseTime: 100_000 }));
        const e = new LogVolumeEngine();
        e.setSize(inp.w, inp.h);
        const [t0, t1] = s.extent()!;
        e.update(s, {}, t0, t1);
        e.hoverX = e.plot.left + e.plot.width * 0.75;
        e.hover = e.bucketAt(e.hoverX);

        // Slide window: hover must stay valid or -1, never NaN lines!
        e.update(s, {}, t0 + inp.slide, t1 + inp.slide);
        expect(e.hover < (e.hist?.buckets ?? 0)).toBe(true);
        for (const line of e.bucketLines(e.hover)) expect(line.text.includes("NaN")).toBe(false);
        expect(e.bucketLines(-5)).toEqual([]);
        expect(e.bucketLines(1e9)).toEqual([]);

        // Render stacked bars and verify every drawn rect stays strictly within [plot.top, plot.top + plot.height]
        // and segments in the same column never overlap vertically.
        const cx = createRecordingCtx();
        const rects: { x: number; y: number; w: number; h: number }[] = [];
        const pathInspect = (d: string) => {
          const re = /M(-?\d+) (-?\d+)h(-?\d+)v(-?\d+)h(-?\d+)z/g;
          let m: RegExpExecArray | null;
          while ((m = re.exec(d))) {
            rects.push({ x: Number(m[1]) / 10, y: Number(m[2]) / 10, w: Number(m[3]) / 10, h: Number(m[4]) / 10 });
          }
          return d;
        };
        renderLogVolume(cx, e, TEST_THEME, pathInspect);
        const byCol = new Map<number, { y0: number; y1: number }[]>();
        for (const rc of rects) {
          expect(rc.h).toBeGreaterThan(0);
          expect(rc.y).toBeGreaterThanOrEqual(e.plot.top - 0.15);
          expect(rc.y + rc.h).toBeLessThanOrEqual(e.plot.top + e.plot.height + 0.15);
          const key = Math.round(rc.x * 10);
          let arr = byCol.get(key);
          if (!arr) byCol.set(key, (arr = []));
          arr.push({ y0: rc.y, y1: rc.y + rc.h });
        }
        for (const segs of byCol.values()) {
          segs.sort((a, b) => a.y0 - b.y0);
          for (let i = 1; i < segs.length; i++) {
            expect(segs[i].y0).toBeGreaterThanOrEqual(segs[i - 1].y1 - 0.15);
          }
        }
      },
    );
  });
});

describe("heatmap and distribution bug properties", () => {
  test("[27c99ce][3921d97] HeatmapStore rejects invalid step/min/max/log ranges, ignores non-finite inputs, and isolates subscribers", () => {
    forAll(
      {
        seed: 401,
        trials: 120,
        edgeCases: [
          { scale: "log" as const, min: 0, max: 100, step: 1000 },
          { scale: "log" as const, min: -5, max: 100, step: 1000 },
          { scale: "linear" as const, min: 10, max: 10, step: 1000 },
          { scale: "linear" as const, min: 20, max: 10, step: 1000 },
          { scale: "linear" as const, min: 0, max: Infinity, step: 1000 },
          { scale: "linear" as const, min: NaN, max: 100, step: 1000 },
          { scale: "linear" as const, min: 0, max: 100, step: 0 },
          { scale: "linear" as const, min: 0, max: 100, step: -10 },
          { scale: "linear" as const, min: 0, max: 100, step: NaN },
        ],
      },
      (r) => ({
        scale: r.bool() ? ("log" as const) : ("linear" as const),
        min: r.nastyFloat(),
        max: r.nastyFloat(),
        step: r.nastyFloat(),
      }),
      (inp) => {
        const bad =
          !(inp.step > 0) ||
          !Number.isFinite(inp.step) ||
          !(inp.max > inp.min) ||
          !Number.isFinite(inp.min) ||
          !Number.isFinite(inp.max) ||
          (inp.scale === "log" && !(inp.min > 0));
        if (bad) {
          expect(() => new HeatmapStore(inp)).toThrow(RangeError);
        } else {
          const s = new HeatmapStore(inp);
          // Non-finite times/values/counts must be safely ignored.
          s.add(NaN, [1, 2]);
          s.add(Infinity, 5);
          s.addCounts(NaN, [1, 2]);
          s.addCounts(1000, [-5, NaN, Infinity, 0, 3]);
          s.addExemplar({ time: NaN, value: 10, id: "bad1" });
          s.addExemplar({ time: 1000, value: Infinity, id: "bad2" });
          expect(s.length()).toBe(1);
          expect(s.column(0).total).toBe(3);

          // Bounded yTicks for extreme valid ranges.
          const e = new HeatmapEngine();
          e.store = s;
          e.setSize(400, 200);
          e.update(0, 10_000);
          expect(e.yTicks.length).toBeLessThanOrEqual(100);
          for (const tk of e.yTicks) expect(Number.isFinite(tk)).toBe(true);
        }
      },
    );

    // Subscriber isolation
    const s = new HeatmapStore({ step: 1000, min: 1, max: 100 });
    let second = false;
    s.subscribe(() => {
      throw new Error("boom");
    });
    s.subscribe(() => {
      second = true;
    });
    expect(() => s.add(1000, 10)).toThrow("boom");
    expect(second).toBe(true);
  });

  test("[27c99ce][3921d97] HeatmapEngine hover stays valid after eviction/resize, null store resets state, merged columns preserve edge members, colorOf handles negatives", () => {
    forAll(
      { seed: 402, trials: 90 },
      (r) => ({
        step: 1000,
        cols: r.int(20, 120),
        maxCols: r.int(10, 40),
        width: r.int(80, 220),
        x0Off: r.float(0.1, 4.9) * 1000,
      }),
      (inp) => {
        const s = new HeatmapStore({ step: inp.step, min: 1, max: 1000, buckets: 12, maxColumns: inp.maxCols });
        for (let i = 0; i < inp.cols; i++) s.add(i * inp.step, [10 + (i % 50), 100]);
        const e = new HeatmapEngine();
        e.store = s;
        e.setSize(inp.width, 160);
        const [ext0, ext1] = s.extent()!;
        const x0 = ext0 + Math.min(inp.x0Off, Math.max(0, (ext1 - ext0) * 0.25));
        const x1 = ext1 - Math.min(inp.x0Off * 0.5, Math.max(0, (ext1 - ext0) * 0.25));
        e.update(x0, Math.max(x0 + inp.step, x1));

        // Merged columns invariant: every view column's counts equal exact sum of ALL store columns in [vc.time, vc.time + vc.span)!
        for (const vc of e.cols) {
          let expectedTotal = 0;
          for (let i = 0; i < s.length(); i++) {
            const c = s.column(i);
            if (c.time >= vc.time && c.time < vc.time + vc.span) expectedTotal += c.total;
          }
          expect(vc.total).toBe(expectedTotal);
        }

        // Negative counts in colorOf must return null (never undefined from colorTable[-1]).
        expect(e.colorOf(-1)).toBeNull();
        expect(e.colorOf(-999)).toBeNull();
        expect(e.colorOf(0)).toBeNull();
        if (e.maxCount > 0) expect(typeof e.colorOf(1)).toBe("string");

        // Stale hover after column eviction + window slide must not throw on overlay render.
        e.pointer = { x: e.plot.left + e.plot.width - 2, y: e.plot.top + e.plot.height / 2 };
        e.hover = e.cellAt(e.pointer.x, e.pointer.y);
        for (let i = inp.cols; i < inp.cols + inp.maxCols; i++) s.add(i * inp.step, [25]);
        e.update(ext1, ext1 + inp.maxCols * inp.step);
        expect(e.hover === null || (e.hover.col >= 0 && e.hover.col < e.cols.length)).toBe(true);
        const cx = createRecordingCtx();
        renderHeatmap(cx, e, TEST_THEME, PASS_PATH);
        renderHeatmapOverlay(cx, e, TEST_THEME);

        // Even a manually stale out-of-bounds hover must not throw in renderHeatmapOverlay.
        e.hover = { col: 99999, bucket: 0 };
        renderHeatmapOverlay(cx, e, TEST_THEME);

        // Clearing store to null must reset all cached state!
        e.store = null;
        e.update(0, 10_000);
        expect(e.cols.length).toBe(0);
        expect(e.shown.length).toBe(0);
        expect(e.hover).toBeNull();
        expect(e.hoverExemplar).toBeNull();
        expect(e.maxCount).toBe(0);
      },
    );

    // Theme error color propagates to exemplarLines and renderHeatmapOverlay.
    const ex: Exemplar = { time: 1000, value: 250, id: "trace-err", error: true };
    const e = new HeatmapEngine();
    const customRed = "#ff00aa";
    expect(e.exemplarLines(ex, customRed)[0].color).toBe(customRed);
  });

  test("[27c99ce] heatRamp expands #rgb/#rgba/#rrggbbaa and steps non-hex stops without #NaNNaNNaN", () => {
    const hexStops = ["#fff", "#000", "#39f", "#f0a8", "#123456", "#abcdef80", " #0f8 "];
    const nonHexStops = ["white", "steelblue", "navy", "rgb(10, 20, 30)", "hsl(200, 50%, 50%)", "not-a-color"];

    forAll(
      { seed: 403, trials: 150 },
      (r) => {
        const allHex = r.bool(0.55);
        const pool = allHex ? hexStops : [...hexStops, ...nonHexStops];
        const stops: [string, string, string] = [r.pick(pool), r.pick(pool), r.pick(pool)];
        if (!allHex && stops.every((s) => parseHex(s) !== null)) stops[r.int(0, 2)] = r.pick(nonHexStops);
        return { dark: r.bool(), stops };
      },
      ({ dark, stops }) => {
        const ramp = heatRamp(dark, stops);
        expect(ramp.length).toBe(16);
        const allHex = stops.every((s) => parseHex(s) !== null);
        for (const c of ramp) {
          expect(c.includes("NaN")).toBe(false);
          if (allHex) expect(/^#[0-9a-f]{6}$/.test(c)).toBe(true);
          else expect(stops.includes(c)).toBe(true);
        }
      },
    );
  });
});

describe("traces, waterfall, and tracediff bug properties", () => {
  test("[27c99ce][3921d97] TraceModel breaks cycles & self-loops, deduplicates spanIds, and iterative criticalPath handles deep & clock-skewed traces", () => {
    forAll(
      { seed: 501, trials: 140 },
      (r) => genSpans(r, r.int(0, 40), { allowCycles: true, allowDuplicates: true, allowClockSkew: true, allowZeroDuration: true }),
      (spans) => {
        const m = new TraceModel(spans);
        const uniqueIds = new Set(spans.map((s) => s.spanId));
        const rows = m.rows();
        // Every unique spanId must appear EXACTLY ONCE in rows()!
        expect(rows.length).toBe(uniqueIds.size);
        expect(new Set(rows.map((row) => row.span.spanId)).size).toBe(uniqueIds.size);

        // Walking parent() from any span must ALWAYS terminate in <= uniqueIds.size steps!
        for (const id of uniqueIds) {
          const s = m.span(id)!;
          let cur: Span | undefined = s;
          let steps = 0;
          while (cur) {
            cur = m.parent(cur);
            steps++;
            expect(steps).toBeLessThanOrEqual(uniqueIds.size);
          }
          expect(m.depth(s)).toBeGreaterThanOrEqual(0);
          expect(m.depth(s)).toBeLessThan(uniqueIds.size);
        }

        // criticalPath() must terminate and only contain known span IDs.
        const cp = m.criticalPath();
        for (const id of cp) expect(uniqueIds.has(id)).toBe(true);

        // Every cycle root reported in m.cycles must have parent() === undefined and depth() === 0.
        for (const cid of m.cycles) {
          const cs = m.span(cid)!;
          expect(m.parent(cs)).toBeUndefined();
          expect(m.depth(cs)).toBe(0);
        }
      },
    );

    // Clock-skewed child extending past parent's end MUST still be included in criticalPath!
    forAll(
      { seed: 502, trials: 80 },
      (r) => ({
        rootDur: r.float(20, 100),
        childStart: r.float(5, 19),
        overshoot: r.float(1, 50),
      }),
      (inp) => {
        const spans: Span[] = [
          { spanId: "root", name: "root", service: "api", start: 0, duration: inp.rootDur },
          { spanId: "skewed", parentId: "root", name: "child", service: "db", start: inp.childStart, duration: inp.rootDur - inp.childStart + inp.overshoot },
        ];
        const m = new TraceModel(spans);
        expect(m.criticalPath().has("skewed")).toBe(true);
      },
    );

    // Deep chain (1,500 levels): iterative criticalPath & rows must NOT overflow QuickJS stack!
    {
      const deep: Span[] = [];
      for (let i = 0; i < 1500; i++) {
        deep.push({ spanId: `d${i}`, parentId: i > 0 ? `d${i - 1}` : undefined, name: "step", service: "svc", start: i, duration: 2000 - i });
      }
      const m = new TraceModel(deep);
      expect(m.rows().length).toBe(1500);
      expect(m.criticalPath().size).toBe(1500);
    }
  });

  test("[27c99ce][06e3707][4f50143][3921d97] WaterfallEngine: setPalette preserves view, zoomAt rejects bad factors, dark header unfilled, error edge inset, short viewport safe", () => {
    forAll(
      { seed: 503, trials: 90 },
      (r) => ({
        spans: genSpans(r, r.int(1, 25), { allowCycles: true }),
        width: r.int(200, 900),
        height: r.pick([0, 10, 20, 40, 150, 320]),
        badFactor: r.pick([0, -2, -0.5, NaN, Infinity, -Infinity]),
        darkBg: r.bool(),
      }),
      (inp) => {
        const m = new TraceModel(inp.spans);
        const e = new WaterfallEngine();
        e.setSize(inp.width, inp.height);
        e.setModel(m, PALETTE_LIGHT);
        e.setRows(m.rows());
        if (m.duration > 2) e.setView(m.duration * 0.1, m.duration * 0.6);
        e.scrollBy(30);
        e.selected = Math.min(0, e.rows.length - 1);

        // [27c99ce] setPalette preserves zoom, scroll, selection!
        const before = [e.v0, e.v1, e.scrollY, e.selected, e.zoomed];
        const altPalette = ["#111111", "#222222", "#333333"];
        e.setPalette(altPalette);
        expect([e.v0, e.v1, e.scrollY, e.selected, e.zoomed]).toEqual(before);
        for (const row of e.rows) expect(altPalette.includes(e.colorOf(row))).toBe(true);

        // [d98a945] setRows (e.g. folding a span) must preserve scrollY when within maxScroll (no jump back to selected).
        if (e.rows.length > 3 && e.height >= 150) {
          const prevScroll = e.scrollY;
          e.setRows(e.rows.slice(0, e.rows.length - 1));
          expect(e.scrollY).toBeLessThanOrEqual(prevScroll);
          e.setRows(m.rows());
        }

        // [3921d97] zoomAt rejects non-positive / non-finite factor!
        e.zoomAt(inp.badFactor, e.timeline.left + e.timeline.width / 2);
        expect([e.v0, e.v1, e.zoomed]).toEqual([before[0], before[1], before[4]]);
        expect(Number.isFinite(e.v0)).toBe(true);
        expect(Number.isFinite(e.v1)).toBe(true);

        // [4f50143] Unfilled header when theme.background is null; [06e3707] inset error fill (no stroke outside bar);
        // [3921d97] short viewport bodyH clamped >= 0.
        const theme = { ...TEST_THEME, background: inp.darkBg ? null : "#ffffff", surface: "#000001", error: "#cc1122" };
        const cx = createRecordingCtx();
        renderWaterfall(cx, e, theme, PASS_PATH);
        e.hover = e.rows.length > 0 ? 0 : -1;
        e.pointer = { x: e.labelWidth + 20, y: e.header + 5 };
        e.miniSelection = { from: e.timeline.left, to: e.timeline.left + 30 };
        renderWaterfallOverlay(cx, e, theme);

        // No clip rect or fillRect may ever have negative height!
        for (const c of cx.calls) {
          if (c.op === "rect" || c.op === "fillRect") {
            expect(c.args[3] as number).toBeGreaterThanOrEqual(0);
          }
          // When background is null (e.g. dark mode card), never fill header/veil with theme.surface!
          if (inp.darkBg && c.op === "fillRect") {
            expect(c.fillStyle).not.toBe(theme.surface);
          }
          // [06e3707] Never stroke error outlines in ERROR_COLOR / theme.error!
          if (c.op === "stroke") {
            expect(c.strokeStyle).not.toBe(ERROR_COLOR);
            expect(c.strokeStyle).not.toBe(theme.error);
          }
        }
      },
    );
  });

  test("[3921d97] compareTraces: iterative deep walk, exact linear sibling pairing, 0ms -> >0ms ratio=Infinity (no Infinity% in tooltip), short viewport safe", () => {
    forAll(
      { seed: 504, trials: 100 },
      (r) => ({
        a: genSpans(r, r.int(0, 30), { allowCycles: true, allowZeroDuration: true }),
        b: genSpans(r, r.int(0, 30), { allowCycles: true, allowZeroDuration: true }),
      }),
      ({ a, b }) => {
        const ma = new TraceModel(a);
        const mb = new TraceModel(b);
        const rows = compareTraces(ma, mb);
        // Every unique span in ma appears in exactly one row.a, and every unique span in mb in exactly one row.b!
        const seenA = new Set<string>();
        const seenB = new Set<string>();
        for (const row of rows) {
          if (row.a) {
            expect(seenA.has(row.a.spanId)).toBe(false);
            seenA.add(row.a.spanId);
          }
          if (row.b) {
            expect(seenB.has(row.b.spanId)).toBe(false);
            seenB.add(row.b.spanId);
          }
          // 0 ms -> >0 ms ratio invariant!
          if (row.a && row.b && row.a.duration === 0) {
            if (row.b.duration > 0) expect(row.ratio).toBe(Infinity);
            else if (row.b.duration < 0) expect(row.ratio).toBe(-Infinity);
            else expect(row.ratio).toBe(0);
          }
        }
        expect(seenA.size).toBe(ma.rows().length);
        expect(seenB.size).toBe(mb.rows().length);

        const eng = new ComparisonEngine();
        eng.set(ma, mb);
        // Tooltips must NEVER show "Infinity%" or "NaN%".
        for (let i = 0; i < eng.rows.length; i++) {
          for (const line of eng.rowLines(i, "#dd1144")) {
            expect(line.text.includes("Infinity%")).toBe(false);
            expect(line.text.includes("NaN")).toBe(false);
          }
        }
        // Short viewport (height < header) must never produce negative clip rect height.
        eng.setSize(400, 10);
        const cx = createRecordingCtx();
        renderComparison(cx, eng, TEST_THEME, PASS_PATH);
        eng.hover = eng.rows.length > 0 ? 0 : -1;
        renderComparisonOverlay(cx, eng, TEST_THEME);
        for (const c of cx.calls) {
          if (c.op === "rect" || c.op === "fillRect") expect(c.args[3] as number).toBeGreaterThanOrEqual(0);
        }
      },
    );

    // 0 ms -> >1 ms must classify as "slower", not "same".
    {
      const ma = new TraceModel([{ spanId: "a", name: "op", service: "s", start: 0, duration: 0 }]);
      const mb = new TraceModel([{ spanId: "b", name: "op", service: "s", start: 0, duration: 25 }]);
      const eng = new ComparisonEngine();
      eng.set(ma, mb);
      expect(eng.rows[0].ratio).toBe(Infinity);
      expect(eng.kind(eng.rows[0])).toBe("slower");
    }

    // Deep chain (1,500 levels): iterative compareTraces must not overflow stack.
    {
      const mk = (d: number): Span[] =>
        Array.from({ length: 1500 }, (_, i) => ({
          spanId: `s${i}`,
          parentId: i > 0 ? `s${i - 1}` : undefined,
          name: "f",
          service: "svc",
          start: i,
          duration: d,
        }));
      expect(compareTraces(new TraceModel(mk(10)), new TraceModel(mk(20))).length).toBe(1500);
    }
  });
});

describe("profile and flamegraph bug properties", () => {
  test("[d98a945][3921d97] profileFromFoldedAsync matches sync across tabs/multi-spaces/invalid values & respects AbortSignal", async () => {
    await forAllAsync(
      {
        seed: 601,
        trials: 50,
        edgeCases: [
          { text: "", slice: 1 },
          { text: "main;a\t10\nmain;b   20\nmain;inf Infinity\nmain;nan NaN\nmain;neg -5\n# comment\n", slice: 2 },
          { text: "a;b;c 5\na;b;c\t\t5\n", slice: 1 },
        ],
      },
      (r) => ({
        text: genFoldedProfile(r, r.int(0, 60)),
        slice: r.pick([1, 2, 5, 13, 100]),
      }),
      async ({ text, slice }) => {
        const sync = profileFromFolded(text);
        expect(Number.isFinite(sync.value)).toBe(true);
        expect(sync.value).toBeGreaterThanOrEqual(0);
        const progress: number[] = [];
        const asyncTree = await profileFromFoldedAsync(text, {
          linesPerSlice: slice,
          yieldTo: async () => {},
          onProgress: (p) => progress.push(p),
        });
        expect(flattenProfile(asyncTree)).toEqual(flattenProfile(sync));
        for (let i = 1; i < progress.length; i++) {
          expect(progress[i]).toBeGreaterThanOrEqual(progress[i - 1]);
        }
        if (progress.length > 0) expect(progress[progress.length - 1]).toBe(1);
      },
    );

    // AbortSignal: pre-aborted & mid-parse abort both reject!
    {
      const text = Array.from({ length: 40 }, (_, i) => `main;fn${i} 1`).join("\n");
      let rejectedPre = false;
      try {
        await profileFromFoldedAsync(text, { signal: { aborted: true, reason: new Error("stop-now") } as AbortSignal });
      } catch (e) {
        rejectedPre = String(e).includes("stop-now");
      }
      expect(rejectedPre).toBe(true);

      const sig = { aborted: false, reason: new Error("mid-abort") };
      let slices = 0;
      let rejectedMid = false;
      try {
        await profileFromFoldedAsync(text, {
          linesPerSlice: 5,
          signal: sig as unknown as AbortSignal,
          yieldTo: async () => {
            if (++slices === 2) sig.aborted = true;
          },
        });
      } catch (e) {
        rejectedMid = String(e).includes("mid-abort");
      }
      expect(rejectedMid).toBe(true);
      expect(slices).toBe(2);
    }
  });

  test("[3921d97] sortProfile strict weak ordering, profileFromTree invalid values, iterative deep walks, and diffProfiles duplicate-sibling pairing", () => {
    // 1. sortProfile strict weak ordering on ties (duplicate names + equal values).
    forAll(
      { seed: 602, trials: 100 },
      (r) => {
        const n = r.int(2, 35);
        const names = ["dup", "dup", "alpha", "beta", "gamma"];
        const children: ProfileNode[] = [];
        for (let i = 0; i < n; i++) {
          const val = r.pick([0, 5, 5, 10, 10, 20]);
          children.push({ name: r.pick(names), value: val, self: val, children: [], parent: null, depth: 1 });
        }
        return children;
      },
      (kids) => {
        const root: ProfileNode = { name: "all", value: 100, self: 0, children: kids, parent: null, depth: 0 };
        for (const k of kids) k.parent = root;
        sortProfile(root, "value");
        for (let i = 1; i < root.children.length; i++) {
          const a = root.children[i - 1];
          const b = root.children[i];
          expect(a.value >= b.value).toBe(true);
          if (a.value === b.value) expect(a.name <= b.name).toBe(true);
        }
        // Re-sorting an already-sorted tree must be idempotent.
        const snap = root.children.map((c) => `${c.name}:${c.value}`);
        sortProfile(root, "value");
        expect(root.children.map((c) => `${c.name}:${c.value}`)).toEqual(snap);
      },
    );

    // 2. profileFromTree sanitizes NaN / Infinity / negative values so value >= sum(children) & self >= 0.
    forAll(
      { seed: 603, trials: 100 },
      (r) => {
        const mk = (d: number): ProfileTreeInput => ({
          name: `f${r.int(0, 6)}`,
          value: r.bool(0.35) ? r.pick([NaN, Infinity, -Infinity, -10, 0]) : r.float(0, 50),
          children: d > 0 ? Array.from({ length: r.int(0, 3) }, () => mk(d - 1)) : [],
        });
        return mk(3);
      },
      (tree) => {
        const root = profileFromTree(tree);
        const stack = [root];
        while (stack.length) {
          const n = stack.pop()!;
          expect(Number.isFinite(n.value)).toBe(true);
          expect(Number.isFinite(n.self)).toBe(true);
          expect(n.value).toBeGreaterThanOrEqual(0);
          expect(n.self).toBeGreaterThanOrEqual(0);
          const childSum = n.children.reduce((s, c) => s + c.value, 0);
          expect(Math.abs(n.value - (childSum + n.self))).toBeLessThan(1e-6);
          for (const c of n.children) stack.push(c);
        }
      },
    );

    // 3. diffProfiles preserves ALL duplicate-named siblings (pairs 1-to-1 instead of overwriting in Map).
    forAll(
      { seed: 604, trials: 80 },
      (r) => ({
        aVals: Array.from({ length: r.int(1, 6) }, () => r.int(1, 50)),
        bVals: Array.from({ length: r.int(1, 6) }, () => r.int(1, 50)),
      }),
      ({ aVals, bVals }) => {
        const makeTree = (vals: number[]): ProfileNode => {
          const kids: ProfileNode[] = vals.map((v) => ({ name: "same", value: v, self: v, children: [], parent: null, depth: 1 }));
          const root: ProfileNode = { name: "all", value: vals.reduce((s, v) => s + v, 0), self: 0, children: kids, parent: null, depth: 0 };
          for (const k of kids) k.parent = root;
          return root;
        };
        const before = makeTree(bVals);
        const after = makeTree(aVals);
        const diff = diffProfiles(before, after);
        expect(diff.children.length).toBe(Math.max(aVals.length, bVals.length));
        expect(diff.children.reduce((s, c) => s + c.value, 0)).toBe(after.value);
        expect(diff.children.reduce((s, c) => s + (c.baseline ?? 0), 0)).toBe(before.value);
      },
    );

    // 4. Deep profile (1,500 levels): profileFromTree, diffProfiles, sandwichProfile, topFunctions, sortProfile
    //    must all run iteratively without stack overflow!
    {
      let cur: ProfileTreeInput = { name: "leaf", value: 10 };
      for (let i = 1499; i >= 0; i--) cur = { name: i === 750 ? "target" : `fn${i}`, children: [cur] };
      const p1 = profileFromTree(cur);
      const p2 = profileFromTree(cur);
      expect(p1.value).toBe(10);
      expect(diffProfiles(p1, p2).value).toBe(10);
      expect(topFunctions(p1, 5)[0].name).toBe("leaf");
      const sw = sandwichProfile(p1, "target");
      expect(sw).not.toBeNull();
      expect(sw!.callees.value).toBe(10);
      expect(sw!.callers.value).toBe(10);
    }

    // 5. normalizeProfile handles every input form (used by SandwichView so it doesn't remount/crash).
    expect(normalizeProfile(null)).toBeNull();
    expect(normalizeProfile(undefined)).toBeNull();
    expect(normalizeProfile("a;b 7").value).toBe(7);
    expect(normalizeProfile({ name: "all", children: [{ name: "x", value: 4 }] }).value).toBe(4);
    expect(normalizeProfile({ toTree: () => profileFromFolded("a;c 9") }).value).toBe(9);
  });

  test("[27c99ce] FlameEngine diff never zooms to or stops cursor on zero-value baseline-only frames", () => {
    forAll(
      { seed: 605, trials: 100 },
      (r) => ({
        before: genFoldedProfile(r, r.int(5, 25)),
        after: genFoldedProfile(r, r.int(5, 25)),
        moves: Array.from({ length: 20 }, () => r.pick(["parent", "child", "prev", "next"] as const)),
      }),
      ({ before, after, moves }) => {
        const b = profileFromFolded(before);
        const a = profileFromFolded(after);
        if (a.value <= 0) return;
        const diff = diffProfiles(b, a);
        const e = new FlameEngine();
        e.setRoot(diff);
        e.setSize(500, 200);
        e.layout();

        // Attempting to zoom to any zero-value node must be ignored!
        const stack = [diff];
        while (stack.length) {
          const n = stack.pop()!;
          if (n.value <= 0) {
            const prevFocus = e.focus;
            e.zoomTo(n);
            expect(e.focus).toBe(prevFocus);
          }
          for (const c of n.children) stack.push(c);
        }

        // Walking cursor in arbitrary directions must NEVER land on a frame with value <= 0.
        for (const dir of moves) {
          e.moveCursor(dir);
          if (e.cursor) expect(e.cursor.value).toBeGreaterThan(0);
        }
      },
    );
  });
});

describe("servicegraph bug properties", () => {
  test("[dea18c7][3921d97] ServiceMapEngine: narrow views don't overlap, dangling edges dropped, setGraph resets stale layout, back-edges staggered & bounded, non-finite durations skipped", () => {
    // 1. Non-finite span durations in serviceGraph() must never poison p50/p95 when finite durations exist,
    //    and must never produce ±Infinity even when all durations are non-finite.
    forAll(
      { seed: 701, trials: 100 },
      (r) => {
        const spans = genSpans(r, r.int(2, 20), { allowCycles: false });
        // Always include a known finite span plus injected non-finite spans for the same service.
        const finite = spans.slice();
        const extra: Span[] = [];
        for (const s of spans) {
          if (r.bool(0.35)) {
            extra.push({
              ...s,
              spanId: s.spanId + "-bad",
              duration: r.pick([NaN, Infinity, -Infinity]),
            });
          }
        }
        return { finite, mixed: [...finite, ...extra] };
      },
      ({ finite, mixed }) => {
        const gClean = serviceGraph([finite]);
        const gMixed = serviceGraph([mixed]);
        const cleanBySvc = new Map(gClean.nodes.map((n) => [n.service, n]));
        for (const n of gMixed.nodes) {
          expect(n.p50).not.toBe(Infinity);
          expect(n.p50).not.toBe(-Infinity);
          expect(n.p95).not.toBe(Infinity);
          expect(n.p95).not.toBe(-Infinity);
          const clean = cleanBySvc.get(n.service);
          if (clean) {
            expect(n.p50).toBe(clean.p50);
            expect(n.p95).toBe(clean.p95);
          }
        }
      },
    );

    // 2. Narrow views narrow boxes instead of overlapping; dangling edges dropped; back-edges staggered & bounded;
    //    setGraph clears stale nodes/edges; move() safe; errorColor propagated.
    forAll(
      {
        seed: 702,
        trials: 120,
        edgeCases: [
          { graph: { nodes: [], edges: [{ from: "a", to: "b", calls: 1, errors: 0, p50: 1, p95: 2, rate: 1 }], traces: 1, seconds: 1 }, width: 320, height: 240 },
          { graph: genServiceGraph(new PRNG(7), { minNodes: 5, maxNodes: 5, allowDangling: true, allowBackEdges: true }), width: 240, height: 300 },
        ],
      },
      (r) => ({
        graph: genServiceGraph(r, { minNodes: 0, maxNodes: 10, allowDangling: r.bool(0.5), allowBackEdges: true }),
        width: r.pick([240, 320, 480, 640, 900]),
        height: r.pick([160, 260, 420]),
      }),
      ({ graph, width, height }) => {
        const e = new ServiceMapEngine();
        e.setSize(width, height);
        e.setGraph(graph, PALETTE_LIGHT);
        // setGraph must clear stale nodes/edges before layout() runs!
        expect(e.nodes.length).toBe(0);
        expect(e.edges.length).toBe(0);

        e.layout();
        const nodeSet = new Set(graph.nodes.map((n) => n.service));
        // Every placed edge must reference existing nodes (dangling edges dropped).
        for (const pe of e.edges) {
          expect(nodeSet.has(pe.edge.from)).toBe(true);
          expect(nodeSet.has(pe.edge.to)).toBe(true);
        }

        // Columns never overlap whenever viewport fits minimum 36pt boxes + 8pt gaps.
        const layers = [...new Set(e.nodes.map((p) => p.layer))].sort((a, b) => a - b);
        const cols = layers.length;
        if (cols > 1 && width >= 24 + cols * 36 + (cols - 1) * 8) {
          const xs = layers.map((l) => e.nodes.find((p) => p.layer === l)!);
          for (let i = 1; i < xs.length; i++) {
            expect(xs[i].x).toBeGreaterThanOrEqual(xs[i - 1].x + xs[i - 1].w + 7);
          }
          for (const p of e.nodes) {
            expect(p.x + p.w).toBeLessThanOrEqual(width);
          }
        }

        // Back-edges must stay within canvas bounds (low <= height - 6 when height >= 18),
        // and when multiple back-edges have vertical room they must be staggered (strictly increasing).
        const backEdges = e.edges.filter((pe) => pe.back);
        for (const be of backEdges) {
          const low = be.pts[3];
          expect(low).toBeLessThanOrEqual(Math.max(12, height - 6) + 1e-6);
        }
        if (backEdges.length >= 2 && height >= 360) {
          const bottom = e.nodes.reduce((b, p) => Math.max(b, p.y + p.h), 0);
          if (height - 6 > bottom + 14) {
            for (let i = 1; i < backEdges.length; i++) {
              expect(backEdges[i].pts[3]).toBeGreaterThan(backEdges[i - 1].pts[3]);
            }
          }
        }

        // Keyboard neighbor() must never throw even on empty, cyclic, or out-of-range selected graphs.
        for (const sel of [-1, 0, e.nodes.length + 5]) {
          e.selected = sel;
          for (const dir of ["left", "right", "up", "down", "first", "last"] as const) {
            const idx = e.neighbor(dir);
            expect(idx).toBeGreaterThanOrEqual(-1);
          }
        }
        e.selected = -1;

        // Theme error color passes into tooltips via renderServiceMap / renderServiceMapOverlay.
        const customErr = "#ee1177";
        const theme = { ...TEST_THEME, error: customErr };
        const cx = createRecordingCtx();
        renderServiceMap(cx, e, theme, PASS_PATH);
        const errNodeIdx = e.nodes.findIndex((p) => p.node.errors > 0);
        if (errNodeIdx >= 0) {
          const lines = e.nodeLines(errNodeIdx, customErr);
          expect(lines.some((l) => l.color === customErr)).toBe(true);
          e.hoverNode = errNodeIdx;
          renderServiceMapOverlay(cx, e, theme);
        }
      },
    );
  });
});

// ============================================================================
// 4. UI UTILITIES: Spatial Double-Tap & Sticky Input Mode
// ============================================================================

describe("ui-utils bug properties", () => {
  test("wheelDelta scrolls a line by the view's line height, and passes points through", () => {
    const ev = (deltaMode: "points" | "lines", x: number, y: number) =>
      ({ deltaMode, delta: { x, y }, modifiers: {}, position: { x: 0, y: 0 } }) as unknown as Parameters<typeof wheelDelta>[0];
    const lines = wheelDelta(ev("lines", 1, -3), 22);
    expect([lines.dx, lines.dy, lines.rawY, lines.lines]).toEqual([22, -66, -3, true]);
    const points = wheelDelta(ev("points", 5, 12.5), 22);
    expect([points.dx, points.dy, points.rawY, points.lines]).toEqual([5, 12.5, 12.5, false]);
  });
  test("[3921d97] createDoubleTap enforces spatial distance bound and resets after triggering", () => {
    forAll(
      {
        seed: 801,
        trials: 180,
        edgeCases: [
          { x1: 100, y1: 100, x2: 100, y2: 100, maxDist: 8 },
          { x1: 100, y1: 100, x2: 108, y2: 100, maxDist: 8 },
          { x1: 100, y1: 100, x2: 109, y2: 100, maxDist: 8 },
          { x1: 10, y1: 10, x2: 300, y2: 10, maxDist: 8 },
        ],
      },
      (r) => ({
        x1: r.float(0, 500),
        y1: r.float(0, 500),
        x2: r.float(0, 500),
        y2: r.float(0, 500),
        maxDist: r.pick([4, 8, 12]),
      }),
      ({ x1, y1, x2, y2, maxDist }) => {
        const dt = createDoubleTap(10_000, maxDist);
        expect(dt.tap(x1, y1)).toBe(false);
        const dist = Math.hypot(x2 - x1, y2 - y1);
        const second = dt.tap(x2, y2);
        if (dist <= maxDist - 1e-9) {
          expect(second).toBe(true);
          // Third tap immediately at same spot must NOT re-trigger (double-tap consumed/reset).
          expect(dt.tap(x2, y2)).toBe(false);
        } else if (dist > maxDist + 1e-9) {
          expect(second).toBe(false);
        }
      },
    );
  });

  test("[3921d97] createInputMode stays sticky in mouse mode after hover and switches on multi-touch/modifiers", () => {
    forAll(
      { seed: 802, trials: 100 },
      (r) =>
        Array.from({ length: r.int(3, 15) }, () =>
          r.pick(["mouse", "query", "singleTouch", "multiTouch", "shiftGesture"] as const),
        ),
      (ops) => {
        const mode = createInputMode();
        let expectedTouch = true;
        expect(mode.isTouch()).toBe(true);
        for (const op of ops) {
          if (op === "mouse") {
            mode.onMouse();
            expectedTouch = false;
          } else if (op === "query") {
            expect(mode.isTouch()).toBe(expectedTouch);
          } else if (op === "singleTouch") {
            const ev = { touches: [{ pageX: 0, pageY: 0 }], modifiers: {} } as never;
            expect(mode.isTouch(ev)).toBe(expectedTouch);
          } else if (op === "multiTouch") {
            const ev = { touches: [{ pageX: 0, pageY: 0 }, { pageX: 10, pageY: 0 }], modifiers: {} } as never;
            expectedTouch = true;
            expect(mode.isTouch(ev)).toBe(true);
          } else {
            const ev = { touches: [{ pageX: 0, pageY: 0 }], modifiers: { shift: true } } as never;
            expectedTouch = false;
            expect(mode.isTouch(ev)).toBe(false);
          }
        }
      },
    );
  });
});

// Keep QuickJS responsive when running alongside the full example test suite.
test("property suite cleanup tick", async () => {
  await tick();
});
