/**
 * `<Heatmap>`: a distribution over time (request latencies, say), one column per `step` of a `HeatmapStore`,
 * each cell colored by how many observations fell in it, with percentile lines over it. Where percentiles
 * say "p99 rose", the heatmap shows why: a second band of slow requests, or everything shifting up. Hover
 * a cell for its count and the column's percentiles. With `sync`, it shares the crosshair with the time
 * series charts and follows their zoom.
 */
import {
  Canvas,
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
  type ViewRef,
  type ViewStyle,
} from "nsh";
import { HeatmapEngine, HeatmapStore, PERCENTILE_COLORS, type Exemplar, heatRamp, renderHeatmap, renderHeatmapOverlay } from "./distribution";
import { fontOf, measureCached, type Ctx2D } from "./render";
import { formatValue, type TimeZone, type Unit } from "./scale";
import type { ChartSync } from "./sync";
import { isDark } from "./theme";
import type { ChartColors } from "./types";
import { PATH, asCtx2D, useFrameScheduler, useTheme } from "./ui-utils";

export interface HeatmapProps {
  data: HeatmapStore;
  title?: string;
  /** The unit values are in. Default "ms". */
  unit?: Unit;
  /** Live: the last `window` ms. Default: all the columns. */
  window?: number;
  /** Lines over the cells at these quantiles. Default [0.5, 0.99]; [] for none. */
  percentiles?: number[];
  /** The color ramp's three stops, faint to strong. */
  ramp?: [string, string, string];
  /** The ramp and percentile key under the plot. Default true. */
  legend?: boolean;
  timeZone?: TimeZone;
  /** Shares the crosshair with linked charts and follows their zoom. */
  sync?: ChartSync;
  /** Draw the store's exemplars. Default true. */
  exemplars?: boolean;
  /** An exemplar was pressed: open its trace. */
  onExemplarClick?: (exemplar: Exemplar) => void;
  colors?: ChartColors;
  fontFamily?: string;
  fontSize?: number;
  style?: ViewStyle;
  class?: string;
  testID?: string;
  accessibilityLabel?: string;
}

const DEFAULT_PERCENTILES: readonly number[] = [0.5, 0.99];
const KEYS = ["left", "right", "enter", "space", "escape"] as const;

