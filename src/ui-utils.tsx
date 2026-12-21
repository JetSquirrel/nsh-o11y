/** Shared UI core: theme resolution, RAF frame scheduler, gesture/wheel/input helpers, `useChartSync`, `<DualCanvas>`, `<SearchBox>`. */
import { Canvas, Path2D, Text, View, cleanup, colorScheme, computed, effect, signal, token, untracked, type Accessor, type GestureResponderEvent, type ViewRef, type ViewStyle, type WheelEvent } from "nsh";
import { Input } from "nsh/base";
import type { ChartSync } from "./controller";
import { PALETTE_DARK, PALETTE_LIGHT, parseHex, withAlpha } from "./palette";
import { fontOf, measureCached, type Ctx2D } from "./render";
import type { ChartColors, ChartTheme } from "./types";

export type ThemeMode = "light" | "dark";
export const PATH = (d: string) => new Path2D(d), DOUBLE_CLICK_MS = 350;
export const asCtx2D = (cx: unknown) => cx as Ctx2D;
export const tid = (id: string | undefined, suffix: string) => (id ? `${id}-${suffix}` : undefined);

export function resolveTheme(colors: ChartColors | undefined, fontFamily?: string, fontSize?: number): ChartTheme {
  const c = colors ?? {}, dark = colorScheme() === "dark", fg = token("foreground"), muted = token("muted-foreground");
  return {
    background: c.background ?? null, text: c.text ?? fg, muted: c.muted ?? muted,
    grid: c.grid ?? withAlpha(muted, dark ? 0.16 : 0.14), cursor: c.cursor ?? withAlpha(fg, 0.55),
    selection: c.selection ?? token("primary"), error: c.error ?? token("destructive"),
    surface: c.background ?? token("background"), palette: c.palette ?? (dark ? PALETTE_DARK : PALETTE_LIGHT),
    fontFamily: fontFamily ?? "system-ui", fontSize: fontSize ?? 11,
  };
}

export function luminance(color: string) {
  const p = parseHex(color); if (!p) return 0.5;
  const ch = (v: number) => { const n = v / 255; return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4); };
  return 0.2126 * ch(p.r) + 0.7152 * ch(p.g) + 0.0722 * ch(p.b);
}

export const isDark = (theme: ChartTheme) => luminance(theme.surface) < 0.4;
export const useTheme = (props: { colors?: ChartColors; fontFamily?: string; fontSize?: number }): Accessor<ChartTheme> =>
  computed<ChartTheme>(() => resolveTheme(props.colors, props.fontFamily, props.fontSize));
export function setupCtx(cx: Ctx2D, theme: ChartTheme, engine?: { measure: (text: string) => number }) {
  const font = fontOf(theme); cx.font = font; if (engine) engine.measure = (text) => measureCached(cx, font, text);
}
export function windowRange(ext: [number, number] | null, win?: number): [number, number] {
  if (!ext) { const now = Date.now(); return [now - (win ?? 300_000), now]; }
  return win ? [ext[1] - win, ext[1]] : ext;
}
export function toggleSet<T>(sig: { (): ReadonlySet<T>; set(v: ReadonlySet<T>): void }, item: T) {
  const next = new Set(sig()); if (next.has(item)) next.delete(item); else next.add(item); sig.set(next);
}

export function useFrameScheduler(onPlotFrame?: () => void) {
  const plotFrame = signal(0), overlayFrame = signal(0);
  let plotDirty = false, overlayDirty = false, raf: number | undefined;
  const loop = () => {
    raf = undefined; const doPlot = plotDirty, doOverlay = overlayDirty || doPlot; plotDirty = overlayDirty = false;
    if (doPlot) { onPlotFrame?.(); plotFrame.update((n) => n + 1); }
    if (doOverlay) overlayFrame.update((n) => n + 1);
  };
  const wake = () => { if (raf === undefined) raf = requestAnimationFrame(loop); };
  cleanup(() => { if (raf !== undefined) cancelAnimationFrame(raf); raf = undefined; });
  return { plotFrame, overlayFrame, invalidatePlot() { plotDirty = true; wake(); }, invalidateOverlay() { overlayDirty = true; wake(); } };
}
export type FrameScheduler = ReturnType<typeof useFrameScheduler>;

