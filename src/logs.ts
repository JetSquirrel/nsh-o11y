/** Log lines in time order: filtered index queries, O(1) prefix-sum level counts, and volume histograms. Pure TS. */
import { bsearch, bsearchNum, Observable } from "./draw";

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";
export const LOG_LEVELS: readonly LogLevel[] = ["trace", "debug", "info", "warn", "error", "fatal"];
export const LOG_LEVEL_COLORS: Record<LogLevel, string> = {
  trace: "#8a8f98", debug: "#2a78d6", info: "#1baf7a", warn: "#eda100", error: "#e34948", fatal: "#b02a7a",
};
export interface LogEntry { time: number; level: LogLevel; message: string; service?: string; traceId?: string; spanId?: string; attributes?: Record<string, string | number | boolean>; }
export interface LogFilter { levels?: readonly LogLevel[]; text?: string; from?: number; to?: number; }
export interface LogHistogram { t0: number; step: number; buckets: number; counts: Record<LogLevel, Float64Array>; max: number; }
export interface LogStoreOptions { maxEntries?: number; }

const MAX_BUCKETS = 100_000;
const levelId = (l: string) => (l === "info" ? 2 : l === "debug" ? 1 : l === "warn" ? 3 : l === "error" ? 4 : l === "trace" ? 0 : l === "fatal" ? 5 : 2);

function scanOrder(list: readonly LogEntry[], prev: number) {
  let ordered = true, hasBad = false;
  for (let i = 0; i < list.length; i++) {
    const t = list[i].time;
    if (!isFinite(t)) { hasBad = true; continue; }
    if (t < prev) ordered = false;
    prev = t;
  }
  return { ordered, hasBad };
}

export class LogStore extends Observable {
  private entries: LogEntry[] = [];
  private times = new Float64Array(0);
  private levelIds = new Uint8Array(0);
  private cum: Int32Array[] = [];
  private search: (string | undefined)[] = [];
  private queries = new Map<string, { epoch: number; scanned: number; result: number[] }>();
  /** Per search text: every entry holding it, at any level and time, up to `scanned`. */
  private textHits = new Map<string, { epoch: number; scanned: number; result: number[] }>();
  readonly maxEntries: number;
  epoch = 0;

  constructor(options: LogStoreOptions = {}) {
    super();
    const m = options.maxEntries;
    this.maxEntries = m && isFinite(m) && m > 0 ? Math.max(1, Math.floor(m)) : Infinity;
  }

  static from(entries: readonly LogEntry[], options?: LogStoreOptions) { const s = new LogStore(options); s.setEntries(entries); return s; }
  length() { return this.entries.length; }
  get(i: number) { return this.entries[i]; }
  extent(): [number, number] | null { const n = this.entries.length; return n ? [this.times[0], this.times[n - 1]] : null; }
  lower(t: number) { return bsearchNum(this.times, t, this.entries.length, false); }
  upper(t: number) { return bsearchNum(this.times, t, this.entries.length, true); }

  append(entry: LogEntry | readonly LogEntry[]) {
    const raw = Array.isArray(entry) ? (entry as readonly LogEntry[]) : [entry as LogEntry];
    if (!raw.length) return;
    const oldLen = this.entries.length, { ordered, hasBad } = scanOrder(raw, oldLen ? this.times[oldLen - 1] : -Infinity);
    const list = hasBad ? raw.filter((e) => isFinite(e.time)) : raw;
    if (!list.length) return;
    let syncFrom = oldLen;
    if (ordered) for (let i = 0; i < list.length; i++) this.entries.push(list[i]);
    else if (list.length === 1) {
      const i = this.upper(list[0].time);
      this.entries.splice(i, 0, list[0]);
      if (this.search.length > i) this.search.splice(i, 0, undefined);
      this.rewound(i); syncFrom = i;
    } else { const p = this.mergeLate(list); this.rewound(p); syncFrom = p; }
    if (this.entries.length > this.maxEntries * 1.1 || (this.maxEntries < 100 && this.entries.length > this.maxEntries)) {
      const k = this.entries.length - this.maxEntries;
      this.entries.splice(0, k); if (this.search.length) this.search.splice(0, k);
      this.dropped(k); syncFrom = 0;
    }
    this.syncColumns(syncFrom); this.notify(true);
  }

