/** Service map: cross-service call graph, Sugiyama layered layout, hit testing and renderer. Pure TS. */
import { drawTooltip, fillBg, fitText, r1, roundRectPath, type TooltipLine } from "./draw";
import { ERROR_COLOR, withAlpha } from "./palette";
import { fontOf, measureCached, type Ctx2D, type PathFactory } from "./render";
import { formatValue } from "./scale";
import { TraceModel, type Span } from "./traces";
import type { ChartTheme } from "./types";

export interface ServiceNode {
  service: string; requests: number; errors: number; p50: number; p95: number; rate: number; entry: boolean;
}
export interface ServiceEdge {
  from: string; to: string; calls: number; errors: number; p50: number; p95: number; rate: number;
}
export interface ServiceGraph {
  nodes: ServiceNode[]; edges: ServiceEdge[]; traces: number; seconds: number;
}
export interface ServiceMapOptions { errorThreshold: number; edgeLabels: boolean; }
export interface PlacedNode {
  node: ServiceNode; index: number; layer: number; color: string; x: number; y: number; w: number; h: number;
}
export interface PlacedEdge {
  edge: ServiceEdge; index: number; from: PlacedNode; to: PlacedNode;
  pts: [number, number, number, number, number, number, number, number]; back: boolean;
}

interface Acc { first: number; n: number; errors: number; durations: number[]; entry: boolean }

function quantile(sorted: Float64Array, q: number) {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] : NaN;
}

function record(a: Acc, s: Span) {
  if (Number.isFinite(s.start) && s.start < a.first) a.first = s.start;
  a.n++;
  if (s.status === "error") a.errors++;
  if (Number.isFinite(s.duration)) a.durations.push(s.duration);
}

/** Builds the graph from traces: each one its spans, or a `TraceModel`. */
export function serviceGraph(traces: Iterable<readonly Span[] | TraceModel>): ServiceGraph {
  const nodes = new Map<string, Acc>();
  const edges = new Map<string, Acc & { from: string; to: string }>();
  let count = 0, t0 = Infinity, t1 = -Infinity;
  const getNode = (svc: string) => {
    let a = nodes.get(svc);
    if (!a) nodes.set(svc, (a = { first: Infinity, n: 0, errors: 0, durations: [], entry: false }));
    return a;
  };
  for (const tr of traces) {
    const isModel = tr instanceof TraceModel, spans = isModel ? tr.spans : tr;
    if (!spans.length) continue;
    count++;
    const byId = isModel ? null : new Map<string, Span>();
    let start = Infinity;
    for (let i = 0; i < spans.length; i++) {
      const s = spans[i];
      if (byId) byId.set(s.spanId, s);
      if (Number.isFinite(s.start) && s.start < start) start = s.start;
    }
    if (Number.isFinite(start)) { if (start < t0) t0 = start; if (start > t1) t1 = start; }
    const entered = new Set<string>(), fallback = new Map<string, Span>();
    for (let i = 0; i < spans.length; i++) {
      const s = spans[i];
      const p = isModel ? tr.parent(s) : (s.parentId !== undefined && s.parentId !== s.spanId ? byId!.get(s.parentId) : undefined);
      if (p && p.service === s.service) {
        const prev = fallback.get(s.service);
        if (!prev || (Number.isFinite(s.start) && (!Number.isFinite(prev.start) || s.start < prev.start))) fallback.set(s.service, s);
        continue;
      }
      entered.add(s.service);
      const node = getNode(s.service); record(node, s);
      if (!p) { node.entry = true; continue; }
      const key = `${p.service}\u0000${s.service}`;
      let edge = edges.get(key);
      if (!edge) edges.set(key, (edge = { from: p.service, to: s.service, first: Infinity, n: 0, errors: 0, durations: [], entry: false }));
      record(edge, s);
    }
    // Services appearing only in intra-service cycles still enter the graph (no dropped nodes or dangling edges).
    for (const [svc, s] of fallback) {
      if (entered.has(svc)) continue;
      const node = getNode(svc); record(node, s); node.entry = true;
    }
  }
  const seconds = count > 1 && Number.isFinite(t0) && Number.isFinite(t1) && t1 >= t0 ? (t1 - t0) / 1000 : 0;
  const stats = (a: Acc) => {
    const d = Float64Array.from(a.durations).sort();
    return { p50: quantile(d, 0.5), p95: quantile(d, 0.95), rate: seconds >= 1 ? a.n / seconds : NaN };
  };
  return {
    nodes: [...nodes].sort((a, b) => (a[1].first - b[1].first) || 0).map(([service, a]) => ({ service, requests: a.n, errors: a.errors, entry: a.entry, ...stats(a) })),
    edges: [...edges.values()].map((a) => ({ from: a.from, to: a.to, calls: a.n, errors: a.errors, ...stats(a) })),
    traces: count, seconds,
  };
}

