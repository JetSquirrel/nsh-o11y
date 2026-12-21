/** `<TraceComparison>`: call-by-call diff of two traces with slower/faster/new/gone summary. */
import { Text, View, effect, signal, untracked, type KeyEvent, type MouseEvent, type ViewStyle, type WheelEvent } from "nsh";
import { ComparisonEngine, FASTER, SLOWER, renderComparison, renderComparisonOverlay, type ComparisonRow } from "./tracediff";
import { TraceModel, type Span } from "./traces";
import type { CommonChartProps } from "./types";
import { DualCanvas, PATH, setupCtx, tid, useDragGesture, useFrameScheduler, useTheme, wheelDelta } from "./ui-utils";

export interface TraceComparisonProps extends CommonChartProps<ViewStyle> {
  a: readonly Span[] | TraceModel; b: readonly Span[] | TraceModel; aLabel?: string; bLabel?: string;
  rowHeight?: number; labelWidth?: number; changedOnly?: boolean; onSelect?: (row: ComparisonRow) => void;
}

const KEYS = ["up", "down", "left", "right", "home", "end", "enter", "space"] as const;
const MOVES: Record<string, "up" | "down" | "first" | "last" | "prev" | "next"> = { ArrowUp: "up", ArrowDown: "down", Home: "first", End: "last", ArrowLeft: "prev", ArrowRight: "next" };
const toModel = (s: readonly Span[] | TraceModel) => (s instanceof TraceModel ? s : new TraceModel(s as Span[]));

export function TraceComparison(props: TraceComparisonProps) {
  const e = new ComparisonEngine(), sched = useFrameScheduler(), theme = useTheme(props);
  const summary = signal<{ slower: number; faster: number; added: number; gone: number; top: ComparisonRow | undefined }>({ slower: 0, faster: 0, added: 0, gone: 0, top: undefined });
  const changedOnly = signal(untracked(() => props.changedOnly ?? false)), hidden = signal(0), cursor = signal<ComparisonRow | undefined>(undefined);

  effect(() => {
    const a = props.a, b = props.b;
    untracked(() => {
      e.set(toModel(a), toModel(b)); cursor.set(undefined);
      const n = { slower: 0, faster: 0, added: 0, gone: 0, top: e.biggest(1)[0] };
      for (const r of e.all) { const k = e.kind(r); if (k === "slower") n.slower++; else if (k === "faster") n.faster++; else if (k === "new") n.added++; else if (k === "gone") n.gone++; }
      summary.set(n); hidden.set(e.hidden); sched.invalidatePlot();
    });
  });
  effect(() => { const on = changedOnly(); untracked(() => { e.changedOnly = on; cursor.set(e.rows[e.cursor]); hidden.set(e.hidden); sched.invalidatePlot(); }); });
  effect(() => { e.rowHeight = props.rowHeight ?? 30; e.labelWidth = props.labelWidth ?? 300; untracked(sched.invalidatePlot); });

  const drag = useDragGesture({
    onMove(g, _x, y) { if (Math.abs(y - g.startY) > 5) g.moved = true; if (g.moved) { e.scrollBy(g.lastY - y); sched.invalidatePlot(); } },
    onTap(g) { const i = e.rowAt(g.startY); if (i >= 0) { e.cursor = i; cursor.set(e.rows[i]); sched.invalidateOverlay(); props.onSelect?.(e.rows[i]); } },
  });
  const onKeyDown = (ev: KeyEvent) => {
    const to = MOVES[ev.key];
    if (to) { if (e.moveCursor(to)) { cursor.set(e.rows[e.cursor]); sched.invalidatePlot(); } return; }
    if ((ev.key === "Enter" || ev.key === " ") && e.rows[e.cursor]) props.onSelect?.(e.rows[e.cursor]);
  };
  const label = () => {
    const s = summary(), at = cursor();
    const head = `Trace comparison: ${s.slower} calls slower, ${s.faster} faster, ${s.added} new, ${s.gone} gone`;
    return (s.top ? `${head}. Most time added: ${s.top.name}, ${e.changeText(s.top)}` : head) + (at ? `. On ${at.name}, ${e.changeText(at)}` : "");
  };

  return (
    <View style={{ flexDirection: "column", gap: 6, ...props.style }} class={props.class} testID={props.testID}>
      <View class="flex-row flex-wrap items-center" style={{ columnGap: 14, rowGap: 4 }} testID={tid(props.testID, "legend")}>
        <View class="flex-row items-center" style={{ gap: 6 }}><View style={{ width: 14, height: 4, borderRadius: 2, backgroundColor: theme().muted }} /><Text class="text-xs text-muted-foreground">{props.aLabel ?? "baseline"}</Text></View>
        <View class="flex-row items-center" style={{ gap: 6 }}>
          <View style={{ width: 7, height: 4, borderTopLeftRadius: 2, borderBottomLeftRadius: 2, backgroundColor: SLOWER }} />
          <View style={{ width: 7, height: 4, borderTopRightRadius: 2, borderBottomRightRadius: 2, backgroundColor: FASTER, marginLeft: -6 }} />
          <Text class="text-xs text-muted-foreground">{`${props.bLabel ?? "this trace"}: slower or new / faster or gone`}</Text>
        </View>
        <View style={{ flex: 1 }} />
        <View role="button" accessibilityState={{ checked: changedOnly() }} testID={tid(props.testID, "changed-only")} onPress={() => changedOnly.update((v) => !v)} class={`rounded px-2 py-0.5 ${changedOnly() ? "bg-accent" : "hover:bg-accent"}`}>
          <Text class={`text-xs ${changedOnly() ? "text-foreground font-medium" : "text-muted-foreground"}`}>{changedOnly() && hidden() > 0 ? `Changed calls only · ${hidden()} hidden` : "Changed calls only"}</Text>
        </View>
        <Text class="text-xs text-muted-foreground" testID={tid(props.testID, "summary")}>{`${summary().slower} slower · ${summary().faster} faster · ${summary().added} new · ${summary().gone} gone`}</Text>
      </View>
      <DualCanvas
        style={{ flex: 1, minHeight: 80 }} plotTestID={tid(props.testID, "plot")} scheduler={sched} theme={theme}
        accessibilityLabel={label()} focusable captureKeys={KEYS} onKeyDown={onKeyDown} gesture={drag}
        onWheel={(ev: WheelEvent) => { e.scrollBy(wheelDelta(ev, e.rowHeight).dy); e.hover = e.rowAt(ev.position.y); sched.invalidatePlot(); }}
        onMouseMove={(ev: MouseEvent) => { e.pointer = { x: ev.position.x, y: ev.position.y }; e.hover = e.rowAt(ev.position.y); sched.invalidateOverlay(); }}
        onMouseLeave={() => { e.hover = -1; sched.invalidateOverlay(); }}
        drawPlot={(c, size, t) => untracked(() => { setupCtx(c, t, e); e.setSize(size.width, size.height); renderComparison(c, e, t, PATH); })}
        drawOverlay={(c, _size, t) => renderComparisonOverlay(c, e, t)}
      />
    </View>
  );
}