  /**
   * Merges a batch that isn't in order into the entries, as a stable sort of both would (at equal times the entries
   * kept come first, then the batch in its order), touching only the entries later than the batch's earliest line.
   * Returns where the entries first changed.
   */
  private mergeLate(list: readonly LogEntry[]): number {
    const batch = list.slice().sort((a, b) => a.time - b.time), p = this.upper(batch[0].time);
    const { entries, search } = this, tail = entries.splice(p), tailSearch = search.length > p ? search.splice(p) : null;
    let i = 0, j = 0;
    while (i < tail.length || j < batch.length) {
      if (j >= batch.length || (i < tail.length && tail[i].time <= batch[j].time)) {
        // A line kept keeps its lowercase text: a search needn't lower it again.
        if (tailSearch && tailSearch[i] !== undefined) search[entries.length] = tailSearch[i];
        entries.push(tail[i++]);
      } else entries.push(batch[j++]);
    }
    return p;
  }

  /** Entries from `p` on are new or moved; the answers kept stay for those before it. Indices moved: a new epoch. */
  private rewound(p: number) {
    const prev = this.epoch++, cut = (r: number[]) => r.slice(0, bsearch(r.length, (k) => r[k] >= p));
    for (const [key, v] of this.textHits) {
      if (v.epoch !== prev) { this.textHits.delete(key); continue; }
      v.result = cut(v.result); v.scanned = Math.min(v.scanned, p); v.epoch = this.epoch;
    }
    for (const [key, v] of this.queries) {
      // The rows of a search are cut from its text's matches again, which costs no scan.
      if (v.epoch !== prev || !key.endsWith("\u0001")) { this.queries.delete(key); continue; }
      v.result = cut(v.result); v.scanned = Math.min(v.scanned, p); v.epoch = this.epoch;
    }
  }

  /** The `k` oldest entries were dropped: the answers kept move down by `k`. Indices moved: a new epoch. */
  private dropped(k: number) {
    const prev = this.epoch++;
    const shift = (r: number[]) => { const s = bsearch(r.length, (j) => r[j] >= k), out = new Array<number>(r.length - s); for (let j = s; j < r.length; j++) out[j - s] = r[j] - k; return out; };
    for (const [key, v] of this.textHits) {
      if (v.epoch !== prev) { this.textHits.delete(key); continue; }
      v.result = shift(v.result); v.scanned = Math.max(0, v.scanned - k); v.epoch = this.epoch;
    }
    for (const [key, v] of this.queries) {
      if (v.epoch !== prev || !key.endsWith("\u0001")) { this.queries.delete(key); continue; }
      v.result = shift(v.result); v.scanned = Math.max(0, v.scanned - k); v.epoch = this.epoch;
    }
  }

  setEntries(entries: readonly LogEntry[]) {
    const { ordered, hasBad } = scanOrder(entries, -Infinity);
    const arr = hasBad ? entries.filter((e) => isFinite(e.time)) : ordered && entries.length > this.maxEntries ? entries.slice(entries.length - this.maxEntries) : entries.slice();
    if (!ordered) arr.sort((a, b) => a.time - b.time);
    if (arr.length > this.maxEntries) arr.splice(0, arr.length - this.maxEntries);
    this.entries = arr; this.search = []; this.moved(); this.syncColumns(0); this.notify(true);
  }

  clear() { this.entries = []; this.search = []; this.moved(); this.notify(true); }
  private moved() { this.epoch++; this.queries.clear(); this.textHits.clear(); }

  private syncColumns(from: number) {
    const n = this.entries.length; if (!n) return;
    if (this.times.length < n) {
      const cap = from === 0 ? Math.max(256, n + 64) : Math.max(1024, n * 2);
      const nt = new Float64Array(cap), nl = new Uint8Array(cap);
      if (from > 0) { nt.set(this.times.subarray(0, from)); nl.set(this.levelIds.subarray(0, from)); }
      this.times = nt; this.levelIds = nl;
    }
    if (!this.cum.length || this.cum[0].length < n + 1) {
      const cap = from === 0 ? Math.max(257, n + 65) : Math.max(1024, (n + 1) * 2);
      this.cum = LOG_LEVELS.map((_, l) => { const a = new Int32Array(cap); if (from > 0 && this.cum[l]) a.set(this.cum[l].subarray(0, from + 1)); return a; });
    }
    const { entries, times, levelIds } = this, [c0, c1, c2, c3, c4, c5] = this.cum;
    let s0 = c0[from], s1 = c1[from], s2 = c2[from], s3 = c3[from], s4 = c4[from], s5 = c5[from];
    for (let i = from; i < n; i++) {
      const e = entries[i], li = levelId(e.level), j = i + 1;
      times[i] = e.time; levelIds[i] = li;
      if (li === 2) s2++; else if (li === 1) s1++; else if (li === 3) s3++; else if (li === 4) s4++; else if (li === 0) s0++; else s5++;
      c0[j] = s0; c1[j] = s1; c2[j] = s2; c3[j] = s3; c4[j] = s4; c5[j] = s5;
    }
  }

