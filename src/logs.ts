/**
 * Log lines in time order: filtered index queries, O(1) prefix-sum level counts, and volume histograms.
 * Pure TypeScript, zero NSH imports.
 */
import { bsearch, bsearchNum, Observable } from "./draw";

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";
export const LOG_LEVELS: readonly LogLevel[] = ["trace", "debug", "info", "warn", "error", "fatal"];
export const LOG_LEVEL_COLORS: Record<LogLevel, string> = {
  trace: "#8a8f98", debug: "#2a78d6", info: "#1baf7a", warn: "#eda100", error: "#e34948", fatal: "#b02a7a",
};

export interface LogEntry {
  time: number; level: LogLevel; message: string;
  service?: string; traceId?: string; spanId?: string;
  attributes?: Record<string, string | number | boolean>;
}
export interface LogFilter { levels?: readonly LogLevel[]; text?: string; from?: number; to?: number; }
export interface LogHistogram { t0: number; step: number; buckets: number; counts: Record<LogLevel, Float64Array>; max: number; }
export interface LogStoreOptions { maxEntries?: number; }

const LEVEL_INDEX: Record<string, number> = Object.assign(Object.create(null), {
  trace: 0, debug: 1, info: 2, warn: 3, error: 4, fatal: 5,
});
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
  readonly maxEntries: number;
  epoch = 0;

  constructor(options: LogStoreOptions = {}) {
    super();
    const m = options.maxEntries;
    this.maxEntries = m && isFinite(m) && m > 0 ? Math.max(1, Math.floor(m)) : Infinity;
  }

  static from(entries: readonly LogEntry[], options?: LogStoreOptions) { const s = new LogStore(options); s.setEntries(entries); return s; }
  length() { return this.entries.length; }
  get(i: number): LogEntry { return this.entries[i]; }
  extent(): [number, number] | null { const n = this.entries.length; return n ? [this.times[0], this.times[n - 1]] : null; }
  lower(t: number) { return bsearchNum(this.times, t, this.entries.length, false); }
  upper(t: number) { return bsearchNum(this.times, t, this.entries.length, true); }

  append(entry: LogEntry | readonly LogEntry[]) {
    const raw = Array.isArray(entry) ? (entry as readonly LogEntry[]) : [entry as LogEntry];
    if (raw.length === 0) return;
    const oldLen = this.entries.length;
    const { ordered, hasBad } = scanOrder(raw, oldLen ? this.times[oldLen - 1] : -Infinity);
    const list = hasBad ? raw.filter((e) => isFinite(e.time)) : raw;
    if (list.length === 0) return;
    let syncFrom = oldLen;
    if (ordered) {
      for (let i = 0; i < list.length; i++) this.entries.push(list[i]);
    } else if (list.length === 1) {
      const i = this.upper(list[0].time);
      this.entries.splice(i, 0, list[0]);
      if (this.search.length > i) this.search.splice(i, 0, undefined);
      this.moved(); syncFrom = 0;
    } else {
      for (let i = 0; i < list.length; i++) this.entries.push(list[i]);
      this.entries.sort((a, b) => a.time - b.time);
      this.search = []; this.moved(); syncFrom = 0;
    }
    if (this.entries.length > this.maxEntries * 1.1 || (this.maxEntries < 100 && this.entries.length > this.maxEntries)) {
      const k = this.entries.length - this.maxEntries;
      this.entries.splice(0, k);
      if (this.search.length) this.search.splice(0, k);
      this.moved(); syncFrom = 0;
    }
    this.syncColumns(syncFrom);
    this.notify(true);
  }

  setEntries(entries: readonly LogEntry[]) {
    const { ordered, hasBad } = scanOrder(entries, -Infinity);
    const arr = hasBad
      ? entries.filter((e) => isFinite(e.time))
      : ordered && entries.length > this.maxEntries
        ? entries.slice(entries.length - this.maxEntries)
        : entries.slice();
    if (!ordered) arr.sort((a, b) => a.time - b.time);
    if (arr.length > this.maxEntries) arr.splice(0, arr.length - this.maxEntries);
    this.entries = arr; this.search = [];
    this.moved(); this.syncColumns(0); this.notify(true);
  }

  clear() { this.entries = []; this.search = []; this.moved(); this.notify(true); }
  private moved() { this.epoch++; this.queries.clear(); }

  private syncColumns(from: number) {
    const n = this.entries.length;
    if (n === 0) return;
    if (this.times.length < n) {
      const cap = from === 0 ? Math.max(256, n + 64) : Math.max(1024, n * 2);
      const nt = new Float64Array(cap), nl = new Uint8Array(cap);
      if (from > 0) { nt.set(this.times.subarray(0, from)); nl.set(this.levelIds.subarray(0, from)); }
      this.times = nt; this.levelIds = nl;
    }
    if (this.cum.length === 0 || this.cum[0].length < n + 1) {
      const cap = from === 0 ? Math.max(257, n + 65) : Math.max(1024, (n + 1) * 2);
      this.cum = LOG_LEVELS.map((_, l) => {
        const a = new Int32Array(cap);
        if (from > 0 && this.cum[l]) a.set(this.cum[l].subarray(0, from + 1));
        return a;
      });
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
    for (const l of f.levels) { const idx = LEVEL_INDEX[l]; if (idx !== undefined) bits |= 1 << idx; }
    return bits === 63 ? -1 : bits;
  }

  query(f: LogFilter = {}): readonly number[] {
    const bits = LogStore.levelBits(f);
    if (bits === 0) return [];
    const [a, b] = this.bounds(f), needle = (f.text ?? "").trim().toLowerCase();
    const key = `${bits}\u0001${f.from === undefined ? "u" : f.from}\u0001${f.to === undefined ? "u" : f.to}\u0001${needle}`;
    const hit = this.queries.get(key), n = this.entries.length;
    let from = a, out: number[];
    if (hit && hit.epoch === this.epoch) {
      if (hit.scanned >= n) return hit.result;
      from = Math.max(a, hit.scanned); out = hit.result;
    } else if (bits < 0 && !needle && b > a) {
      out = new Array<number>(b - a);
      for (let i = a; i < b; i++) out[i - a] = i;
      from = b;
    } else out = [];
    if (from < b) {
      const { entries, levelIds: lids, search } = this;
      if (!needle) {
        for (let i = from; i < b; i++) if (bits < 0 || ((bits >> lids[i]) & 1)) out.push(i);
      } else {
        const hasNul = needle.indexOf("\u0000") >= 0, hasEq = needle.indexOf("=") >= 0;
        const hitMap: Record<string, boolean> = Object.create(null);
        let hitCount = 0;
        const check = (s: string) => {
          const v = hitMap[s];
          if (v !== undefined) return v;
          const ok = s.indexOf(needle) >= 0 || s.toLowerCase().indexOf(needle) >= 0;
          if (hitCount < 2048) { hitMap[s] = ok; hitCount++; }
          return ok;
        };
        for (let i = from; i < b; i++) {
          if (bits >= 0 && !((bits >> lids[i]) & 1)) continue;
          const e = entries[i];
          if (hasNul) {
            let s = e.message;
            if (e.service) s += "\u0000" + e.service;
            if (e.attributes) for (const k in e.attributes) s += "\u0000" + k + "=" + String(e.attributes[k]);
            if (s.toLowerCase().indexOf(needle) >= 0) out.push(i);
            continue;
          }
          if (e.service && check(e.service)) { out.push(i); continue; }
          let ml = search[i];
          if (ml !== undefined) {
            if (ml.indexOf(needle) >= 0) { out.push(i); continue; }
          } else {
            const m = e.message;
            if (m.indexOf(needle) >= 0) { out.push(i); continue; }
            ml = m.toLowerCase(); search[i] = ml;
            if (ml.indexOf(needle) >= 0) { out.push(i); continue; }
          }
          const attr = e.attributes;
          if (attr) {
            for (const k in attr) {
              const v = attr[k], vs = typeof v === "string" ? v : String(v);
              if (hasEq ? (k + "=" + vs).toLowerCase().indexOf(needle) >= 0 : check(k) || check(vs)) { out.push(i); break; }
            }
          }
        }
      }
    }
    this.queries.delete(key);
    this.queries.set(key, { epoch: this.epoch, scanned: n, result: out });
    if (this.queries.size > 4) this.queries.delete(this.queries.keys().next().value!);
    return out;
  }

  levelCounts(f: LogFilter = {}): Record<LogLevel, number> {
    const c = [0, 0, 0, 0, 0, 0], needle = (f.text ?? "").trim();
    if (!needle) {
      const [a, b] = this.bounds(f);
      if (a < b && this.entries.length > 0) for (let l = 0; l < 6; l++) c[l] = this.cum[l][b] - this.cum[l][a];
    } else for (const i of this.query({ text: needle, from: f.from, to: f.to })) c[this.levelIds[i]]++;
    return { trace: c[0], debug: c[1], info: c[2], warn: c[3], error: c[4], fatal: c[5] };
  }

  histogram(t0: number, t1: number, step: number, f: LogFilter = {}): LogHistogram {
    const empty = (len: number) => Object.fromEntries(LOG_LEVELS.map((l) => [l, new Float64Array(len)])) as Record<LogLevel, Float64Array>;
    if (!isFinite(t0) || !isFinite(t1) || !(step > 0) || !isFinite(step) || t1 < t0) {
      return { t0: isFinite(t0) ? t0 : 0, step: step > 0 && isFinite(step) ? step : 1, buckets: 0, counts: empty(0), max: 0 };
    }
    let effStep = step, start = Math.floor(t0 / effStep) * effStep, buckets = Math.max(1, Math.ceil((t1 - start) / effStep));
    if (buckets > MAX_BUCKETS) {
      effStep = (t1 - t0) / (MAX_BUCKETS - 1);
      start = Math.floor(t0 / effStep) * effStep;
      buckets = Math.min(MAX_BUCKETS, Math.max(1, Math.ceil((t1 - start) / effStep)));
    }
    const counts = empty(buckets), cols = LOG_LEVELS.map((l) => counts[l]);
    const bits = LogStore.levelBits(f), needle = (f.text ?? "").trim().toLowerCase();
    if (this.entries.length > 0 && bits !== 0) {
      const end = this.upper(t1);
      if (!needle) {
        let lo = this.lower(t0);
        for (let k = 0; lo < end && k < buckets; k++) {
          const hi = k === buckets - 1 ? end : Math.max(lo, Math.min(end, this.lower(start + (k + 1) * effStep)));
          if (hi > lo) {
            for (let l = 0; l < 6; l++) if (bits < 0 || ((bits >> l) & 1)) cols[l][k] = this.cum[l][hi] - this.cum[l][lo];
            lo = hi;
          }
        }
      } else {
        const m = this.query({ levels: f.levels, text: f.text }), { times, levelIds } = this;
        for (let i = bsearch(m.length, (j) => times[m[j]] >= t0); i < m.length && m[i] < end; i++) {
          cols[levelIds[m[i]]][Math.min(buckets - 1, Math.max(0, Math.floor((times[m[i]] - start) / effStep)))]++;
        }
      }
    }
    let max = 0;
    const [a0, a1, a2, a3, a4, a5] = cols;
    for (let k = 0; k < buckets; k++) { const s = a0[k] + a1[k] + a2[k] + a3[k] + a4[k] + a5[k]; if (s > max) max = s; }
    return { t0: start, step: effStep, buckets, counts, max };
  }
}
