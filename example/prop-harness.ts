/**
 * Zero-dependency deterministic property-testing harness and domain generators for nsh-o11y.
 * Used by `bug-properties.test.ts` to test every historically fixed bug as a generalized invariant
 * across explicit nasty boundary cases plus hundreds of seeded random trials.
 */
import { LOG_LEVELS, type LogEntry, type LogLevel } from "../src/logs";
import { PALETTE_LIGHT } from "../src/palette";
import type { Ctx2D } from "../src/render";
import type { ServiceEdge, ServiceGraph, ServiceNode } from "../src/servicegraph";
import type { Span } from "../src/traces";
import type { ChartTheme } from "../src/types";

export const TEST_THEME: ChartTheme = {
  background: "#ffffff",
  text: "#111111",
  muted: "#666666",
  grid: "#00000022",
  cursor: "#00000088",
  selection: "#2563eb",
  surface: "#ffffff",
  error: "#d92d20",
  palette: PALETTE_LIGHT,
  fontFamily: "system-ui",
  fontSize: 11,
};

/** Deterministic SplitMix32 PRNG. */
export class PRNG {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Uniform float in [0, 1). */
  next(): number {
    this.state = (this.state + 0x9e3779b9) >>> 0;
    let z = this.state;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return ((z ^ (z >>> 16)) >>> 0) / 4294967296;
  }

  /** Integer in [min, max] inclusive. */
  int(min: number, max: number): number {
    if (max <= min) return min;
    return min + Math.floor(this.next() * (max - min + 1));
  }

  /** Finite float in [min, max]. */
  float(min: number, max: number): number {
    return min + this.next() * (max - min);
  }

  bool(p = 0.5): boolean {
    return this.next() < p;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)];
  }

  shuffle<T>(items: T[]): T[] {
    for (let i = items.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      const tmp = items[i];
      items[i] = items[j];
      items[j] = tmp;
    }
    return items;
  }

  /** Mix of nasty IEEE-754 boundary floats and random finite numbers. */
  nastyFloat(): number {
    if (this.bool(0.45)) {
      return this.pick([
        0,
        -0,
        NaN,
        Infinity,
        -Infinity,
        -1,
        1,
        0.5,
        -0.5,
        1.5,
        -1.5,
        2.5,
        -2.5,
        1e-9,
        -1e-9,
        1e12,
        -1e12,
        Number.MAX_SAFE_INTEGER,
        -Number.MAX_SAFE_INTEGER,
      ]);
    }
    return this.float(-1000, 1000);
  }

  /** Mix of boundary delimiter strings and random ASCII tokens. */
  nastyString(): string {
    const tokens = [
      "",
      "|",
      "||",
      ",",
      "*",
      ";",
      "\t",
      " ",
      "  ",
      '"',
      "\\",
      "a|b|c",
      "*|error|0|100",
      "warn,error|foo|10|20",
      "alpha",
      "beta",
      "payment failed",
      "timeout",
      "cache_miss",
      "db.query",
      "0",
      "NaN",
      "Infinity",
    ];
    if (this.bool(0.6)) return this.pick(tokens);
    const len = this.int(1, 14);
    const chars = "abcde01234|,;*\t -_./";
    let s = "";
    for (let i = 0; i < len; i++) s += chars[this.int(0, chars.length - 1)];
    return s;
  }
}

function summarizeInput(input: unknown): string {
  try {
    const s = JSON.stringify(
      input,
      (_k, v) => {
        if (typeof v === "number" && !Number.isFinite(v)) return String(v);
        if (ArrayBuffer.isView(v)) return `TypedArray(len=${(v as Float64Array).length})`;
        return v;
      },
    );
    return s && s.length > 320 ? s.slice(0, 320) + "..." : String(s);
  } catch {
    return String(input);
  }
}

export interface ForAllOptions<T> {
  seed: number;
  trials?: number;
  edgeCases?: readonly T[];
}

/**
 * Runs explicit boundary `edgeCases` followed by `trials` deterministic randomized inputs.
 * Any failure reports the exact seed, trial index, and counterexample summary.
 */
export function forAll<T>(
  options: ForAllOptions<T>,
  gen: (r: PRNG) => T,
  prop: (input: T, trial: number) => void,
) {
  const edges = options.edgeCases ?? [];
  for (let i = 0; i < edges.length; i++) {
    try {
      prop(edges[i], -(i + 1));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`[seed=${options.seed} edgeCase#${i}] ${msg}\n  input=${summarizeInput(edges[i])}`);
    }
  }
  const trials = options.trials ?? 150;
  const r = new PRNG(options.seed);
  for (let t = 0; t < trials; t++) {
    const input = gen(r);
    try {
      prop(input, t);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`[seed=${options.seed} trial=${t}] ${msg}\n  input=${summarizeInput(input)}`);
    }
  }
}

