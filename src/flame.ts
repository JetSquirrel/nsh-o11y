/** Flame graph engine and two-layer renderer: icicle/flame layout, diff coloring, keyboard cursor. Pure TS. */
import { drawTooltip, fillBatchedPaths, fillBg, fitText, hashString, r1, RectBatch, ScrollState, type TooltipLine } from "./draw";
import { hex2, withAlpha } from "./palette";
import { diffRatio, type ProfileNode } from "./profile";
import { fontOf, type Ctx2D, type PathFactory } from "./render";
import { formatValue, type Unit } from "./scale";
import type { ChartTheme } from "./types";

export interface FlameFrame { node: ProfileNode; x: number; w: number; depth: number; above: boolean; }

const SORT_SYM = Symbol.for("nsh.profile.sort"), SORT_GEN = Symbol.for("nsh.profile.gen"), SHADES = 18, DIFF_STEPS = 6;

function hsl(h: number, s: number, l: number) {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => { const k = (n + h / 30) % 12; return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return `#${hex2(f(0) * 255)}${hex2(f(8) * 255)}${hex2(f(4) * 255)}`;
}

const WARM_LIGHT = Array.from({ length: SHADES }, (_, i) => hsl(6 + (i * 44) / SHADES, 0.82, 0.62 + ((i * 7) % 5) * 0.025));
const WARM_DARK = Array.from({ length: SHADES }, (_, i) => hsl(6 + (i * 44) / SHADES, 0.62, 0.5 + ((i * 7) % 5) * 0.02));
const diffRamp = (dark: boolean) => Array.from({ length: DIFF_STEPS * 2 + 1 }, (_, i) => {
  const t = (i - DIFF_STEPS) / DIFF_STEPS, a = Math.abs(t);
  return a === 0 ? (dark ? hsl(30, 0.06, 0.62) : hsl(30, 0.08, 0.86)) : hsl(t > 0 ? 2 : 212, 0.35 + 0.45 * a, dark ? 0.66 - 0.16 * a : 0.86 - 0.26 * a);
});
const DIFF_LIGHT = diffRamp(false), DIFF_DARK = diffRamp(true);

export function diffColor(ratio: number, dark = false): string {
  const ramp = dark ? DIFF_DARK : DIFF_LIGHT;
  if (Number.isNaN(ratio) || Math.abs(ratio) < 0.05) return ramp[DIFF_STEPS];
  const k = Math.min(DIFF_STEPS, Math.max(1, Math.round(Math.min(1, Math.abs(ratio)) * DIFF_STEPS)));
  return ramp[DIFF_STEPS + (ratio > 0 ? k : -k)];
}

export function colorKey(name: string) {
  const p = name.indexOf("("), n = p > 0 ? name.slice(0, p) : name;
  for (const sep of ["::", "/", "."]) { const i = n.lastIndexOf(sep); if (i > 0) return n.slice(0, i); }
  return n;
}

export class FlameEngine {
  width = 0; height = 0; rowHeight = 18; maxDepth = 0; dark = false; diffThreshold = 0.25;
  direction: "down" | "up" = "down"; colorBy: "module" | "name" = "module"; unit: Unit = "short"; highlight = "";
  root: ProfileNode | null = null; focus: ProfileNode | null = null; cursor: ProfileNode | null = null;
  frames: FlameFrame[] = []; hover: FlameFrame | null = null; pointer = { x: 0, y: 0 };
  private scroll = new ScrollState(); private colorCache = new Map<string, string>();
  private cacheDark = false; private cacheMode: "module" | "name" = "module";
  private laidRoot: ProfileNode | null = null; private laidFocus: ProfileNode | null = null; private laidWidth = -1; private laidGen = -1;
  /** @internal */ _pathCache: { key: string; factory: PathFactory; focus: ProfileNode | null; root: ProfileNode | null; dim: [string, unknown][]; solid: [string, unknown][]; labels: FlameFrame[]; labelY: number[]; labelHit: boolean[] } | null = null;

  get scrollY() { return this.scroll.y; } set scrollY(v: number) { this.scroll.y = v; }
  get contentHeight() { return (this.maxDepth + 1) * this.rowHeight; }
  setRoot(root: ProfileNode | null) { this.root = this.focus = root; this.cursor = this.hover = this._pathCache = null; this.scroll.y = 0; this.laidWidth = -1; }
  setSize(width: number, height: number) { this.width = width; this.height = height; this.clampScroll(); }
  clampScroll() { this.scroll.clamp(this.contentHeight, this.height); }
  scrollBy(dy: number) { this.scroll.by(this.direction === "down" ? dy : -dy, this.contentHeight, this.height); }
  yOf(d: number) { return this.direction === "down" ? d * this.rowHeight - this.scroll.y : this.height - (d + 1) * this.rowHeight + this.scroll.y; }

  layout() {
    const f = this.focus ?? this.root, gen = this.root ? ((this.root as { [SORT_GEN]?: number })[SORT_GEN] ?? 0) : -1;
    if (f === this.laidFocus && this.root === this.laidRoot && this.width === this.laidWidth && gen === this.laidGen) { this.clampScroll(); return; }
    this.laidRoot = this.root; this.laidFocus = f; this.laidWidth = this.width; this.laidGen = gen;
    const out: FlameFrame[] = []; this.maxDepth = 0;
    if (!f || !this.root || this.width <= 0) { this.frames = out; return; }
    for (let p = f.parent; p; p = p.parent) { out.push({ node: p, x: 0, w: this.width, depth: p.depth, above: true }); if (p.depth > this.maxDepth) this.maxDepth = p.depth; }
    out.reverse();
    const min = 0.35, scale = f.value > 0 && Number.isFinite(f.value) ? this.width / f.value : 0;
    const byVal = (this.root as { [SORT_SYM]?: string })[SORT_SYM] === "value";
    if (f.value * scale >= min) {
      const stN: ProfileNode[] = [f], stX: number[] = [0], stW: number[] = [f.value * scale];
      while (stN.length) {
        const n = stN.pop()!, x = stX.pop()!, w = stW.pop()!;
        out.push({ node: n, x, w, depth: n.depth, above: false });
        if (n.depth > this.maxDepth) this.maxDepth = n.depth;
        for (let i = 0, cx = x, kids = n.children; i < kids.length; i++) {
          const c = kids[i], cw = c.value * scale;
          if (cw < min) { if (byVal) break; cx += cw; continue; }
          stN.push(c); stX.push(cx); stW.push(cw); cx += cw;
        }
      }
    }
    this.frames = out; this.clampScroll();
  }

  frameAt(x: number, y: number): FlameFrame | null {
    const d = this.direction === "down" ? Math.floor((y + this.scroll.y) / this.rowHeight) : Math.floor((this.height - y + this.scroll.y) / this.rowHeight);
    for (const fr of this.frames) if (fr.depth === d && x >= fr.x && x < fr.x + fr.w) return fr;
    return null;
  }

  zoomTo(n: ProfileNode | null) {
    if (n && n.value <= 0) return;
    this.focus = n ?? this.root; this.hover = null;
    if (this.cursor && !this.inFocus(this.cursor)) this.cursor = this.focus;
  }

  inFocus(n: ProfileNode) {
    const f = this.focus; if (!f) return false;
    for (let p: ProfileNode | null = n; p; p = p.parent) if (p === f) return true;
    for (let p = f.parent; p; p = p.parent) if (p === n) return true;
    return false;
  }

  moveCursor(dir: "parent" | "child" | "prev" | "next"): boolean {
    const c = this.cursor ?? this.focus ?? this.root; if (!c) return false;
    if (!this.cursor) { this.cursor = c; return true; }
    let next: ProfileNode | null = null;
    if (dir === "parent") next = c.parent;
    else if (dir === "child") { for (const ch of c.children) if (ch.value > 0 && (!next || ch.value > next.value)) next = ch; }
    else { const row = this.row(c.depth), i = row.indexOf(c); next = i < 0 ? null : row[i + (dir === "next" ? 1 : -1)] ?? null; }
    if (!next) return false;
    this.cursor = next;
    if (!this.inFocus(next)) this.focus = this.root;
    return true;
  }

  private row(d: number): ProfileNode[] {
    const f = this.focus ?? this.root; if (!f) return [];
    if (d <= f.depth) { let n: ProfileNode | null = f; while (n && n.depth > d) n = n.parent; return n ? [n] : []; }
    let level: ProfileNode[] = [f];
    for (let k = f.depth; k < d && level.length; k++) {
      const next: ProfileNode[] = [];
      for (const n of level) for (const ch of n.children) if (ch.value > 0) next.push(ch);
      level = next;
    }
    return level;
  }

  frameOf(n: ProfileNode | null) { return n ? this.frames.find((fr) => fr.node === n) ?? null : null; }
  revealDepth(d: number) { const y = this.yOf(d); if (y < 0) this.scrollBy(y); else if (y + this.rowHeight > this.height) this.scrollBy(y + this.rowHeight - this.height); }
  matches(n: ProfileNode) { const h = this.highlight.trim().toLowerCase(); return !!h && n.name.toLowerCase().indexOf(h) >= 0; }

  private shares(n: ProfileNode): [number, number] | null {
    const r = this.root;
    return !r || r.baseline === undefined || n.baseline === undefined ? null : [r.value > 0 ? n.value / r.value : 0, r.baseline > 0 ? n.baseline / r.baseline : 0];
  }

  diffOf(n: ProfileNode) { const sh = this.shares(n); return !sh || Math.abs(sh[0] - sh[1]) * 100 < this.diffThreshold ? 0 : diffRatio(n, this.root!); }

  colorOf(n: ProfileNode) {
    if (this.root && this.root.baseline !== undefined) return diffColor(this.diffOf(n), this.dark);
    const map = this.warmMap(); let c = map.get(n.name);
    if (!c) {
      const ramp = this.dark ? WARM_DARK : WARM_LIGHT;
      c = ramp[hashString(this.colorBy === "module" ? colorKey(n.name) : n.name) % ramp.length];
      if (map.size > 8192) map.clear();
      map.set(n.name, c);
    }
    return c;
  }

  /** @internal */ warmMap(): Map<string, string> {
    if (this.dark !== this.cacheDark || this.colorBy !== this.cacheMode) { this.colorCache.clear(); this.cacheDark = this.dark; this.cacheMode = this.colorBy; }
    return this.colorCache;
  }

  frameLines(fr: FlameFrame): TooltipLine[] {
    const total = this.root?.value || 1, n = fr.node, pct = (v: number) => `${((v / total) * 100).toFixed(v / total >= 0.1 ? 1 : 2)}%`;
    const lines: TooltipLine[] = [
      { text: n.name, color: this.colorOf(n) },
      { text: `total ${formatValue(n.value, this.unit)} · ${pct(n.value)}` },
      { text: `self ${formatValue(n.self, this.unit)} · ${pct(n.self)}`, muted: true },
    ];
    if (this.focus && this.focus !== this.root && !fr.above) lines.push({ text: `${((n.value / (this.focus.value || 1)) * 100).toFixed(1)}% of ${this.focus.name}`, muted: true });
    const sh = this.shares(n);
    if (sh) {
      const a = sh[0] * 100, b = sh[1] * 100, d = a - b;
      lines.push({ text: `${b.toFixed(1)}% → ${a.toFixed(1)}% (${d >= 0 ? "+" : "−"}${Math.abs(d).toFixed(1)} pts)`, color: diffColor(this.diffOf(n), this.dark) });
      lines.push({ text: `baseline ${formatValue(n.baseline!, this.unit)} · self ${formatValue(n.baselineSelf ?? 0, this.unit)}`, muted: true });
    }
    return lines;
  }
}

export function renderFlame(cx: Ctx2D, e: FlameEngine, theme: ChartTheme, path: PathFactory) {
  const font = fontOf(theme), rh = e.rowHeight, h = e.height;
  fillBg(cx, theme.background, e.width, h);
  const needle = e.highlight.trim().toLowerCase(), searching = needle.length > 0, off = withAlpha(theme.muted, 0.22);
  const isDiff = !!(e.root && e.root.baseline !== undefined), gen = e.root ? ((e.root as { [SORT_GEN]?: number })[SORT_GEN] ?? 0) : -1;
  const key = `${e.width}|${h}|${rh}|${e.direction}|${e.scrollY}|${needle}|${e.dark ? 1 : 0}|${e.colorBy}|${isDiff ? e.diffThreshold : -1}|${off}|${gen}`;
  let pc = e._pathCache;
  if (!pc || pc.key !== key || pc.factory !== path || pc.focus !== (e.focus ?? e.root) || pc.root !== e.root) {
    const cmap = isDiff ? null : e.warmMap(), solid = new RectBatch(), dim = new RectBatch();
    const y0 = e.direction === "down" ? -e.scrollY : h - rh + e.scrollY, dy = e.direction === "down" ? rh : -rh;
    const labels: FlameFrame[] = [], labelY: number[] = [], labelHit: boolean[] = [];
    for (let i = 0; i < e.frames.length; i++) {
      const fr = e.frames[i], y = y0 + fr.depth * dy;
      if (y + rh < 0 || y > h) continue;
      const hit = !searching || fr.node.name.toLowerCase().indexOf(needle) >= 0;
      const color = hit ? (cmap ? cmap.get(fr.node.name) ?? e.colorOf(fr.node) : e.colorOf(fr.node)) : off;
      (fr.above ? dim : solid).add(color, fr.x, y + 0.5, fr.w - (fr.w > 3 ? 0.5 : 0), rh - 1);
      if (fr.w >= 26) { labels.push(fr); labelY.push(y); labelHit.push(hit); }
    }
    pc = e._pathCache = { key, factory: path, focus: e.focus ?? e.root, root: e.root, dim: dim.compile(path), solid: solid.compile(path), labels, labelY, labelHit };
  }
  fillBatchedPaths(cx, pc.dim, 0.45);
  fillBatchedPaths(cx, pc.solid);
  cx.font = font; cx.textAlign = "left"; cx.textBaseline = "middle";
  for (let i = 0; i < pc.labels.length; i++) {
    const fr = pc.labels[i], label = fitText(cx, font, fr.node.name, fr.w - 8);
    if (!label) continue;
    cx.fillStyle = pc.labelHit[i] ? "#1c1a17" : theme.muted; cx.globalAlpha = fr.above ? 0.7 : 1;
    cx.fillText(label, r1(fr.x + 4), r1(pc.labelY[i] + rh / 2));
  }
  cx.globalAlpha = 1;
}

export function renderFlameOverlay(cx: Ctx2D, e: FlameEngine, theme: ChartTheme) {
  const kc = e.frameOf(e.cursor);
  if (kc) {
    const y = e.yOf(kc.depth);
    cx.strokeStyle = theme.selection; cx.lineWidth = 2;
    cx.beginPath(); cx.rect(r1(kc.x + 1), r1(y + 1.5), r1(Math.max(1, kc.w - 2)), e.rowHeight - 3); cx.stroke();
    if (!e.hover) drawTooltip(cx, theme, e.frameLines(kc), kc.x + Math.min(kc.w, 40), y + e.rowHeight / 2, e.width, e.height);
  }
  const fr = e.hover; if (!fr) return;
  const y = e.yOf(fr.depth);
  cx.strokeStyle = theme.text; cx.lineWidth = 1.5;
  cx.beginPath(); cx.rect(r1(fr.x + 0.75), r1(y + 1.25), r1(Math.max(1, fr.w - 1.5)), e.rowHeight - 2.5); cx.stroke();
  drawTooltip(cx, theme, e.frameLines(fr), e.pointer.x, e.pointer.y, e.width, e.height);
}
