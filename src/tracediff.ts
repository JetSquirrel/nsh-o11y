/** Side-by-side trace comparison: tree-matched spans, delta classification, engine and renderer. Pure TS. */
import {
  drawRowHover, drawTimelineBodyChrome, drawTimelineTicks, drawTooltip, fillBg, fitText,
  r1, RectBatch, ScrollState, withClip, type TooltipLine,
} from "./draw";
import { ERROR_COLOR } from "./palette";
import { fontOf, measureCached, type Ctx2D, type PathFactory } from "./render";
import { formatValue, valueTicks } from "./scale";
import type { Span, TraceModel } from "./traces";
import type { ChartTheme } from "./types";

export interface ComparisonRow {
  a?: Span; b?: Span; depth: number; name: string; service: string; delta: number; ratio: number;
}

export const SLOWER = ERROR_COLOR;
export const FASTER = "#2a78d6";
const EMPTY: readonly Span[] = [];

/** Matches spans of `a` (baseline) and `b` depth-first by (service, name) and sibling repeat order. */
export function compareTraces(a: TraceModel, b: TraceModel): ComparisonRow[] {
  const out: ComparisonRow[] = [], stA: (Span | undefined)[] = [], stB: (Span | undefined)[] = [], stD: number[] = [];
  const pushPairs = (as: readonly Span[], bs: readonly Span[], depth: number) => {
    const na = as.length, nb = bs.length;
    if (!na && !nb) return;
    if (!nb) { for (let i = na - 1; i >= 0; i--) { stA.push(as[i]); stB.push(undefined); stD.push(depth); } return; }
    if (!na) { for (let i = nb - 1; i >= 0; i--) { stA.push(undefined); stB.push(bs[i]); stD.push(depth); } return; }
    if (na === 1 && nb === 1) {
      if (as[0].service === bs[0].service && as[0].name === bs[0].name) { stA.push(as[0]); stB.push(bs[0]); stD.push(depth); }
      else { stA.push(undefined, as[0]); stB.push(bs[0], undefined); stD.push(depth, depth); }
      return;
    }
    const pending = new Map<string, { list: number[]; next: number }>();
    for (let i = 0; i < nb; i++) {
      const k = `${bs[i].service}\u0000${bs[i].name}`;
      let e = pending.get(k); if (!e) pending.set(k, (e = { list: [], next: 0 }));
      e.list.push(i);
    }
    const matched = new Uint8Array(nb), pa: (Span | undefined)[] = [], pb: (Span | undefined)[] = [];
    for (let i = 0; i < na; i++) {
      const e = pending.get(`${as[i].service}\u0000${as[i].name}`);
      let mb: Span | undefined;
      if (e && e.next < e.list.length) { const bi = e.list[e.next++]; matched[bi] = 1; mb = bs[bi]; }
      pa.push(as[i]); pb.push(mb);
    }
    for (let i = 0; i < nb; i++) if (!matched[i]) { pa.push(undefined); pb.push(bs[i]); }
    for (let i = pa.length - 1; i >= 0; i--) { stA.push(pa[i]); stB.push(pb[i]); stD.push(depth); }
  };
  pushPairs(a.roots, b.roots, 0);
  while (stD.length) {
    const sa = stA.pop(), sb = stB.pop(), depth = stD.pop()!, s = (sa ?? sb)!;
    const delta = sa && sb ? sb.duration - sa.duration : NaN;
    const ratio = sa && sb ? (sa.duration > 0 ? delta / sa.duration : delta > 0 ? Infinity : delta < 0 ? -Infinity : 0) : sb ? Infinity : -1;
    out.push({ a: sa, b: sb, depth, name: s.name, service: s.service, delta, ratio });
    pushPairs(sa ? a.children(sa) : EMPTY, sb ? b.children(sb) : EMPTY, depth + 1);
  }
  return out;
}

export class ComparisonEngine {
  width = 0; height = 0; rowHeight = 30; header = 26; labelWidth = 300; span = 1; hover = -1; cursor = -1;
  all: ComparisonRow[] = []; rows: ComparisonRow[] = [];
  a: TraceModel | null = null; b: TraceModel | null = null;
  pointer = { x: 0, y: 0 }; threshold = { ms: 1, ratio: 0.1 }; ticks: number[] = [];
  measure: (t: string) => number = (t) => t.length * 6;
  private changed = false;
  private scroll = new ScrollState();

  get scrollY() { return this.scroll.y; } set scrollY(v: number) { this.scroll.y = v; }
  get changedOnly() { return this.changed; }
  get hidden() { return this.all.length - this.rows.length; }
  get label() { return Math.min(this.labelWidth, Math.max(140, this.width * 0.4)); }
  get timeline() { const left = this.label + 8; return { left, width: Math.max(1, this.width - left - 90) }; }

