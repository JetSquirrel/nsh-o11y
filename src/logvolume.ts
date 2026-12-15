/** Log-volume histogram engine and Canvas 2D renderer: stacked level bars, axes, hover and drag selection. Pure TS. */
import { crisp, drawSelection, drawTooltip, fillBg, inRect, r1, RectBatch, Viewport1D, type TooltipLine } from "./draw";
import { LOG_LEVEL_COLORS, type LogFilter, type LogHistogram, type LogLevel, type LogStore } from "./logs";
import { drawXAxisTicks, fontOf, type Ctx2D, type PathFactory } from "./render";
import { formatTimeFull, formatValue, timeStep, timeTicks, valueTicks, type Tick, type TimeZone } from "./scale";
import type { ChartTheme } from "./types";

const STACK: readonly LogLevel[] = ["fatal", "error", "warn", "info", "debug", "trace"];
const STACK_TOP_DOWN: readonly LogLevel[] = [...STACK].reverse();

/** The largest number below `v`. */
const before = (v: number) => v - (Math.abs(v) * (Number.EPSILON / 2) * (1 + Number.EPSILON) + Number.MIN_VALUE);

export class LogVolumeEngine {
  private view = new Viewport1D();
  width = 0; height = 0; yMax = 1; plot = { left: 0, top: 4, width: 0, height: 0 };
  hist: LogHistogram | null = null; xTicks: Tick[] = []; yTicks: number[] = [];
  timeZone: TimeZone = "local"; fontSize = 11; colors: Record<LogLevel, string> = { ...LOG_LEVEL_COLORS };
  hover = -1; hoverY = 0; hoverX = 0; selection: { from: number; to: number } | null = null; range: [number, number] | null = null;
  measure: (text: string) => number = (t) => t.length * 6;

  get x0() { return this.view.v0; } set x0(v: number) { this.view.v0 = v; }
  get x1() { return this.view.v1; } set x1(v: number) { this.view.v1 = v; }
  setSize(width: number, height: number) { this.width = width; this.height = height; }
  toPx(t: number) { return this.view.toPx(t, this.plot.left, this.plot.width); }
  fromPx(px: number) { return this.view.fromPx(px, this.plot.left, this.plot.width); }
  toPy(v: number) { return this.plot.top + this.plot.height - (v / this.yMax) * this.plot.height; }
  inPlot(x: number, y: number) { return inRect(x, y, this.plot); }

  update(store: LogStore, filter: LogFilter, x0: number, x1: number) {
    if (!isFinite(x0) || !isFinite(x1)) { x0 = 0; x1 = 60_000; }
    else if (x0 > x1) [x0, x1] = [x1, x0];
    if (x0 === x1) { x0 -= 30_000; x1 += 30_000; }
    this.view.v0 = x0; this.view.v1 = x1;
    const h = Math.max(1, this.height - 4 - Math.round(this.fontSize * 1.9)), histFilter = { levels: filter.levels, text: filter.text };
    const stepFor = (w: number) => timeStep((x1 - x0) / Math.max(1, w / 6));
    const step = stepFor(Math.max(1, this.width - Math.round(this.measure("0000") + 8) - 4));
    const layoutY = (s: number) => {
      this.hist = store.histogram(x0, x1, s, histFilter);
      const top = Math.max(1, this.hist.max);
      this.yTicks = valueTicks(0, top, h, 22).filter((v) => v === Math.round(v));
      this.yMax = Math.max(top, this.yTicks[this.yTicks.length - 1] ?? top);
      let w = this.measure("0"); for (const v of this.yTicks) if (v !== 0) w = Math.max(w, this.measure(formatValue(v, "short")));
      const left = Math.ceil(w + 10);
      return { left, width: Math.max(1, this.width - left - 4) };
    };
    let box = layoutY(step);
    const finalStep = stepFor(box.width);
    if (finalStep !== step) box = layoutY(finalStep);
    this.plot = { left: box.left, top: 4, width: box.width, height: h };
    this.xTicks = timeTicks(x0, x1, box.width, 90, this.timeZone).ticks;
    if (this.hover >= 0) this.hover = this.inPlot(this.hoverX, 5) ? this.bucketAt(this.hoverX) : -1;
  }

  bucketAt(x: number) {
    const h = this.hist; if (!h || x < this.plot.left || x > this.plot.left + this.plot.width) return -1;
    const k = Math.floor((this.fromPx(x) - h.t0) / h.step);
    return k >= 0 && k < h.buckets ? k : -1;
  }

