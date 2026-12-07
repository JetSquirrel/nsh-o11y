/** A trace: spans as a forest, flattened into waterfall rows with self time and critical path. Pure TS. */

export interface SpanEvent { time: number; name: string; attributes?: Record<string, string | number | boolean>; }
export interface Span {
  spanId: string; parentId?: string; name: string; service: string; start: number; duration: number;
  status?: "ok" | "error" | "unset"; kind?: "server" | "client" | "internal" | "producer" | "consumer";
  attributes?: Record<string, string | number | boolean>; events?: SpanEvent[];
}
export interface WaterfallRow { span: Span; depth: number; children: number; collapsed: boolean; self: number; }

const EMPTY_SPANS: readonly Span[] = [];
const byStart = (a: Span, b: Span) => a.start - b.start || b.duration - a.duration;
const safeDur = (d: number) => (d > 0 && d < Infinity ? d : 0);

export class TraceModel {
  readonly spans: readonly Span[];
  readonly start: number;
  readonly end: number;
  readonly services: string[];
  readonly roots: Span[];
  readonly cycles: string[] = [];
  private readonly cycleRoots = new Set<string>();
  private readonly byIdx = new Map<string, number>();
  private readonly kids: (Span[] | undefined)[];
  private readonly selfTimes = new Map<number, number>();
  private allRows: readonly WaterfallRow[] | null = null;

  constructor(spans: readonly Span[]) {
    const byIdx = this.byIdx;
    const rawMap = new Map<string, Span>();
    for (let i = 0; i < spans.length; i++) rawMap.set(spans[i].spanId, spans[i]);
    const unique: readonly Span[] = rawMap.size === spans.length ? spans : [...rawMap.values()];
    this.spans = unique;
    const n = unique.length;
    for (let i = 0; i < n; i++) byIdx.set(unique[i].spanId, i);
    const kids: (Span[] | undefined)[] = new Array(n);
    const roots: Span[] = [], rootIdx: number[] = [];
    let maybeCycle = false;
    for (let i = 0; i < n; i++) {
      const s = unique[i], pid = s.parentId;
      const pIdx = pid !== undefined && pid !== s.spanId ? byIdx.get(pid) : undefined;
      if (pIdx === undefined) { roots.push(s); rootIdx.push(i); }
      else {
        if (pIdx >= i) maybeCycle = true;
        let list = kids[pIdx];
        if (!list) kids[pIdx] = list = [];
        list.push(s);
      }
    }
    // Cycles are only possible when some span's parent appears at index >= i; skip DFS on acyclic traces.
    if (maybeCycle) {
      const reached = new Uint8Array(n), st: number[] = [];
      let reachedCount = 0;
      const mark = (startI: number) => {
        st.push(startI);
        while (st.length) {
          const u = st.pop()!;
          if (reached[u]) continue;
          reached[u] = 1; reachedCount++;
          const list = kids[u];
          if (list) for (let j = 0; j < list.length; j++) st.push(byIdx.get(list[j].spanId)!);
        }
      };
      for (let i = 0; i < rootIdx.length; i++) mark(rootIdx[i]);
      if (reachedCount < n) {
        const seen = new Int32Array(n);
        let tag = 0;
        for (let i = 0; i < n; i++) {
          if (reached[i]) continue;
          tag++;
          let cur: number | undefined = i;
          while (cur !== undefined && seen[cur] !== tag) {
            seen[cur] = tag;
            const pid: string | undefined = unique[cur].parentId;
            cur = pid !== undefined ? byIdx.get(pid) : undefined;
          }
          if (cur === undefined) continue;
          let cut = cur;
          for (let p = byIdx.get(unique[cur].parentId!); p !== undefined && p !== cur; p = byIdx.get(unique[p].parentId!)) {
            const ps = unique[p], cs = unique[cut];
            if (ps.start < cs.start || (ps.start === cs.start && ps.duration > cs.duration) || (Number.isFinite(ps.start) && !Number.isFinite(cs.start))) cut = p;
          }
          const cs = unique[cut], pIdx = cs.parentId !== undefined ? byIdx.get(cs.parentId) : undefined;
          const sibs = pIdx !== undefined ? kids[pIdx] : undefined;
          if (sibs) { const k = sibs.indexOf(cs); if (k >= 0) sibs.splice(k, 1); }
          this.cycles.push(cs.spanId); this.cycleRoots.add(cs.spanId);
          roots.push(cs); mark(cut);
        }
      }
    }
    if (roots.length > 1) roots.sort(byStart);
    for (let i = 0; i < n; i++) { const l = kids[i]; if (l && l.length > 1) l.sort(byStart); }
    this.kids = kids; this.roots = roots;
    let start = Infinity, end = -Infinity;
    const svcFirst = new Map<string, [number, number]>();
    for (let i = 0; i < n; i++) {
      const s = unique[i], st = s.start;
      if (Number.isFinite(st)) {
        if (st < start) start = st;
        const e = st + safeDur(s.duration);
        if (e > end) end = e;
      }
      const eff = Number.isFinite(st) ? st : Infinity, prev = svcFirst.get(s.service);
      if (!prev) svcFirst.set(s.service, [eff, s.duration]);
      else if (eff < prev[0] || (eff === prev[0] && s.duration > prev[1])) { prev[0] = eff; prev[1] = s.duration; }
    }
    this.start = Number.isFinite(start) ? start : 0;
    this.end = Number.isFinite(end) ? Math.max(this.start, end) : this.start;
    this.services = [...svcFirst.entries()].sort((a, b) => a[1][0] - b[1][0] || b[1][1] - a[1][1]).map((e) => e[0]);
  }

