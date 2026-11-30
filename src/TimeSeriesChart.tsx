/**
 * `<TimeSeriesChart>`: an interactive time series chart on native canvases.
 *
 * Two canvases sit on top of each other. The lower one draws the grid, the axes and the series and only
 * runs again when the data, the viewport, the size or the theme change; the upper one draws the crosshair
 * and the zoom box and runs on every pointer move at the cost of a few calls. Series are decimated per
 * pixel column (M4) from a min/max pyramid, so a frame costs about the same at ten thousand points as at
 * ten million.
 *
 * Drag across the plot to zoom to a range, scroll or pinch to zoom, Shift + scroll (or a sideways swipe)
 * to pan, double-click to go back to following the data. With the keyboard: arrows move the cursor, plus
 * and minus zoom, Backspace goes back a zoom, 0 resets.
 */
import {
  Canvas,
  pixelRatio,
  Text,
  View,
  cleanup,
  computed,
  effect,
  signal,
  untracked,
  type GestureResponderEvent,
  type KeyEvent,
  type MouseEvent,
  type PinchEvent,
  type ViewRef,
  type ViewStyle,
  type WheelEvent,
} from "nsh";
import { ChartEngine } from "./chart";
import type { ChartController } from "./controller";
import { fontOf, measureCached, renderOverlay, renderPlot, type Ctx2D } from "./render";
import { formatTimeFull, type TimeZone, type Unit } from "./scale";
import { TimeSeries, type SeriesStore } from "./store";
import type { ChartSync } from "./sync";
import type { Annotation, AxisOptions, ChartColors, CursorInfo, SeriesOptions, Threshold } from "./types";
import { PATH, asCtx2D, createDoubleTap, createInputMode, useFrameScheduler, useTheme } from "./ui-utils";

/** Data as plain arrays: times (ms) and one array of values per series. */
export interface ArrayData {
  x: ArrayLike<number>;
  ys: ArrayLike<number>[];
}

export interface TimeSeriesChartProps {
  /** The samples: a store from `createTimeSeries` (appended to live) or plain arrays. */
  data: SeriesStore | ArrayData;
  /** How each series (each y column) is drawn and named. */
  series: SeriesOptions[];
  /** A title over the chart. */
  title?: string;
  /** The unit values are in: axis labels and the legend's readout. Default "short" (1.2k, 3.4M). */
  unit?: Unit;
  /** Fixed ends of the y range (null: auto). */
  yMin?: number | null;
  yMax?: number | null;
  /** Ends the auto-scaled y range always includes: 0 for rates and counts. */
  softMin?: number;
  softMax?: number;
  /** The second y axis, on the right, for the series with `axis: "right"`: its unit and range, as
   * `unit`, `yMin`, `yMax`, `softMin` and `softMax` are for the left one. It shows when a series is on it. */
  y2?: AxisOptions;
  /** Live: show the last `window` ms of data, following it as samples come in. Default: all of it. */
  window?: number;
  /** Horizontal lines: SLOs, alert thresholds. */
  thresholds?: Threshold[];
  /** Moments and spans marked on the time axis: deploys, incidents. */
  annotations?: Annotation[];
  /** Times on the axis in local time or UTC. Default "local". */
  timeZone?: TimeZone;
  /** The legend under the plot, with each series' value at the cursor (or its last). Default true. */
  legend?: boolean;
  /** What dragging across the plot does with a mouse: draw a box to zoom to (the default) or pan. Shift
   * pans either way; fingers always pan. */
  dragMode?: "zoom" | "pan";
  /** Links charts: a shared crosshair and zoom (`createChartSync()`). */
  sync?: ChartSync;
  /** An imperative handle: zoom, reset, export (`createChartController()`). */
  controller?: ChartController;
  colors?: ChartColors;
  /** Default "system-ui". */
  fontFamily?: string;
  /** Axis text size in points. Default 11. */
  fontSize?: number;
  /** The cursor moved to a sample, or off the chart (null). */
  onCursor?: (info: CursorInfo | null) => void;
  /** The user zoomed or panned (a range), or went back to following the data (null). */
  onRangeChange?: (range: [number, number] | null) => void;
  style?: ViewStyle;
  class?: string;
  testID?: string;
  /** What screen readers call the chart. Default: the title, or "Time series chart". */
  accessibilityLabel?: string;
}

