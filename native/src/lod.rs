//! Columnar time series with a min/max pyramid and M4 tracer matching `src/store.ts` byte-for-byte.

use std::io::Write;

const FAN_BITS: u32 = 3;
const FAN: usize = 1 << FAN_BITS;
const MASK: usize = FAN - 1;
const MAX_LEVELS: usize = 10;
const MAX_RESERVE_COLS: usize = 65_536;
const CLEAR_SHRINK_THRESHOLD: usize = 65_536;
const DIGITS2: &[u8; 200] = b"\
0001020304050607080910111213141516171819202122232425262728293031323334353637383940414243444546474849\
5051525354555657585960616263646566676869707172737475767778798081828384858687888990919293949596979899";

#[derive(Clone, Copy, Debug)]
pub struct Trace {
    pub x0: f64, pub x1: f64, pub y0: f64, pub y1: f64,
    pub left: f64, pub top: f64, pub width: f64, pub height: f64,
    pub density: f64, pub baseline: f64, pub span_gaps: bool, pub step: bool, pub scale: f64,
}

#[derive(Default, Clone, Copy, Debug, PartialEq)]
pub struct Stats { pub samples: usize, pub points: usize, pub decimated: bool }

#[derive(Default)]
struct Pyramid { min: Vec<Vec<f64>>, max: Vec<Vec<f64>> }

pub struct Series { x: Vec<f64>, y: Vec<Vec<f64>>, pyr: Vec<Pyramid>, levels: usize, max_points: usize }

/// Matches JS `Math.round` (halfway values round toward +infinity).
#[inline(always)] fn js_round(v: f64) -> f64 { let f = v.floor(); if v - f >= 0.5 { f + 1. } else { f } }
#[inline(always)] fn r1(v: f64) -> f64 { js_round(v * 10.) / 10. }

#[inline]
fn push_u64(d: &mut Vec<u8>, mut u: u64) {
    let (mut buf, mut i) = ([0u8; 20], 20);
    while u >= 100 {
        let p = (u % 100) as usize * 2;
        u /= 100; i -= 2;
        buf[i..i + 2].copy_from_slice(&DIGITS2[p..p + 2]);
    }
    if u >= 10 { i -= 2; buf[i..i + 2].copy_from_slice(&DIGITS2[u as usize * 2..u as usize * 2 + 2]); }
    else { i -= 1; buf[i] = b'0' + u as u8; }
    d.extend_from_slice(&buf[i..]);
}

/// Formats a rounded coordinate identically to JS `String(number)`.
#[inline]
fn push_num(d: &mut Vec<u8>, v: f64) {
    let av = v.abs();
    if v == v.trunc() && av < 1e15 {
        if v < 0. { d.push(b'-'); }
        push_u64(d, av as u64);
        return;
    }
    let t10 = (av * 10.).round();
    if t10 < 1e14 && t10 / 10. == av {
        if v < 0. { d.push(b'-'); }
        let u = t10 as u64;
        push_u64(d, u / 10);
        d.extend_from_slice(&[b'.', b'0' + (u % 10) as u8]);
    } else { let _ = write!(d, "{v}"); }
}

/// Branchless NaN-skipping min/max (`acc` must never be NaN; compiles to x86 `minsd`/`maxsd`).
#[inline(always)] fn fmin(v: f64, acc: f64) -> f64 { if v < acc { v } else { acc } }
#[inline(always)] fn fmax(v: f64, acc: f64) -> f64 { if v > acc { v } else { acc } }

#[inline(always)]
fn fold8(c_lo: &[f64; FAN], c_hi: &[f64; FAN]) -> (f64, f64) {
    let (mut lo, mut hi) = ([f64::INFINITY; 4], [f64::NEG_INFINITY; 4]);
    for i in 0..4 {
        lo[i] = fmin(c_lo[i + 4], fmin(c_lo[i], lo[i]));
        hi[i] = fmax(c_hi[i + 4], fmax(c_hi[i], hi[i]));
    }
    (fmin(fmin(lo[0], lo[1]), fmin(lo[2], lo[3])), fmax(fmax(hi[0], hi[1]), fmax(hi[2], hi[3])))
}

