/**
 * Pure-TS state of one time-series chart: store, series, plot layout, viewport (x followed/zoomed,
 * y auto-scaled), cursor, and drag-to-zoom selection. Zero NSH imports (runs headless and in browser).
 */
import { inRect, Viewport1D } from "./draw";
import { formatTimeFull, formatValue, niceRange, timeTicks, valueTicks, type Tick, type TimeZone, type Unit } from "./scale";
import type { SeriesStore } from "./store";
import type { Annotation, AxisOptions, AxisSide, CursorInfo, ResolvedSeries, SeriesOptions, Threshold } from "./types";

export interface ChartOptions {
  unit: Unit; y2: AxisOptions;
  yMin: number | null; yMax: number | null;
  softMin: number | undefined; softMax: number | undefined;
  window: number; timeZone: TimeZone;
  thresholds: Threshold[]; annotations: Annotation[];
  xTickGap: number; yTickGap: number; fontSize: number;
}

export const DEFAULT_CHART_OPTIONS: ChartOptions = Object.freeze({
  unit: "short", y2: Object.freeze({}), yMin: null, yMax: null, softMin: undefined, softMax: undefined,
  window: 0, timeZone: "local",
  thresholds: Object.freeze([]) as unknown as Threshold[],
  annotations: Object.freeze([]) as unknown as Annotation[],
  xTickGap: 90, yTickGap: 34, fontSize: 11,
});

export interface Rect { left: number; top: number; width: number; height: number; }

const MIN_SPAN = 1;

export class ChartEngine {
  store: SeriesStore | null = null;
  series: ResolvedSeries[] = [];
  options: ChartOptions = {
    ...DEFAULT_CHART_OPTIONS, y2: { ...DEFAULT_CHART_OPTIONS.y2 },
    thresholds: [...DEFAULT_CHART_OPTIONS.thresholds], annotations: [...DEFAULT_CHART_OPTIONS.annotations],
  };

  width = 0; height = 0;
  plot: Rect = { left: 0, top: 0, width: 0, height: 0 };
  private vx = new Viewport1D();
  get x0() { return this.vx.v0; }
  set x0(v: number) { this.vx.v0 = v; }
  get x1() { return this.vx.v1; }
  set x1(v: number) { this.vx.v1 = v; }

  follow = true;
  y0 = 0; y1 = 1; hasY2 = false; y20 = 0; y21 = 1;
  xTicks: Tick[] = []; xStep = 0; yTicks: number[] = []; yStep = 0; y2Ticks: number[] = []; y2Step = 0;
  cursorPx: number | null = null; cursorTime: number | null = null; cursorIndex = -1;
  selection: { from: number; to: number } | null = null;
  measure: (text: string) => number = (t) => t.length * 6.2;

  private history: { x0: number; x1: number; follow: boolean }[] = [];
  private yDirty = true;
  private cyVer = -1; private cyX0 = NaN; private cyX1 = NaN; private cyH = -1;
  private cyMin: number | null = null; private cyMax: number | null = null; private cyThLen = -1;
  private drStore: SeriesStore | null = null; private drVer = -1; private drLen = -1; private dr0 = 0; private dr1 = 0;
  private idxBuf: number[] = [];

  setSeries(options: SeriesOptions[], palette: readonly string[]) {
    const prev = this.series;
    this.series = options.map((o, i) => ({
      index: i, label: o.label, color: o.color ?? palette[i % palette.length], width: o.width ?? 1.5,
      fill: o.fill === true ? 0.12 : typeof o.fill === "number" ? Math.max(0, Math.min(1, o.fill)) : 0,
      dash: o.dash && o.dash.length ? o.dash : null, step: !!o.step, spanGaps: !!o.spanGaps,
      show: prev[i] && prev[i].label === o.label ? prev[i].show : o.show !== false,
      unit: o.unit, axis: o.axis === "right" ? "right" : "left",
    }));
    this.hasY2 = this.series.some((s) => s.axis === "right");
    this.yDirty = true;
  }

  setStore(store: SeriesStore | null) { this.store = store; this.yDirty = true; }
  setSize(width: number, height: number) { this.width = width; this.height = height; }
  setOptions(o: Partial<ChartOptions>) {
    this.options = { ...this.options, ...o, y2: o.y2 ? { ...o.y2 } : this.options.y2 };
    this.yDirty = true;
  }

