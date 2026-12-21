/** `<TimeSeriesChart>`: interactive time series chart on stacked native canvases. */
import { Text, View, cleanup, computed, effect, pixelRatio, signal, untracked, type GestureResponderEvent, type KeyEvent, type MouseEvent, type PinchEvent, type ViewStyle, type WheelEvent } from "nsh";
import { ChartEngine } from "./chart";
import type { ChartController, ChartSync } from "./controller";
import { renderOverlay, renderPlot, type Ctx2D } from "./render";
import { formatTimeFull, type TimeZone, type Unit } from "./scale";
import { TimeSeries, type SeriesStore } from "./store";
import type { Annotation, AxisOptions, ChartTheme, CommonChartProps, CursorInfo, SeriesOptions, Threshold } from "./types";
import { ChartTitle, DualCanvas, PATH, createDoubleTap, createInputMode, setupCtx, tid, useChartSync, useDragGesture, useFrameScheduler, useTheme, wheelDelta, type DragState } from "./ui-utils";

export interface ArrayData { x: ArrayLike<number>; ys: ArrayLike<number>[]; }
export interface TimeSeriesChartProps extends CommonChartProps<ViewStyle> {
  data: SeriesStore | ArrayData; series: SeriesOptions[]; title?: string; unit?: Unit;
  yMin?: number | null; yMax?: number | null; softMin?: number; softMax?: number; y2?: AxisOptions;
  window?: number; thresholds?: Threshold[]; annotations?: Annotation[]; timeZone?: TimeZone;
  legend?: boolean; dragMode?: "zoom" | "pan"; sync?: ChartSync; controller?: ChartController;
  onCursor?: (info: CursorInfo | null) => void; onRangeChange?: (range: [number, number] | null) => void;
}

const KEYS = ["left", "right", "shift+left", "shift+right", "plus", "shift+plus", "minus", "0", "escape", "backspace"] as const;
const isStore = (d: SeriesStore | ArrayData): d is SeriesStore => typeof (d as SeriesStore).trace === "function";

