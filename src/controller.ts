/**
 * Reactive controls for `TimeSeriesChart`: `ChartController` (imperative handle + PNG export)
 * and `ChartSync` (linked crosshair and zoom across dashboard panels).
 */
import { OffscreenCanvas, Path2D, signal, type Accessor } from "nsh";
import type { ChartEngine } from "./chart";
import { fontOf, measureCached, renderOverlay, renderPlot, type Ctx2D } from "./render";
import type { ChartTheme, CursorInfo } from "./types";

export interface ToImageOptions { width?: number; height?: number; scale?: number; background?: string; }

export class ChartController {
  private engine: ChartEngine | null = null;
  private wake: () => void = () => {};
  private theme: () => ChartTheme | null = () => null;
  private applyProps: () => void = () => {};
  private readonly rangeSignal = signal<[number, number]>([0, 1], { equals: (a, b) => a[0] === b[0] && a[1] === b[1] });
  private readonly followSignal = signal(true);
  private readonly cursorSignal = signal<CursorInfo | null>(null);

  readonly range: Accessor<[number, number]> = () => this.rangeSignal();
  readonly following: Accessor<boolean> = () => this.followSignal();
  readonly cursor: Accessor<CursorInfo | null> = () => this.cursorSignal();

  /** @internal */ _attach(engine: ChartEngine, wake: () => void, theme: () => ChartTheme | null, applyProps: () => void = () => {}) { this.engine = engine; this.wake = wake; this.theme = theme; this.applyProps = applyProps; }
  /** @internal */ _detach(engine: ChartEngine) { if (this.engine !== engine) return; this.engine = null; this.wake = () => {}; this.theme = () => null; this.applyProps = () => {}; }
  /** @internal */ _report(state: { range?: [number, number]; follow?: boolean; cursor?: CursorInfo | null }) {
    if (state.range) this.rangeSignal.set(state.range);
    if (state.follow !== undefined) this.followSignal.set(state.follow);
    if (state.cursor !== undefined) this.cursorSignal.set(state.cursor);
  }

  private act(fn: (e: ChartEngine) => void) { if (this.engine) { this.applyProps(); fn(this.engine); this.wake(); } }
  setRange(x0: number, x1: number) { this.act((e) => e.setXRange(x0, x1, true)); }
  zoom(factor: number) { this.act((e) => e.zoomAt(factor, e.plot.left + e.plot.width / 2)); }
  reset() { this.act((e) => e.reset()); }
  back() { this.act((e) => e.back()); }
  toggleSeries(index: number) { this.act((e) => e.toggle(index)); }

  async toImage(options: ToImageOptions = {}): Promise<Blob> {
    const engine = this.engine, theme = this.theme();
    if (!engine || !theme) throw new Error("nsh-o11y: the chart is not mounted");
    const w = options.width ?? engine.width, h = options.height ?? engine.height, scale = options.scale ?? 2;
    if (!(w > 0) || !(h > 0) || !isFinite(w) || !isFinite(h)) throw new RangeError(`nsh-o11y: invalid image size (${w}×${h})`);
    if (!(scale > 0) || !isFinite(scale)) throw new RangeError(`nsh-o11y: invalid image scale (${scale})`);
    this.applyProps();
    const canvas = new OffscreenCanvas(w, h), cx = canvas.getContext("2d") as unknown as Ctx2D | null;
    if (!cx) throw new Error("nsh-o11y: could not create 2D context for export");
    const { width: ow, height: oh, measure: oMeasure, cursorPx: oCursorPx, cursorTime: oCursorTime, cursorIndex: oCursorIndex } = engine;
    const activeTime = oCursorTime !== null
      ? oCursorTime
      : oCursorPx !== null && engine.store && oCursorIndex >= 0 && oCursorIndex < engine.store.length()
        ? engine.store.x(oCursorIndex) : null;
    const t = { ...theme, background: options.background ?? theme.background ?? null }, font = fontOf(t);
    try {
      engine.measure = (text) => measureCached(cx, font, text);
      if (activeTime !== null) engine.cursorTime = activeTime;
      engine.setSize(w, h); engine.update();
      renderPlot(cx, engine, t, (d) => new Path2D(d), scale);
      renderOverlay(cx, engine, t);
    } finally {
      engine.measure = oMeasure; engine.cursorTime = oCursorTime; engine.cursorPx = oCursorPx;
      engine.setSize(ow, oh); engine.update();
    }
    return canvas.convertToBlob({ scale });
  }
}

export function createChartController() { return new ChartController(); }

export interface ChartSyncOptions { zoom?: boolean; }

export class ChartSync {
  readonly zoom: boolean;
  private readonly cursorSignal = signal<{ time: number | null; from: number }>({ time: null, from: 0 });
  private readonly rangeSignal = signal<{ range: [number, number] | null; from: number }>({ range: null, from: 0 });
  private nextId = 1;

  constructor(options: ChartSyncOptions = {}) { this.zoom = options.zoom ?? true; }
  readonly cursor: Accessor<number | null> = () => this.cursorSignal().time;
  readonly range: Accessor<[number, number] | null> = () => this.rangeSignal().range;

  /** @internal */ _join(): number { return this.nextId++; }
  /** @internal */ _cursor() { return this.cursorSignal(); }
  /** @internal */ _range() { return this.rangeSignal(); }

  /** @internal */ _setCursor(time: number | null, from: number) {
    const c = this.cursorSignal();
    if (Object.is(c.time, time) && c.from === from) return;
    this.cursorSignal.set({ time, from });
  }

  /** @internal */ _setRange(range: [number, number] | null, from: number) {
    if (!this.zoom) return;
    if (range !== null && (!isFinite(range[0]) || !isFinite(range[1]) || !(range[1] > range[0]))) return;
    const cur = this.rangeSignal();
    const same = cur.range === null ? range === null : range !== null && cur.range[0] === range[0] && cur.range[1] === range[1];
    if (same && cur.from === from) return;
    this.rangeSignal.set({ range, from });
  }

  reset() { if (this.zoom) this.rangeSignal.set({ range: null, from: 0 }); }
}

export function createChartSync(options?: ChartSyncOptions) { return new ChartSync(options); }