#[inline(always)]
fn fold_slice(mn: &[f64], mx: &[f64], mut lo: f64, mut hi: f64) -> (f64, f64) {
    let (mut cl, mut ch) = (mn.chunks_exact(FAN), mx.chunks_exact(FAN));
    for (a, b) in (&mut cl).zip(&mut ch) {
        let (l, h) = fold8(a.try_into().unwrap(), b.try_into().unwrap());
        lo = fmin(l, lo); hi = fmax(h, hi);
    }
    for (&a, &b) in cl.remainder().iter().zip(ch.remainder()) { lo = fmin(a, lo); hi = fmax(b, hi); }
    (lo, hi)
}

#[inline(always)]
fn fold_blocks(src_min: &[f64], src_max: &[f64], dst_min: &mut Vec<f64>, dst_max: &mut Vec<f64>, from: usize) {
    let count = src_min.len().div_ceil(FAN);
    dst_min.truncate(from); dst_max.truncate(from);
    dst_min.reserve(count.saturating_sub(from)); dst_max.reserve(count.saturating_sub(from));
    let (mut cl, mut ch) = (src_min[from << FAN_BITS..].chunks_exact(FAN), src_max[from << FAN_BITS..].chunks_exact(FAN));
    for (a, b) in (&mut cl).zip(&mut ch) {
        let (lo, hi) = fold8(a.try_into().unwrap(), b.try_into().unwrap());
        dst_min.push(lo); dst_max.push(hi);
    }
    if !cl.remainder().is_empty() {
        let (lo, hi) = fold_slice(cl.remainder(), ch.remainder(), f64::INFINITY, f64::NEG_INFINITY);
        dst_min.push(lo); dst_max.push(hi);
    }
}

#[inline]
fn fold_level(y: &[f64], p: &mut Pyramid, l: usize, from: usize) {
    if l == 1 { fold_blocks(y, y, &mut p.min[0], &mut p.max[0], from); }
    else {
        let ((p_mn, c_mn), (p_mx, c_mx)) = (p.min.split_at_mut(l - 1), p.max.split_at_mut(l - 1));
        fold_blocks(&p_mn[l - 2], &p_mx[l - 2], &mut c_mn[0], &mut c_mx[0], from);
    }
}

#[inline] fn blocks(n: usize, level: usize) -> usize { n.div_ceil(1usize << (FAN_BITS as usize * level)) }
fn levels_for(n: usize) -> usize { let mut l = 0; while n > 1 << (FAN_BITS as usize * l) && l < MAX_LEVELS { l += 1; } l }

#[inline]
fn extend_f64_le(dst: &mut Vec<f64>, bytes: &[u8]) {
    let count = bytes.len() / 8;
    if count == 0 { return; }
    dst.reserve(count);
    #[cfg(target_endian = "little")]
    // SAFETY: `dst` has spare capacity for `count` f64s, byte copy handles unaligned input, all 64-bit patterns are valid f64.
    unsafe {
        let old = dst.len();
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), dst.as_mut_ptr().add(old).cast::<u8>(), count * 8);
        dst.set_len(old + count);
    }
    #[cfg(not(target_endian = "little"))]
    dst.extend(bytes.chunks_exact(8).map(|c| f64::from_le_bytes(c.try_into().unwrap())));
}

fn validate_bytes(x: &[u8], ys: &[u8], series: usize) -> Result<(usize, usize), String> {
    if x.len() % 8 != 0 || ys.len() % 8 != 0 {
        return Err(format!("expected 8-byte aligned f64 buffers, got {} and {} bytes", x.len(), ys.len()));
    }
    let (k, yv) = (x.len() / 8, ys.len() / 8);
    if k == 0 { return if yv == 0 { Ok((0, 0)) } else { Err(format!("expected 0 values for empty x, got {yv} values")) }; }
    if yv % k != 0 || yv / k > series { return Err(format!("expected up to {series} series of {k} values, got {yv} values")); }
    Ok((k, yv / k))
}