const KEYS = ["left", "right", "shift+left", "shift+right", "plus", "shift+plus", "minus", "0", "escape", "backspace"] as const;

function isStore(d: SeriesStore | ArrayData): d is SeriesStore {
  return typeof (d as SeriesStore).trace === "function";
}

export function TimeSeriesChart(props: TimeSeriesChartProps) {
  const engine = new ChartEngine();
  let activeSyncId = 0;
  let lastRange = "";
  let lastFollow = true;
  let disposed = false;
  let reportPending = false;
  let readoutDirty = false;
  // The plot canvas: a press gives it the keyboard, as Tab would.
  let plotRef: ViewRef | undefined;
  const inputMode = createInputMode();
  const doubleTap = createDoubleTap();
  let gesture: { mode: "pending" | "select" | "pan" | "pinch"; origin: number; originY: number; start: number; last: number; distance: number } | null = null;

  // What the legend shows: the cursor's sample, or the last one.
  const readout = signal<CursorInfo | null>(null, { equals: () => false });
  const hidden = signal(0);
  /** The axis steps the legend's values were written with. */
  let readoutSteps: [number, number] = [NaN, NaN];

  const theme = useTheme(props);

  const { plotFrame, overlayFrame, invalidatePlot: invalidate, invalidateOverlay } = useFrameScheduler(() => {
    if (readoutDirty) {
      readoutDirty = false;
      if (engine.cursorIndex < 0) readout.set(engine.infoAt(-1));
    }
  });

  const refreshReadout = () => {
    readoutDirty = false;
    readout.set(engine.cursorInfo() ?? engine.infoAt(-1));
  };

  /** After a zoom or pan: tell the sync, the controller and the app. */
  const viewChanged = () => {
    const range: [number, number] | null = engine.follow ? null : [engine.x0, engine.x1];
    const key = range ? `${range[0]}|${range[1]}` : "follow";
    if (key === lastRange) return;
    lastRange = key;
    if (props.sync) props.sync._setRange(range, activeSyncId);
    props.onRangeChange?.(range);
  };

  const report = () => {
    const c = props.controller;
    if (c) {
      c._report({ range: [engine.x0, engine.x1] });
      if (engine.follow !== lastFollow) c._report({ follow: engine.follow });
    }
    lastFollow = engine.follow;
  };

  /** Defers controller signal updates out of synchronous `<Canvas draw>` execution. */
  const scheduleReport = () => {
    if (reportPending || !props.controller) return;
    reportPending = true;
    Promise.resolve().then(() => {
      reportPending = false;
      if (!disposed) report();
    });
  };

  const cursorChanged = () => {
    const info = engine.cursorInfo();
    readoutDirty = false;
    readout.set(info ?? engine.infoAt(-1));
    props.controller?._report({ cursor: info });
    props.onCursor?.(info);
  };

  // ---- Props into the engine

  const store = computed<SeriesStore>(() => {
    const d = props.data;
    if (isStore(d)) return d;
    return untracked(() => TimeSeries.from(d.x, d.ys));
  });

  effect(() => {
    const st = store();
    untracked(() => {
      engine.setStore(st);
      refreshReadout();
      invalidate();
    });
    const off = st.subscribe(() => {
      // Coalesce live legend/a11y updates with the RAF draw loop.
      if (engine.cursorIndex < 0) readoutDirty = true;
      invalidate();
    });
    cleanup(off);
  });

  effect(() => {
    const series = props.series;
    const palette = theme().palette;
    untracked(() => {
      engine.setSeries(series, palette);
      hidden.update((n) => n + 1);
      refreshReadout();
      invalidate();
    });
  });

  effect(() => {
    engine.setOptions({
      unit: props.unit ?? "short",
      y2: props.y2 ?? {},
      yMin: props.yMin ?? null,
      yMax: props.yMax ?? null,
      softMin: props.softMin,
      softMax: props.softMax,
      window: props.window ?? 0,
      timeZone: props.timeZone ?? "local",
      thresholds: props.thresholds ?? [],
      annotations: props.annotations ?? [],
      fontSize: props.fontSize ?? 11,
    });
    untracked(() => {
      refreshReadout();
      invalidate();
    });
  });

  effect(() => {
    const c = props.controller;
    if (!c) return;
    lastFollow = !engine.follow;
    c._attach(engine, () => {
      invalidate();
      untracked(viewChanged);
      untracked(() => {
        hidden.update((n) => n + 1);
        refreshReadout();
      });
    }, () => untracked(theme));
    cleanup(() => c._detach(engine));
  });

  // Linked charts: follow the others' cursor and zoom.
  effect(() => {
    const sync = props.sync;
    if (!sync) return;
    const id = sync._join();
    activeSyncId = id;
    effect(() => {
      const c = sync._cursor();
      if (c.from === id) return;
      untracked(() => {
        if (engine.setCursorTime(c.time)) cursorChanged();
        invalidateOverlay();
      });
    });
    effect(() => {
      const r = sync._range();
      if (r.from === id) return;
      untracked(() => {
        if (r.range) engine.setXRange(r.range[0], r.range[1], false);
        else engine.reset();
        lastRange = r.range ? `${r.range[0]}|${r.range[1]}` : "follow";
        invalidate();
      });
    });
    cleanup(() => {
      if (sync._cursor().from === id) sync._setCursor(null, id);
      if (activeSyncId === id) activeSyncId = 0;
    });
  });

  cleanup(() => {
    disposed = true;
    plotRef = undefined;
  });

  // ---- Input

  const setCursor = (px: number | null) => {
    const changed = engine.setCursor(px);
    if (changed) {
      cursorChanged();
      const st = engine.store;
      props.sync?._setCursor(engine.cursorIndex >= 0 && st ? st.x(engine.cursorIndex) : null, activeSyncId);
    }
    if (changed || engine.selection) invalidateOverlay();
  };

  const onGrant = (e: GestureResponderEvent) => {
    plotRef?.focus();
    const origin = e.pageX - e.locationX;
    const originY = e.pageY - e.locationY;
    gesture = { mode: "pending", origin, originY, start: e.locationX, last: e.locationX, distance: 0 };
    if (e.touches.length >= 2) startPinch(e);
    return true;
  };

  const startPinch = (e: GestureResponderEvent) => {
    if (!gesture) return;
    gesture.mode = "pinch";
    engine.selection = null;
    gesture.distance = Math.max(1, Math.abs(e.touches[1].pageX - e.touches[0].pageX));
    gesture.last = (e.touches[0].pageX + e.touches[1].pageX) / 2 - gesture.origin;
  };

  const onMove = (e: GestureResponderEvent) => {
    const g = gesture;
    if (!g) return;
    if (e.touches.length >= 2) {
      if (g.mode !== "pinch") startPinch(e);
      const d = Math.max(1, Math.abs(e.touches[1].pageX - e.touches[0].pageX));
      const center = (e.touches[0].pageX + e.touches[1].pageX) / 2 - g.origin;
      engine.panBy(center - g.last);
      engine.zoomAt(d / g.distance, center);
      g.distance = d;
      g.last = center;
      if (engine.cursorPx !== null) setCursor(engine.cursorPx);
      invalidate();
      viewChanged();
      return;
    }
    const x = e.pageX - g.origin;
    if (g.mode === "pending" && Math.abs(x - g.start) > 4) {
      // A mouse drags a zoom box (or pans with dragMode "pan", or Shift held); a finger pans.
      const touch = inputMode.isTouch(e);
      const pan = touch || (props.dragMode ?? "zoom") === "pan" || !!e.modifiers?.shift;
      g.mode = pan ? "pan" : "select";
      if (g.mode === "select") engine.beginSelection(g.start);
    }
    if (g.mode === "select") {
      engine.moveSelection(x);
      setCursor(x);
      invalidateOverlay();
    } else if (g.mode === "pan") {
      engine.panBy(x - g.last);
      if (engine.cursorPx !== null) setCursor(engine.cursorPx);
      invalidate();
      viewChanged();
    }
    g.last = x;
  };

  const onRelease = (e: GestureResponderEvent) => {
    const g = gesture;
    gesture = null;
    if (!g) return;
    if (g.mode === "select") {
      if (engine.endSelection()) {
        invalidate();
        viewChanged();
      } else invalidateOverlay();
      return;
    }
    if (g.mode !== "pending") return;
    const x = e.pageX - g.origin;
    const y = e.pageY - g.originY;
    // A tap: put the cursor there (touch has no hover); two quick nearby ones go back to following.
    if (doubleTap.tap(x, y)) {
      engine.reset();
      invalidate();
      viewChanged();
      return;
    }
    setCursor(x);
  };

  const onTerminate = () => {
    gesture = null;
    engine.selection = null;
    invalidateOverlay();
  };

  const onWheel = (e: WheelEvent) => {
    const m = e.modifiers;
    const x = e.position.x;
    if (e.deltaMode === "lines") {
      if (m.shift) engine.panBy(-e.delta.y * 40);
      else engine.zoomAt(Math.exp(-Math.max(-3, Math.min(3, e.delta.y)) * 0.15), x);
    } else if (m.control || m.platform) {
      engine.zoomAt(Math.exp(-e.delta.y * 0.01), x);
    } else if (m.shift || Math.abs(e.delta.x) > Math.abs(e.delta.y)) {
      engine.panBy(-(Math.abs(e.delta.x) > Math.abs(e.delta.y) ? e.delta.x : e.delta.y));
    } else {
      engine.zoomAt(Math.exp(-e.delta.y * 0.004), x);
    }
    setCursor(engine.inPlot(x, e.position.y) ? x : null);
    invalidate();
    viewChanged();
  };

  const onPinch = (e: PinchEvent) => {
    engine.zoomAt(1 + e.delta, e.position.x);
    if (engine.cursorPx !== null) setCursor(engine.cursorPx);
    invalidate();
    viewChanged();
  };

  const onMouseMove = (e: MouseEvent) => {
    inputMode.onMouse();
    if (gesture) return;
    setCursor(engine.inPlot(e.position.x, e.position.y) ? e.position.x : null);
  };

  const onMouseLeave = () => {
    if (gesture) return;
    setCursor(null);
  };

  const onKeyDown = (e: KeyEvent) => {
    const fast = !!e.modifiers?.shift;
    switch (e.key) {
      case "ArrowLeft":
      case "ArrowRight": {
        engine.stepCursor((e.key === "ArrowLeft" ? -1 : 1) * (fast ? 10 : 1));
        cursorChanged();
        const st = engine.store;
        props.sync?._setCursor(engine.cursorIndex >= 0 && st ? st.x(engine.cursorIndex) : null, activeSyncId);
        invalidate();
        viewChanged();
        return;
      }
      case "+":
      case "=":
        engine.zoomAt(1.5, engine.cursorPx ?? engine.plot.left + engine.plot.width / 2);
        break;
      case "-":
        engine.zoomAt(1 / 1.5, engine.cursorPx ?? engine.plot.left + engine.plot.width / 2);
        break;
      case "Backspace":
        engine.back();
        break;
      case "0":
        engine.reset();
        break;
      case "Escape":
        setCursor(null);
        return;
      default:
        return;
    }
    invalidate();
    viewChanged();
  };

  // ---- Drawing

  /** Brings the engine up to date for the canvas `cx` draws on. */
  const prepare = (cx: Ctx2D, width: number, height: number) => {
    const t = untracked(theme);
    const font = fontOf(t);
    cx.font = font;
    engine.measure = (text) => measureCached(cx, font, text);
    engine.setSize(width, height);
    engine.update();
    return t;
  };

  const label = () => {
    const base = props.accessibilityLabel ?? props.title ?? "Time series chart";
    const r = readout();
    if (!r) return `${base}: no data`;
    const vals = r.values.filter((v) => v.show).map((v) => `${v.label} ${v.text}`).join(", ");
    return `${base}: ${formatTimeFull(r.time, engine.x1 - engine.x0, engine.options.timeZone)}, ${vals}`;
  };

  return (
    <View style={{ flexDirection: "column", ...props.style }} class={props.class} testID={props.testID}>
      {props.title ? (
        <Text class="text-sm font-medium text-foreground" style={{ marginBottom: 4 }}>
          {props.title}
        </Text>
      ) : null}
      <View style={{ flex: 1, position: "relative", minHeight: 60 }}>
        <Canvas
          style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, pointerEvents: "none" }}
          draw={(cx, size) => {
            plotFrame();
            theme();
            const c = asCtx2D(cx);
            const t = prepare(c, size.width, size.height);
            renderPlot(c, engine, t, PATH, pixelRatio());
            untracked(() => {
              // The legend's values are as precise as their axis's ticks, which the layout just worked out. Made
              // before it (and before the options, so in the default unit), they stayed wrong until new data came
              // in: data that does not change (a query's result) kept "1.28k" where "1.284k req/s" belongs.
              if (engine.yStep !== readoutSteps[0] || engine.y2Step !== readoutSteps[1]) {
                readoutSteps = [engine.yStep, engine.y2Step];
                readout.set(engine.cursorInfo() ?? engine.infoAt(-1));
              }
              scheduleReport();
            });
          }}
        />
        <Canvas
          style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0 }}
          testID={props.testID ? `${props.testID}-plot` : undefined}
          role="image"
          accessibilityLabel={label()}
          accessibilityHint="Arrow keys move the cursor, plus and minus zoom, Backspace goes back, 0 resets"
          focusable
          ref={(r) => (plotRef = r)}
          captureKeys={KEYS}
          onKeyDown={onKeyDown}
          onStartShouldSetResponder={() => true}
          onMoveShouldSetResponder={() => true}
          onResponderTerminationRequest={() => false}
          onResponderGrant={onGrant}
          onResponderMove={onMove}
          onResponderRelease={onRelease}
          onResponderTerminate={onTerminate}
          onWheel={onWheel}
          onPinch={onPinch}
          onMouseMove={onMouseMove}
          onMouseLeave={onMouseLeave}
          draw={(cx, size) => {
            overlayFrame();
            const t = untracked(theme);
            const c = asCtx2D(cx);
            if (engine.width !== size.width || engine.height !== size.height) prepare(c, size.width, size.height);
            renderOverlay(c, engine, t);
          }}
        />
      </View>
      {(props.legend ?? true) ? (
        <View role="list" accessibilityLabel="Legend" style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 14, rowGap: 4, marginTop: 6 }}>
          <Each of={props.series.map((_, i) => i)}>
            {(i) => {
              const entry = () => {
                hidden();
                return readout()?.values[i()];
              };
              const shown = () => {
                hidden();
                return engine.series[i()]?.show ?? true;
              };
              const color = () => props.series[i()]?.color ?? theme().palette[i() % theme().palette.length];
              return (
                <View
                  role="button"
                  testID={props.testID ? `${props.testID}-legend-${i()}` : undefined}
                  accessibilityState={{ selected: shown() }}
                  accessibilityLabel={`${props.series[i()]?.label}${props.series[i()]?.axis === "right" ? " (right axis)" : ""}: ${entry()?.text ?? "no value"}`}
                  onPress={() => {
                    engine.toggle(i());
                    hidden.update((n) => n + 1);
                    refreshReadout();
                    invalidate();
                  }}
                  style={{ flexDirection: "row", alignItems: "center", gap: 6, opacity: shown() ? 1 : 0.45 }}
                >
                  <View style={{ width: 10, height: 3, borderRadius: 1.5, backgroundColor: color() }} />
                  <Text class="text-xs text-muted-foreground">{props.series[i()]?.label}</Text>
                  <Text class="text-xs text-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                    {entry()?.text ?? "–"}
                  </Text>
                </View>
              );
            }}
          </Each>
        </View>
      ) : null}
    </View>
  );
}