  /**
   * The times bucket `k` counts, both ends included, as `LogFilter` takes them. A line on the edge belongs to the next
   * bucket, so the range ends at the last number before it: at epoch milliseconds a fixed epsilon rounds away. The
   * histogram starts at `x0`, and its last bucket also counts a line right at `x1`.
   */
  bucketRange(k: number): [number, number] | null {
    const h = this.hist; if (!h || k < 0 || k >= h.buckets) return null;
    const to = before(h.t0 + (k + 1) * h.step);
    return [Math.max(this.x0, h.t0 + k * h.step), k === h.buckets - 1 ? Math.max(this.x1, to) : to];
  }

  endSelection(): [number, number] | null { const s = this.selection; this.selection = null; return this.view.selectionRange(s, this.plot.left, this.plot.width); }

  bucketLines(k: number): TooltipLine[] {
    const h = this.hist; if (!h || k < 0 || k >= h.buckets) return [];
    let total = 0; const parts: string[] = [];
    for (const l of STACK_TOP_DOWN) { const c = h.counts[l][k]; total += c; if (c > 0) parts.push(`${l} ${c.toLocaleString()}`); }
    return [
      { text: `${formatTimeFull(h.t0 + k * h.step, h.step, this.timeZone)} · ${total.toLocaleString()} line${total === 1 ? "" : "s"}` },
      { text: parts.length ? parts.join(" · ") : "none", muted: true },
    ];
  }
}

export function renderLogVolume(cx: Ctx2D, e: LogVolumeEngine, theme: ChartTheme, path: PathFactory) {
  const { plot } = e, font = fontOf(theme), right = plot.left + plot.width, bottom = plot.top + plot.height;
  fillBg(cx, theme.background, e.width, e.height);
  let grid = ""; for (const v of e.yTicks) grid += `M${plot.left} ${crisp(e.toPy(v))}H${right}`;
  if (grid) { cx.strokeStyle = theme.grid; cx.lineWidth = 1; cx.stroke(path(grid)); }
  if (e.range) drawSelection(cx, e.toPx(e.range[0]), e.toPx(e.range[1]), plot.top, plot.height, theme.selection, 0.1, false, plot.left, right);
  const h = e.hist;
  if (h) {
    const bars = new RectBatch(), kx = plot.width / (e.x1 - e.x0), bw = h.step * kx, gap = bw > 4 ? 1 : 0, ky = plot.height / e.yMax;
    const err = e.colors.error === LOG_LEVEL_COLORS.error && theme.error ? theme.error : e.colors.error;
    const cols = STACK.map((lv) => h.counts[lv]), colors = STACK.map((lv) => (lv === "error" ? err : e.colors[lv]));
    for (let k = 0; k < h.buckets; k++) {
      const x = plot.left + (h.t0 + k * h.step - e.x0) * kx, l = Math.max(plot.left, x), rr = Math.min(right, x + bw - gap);
      if (rr <= l) continue;
      for (let li = 0, acc = 0, curBottom = bottom; li < 6; li++) {
        const c = cols[li][k]; if (!c) continue;
        acc += c;
        const top = Math.max(plot.top, Math.min(curBottom - 1, bottom - acc * ky));
        if (curBottom > top) bars.add(colors[li], l, top, rr - l, curBottom - top);
        curBottom = top;
      }
    }
    bars.fill(cx, path, 0.85);
  }
  cx.font = font; cx.fillStyle = theme.muted; cx.textAlign = "right"; cx.textBaseline = "middle";
  for (const v of e.yTicks) if (v !== 0) cx.fillText(formatValue(v, "short"), plot.left - 6, r1(e.toPy(v)));
  drawXAxisTicks(cx, e.xTicks, (v) => e.toPx(v), bottom + Math.round(theme.fontSize * 0.5), e.width, font);
}

export function renderLogVolumeOverlay(cx: Ctx2D, e: LogVolumeEngine, theme: ChartTheme) {
  const { plot } = e, right = plot.left + plot.width, s = e.selection, h = e.hist;
  if (s) drawSelection(cx, s.from, s.to, plot.top, plot.height, theme.selection, 0.16, false, plot.left, right);
  if (!h || e.hover < 0) return;
  const x = e.toPx(h.t0 + e.hover * h.step), bw = (h.step / (e.x1 - e.x0)) * plot.width;
  const l = Math.max(plot.left, x), rr = Math.min(right, x + bw);
  drawSelection(cx, l, Math.max(l + 1, rr), plot.top, plot.height, theme.text, 0.1);
  if (!s) drawTooltip(cx, theme, e.bucketLines(e.hover), (l + rr) / 2, e.hoverY, e.width, e.height);
}