/** Async variant of `forAll`, yielding as needed for QuickJS's 2 s per-call budget. */
export async function forAllAsync<T>(
  options: ForAllOptions<T>,
  gen: (r: PRNG) => T,
  prop: (input: T, trial: number) => Promise<void>,
) {
  const edges = options.edgeCases ?? [];
  for (let i = 0; i < edges.length; i++) {
    try {
      await prop(edges[i], -(i + 1));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`[seed=${options.seed} edgeCase#${i}] ${msg}\n  input=${summarizeInput(edges[i])}`);
    }
  }
  const trials = options.trials ?? 80;
  const r = new PRNG(options.seed);
  for (let t = 0; t < trials; t++) {
    const input = gen(r);
    try {
      await prop(input, t);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`[seed=${options.seed} trial=${t}] ${msg}\n  input=${summarizeInput(input)}`);
    }
  }
}

export const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Mock Canvas 2D context recording transforms, fills, rects, strokes, and font measurements. */
export interface RecordedCall {
  op: string;
  args: unknown[];
  font: string;
  fillStyle: unknown;
  strokeStyle: unknown;
  globalAlpha: number;
  scaleX: number;
  scaleY: number;
}

export interface RecordingCtx extends Ctx2D {
  readonly calls: RecordedCall[];
  readonly saveDepth: number;
  readonly scaleX: number;
  readonly scaleY: number;
}

export function createRecordingCtx(opts: { throwOn?: string; fontWidth?: (font: string, text: string) => number } = {}): RecordingCtx {
  const calls: RecordedCall[] = [];
  const stack: { scaleX: number; scaleY: number; globalAlpha: number; fillStyle: unknown; strokeStyle: unknown; font: string }[] = [];
  let scaleX = 1;
  let scaleY = 1;

  const rec = (op: string, args: unknown[]) => {
    calls.push({
      op,
      args,
      font: cx.font,
      fillStyle: cx.fillStyle,
      strokeStyle: cx.strokeStyle,
      globalAlpha: cx.globalAlpha,
      scaleX,
      scaleY,
    });
    if (opts.throwOn === op) throw new Error(`injected error on ${op}`);
  };

  const cx: RecordingCtx = {
    get calls() {
      return calls;
    },
    get saveDepth() {
      return stack.length;
    },
    get scaleX() {
      return scaleX;
    },
    get scaleY() {
      return scaleY;
    },
    fillStyle: "#000000",
    strokeStyle: "#000000",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    globalAlpha: 1,
    font: "11px system-ui",
    textAlign: "left",
    textBaseline: "alphabetic",
    save() {
      stack.push({ scaleX, scaleY, globalAlpha: cx.globalAlpha, fillStyle: cx.fillStyle, strokeStyle: cx.strokeStyle, font: cx.font });
      rec("save", []);
    },
    restore() {
      const top = stack.pop();
      if (top) {
        scaleX = top.scaleX;
        scaleY = top.scaleY;
        cx.globalAlpha = top.globalAlpha;
        cx.fillStyle = top.fillStyle;
        cx.strokeStyle = top.strokeStyle;
        cx.font = top.font;
      }
      rec("restore", []);
    },
    scale(x, y) {
      scaleX *= x;
      scaleY *= y;
      rec("scale", [x, y]);
    },
    beginPath() {
      rec("beginPath", []);
    },
    moveTo(x, y) {
      rec("moveTo", [x, y]);
    },
    lineTo(x, y) {
      rec("lineTo", [x, y]);
    },
    rect(x, y, w, h) {
      rec("rect", [x, y, w, h]);
    },
    arc(x, y, r, a0, a1, ccw) {
      rec("arc", [x, y, r, a0, a1, ccw]);
    },
    closePath() {
      rec("closePath", []);
    },
    clip(path) {
      rec("clip", [path]);
    },
    fill(path) {
      rec("fill", [path]);
    },
    stroke(path) {
      rec("stroke", [path]);
    },
    fillRect(x, y, w, h) {
      rec("fillRect", [x, y, w, h]);
    },
    roundRect(x, y, w, h, r) {
      rec("roundRect", [x, y, w, h, r]);
    },
    fillText(text, x, y, maxWidth) {
      rec("fillText", [text, x, y, maxWidth]);
    },
    measureText(text) {
      rec("measureText", [text]);
      if (opts.fontWidth) return { width: opts.fontWidth(cx.font, text) };
      const sizeMatch = /(\d+(?:\.\d+)?)px/.exec(cx.font);
      const px = sizeMatch ? Number(sizeMatch[1]) : 11;
      return { width: text.length * px * 0.6 };
    },
    setLineDash(segments) {
      rec("setLineDash", [segments]);
    },
  };
  return cx;
}

