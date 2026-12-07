/** Trace waterfall engine and two-layer renderer: tree column, timeline bars, minimap, events. Pure TS. */
import {
  diamondPath, drawDiamonds, drawRowHover, drawSelection, drawTimelineBodyChrome, drawTimelineTicks,
  drawTooltip, fillBg, fitText, r1, RectBatch, ScrollState, Viewport1D, withClip, type TooltipLine,
} from "./draw";
import { ERROR_COLOR } from "./palette";
import { fontOf, measureCached, type Ctx2D, type PathFactory } from "./render";
import { formatValue, valueTicks } from "./scale";
import type { SpanEvent, TraceModel, WaterfallRow } from "./traces";
import type { ChartTheme } from "./types";

export { ERROR_COLOR };
const ERROR_EDGE = 1.5;

export function isErrorEvent(ev: SpanEvent) { return /exception|error|fail/i.test(ev.name); }

export interface WaterfallOptions {
  rowHeight: number; labelWidth: number; criticalPath: boolean; minimap: boolean;
}

export class WaterfallEngine {
  width = 0; height = 0; axis = 26; zoomed = false; selected = -1; hover = -1; tickStep = 0;
  options: WaterfallOptions = { rowHeight: 22, labelWidth: 280, criticalPath: true, minimap: true };
  model: TraceModel | null = null;
  rows: readonly WaterfallRow[] = [];
  pointer = { x: 0, y: 0 };
  selection: { from: number; to: number } | null = null;
  miniSelection: { from: number; to: number } | null = null;
  ticks: number[] = [];
  services = new Map<string, string>();
  critical = new Set<string>();
  measure: (t: string) => number = (t) => t.length * 6;
  private vp = new Viewport1D();
  private scroll = new ScrollState();
  private miniCache: { key: string; paths: [string, string][] } | null = null;
  private miniCompiled: { key: string; factory: PathFactory; paths: [string, unknown][] } | null = null;

  get v0() { return this.vp.v0; } set v0(v: number) { this.vp.v0 = v; }
  get v1() { return this.vp.v1; } set v1(v: number) { this.vp.v1 = v; }
  get scrollY() { return this.scroll.y; } set scrollY(v: number) { this.scroll.y = v; }
  get mini() { return this.options.minimap ? 38 : 0; }
  get header() { return this.mini + this.axis; }
  get contentHeight() { return this.rows.length * this.options.rowHeight; }
  get duration() { return this.model ? Math.max(1e-6, this.model.duration) : 1; }
  get labelWidth() { return Math.max(0, Math.min(this.options.labelWidth, Math.max(120, this.width * 0.45), this.width - 21)); }

  get timeline() {
    const left = Math.min(this.labelWidth + 8, Math.max(0, this.width - 1));
    const width = this.width >= 21 ? Math.max(1, this.width - left - 12) : Math.max(0, this.width - left);
    return { left, top: this.header, width, height: Math.max(1, this.height - this.header) };
  }

  setModel(model: TraceModel | null, palette: readonly string[]) {
    this.model = model; this.setPalette(palette);
    this.critical = model ? model.criticalPath() : new Set();
    if (!this.zoomed) this.reset();
  }

  setPalette(palette: readonly string[]) {
    this.services.clear();
    if (this.model) this.model.services.forEach((s, i) => this.services.set(s, palette[i % palette.length]));
    this.miniCache = null; this.miniCompiled = null;
  }

  setRows(rows: readonly WaterfallRow[]) {
    this.rows = rows;
    if (this.selected >= rows.length) this.selected = rows.length - 1;
    this.clampScroll();
  }

  setSize(width: number, height: number) { this.width = width; this.height = height; this.clampScroll(); this.ticks = []; }
  reset() { this.vp.v0 = 0; this.vp.v1 = this.duration; this.zoomed = false; }

  setView(a: number, b: number) {
    if (!isFinite(a) || !isFinite(b)) return;
    const d = this.duration, minSpan = d / 1e6;
    if (b - a < minSpan) { const m = (a + b) / 2; a = m - minSpan / 2; b = m + minSpan / 2; }
    const span = Math.min(d, b - a);
    a = Math.max(0, Math.min(d - span, a));
    this.vp.v0 = a; this.vp.v1 = a + span; this.zoomed = a > 0 || a + span < d;
  }

