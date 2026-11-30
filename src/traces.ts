/**
 * A trace: its spans as a tree, flattened into waterfall rows (children under their parent, in start
 * order), with each span's self time and the services in it. Plain TypeScript, no NSH imports.
 */

export interface SpanEvent {
  /** Milliseconds, on the spans' clock. */
  time: number;
  /** "exception" (OpenTelemetry's name for one) and names with "error" or "fail" in them are drawn red. */
  name: string;
  attributes?: Record<string, string | number | boolean>;
}

export interface Span {
  spanId: string;
  /** Missing, or not in the trace: a root. */
  parentId?: string;
  name: string;
  service: string;
  /** Start, in milliseconds (epoch or relative: only differences are shown). */
  start: number;
  /** Milliseconds. */
  duration: number;
  status?: "ok" | "error" | "unset";
  kind?: "server" | "client" | "internal" | "producer" | "consumer";
  attributes?: Record<string, string | number | boolean>;
  events?: SpanEvent[];
}

export interface WaterfallRow {
  span: Span;
  depth: number;
  /** How many children it has. */
  children: number;
  collapsed: boolean;
  /** Its duration less the time its children cover. */
  self: number;
}

export class TraceModel {
  readonly spans: readonly Span[];
  readonly start: number;
  readonly end: number;
  /** Services in the order their first span starts: the order colors are given in. */
  readonly services: string[];
  readonly roots: Span[];
  /** Spans made roots to break a loop of parents, by id: the data was bad there. */
  readonly cycles: string[] = [];
  private readonly cycleRoots = new Set<string>();
  private readonly kids = new Map<string, Span[]>();
  private readonly byId = new Map<string, Span>();
  private readonly selfTimes = new Map<string, number>();

  constructor(spans: readonly Span[]) {
    this.spans = spans;
    for (const s of spans) this.byId.set(s.spanId, s);
    const unique = [...this.byId.values()];
    const roots: Span[] = [];
    for (const s of unique) {
      const p = s.parentId !== undefined && s.parentId !== s.spanId ? this.byId.get(s.parentId) : undefined;
      if (!p) roots.push(s);
      else {
        let list = this.kids.get(p.spanId);
        if (!list) this.kids.set(p.spanId, (list = []));
        list.push(s);
      }
    }
    // Spans whose parents loop (A's parent is B, B's is A: bad data, or clocks merged badly) are reached from
    // no root. Each cycle is broken at its earliest span, which becomes a root: shown, and never walked forever.
    const reached = new Set<string>();
    const mark = (from: Span) => {
      const stack = [from];
      while (stack.length) {
        const s = stack.pop()!;
        if (reached.has(s.spanId)) continue;
        reached.add(s.spanId);
        for (const c of this.kids.get(s.spanId) ?? []) stack.push(c);
      }
    };
    for (const r of roots) mark(r);
    if (reached.size < unique.length) {
      for (const s of unique.slice().sort((a, b) => a.start - b.start)) {
        if (reached.has(s.spanId)) continue;
        const siblings = s.parentId !== undefined ? this.kids.get(s.parentId) : undefined;
        if (siblings) {
          const idx = siblings.indexOf(s);
          if (idx >= 0) siblings.splice(idx, 1);
        }
        this.cycles.push(s.spanId);
        this.cycleRoots.add(s.spanId);
        roots.push(s);
        mark(s);
      }
    }
    const byStart = (a: Span, b: Span) => a.start - b.start || b.duration - a.duration;
    roots.sort(byStart);
    for (const list of this.kids.values()) list.sort(byStart);
    this.roots = roots;
    let start = Infinity;
    let end = -Infinity;
    for (const s of unique) {
      if (s.start < start) start = s.start;
      if (s.start + s.duration > end) end = s.start + s.duration;
    }
    this.start = unique.length ? start : 0;
    this.end = unique.length ? end : 0;
    const order = unique.slice().sort(byStart);
    const seen = new Set<string>();
    this.services = [];
    for (const s of order) if (!seen.has(s.service)) {
      seen.add(s.service);
      this.services.push(s.service);
    }
  }

