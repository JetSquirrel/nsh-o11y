/** `<FlameGraph>` and `<SandwichView>`: profile flame/icicle graphs and caller/callee sandwich view. */
import { Text, View, computed, effect, signal, untracked, type KeyEvent, type MouseEvent, type ViewStyle, type WheelEvent } from "nsh";
import { diffColor, FlameEngine, renderFlame, renderFlameOverlay } from "./flame";
import { ancestry, diffProfiles, matchedValue, normalizeProfile, sandwichProfile, type ProfileNode, type ProfileTreeInput } from "./profile";
import { fontOf } from "./render";
import { formatValue, type Unit } from "./scale";
import type { CommonChartProps } from "./types";
import { DualCanvas, PATH, SearchBox, createDoubleTap, isDark, tid, useDragGesture, useFrameScheduler, useTheme, wheelDelta } from "./ui-utils";

type ProfileInput = ProfileNode | string | ProfileTreeInput;
export interface FlameGraphProps extends CommonChartProps<ViewStyle> {
  profile: ProfileInput; baseline?: ProfileInput; unit?: Unit; direction?: "down" | "up";
  rowHeight?: number; colorBy?: "module" | "name"; toolbar?: boolean; highlight?: string; onSelect?: (node: ProfileNode) => void;
}

const KEYS = ["up", "down", "left", "right", "enter", "space", "escape", "0", "backspace"] as const;
const EMPTY_PROFILE: ProfileNode = { name: "all", value: 0, self: 0, children: [], parent: null, depth: 0 };

export function FlameGraph(props: FlameGraphProps) {
  const e = new FlameEngine(), sched = useFrameScheduler(), theme = useTheme(props), doubleTap = createDoubleTap();
  const focus = signal<ProfileNode | null>(null), cursor = signal<ProfileNode | null>(null), search = signal(props.highlight ?? "");
  const root = computed<ProfileNode>(() => { const p = props.profile, b = props.baseline; return untracked(() => { const tree = normalizeProfile(p); return b ? diffProfiles(normalizeProfile(b), tree) : tree; }); });

  effect(() => { const h = props.highlight; if (h !== undefined) untracked(() => search.set(h)); });
  effect(() => { const r = root(); untracked(() => { e.setRoot(r); focus.set(r); cursor.set(null); sched.invalidatePlot(); }); });
  effect(() => { e.direction = props.direction ?? "down"; e.rowHeight = props.rowHeight ?? 18; e.unit = props.unit ?? "short"; e.colorBy = props.colorBy ?? "module"; e.highlight = search(); untracked(sched.invalidatePlot); });

  const zoomTo = (n: ProfileNode | null) => { e.zoomTo(n); focus.set(e.focus); cursor.set(e.cursor); sched.invalidatePlot(); if (e.focus) props.onSelect?.(e.focus); };
  const drag = useDragGesture({
    onMove(g, x, y) { if (!g.moved && Math.abs(y - g.startY) + Math.abs(x - g.startX) > 5) g.moved = true; if (g.moved) { e.scrollBy(g.lastY - y); sched.invalidatePlot(); } },
    onTap(_g, x, y) {
      if (doubleTap.tap(x, y)) { zoomTo(null); return; }
      const fr = e.frameAt(x, y);
      if (fr) { e.cursor = fr.node; zoomTo(fr.node === e.focus && fr.node.parent ? fr.node.parent : fr.node); }
    },
  });
  const onKeyDown = (ev: KeyEvent) => {
    const down = e.direction === "down";
    const dir = ev.key === "ArrowUp" ? (down ? "parent" : "child") : ev.key === "ArrowDown" ? (down ? "child" : "parent") : ev.key === "ArrowLeft" ? "prev" : ev.key === "ArrowRight" ? "next" : null;
    if (dir) { if (e.moveCursor(dir)) { focus.set(e.focus); cursor.set(e.cursor); if (e.cursor) e.revealDepth(e.cursor.depth); sched.invalidatePlot(); } return; }
    if ((ev.key === "Enter" || ev.key === " ") && e.cursor) zoomTo(e.cursor);
    else if (ev.key === "Escape" || ev.key === "0") zoomTo(null);
    else if (ev.key === "Backspace") zoomTo(e.focus?.parent ?? null);
  };
  const matched = computed(() => { const s = search(); return s.trim() ? matchedValue(root(), s) : 0; });
  const label = () => {
    const r = root(), f = focus() ?? r, unit = props.unit ?? "short", base = props.accessibilityLabel ?? "Flame graph";
    const pct = (v: number) => `${((v / (r.value || 1)) * 100).toFixed(1)}% of the total`;
    const head = f === r ? `${base}: ${formatValue(r.value, unit)} in total` : `${base}, zoomed to ${f.name}: ${formatValue(f.value, unit)}, ${pct(f.value)}`;
    const c = cursor();
    return c ? `${head}. On ${c.name}: ${formatValue(c.value, unit)}, ${pct(c.value)}, self ${formatValue(c.self, unit)}` : head;
  };

  return (
    <View style={{ flexDirection: "column", gap: 6, ...props.style }} class={props.class} testID={props.testID}>
      {(props.toolbar ?? true) ? (
        <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
          <View class="flex-row flex-wrap items-center" style={{ gap: 2, flex: 1, minWidth: 160 }}>
            <Each of={ancestry(focus() ?? root())}>
              {(n, i) => (
                <View class="flex-row items-center" style={{ gap: 2 }}>
                  {i() > 0 ? <Text class="text-xs text-muted-foreground">›</Text> : null}
                  <View role="button" testID={tid(props.testID, `crumb-${i()}`)} onPress={() => zoomTo(n())} class="rounded px-1 hover:bg-accent"><Text class={`text-xs ${n() === (focus() ?? root()) ? "text-foreground font-medium" : "text-muted-foreground"}`} style={{ numberOfLines: 1 }}>{n().name}</Text></View>
                </View>
              )}
            </Each>
          </View>
          {root().baseline !== undefined ? (
            <View class="flex-row items-center" style={{ gap: 6 }} testID={tid(props.testID, "diff-legend")}>
              <View style={{ width: 10, height: 10, borderRadius: 2, backgroundColor: diffColor(-1, isDark(theme())) }} />
              <Text class="text-xs text-muted-foreground">less</Text>
              <View style={{ width: 10, height: 10, borderRadius: 2, backgroundColor: diffColor(1, isDark(theme())) }} />
              <Text class="text-xs text-muted-foreground">more than baseline</Text>
            </View>
          ) : null}
          {search().trim() ? <Text class="text-xs text-muted-foreground" testID={tid(props.testID, "matched")}>{`${((matched() / (root().value || 1)) * 100).toFixed(1)}% matched`}</Text> : null}
          <SearchBox value={search()} placeholder="Search functions" testID={tid(props.testID, "search")} onChange={(v) => search.set(v)} style={{ width: 200 }} />
        </View>
      ) : null}
      <DualCanvas
        style={{ flex: 1, minHeight: 60 }} plotTestID={tid(props.testID, "plot")} scheduler={sched} theme={theme}
        accessibilityLabel={label()} accessibilityHint="Arrow keys move between frames, Enter zooms to one, Escape zooms out, Backspace goes up a level"
        focusable captureKeys={KEYS} onKeyDown={onKeyDown} gesture={drag}
        onWheel={(ev: WheelEvent) => { e.scrollBy(wheelDelta(ev, e.rowHeight).dy); e.hover = e.frameAt(ev.position.x, ev.position.y); sched.invalidatePlot(); }}
        onMouseMove={(ev: MouseEvent) => { if (!drag.active()) { e.pointer = { x: ev.position.x, y: ev.position.y }; e.hover = e.frameAt(ev.position.x, ev.position.y); sched.invalidateOverlay(); } }}
        onMouseLeave={() => { e.hover = null; sched.invalidateOverlay(); }}
        drawPlot={(c, size, t) => untracked(() => { c.font = fontOf(t); e.dark = isDark(t); e.setSize(size.width, size.height); e.layout(); renderFlame(c, e, t, PATH); })}
        drawOverlay={(c, _size, t) => { c.font = fontOf(t); renderFlameOverlay(c, e, t); }}
      />
    </View>
  );
}