  toggle(index: number, only = false) {
    const s = this.series[index];
    if (!s) return;
    if (only) {
      const alone = this.series.every((o) => o.show === (o.index === index));
      for (const o of this.series) o.show = alone || o.index === index;
    } else s.show = !s.show;
    this.yDirty = true;
  }

  dataRange(): [number, number] | null {
    const st = this.store, len = st ? st.length() : 0;
    if (!st || len === 0) return null;
    if (st === this.drStore && st.version === this.drVer && len === this.drLen) return [this.dr0, this.dr1];
    this.drStore = st; this.drVer = st.version; this.drLen = len;
    this.dr0 = st.x(0); this.dr1 = st.x(len - 1);
    return [this.dr0, this.dr1];
  }

  private followRange(): [number, number] {
    const r = this.dataRange();
    if (!r) return [Date.now() - 60_000, Date.now()];
    if (this.options.window > 0) return [r[1] - this.options.window, r[1]];
    return r[1] - r[0] < MIN_SPAN ? [r[0] - 500, r[1] + 500] : r;
  }

  private layoutAxis(y0: number, y1: number, h: number, unit: Unit) {
    const ticks = valueTicks(y0, y1, h, this.options.yTickGap);
    const step = ticks.length > 1 ? ticks[1] - ticks[0] : y1 - y0;
    let w = 0;
    for (const v of ticks) w = Math.max(w, this.measure(formatValue(v, unit, step || undefined)));
    return { ticks, step, pad: Math.ceil(w + 10) };
  }

  update() {
    if (this.follow) [this.vx.v0, this.vx.v1] = this.followRange();
    const o = this.options, rawTop = Math.round(o.fontSize * 0.75), bottomAxis = Math.round(o.fontSize * 2.2);
    const availH = Math.max(0, this.height), availW = Math.max(0, this.width);
    const top = availH > 0 ? Math.min(rawTop, Math.max(0, availH - 1)) : 0;
    const h = availH > 0 ? Math.max(1, Math.min(availH - top, availH - rawTop - bottomAxis)) : 0;
    const axisH = Math.max(1, h);
    this.autoY(axisH);

    const leftAx = this.layoutAxis(this.y0, this.y1, axisH, o.unit);
    this.yTicks = leftAx.ticks; this.yStep = leftAx.step;
    let right = 12;
    if (this.hasY2) {
      const rightAx = this.layoutAxis(this.y20, this.y21, axisH, this.unitOf("right"));
      this.y2Ticks = rightAx.ticks; this.y2Step = rightAx.step; right = rightAx.pad;
    } else { this.y2Ticks = []; this.y2Step = 0; }

    const left = availW > 0 ? Math.min(leftAx.pad, Math.max(0, availW - 1)) : 0;
    const width = availW > 0 ? Math.max(1, Math.min(availW - left, availW - leftAx.pad - right)) : 0;
    this.plot = { left, top, width, height: h };
    const t = timeTicks(this.x0, this.x1, width, o.xTickGap, o.timeZone);
    this.xTicks = t.ticks; this.xStep = t.step;
    this.updateCursor();
  }

  formatY(v: number) { return formatValue(v, this.options.unit, this.yStep || undefined); }
  formatY2(v: number) { return formatValue(v, this.unitOf("right"), this.y2Step || undefined); }
  unitOf(axis: AxisSide): Unit { return axis === "right" ? (this.options.y2.unit ?? this.options.unit) : this.options.unit; }
  yRange(axis: AxisSide): [number, number] { return axis === "right" ? [this.y20, this.y21] : [this.y0, this.y1]; }

  private autoY(height: number) {
    const o = this.options, st = this.store, ver = st ? st.version : -1;
    if (
      !this.yDirty && ver === this.cyVer && this.x0 === this.cyX0 && this.x1 === this.cyX1 &&
      height === this.cyH && o.yMin === this.cyMin && o.yMax === this.cyMax && o.thresholds.length === this.cyThLen
    ) return;
    this.yDirty = false; this.cyVer = ver; this.cyX0 = this.x0; this.cyX1 = this.x1;
    this.cyH = height; this.cyMin = o.yMin; this.cyMax = o.yMax; this.cyThLen = o.thresholds.length;
    [this.y0, this.y1] = this.scaleAxis("left", height, o.yMin, o.yMax, o.softMin, o.softMax);
    if (this.hasY2) {
      const a = o.y2;
      [this.y20, this.y21] = this.scaleAxis("right", height, a.min ?? null, a.max ?? null, a.softMin, a.softMax);
    }
  }

