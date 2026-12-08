/** `<Heatmap>`: distribution over time with percentile overlays, exemplars, and optional `ChartSync`. */
import { Text, View, cleanup, computed, effect, signal, untracked, type KeyEvent, type MouseEvent, type ViewStyle } from "nsh";
import type { ChartSync } from "./controller";
import { HeatmapEngine, HeatmapStore, PERCENTILE_COLORS, heatRamp, renderHeatmap, renderHeatmapOverlay, type Exemplar } from "./distribution";
import type { Ctx2D } from "./render";
import { formatValue, type TimeZone, type Unit } from "./scale";
import type { ChartTheme, CommonChartProps } from "./types";
import { ChartTitle, DualCanvas, PATH, isDark, setupCtx, tid, useChartSync, useDragGesture, useFrameScheduler, useTheme, windowRange } from "./ui-utils";

export interface HeatmapProps extends CommonChartProps<ViewStyle> {
  data: HeatmapStore; title?: string; unit?: Unit; window?: number; percentiles?: number[];
  ramp?: [string, string, string]; legend?: boolean; timeZone?: TimeZone; sync?: ChartSync;
  exemplars?: boolean; onExemplarClick?: (exemplar: Exemplar) => void;
}

const DEFAULT_PERCENTILES: readonly number[] = [0.5, 0.99];
const KEYS = ["left", "right", "enter", "space", "escape"] as const;
const stepIndex = (cur: number, len: number, step: number) => (cur < 0 ? (step > 0 ? 0 : len - 1) : Math.max(0, Math.min(len - 1, cur + step)));

export function Heatmap(props: HeatmapProps) {
  const e = new HeatmapEngine(), sched = useFrameScheduler(), range = signal<[number, number] | null>(null), theme = useTheme(props);
  const ramp = computed(() => heatRamp(isDark(theme()), props.ramp)), legendRamp = computed(() => ramp().filter((_, i) => i % 3 === 0));
  const qs = () => props.percentiles ?? DEFAULT_PERCENTILES;

  effect(() => { const st = props.data; untracked(() => { e.store = st; e.hover = null; e.hoverExemplar = null; sched.invalidatePlot(); }); cleanup(st.subscribe(sched.invalidatePlot)); });
  const sync = useChartSync(() => props.sync, {
    onCursor(t) { e.syncTime = t; sched.invalidateOverlay(); },
    onRange(r) { range.set(r); },
    onDetach() { e.syncTime = null; range.set(null); sched.invalidatePlot(); },
  });
  const viewRange = (): [number, number] => range() ?? windowRange(props.data.extent(), props.window);
  const applyProps = (c: Ctx2D, w: number, h: number, t: ChartTheme, r: string[], [x0, x1]: [number, number]) => {
    setupCtx(c, t, e); e.unit = props.unit ?? "ms"; e.timeZone = props.timeZone ?? "local"; e.fontSize = t.fontSize;
    e.percentiles = [...qs()]; e.ramp = r; e.showExemplars = props.exemplars ?? true; e.setSize(w, h); e.update(x0, x1);
  };
  const clearHover = () => { if (e.hoverExemplar || e.hover) { e.hoverExemplar = null; e.hover = null; sync.setCursor(null); sched.invalidateOverlay(); } };
  const onMouseMove = (ev: MouseEvent) => {
    const had = !!(e.hoverExemplar || e.hover);
    e.pointer = { x: ev.position.x, y: ev.position.y };
    e.hoverExemplar = e.exemplarAt(ev.position.x, ev.position.y);
    e.hover = e.hoverExemplar ? null : e.cellAt(ev.position.x, ev.position.y);
    const vc = e.hover ? e.cols[e.hover.col] : undefined;
    sync.setCursor(e.hoverExemplar ? e.hoverExemplar.time : vc ? vc.time + vc.span / 2 : null);
    if (e.hoverExemplar || e.hover || had) sched.invalidateOverlay();
  };
  const drag = useDragGesture({ onTap(g, x, y) { if (Math.abs(x - g.startX) + Math.abs(y - g.startY) <= 8) { const ex = e.exemplarAt(x, y, 10); if (ex) props.onExemplarClick?.(ex); } } });
  const onKeyDown = (ev: KeyEvent) => {
    if (ev.key === "Escape") { clearHover(); return; }
    if ((ev.key === "Enter" || ev.key === " ") && e.hoverExemplar) { props.onExemplarClick?.(e.hoverExemplar); return; }
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
    const step = ev.key === "ArrowRight" ? 1 : -1;
    if (e.showExemplars && e.shown.length > 0) {
      const sorted = e.shown.slice().sort((a, b) => a.time - b.time || a.value - b.value);
      const ex = sorted[stepIndex(e.hoverExemplar ? sorted.indexOf(e.hoverExemplar) : -1, sorted.length, step)];
      e.hoverExemplar = ex; e.hover = null; e.pointer = e.exemplarPoint(ex); sync.setCursor(ex.time); sched.invalidateOverlay();
    } else if (e.cols.length > 0 && e.store) {
      const col = stepIndex(e.hover ? e.hover.col : -1, e.cols.length, step), vc = e.cols[col];
      const med = e.store.quantileOf(vc.counts, vc.total, 0.5), bucket = med === med ? e.store.bucketOf(med) : Math.floor(e.store.buckets / 2);
      e.hoverExemplar = null; e.hover = { col, bucket };
      e.pointer = { x: e.toPx(vc.time + vc.span / 2), y: e.toPy(med === med ? med : e.store.edges[bucket]) };
      sync.setCursor(vc.time + vc.span / 2); sched.invalidateOverlay();
    }
  };
  const label = () => {
    sched.plotFrame();
    const s = props.data, base = props.accessibilityLabel ?? props.title ?? "Heatmap", last = s.length() - 1;
    return last < 0 ? `${base}: no data` : `${base}: ${qs().map((q) => `p${+(q * 100).toFixed(1)} ${formatValue(s.quantile(last, q), props.unit ?? "ms")}`).join(", ")} in the newest column`;
  };

  return (
    <View style={{ flexDirection: "column", ...props.style }} class={props.class} testID={props.testID}>
      <ChartTitle title={props.title} gap={4} />
      <DualCanvas
        style={{ flex: 1, minHeight: 60 }} plotTestID={tid(props.testID, "plot")} scheduler={sched} theme={theme}
        accessibilityLabel={label()} accessibilityHint="Left and right arrows step through exemplars or columns, Enter opens an exemplar, Escape clears"
        focusable captureKeys={KEYS} onKeyDown={onKeyDown} gesture={drag} onMouseMove={onMouseMove} onMouseLeave={clearHover}
        drawPlot={(c, size, t) => { const r = ramp(), vr = viewRange(); untracked(() => { applyProps(c, size.width, size.height, t, r, vr); renderHeatmap(c, e, t, PATH); }); }}
        drawOverlay={(c, size, t) => { if (e.width !== size.width || e.height !== size.height) applyProps(c, size.width, size.height, t, untracked(ramp), untracked(viewRange)); renderHeatmapOverlay(c, e, t); }}
      />
      {(props.legend ?? true) ? (
        <View class="flex-row flex-wrap items-center" style={{ columnGap: 12, rowGap: 4, marginTop: 6 }} testID={tid(props.testID, "legend")}>
          <View class="flex-row items-center" style={{ gap: 4 }}>
            <Text class="text-xs text-muted-foreground">fewer</Text>
            <View class="flex-row" style={{ borderRadius: 2, overflow: "hidden" }}><Each of={legendRamp()}>{(c) => <View style={{ width: 8, height: 8, backgroundColor: c() }} />}</Each></View>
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
