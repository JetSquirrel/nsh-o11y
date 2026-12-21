/** `<TraceWaterfall>`: trace waterfall with virtualized rows, minimap brush, critical path, and span folding. */
import { computed, effect, signal, untracked, type KeyEvent, type MouseEvent, type ViewStyle, type WheelEvent } from "nsh";
import type { Ctx2D } from "./render";
import { formatValue } from "./scale";
import { TraceModel, type Span, type WaterfallRow } from "./traces";
import type { ChartTheme, CommonChartProps } from "./types";
import { DualCanvas, PATH, createDoubleTap, createInputMode, setupCtx, tid, toggleSet, useDragGesture, useFrameScheduler, useTheme, wheelDelta } from "./ui-utils";
import { WaterfallEngine, renderWaterfall, renderWaterfallOverlay } from "./waterfall";

export interface TraceWaterfallProps extends CommonChartProps<ViewStyle> {
  spans: readonly Span[] | TraceModel; rowHeight?: number; labelWidth?: number; minimap?: boolean;
  criticalPath?: boolean; collapsed?: string[]; selected?: string | null; onSelect?: (span: Span | null) => void;
}

const KEYS = ["up", "down", "left", "right", "0", "escape", "enter", "space"] as const;

export function TraceWaterfall(props: TraceWaterfallProps) {
  const e = new WaterfallEngine(), sched = useFrameScheduler(), theme = useTheme(props), doubleTap = createDoubleTap(), inputMode = createInputMode();
  const collapsed = signal<ReadonlySet<string>>(new Set(props.collapsed ?? [])), localSelectedId = signal<string | null>(null);
  const activeSelectedId = () => (props.selected !== undefined ? props.selected : localSelectedId());
  let revealPending = false, hasModel = false, lastPalette: readonly string[] | undefined;

  const model = computed<TraceModel>(() => { const s = props.spans; return s instanceof TraceModel ? s : untracked(() => new TraceModel(s)); });
  const rows = computed(() => model().rows(collapsed()));
  const syncSelection = (r: readonly WaterfallRow[], id: string | null) => {
    e.selected = id ? r.findIndex((row) => row.span.spanId === id) : -1;
    if (revealPending && e.selected >= 0) e.reveal(e.selected);
    revealPending = false; sched.invalidatePlot();
  };

  effect(() => {
    const m = model();
    untracked(() => {
      e.zoomed = false; lastPalette = theme().palette; e.setModel(m, lastPalette); e.scrollY = 0;
      if (hasModel) collapsed.set(new Set(props.collapsed ?? []));
      hasModel = true; revealPending = true; sched.invalidatePlot();
    });
  });
  effect(() => { const p = theme().palette; if (p !== lastPalette) { lastPalette = p; untracked(() => { e.setPalette(p); sched.invalidatePlot(); }); } });
  effect(() => {
    const id = activeSelectedId(), m = model();
    untracked(() => {
      if (id) {
        const span = m.span(id), open = new Set(collapsed());
        let changed = false;
        for (let p = span ? m.parent(span) : undefined; p; p = m.parent(p)) if (open.delete(p.spanId)) changed = true;
        revealPending = true;
        if (changed) { collapsed.set(open); return; }
      }
      syncSelection(rows(), id);
    });
  });
  effect(() => { const r = rows(); untracked(() => { e.setRows(r); syncSelection(r, activeSelectedId()); }); });
  effect(() => { e.options = { rowHeight: props.rowHeight ?? 22, labelWidth: props.labelWidth ?? 280, criticalPath: props.criticalPath ?? true, minimap: props.minimap ?? true }; untracked(sched.invalidatePlot); });

  const requestSelect = (id: string | null) => { if (props.selected === undefined) localSelectedId.set(id); props.onSelect?.(id ? untracked(model).span(id) ?? null : null); };
  const toggle = (i: number) => { const row = e.rows[i]; if (row && row.children) toggleSet(collapsed, row.span.spanId); };

  const drag = useDragGesture<"pending" | "select" | "pan" | "scroll" | "mini">({
    onMove(g, x, y, ev) {
      if (g.mode === "pending" && (Math.abs(x - g.startX) > 4 || Math.abs(y - g.startY) > 4)) {
        g.moved = true;
        if (e.inMinimap(g.startX, g.startY)) g.mode = "mini";
        else if (inputMode.isTouch(ev)) g.mode = Math.abs(y - g.startY) > Math.abs(x - g.startX) ? "scroll" : "pan";
        else if (!e.inTimeline(g.startX, g.startY)) g.mode = "scroll";
        else g.mode = ev.modifiers?.shift ? "pan" : "select";
      }
      if (g.mode === "mini") { e.miniSelection = { from: g.startX, to: x }; sched.invalidateOverlay(); }
      else if (g.mode === "select") { e.selection = { from: g.startX, to: x }; sched.invalidateOverlay(); }
      else if (g.mode === "pan") { e.panBy(x - g.lastX); sched.invalidatePlot(); }
      else if (g.mode === "scroll") { e.scrollBy(g.lastY - y); sched.invalidatePlot(); }
    },
    onEnd(g) {
      if (g.mode !== "select" && g.mode !== "mini") return;
      const r = g.mode === "mini" ? e.endMiniSelection() : e.endSelection();
      if (r) { e.setView(r[0], r[1]); sched.invalidatePlot(); } else sched.invalidateOverlay();
    },
    onTap(_g, x, y) {
      const twice = doubleTap.tap(x, y);
      if (e.inMinimap(x, y)) { if (twice) e.reset(); else if (e.zoomed) e.centerAt(x); sched.invalidatePlot(); return; }
      if (twice && e.inTimeline(x, y)) { e.reset(); sched.invalidatePlot(); return; }
      const i = e.rowAt(y);
      if (i < 0) return;
      const t = e.toggleAt(i);
      if (t && x >= t[0] && x <= t[1]) toggle(i);
      else requestSelect(e.rows[i].span.spanId === untracked(activeSelectedId) ? null : e.rows[i].span.spanId);
    },
    onCancel() { e.selection = null; e.miniSelection = null; sched.invalidateOverlay(); },
  });
  const onWheel = (ev: WheelEvent) => {
    const w = wheelDelta(ev, e.options.rowHeight);
    if (w.ctrl) e.zoomAt(Math.exp(-(w.lines ? w.rawY * 0.15 : w.rawY * 0.01)), ev.position.x);
    else if (w.shift) e.panBy(-(w.dx || w.dy));
    else if (Math.abs(w.dx) > Math.abs(w.dy)) e.panBy(-w.dx);
    else e.scrollBy(w.dy);
    e.hover = e.rowAt(ev.position.y); sched.invalidatePlot();
  };
  const onKeyDown = (ev: KeyEvent) => {
    const i = e.selected, r = e.rows;
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") { const n = Math.max(0, Math.min(r.length - 1, i < 0 ? 0 : i + (ev.key === "ArrowDown" ? 1 : -1))); if (r[n]) requestSelect(r[n].span.spanId); }
    else if (ev.key === "ArrowRight") { if (i >= 0 && r[i].collapsed) toggle(i); else if (i >= 0 && r[i].children && r[i + 1]) requestSelect(r[i + 1].span.spanId); }
    else if (ev.key === "ArrowLeft") { if (i >= 0 && r[i].children && !r[i].collapsed) toggle(i); else if (i >= 0) { const p = untracked(model).parent(r[i].span); if (p) requestSelect(p.spanId); } }
    else if (ev.key === "Enter" || ev.key === " ") { if (i >= 0) toggle(i); }
    else if (ev.key === "0") { e.reset(); sched.invalidatePlot(); }
    else if (ev.key === "Escape") requestSelect(null);
  };
  const label = () => {
    const m = model(), id = activeSelectedId(), sel = id ? m.span(id) : undefined;
    const head = `${props.accessibilityLabel ?? "Trace waterfall"}: ${m.spans.length} spans across ${m.services.length} services, ${formatValue(m.duration, "ms")}`;
    return sel ? `${head}. Selected: ${sel.name}, ${sel.service}, ${formatValue(sel.duration, "ms")}${sel.status === "error" ? ", error" : ""}` : head;
  };
  const prepare = (c: Ctx2D, w: number, h: number, t: ChartTheme) => { setupCtx(c, t, e); if (e.width !== w || e.height !== h) { const first = e.height === 0; e.setSize(w, h); if (first && e.selected >= 0) e.reveal(e.selected); } };

  return (
    <DualCanvas
      style={{ minHeight: 80, ...props.style }} class={props.class} testID={props.testID} plotTestID={tid(props.testID, "plot")}
      scheduler={sched} theme={theme} role="tree" accessibilityLabel={label()}
      accessibilityHint="Up and down select a span, left and right fold, 0 zooms out"
      focusable captureKeys={KEYS} onKeyDown={onKeyDown} gesture={drag} onWheel={onWheel}
      onMouseMove={(ev: MouseEvent) => { inputMode.onMouse(); if (!drag.active()) { const prev = e.hover; e.pointer = { x: ev.position.x, y: ev.position.y }; e.hover = e.rowAt(ev.position.y); if (e.hover >= 0 || prev >= 0) sched.invalidateOverlay(); } }}
      onMouseLeave={() => { if (!drag.active() && e.hover >= 0) { e.hover = -1; sched.invalidateOverlay(); } }}
      drawPlot={(c, size, t) => untracked(() => { prepare(c, size.width, size.height, t); renderWaterfall(c, e, t, PATH); })}
      drawOverlay={(c, size, t) => { prepare(c, size.width, size.height, t); renderWaterfallOverlay(c, e, t); }}
    />
  );
}