  private scaleAxis(
    axis: AxisSide, height: number, min: number | null, max: number | null,
    softMin: number | undefined, softMax: number | undefined,
  ): [number, number] {
    const st = this.store;
    let lo = Infinity, hi = -Infinity;
    if (st && st.length() > 0) {
      if (st.rangeExtent) {
        const idxs = this.idxBuf;
        idxs.length = 0;
        for (const s of this.series) if (s.show && s.axis === axis && s.index < st.seriesCount) idxs.push(s.index);
        if (idxs.length) [lo, hi] = st.rangeExtent(this.x0, this.x1, idxs);
      } else {
        let i0 = st.lowerBound(this.x0), i1 = st.upperBound(this.x1);
        if (i0 > 0) i0--;
        if (i1 < st.length()) i1++;
        for (const s of this.series) {
          if (!s.show || s.axis !== axis || s.index >= st.seriesCount) continue;
          const [a, b] = st.extent(s.index, i0, i1);
          if (a < lo) lo = a;
          if (b > hi) hi = b;
        }
      }
    }
    if (lo <= hi) {
      const dataLo = lo, dataHi = hi;
      const margin = dataHi > dataLo ? (dataHi - dataLo) * 0.5 : dataLo === 0 ? 1 : Math.abs(dataLo) * 0.5;
      for (const t of this.options.thresholds) {
        if ((t.axis ?? "left") === axis && t.value >= dataLo - margin && t.value <= dataHi + margin) {
          if (t.value < lo) lo = t.value;
          if (t.value > hi) hi = t.value;
        }
      }
    }
    const fMin = min !== null && isFinite(min) ? min : null, fMax = max !== null && isFinite(max) ? max : null;
    const fSMin = softMin !== undefined && isFinite(softMin) ? softMin : undefined;
    const fSMax = softMax !== undefined && isFinite(softMax) ? softMax : undefined;
    if (fMin !== null) lo = fMin;
    if (fMax !== null) hi = fMax;
    const [a, b] = niceRange(lo, hi, height, fMin ?? fSMin, fMax ?? fSMax);
    let y0 = fMin ?? a, y1 = fMax ?? b;
    if (!(y1 > y0)) { if (fMax !== null && fMin === null) y0 = y1 - 1; else y1 = y0 + 1; }
    return [y0, y1];
  }

  toPx(x: number) { return this.vx.toPx(x, this.plot.left, this.plot.width); }
  fromPx(px: number) { return this.vx.fromPx(px, this.plot.left, this.plot.width); }
  inPlot(px: number, py: number) { return inRect(px, py, this.plot); }
  toPy(v: number, axis: AxisSide = "left") {
    const y0 = axis === "right" ? this.y20 : this.y0, y1 = axis === "right" ? this.y21 : this.y1;
    return this.plot.top + this.plot.height - ((v - y0) / (y1 - y0)) * this.plot.height;
  }

  setXRange(x0: number, x1: number, remember = true) {
    if (!isFinite(x0) || !isFinite(x1) || !(x1 > x0)) return;
    if (x1 - x0 < MIN_SPAN) { const m = (x0 + x1) / 2; x0 = m - MIN_SPAN / 2; x1 = m + MIN_SPAN / 2; }
    if (remember && (x0 !== this.x0 || x1 !== this.x1)) {
      this.history.push({ x0: this.x0, x1: this.x1, follow: this.follow });
      if (this.history.length > 50) this.history.shift();
    }
    this.vx.v0 = x0; this.vx.v1 = x1; this.follow = false; this.yDirty = true;
  }

  zoomAt(factor: number, px: number) { const r = this.vx.zoomRange(factor, px, this.plot.left, this.plot.width); if (r) this.clampAndSet(r[0], r[1]); }
  panBy(dx: number) { const r = this.vx.panRange(dx, this.plot.width); if (r) this.clampAndSet(r[0], r[1]); }