  set(a: TraceModel, b: TraceModel) {
    this.a = a; this.b = b; this.all = compareTraces(a, b);
    this.span = Math.max(1e-6, Number.isFinite(a.duration) ? a.duration : 0, Number.isFinite(b.duration) ? b.duration : 0);
    this.scroll.y = 0; this.hover = -1; this.cursor = -1;
    this.filter();
  }

  set changedOnly(on: boolean) {
    if (on === this.changed) return;
    this.changed = on; this.hover = -1;
    const at = this.rows[this.cursor];
    this.filter();
    this.cursor = at ? this.rows.indexOf(at) : -1;
    this.clampScroll();
    if (this.cursor >= 0) this.reveal(this.cursor);
  }

  private filter() {
    if (!this.changed) { this.rows = this.all; return; }
    const keep = new Uint8Array(this.all.length), need: boolean[] = [];
    for (let i = this.all.length - 1; i >= 0; i--) {
      const r = this.all[i], k = this.kind(r) !== "same" || need[r.depth + 1] === true;
      need[r.depth + 1] = false;
      if (k) { keep[i] = 1; need[r.depth] = true; }
    }
    this.rows = this.all.filter((_, i) => keep[i]);
  }

  setSize(width: number, height: number) { this.width = width; this.height = height; this.clampScroll(); }
  toPx(rel: number) { const t = this.timeline; return t.left + (rel / this.span) * t.width; }
  clampScroll() { this.scroll.clamp(this.rows.length * this.rowHeight, this.height - this.header); }
  scrollBy(dy: number) { this.scroll.by(dy, this.rows.length * this.rowHeight, this.height - this.header); }
  rowAt(y: number) { return this.scroll.rowAt(y, this.header, this.rowHeight, this.rows.length); }
  rowTop(i: number) { return this.scroll.rowTop(i, this.header, this.rowHeight); }
  reveal(i: number) { this.scroll.reveal(i, this.rowHeight, this.rows.length * this.rowHeight, this.height - this.header); }

  moveCursor(to: "up" | "down" | "first" | "last" | "next" | "prev") {
    const n = this.rows.length;
    if (!n) return false;
    let i = this.cursor;
    if (to === "next" || to === "prev") {
      const d = to === "next" ? 1 : -1;
      let j = i >= 0 && i < n ? i + d : d > 0 ? 0 : n - 1;
      while (j >= 0 && j < n && this.kind(this.rows[j]) === "same") j += d;
      if (j < 0 || j >= n) return false;
      i = j;
    } else if (i < 0 || i >= n) i = to === "last" ? n - 1 : 0;
    else i = to === "up" ? Math.max(0, i - 1) : to === "down" ? Math.min(n - 1, i + 1) : to === "first" ? 0 : n - 1;
    if (i === this.cursor) return false;
    this.cursor = i; this.reveal(i);
    return true;
  }

  kind(r: ComparisonRow) {
    if (!r.a) return "new";
    if (!r.b) return "gone";
    if (!Number.isFinite(r.delta) || Math.abs(r.delta) < this.threshold.ms || Math.abs(r.ratio) < this.threshold.ratio) return "same";
    return r.delta > 0 ? "slower" : "faster";
  }

  colorOf(r: ComparisonRow, muted: string, slower = SLOWER) {
    const k = this.kind(r);
    return k === "slower" || k === "new" ? slower : k === "faster" || k === "gone" ? FASTER : muted;
  }

  changeText(r: ComparisonRow) {
    if (!r.a) return `new · ${formatValue(r.b!.duration, "ms")}`;
    if (!r.b) return `gone · ${formatValue(r.a.duration, "ms")}`;
    return `${formatValue(r.a.duration, "ms")} → ${formatValue(r.b.duration, "ms")} (${r.delta >= 0 ? "+" : "−"}${formatValue(Math.abs(r.delta), "ms")})`;
  }

  rowLines(i: number, slower = SLOWER): TooltipLine[] {
    const r = this.rows[i];
    if (!r) return [];
    const k = this.kind(r);
    const lines: TooltipLine[] = [{ text: r.name }, { text: r.service, muted: true }, { text: this.changeText(r), color: k === "same" ? undefined : this.colorOf(r, "", slower) }];
    if (r.a && r.b && k !== "same" && isFinite(r.ratio)) lines.push({ text: `${r.delta > 0 ? "+" : "−"}${Math.abs(r.ratio * 100).toFixed(0)}%`, muted: true });
    if (r.b?.status === "error" && r.a?.status !== "error") lines.push({ text: "fails here, not in the baseline", color: slower });
    return lines;
  }

  biggest(n = 5): ComparisonRow[] {
    return this.all
      .filter((r) => { const k = this.kind(r); return k === "slower" || k === "new"; })
      .sort((x, y) => (y.b?.duration ?? 0) - (y.a?.duration ?? 0) - ((x.b?.duration ?? 0) - (x.a?.duration ?? 0)))
      .slice(0, n);
  }
}