export class ServiceMapEngine {
  width = 0; height = 0; selected = -1; hoverNode = -1; hoverEdge = -1; compact = false; pinned = false; fontSize = 11;
  options: ServiceMapOptions = { errorThreshold: 0.01, edgeLabels: true };
  graph: ServiceGraph = { nodes: [], edges: [], traces: 0, seconds: 0 };
  nodes: PlacedNode[] = []; edges: PlacedEdge[] = [];
  pointer = { x: 0, y: 0 }; errorColor = ERROR_COLOR;
  measure: (t: string) => number = (t) => t.length * 6;
  private layers: number[][] = []; private layerOf: number[] = [];
  private nodeIndex = new Map<string, number>(); private backEdges = new Set<number>();
  private adj: Set<number>[] = []; private outPlaced: PlacedEdge[][] = []; private inPlaced: PlacedEdge[][] = [];
  private edgeBoxes: [number, number, number, number][] = [];
  private palette: readonly string[] = []; private laidKey = "";

  setGraph(graph: ServiceGraph, palette: readonly string[]) {
    const prev = this.selected >= 0 ? this.graph.nodes[this.selected]?.service : undefined;
    this.graph = graph; this.palette = palette;
    this.nodes = []; this.edges = []; this.adj = []; this.outPlaced = []; this.inPlaced = []; this.edgeBoxes = [];
    this.rank();
    this.selected = prev === undefined ? -1 : this.indexOf(prev);
    this.hoverNode = -1; this.hoverEdge = -1; this.laidKey = "";
  }

  setPalette(palette: readonly string[]) { this.palette = palette; for (const n of this.nodes) n.color = palette[n.index % palette.length]; }
  setSize(width: number, height: number) { this.width = width; this.height = height; }
  indexOf(service: string) { const i = this.nodeIndex.get(service); return i !== undefined ? i : this.graph.nodes.findIndex((n) => n.service === service); }