  get duration() {
    return this.end - this.start;
  }

  span(id: string) {
    return this.byId.get(id);
  }

  children(s: Span): readonly Span[] {
    return this.kids.get(s.spanId) ?? [];
  }

  parent(s: Span) {
    // A span made a root to break a loop has no parent: walking up from anywhere ends.
    if (s.parentId === undefined || s.parentId === s.spanId || this.cycleRoots.has(s.spanId)) return undefined;
    return this.byId.get(s.parentId);
  }

  /** How deep the span is: 0 for a root. */
  depth(s: Span) {
    let d = 0;
    for (let p = this.parent(s); p && d < 10_000; p = this.parent(p)) d++;
    return d;
  }

  /** Duration less the union of its children's intervals (clipped to it). */
  self(s: Span): number {
    let v = this.selfTimes.get(s.spanId);
    if (v !== undefined) return v;
    const end = s.start + s.duration;
    let covered = 0;
    let at = s.start;
    for (const c of this.children(s)) {
      const a = Math.max(at, c.start);
      const b = Math.min(end, c.start + c.duration);
      if (b > a) {
        covered += b - a;
        at = b;
      }
    }
    v = Math.max(0, s.duration - covered);
    this.selfTimes.set(s.spanId, v);
    return v;
  }

  /** The rows of the waterfall, depth-first, skipping what is under a collapsed span. */
  rows(collapsed: ReadonlySet<string> = new Set()): readonly WaterfallRow[] {
    // Nothing folded (the waterfall at first, and its overview always): made once.
    if (collapsed.size === 0 && this.allRows) return this.allRows;
    const out = this.walk(collapsed);
    if (collapsed.size === 0) this.allRows = out;
    return out;
  }

  private allRows: readonly WaterfallRow[] | null = null;

  private walk(collapsed: ReadonlySet<string>): WaterfallRow[] {
    const out: WaterfallRow[] = [];
    const stack: { s: Span; d: number }[] = [];
    for (let i = this.roots.length - 1; i >= 0; i--) stack.push({ s: this.roots[i], d: 0 });
    while (stack.length) {
      const { s, d } = stack.pop()!;
      const kids = this.children(s);
      const c = collapsed.has(s.spanId);
      out.push({ span: s, depth: d, children: kids.length, collapsed: c, self: this.self(s) });
      if (!c) for (let i = kids.length - 1; i >= 0; i--) stack.push({ s: kids[i], d: d + 1 });
    }
    return out;
  }

  /**
   * The critical path: from the root, the child that ends last, and from it the same, back to front — the
   * spans the trace's duration waits on.
   */
  criticalPath(): Set<string> {
    const out = new Set<string>();
    const root = this.roots.slice().sort((a, b) => b.duration - a.duration)[0];
    if (!root) return out;
    const stack: { s: Span; until: number }[] = [{ s: root, until: root.start + root.duration }];
    while (stack.length) {
      const { s, until } = stack.pop()!;
      out.add(s.spanId);
      let limit = Math.min(until, s.start + s.duration);
      const kids = this.children(s)
        .slice()
        .sort((a, b) => Math.min(limit, b.start + b.duration) - Math.min(limit, a.start + a.duration) || b.start - a.start);
      const chosen: { s: Span; until: number }[] = [];
      for (const c of kids) {
        const end = Math.min(limit, c.start + c.duration);
        if (end > s.start && c.start < limit && end > c.start) {
          chosen.push({ s: c, until: limit });
          limit = Math.min(limit, c.start);
          if (limit <= s.start) break;
        }
      }
      for (let i = chosen.length - 1; i >= 0; i--) stack.push(chosen[i]);
    }
    return out;
  }
}