export function TimeSeriesChart(props: TimeSeriesChartProps) {
  const engine = new ChartEngine(), theme = useTheme(props), inputMode = createInputMode(), doubleTap = createDoubleTap();
  const readout = signal<CursorInfo | null>(null, { equals: () => false }), hidden = signal(0);
  let lastRange = "", lastFollow = true, disposed = false, reportPending = false, readoutDirty = false;
  let readoutSteps: [number, number] = [NaN, NaN], readoutStore: SeriesStore | null = null, readoutVersion = -1;

  const sched = useFrameScheduler(() => { if (readoutDirty) { readoutDirty = false; if (engine.cursorIndex < 0) readout.set(engine.infoAt(-1)); } });
  const refreshReadout = () => { readoutDirty = false; readout.set(engine.cursorInfo() ?? engine.infoAt(-1)); };
  const sync = useChartSync(() => props.sync, {
    onCursor(t) { if (engine.setCursorTime(t)) cursorChanged(); sched.invalidateOverlay(); },
    onRange(r) { if (r) engine.setXRange(r[0], r[1], false); else engine.reset(); lastRange = r ? `${r[0]}|${r[1]}` : "follow"; sched.invalidatePlot(); },
  });
  const viewChanged = () => {
    const range: [number, number] | null = engine.follow ? null : [engine.x0, engine.x1];
    const key = range ? `${range[0]}|${range[1]}` : "follow";
    if (key !== lastRange) { lastRange = key; sync.setRange(range); props.onRangeChange?.(range); }
  };
  const scheduleReport = () => {
    if (reportPending || !props.controller) return;
    reportPending = true;
    Promise.resolve().then(() => {
      reportPending = false; const c = props.controller;
      if (disposed || !c) return;
      c._report({ range: [engine.x0, engine.x1] });
      if (engine.follow !== lastFollow) c._report({ follow: engine.follow });
      lastFollow = engine.follow;
    });
  };
  const cursorChanged = () => { const info = engine.cursorInfo(); readoutDirty = false; readout.set(info ?? engine.infoAt(-1)); props.controller?._report({ cursor: info }); props.onCursor?.(info); };
  const emitSyncCursor = () => { const st = engine.store; sync.setCursor(engine.cursorIndex >= 0 && st ? st.x(engine.cursorIndex) : null); };
  const store = computed<SeriesStore>(() => { const d = props.data; return isStore(d) ? d : untracked(() => TimeSeries.from(d.x, d.ys)); });
  const applySeries = () => { const series = props.series, palette = theme().palette; untracked(() => engine.setSeries(series, palette)); };
  const applyOptions = () => engine.setOptions({
    unit: props.unit ?? "short", y2: props.y2 ?? {}, yMin: props.yMin ?? null, yMax: props.yMax ?? null,
    softMin: props.softMin, softMax: props.softMax, window: props.window ?? 0, timeZone: props.timeZone ?? "local",
    thresholds: props.thresholds ?? [], annotations: props.annotations ?? [], fontSize: props.fontSize ?? 11,
  });
  // The effects below run once an event handler returns (NSH 0.10), so a controller call later in the handler that
  // changed the props applies them first. Applying them again in the effects changes nothing.
  const applyProps = () => untracked(() => { engine.setStore(store()); applySeries(); applyOptions(); });
  effect(() => { const st = store(); untracked(() => { engine.setStore(st); refreshReadout(); sched.invalidatePlot(); }); cleanup(st.subscribe(() => { if (engine.cursorIndex < 0) readoutDirty = true; sched.invalidatePlot(); })); });
  effect(() => { applySeries(); untracked(() => { hidden.update((n) => n + 1); refreshReadout(); sched.invalidatePlot(); }); });
  effect(() => { applyOptions(); untracked(() => { refreshReadout(); sched.invalidatePlot(); }); });
  effect(() => {
    const c = props.controller;
    if (!c) return;
    lastFollow = !engine.follow;
    c._attach(engine, () => { sched.invalidatePlot(); untracked(() => { viewChanged(); hidden.update((n) => n + 1); refreshReadout(); }); }, () => untracked(theme), applyProps);
    cleanup(() => c._detach(engine));
  });
  cleanup(() => { disposed = true; });

  const setCursor = (px: number | null) => {
    const changed = engine.setCursor(px);
    if (changed) { cursorChanged(); emitSyncCursor(); }
    if (changed || engine.selection) sched.invalidateOverlay();
  };
  const startPinch = (g: DragState<"pending" | "select" | "pan" | "pinch">, e: GestureResponderEvent) => {
    g.mode = "pinch"; g.moved = true; engine.selection = null;
    g.dist = Math.max(1, Math.abs(e.touches[1].pageX - e.touches[0].pageX));
    g.lastX = (e.touches[0].pageX + e.touches[1].pageX) / 2 - g.originX;
  };
  const drag = useDragGesture<"pending" | "select" | "pan" | "pinch">({
    onStart(g, e) { if (e.touches.length >= 2) startPinch(g, e); },
    onMove(g, x, _y, e) {
      if (e.touches.length >= 2) {
        if (g.mode !== "pinch") startPinch(g, e);
        const d = Math.max(1, Math.abs(e.touches[1].pageX - e.touches[0].pageX)), center = (e.touches[0].pageX + e.touches[1].pageX) / 2 - g.originX;
        engine.panBy(center - g.lastX); engine.zoomAt(d / g.dist, center); g.dist = d; g.lastX = center;
        if (engine.cursorPx !== null) setCursor(engine.cursorPx);
        sched.invalidatePlot(); viewChanged(); return;
      }
      if (g.mode === "pending" && Math.abs(x - g.startX) > 4) {
        g.moved = true;
        g.mode = inputMode.isTouch(e) || (props.dragMode ?? "zoom") === "pan" || !!e.modifiers?.shift ? "pan" : "select";
        if (g.mode === "select") engine.beginSelection(g.startX);
      }
      if (g.mode === "select") { engine.moveSelection(x); setCursor(x); sched.invalidateOverlay(); }
      else if (g.mode === "pan") { engine.panBy(x - g.lastX); if (engine.cursorPx !== null) setCursor(engine.cursorPx); sched.invalidatePlot(); viewChanged(); }
    },
    onEnd(g) { if (g.mode === "select") { if (engine.endSelection()) { sched.invalidatePlot(); viewChanged(); } else sched.invalidateOverlay(); } },
    onTap(_g, x, y) { if (doubleTap.tap(x, y)) { engine.reset(); sched.invalidatePlot(); viewChanged(); } else setCursor(x); },
    onCancel() { engine.selection = null; sched.invalidateOverlay(); },
  });
  const onWheel = (e: WheelEvent) => {
    const w = wheelDelta(e, Math.round(theme().fontSize * 1.5)), x = e.position.x;
    if (w.lines) { if (w.shift) engine.panBy(-w.dy); else engine.zoomAt(Math.exp(-Math.max(-3, Math.min(3, w.rawY)) * 0.15), x); }
    else if (w.ctrl) engine.zoomAt(Math.exp(-w.rawY * 0.01), x);
    else if (w.shift || Math.abs(w.dx) > Math.abs(w.dy)) engine.panBy(-(Math.abs(w.dx) > Math.abs(w.dy) ? w.dx : w.dy));
    else engine.zoomAt(Math.exp(-w.rawY * 0.004), x);
    setCursor(engine.inPlot(x, e.position.y) ? x : null); sched.invalidatePlot(); viewChanged();
  };
  const onKeyDown = (e: KeyEvent) => {
    const mid = engine.cursorPx ?? engine.plot.left + engine.plot.width / 2;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") { engine.stepCursor((e.key === "ArrowLeft" ? -1 : 1) * (e.modifiers?.shift ? 10 : 1)); cursorChanged(); emitSyncCursor(); sched.invalidatePlot(); viewChanged(); return; }
    if (e.key === "Escape") { setCursor(null); return; }
    if (e.key === "+" || e.key === "=") engine.zoomAt(1.5, mid); else if (e.key === "-") engine.zoomAt(1 / 1.5, mid);
    else if (e.key === "Backspace") engine.back(); else if (e.key === "0") engine.reset(); else return;
    sched.invalidatePlot(); viewChanged();
  };
  const prepare = (c: Ctx2D, w: number, h: number, t: ChartTheme) => { setupCtx(c, t, engine); engine.setSize(w, h); engine.update(); };
  const label = () => {
    const base = props.accessibilityLabel ?? props.title ?? "Time series chart", r = readout();
    return r ? `${base}: ${formatTimeFull(r.time, engine.x1 - engine.x0, engine.options.timeZone)}, ${r.values.filter((v) => v.show).map((v) => `${v.label} ${v.text}`).join(", ")}` : `${base}: no data`;
  };

  return (
    <View style={{ flexDirection: "column", ...props.style }} class={props.class} testID={props.testID}>
      <ChartTitle title={props.title} gap={4} />
      <DualCanvas
        style={{ flex: 1, minHeight: 60 }} plotTestID={tid(props.testID, "plot")} scheduler={sched} theme={theme}
        accessibilityLabel={label()} accessibilityHint="Arrow keys move the cursor, plus and minus zoom, Backspace goes back, 0 resets"
        focusable captureKeys={KEYS} onKeyDown={onKeyDown} gesture={drag} onWheel={onWheel}
        onPinch={(e: PinchEvent) => { engine.zoomAt(1 + e.delta, e.position.x); if (engine.cursorPx !== null) setCursor(engine.cursorPx); sched.invalidatePlot(); viewChanged(); }}
        onMouseMove={(e: MouseEvent) => { inputMode.onMouse(); if (!drag.active()) setCursor(engine.inPlot(e.position.x, e.position.y) ? e.position.x : null); }}
        onMouseLeave={() => { if (!drag.active()) setCursor(null); }}
        drawPlot={(c, size, t) => {
          const cursorBefore = engine.cursorIndex;
          prepare(c, size.width, size.height, t);
          renderPlot(c, engine, t, PATH, pixelRatio());
          untracked(() => {
            // The layout finds the sample under the cursor again: new data, a window that follows or a new size can
            // put another one there. The readout follows it, and so does onCursor; new values under the same sample
            // and a new axis step (the readout's precision) only need the readout.
            const st = engine.store, version = st ? st.version : -1;
            if (engine.cursorIndex !== cursorBefore) cursorChanged();
            else if (engine.yStep !== readoutSteps[0] || engine.y2Step !== readoutSteps[1] || (engine.cursorIndex >= 0 && (st !== readoutStore || version !== readoutVersion))) readout.set(engine.cursorInfo() ?? engine.infoAt(-1));
            readoutSteps = [engine.yStep, engine.y2Step]; readoutStore = st; readoutVersion = version;
            scheduleReport();
          });
        }}
        drawOverlay={(c, size, t) => { if (engine.width !== size.width || engine.height !== size.height) prepare(c, size.width, size.height, t); renderOverlay(c, engine, t); }}
      />
      {(props.legend ?? true) ? (
        <View role="list" accessibilityLabel="Legend" style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 14, rowGap: 4, marginTop: 6 }}>
          <Each of={props.series.map((_, i) => i)}>
            {(i) => {
              const entry = () => { hidden(); return readout()?.values[i()]; };
              const shown = () => { hidden(); return engine.series[i()]?.show ?? true; };
              const color = () => props.series[i()]?.color ?? theme().palette[i() % theme().palette.length];
              return (
                <View
                  role="button" testID={tid(props.testID, `legend-${i()}`)} accessibilityState={{ selected: shown() }}
                  accessibilityLabel={`${props.series[i()]?.label}${props.series[i()]?.axis === "right" ? " (right axis)" : ""}: ${entry()?.text ?? "no value"}`}
                  onPress={() => { engine.toggle(i()); hidden.update((n) => n + 1); refreshReadout(); sched.invalidatePlot(); }}
                  style={{ flexDirection: "row", alignItems: "center", gap: 6, opacity: shown() ? 1 : 0.45 }}
                >
                  <View style={{ width: 10, height: 3, borderRadius: 1.5, backgroundColor: color() }} />
                  <Text class="text-xs text-muted-foreground">{props.series[i()]?.label}</Text>
                  <Text class="text-xs text-foreground" style={{ fontVariant: ["tabular-nums"] }}>{entry()?.text ?? "–"}</Text>
                </View>
              );
            }}
          </Each>
        </View>
      ) : null}
    </View>
  );
}