fn gallop(xs: &[f64], a: usize, i1: usize, guess: usize, edge: f64) -> usize {
    let mut stride = 1usize;
    let (lo2, hi2) = if xs[guess] < edge {
        let (mut lo, mut hi) = (guess + 1, guess + 1);
        while hi < i1 && xs[hi] < edge { lo = hi + 1; hi = hi.saturating_add(stride); stride = stride.saturating_mul(2); }
        (lo, hi.min(i1))
    } else {
        let (mut lo, mut hi) = (guess.saturating_sub(1), guess);
        while lo > a && xs[lo] >= edge { hi = lo; lo = lo.saturating_sub(stride); stride = stride.saturating_mul(2); }
        (lo.max(a), hi)
    };
    lo2 + xs[lo2..hi2].partition_point(|&v| v < edge)
}

struct PathWriter { d: Vec<u8>, open: bool, run_x: f64, points: usize, baseline: f64, fill: bool, step: bool }

impl PathWriter {
    fn new(cap: usize, baseline: f64, step: bool) -> Self {
        Self { d: Vec::with_capacity(cap), open: false, run_x: 0., points: 0, baseline, fill: !baseline.is_nan(), step }
    }
    #[inline] fn close(&mut self) {
        self.d.push(b'V'); push_num(&mut self.d, self.baseline);
        self.d.push(b'H'); push_num(&mut self.d, self.run_x); self.d.push(b'Z');
    }
    #[inline] fn gap(&mut self, span: bool) { if !span && self.open { if self.fill { self.close(); } self.open = false; } }
    #[inline] fn point(&mut self, px: f64, py: f64) {
        if !self.open {
            self.d.push(b'M'); push_num(&mut self.d, px); self.d.push(b' ');
            if self.fill { push_num(&mut self.d, self.baseline); self.d.push(b'V'); }
            push_num(&mut self.d, py);
            self.open = true; self.run_x = px;
        } else {
            self.d.push(if self.step { b'H' } else { b'L' }); push_num(&mut self.d, px);
            self.d.push(if self.step { b'V' } else { b' ' }); push_num(&mut self.d, py);
        }
        self.points += 1;
    }
    #[inline] fn vline(&mut self, py: f64) { self.d.push(b'V'); push_num(&mut self.d, py); self.points += 1; }
    fn finish(mut self) -> (String, usize) {
        if self.open && self.fill { self.close(); }
        // SAFETY: Only ASCII path commands/digits and UTF-8 `write!` output are written to `self.d`.
        (unsafe { String::from_utf8_unchecked(self.d) }, self.points)
    }
}

impl Series {
    pub fn new(series: usize, max_points: usize) -> Self {
        let s = series.max(1);
        Self {
            x: Vec::new(), y: vec![Vec::new(); s], pyr: (0..s).map(|_| Pyramid::default()).collect(),
            levels: 0, max_points: if max_points == 0 { usize::MAX } else { max_points },
        }
    }
    pub fn series_count(&self) -> usize { self.y.len() }
    pub fn len(&self) -> usize { self.x.len() }
    pub fn is_empty(&self) -> bool { self.x.is_empty() }
    pub fn times(&self) -> &[f64] { &self.x }
    pub fn values(&self, s: usize) -> Option<&[f64]> { self.y.get(s).map(Vec::as_slice) }
    pub fn x(&self, i: usize) -> Option<f64> { self.x.get(i).copied() }
    pub fn y(&self, s: usize, i: usize) -> Option<f64> { self.y.get(s).and_then(|c| c.get(i)).copied() }
    pub fn reserve(&mut self, n: usize) { self.x.reserve(n); self.y.iter_mut().for_each(|c| c.reserve(n)); }