  toPx(rel: number) { const t = this.timeline; return this.vp.toPx(rel, t.left, t.width); }
  fromPx(px: number) { const t = this.timeline; return this.vp.fromPx(px, t.left, t.width); }

  zoomAt(factor: number, px: number) {
    if (!(factor > 0) || !isFinite(factor)) return;
    const at = this.fromPx(px), span = (this.vp.v1 - this.vp.v0) / factor, f = (at - this.vp.v0) / (this.vp.v1 - this.vp.v0);
    this.setView(at - f * span, at - f * span + span);
  }

  panBy(dx: number) { const r = this.vp.panRange(dx, this.timeline.width); if (r) this.setView(r[0], r[1]); }
  clampScroll() { this.scroll.clamp(this.contentHeight, this.height - this.header); }
  scrollBy(dy: number) { this.scroll.by(dy, this.contentHeight, this.height - this.header); }
  reveal(i: number) { this.scroll.reveal(i, this.options.rowHeight, this.contentHeight, this.height - this.header); }
  rowAt(y: number) { return this.scroll.rowAt(y, this.header, this.options.rowHeight, this.rows.length); }
  rowTop(i: number) { return this.scroll.rowTop(i, this.header, this.options.rowHeight); }

  toggleAt(i: number): [number, number] | null {
    const row = this.rows[i];
    if (!row || !row.children) return null;
    const x = 6 + row.depth * 14;
    return [x - 4, x + 14];
  }

  inTimeline(x: number, y: number) { const t = this.timeline; return x >= t.left && x <= t.left + t.width && y >= this.header; }
  endSelection(): [number, number] | null { const s = this.selection; this.selection = null; const t = this.timeline; return this.vp.selectionRange(s, t.left, t.width); }
  miniPx(rel: number) { const t = this.timeline; return t.left + (rel / this.duration) * t.width; }
  miniTime(px: number) { const t = this.timeline; return Math.max(0, Math.min(this.duration, ((px - t.left) / t.width) * this.duration)); }
  inMinimap(x: number, y: number) { const t = this.timeline; return this.mini > 0 && y < this.mini && x >= t.left - 4 && x <= t.left + t.width + 4; }

  endMiniSelection(): [number, number] | null {
    const s = this.miniSelection; this.miniSelection = null;
    if (!s || Math.abs(s.to - s.from) < 4) return null;
    return [this.miniTime(Math.min(s.from, s.to)), this.miniTime(Math.max(s.from, s.to))];
  }

  centerAt(px: number) { const span = this.vp.v1 - this.vp.v0, at = this.miniTime(px); this.setView(at - span / 2, at + span / 2); }