// ---- Domain generators ----

/** Generates monotonic (non-decreasing) timestamps with duplicates, clusters, and bursts. */
export function genMonotonicTimes(r: PRNG, n: number, start = 1_700_000_000_000): Float64Array {
  const xs = new Float64Array(n);
  const mode = r.int(0, 3);
  let t = start;
  for (let i = 0; i < n; i++) {
    if (i > 0) {
      if (mode === 0) t += r.int(1, 1000); // regular
      else if (mode === 1) t += r.bool(0.35) ? 0 : r.int(1, 50); // duplicate timestamps
      else if (mode === 2) t += r.bool(0.9) ? 1 : r.int(5000, 50_000); // clustered bursts + wide gaps
      else t += Math.floor(Math.pow(10, r.float(0, 4))); // exponential spacing
    }
    xs[i] = t;
  }
  return xs;
}

/** Generates series values with optional NaNs, constant plateaus, spikes, and half-integers. */
export function genSeriesValues(r: PRNG, n: number, opts: { nanRate?: number; flat?: boolean } = {}): Float64Array {
  const ys = new Float64Array(n);
  if (opts.flat) {
    const c = r.pick([0, -0, 1, -42.5, 100]);
    ys.fill(c);
    return ys;
  }
  const nanRate = opts.nanRate ?? r.pick([0, 0.02, 0.15, 0.5]);
  let v = r.float(-50, 50);
  for (let i = 0; i < n; i++) {
    if (r.bool(nanRate)) {
      ys[i] = NaN;
    } else if (r.bool(0.05)) {
      ys[i] = r.pick([-1.5, -0.5, 0.5, 1.5, 0, -0, 500, -500]);
    } else {
      v += r.float(-10, 10);
      ys[i] = v;
    }
  }
  return ys;
}

/** Generates random logs (possibly out of order, with duplicate times and delimiter strings). */
export function genLogs(r: PRNG, n: number, opts: { outOfOrder?: boolean; baseTime?: number } = {}): LogEntry[] {
  const base = opts.baseTime ?? 1_700_000_000_000;
  const out: LogEntry[] = [];
  const words = ["timeout", "ok", "payment|failed", "warn,error", "cache*hit", "db;slow", "retry"];
  const services = ["api", "db", "auth|edge", "billing,core", "worker"];
  let t = base;
  for (let i = 0; i < n; i++) {
    t += r.bool(0.2) ? 0 : r.int(1, 500);
    out.push({
      time: opts.outOfOrder ? base + r.int(0, Math.max(1, n * 100)) : t,
      level: r.pick(LOG_LEVELS) as LogLevel,
      message: `${r.pick(words)} #${i}`,
      service: r.bool(0.85) ? r.pick(services) : undefined,
    });
  }
  return out;
}

/** Generates arbitrary span graphs including cycles, self-loops, duplicates, dangling parents, clock skew. */
export function genSpans(
  r: PRNG,
  n: number,
  opts: { allowCycles?: boolean; allowDuplicates?: boolean; allowClockSkew?: boolean; allowZeroDuration?: boolean } = {},
): Span[] {
  const services = ["edge", "api", "auth", "orders", "payments", "db"];
  const names = ["GET /pay", "validate", "query", "charge", "publish", "retry"];
  const spans: Span[] = [];
  for (let i = 0; i < n; i++) {
    const id = `s${i}`;
    let parentId: string | undefined;
    if (i > 0) {
      if (opts.allowCycles && r.bool(0.35)) {
        parentId = `s${r.int(0, n - 1)}`; // can point forward, backward, or to self!
      } else if (r.bool(0.15)) {
        parentId = r.bool(0.5) ? undefined : `missing-${i}`; // root or orphan
      } else {
        parentId = `s${r.int(0, i - 1)}`;
      }
    } else if (opts.allowCycles && r.bool(0.25)) {
      parentId = `s${r.int(0, Math.max(0, n - 1))}`;
    }
    const start = r.float(0, 500);
    let duration = opts.allowZeroDuration && r.bool(0.25) ? 0 : r.float(0.5, 120);
    if (opts.allowClockSkew && r.bool(0.2)) duration += r.float(100, 400);
    spans.push({
      spanId: id,
      parentId,
      service: r.pick(services),
      name: r.pick(names),
      start,
      duration,
      status: r.bool(0.2) ? "error" : "ok",
    });
  }
  if (opts.allowDuplicates && spans.length > 0) {
    const dupCount = r.int(1, Math.min(5, spans.length));
    for (let k = 0; k < dupCount; k++) {
      const orig = r.pick(spans);
      spans.push({
        ...orig,
        start: orig.start + r.float(1, 20),
        duration: orig.duration + r.float(0, 10),
        name: orig.name + "-dup",
      });
    }
  }
  return r.shuffle(spans);
}