export function createDoubleTap(ms = DOUBLE_CLICK_MS, maxDist = 8) {
  let prev: { time: number; x: number; y: number } | null = null;
  return {
    tap(x: number, y: number) {
      const now = Date.now();
      if (prev && now - prev.time < ms && Math.hypot(x - prev.x, y - prev.y) <= maxDist) { prev = null; return true; }
      prev = { time: now, x, y }; return false;
    },
    reset() { prev = null; },
  };
}
export function createInputMode() {
  let hasMouse = false;
  return {
    onMouse() { hasMouse = true; },
    isTouch(ev?: GestureResponderEvent) {
      if (ev) {
        if (ev.touches.length >= 2) { hasMouse = false; return true; }
        const m = ev.modifiers; if (m && (m.shift || m.control || m.alt || m.platform)) { hasMouse = true; return false; }
      }
      return !hasMouse;
    },
  };
}
/**
 * A wheel's delta in points. A `"lines"` delta is in the platform's lines, which differ (about one a notch on
 * macOS and Linux, a third of one on Windows), so it scrolls `lineHeight` points a line: the view's row, as NSH's
 * own DataTable does (`delta.points(row_height)`). `rawY` keeps the platform's unit for zoom steps.
 */
export function wheelDelta(e: WheelEvent, lineHeight: number) {
  const lines = e.deltaMode === "lines", m = e.modifiers, k = lines ? lineHeight : 1;
  return { dx: e.delta.x * k, dy: e.delta.y * k, rawY: e.delta.y, lines, ctrl: !!(m.control || m.platform), shift: !!m.shift };
}

export function useChartSync(
  syncProp: () => ChartSync | undefined,
  handlers: { onCursor: (time: number | null) => void; onRange: (range: [number, number] | null) => void; onDetach?: () => void },
) {
  let activeId = 0;
  effect(() => {
    const sync = syncProp(); if (!sync) return;
    const id = (activeId = sync._join());
    effect(() => { const c = sync._cursor(); if (c.from !== id) untracked(() => handlers.onCursor(c.time)); });
    effect(() => { const r = sync._range(); if (r.from !== id) untracked(() => handlers.onRange(r.range)); });
    cleanup(() => { if (sync._cursor().from === id) sync._setCursor(null, id); if (activeId === id) activeId = 0; handlers.onDetach?.(); });
  });
  return { setCursor: (t: number | null) => syncProp()?._setCursor(t, activeId), setRange: (r: [number, number] | null) => syncProp()?._setRange(r, activeId) };
}

export interface DragState<M extends string = string> {
  originX: number; originY: number; startX: number; startY: number; lastX: number; lastY: number; moved: boolean; mode: M; dist: number;
}
export function useDragGesture<M extends string = "pending">(opts: {
  onStart?: (g: DragState<M>, e: GestureResponderEvent) => void; onMove?: (g: DragState<M>, x: number, y: number, e: GestureResponderEvent) => void;
  onEnd?: (g: DragState<M>, x: number, y: number, e: GestureResponderEvent) => void; onTap?: (g: DragState<M>, x: number, y: number, e: GestureResponderEvent) => void;
  onCancel?: () => void;
}) {
  let state: DragState<M> | null = null;
  cleanup(() => { state = null; });
  return {
    active: () => state !== null,
    onGrant(e: GestureResponderEvent) {
      state = { originX: e.pageX - e.locationX, originY: e.pageY - e.locationY, startX: e.locationX, startY: e.locationY, lastX: e.locationX, lastY: e.locationY, moved: false, mode: "pending" as M, dist: 0 };
      opts.onStart?.(state, e); return true;
    },
    onMove: opts.onMove ? (e: GestureResponderEvent) => {
      const g = state; if (!g) return;
      const x = e.pageX - g.originX, y = e.pageY - g.originY;
      opts.onMove!(g, x, y, e); if (e.touches.length < 2) { g.lastX = x; g.lastY = y; }
    } : undefined,
    onRelease(e: GestureResponderEvent) {
      const g = state; state = null; if (!g) return;
      const x = e.pageX - g.originX, y = e.pageY - g.originY;
      if (g.moved) opts.onEnd?.(g, x, y, e); else opts.onTap?.(g, x, y, e);
    },
    onTerminate() { state = null; opts.onCancel?.(); },
  };
}
export type DragHandlers = ReturnType<typeof useDragGesture>;