  /** Overview bars per service color; rasterized into merged pixel intervals per vertical band for large traces. */
  miniPaths(): [string, string][] {
    const m = this.model, t = this.timeline, key = `${t.left}|${t.width}|${this.mini}`;
    if (this.miniCache && this.miniCache.key === key) return this.miniCache.paths;
    const out: [string, string][] = [];
    if (m && this.mini > 0 && t.width > 0) {
      const all = m.rows(), n = all.length, top = 5, h = this.mini - 10, dur = this.duration;
      if (n <= 250) {
        const paths = new Map<string, string[]>(), rh = Math.max(0.5, Math.min(3, h / Math.max(1, n)));
        for (let i = 0; i < n; i++) {
          const s = all[i].span, x = t.left + ((s.start - m.start) / dur) * t.width;
          const w = Math.max(0.75, (s.duration / dur) * t.width), y = top + (n > 1 ? (i / (n - 1)) * (h - rh) : 0);
          const c = this.services.get(s.service) ?? "#888888";
          let parts = paths.get(c); if (!parts) paths.set(c, (parts = []));
          parts.push(`M${r1(x)} ${r1(y)}h${r1(w)}v${r1(rh)}h${r1(-w)}z`);
        }
        for (const [c, parts] of paths) out.push([c, parts.join("")]);
      } else {
        const bands = Math.min(24, Math.max(1, Math.round(h))), bandH = h / bands, rhStr = r1(bandH);
        const stepX = t.width > 360 ? 2 : 1, W = Math.max(1, Math.ceil(t.width / stepX));
        const scale = W / dur, mStart = m.start, colors: string[] = [];
        const colorIdx: Record<string, number> = Object.create(null);
        const svcToCi: Record<string, number> = Object.create(null);
        for (const [svc, col] of this.services) {
          let ci = colorIdx[col];
          if (ci === undefined) { ci = colors.length; colors.push(col); colorIdx[col] = ci; }
          svcToCi[svc] = ci;
        }
        const fallbackCi = colorIdx["#888888"] ?? colors.length;
        if (fallbackCi === colors.length) { colors.push("#888888"); colorIdx["#888888"] = fallbackCi; }
        const C = colors.length, diffs: Int32Array[] = new Array(C), bufs: string[][] = new Array(C);
        const bMin = new Int32Array(C).fill(W), bMax = new Int32Array(C).fill(-1);
        for (let ci = 0; ci < C; ci++) { diffs[ci] = new Int32Array(W + 1); bufs[ci] = []; }
        let curBand = 0, bandEnd = Math.ceil(n / bands), lastSvc = "", lastCi = fallbackCi;
        const flush = (b: number) => {
          const ry = r1(top + b * bandH);
          for (let ci = 0; ci < C; ci++) {
            const hi = bMax[ci]; if (hi < 0) continue;
            const lo = bMin[ci], d = diffs[ci], parts = bufs[ci];
            bMin[ci] = W; bMax[ci] = -1;
            let acc = 0, run = -1;
            for (let px = lo; px <= hi; px++) {
              acc += d[px]; d[px] = 0;
              if (acc > 0) { if (run < 0) run = px; }
              else if (run >= 0) { const rw = (px - run) * stepX; parts.push(`M${r1(t.left + run * stepX)} ${ry}h${rw}v${rhStr}h-${rw}z`); run = -1; }
            }
          }
        };
        for (let i = 0; i < n; i++) {
          if (i >= bandEnd && curBand < bands - 1) {
            flush(curBand);
            curBand = ((i * bands) / n) | 0;
            bandEnd = Math.ceil(((curBand + 1) * n) / bands);
          }
          const s = all[i].span, svc = s.service;
          let ci = lastCi;
          if (svc !== lastSvc) { lastSvc = svc; const v = svcToCi[svc]; ci = lastCi = v !== undefined ? v : fallbackCi; }
          const rel = s.start - mStart;
          let x0 = (rel * scale) | 0;
          if (x0 < 0) x0 = 0; else if (x0 >= W) x0 = W - 1;
          let x1 = ((rel + (s.duration > 0 ? s.duration : 0)) * scale + 0.999999) | 0;
          if (x1 <= x0) x1 = x0 + 1; else if (x1 > W) x1 = W;
          const d = diffs[ci]; d[x0]++; d[x1]--;
          if (x0 < bMin[ci]) bMin[ci] = x0;
          if (x1 > bMax[ci]) bMax[ci] = x1;
        }
        flush(curBand);
        for (let ci = 0; ci < C; ci++) if (bufs[ci].length) out.push([colors[ci], bufs[ci].join("")]);
      }
    }
    this.miniCache = { key, paths: out };
    return out;
  }

  /** Compiled overview Path2Ds cached by (geometry key, pathFactory) so scroll frames parse 0 paths. */
  miniCompiledPaths(path: PathFactory): readonly [string, unknown][] {
    const t = this.timeline, key = `${t.left}|${t.width}|${this.mini}`;
    if (this.miniCompiled && this.miniCompiled.key === key && this.miniCompiled.factory === path) return this.miniCompiled.paths;
    const compiled: [string, unknown][] = this.miniPaths().map(([c, d]) => [c, path(d)]);
    this.miniCompiled = { key, factory: path, paths: compiled };
    return compiled;
  }

  updateTicks() {
    this.ticks = valueTicks(this.vp.v0, this.vp.v1, this.timeline.width, 90);
    this.tickStep = this.ticks.length > 1 ? this.ticks[1] - this.ticks[0] : this.vp.v1 - this.vp.v0;
  }

  colorOf(row: WaterfallRow) { return this.services.get(row.span.service) ?? "#888888"; }