  private bounds(f: LogFilter): [number, number] {
    return [f.from !== undefined ? this.lower(f.from) : 0, f.to !== undefined ? this.upper(f.to) : this.entries.length];
  }

  private static levelBits(f: LogFilter): number {
    if (!f.levels) return -1;
    let bits = 0;
    for (const l of f.levels) { const idx = LOG_LEVELS.indexOf(l); if (idx >= 0) bits |= 1 << idx; }
    return bits === 63 ? -1 : bits;
  }

  /** Whether entry `i` holds `needle` (lowercase, trimmed, not empty) in its message, service or attributes. */
  private matcher(needle: string): (i: number) => boolean {
    const { entries, search } = this, hasNul = needle.indexOf("\u0000") >= 0, hasEq = needle.indexOf("=") >= 0, hitMap: Record<string, boolean> = Object.create(null);
    let hitCount = 0;
    const check = (s: string) => {
      const v = hitMap[s]; if (v !== undefined) return v;
      const ok = s.indexOf(needle) >= 0 || s.toLowerCase().indexOf(needle) >= 0;
      if (hitCount < 2048) { hitMap[s] = ok; hitCount++; }
      return ok;
    };
    return (i) => {
      const e = entries[i];
      if (hasNul) {
        let s = e.message + (e.service ? "\u0000" + e.service : "");
        if (e.attributes) for (const k in e.attributes) s += "\u0000" + k + "=" + String(e.attributes[k]);
        return s.toLowerCase().indexOf(needle) >= 0;
      }
      if (e.service && check(e.service)) return true;
      const ml = search[i];
      if (ml !== undefined) { if (ml.indexOf(needle) >= 0) return true; }
      else if (e.message.indexOf(needle) >= 0 || (search[i] = e.message.toLowerCase()).indexOf(needle) >= 0) return true;
      if (e.attributes) {
        for (const k in e.attributes) {
          const v = e.attributes[k], vs = typeof v === "string" ? v : String(v);
          if (hasEq ? (k + "=" + vs).toLowerCase().indexOf(needle) >= 0 : check(k) || check(vs)) return true;
        }
      }
      return false;
    };
  }

  /**
   * Every entry holding `needle`, at any level and time, in order: one scan of the store per search text, which the
   * rows, the level counts and the histogram all filter. A text that contains a cached one (typing "err" after "er")
   * only tests that one's matches. Appends extend it; anything else (`moved()`) drops it.
   */
  private matches(needle: string): number[] {
    const n = this.entries.length;
    let hit = this.textHits.get(needle);
    if (!hit || hit.epoch !== this.epoch) {
      let base: { scanned: number; result: number[] } | undefined, baseLen = 0;
      for (const [k, v] of this.textHits) if (v.epoch === this.epoch && k.length > baseLen && needle.indexOf(k) >= 0) { base = v; baseLen = k.length; }
      const result: number[] = [];
      if (base) { const test = this.matcher(needle); for (const i of base.result) if (test(i)) result.push(i); }
      hit = { epoch: this.epoch, scanned: base ? base.scanned : 0, result };
    }
    if (hit.scanned < n) {
      const test = this.matcher(needle), out = hit.result;
      for (let i = hit.scanned; i < n; i++) if (test(i)) out.push(i);
      hit.scanned = n;
    }
    this.textHits.delete(needle); this.textHits.set(needle, hit);
    if (this.textHits.size > 6) this.textHits.delete(this.textHits.keys().next().value!);
    return hit.result;
  }

  query(f: LogFilter = {}): readonly number[] {
    const bits = LogStore.levelBits(f); if (bits === 0) return [];
    const [a, b] = this.bounds(f), needle = (f.text ?? "").trim().toLowerCase(), n = this.entries.length;
    if (needle) {
      const m = this.matches(needle);
      if (bits < 0 && f.from === undefined && f.to === undefined) return m;
      return this.cached(`${bits}\u0001${f.from === undefined ? "u" : f.from}\u0001${f.to === undefined ? "u" : f.to}\u0001${needle}`, (hit) => {
        // `scanned` counts the matches looked at: those before `b` (to) are done, the rest wait for their turn.
        // Lines appended since can still be before `a` (from): skip them too, not only on the first run.
        const out = hit ? hit.result : [], lids = this.levelIds;
        let j = Math.max(hit ? hit.scanned : 0, bsearch(m.length, (k) => m[k] >= a));
        for (; j < m.length; j++) { const i = m[j]; if (i >= b) break; if (bits < 0 || ((bits >> lids[i]) & 1)) out.push(i); }
        return { scanned: j, result: out };
      });
    }
    return this.cached(`${bits}\u0001${f.from === undefined ? "u" : f.from}\u0001${f.to === undefined ? "u" : f.to}\u0001`, (hit) => {
      if (hit && hit.scanned >= n) return hit;
      let from = a, out: number[];
      if (hit) { from = Math.max(a, hit.scanned); out = hit.result; }
      else if (bits < 0 && b > a) { out = new Array<number>(b - a); for (let i = a; i < b; i++) out[i - a] = i; from = b; }
      else out = [];
      const lids = this.levelIds;
      for (let i = from; i < b; i++) if (bits < 0 || ((bits >> lids[i]) & 1)) out.push(i);
      return { scanned: n, result: out };
    });
  }

