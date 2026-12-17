/** `<LogView>`: log explorer with level toggles, search, interactive volume histogram, and virtualized log list. */
import { List, Text, View, cleanup, computed, effect, signal, untracked, type MouseEvent, type ReadonlyListSource, type ViewStyle } from "nsh";
import { LOG_LEVEL_COLORS, LOG_LEVELS, LogStore, type LogEntry, type LogLevel } from "./logs";
import { LogVolumeEngine, renderLogVolume, renderLogVolumeOverlay } from "./logvolume";
import { withAlpha } from "./palette";
import { formatTime, formatTimeFull, type TimeZone } from "./scale";
import type { CommonChartProps } from "./types";
import { ChartTitle, DualCanvas, PATH, SearchBox, createDoubleTap, setupCtx, tid, toggleSet, useDragGesture, useFrameScheduler, useTheme, windowRange } from "./ui-utils";

export interface LogViewProps extends CommonChartProps<ViewStyle> {
  data: LogStore | readonly LogEntry[]; title?: string; levels?: LogLevel[]; search?: string;
  toolbar?: boolean; histogram?: boolean; histogramHeight?: number; order?: "newest" | "oldest";
  window?: number; timeZone?: TimeZone; levelColors?: Partial<Record<LogLevel, string>>;
  onSelect?: (entry: LogEntry | null) => void; onTraceClick?: (traceId: string, entry: LogEntry) => void;
  onRangeChange?: (range: [number, number] | null) => void;
}

/** A newest-first view of the row indices, without copying them. */
interface NewestFirst extends ReadonlyListSource<number> { readonly src: readonly number[] }

/**
 * The rows newest first, as the list's own order: new lines are then items inserted at the start, which the list
 * places above the rows in view instead of showing each row a newer line. The indices only grow at their end while
 * the store's epoch holds (a new epoch makes a new array), so a view keeps reading what it was made with.
 */
function newestFirst(src: readonly number[]): NewestFirst {
  const n = src.length;
  return {
    src, length: n,
    at: (i) => src[n - 1 - i],
    spliceFrom(previous) {
      const p = previous as Partial<NewestFirst>;
      return p.src === src && typeof p.length === "number" && p.length <= n ? [0, 0, n - p.length] : undefined;
    },
  };
}

