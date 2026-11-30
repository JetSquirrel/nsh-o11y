/**
 * `<TraceWaterfall>`: one trace as a waterfall. Each span is a row: its name indented under its parent,
 * and a bar from its start for its duration, colored by service; errors have a red edge inside their bar and the
 * critical path underlined. Drawn on two canvases (rows, and the hover and tooltip over them), only the
 * rows in view, so traces of tens of thousands of spans scroll smoothly.
 *
 * Press a row to select it, its triangle to fold its children. Drag across the timeline to zoom to a
 * range, Ctrl/⌘ + scroll to zoom, scroll to move through the rows, Shift + scroll to pan, double-click to
 * zoom back out. Keys: ↑/↓ select, ←/→ fold and unfold, 0 zooms out, Escape clears the selection.
 */
import {
  Canvas,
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
  type WheelEvent,
} from "nsh";
import { fontOf, measureCached, type Ctx2D } from "./render";
import { formatValue } from "./scale";
import { TraceModel, type Span } from "./traces";
import type { ChartColors, ChartTheme } from "./types";
import { PATH, asCtx2D, createDoubleTap, createInputMode, useFrameScheduler, useTheme } from "./ui-utils";
import { renderWaterfall, renderWaterfallOverlay, WaterfallEngine } from "./waterfall";

export interface TraceWaterfallProps {
  /** The trace's spans, or a `TraceModel` made from them. */
  spans: readonly Span[] | TraceModel;
  /** Row height in points. Default 22. */
  rowHeight?: number;
  /** The name column's width in points. Default 280 (at most 45% of the view). */
  labelWidth?: number;
  /** An overview of the whole trace above the time axis: drag across it to zoom, tap to move there. Default true. */
  minimap?: boolean;
  /** Underline the critical path. Default true. */
  criticalPath?: boolean;
  /** Span ids folded at first. */
  collapsed?: string[];
  /** The selected span (controlled), by id. */
  selected?: string | null;
  colors?: ChartColors;
  fontFamily?: string;
  fontSize?: number;
  /** A span was selected, or the selection cleared (null). */
  onSelect?: (span: Span | null) => void;
  style?: ViewStyle;
  class?: string;
  testID?: string;
  accessibilityLabel?: string;
}

const KEYS = ["up", "down", "left", "right", "0", "escape", "enter", "space"] as const;

