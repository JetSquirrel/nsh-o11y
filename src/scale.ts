/** Axis ticks and value formatting: calendar time ticks, 1-2-5 value ticks, and observability units. */

const SECOND = 1000, MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000, MONTH = 30 * DAY, YEAR = 365 * DAY;
const TIME_STEPS = [
  1, 2, 5, 10, 20, 50, 100, 200, 500, SECOND, 2 * SECOND, 5 * SECOND, 10 * SECOND, 15 * SECOND, 30 * SECOND,
  MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE,
  HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 14 * DAY,
];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SI = ["", "k", "M", "G", "T", "P", "E"], SI_SMALL = ["", "m", "µ", "n", "p"];
const DURATION_UNITS: readonly [number, string][] = [[DAY, "d"], [HOUR, "h"], [MINUTE, "min"], [SECOND, "s"], [1, "ms"], [1e-3, "µs"], [1e-6, "ns"]];
const SCALED_UNITS: Record<string, readonly [number, readonly string[], string, string]> = {
  bytes: [1024, ["B", "KiB", "MiB", "GiB", "TiB", "PiB"], "", " "],
  decbytes: [1000, ["B", "kB", "MB", "GB", "TB", "PB"], "", " "],
  bits: [1000, ["b", "kb", "Mb", "Gb", "Tb", "Pb"], "", " "],
  reqps: [1000, SI, " req/s", ""], ops: [1000, SI, " ops/s", ""],
};

export type TimeZone = "local" | "utc";
export interface Tick { value: number; label: string }
export type Unit = "none" | "short" | "percent" | "percentunit" | "bytes" | "decbytes" | "bits" | "ms" | "s" | "ns" | "reqps" | "ops" | ((v: number) => string);

const pad2 = (n: number) => (n < 10 ? "0" + n : String(n));
const pad3 = (n: number) => (n < 10 ? "00" + n : n < 100 ? "0" + n : String(n));

function makeTime(tz: TimeZone, y: number, mo: number, d: number, h = 0): number {
  if (y >= 0 && y < 100) {
    const dt = new Date(0);
    if (tz === "utc") { dt.setUTCFullYear(y, mo, d); dt.setUTCHours(h, 0, 0, 0); }
    else { dt.setFullYear(y, mo, d); dt.setHours(h, 0, 0, 0); }
    return dt.getTime();
  }
  return tz === "utc" ? Date.UTC(y, mo, d, h) : new Date(y, mo, d, h).getTime();
}

export function formatTime(t: number, step: number, tz: TimeZone = "local"): string {
  if (!isFinite(t)) return "–";
  const dt = new Date(t), u = tz === "utc";
  const h = u ? dt.getUTCHours() : dt.getHours(), mi = u ? dt.getUTCMinutes() : dt.getMinutes();
  if (step < MINUTE) {
    const s = u ? dt.getUTCSeconds() : dt.getSeconds();
    return step < SECOND
      ? `${pad2(h)}:${pad2(mi)}:${pad2(s)}.${pad3(u ? dt.getUTCMilliseconds() : dt.getMilliseconds())}`
      : `${pad2(h)}:${pad2(mi)}:${pad2(s)}`;
  }
  const mo = u ? dt.getUTCMonth() : dt.getMonth();
  if (step < DAY && (h !== 0 || mi !== 0)) return `${pad2(h)}:${pad2(mi)}`;
  if (step < MONTH) return `${MONTHS[mo]} ${u ? dt.getUTCDate() : dt.getDate()}`;
  const y = u ? dt.getUTCFullYear() : dt.getFullYear();
  return step < YEAR && mo !== 0 ? MONTHS[mo] : String(y);
}

export function formatTimeFull(t: number, span: number, tz: TimeZone = "local"): string {
  if (!isFinite(t)) return "–";
  const dt = new Date(t), u = tz === "utc";
  const date = `${u ? dt.getUTCFullYear() : dt.getFullYear()}-${pad2((u ? dt.getUTCMonth() : dt.getMonth()) + 1)}-${pad2(u ? dt.getUTCDate() : dt.getDate())}`;
  const time = `${pad2(u ? dt.getUTCHours() : dt.getHours())}:${pad2(u ? dt.getUTCMinutes() : dt.getMinutes())}:${pad2(u ? dt.getUTCSeconds() : dt.getSeconds())}`;
  return span < 10 * SECOND ? `${date} ${time}.${pad3(u ? dt.getUTCMilliseconds() : dt.getMilliseconds())}` : `${date} ${time}`;
}