/** Generates random folded-stack profile text with comments, tabs, multi-spaces, and invalid numbers. */
export function genFoldedProfile(r: PRNG, lines: number): string {
  const frames = ["main", "serve", "parse", "encode", "hash", "db.exec", "alloc", "gc"];
  const out: string[] = [];
  for (let i = 0; i < lines; i++) {
    const kind = r.int(0, 12);
    if (kind === 0) {
      out.push("");
      continue;
    }
    if (kind === 1) {
      out.push("   # comment line " + i);
      continue;
    }
    const depth = r.int(1, 6);
    const stack: string[] = [];
    for (let d = 0; d < depth; d++) stack.push(r.pick(frames));
    const sep = r.pick([" ", "  ", "\t", " \t "]);
    const lead = r.bool(0.2) ? "  " : "";
    const trail = r.bool(0.2) ? "  " : "";
    let val: string;
    if (kind === 2) val = r.pick(["0", "-5", "NaN", "Infinity", "-Infinity", "abc"]);
    else val = String(r.int(1, 50));
    out.push(`${lead}${stack.join(";")}${sep}${val}${trail}`);
  }
  return out.join("\n");
}

/** Generates a random ServiceGraph with optional cycles, self-loops, and dangling edges. */
export function genServiceGraph(
  r: PRNG,
  opts: { minNodes?: number; maxNodes?: number; allowDangling?: boolean; allowBackEdges?: boolean } = {},
): ServiceGraph {
  const n = r.int(opts.minNodes ?? 0, opts.maxNodes ?? 12);
  const nodes: ServiceNode[] = [];
  for (let i = 0; i < n; i++) {
    const reqs = r.int(1, 500);
    nodes.push({
      service: `svc-${i}`,
      requests: reqs,
      errors: r.bool(0.35) ? r.int(1, reqs) : 0,
      p50: r.float(1, 100),
      p95: r.float(50, 500),
      rate: r.float(0.1, 200),
      entry: i === 0 || r.bool(0.2),
    });
  }
  const edges: ServiceEdge[] = [];
  const seen = new Set<string>();
  if (n > 0) {
    const edgeCount = r.int(0, Math.min(n * 3, 24));
    for (let k = 0; k < edgeCount; k++) {
      const a = r.int(0, n - 1);
      const b = opts.allowBackEdges ? r.int(0, n - 1) : r.int(a, n - 1);
      if (a === b && !opts.allowBackEdges) continue;
      const key = `${a}->${b}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const calls = r.int(1, 300);
      edges.push({
        from: `svc-${a}`,
        to: `svc-${b}`,
        calls,
        errors: r.bool(0.3) ? r.int(1, calls) : 0,
        p50: r.float(1, 80),
        p95: r.float(40, 400),
        rate: r.float(0.1, 100),
      });
    }
  }
  if (opts.allowDangling) {
    const d = r.int(1, 4);
    for (let k = 0; k < d; k++) {
      edges.push({
        from: r.bool(0.5) ? `ghost-from-${k}` : n > 0 ? `svc-${r.int(0, n - 1)}` : `ghost-a-${k}`,
        to: r.bool(0.5) ? `ghost-to-${k}` : n > 0 ? `svc-${r.int(0, n - 1)}` : `ghost-b-${k}`,
        calls: r.int(1, 10),
        errors: 1,
        p50: 5,
        p95: 10,
        rate: 1,
      });
    }
  }
  return { nodes, edges, traces: r.int(1, 200), seconds: r.float(1, 3600) };
}