export interface SandwichViewProps extends CommonChartProps<ViewStyle> {
  profile: ProfileInput; fn: string; unit?: Unit; rowHeight?: number; colorBy?: "module" | "name"; onSelect?: (node: ProfileNode) => void;
}

export function SandwichView(props: SandwichViewProps) {
  const root = computed<ProfileNode>(() => { const p = props.profile; return untracked(() => normalizeProfile(p)) ?? EMPTY_PROFILE; });
  const parts = computed(() => sandwichProfile(root(), props.fn)), hasParts = computed(() => parts() !== null);
  const share = () => { const s = parts(); return s ? `${formatValue(s.callees.value, props.unit ?? "short")} · ${((s.callees.value / (root().value || 1)) * 100).toFixed(1)}% of the total` : ""; };
  const half = (dir: "up" | "down") => (
    <FlameGraph
      testID={tid(props.testID, dir === "up" ? "callers" : "callees")} profile={(dir === "up" ? parts()?.callers : parts()?.callees) ?? EMPTY_PROFILE}
      direction={dir} toolbar={false} unit={props.unit} rowHeight={props.rowHeight} colorBy={props.colorBy}
      colors={props.colors} fontFamily={props.fontFamily} fontSize={props.fontSize} onSelect={props.onSelect}
      accessibilityLabel={`${dir === "up" ? "Callers of" : "Called by"} ${props.fn}`} style={{ flex: 1 }}
    />
  );
  return (
    <View style={{ flexDirection: "column", gap: 4, ...props.style }} class={props.class} testID={props.testID}>
      {hasParts() ? (
        <View style={{ flex: 1, gap: 4 }}>
          <Text class="text-xs text-muted-foreground">Callers ↑</Text>
          {half("up")}
          <View class="flex-row items-center" style={{ gap: 8 }}>
            <Text class="font-mono text-xs font-medium text-foreground" style={{ flex: 1, numberOfLines: 1, textOverflow: "ellipsis-start" }}>{props.fn}</Text>
            <Text class="text-xs text-muted-foreground" testID={tid(props.testID, "total")}>{share()}</Text>
          </View>
          {half("down")}
          <Text class="text-xs text-muted-foreground">Callees ↓</Text>
        </View>
      ) : <Text class="text-sm text-muted-foreground">{`No frame named ${props.fn}`}</Text>}
    </View>
  );
}