    fn finish_write(&mut self, reset: bool, start: usize) {
        if reset { self.rebuild(0); } else { self.extend(start); self.trim(); }
    }
    fn fill_ys(&mut self, ys: &[Vec<f64>], skip: usize, total: usize, target: usize, clear: bool) {
        for (s, col) in self.y.iter_mut().enumerate() {
            if clear { col.clear(); }
            if let Some(src) = ys.get(s) {
                let end = src.len().min(total);
                if end > skip { col.extend_from_slice(&src[skip..end]); }
            }
            col.resize(target, f64::NAN);
        }
    }
    pub fn set_data(&mut self, mut x: Vec<f64>, ys: Vec<Vec<f64>>) {
        let (total, skip) = (x.len(), x.len().saturating_sub(self.max_points));
        if skip > 0 { x.drain(..skip); }
        self.x = x;
        self.fill_ys(&ys, skip, total, total - skip, true);
        self.rebuild(0);
    }
    pub fn append(&mut self, x: &[f64], ys: &[Vec<f64>]) {
        let k = x.len();
        if k == 0 { return; }
        let reset = k >= self.max_points;
        let skip = if reset { k - self.max_points } else { 0 };
        let start = if reset { self.x.clear(); 0 } else { self.x.len() };
        self.x.extend_from_slice(&x[skip..]);
        self.fill_ys(ys, skip, k, start + (k - skip), reset);
        self.finish_write(reset, start);
    }
    pub fn set_data_bytes(&mut self, x: &[u8], ys: &[u8]) -> Result<(), String> { self.ingest_bytes(x, ys, true) }
    pub fn append_bytes(&mut self, x: &[u8], ys: &[u8]) -> Result<(), String> { self.ingest_bytes(x, ys, false) }

    fn ingest_bytes(&mut self, x_bytes: &[u8], ys_bytes: &[u8], replace: bool) -> Result<(), String> {
        let (k, cols) = validate_bytes(x_bytes, ys_bytes, self.y.len())?;
        if !replace && k == 0 { return Ok(()); }
        let reset = replace || k >= self.max_points;
        let skip = if reset { k.saturating_sub(self.max_points) } else { 0 };
        let start = if reset { self.x.clear(); 0 } else { self.x.len() };
        extend_f64_le(&mut self.x, &x_bytes[skip * 8..]);
        for (s, col) in self.y.iter_mut().enumerate() {
            if reset { col.clear(); }
            if s < cols { extend_f64_le(col, &ys_bytes[(s * k + skip) * 8..(s + 1) * k * 8]); }
            else { col.resize(start + (k - skip), f64::NAN); }
        }
        self.finish_write(reset, start);
        Ok(())
    }
    pub fn append_row(&mut self, x: f64, row: &[f64]) {
        let start = self.x.len();
        self.x.push(x);
        for (s, col) in self.y.iter_mut().enumerate() { col.push(row.get(s).copied().unwrap_or(f64::NAN)); }
        self.finish_write(false, start);
    }
    pub fn clear(&mut self) {
        for v in std::iter::once(&mut self.x).chain(&mut self.y) {
            v.clear();
            if v.capacity() > CLEAR_SHRINK_THRESHOLD { v.shrink_to_fit(); }
        }
        self.rebuild(0);
    }
    pub fn dispose(&mut self) {
        self.x = Vec::new();
        self.y.iter_mut().for_each(|c| *c = Vec::new());
        self.pyr.iter_mut().for_each(|p| { p.min = Vec::new(); p.max = Vec::new(); });
        self.levels = 0;
    }
    fn drain_front(&mut self, k: usize) { self.x.drain(..k); self.y.iter_mut().for_each(|c| { c.drain(..k); }); }