  private clampAndSet(x0: number, x1: number) {
    const r = this.dataRange(), span = x1 - x0;
    if (!isFinite(x0) || !isFinite(x1) || !isFinite(span)) {
      if (r && !(x1 <= x0) && this.options.window <= 0) this.reset();
      return;
    }
    if (r) {
      const full = Math.max(r[1] - r[0], MIN_SPAN);
      if (span > full * 1.02 && this.options.window <= 0) { this.reset(); return; }
      if (x1 < r[0] + span * 0.1) { x0 = r[0] + span * 0.1 - span; x1 = x0 + span; }
      if (x0 > r[1] - span * 0.1) { x0 = r[1] - span * 0.1; x1 = x0 + span; }
    }
    this.setXRange(x0, x1, false);
  }

  reset() { this.follow = true; this.history = []; this.yDirty = true; }

  back(): boolean {
    const prev = this.history.pop();
    if (!prev) { if (this.follow) return false; this.reset(); return true; }
    this.vx.v0 = prev.x0; this.vx.v1 = prev.x1; this.follow = prev.follow; this.yDirty = true;
    return true;
  }

  setCursor(px: number | null): boolean {
    this.cursorTime = null; this.cursorPx = px;
    const before = this.cursorIndex; this.updateCursor(); return this.cursorIndex !== before;
  }

  setCursorTime(x: number | null): boolean {
    this.cursorTime = x; this.cursorPx = x !== null && this.plot.width > 0 ? this.toPx(x) : null;
    const before = this.cursorIndex; this.updateCursor(); return this.cursorIndex !== before;
  }

  private updateCursor() {
    const st = this.store;
    if (!st || st.length() === 0) { this.cursorIndex = -1; return; }
    if (this.cursorTime !== null) {
      if (this.plot.width > 0) this.cursorPx = this.toPx(this.cursorTime);
      this.cursorIndex = st.nearest(this.cursorTime);
      return;
    }
    this.cursorIndex = this.cursorPx === null ? -1 : st.nearest(this.fromPx(this.cursorPx));
  }

  stepCursor(by: number) {
    const st = this.store;
    if (!st || st.length() === 0) return;
    const i = this.cursorIndex < 0
      ? Math.max(0, st.upperBound(this.x1) - 1)
      : Math.max(0, Math.min(st.length() - 1, this.cursorIndex + by));
    const x = st.x(i);
    if (x < this.x0 || x > this.x1) { const span = this.x1 - this.x0; this.setXRange(x - span / 2, x + span / 2, false); }
    this.cursorTime = x; this.cursorPx = this.toPx(x); this.cursorIndex = i;
  }

  cursorInfo(): CursorInfo | null {
    const st = this.store, i = this.cursorIndex;
    return !st || i < 0 || i >= st.length() ? null : this.infoAt(i);
  }

  infoAt(i: number): CursorInfo | null {
    const st = this.store;
    if (!st || st.length() === 0) return null;
    if (i < 0) i = st.length() - 1;
    if (i >= st.length()) return null;
    return {
      index: i, time: st.x(i),
      values: this.series.map((s) => {
        const v = s.index < st.seriesCount ? st.y(s.index, i) : NaN;
        const step = (s.axis === "right" ? this.y2Step : this.yStep) || undefined;
        return {
          label: s.label, color: s.color, value: v, show: s.show,
          text: formatValue(v, s.unit ?? this.unitOf(s.axis), s.unit ? undefined : step && step / 10),
        };
      }),
    };
  }

  cursorTimeText(): string {
    const st = this.store;
    return !st || this.cursorIndex < 0 ? "" : formatTimeFull(st.x(this.cursorIndex), this.x1 - this.x0, this.options.timeZone);
  }

  private clampPx(px: number) { return Math.max(this.plot.left, Math.min(this.plot.left + this.plot.width, px)); }
  beginSelection(px: number) { const p = this.clampPx(px); this.selection = { from: p, to: p }; }
  moveSelection(px: number) { if (this.selection) this.selection.to = this.clampPx(px); }
  endSelection(): boolean {
    const r = this.vx.selectionRange(this.selection, this.plot.left, this.plot.width, 4);
    this.selection = null;
    if (!r) return false;
    this.setXRange(r[0], r[1], true);
    return true;
  }
}