  private rank() {
    const g = this.graph, n = g.nodes.length, idx = new Map(g.nodes.map((s, i) => [s.service, i]));
    this.nodeIndex = idx;
    const out: number[][] = Array.from({ length: n }, () => []), into: number[][] = Array.from({ length: n }, () => []);
    const eFrom: number[] = [], eTo: number[] = [];
    for (let i = 0; i < g.edges.length; i++) {
      const fi = idx.get(g.edges[i].from), ti = idx.get(g.edges[i].to);
      eFrom.push(fi ?? -1); eTo.push(ti ?? -1);
      if (fi !== undefined && ti !== undefined) { out[fi].push(i); into[ti].push(i); }
    }
    const back = new Set<number>(), state = new Uint8Array(n);
    const visit = (start: number) => {
      const stV = [start], stK = [0]; state[start] = 1;
      while (stV.length) {
        const last = stV.length - 1, v = stV[last], k = stK[last];
        if (k < out[v].length) {
          const ei = out[v][stK[last]++], w = eTo[ei];
          if (w < 0) continue;
          if (state[w] === 1) back.add(ei);
          else if (state[w] === 0) { state[w] = 1; stV.push(w); stK.push(0); }
        } else { state[v] = 2; stV.pop(); stK.pop(); }
      }
    };
    for (let i = 0; i < n; i++) if (!state[i] && (g.nodes[i].entry || !into[i].length)) visit(i);
    for (let i = 0; i < n; i++) if (!state[i]) visit(i);
    this.backEdges = back;
    const layer = new Array<number>(n).fill(0), indeg = new Int32Array(n), queue: number[] = [];
    for (let i = 0; i < g.edges.length; i++) if (!back.has(i) && eFrom[i] >= 0 && eTo[i] >= 0) indeg[eTo[i]]++;
    for (let i = 0; i < n; i++) if (!indeg[i]) queue.push(i);
    for (let q = 0; q < queue.length; q++) {
      const v = queue[q];
      for (const ei of out[v]) {
        if (back.has(ei)) continue;
        const w = eTo[ei]; if (w < 0) continue;
        if (layer[v] + 1 > layer[w]) layer[w] = layer[v] + 1;
        if (--indeg[w] === 0) queue.push(w);
      }
    }
    this.layerOf = layer;
    const layers: number[][] = [];
    for (let i = 0; i < n; i++) (layers[layer[i]] ??= []).push(i);
    for (let l = 0; l < layers.length; l++) layers[l] ??= [];
    if (layers.length > 1) {
      const pos = new Float64Array(n), bary = new Float64Array(n);
      for (const ls of layers) for (let k = 0; k < ls.length; k++) pos[ls[k]] = k;
      for (let sweep = 0; sweep < 4; sweep++) {
        const down = sweep % 2 === 0, start = down ? 1 : layers.length - 2, end = down ? layers.length : -1, step = down ? 1 : -1;
        for (let l = start; l !== end; l += step) {
          const ls = layers[l];
          for (const v of ls) {
            const es = down ? into[v] : out[v]; let sum = 0, cnt = 0;
            for (const ei of es) if (!back.has(ei)) { sum += pos[down ? eFrom[ei] : eTo[ei]]; cnt++; }
            bary[v] = cnt ? sum / cnt : pos[v];
          }
          ls.sort((a, b) => bary[a] - bary[b] || a - b);
          for (let k = 0; k < ls.length; k++) pos[ls[k]] = k;
        }
      }
    }
    this.layers = layers;
  }

