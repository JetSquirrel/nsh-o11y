/** `<ServiceMap>`: service dependency graph laid out left-to-right with error rates, hover lighting, and keyboard nav. */
import { computed, effect, signal, untracked, type KeyEvent, type MouseEvent, type ViewStyle } from "nsh";
import type { Ctx2D } from "./render";
import { formatValue } from "./scale";
import { ServiceMapEngine, renderServiceMap, renderServiceMapOverlay, serviceGraph, type ServiceGraph } from "./servicegraph";
import type { Span, TraceModel } from "./traces";
import type { ChartTheme, CommonChartProps } from "./types";
import { DualCanvas, PATH, createInputMode, setupCtx, tid, useDragGesture, useFrameScheduler, useTheme } from "./ui-utils";

export interface ServiceMapProps extends CommonChartProps<ViewStyle> {
  traces: Iterable<readonly Span[] | TraceModel> | ServiceGraph; selected?: string | null;
  errorThreshold?: number; edgeLabels?: boolean; onSelectedChange?: (change: { selected: string | null }) => void;
}

const KEYS = ["up", "down", "left", "right", "home", "end", "escape"] as const;
const DIRS: Record<string, "right" | "left" | "up" | "down" | "first" | "last"> = { ArrowRight: "right", ArrowLeft: "left", ArrowUp: "up", ArrowDown: "down", Home: "first", End: "last" };
const isGraph = (t: ServiceMapProps["traces"]): t is ServiceGraph => Array.isArray((t as ServiceGraph).nodes) && Array.isArray((t as ServiceGraph).edges);

export function ServiceMap(props: ServiceMapProps) {
  const e = new ServiceMapEngine(), sched = useFrameScheduler(), theme = useTheme(props), inputMode = createInputMode(), selected = signal<string | null>(null);
  const graph = computed<ServiceGraph>(() => { const t = props.traces; return isGraph(t) ? t : untracked(() => serviceGraph(t)); });
  const select = (service: string | null, notify = true) => {
    const i = service ? e.indexOf(service) : -1, next = i >= 0 ? service : null, changed = next !== untracked(selected);
    selected.set(next); e.selected = i; sched.invalidatePlot();
    if (notify && changed) props.onSelectedChange?.({ selected: next });
  };
  effect(() => { const g = graph(); untracked(() => { e.setGraph(g, theme().palette); const s = selected(); e.selected = s ? e.indexOf(s) : -1; sched.invalidatePlot(); }); });
  effect(() => { const p = theme().palette; untracked(() => { e.setPalette(p); sched.invalidatePlot(); }); });
  effect(() => { e.options = { errorThreshold: props.errorThreshold ?? 0.01, edgeLabels: props.edgeLabels ?? true }; untracked(sched.invalidatePlot); });
  effect(() => { const s = props.selected; if (s !== undefined) untracked(() => select(s, false)); });

  const drag = useDragGesture({
    onTap(_g, x, y, ev) {
      const i = e.nodeAt(x, y);
      e.pinned = inputMode.isTouch(ev);
      if (i < 0) { e.pinned = false; select(null); } else { const s = e.graph.nodes[i].service; select(s === untracked(selected) && !e.pinned ? null : s); }
      sched.invalidateOverlay();
    },
  });
  const onMouseMove = (ev: MouseEvent) => {
    inputMode.onMouse();
    const { x, y } = ev.position;
    e.pointer = { x, y }; e.pinned = false;
    const n = e.nodeAt(x, y), edge = n < 0 ? e.edgeAt(x, y) : -1, lit = n !== e.hoverNode || edge !== e.hoverEdge;
    e.hoverNode = n; e.hoverEdge = edge;
    if (lit) sched.invalidatePlot(); else sched.invalidateOverlay();
  };
  const onKeyDown = (ev: KeyEvent) => {
    if (ev.key === "Escape") { e.pinned = false; select(null); sched.invalidateOverlay(); return; }
    const dir = DIRS[ev.key];
    if (dir) { const i = e.neighbor(dir); if (i >= 0) select(e.graph.nodes[i].service); }
  };
  const label = () => {
    const g = graph(), s = selected(), n = s ? g.nodes.find((x) => x.service === s) : undefined;
    const head = `${props.accessibilityLabel ?? "Service map"}: ${g.nodes.length} services, ${g.edges.length} calls between them, from ${g.traces} traces`;
    if (!n) return head;
    const rate = n.rate === n.rate ? `${formatValue(n.rate, "short")} requests a second` : `${n.requests} requests`;
    return `${head}. Selected: ${n.service}, ${rate}, p95 ${formatValue(n.p95, "ms")}${n.errors ? `, ${formatValue(n.errors / n.requests, "percentunit")} failed` : ""}`;
  };
  const prepare = (c: Ctx2D, w: number, h: number, t: ChartTheme) => { setupCtx(c, t, e); if (e.width !== w || e.height !== h) e.setSize(w, h); };

  return (
    <DualCanvas
      style={{ minHeight: 120, ...props.style }} class={props.class} testID={props.testID} plotTestID={tid(props.testID, "plot")}
      scheduler={sched} theme={theme} accessibilityLabel={label()}
      accessibilityHint="Arrow keys move between services, Home and End to the first and last, Escape clears"
      focusable captureKeys={KEYS} onKeyDown={onKeyDown} gesture={drag} onMouseMove={onMouseMove}
      onMouseLeave={() => { if (e.hoverNode >= 0 || e.hoverEdge >= 0) { e.hoverNode = -1; e.hoverEdge = -1; sched.invalidatePlot(); } }}
      drawPlot={(c, size, t) => untracked(() => { prepare(c, size.width, size.height, t); renderServiceMap(c, e, t, PATH); })}
      drawOverlay={(c, size, t) => { prepare(c, size.width, size.height, t); e.fontSize = t.fontSize; e.layout(); renderServiceMapOverlay(c, e, t); }}
    />
  );
}