  rowLines(i: number, errorColor = ERROR_COLOR): TooltipLine[] {
    const row = this.rows[i];
    if (!row || !this.model) return [];
    const s = row.span, m0 = this.model.start;
    const lines: TooltipLine[] = [
      { text: s.name, color: this.colorOf(row) },
      { text: `${s.service}${s.kind ? ` · ${s.kind}` : ""}`, muted: true },
      { text: `duration ${formatValue(s.duration, "ms")} · self ${formatValue(row.self, "ms")}` },
      { text: `starts at +${formatValue(s.start - m0, "ms")}`, muted: true },
    ];
    if (s.status === "error") lines.push({ text: "error", color: errorColor });
    const evs = s.events ?? [];
    for (let k = 0; k < Math.min(4, evs.length); k++) {
      const ev = evs[k], err = isErrorEvent(ev);
      lines.push({ text: `◆ ${ev.name} at +${formatValue(ev.time - m0, "ms")}`, color: err ? errorColor : undefined, muted: !err });
    }
    if (evs.length > 4) lines.push({ text: `+${evs.length - 4} more events`, muted: true });
    return lines;
  }
}

export function renderWaterfall(cx: Ctx2D, e: WaterfallEngine, theme: ChartTheme, path: PathFactory) {
  const font = fontOf(theme), rh = e.options.rowHeight, tl = e.timeline, m = e.model;
  const errColor = theme.error ?? ERROR_COLOR, bodyH = Math.max(0, e.height - e.header);
  e.updateTicks();
  fillBg(cx, theme.background, e.width, e.height);
  cx.font = font;
  const first = Math.max(0, Math.floor(e.scrollY / rh));
  const last = Math.min(e.rows.length - 1, Math.ceil((e.scrollY + bodyH) / rh));

  withClip(cx, 0, e.header, e.width, bodyH, () => {
    drawTimelineBodyChrome(cx, path, theme, {
      width: e.width, height: e.height, header: e.header, rowHeight: rh, first, last,
      rowTop: (i) => e.rowTop(i), ticks: e.ticks, toPx: (v) => e.toPx(v),
      minX: tl.left, maxX: tl.left + tl.width, dividerX: e.labelWidth, selected: e.selected >= 0 ? e.selected : undefined,
    });
    if (!m) return;
    const bars = new RectBatch(), errors = new RectBatch(), dots = new RectBatch();
    let crit = "", toggles = "", marks = "", errMarks = "";
    const bh = Math.max(4, Math.round(rh * 0.5));
    for (let i = first; i <= last; i++) {
      const row = e.rows[i], s = row.span, y = e.rowTop(i), cy = y + rh / 2;
      const a = e.toPx(s.start - m.start), b = e.toPx(s.start - m.start + s.duration);
      const l = Math.max(tl.left, a), rr = Math.min(tl.left + tl.width, Math.max(b, a + 1)), by = y + (rh - bh) / 2;
      if (rr > l) {
        const w = Math.max(1, rr - l);
        if (s.status === "error") {
          errors.add(errColor, l, by, w, bh);
          if (w > 2 * ERROR_EDGE && bh > 2 * ERROR_EDGE) bars.add(e.colorOf(row), l + ERROR_EDGE, by + ERROR_EDGE, w - 2 * ERROR_EDGE, bh - 2 * ERROR_EDGE);
        } else bars.add(e.colorOf(row), l, by, w, bh);
        if (e.options.criticalPath && e.critical.has(s.spanId)) crit += `M${r1(l)} ${r1(by + bh + 2)}H${r1(rr)}`;
      }
      if (s.events) for (const ev of s.events) {
        const x = e.toPx(ev.time - m.start);
        if (x < tl.left - 4 || x > tl.left + tl.width + 4) continue;
        const d = diamondPath(x, cy, 4);
        if (isErrorEvent(ev)) errMarks += d; else marks += d;
      }
      if (row.children) {
        const tx = 6 + row.depth * 14;
        toggles += row.collapsed ? `M${tx + 2} ${cy - 4}L${tx + 6} ${cy}L${tx + 2} ${cy + 4}Z` : `M${tx} ${cy - 2}L${tx + 8} ${cy - 2}L${tx + 4} ${cy + 2.5}Z`;
      }
    }
    errors.fill(cx, path); bars.fill(cx, path);
    if (crit) { cx.strokeStyle = theme.text; cx.lineWidth = 1.5; cx.globalAlpha = 0.6; cx.stroke(path(crit)); cx.globalAlpha = 1; }
    if (toggles) { cx.fillStyle = theme.muted; cx.fill(path(toggles)); }
    drawDiamonds(cx, path, marks, theme.surface, theme.text);
    drawDiamonds(cx, path, errMarks, theme.surface, errColor);
    cx.textBaseline = "middle";
    for (let i = first; i <= last; i++) {
      const row = e.rows[i], s = row.span, y = e.rowTop(i) + rh / 2, x = 20 + row.depth * 14;
      dots.add(e.colorOf(row), x, y - 4, 3, 8);
      const nameMax = e.labelWidth - x - 14;
      cx.textAlign = "left"; cx.fillStyle = s.status === "error" ? errColor : theme.text;
      const name = fitText(cx, font, s.name, nameMax);
      cx.fillText(name, r1(x + 8), r1(y));
      const used = measureCached(cx, font, name), svc = fitText(cx, font, s.service, nameMax - used - 8);
      if (svc) { cx.fillStyle = theme.muted; cx.fillText(svc, r1(x + 16 + used), r1(y)); }
      const label = formatValue(s.duration, "ms"), w = measureCached(cx, font, label);
      const a = e.toPx(s.start - m.start), b = e.toPx(s.start - m.start + s.duration);
      cx.fillStyle = theme.muted;
      if (b + 6 + w <= tl.left + tl.width && b >= tl.left - w) { cx.textAlign = "left"; cx.fillText(label, r1(Math.max(tl.left, b) + 6), r1(y)); }
      else if (a - 6 - w >= tl.left && a <= tl.left + tl.width + w) { cx.textAlign = "right"; cx.fillText(label, r1(Math.min(tl.left + tl.width, a) - 6), r1(y)); }
    }
    dots.fill(cx, path);
  });

  fillBg(cx, theme.background, e.width, e.header);
  cx.strokeStyle = theme.grid; cx.lineWidth = 1; cx.beginPath();
  cx.moveTo(0, e.header - 0.5); cx.lineTo(e.width, e.header - 0.5);
  if (e.mini > 0) { cx.moveTo(0, e.mini - 0.5); cx.lineTo(e.width, e.mini - 0.5); }
  cx.stroke();
  if (e.mini > 0) {
    const paths = e.miniCompiledPaths(path);
    const draw = () => { for (let i = 0; i < paths.length; i++) { cx.fillStyle = paths[i][0]; cx.fill(paths[i][1]); } };
    if (!e.zoomed) draw();
    else {
      const a = e.miniPx(e.v0), b = e.miniPx(e.v1);
      cx.globalAlpha = 0.3; draw(); cx.globalAlpha = 1;
      withClip(cx, r1(a), 0, r1(Math.max(1, b - a)), e.mini, draw);
      cx.strokeStyle = theme.selection; cx.lineWidth = 1.5;
      cx.beginPath(); cx.rect(r1(a), 2, r1(Math.max(2, b - a)), e.mini - 4); cx.stroke();
    }
  }
  const summary = m ? `${m.spans.length} spans · ${m.services.length} services · ${formatValue(m.duration, "ms")}` : "No trace";
  cx.fillStyle = theme.muted; cx.textBaseline = "middle"; cx.textAlign = "left";
  cx.fillText(fitText(cx, font, summary, e.labelWidth - 12), 6, r1(e.mini > 0 ? e.mini / 2 : e.header / 2));
  if (e.mini > 0 && e.zoomed) cx.fillText(`${formatValue(e.v1 - e.v0, "ms")} in view`, 6, r1(e.mini + e.axis / 2));
  drawTimelineTicks(cx, e.ticks, (v) => e.toPx(v), (v) => formatValue(v, "ms", e.tickStep), e.mini + e.axis / 2, tl.left, e.width - 2, font);
}

export function renderWaterfallOverlay(cx: Ctx2D, e: WaterfallEngine, theme: ChartTheme) {
  const tl = e.timeline, bodyH = Math.max(0, e.height - e.header), errColor = theme.error ?? ERROR_COLOR;
  withClip(cx, 0, e.header, e.width, bodyH, () => {
    if (e.hover >= 0) drawRowHover(cx, e.rowTop(e.hover), e.width, e.options.rowHeight, theme.text);
    if (e.selection) drawSelection(cx, e.selection.from, e.selection.to, e.header, bodyH, theme.selection, 0.14, false, tl.left, tl.left + tl.width);
  });
  if (e.miniSelection && e.mini > 2) drawSelection(cx, e.miniSelection.from, e.miniSelection.to, 1, e.mini - 2, theme.selection, 0.2, false, tl.left, tl.left + tl.width);
  if (!e.selection && e.hover >= 0 && e.pointer.x > e.labelWidth) drawTooltip(cx, theme, e.rowLines(e.hover, errColor), e.pointer.x, e.pointer.y, e.width, e.height);
}