export function LogView(props: LogViewProps) {
  const store = computed<LogStore>(() => { const d = props.data; return d instanceof LogStore ? d : untracked(() => LogStore.from(d as LogEntry[])); });
  const shown = signal<ReadonlySet<LogLevel>>(new Set(props.levels ?? LOG_LEVELS));
  const text = signal(props.search ?? ""), range = signal<[number, number] | null>(null), selected = signal<LogEntry | null>(null);
  const version = signal(0), theme = useTheme(props), colors = computed(() => ({ ...LOG_LEVEL_COLORS, ...props.levelColors }));
  const sched = useFrameScheduler(() => version.update((n) => n + 1));

  effect(() => { const st = store(); untracked(() => version.update((n) => n + 1)); cleanup(st.subscribe(sched.invalidatePlot)); });
  const filter = () => { const r = range(); return { levels: shown().size === LOG_LEVELS.length ? undefined : LOG_LEVELS.filter((l) => shown().has(l)), text: text(), from: r?.[0], to: r?.[1] }; };
  // Reuse LogStore's incrementally-grown index array directly (O(delta) live append, zero O(N) copies).
  const queryState = computed(() => { version(); const st = store(); return { st, idx: st.query(filter()) }; }, { equals: () => false });
  const rowIds = computed(() => queryState().idx as number[], { equals: () => false });
  const counts = computed(() => { version(); const r = range(); return store().levelCounts({ text: text(), from: r?.[0], to: r?.[1] }); });

  const setRange = (r: [number, number] | null) => { range.set(r); sched.invalidatePlot(); props.onRangeChange?.(r); };
  const select = (e: LogEntry) => { const next = selected() === e ? null : e; selected.set(next); props.onSelect?.(next); };
  const vol = new LogVolumeEngine(), doubleTap = createDoubleTap();
  const tz = () => props.timeZone ?? "local", newest = () => (props.order ?? "newest") === "newest", total = () => { version(); return store().length(); };
  const rows = computed<readonly number[] | ReadonlyListSource<number>>(() => (newest() ? newestFirst(rowIds()) : rowIds()), { equals: () => false });

  const drag = useDragGesture({
    onMove(g, x) {
      if (!g.moved && Math.abs(x - g.startX) > 4) g.moved = true;
      if (g.moved) { vol.selection = { from: g.startX, to: x }; vol.hover = vol.bucketAt(x); vol.hoverX = x; sched.invalidateOverlay(); }
    },
    onEnd() { const r = vol.endSelection(); if (r) setRange(r); sched.invalidateOverlay(); },
    onTap(_g, x, y) {
      if (doubleTap.tap(x, y)) { setRange(null); return; }
      const r = vol.bucketRange(vol.bucketAt(x));
      if (r) setRange(r);
    },
    onCancel() { vol.selection = null; sched.invalidateOverlay(); },
  });
  const histLabel = () => {
    const c = counts(), sum = LOG_LEVELS.reduce((a, l) => a + c[l], 0), r = range();
    const span = r ? `${formatTimeFull(r[0], r[1] - r[0], tz())} to ${formatTimeFull(r[1], r[1] - r[0], tz())}` : "all time";
    return `Log volume, ${span}: ${sum.toLocaleString()} lines, ${c.error + c.fatal} errors, ${c.warn} warnings`;
  };

  return (
    <View style={{ flexDirection: "column", gap: 8, ...props.style }} class={props.class} testID={props.testID}>
      <ChartTitle title={props.title} />
      {(props.toolbar ?? true) ? (
        <View class="flex-row flex-wrap items-center" style={{ gap: 6 }}>
          <Each of={LOG_LEVELS as LogLevel[]}>
            {(l) => (
              <View
                role="checkbox" testID={tid(props.testID, `level-${l()}`)} accessibilityState={{ checked: shown().has(l()) }}
                accessibilityLabel={`${l()}: ${counts()[l()]} lines`} onPress={() => toggleSet(shown, l())}
                class="rounded-md border border-border px-2 py-1 hover:bg-accent"
                style={{ flexDirection: "row", alignItems: "center", gap: 5, opacity: shown().has(l()) ? 1 : 0.4 }}
              >
                <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: colors()[l()] }} />
                <Text class="text-xs text-foreground">{l()}</Text>
                <Text class="text-xs text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{counts()[l()].toLocaleString()}</Text>
              </View>
            )}
          </Each>
          <SearchBox value={text()} placeholder="Search logs" testID={tid(props.testID, "search")} onChange={(v) => text.set(v)} style={{ flex: 1, minWidth: 140 }} />
        </View>
      ) : null}
      {(props.histogram ?? true) ? (
        <DualCanvas
          style={{ height: props.histogramHeight ?? 96 }} plotTestID={tid(props.testID, "histogram")} scheduler={sched} theme={theme}
          accessibilityLabel={histLabel()} accessibilityHint="Drag to show a time range, double-tap to show all" gesture={drag}
          onMouseMove={(e: MouseEvent) => {
            if (drag.active()) return;
            const k = vol.inPlot(e.position.x, e.position.y) ? vol.bucketAt(e.position.x) : -1;
            vol.hoverX = e.position.x; vol.hoverY = e.position.y;
            if (k !== vol.hover || k >= 0) { vol.hover = k; sched.invalidateOverlay(); }
          }}
          onMouseLeave={() => { if (vol.hover >= 0) { vol.hover = -1; sched.invalidateOverlay(); } }}
          drawPlot={(c, size, t) => {
            version();
            const cols = colors(), r = range(), [x0, x1] = windowRange(store().extent(), props.window), f = filter(), zone = tz();
            untracked(() => {
              setupCtx(c, t, vol); vol.timeZone = zone; vol.fontSize = t.fontSize; vol.colors = cols; vol.range = r;
              vol.setSize(size.width, size.height); vol.update(store(), f, x0, x1); renderLogVolume(c, vol, t, PATH);
            });
          }}
          drawOverlay={(c, _size, t) => renderLogVolumeOverlay(c, vol, t)}
        />
      ) : null}
      <View class="flex-row items-center" style={{ gap: 8 }}>
        <Text class="text-xs text-muted-foreground" testID={tid(props.testID, "count")}>{`${rowIds().length.toLocaleString()} of ${total().toLocaleString()} lines`}</Text>
        {range() ? <View role="button" onPress={() => setRange(null)} testID={tid(props.testID, "clear-range")} class="rounded-md bg-secondary px-2 py-0.5 hover:bg-accent"><Text class="text-xs text-secondary-foreground">{`${formatTime(range()![0], 1000, tz())} – ${formatTime(range()![1], 1000, tz())}  ×`}</Text></View> : null}
      </View>
      <List each={rows()} style={{ flex: 1 }} testID={tid(props.testID, "lines")} empty={<Text class="text-sm text-muted-foreground" style={{ padding: 12 }}>No lines match</Text>}>
        {(raw, index) => {
          // When the store shrinks, this row's effects can run before the list removes it: it keeps its last line until then.
          let last: LogEntry | undefined;
          const item = () => (last = queryState().st.get(raw()) ?? last)!;
          const open = () => selected() === item(), color = () => colors()[item().level] ?? theme().muted;
          return (
            <View
              role="button" testID={tid(props.testID, `line-${index()}`)} accessibilityState={{ expanded: open() }}
              accessibilityLabel={`${item().level}, ${formatTimeFull(item().time, 1, tz())}, ${item().message}`}
              onPress={() => select(item())} class="hover:bg-accent"
              style={{ paddingVertical: 3, paddingHorizontal: 6, borderLeftWidth: 3, borderLeftColor: color(), backgroundColor: open() ? withAlpha(theme().selection, 0.08) : undefined }}
            >
              <View style={{ flexDirection: "row", gap: 10, alignItems: "flex-start" }}>
                <Text class="font-mono text-xs text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{formatTime(item().time, 1, tz())}</Text>
                <Text class="font-mono text-xs" style={{ color: color(), width: 40 }}>{item().level.toUpperCase()}</Text>
                {item().service ? <Text class="font-mono text-xs text-muted-foreground" style={{ width: 84, numberOfLines: 1 }}>{item().service!}</Text> : null}
                <Text class="font-mono text-xs text-foreground" style={{ flex: 1, numberOfLines: open() ? 0 : 1 }}>{item().message}</Text>
              </View>
              {open() ? (
                <View style={{ paddingLeft: 12, paddingTop: 6, paddingBottom: 4, gap: 3 }}>
                  <Text class="font-mono text-xs text-muted-foreground">{formatTimeFull(item().time, 1, tz())}</Text>
                  <Each of={Object.entries(item().attributes ?? {})}>
                    {(kv) => <View style={{ flexDirection: "row", gap: 8 }}><Text class="font-mono text-xs text-muted-foreground" style={{ minWidth: 120 }}>{kv()[0]}</Text><Text class="font-mono text-xs text-foreground" style={{ flex: 1 }}>{String(kv()[1])}</Text></View>}
                  </Each>
                  {item().traceId ? (
                    <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
                      <Text class="font-mono text-xs text-muted-foreground" style={{ minWidth: 120 }}>trace_id</Text>
                      <View role="link" testID={tid(props.testID, "trace-link")} onPress={() => props.onTraceClick?.(item().traceId!, item())} class="rounded-md bg-secondary px-2 py-0.5 hover:bg-accent"><Text class="font-mono text-xs text-primary">{`${item().traceId}  →`}</Text></View>
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>
          );
        }}
      </List>
    </View>
  );
}