function step125(raw: number, allow25: boolean): number {
  if (!(raw > 0) || !isFinite(raw)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : allow25 && f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}

export function timeTicks(t0: number, t1: number, width: number, minGap = 80, tz: TimeZone = "local"): { step: number; ticks: Tick[] } {
  const span = t1 - t0;
  if (!(span > 0) || !isFinite(span) || !(width > 0) || !isFinite(t0) || !isFinite(t1)) return { step: 0, ticks: [] };
  const gap = minGap > 0 && isFinite(minGap) ? minGap : 80, want = (span * gap) / width, ticks: Tick[] = [];
  if (want > TIME_STEPS[TIME_STEPS.length - 1]) {
    const dt = new Date(t0), u = tz === "utc";
    const y0 = u ? dt.getUTCFullYear() : dt.getFullYear(), mo0 = u ? dt.getUTCMonth() : dt.getMonth();
    const years = want > YEAR ? Math.max(1, step125(want / YEAR, false)) : 0;
    const stepMo = years ? years * 12 : want > 6 * MONTH ? 12 : want > 3 * MONTH ? 6 : want > MONTH ? 3 : 1;
    const step = years ? years * YEAR : stepMo * MONTH;
    let mo = years ? Math.floor(y0 / years) * stepMo : y0 * 12 + Math.floor(mo0 / stepMo) * stepMo, prev = -Infinity;
    for (let g = 0; g < 500; g++, mo += stepMo) {
      const t = makeTime(tz, Math.floor(mo / 12), ((mo % 12) + 12) % 12, 1);
      if (t > t1 || t <= prev) break;
      if (t >= t0) { ticks.push({ value: t, label: formatTime(t, step, tz) }); prev = t; }
    }
    return { step, ticks };
  }
  const step = timeStep(want);
  const advance = (t: number): number => {
    if (tz === "local" && step >= HOUR) {
      const dt = new Date(t), next = step >= DAY
        ? makeTime(tz, dt.getFullYear(), dt.getMonth(), dt.getDate() + step / DAY)
        : makeTime(tz, dt.getFullYear(), dt.getMonth(), dt.getDate(), dt.getHours() + step / HOUR);
      if (next > t) return next;
    }
    return t + step;
  };
  let start: number;
  if (step < HOUR || tz === "utc") {
    const offset = tz === "utc" || step < MINUTE ? 0 : -new Date(t0).getTimezoneOffset() * MINUTE;
    start = step >= DAY && tz === "utc" ? Math.ceil(t0 / step) * step : Math.ceil((t0 + offset) / step) * step - offset;
  } else {
    const dt = new Date(t0), h = step < DAY ? Math.floor(dt.getHours() / (step / HOUR)) * (step / HOUR) : 0;
    start = makeTime(tz, dt.getFullYear(), dt.getMonth(), dt.getDate(), h);
    for (let g = 0; start < t0 && g < 100; g++) { const next = advance(start); if (next <= start) break; start = next; }
  }
  for (let t = start, prev = -Infinity, g = 0; t <= t1 && t > prev && g < 1000; g++, prev = t, t = advance(t)) {
    ticks.push({ value: t, label: formatTime(t, step, tz) });
  }
  return { step, ticks };
}

export function timeStep(raw: number): number {
  if (!(raw > 0)) return TIME_STEPS[0];
  for (const s of TIME_STEPS) if (s >= raw) return s;
  return Math.ceil(raw / DAY) * DAY;
}

export const niceStep = (raw: number) => step125(raw, true);

export function valueTicks(v0: number, v1: number, height: number, minGap = 32): number[] {
  const span = v1 - v0;
  if (!(span > 0) || !isFinite(span) || !(height > 0)) return [];
  const step = niceStep((span * minGap) / height), eps = step * 1e-9, out: number[] = [];
  for (let k = Math.ceil(v0 / step - 1e-9), prev = -Infinity, g = 0; g < 200; k++, g++) {
    const v = Math.abs(k * step) < eps ? 0 : k * step;
    if (v > v1 + eps || v <= prev) break;
    out.push(v); prev = v;
  }
  return out;
}

export function niceRange(lo: number, hi: number, height: number, softMin?: number, softMax?: number): [number, number] {
  if (!(lo <= hi)) { lo = softMin ?? (softMax !== undefined ? Math.min(0, softMax - 1) : 0); hi = softMax ?? Math.max(1, lo + 1); }
  if (softMin !== undefined && softMin < lo) lo = softMin;
  if (softMax !== undefined && softMax > hi) hi = softMax;
  if (lo > hi) [lo, hi] = [hi, lo];
  if (hi === lo) {
    const pad = lo === 0 ? 1 : Math.abs(lo) * 0.1;
    lo -= pad; hi += pad;
    if (softMin !== undefined && lo < softMin && hi > softMin) lo = softMin;
    if (softMax !== undefined && hi > softMax && lo < softMax) hi = softMax;
  }
  const step = niceStep(((hi - lo) * 32) / Math.max(40, height));
  let nlo = Math.floor(lo / step) * step, nhi = Math.ceil(hi / step) * step;
  if (nlo > lo) nlo = Math.min(lo, nlo - step);
  if (nhi < hi) nhi = Math.max(hi, nhi + step);
  return [nlo, nhi <= nlo ? nlo + step : nhi];
}

function decimalsFor(step: number): number {
  if (!(step > 0) || !isFinite(step)) return 2;
  const exp = Math.floor(Math.log10(step) + 1e-9);
  return Math.max(0, Math.min(6, -exp + (Math.abs(step / Math.pow(10, exp) - 2.5) < 1e-6 ? 1 : 0)));
}

function fixed(v: number, d: number): string {
  const s = v.toFixed(d);
  if (s.indexOf(".") < 0) return s;
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 48) end--;
  if (end > 0 && s.charCodeAt(end - 1) === 46) end--;
  return end === s.length ? s : s.slice(0, end);
}