type CanvasBaseProps = Parameters<typeof Canvas>[0];
export interface DualCanvasProps extends Pick<CanvasBaseProps, "role" | "accessibilityLabel" | "accessibilityHint" | "focusable" | "captureKeys" | "onKeyDown" | "onWheel" | "onPinch" | "onMouseMove" | "onMouseLeave"> {
  scheduler: FrameScheduler; theme: Accessor<ChartTheme>;
  drawPlot: (cx: Ctx2D, size: { width: number; height: number }, theme: ChartTheme) => void;
  drawOverlay: (cx: Ctx2D, size: { width: number; height: number }, theme: ChartTheme) => void;
  gesture?: DragHandlers; style?: ViewStyle; class?: string; testID?: string; plotTestID?: string;
}

const FILL: ViewStyle = { position: "absolute", left: 0, top: 0, right: 0, bottom: 0 };

export function DualCanvas(props: DualCanvasProps) {
  let ref: ViewRef | undefined; cleanup(() => { ref = undefined; });
  const g = props.gesture;
  return (
    <View style={{ position: "relative", ...props.style }} class={props.class} testID={props.testID}>
      <Canvas style={{ ...FILL, pointerEvents: "none" }} draw={(cx, size) => { props.scheduler.plotFrame(); props.drawPlot(asCtx2D(cx), size, props.theme()); }} />
      <Canvas
        style={FILL} testID={props.plotTestID} role={props.role ?? "image"}
        accessibilityLabel={props.accessibilityLabel} accessibilityHint={props.accessibilityHint}
        focusable={props.focusable} ref={(r) => (ref = r)} captureKeys={props.captureKeys} onKeyDown={props.onKeyDown}
        onStartShouldSetResponder={g ? () => true : undefined} onMoveShouldSetResponder={g?.onMove ? () => true : undefined}
        onResponderTerminationRequest={g?.onMove ? () => false : undefined}
        onResponderGrant={g ? (e) => { if (props.focusable) ref?.focus(); return g.onGrant(e); } : undefined}
        onResponderMove={g?.onMove} onResponderRelease={g?.onRelease} onResponderTerminate={g?.onTerminate}
        onWheel={props.onWheel} onPinch={props.onPinch} onMouseMove={props.onMouseMove} onMouseLeave={props.onMouseLeave}
        draw={(cx, size) => { props.scheduler.overlayFrame(); props.drawOverlay(asCtx2D(cx), size, untracked(props.theme)); }}
      />
    </View>
  );
}

export const SearchBox = (props: { value: string; placeholder: string; onChange: (value: string) => void; testID?: string; style?: ViewStyle }) => (
  <View style={props.style}>
    <Input value={props.value} placeholder={props.placeholder} testID={props.testID} onChange={(ev) => props.onChange(ev.value)}
      class="rounded-md border border-input bg-background px-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-ring" style={{ height: 30 }} />
  </View>
);
export const ChartTitle = (props: { title?: string; gap?: number }) =>
  props.title ? <Text class="text-sm font-medium text-foreground" style={props.gap ? { marginBottom: props.gap } : undefined}>{props.title}</Text> : null;