  layout(fontSize = this.fontSize) {
    const key = `${this.width}|${this.height}|${fontSize}`;
    if (key === this.laidKey) return;
    this.laidKey = key;
    const g = this.graph, pad = 12, cols = Math.max(1, this.layers.length), across = Math.max(0, this.width - pad * 2);
    let w = (across - (cols - 1) * 28) / cols;
    if (w < 64) w = (across - (cols - 1) * 14) / cols;
    const maxW = cols > 1 ? Math.floor(across / cols) : across;
    w = Math.floor(Math.max(Math.min(36, Math.max(1, maxW)), Math.min(180, w)));
    const span = Math.max(0, across - w);
    const validEdges: { edge: ServiceEdge; fi: number; ti: number; back: boolean }[] = [];
    let backCount = 0;
    for (let i = 0; i < g.edges.length; i++) {
      const edge = g.edges[i], fi = this.nodeIndex.get(edge.from), ti = this.nodeIndex.get(edge.to);
      if (fi === undefined || ti === undefined) continue;
      const back = this.backEdges.has(i) || (this.layerOf[fi] ?? 0) >= (this.layerOf[ti] ?? 0);
      if (back) backCount++;
      validEdges.push({ edge, fi, ti, back });
    }
    const below = backCount > 0 ? Math.min(48, 22 + Math.min(backCount - 1, 4) * 7) : 0;
    const room = this.height - pad * 2 - below, tallest = this.layers.reduce((m, ls) => Math.max(m, ls.length), 0);
    const two = Math.round(fontSize * 1.45 * 2 + 14);
    this.compact = tallest * two + Math.max(0, tallest - 1) * 6 > room;
    const h = this.compact ? Math.round(fontSize * 1.45 + 12) : two, avail = Math.max(h, room), n = g.nodes.length;
    this.nodes = g.nodes.map((node, index) => ({ node, index, layer: this.layerOf[index] ?? 0, color: this.palette[index % this.palette.length] ?? "#888888", x: 0, y: 0, w, h }));
    this.layers.forEach((ls, l) => {
      const x = pad + (cols > 1 ? (span * l) / (cols - 1) : span / 2), m = ls.length;
      const gap = m > 1 ? Math.max(4, Math.min(40, (avail - m * h) / (m - 1))) : 0;
      let y = pad + Math.max(0, (avail - (m * h + (m - 1) * gap)) / 2);
      for (const v of ls) { const p = this.nodes[v]; p.x = Math.round(x); p.y = Math.round(y); y += h + gap; }
    });
    const bottom = this.nodes.reduce((b, p) => Math.max(b, p.y + p.h), 0);
    const minLow = Math.min(bottom + 12, Math.max(pad, this.height - 6)), maxLow = Math.max(minLow, this.height - 6);
    const backStep = backCount > 1 ? Math.min(8, (maxLow - minLow) / (backCount - 1)) : 0;
    let backIdx = 0;
    this.adj = Array.from({ length: n }, () => new Set<number>());
    this.outPlaced = Array.from({ length: n }, () => []); this.inPlaced = Array.from({ length: n }, () => []);
    this.edgeBoxes = [];
    this.edges = validEdges.map(({ edge, fi, ti, back }, index) => {
      const from = this.nodes[fi], to = this.nodes[ti];
      const pts: PlacedEdge["pts"] = !back
        ? (() => { const x1 = from.x + from.w, y1 = from.y + from.h / 2, x2 = to.x - 6, y2 = to.y + to.h / 2, dx = Math.max(20, (x2 - x1) / 2); return [x1, y1, x1 + dx, y1, x2 - dx, y2, x2, y2]; })()
        : (() => { const x1 = from.x + from.w * 0.6, y1 = from.y + from.h, x2 = to.x + to.w * 0.4, y2 = to.y + to.h + 6, low = minLow + backIdx++ * backStep; return [x1, y1, x1, low, x2, low, x2, y2]; })();
      const pe: PlacedEdge = { edge, index, from, to, pts, back };
      this.adj[fi].add(ti); this.adj[ti].add(fi); this.outPlaced[fi].push(pe); this.inPlaced[ti].push(pe);
      this.edgeBoxes.push([Math.min(pts[0], pts[2], pts[4], pts[6]), Math.min(pts[1], pts[3], pts[5], pts[7]), Math.max(pts[0], pts[2], pts[4], pts[6]), Math.max(pts[1], pts[3], pts[5], pts[7])]);
      return pe;
    });
  }

  nodeAt(x: number, y: number) {
    for (let i = this.nodes.length - 1; i >= 0; i--) { const p = this.nodes[i]; if (x >= p.x && x <= p.x + p.w && y >= p.y && y <= p.y + p.h) return i; }
    return -1;
  }

  edgeAt(x: number, y: number) {
    let best = -1, bestD2 = 25;
    for (let i = 0; i < this.edges.length; i++) {
      const box = this.edgeBoxes[i];
      if (x < box[0] - 5 || x > box[2] + 5 || y < box[1] - 5 || y > box[3] + 5) continue;
      const p = this.edges[i].pts; let px = p[0], py = p[1];
      for (let k = 1; k <= 20; k++) {
        const t = k * 0.05, u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
        const qx = a * p[0] + b * p[2] + c * p[4] + d * p[6], qy = a * p[1] + b * p[3] + c * p[5] + d * p[7];
        const dx = qx - px, dy = qy - py, l = dx * dx + dy * dy;
        const s = l ? Math.max(0, Math.min(1, ((x - px) * dx + (y - py) * dy) / l)) : 0;
        const ex = x - (px + s * dx), ey = y - (py + s * dy), d2 = ex * ex + ey * ey;
        if (d2 < bestD2) { bestD2 = d2; best = this.edges[i].index; }
        px = qx; py = qy;
      }
    }
    return best;
  }