export function TraceWaterfall(props: TraceWaterfallProps) {
  const e = new WaterfallEngine();
  const { plotFrame, overlayFrame, invalidatePlot: redraw, invalidateOverlay: redrawOverlay } = useFrameScheduler();
  const collapsed = signal<ReadonlySet<string>>(new Set(props.collapsed ?? []));
  const localSelectedId = signal<string | null>(null);
  const activeSelectedId = () => (props.selected !== undefined ? props.selected : localSelectedId());
  let gesture: { origin: number; originY: number; startX: number; startY: number; mode: "pending" | "select" | "pan" | "scroll" | "mini"; last: number; lastY: number } | null = null;
  const doubleTap = createDoubleTap();
  const inputMode = createInputMode();
  // The plot canvas: a press gives it the keyboard, as Tab would.
  let plotRef: ViewRef | undefined;
  // The selection (or the trace) changed since the rows were last laid out: scroll it into view then.
  let revealPending = false;
  let hasModel = false;
  let lastPalette: readonly string[] | undefined;

  const theme = useTheme(props);
  const model = computed<TraceModel>(() => {
    const s = props.spans;
    return s instanceof TraceModel ? s : untracked(() => new TraceModel(s));
  });
  const rows = computed(() => model().rows(collapsed()));

  // A new trace: zoomed out, at the top, collapsed set reset, selection revealed once laid out.
  effect(() => {
    const m = model();
    untracked(() => {
      e.zoomed = false;
      lastPalette = theme().palette;
      e.setModel(m, lastPalette);
      e.scrollY = 0;
      if (hasModel) collapsed.set(new Set(props.collapsed ?? []));
      hasModel = true;
      revealPending = true;
      redraw();
    });
  });

  // A new palette (light and dark, or `colors`): only the services' colors change, the view stays.
  effect(() => {
    const palette = theme().palette;
    if (palette === lastPalette) return;
    lastPalette = palette;
    untracked(() => {
      e.setPalette(palette);
      redraw();
    });
  });

  // Unfold ancestors whenever the active selection (controlled or uncontrolled) changes.
  effect(() => {
    const id = activeSelectedId();
    const m = model();
    untracked(() => {
      if (id) {
        const span = m.span(id);
        const open = new Set(collapsed());
        let changed = false;
        for (let p = span ? m.parent(span) : undefined; p; p = m.parent(p)) {
          if (open.delete(p.spanId)) changed = true;
        }
        revealPending = true;
        if (changed) {
          collapsed.set(open);
          return;
        }
      }
      const r = rows();
      e.selected = id ? r.findIndex((row) => row.span.spanId === id) : -1;
      if (e.selected >= 0 && revealPending) e.reveal(e.selected);
      revealPending = false;
      redraw();
    });
  });

  effect(() => {
    const r = rows();
    untracked(() => {
      e.setRows(r);
      const id = activeSelectedId();
      e.selected = id ? r.findIndex((row) => row.span.spanId === id) : -1;
      // Scroll to the selection only when it or the trace is new: folding a span keeps the view where it is.
      if (revealPending && e.selected >= 0) e.reveal(e.selected);
      revealPending = false;
      redraw();
    });
  });

  effect(() => {
    e.options = {
      rowHeight: props.rowHeight ?? 22,
      labelWidth: props.labelWidth ?? 280,
      criticalPath: props.criticalPath ?? true,
      minimap: props.minimap ?? true,
    };
    untracked(redraw);
  });

  function requestSelect(id: string | null) {
    if (props.selected === undefined) localSelectedId.set(id);
    props.onSelect?.(id ? untracked(model).span(id) ?? null : null);
  }

  const toggle = (i: number) => {
    const row = e.rows[i];
    if (!row || !row.children) return;
    const next = new Set(collapsed());
    if (next.has(row.span.spanId)) next.delete(row.span.spanId);
    else next.add(row.span.spanId);
    collapsed.set(next);
  };

  // ---- Input

  const onGrant = (ev: GestureResponderEvent) => {
    plotRef?.focus();
    gesture = {
      origin: ev.pageX - ev.locationX,
      originY: ev.pageY - ev.locationY,
      startX: ev.locationX,
      startY: ev.locationY,
      mode: "pending",
      last: ev.locationX,
      lastY: ev.locationY,
    };
    return true;
  };
  const onMove = (ev: GestureResponderEvent) => {
    const g = gesture;
    if (!g) return;
    const x = ev.pageX - g.origin;
    const y = ev.pageY - g.originY;
    if (g.mode === "pending" && (Math.abs(x - g.startX) > 4 || Math.abs(y - g.startY) > 4)) {
      const touch = inputMode.isTouch(ev);
      // On the overview, any drag (mouse or finger) brushes a range to zoom to.
      if (e.inMinimap(g.startX, g.startY)) g.mode = "mini";
      else if (touch) g.mode = Math.abs(y - g.startY) > Math.abs(x - g.startX) ? "scroll" : "pan";
      else if (!e.inTimeline(g.startX, g.startY)) g.mode = "scroll";
      else g.mode = ev.modifiers?.shift ? "pan" : "select";
    }
    if (g.mode === "mini") {
      e.miniSelection = { from: g.startX, to: x };
      redrawOverlay();
    } else if (g.mode === "select") {
      e.selection = { from: g.startX, to: x };
      redrawOverlay();
    } else if (g.mode === "pan") {
      e.panBy(x - g.last);
      redraw();
    } else if (g.mode === "scroll") {
      e.scrollBy(g.lastY - y);
      redraw();
    }
    g.last = x;
    g.lastY = y;
  };
  const onRelease = (ev: GestureResponderEvent) => {
    const g = gesture;
    gesture = null;
    if (!g) return;
    if (g.mode === "select" || g.mode === "mini") {
      const r = g.mode === "mini" ? e.endMiniSelection() : e.endSelection();
      if (r) {
        e.setView(r[0], r[1]);
        redraw();
      } else redrawOverlay();
      return;
    }
    if (g.mode !== "pending") return;
    const x = ev.pageX - g.origin;
    const y = ev.pageY - g.originY;
    const twice = doubleTap.tap(x, y);
    // A tap on the overview moves the range in view there; two nearby zoom back out.
    if (e.inMinimap(x, y)) {
      if (twice) e.reset();
      else if (e.zoomed) e.centerAt(x);
      redraw();
      return;
    }
    if (twice && e.inTimeline(x, y)) {
      e.reset();
      redraw();
      return;
    }
    const i = e.rowAt(y);
    if (i < 0) return;
    const t = e.toggleAt(i);
    if (t && x >= t[0] && x <= t[1]) toggle(i);
    else requestSelect(e.rows[i].span.spanId === untracked(activeSelectedId) ? null : e.rows[i].span.spanId);
  };
  const onTerminate = () => {
    gesture = null;
    e.selection = null;
    e.miniSelection = null;
    redrawOverlay();
  };

  const onWheel = (ev: WheelEvent) => {
    const m = ev.modifiers;
    const lines = ev.deltaMode === "lines";
    const dy = lines ? ev.delta.y * 40 : ev.delta.y;
    const dx = lines ? ev.delta.x * 40 : ev.delta.x;
    if (m.control || m.platform) e.zoomAt(Math.exp(-(lines ? ev.delta.y * 0.15 : ev.delta.y * 0.01)), ev.position.x);
    else if (m.shift) e.panBy(-(dx || dy));
    else if (Math.abs(dx) > Math.abs(dy)) e.panBy(-dx);
    else e.scrollBy(dy);
    e.hover = e.rowAt(ev.position.y);
    redraw();
  };

  const onMouseMove = (ev: MouseEvent) => {
    inputMode.onMouse();
    if (gesture) return;
    const prev = e.hover;
    e.pointer = { x: ev.position.x, y: ev.position.y };
    e.hover = e.rowAt(ev.position.y);
    if (e.hover >= 0 || prev >= 0) redrawOverlay();
  };
  const onMouseLeave = () => {
    if (gesture || e.hover < 0) return;
    e.hover = -1;
    redrawOverlay();
  };

  const onKeyDown = (ev: KeyEvent) => {
    const i = e.selected;
    const r = e.rows;
    switch (ev.key) {
      case "ArrowDown":
      case "ArrowUp": {
        const n = Math.max(0, Math.min(r.length - 1, i < 0 ? 0 : i + (ev.key === "ArrowDown" ? 1 : -1)));
        if (r[n]) requestSelect(r[n].span.spanId);
        return;
      }
      case "ArrowRight":
        if (i >= 0 && r[i].collapsed) toggle(i);
        else if (i >= 0 && r[i].children && r[i + 1]) requestSelect(r[i + 1].span.spanId);
        return;
      case "ArrowLeft":
        if (i >= 0 && r[i].children && !r[i].collapsed) toggle(i);
        else if (i >= 0) {
          const p = untracked(model).parent(r[i].span);
          if (p) requestSelect(p.spanId);
        }
        return;
      case "Enter":
      case " ":
        if (i >= 0) toggle(i);
        return;
      case "0":
        e.reset();
        redraw();
        return;
      case "Escape":
        requestSelect(null);
        return;
    }
  };

  const label = () => {
    const m = model();
    const base = props.accessibilityLabel ?? "Trace waterfall";
    const id = activeSelectedId();
    const sel = id ? m.span(id) : undefined;
    const head = `${base}: ${m.spans.length} spans across ${m.services.length} services, ${formatValue(m.duration, "ms")}`;
    return sel ? `${head}. Selected: ${sel.name}, ${sel.service}, ${formatValue(sel.duration, "ms")}${sel.status === "error" ? ", error" : ""}` : head;
  };

  const prepare = (cx: Ctx2D, width: number, height: number, t: ChartTheme) => {
    const font = fontOf(t);
    cx.font = font;
    e.measure = (s) => measureCached(cx, font, s);
    if (e.width !== width || e.height !== height) {
      const first = e.height === 0;
      e.setSize(width, height);
      // A selection made before the size was known scrolls into view now.
      if (first && e.selected >= 0) e.reveal(e.selected);
    }
  };

  cleanup(() => {
    gesture = null;
    plotRef = undefined;
  });

  return (
    <View style={{ position: "relative", minHeight: 80, ...props.style }} class={props.class} testID={props.testID}>
      <Canvas
        style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, pointerEvents: "none" }}
        draw={(cx, size) => {
          plotFrame();
          const t = theme();
          untracked(() => {
            const c = asCtx2D(cx);
            prepare(c, size.width, size.height, t);
            renderWaterfall(c, e, t, PATH);
          });
        }}
      />
      <Canvas
        style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0 }}
        testID={props.testID ? `${props.testID}-plot` : undefined}
        role="tree"
        accessibilityLabel={label()}
        accessibilityHint="Up and down select a span, left and right fold, 0 zooms out"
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
        onMouseMove={onMouseMove}
        onMouseLeave={onMouseLeave}
        draw={(cx, size) => {
          overlayFrame();
          const t = untracked(theme);
          const c = asCtx2D(cx);
          prepare(c, size.width, size.height, t);
          renderWaterfallOverlay(c, e, t);
        }}
      />
    </View>
  );
}