    fn trim(&mut self) {
        let n = self.x.len();
        if n <= self.max_points { return; }
        let (over, slop) = (n - self.max_points, (self.max_points >> 3).max(64));
        if over < slop { return; }
        if over >= self.max_points { self.drain_front(over); self.rebuild(0); return; }
        let (max_block, mut keep) = (slop.min(over), 0usize);
        while keep < self.levels && (FAN << (FAN_BITS as usize * keep)) <= max_block { keep += 1; }
        let drop = over - over % (1usize << (FAN_BITS as usize * keep));
        self.drain_front(drop);
        if keep == 0 || drop == 0 { self.rebuild(0); return; }
        let n = self.x.len();
        let valid_keep = keep.min(levels_for(n));
        for p in &mut self.pyr {
            for l in 1..=valid_keep {
                let (shift, count) = (drop >> (FAN_BITS as usize * l), blocks(n, l));
                for v in [&mut p.min[l - 1], &mut p.max[l - 1]] { v.drain(..shift); v.truncate(count); }
            }
        }
        self.rebuild(valid_keep);
    }
    fn rebuild(&mut self, from: usize) {
        let levels = levels_for(self.x.len());
        for (s, p) in self.pyr.iter_mut().enumerate() {
            p.min.truncate(levels); p.max.truncate(levels);
            for l in (from.min(p.min.len()) + 1)..=levels {
                if p.min.len() < l { p.min.push(Vec::new()); p.max.push(Vec::new()); }
                fold_level(&self.y[s], p, l, 0);
            }
        }
        self.levels = levels;
    }
    fn extend(&mut self, start: usize) {
        let n = self.x.len();
        if start >= n { return; }
        let (levels, old) = (levels_for(n), self.levels);
        for (s, p) in self.pyr.iter_mut().enumerate() {
            let mut bs = start;
            for l in 1..=levels.min(old) { let first = bs >> FAN_BITS; fold_level(&self.y[s], p, l, first); bs = first; }
        }
        if levels > old { self.rebuild(old); }
    }