  failing(errors: number, total: number) { return total > 0 && errors / total >= this.options.errorThreshold && errors > 0; }
  get focus() { return this.hoverNode >= 0 ? this.hoverNode : this.selected; }
  edgeLit(i: number) { const f = this.focus; if (this.hoverEdge >= 0) return i === this.hoverEdge; if (f < 0) return true; const e = this.edges[i]; return e.from.index === f || e.to.index === f; }
  nodeLit(i: number) { const f = this.focus; if (this.hoverEdge >= 0) { const e = this.edges[this.hoverEdge]; return e.from.index === i || e.to.index === i; } return f < 0 || f === i || (this.adj[f]?.has(i) ?? false); }
  rateText(rate: number, n: number, noun: string) { return rate === rate ? `${formatValue(rate, "short")} ${noun}/s` : `${n.toLocaleString()} ${noun === "req" ? "requests" : "calls"}`; }

  neighbor(dir: "left" | "right" | "up" | "down" | "first" | "last"): number {
    const s = this.selected;
    if (dir === "first") return this.layers[0]?.[0] ?? -1;
    if (dir === "last") { const ls = this.layers[this.layers.length - 1]; return ls?.[ls.length - 1] ?? -1; }
    if (s < 0) return this.layers[0]?.[0] ?? -1;
    if (dir === "up" || dir === "down") {
      const ls = this.layers[this.layerOf[s]];
      return ls && ls.length ? ls[Math.max(0, Math.min(ls.length - 1, ls.indexOf(s) + (dir === "down" ? 1 : -1)))] : -1;
    }
    const list = dir === "right" ? this.outPlaced[s] : this.inPlaced[s];
    if (!list) return s;
    let best = -1, calls = -1;
    for (const e of list) if (e.edge.calls > calls) { calls = e.edge.calls; best = dir === "right" ? e.to.index : e.from.index; }
    return best >= 0 ? best : s;
  }

  nodeLines(i: number, errorColor = this.errorColor): TooltipLine[] {
    const p = this.nodes[i]; if (!p) return [];
    const n = p.node, lines: TooltipLine[] = [{ text: n.service, color: p.color }];
    if (n.entry) lines.push({ text: "entry point", muted: true });
    lines.push({ text: `${this.rateText(n.rate, n.requests, "req")} · ${n.requests.toLocaleString()} in ${this.graph.traces.toLocaleString()} traces` });
    lines.push({ text: `p50 ${formatValue(n.p50, "ms")} · p95 ${formatValue(n.p95, "ms")}` });
    if (n.errors) lines.push({ text: `${n.errors.toLocaleString()} failed (${formatValue(n.errors / n.requests, "percentunit")})`, color: errorColor });
    const callers = (this.inPlaced[i] ?? []).map((e) => e.from.node.service), callees = (this.outPlaced[i] ?? []).map((e) => e.to.node.service);
    if (callers.length) lines.push({ text: `called by ${callers.join(", ")}`, muted: true });
    if (callees.length) lines.push({ text: `calls ${callees.join(", ")}`, muted: true });
    return lines;
  }

  edgeLines(i: number, errorColor = this.errorColor): TooltipLine[] {
    const e = this.edges[i]; if (!e) return [];
    const d = e.edge, lines: TooltipLine[] = [
      { text: `${d.from} → ${d.to}`, color: e.to.color },
      { text: `${this.rateText(d.rate, d.calls, "call")} · ${d.calls.toLocaleString()} calls` },
      { text: `p50 ${formatValue(d.p50, "ms")} · p95 ${formatValue(d.p95, "ms")}` },
    ];
    if (d.errors) lines.push({ text: `${d.errors.toLocaleString()} failed (${formatValue(d.errors / d.calls, "percentunit")})`, color: errorColor });
    return lines;
  }
}