  get duration() { return this.end - this.start; }
  span(id: string): Span | undefined { const i = this.byIdx.get(id); return i !== undefined ? this.spans[i] : undefined; }
  children(s: Span): readonly Span[] { const i = this.byIdx.get(s.spanId); return (i !== undefined ? this.kids[i] : undefined) ?? EMPTY_SPANS; }

  parent(s: Span): Span | undefined {
    const pid = s.parentId;
    if (pid === undefined || pid === s.spanId || this.cycleRoots.has(s.spanId)) return undefined;
    const i = this.byIdx.get(pid);
    return i !== undefined ? this.spans[i] : undefined;
  }

  depth(s: Span) {
    let d = 0;
    for (let p = this.parent(s); p && d < 10_000; p = this.parent(p)) d++;
    return d;
  }

  private selfAt(idx: number, s: Span, list: readonly Span[] | undefined): number {
    const dur = safeDur(s.duration);
    if (!list || !list.length) return dur;
    const cached = this.selfTimes.get(idx);
    if (cached !== undefined) return cached;
    const end = s.start + dur;
    let covered = 0, at = s.start;
    for (let i = 0; i < list.length; i++) {
      const c = list[i], ce = c.start + safeDur(c.duration);
      const a = at > c.start ? at : c.start, b = end < ce ? end : ce;
      if (b > a) { covered += b - a; at = b; }
    }
    const v = dur > covered ? dur - covered : 0;
    this.selfTimes.set(idx, v);
    return v;
  }

  self(s: Span): number {
    const i = this.byIdx.get(s.spanId);
    return i !== undefined ? this.selfAt(i, s, this.kids[i]) : safeDur(s.duration);
  }

  rows(collapsed: ReadonlySet<string> = new Set()): readonly WaterfallRow[] {
    const hasFold = collapsed.size > 0;
    if (!hasFold && this.allRows) return this.allRows;
    const out: WaterfallRow[] = hasFold ? [] : new Array(this.spans.length);
    const stS: Span[] = [], stD: number[] = [];
    for (let i = this.roots.length - 1; i >= 0; i--) { stS.push(this.roots[i]); stD.push(0); }
    let oi = 0;
    while (stS.length) {
      const s = stS.pop()!, d = stD.pop()!, idx = this.byIdx.get(s.spanId)!;
      const list = this.kids[idx], c = hasFold && collapsed.has(s.spanId);
      const row: WaterfallRow = { span: s, depth: d, children: list ? list.length : 0, collapsed: c, self: list && list.length ? this.selfAt(idx, s, list) : safeDur(s.duration) };
      if (hasFold) out.push(row); else out[oi++] = row;
      if (!c && list) for (let i = list.length - 1; i >= 0; i--) { stS.push(list[i]); stD.push(d + 1); }
    }
    if (!hasFold) this.allRows = out;
    return out;
  }

  criticalPath(): Set<string> {
    const out = new Set<string>();
    let root: Span | undefined, bestEnd = -Infinity, bestDur = -Infinity;
    for (let i = 0; i < this.roots.length; i++) {
      const r = this.roots[i], d = safeDur(r.duration), e = r.start + d;
      if (e > bestEnd || (e === bestEnd && d > bestDur) || !root) { root = r; bestEnd = e; bestDur = d; }
    }
    if (!root) return out;
    const stS: Span[] = [root], stU: number[] = [root.start + safeDur(root.duration)];
    while (stS.length) {
      const s = stS.pop()!, until = stU.pop()!;
      out.add(s.spanId);
      const raw = this.kids[this.byIdx.get(s.spanId)!];
      if (!raw || !raw.length) continue;
      let limit = Math.min(until, s.start + safeDur(s.duration));
      const list = raw.length > 1
        ? raw.slice().sort((a, b) => Math.min(limit, b.start + safeDur(b.duration)) - Math.min(limit, a.start + safeDur(a.duration)) || b.start - a.start)
        : raw;
      const chS: Span[] = [], chU: number[] = [];
      for (let i = 0; i < list.length; i++) {
        const c = list[i], end = Math.min(limit, c.start + safeDur(c.duration));
        if (end > s.start && c.start < limit && end > c.start) {
          chS.push(c); chU.push(limit); limit = Math.min(limit, c.start);
          if (limit <= s.start) break;
        }
      }
      for (let i = chS.length - 1; i >= 0; i--) { stS.push(chS[i]); stU.push(chU[i]); }
    }
    return out;
  }
}