export function renderComparison(cx: Ctx2D, e: ComparisonEngine, theme: ChartTheme, path: PathFactory) {
  const font = fontOf(theme), rh = e.rowHeight, tl = e.timeline, slower = theme.error ?? SLOWER;
  const bodyH = Math.max(0, e.height - e.header);
  fillBg(cx, theme.background, e.width, e.height);
  e.ticks = valueTicks(0, e.span, tl.width, 90);
  cx.font = font;
  const first = Math.max(0, Math.floor(e.scrollY / rh)), last = Math.min(e.rows.length - 1, Math.ceil((e.scrollY + bodyH) / rh));

  withClip(cx, 0, e.header, e.width, bodyH, () => {
    drawTimelineBodyChrome(cx, path, theme, {
      width: e.width, height: e.height, header: e.header, rowHeight: rh, first, last,
      rowTop: (i) => e.rowTop(i), ticks: e.ticks, toPx: (v) => e.toPx(v), minX: -Infinity, maxX: Infinity,
    });
    const bars = new RectBatch(), bh = Math.max(3, Math.round(rh * 0.22)), a0 = e.a?.start ?? 0, b0 = e.b?.start ?? 0;
    for (let i = first; i <= last; i++) {
      const r = e.rows[i], y = e.rowTop(i);
      if (r.a) { const x = e.toPx(r.a.start - a0); bars.add(theme.muted, x, y + rh / 2 - bh - 1, Math.max(1, e.toPx(r.a.start - a0 + r.a.duration) - x), bh); }
      if (r.b) { const x = e.toPx(r.b.start - b0); bars.add(e.colorOf(r, theme.text, slower), x, y + rh / 2 + 1, Math.max(1, e.toPx(r.b.start - b0 + r.b.duration) - x), bh); }
    }
    bars.fill(cx, path);
    cx.textBaseline = "middle";
    for (let i = first; i <= last; i++) {
      const r = e.rows[i], y = e.rowTop(i) + rh / 2, x = 8 + r.depth * 14, k = e.kind(r);
      cx.textAlign = "left"; cx.fillStyle = k === "gone" ? theme.muted : r.b?.status === "error" ? slower : theme.text;
      const name = fitText(cx, font, r.name, e.label - x - 8);
      cx.fillText(name, r1(x), r1(y));
      const used = measureCached(cx, font, name), svc = fitText(cx, font, r.service, e.label - x - used - 16);
      if (svc) { cx.fillStyle = theme.muted; cx.fillText(svc, r1(x + used + 8), r1(y)); }
      const text = k === "new" ? "new" : k === "gone" ? "gone" : `${r.delta >= 0 ? "+" : "−"}${formatValue(Math.abs(r.delta), "ms")}`;
      cx.textAlign = "right"; cx.fillStyle = k === "same" ? theme.muted : e.colorOf(r, theme.muted, slower);
      cx.fillText(text, r1(e.width - 6), r1(y));
    }
  });
  cx.strokeStyle = theme.grid; cx.beginPath(); cx.moveTo(0, e.header - 0.5); cx.lineTo(e.width, e.header - 0.5); cx.stroke();
  cx.fillStyle = theme.muted; cx.textBaseline = "middle"; cx.textAlign = "left";
  cx.fillText(fitText(cx, font, e.a && e.b ? `${formatValue(e.a.duration, "ms")} → ${formatValue(e.b.duration, "ms")}` : "", e.label - 12), 8, r1(e.header / 2));
  const step = e.ticks.length > 1 ? e.ticks[1] - e.ticks[0] : e.span;
  drawTimelineTicks(cx, e.ticks, (v) => e.toPx(v), (v) => formatValue(v, "ms", step), e.header / 2, tl.left, Infinity, font);
}

export function renderComparisonOverlay(cx: Ctx2D, e: ComparisonEngine, theme: ChartTheme) {
  const cur = e.cursor >= 0 && e.cursor < e.rows.length;
  if (e.hover < 0 && !cur) return;
  const slower = theme.error ?? SLOWER, bodyH = Math.max(0, e.height - e.header);
  withClip(cx, 0, e.header, e.width, bodyH, () => {
    if (e.hover >= 0) drawRowHover(cx, e.rowTop(e.hover), e.width, e.rowHeight, theme.text);
    if (cur) { cx.strokeStyle = theme.text; cx.lineWidth = 1.5; cx.beginPath(); cx.rect(1.25, r1(e.rowTop(e.cursor)) + 1.25, e.width - 2.5, e.rowHeight - 2.5); cx.stroke(); }
  });
  if (e.hover >= 0) drawTooltip(cx, theme, e.rowLines(e.hover, slower), e.pointer.x, e.pointer.y, e.width, e.height);
}