/** `a` (not negative) as `fixed(a, d)` rounds it. */
const rounds = (a: number, d: number) => Number(a.toFixed(d));

const autoDecimals = (a: number, st?: number) => (st !== undefined && st > 0 ? decimalsFor(st) : a >= 100 ? 0 : a >= 10 ? 1 : 2);

function scaled(v: number, base: number, names: readonly string[], suffix: string, step?: number, space = ""): string {
  const a = Math.abs(v);
  let r = step !== undefined && step > 0 ? Math.max(step, a) : a, i = 0;
  while (r >= base && i < names.length - 1) { r /= base; i++; }
  let sc = Math.pow(base, i), d = autoDecimals(a / sc, step !== undefined ? step / sc : undefined);
  // The unit is picked before rounding: 999.96 would read "1000", 1023.7 bytes "1024 B". Take the next one.
  if (i < names.length - 1 && rounds(a / sc, d) >= base) { i++; sc *= base; d = autoDecimals(a / sc, step !== undefined ? step / sc : undefined); }
  return fixed(v / sc, d) + space + names[i] + suffix;
}

function duration(v: number, unit: "ns" | "ms" | "s", step?: number): string {
  const toMs = (x: number) => (unit === "s" ? x * 1000 : unit === "ns" ? x / 1e6 : x);
  const ms = toMs(v), stepMs = step !== undefined ? toMs(step) : undefined;
  const a = Math.max(Math.abs(ms), stepMs !== undefined ? Math.abs(stepMs) : 0);
  for (let i = 0; i < DURATION_UNITS.length; i++) {
    const [size, name] = DURATION_UNITS[i];
    if (a >= size || i === DURATION_UNITS.length - 1) {
      const d = autoDecimals(Math.abs(ms / size), stepMs !== undefined ? stepMs / size : undefined);
      // 59 999.7 ms rounds to "60 s": read it in the larger unit, "1 min".
      if (i > 0 && rounds(Math.abs(ms) / size, d) * size >= DURATION_UNITS[i - 1][0]) {
        const [up, upName] = DURATION_UNITS[i - 1];
        return fixed(ms / up, autoDecimals(Math.abs(ms / up), stepMs !== undefined ? stepMs / up : undefined)) + " " + upName;
      }
      return fixed(ms / size, d) + " " + name;
    }
  }
  return String(v);
}

export function formatValue(v: number, unit: Unit = "short", step?: number): string {
  if (v !== v) return "–";
  if (typeof unit === "function") return unit(v);
  if (!isFinite(v)) return v > 0 ? "∞" : "−∞";
  if (unit === "none") return fixed(v, step !== undefined ? decimalsFor(step) : Math.abs(v) >= 100 ? 0 : 2);
  if (unit === "percent" || unit === "percentunit") {
    const m = unit === "percentunit" ? 100 : 1, sv = v * m;
    return fixed(sv, step !== undefined ? decimalsFor(step * m) : Math.abs(sv) >= 10 ? 1 : 2) + "%";
  }
  if (unit === "ms" || unit === "s" || unit === "ns") return v === 0 ? "0" : duration(v, unit, step);
  const spec = SCALED_UNITS[unit];
  if (spec) return scaled(v, spec[0], spec[1], spec[2], step, spec[3]);
  const a = Math.abs(v);
  if (a !== 0 && a < 1 && (step === undefined || step < 1)) {
    if (a >= 0.001 || (step !== undefined && step >= 0.001)) return fixed(v, step !== undefined ? decimalsFor(step) : 3);
    let i = 0, r = a;
    while (r < 1 && i < SI_SMALL.length - 1) { r *= 1000; i++; }
    if (i > 1 && rounds(r, 2) >= 1000) i--;
    return fixed(v * Math.pow(1000, i), 2) + SI_SMALL[i];
  }
  return scaled(v, 1000, SI, "", step);
}