  /** The query cache: `run` extends the entry for `key` (null when there is none in this epoch); the last 4 stay. */
  private cached(key: string, run: (hit: { scanned: number; result: number[] } | null) => { scanned: number; result: number[] }): number[] {
    const old = this.queries.get(key), hit = old && old.epoch === this.epoch ? old : null;
    const next = run(hit);
    this.queries.delete(key); this.queries.set(key, { epoch: this.epoch, scanned: next.scanned, result: next.result });
    if (this.queries.size > 4) this.queries.delete(this.queries.keys().next().value!);
    return next.result;
  }

  levelCounts(f: LogFilter = {}): Record<LogLevel, number> {
    const c = [0, 0, 0, 0, 0, 0], needle = (f.text ?? "").trim().toLowerCase(), [a, b] = this.bounds(f);
    if (!needle) {
      if (a < b && this.entries.length) for (let l = 0; l < 6; l++) c[l] = this.cum[l][b] - this.cum[l][a];
    } else {
      const m = this.matches(needle), lids = this.levelIds;
      for (let j = bsearch(m.length, (k) => m[k] >= a); j < m.length && m[j] < b; j++) c[lids[m[j]]]++;
    }
    return { trace: c[0], debug: c[1], info: c[2], warn: c[3], error: c[4], fatal: c[5] };
  }

  histogram(t0: number, t1: number, step: number, f: LogFilter = {}): LogHistogram {
    const empty = (len: number) => Object.fromEntries(LOG_LEVELS.map((l) => [l, new Float64Array(len)])) as Record<LogLevel, Float64Array>;
    if (!isFinite(t0) || !isFinite(t1) || !(step > 0) || !isFinite(step) || t1 < t0) {
      return { t0: isFinite(t0) ? t0 : 0, step: step > 0 && isFinite(step) ? step : 1, buckets: 0, counts: empty(0), max: 0 };
    }
    let effStep = step, start = Math.floor(t0 / effStep) * effStep, buckets = Math.max(1, Math.ceil((t1 - start) / effStep));
    if (buckets > MAX_BUCKETS) {
      effStep = (t1 - t0) / (MAX_BUCKETS - 1); start = Math.floor(t0 / effStep) * effStep;
      buckets = Math.min(MAX_BUCKETS, Math.max(1, Math.ceil((t1 - start) / effStep)));
    }
    const counts = empty(buckets), cols = LOG_LEVELS.map((l) => counts[l]), bits = LogStore.levelBits(f), needle = (f.text ?? "").trim().toLowerCase();
    if (this.entries.length && bits !== 0) {
      const end = this.upper(t1);
      if (!needle) {
        for (let k = 0, lo = this.lower(t0); lo < end && k < buckets; k++) {
          const hi = k === buckets - 1 ? end : Math.max(lo, Math.min(end, this.lower(start + (k + 1) * effStep)));
          if (hi > lo) { for (let l = 0; l < 6; l++) if (bits < 0 || ((bits >> l) & 1)) cols[l][k] = this.cum[l][hi] - this.cum[l][lo]; lo = hi; }
        }
      } else {
        const m = this.query({ levels: f.levels, text: f.text }), { times, levelIds } = this;
        for (let i = bsearch(m.length, (j) => times[m[j]] >= t0); i < m.length && m[i] < end; i++) {
          cols[levelIds[m[i]]][Math.min(buckets - 1, Math.max(0, Math.floor((times[m[i]] - start) / effStep)))]++;
        }
      }
    }
    let max = 0; const [a0, a1, a2, a3, a4, a5] = cols;
    for (let k = 0; k < buckets; k++) { const s = a0[k] + a1[k] + a2[k] + a3[k] + a4[k] + a5[k]; if (s > max) max = s; }
    return { t0: start, step: effStep, buckets, counts, max };
  }
}