function bezier(p: PlacedEdge["pts"], t: number): [number, number] {
  const u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return [a * p[0] + b * p[2] + c * p[4] + d * p[6], a * p[1] + b * p[3] + c * p[5] + d * p[7]];
}

function arrow(p: PlacedEdge["pts"], size: number) {
  const x = p[6], y = p[7]; let dx = x - p[4], dy = y - p[5];
  const l = Math.hypot(dx, dy) || 1; dx /= l; dy /= l;
  const tx = x + dx * 6, ty = y + dy * 6, bx = tx - dx * size, by = ty - dy * size, nx = -dy * size * 0.55, ny = dx * size * 0.55;
  return `M${r1(tx)} ${r1(ty)}L${r1(bx + nx)} ${r1(by + ny)}L${r1(bx - nx)} ${r1(by - ny)}Z`;
}

export function renderServiceMap(cx: Ctx2D, e: ServiceMapEngine, theme: ChartTheme, path: PathFactory) {
  e.layout(theme.fontSize);
  const red = theme.error ?? ERROR_COLOR, font = fontOf(theme), fs = theme.fontSize;
  e.errorColor = red;
  fillBg(cx, theme.background, e.width, e.height);
  cx.font = font;
  if (!e.nodes.length) { cx.fillStyle = theme.muted; cx.textAlign = "center"; cx.textBaseline = "middle"; cx.fillText("No services", r1(e.width / 2), r1(e.height / 2)); return; }
  const maxCalls = e.edges.reduce((m, x) => Math.max(m, x.edge.calls), 1);
  cx.lineCap = "round";
  for (const lit of [false, true]) {
    for (const x of e.edges) {
      if (e.edgeLit(x.index) !== lit) continue;
      const color = e.failing(x.edge.errors, x.edge.calls) ? red : theme.muted, p = x.pts;
      cx.globalAlpha = lit ? (e.focus >= 0 || e.hoverEdge >= 0 ? 0.95 : 0.7) : 0.18;
      cx.strokeStyle = color; cx.lineWidth = 1 + 3 * Math.sqrt(x.edge.calls / maxCalls);
      if (x.back) cx.setLineDash([4, 3]);
      cx.stroke(path(`M${r1(p[0])} ${r1(p[1])}C${r1(p[2])} ${r1(p[3])} ${r1(p[4])} ${r1(p[5])} ${r1(p[6])} ${r1(p[7])}`));
      if (x.back) cx.setLineDash([]);
      cx.fillStyle = color; cx.fill(path(arrow(p, 7)));
    }
  }
  cx.globalAlpha = 1;
  if (e.options.edgeLabels) {
    const lblFont = `${Math.max(9, fs - 1)}px ${theme.fontFamily}`, lh = fs * 1.2;
    cx.font = lblFont; cx.textAlign = "center"; cx.textBaseline = "middle";
    const placed: [number, number, number, number][] = [];
    for (const x of e.edges.filter((x) => e.edgeLit(x.index)).sort((a, b) => b.edge.calls - a.edge.calls)) {
      const d = x.edge, text = d.rate === d.rate ? `${formatValue(d.rate, "short")}/s` : d.calls.toLocaleString(), w = measureCached(cx, lblFont, text) + 6;
      let at: [number, number] | null = null;
      for (const t of [0.5, 0.72, 0.28]) {
        const [px, py] = bezier(x.pts, t), x0 = px - w / 2, y0 = py - lh / 2, x1 = px + w / 2, y1 = py + lh / 2;
        if (!placed.some((b) => x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1]) && !e.nodes.some((p) => x0 < p.x + p.w && x1 > p.x && y0 < p.y + p.h && y1 > p.y)) {
          placed.push([x0, y0, x1, y1]); at = [px, py]; break;
        }
      }
      if (!at) continue;
      cx.globalAlpha = 0.9; cx.fillStyle = theme.surface; cx.fillRect(r1(at[0] - w / 2), r1(at[1] - fs * 0.6), r1(w), r1(lh));
      cx.globalAlpha = 1; cx.fillStyle = e.failing(d.errors, d.calls) ? red : theme.muted; cx.fillText(text, r1(at[0]), r1(at[1]));
    }
    cx.font = font;
  }
  const lh = Math.round(fs * 1.45), borderMuted = withAlpha(theme.muted, 0.5);
  for (const p of e.nodes) {
    const n = p.node, bad = e.failing(n.errors, n.requests), sel = p.index === e.selected;
    cx.globalAlpha = e.nodeLit(p.index) ? 1 : 0.35;
    cx.fillStyle = theme.surface; roundRectPath(cx, p.x, p.y, p.w, p.h, 6); cx.fill();
    cx.strokeStyle = sel ? theme.selection : bad ? red : borderMuted; cx.lineWidth = sel || bad ? 1.5 : 1;
    roundRectPath(cx, p.x + 0.5, p.y + 0.5, p.w - 1, p.h - 1, 6); cx.stroke();
    const narrow = p.w < 90, tx = p.x + (narrow ? 9 : 13), room = p.x + p.w - (narrow ? 4 : 8) - tx;
    cx.fillStyle = p.color; cx.fillRect(p.x + (narrow ? 3 : 4), p.y + 6, 3, p.h - 12);
    const ty = p.y + (p.h - lh * (e.compact ? 1 : 2) + (lh - fs)) / 2;
    const share = n.errors ? formatValue(n.errors / n.requests, "percentunit") : "";
    cx.textAlign = "left"; cx.textBaseline = "top";
    if (e.compact) {
      const shareW = share ? measureCached(cx, font, share) + 6 : 0;
      const withShare = !!share && measureCached(cx, font, n.service) + shareW <= room;
      cx.fillStyle = theme.text; cx.fillText(fitText(cx, font, n.service, withShare ? room - shareW : room), r1(tx), r1(ty));
      if (withShare) { cx.fillStyle = red; cx.textAlign = "right"; cx.fillText(share, r1(tx + room), r1(ty)); }
      continue;
    }
    cx.fillStyle = theme.text; cx.fillText(fitText(cx, font, n.service, room), r1(tx), r1(ty));
    const err = share ? ` · ${share}` : "", errW = err ? measureCached(cx, font, err) : 0;
    const rate = n.rate === n.rate ? `${formatValue(n.rate, "short")}/s` : n.requests.toLocaleString(), full = `${rate} · ${formatValue(n.p95, "ms")}`;
    const main = measureCached(cx, font, full) + errW <= room ? full : measureCached(cx, font, rate) + errW <= room ? rate : fitText(cx, font, rate, room);
    cx.fillStyle = theme.muted; cx.fillText(main, r1(tx), r1(ty + lh));
    if (err && main && measureCached(cx, font, main) + errW <= room) { cx.fillStyle = red; cx.fillText(err, r1(tx + measureCached(cx, font, main)), r1(ty + lh)); }
  }
  cx.globalAlpha = 1;
}

export function renderServiceMapOverlay(cx: Ctx2D, e: ServiceMapEngine, theme: ChartTheme) {
  const red = theme.error ?? ERROR_COLOR;
  if (e.hoverNode >= 0) drawTooltip(cx, theme, e.nodeLines(e.hoverNode, red), e.pointer.x, e.pointer.y, e.width, e.height);
  else if (e.hoverEdge >= 0) drawTooltip(cx, theme, e.edgeLines(e.hoverEdge, red), e.pointer.x, e.pointer.y, e.width, e.height);
  else if (e.pinned && e.selected >= 0) { const p = e.nodes[e.selected]; if (p) drawTooltip(cx, theme, e.nodeLines(e.selected, red), p.x + p.w / 2, p.y + p.h, e.width, e.height); }
}