    pub fn lower_bound(&self, x: f64) -> usize { self.x.partition_point(|&v| v < x) }
    pub fn upper_bound(&self, x: f64) -> usize { self.x.partition_point(|&v| v <= x) }
    pub fn padded_bounds(&self, x0: f64, x1: f64) -> (usize, usize) {
        (self.lower_bound(x0).saturating_sub(1), (self.upper_bound(x1) + 1).min(self.x.len()))
    }
    pub fn nearest(&self, x: f64) -> Option<usize> {
        let n = self.x.len();
        if n == 0 { return None; }
        let i = self.lower_bound(x);
        Some(if i == 0 { 0 } else if i >= n { n - 1 } else if x - self.x[i - 1] <= self.x[i] - x { i - 1 } else { i })
    }
    pub fn range_min_max(&self, s: usize, mut a: usize, mut b: usize) -> (f64, f64) {
        let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
        let Some(y) = self.y.get(s) else { return (lo, hi); };
        let p = &self.pyr[s];
        b = b.min(y.len());
        let mut l = 0;
        while a < b {
            let (mn, mx): (&[f64], &[f64]) = if l == 0 { (y, y) } else { (&p.min[l - 1], &p.max[l - 1]) };
            if l < self.levels && b - a >= FAN * 2 {
                let (a_end, b_start) = ((a + MASK) & !MASK, b & !MASK);
                (lo, hi) = fold_slice(&mn[a..a_end], &mx[a..a_end], lo, hi);
                (lo, hi) = fold_slice(&mn[b_start..b], &mx[b_start..b], lo, hi);
                a = a_end >> FAN_BITS; b = b_start >> FAN_BITS; l += 1;
            } else { return fold_slice(&mn[a..b], &mx[a..b], lo, hi); }
        }
        (lo, hi)
    }
    pub fn trace(&self, s: usize, o: &Trace) -> (String, Stats) {
        let (i0, i1) = self.padded_bounds(o.x0, o.x1);
        self.trace_bounds(s, o, i0, i1)
    }
    pub fn trace_bounds(&self, s: usize, o: &Trace, i0: usize, i1: usize) -> (String, Stats) {
        let mut stats = Stats::default();
        if self.x.is_empty() || s >= self.y.len()
            || ![o.x0, o.x1, o.y0, o.y1, o.left, o.top, o.width, o.height].iter().all(|v| v.is_finite())
            || !(o.x1 > o.x0) || !(o.width > 0.) || !(o.height > 0.)
        { return (String::new(), stats); }
        let (xs, y) = (&self.x, &self.y[s]);
        let scale = if o.scale.is_finite() && o.scale > 0. { o.scale } else { 0. };
        let rr = move |v: f64| if scale > 0. { js_round(v * scale) } else { r1(v) };
        let (kx, ky) = (o.width / (o.x1 - o.x0), if o.y1 == o.y0 { 0. } else { o.height / (o.y1 - o.y0) });
        let (bottom, mid_y) = (o.top + o.height, rr(o.top + o.height / 2.));
        let baseline = if o.baseline.is_finite() { rr(o.baseline) } else { f64::NAN };
        let px_of = |i: usize| rr(o.left + (xs[i] - o.x0) * kx);
        let py_of = |v: f64| if ky == 0. { mid_y } else { rr(bottom - (v - o.y0) * ky) };
        let density = if o.density.is_finite() && o.density > 0. { o.density } else { 1. };
        let cols = ((o.width * density).ceil() as usize).max(1);
        let samples = i1.saturating_sub(i0);
        stats.samples = samples;
        let mut pw = PathWriter::new(samples.min(cols).min(MAX_RESERVE_COLS) * 24, baseline, o.step);
        if samples <= cols.saturating_mul(2) {
            for i in i0..i1 {
                if y[i].is_nan() { pw.gap(o.span_gaps); continue; }
                pw.point(px_of(i), py_of(y[i]));
            }
        } else {
            stats.decimated = true;
            let (col_w, px_w) = ((o.x1 - o.x0) / cols as f64, o.width / cols as f64);
            let mut a = i0;
            if xs[a] < o.x0 { if !y[a].is_nan() { pw.point(px_of(a), py_of(y[a])); } a += 1; }
            let mut c = if a < i1 { ((xs[a] - o.x0) / col_w).floor().max(0.) as usize } else { cols + 1 };
            while c <= cols && a < i1 {
                let b = if c == cols { i1 } else {
                    gallop(xs, a, i1, (a + (i1 - a) / (cols - c + 1)).min(i1 - 1), o.x0 + (c + 1) as f64 * col_w)
                };
                if b == a { c += 1; continue; }
                let px = if c == cols { px_of(b - 1) } else { rr(o.left + (c as f64 + 0.5) * px_w) };
                let (first, last) = (y[a], y[b - 1]);
                let (lo, hi) = if b - a == 1 { (first, first) } else { self.range_min_max(s, a, b) };
                a = b; c += 1;
                if !(lo <= hi) { pw.gap(o.span_gaps); continue; }
                let (yf, yl, yh, ye) = (
                    py_of(if first.is_nan() { lo } else { first }), py_of(lo),
                    py_of(hi), py_of(if last.is_nan() { hi } else { last }),
                );
                pw.point(px, yf);
                if yl != yh {
                    if yf != yl { pw.vline(yl); }
                    pw.vline(yh);
                    if ye != yh { pw.vline(ye); }
                } else if ye != yf { pw.vline(ye); }
            }
        }
        let (path, pts) = pw.finish();
        stats.points = pts;
        (path, stats)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn wave(n: usize) -> (Vec<f64>, Vec<f64>) {
        ((0..n).map(|i| i as f64 * 10.).collect(),
         (0..n).map(|i| ((i as f64) * 0.013).sin() * 50. + ((i * 7919) % 101) as f64 * 0.1).collect())
    }
    fn brute(y: &[f64], a: usize, b: usize) -> (f64, f64) {
        y[a..b].iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(lo, hi), &v| (fmin(v, lo), fmax(v, hi)))
    }
    fn fmt_num(v: f64) -> String { let mut b = Vec::new(); push_num(&mut b, v); String::from_utf8(b).unwrap() }
    fn view(x1: f64, y0: f64, y1: f64, width: f64, height: f64) -> Trace {
        Trace { x0: 0., x1, y0, y1, left: 0., top: 0., width, height, density: 1., baseline: f64::NAN, span_gaps: false, step: false, scale: 0. }
    }
    #[test]
    fn range_min_max_matches_a_scan() {
        let (x, mut y) = wave(70_000);
        for i in [100, 101, 512] { y[i] = f64::NAN; }
        let mut s = Series::new(1, 0);
        s.set_data(x, vec![y.clone()]);
        for &(a, b) in &[(0, 70_000), (3, 9), (5, 4096), (1, 69_999), (12_345, 54_321), (511, 513), (96, 104), (0, 1)] {
            assert_eq!(s.range_min_max(0, a, b), brute(&y, a, b), "{a}..{b}");
        }
        assert_eq!(s.range_min_max(99, 0, 10), (f64::INFINITY, f64::NEG_INFINITY));
        assert_eq!(s.range_min_max(0, 10, 5), (f64::INFINITY, f64::NEG_INFINITY));
    }
    #[test]
    fn appending_builds_the_same_pyramid() {
        let (x, y) = wave(20_000);
        let (mut whole, mut parts) = (Series::new(1, 0), Series::new(1, 0));
        whole.set_data(x.clone(), vec![y.clone()]);
        for (cx, cy) in x.chunks(777).zip(y.chunks(777)) { parts.append(cx, &[cy.to_vec()]); }
        for &(a, b) in &[(0, 20_000), (100, 19_000), (4095, 4097)] { assert_eq!(whole.range_min_max(0, a, b), parts.range_min_max(0, a, b)); }
        let o = view(200_000., -60., 60., 300., 100.);
        assert_eq!(whole.trace(0, &o), parts.trace(0, &o));
    }
    #[test]
    fn append_row_and_bytes_match_set_data() {
        let (x, y) = wave(5_000);
        let (mut whole, mut by_row, mut by_bytes) = (Series::new(1, 0), Series::new(1, 0), Series::new(1, 0));
        whole.set_data(x.clone(), vec![y.clone()]);
        for (&xi, &yi) in x.iter().zip(&y) { by_row.append_row(xi, &[yi]); }
        let xb: Vec<u8> = x.iter().flat_map(|v| v.to_le_bytes()).collect();
        let mut unaligned = vec![0u8];
        unaligned.extend(y.iter().flat_map(|v| v.to_le_bytes()));
        by_bytes.set_data_bytes(&xb, &unaligned[1..]).unwrap();
        for &(a, b) in &[(0, 5_000), (7, 4_993), (511, 513)] {
            assert_eq!(whole.range_min_max(0, a, b), by_row.range_min_max(0, a, b));
            assert_eq!(whole.range_min_max(0, a, b), by_bytes.range_min_max(0, a, b));
        }
        assert!(by_bytes.set_data_bytes(&[1, 2, 3], &[]).is_err() && by_bytes.set_data_bytes(&[], &[0; 8]).is_err());
    }
    #[test]
    fn trimming_keeps_the_newest_and_stays_correct() {
        let (x, y) = wave(50_000);
        let mut s = Series::new(1, 10_000);
        for (cx, cy) in x.chunks(500).zip(y.chunks(500)) { s.append(cx, &[cy.to_vec()]); }
        assert!(s.len() >= 10_000 && s.len() <= 11_750 && *s.times().last().unwrap() == 499_990.);
        let tail = &y[50_000 - s.len()..];
        assert_eq!(s.range_min_max(0, 0, s.len()), brute(tail, 0, s.len()));
        assert_eq!(s.range_min_max(0, 17, s.len() - 3), brute(tail, 17, s.len() - 3));
        let mut small = Series::new(1, 1_000);
        small.append(&x[..900], &[y[..900].to_vec()]);
        small.append(&x[900..1_800], &[y[900..1_800].to_vec()]);
        assert!(small.len() >= 1_000 && small.len() <= 1_125);
        assert_eq!(small.range_min_max(0, 0, small.len()), brute(&y[1_800 - small.len()..1_800], 0, small.len()));
        let mut huge = Series::new(1, 1_000);
        huge.append(&x, &[y.clone()]);
        assert_eq!(huge.len(), 1_000);
        assert_eq!(huge.range_min_max(0, 0, 1_000), brute(&y[49_000..], 0, 1_000));
    }
    #[test]
    fn decimated_trace_covers_each_columns_extremes() {
        let (x, y) = wave(1_000_000);
        let mut s = Series::new(1, 0);
        s.set_data(x, vec![y]);
        let (d, stats) = s.trace(0, &Trace { left: 10., top: 5., ..view(10_000_000., -60., 60., 800., 300.) });
        assert!(stats.decimated && stats.points <= 801 * 4 && d.starts_with('M'));
    }
    #[test]
    fn gaps_break_the_line_and_non_finite_trace_inputs_are_safe() {
        let mut y: Vec<f64> = (0..10).map(|i| i as f64).collect();
        y[5] = f64::NAN;
        let mut s = Series::new(1, 0);
        s.set_data((0..10).map(|i| i as f64).collect(), vec![y]);
        let o = view(9., 0., 9., 90., 90.);
        assert_eq!(s.trace(0, &o).0.matches('M').count(), 2);
        assert_eq!(s.trace(0, &Trace { width: f64::INFINITY, density: f64::INFINITY, ..o }), (String::new(), Stats::default()));
    }
    #[test]
    fn js_round_and_num_match_js_semantics() {
        for &(inp, want) in &[
            (0.0, 0.0), (-0.0, 0.0), (0.5, 1.0), (1.5, 2.0), (-0.5, 0.0), (-1.5, -1.0), (-2.5, -2.0),
            (0.49999999999999994, 0.0), (-0.49999999999999994, 0.0), (-0.5000000000000001, -1.0),
            (4_503_599_627_370_495.5, 4_503_599_627_370_496.0), (4_503_599_627_370_497.0, 4_503_599_627_370_497.0),
            (-4_503_599_627_370_495.5, -4_503_599_627_370_495.0), (f64::INFINITY, f64::INFINITY), (f64::NEG_INFINITY, f64::NEG_INFINITY),
        ] { assert_eq!(js_round(inp), want, "js_round({inp})"); }
        assert!(js_round(f64::NAN).is_nan());
        for &(val, want) in &[
            (0.0, "0"), (-0.0, "0"), (7.0, "7"), (-7.0, "-7"), (42.0, "42"), (-99.0, "-99"),
            (100.0, "100"), (999.0, "999"), (1234.0, "1234"), (9999.0, "9999"),
            (-12345.0, "-12345"), (123_456_789_012_345.0, "123456789012345"),
            (0.1, "0.1"), (-0.1, "-0.1"), (0.3, "0.3"), (-0.3, "-0.3"),
            (12.5, "12.5"), (-123.4, "-123.4"), (9999.9, "9999.9"), (123456.7, "123456.7"), (0.25, "0.25"),
        ] { assert_eq!(fmt_num(val), want, "push_num({val})"); }
    }
    #[test]
    fn fold8_handles_all_nan_patterns() {
        assert_eq!(fold8(&[f64::NAN; 8], &[f64::NAN; 8]), (f64::INFINITY, f64::NEG_INFINITY));
        for pos in 0..8 { let mut a = [f64::NAN; 8]; a[pos] = -3.5; assert_eq!(fold8(&a, &a), (-3.5, -3.5)); }
    }
}