export function Heatmap(props: HeatmapProps) {
  const e = new HeatmapEngine();
  const { plotFrame, overlayFrame, invalidatePlot, invalidateOverlay } = useFrameScheduler();
  const range = signal<[number, number] | null>(null);
  const theme = useTheme(props);
  const ramp = computed(() => heatRamp(isDark(theme()), props.ramp));
  const legendRamp = computed(() => ramp().filter((_, i) => i % 3 === 0));
  let activeSyncId = 0;
  let plotRef: ViewRef | undefined;

  effect(() => {
    const st = props.data;
    untracked(() => {
      e.store = st;
      e.hover = null;
      e.hoverExemplar = null;
      invalidatePlot();
    });
    const off = st.subscribe(invalidatePlot);
    cleanup(off);
  });

  effect(() => {
    const sync = props.sync;
    if (!sync) return;
    const id = sync._join();
    activeSyncId = id;
    effect(() => {
      const c = sync._cursor();
      if (c.from === id) return;
      untracked(() => {
        e.syncTime = c.time;
        invalidateOverlay();
      });
    });
    effect(() => {
      const r = sync._range();
      untracked(() => range.set(r.range));
    });
    cleanup(() => {
      if (sync._cursor().from === id) sync._setCursor(null, id);
      if (activeSyncId === id) activeSyncId = 0;
      e.syncTime = null;
      range.set(null);
      invalidatePlot();
    });
  });

  cleanup(() => {
    plotRef = undefined;
  });

  const viewRange = (): [number, number] => {
    const r = range();
    if (r) return r;
    const ext = props.data.extent();
    if (!ext) {
      const now = Date.now();
      return [now - (props.window ?? 300_000), now];
    }
    return props.window ? [ext[1] - props.window, ext[1]] : ext;
  };

  const qs = () => props.percentiles ?? DEFAULT_PERCENTILES;

  const prepare = (c: Ctx2D, width: number, height: number) => {
    const t = untracked(theme);
    const font = fontOf(t);
    c.font = font;
    e.measure = (s) => measureCached(c, font, s);
    e.unit = props.unit ?? "ms";
    e.timeZone = props.timeZone ?? "local";
    e.fontSize = t.fontSize;
    e.percentiles = [...qs()];
    e.ramp = untracked(ramp);
    e.showExemplars = props.exemplars ?? true;
    const [x0, x1] = untracked(viewRange);
    e.setSize(width, height);
    e.update(x0, x1);
    return t;
  };

  const onMouseMove = (ev: MouseEvent) => {
    const prevExemplar = e.hoverExemplar;
    const prevHover = e.hover;
    e.pointer = { x: ev.position.x, y: ev.position.y };
    e.hoverExemplar = e.exemplarAt(ev.position.x, ev.position.y);
    e.hover = e.hoverExemplar ? null : e.cellAt(ev.position.x, ev.position.y);
    const vc = e.hover ? e.cols[e.hover.col] : undefined;
    const cursorTime = e.hoverExemplar ? e.hoverExemplar.time : vc ? vc.time + vc.span / 2 : null;
    props.sync?._setCursor(cursorTime, activeSyncId);
    if (e.hoverExemplar || e.hover || prevExemplar || prevHover) invalidateOverlay();
  };

  // A tap (a click, or a finger) on an exemplar opens it.
  let tap: { origin: number; originY: number; x: number; y: number } | null = null;
  const onGrant = (ev: GestureResponderEvent) => {
    plotRef?.focus();
    tap = { origin: ev.pageX - ev.locationX, originY: ev.pageY - ev.locationY, x: ev.locationX, y: ev.locationY };
    return true;
  };
  const onRelease = (ev: GestureResponderEvent) => {
    const t = tap;
    tap = null;
    if (!t) return;
    const x = ev.pageX - t.origin;
    const y = ev.pageY - t.originY;
    if (Math.abs(x - t.x) + Math.abs(y - t.y) > 8) return;
    const ex = e.exemplarAt(x, y, 10);
    if (ex) props.onExemplarClick?.(ex);
  };
  const onMouseLeave = () => {
    if (!e.hoverExemplar && !e.hover) return;
    e.hoverExemplar = null;
    e.hover = null;
    props.sync?._setCursor(null, activeSyncId);
    invalidateOverlay();
  };

  const onKeyDown = (ev: KeyEvent) => {
    if (ev.key === "Escape") {
      if (!e.hoverExemplar && !e.hover) return;
      e.hoverExemplar = null;
      e.hover = null;
      props.sync?._setCursor(null, activeSyncId);
      invalidateOverlay();
      return;
    }
    if ((ev.key === "Enter" || ev.key === " ") && e.hoverExemplar) {
      props.onExemplarClick?.(e.hoverExemplar);
      return;
    }
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
    const step = ev.key === "ArrowRight" ? 1 : -1;
    // Step through visible exemplars when present, otherwise step across columns.
    if (e.showExemplars && e.shown.length > 0) {
      const sorted = e.shown.slice().sort((a, b) => a.time - b.time || a.value - b.value);
      const cur = e.hoverExemplar ? sorted.indexOf(e.hoverExemplar) : -1;
      const nextIdx = cur < 0 ? (step > 0 ? 0 : sorted.length - 1) : Math.max(0, Math.min(sorted.length - 1, cur + step));
      const ex = sorted[nextIdx];
      e.hoverExemplar = ex;
      e.hover = null;
      e.pointer = e.exemplarPoint(ex);
      props.sync?._setCursor(ex.time, activeSyncId);
      invalidateOverlay();
      return;
    }
    if (e.cols.length > 0 && e.store) {
      const cur = e.hover ? e.hover.col : -1;
      const nextCol = cur < 0 ? (step > 0 ? 0 : e.cols.length - 1) : Math.max(0, Math.min(e.cols.length - 1, cur + step));
      const vc = e.cols[nextCol];
      const med = e.store.quantileOf(vc.counts, vc.total, 0.5);
      const bucket = med === med ? e.store.bucketOf(med) : Math.floor(e.store.buckets / 2);
      e.hoverExemplar = null;
      e.hover = { col: nextCol, bucket };
      e.pointer = { x: e.toPx(vc.time + vc.span / 2), y: e.toPy(med === med ? med : e.store.edges[bucket]) };
      props.sync?._setCursor(vc.time + vc.span / 2, activeSyncId);
      invalidateOverlay();
    }
  };

  const label = () => {
    plotFrame();
    const s = props.data;
    const base = props.accessibilityLabel ?? props.title ?? "Heatmap";
    const last = s.length() - 1;
    if (last < 0) return `${base}: no data`;
    const unit = props.unit ?? "ms";
    return `${base}: ${qs().map((q) => `p${+(q * 100).toFixed(1)} ${formatValue(s.quantile(last, q), unit)}`).join(", ")} in the newest column`;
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
            const t = theme();
            const r = ramp();
            const c = asCtx2D(cx);
            const font = fontOf(t);
            c.font = font;
            e.measure = (s) => measureCached(c, font, s);
            e.unit = props.unit ?? "ms";
            e.timeZone = props.timeZone ?? "local";
            e.fontSize = t.fontSize;
            e.percentiles = [...qs()];
            e.ramp = r;
            e.showExemplars = props.exemplars ?? true;
            const [x0, x1] = viewRange();
            untracked(() => {
              e.setSize(size.width, size.height);
              e.update(x0, x1);
              renderHeatmap(c, e, t, PATH);
            });
          }}
        />
        <Canvas
          style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0 }}
          testID={props.testID ? `${props.testID}-plot` : undefined}
          role="image"
          accessibilityLabel={label()}
          accessibilityHint="Left and right arrows step through exemplars or columns, Enter opens an exemplar, Escape clears"
          focusable
          ref={(r) => (plotRef = r)}
          captureKeys={KEYS}
          onKeyDown={onKeyDown}
          onStartShouldSetResponder={() => true}
          onResponderGrant={onGrant}
          onResponderRelease={onRelease}
          onResponderTerminate={() => (tap = null)}
          onMouseMove={onMouseMove}
          onMouseLeave={onMouseLeave}
          draw={(cx, size) => {
            overlayFrame();
            const c = asCtx2D(cx);
            const t = e.width !== size.width || e.height !== size.height ? prepare(c, size.width, size.height) : untracked(theme);
            renderHeatmapOverlay(c, e, t);
          }}
        />
      </View>
      {(props.legend ?? true) ? (
        <View class="flex-row flex-wrap items-center" style={{ columnGap: 12, rowGap: 4, marginTop: 6 }} testID={props.testID ? `${props.testID}-legend` : undefined}>
          <View class="flex-row items-center" style={{ gap: 4 }}>
            <Text class="text-xs text-muted-foreground">fewer</Text>
            <View class="flex-row" style={{ borderRadius: 2, overflow: "hidden" }}>
              <Each of={legendRamp()}>
                {(c) => <View style={{ width: 8, height: 8, backgroundColor: c() }} />}
              </Each>
            </View>
            <Text class="text-xs text-muted-foreground">more</Text>
          </View>
          <Each of={[...qs()]}>
            {(q, i) => (
              <View class="flex-row items-center" style={{ gap: 6 }}>
                <View style={{ width: 10, height: 3, borderRadius: 1.5, backgroundColor: PERCENTILE_COLORS[i() % PERCENTILE_COLORS.length] }} />
                <Text class="text-xs text-muted-foreground">{`p${+(q() * 100).toFixed(1)}`}</Text>
              </View>
            )}
          </Each>
        </View>
      ) : null}
    </View>
  );
}
