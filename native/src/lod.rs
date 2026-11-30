//! Columnar time series with a min/max pyramid, and the M4 tracer: the same algorithm as `src/store.ts`,
//! step for step, so both draw the same paths.
//!
//! Level L keeps the min and max of each block of 8^L samples. The min and max of any index range come
//! from at most 2 × 7 entries per level, so tracing a viewport costs about the plot's width in pixel
//! columns times a few dozen reads, whatever the number of samples in it.

use std::fmt::Write;

const FAN_BITS: u32 = 3;
const FAN: usize = 1 << FAN_BITS;
const MASK: usize = FAN - 1;
const MAX_LEVELS: usize = 10;
/// Cap pre-reservation in `trace()` so bogus/huge widths never trigger an OOM abort.
const MAX_RESERVE_COLS: usize = 65_536;
/// Capacity above which `clear()` releases backing allocations back to the allocator.
const CLEAR_SHRINK_THRESHOLD: usize = 65_536;

/// The viewport and how to trace it (see `TraceOptions` in store.ts).
#[derive(Clone, Copy, Debug)]
pub struct Trace {
    pub x0: f64,
    pub x1: f64,
    pub y0: f64,
    pub y1: f64,
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
    pub density: f64,
    /// NaN: a line; else the y each run closes down to.
    pub baseline: f64,
    pub span_gaps: bool,
    pub step: bool,
    /// Above 0: coordinates as integers in 1/scale points; else points to 1 decimal.
    pub scale: f64,
}

#[derive(Default, Clone, Copy, Debug, PartialEq)]
pub struct Stats {
    pub samples: usize,
    pub points: usize,
    pub decimated: bool,
}

#[derive(Default)]
struct Pyramid {
    /// min[L - 1], max[L - 1]: level L.
    min: Vec<Vec<f64>>,
    max: Vec<Vec<f64>>,
}

pub struct Series {
    x: Vec<f64>,
    y: Vec<Vec<f64>>,
    pyr: Vec<Pyramid>,
    levels: usize,
    max_points: usize,
}

/// Matches JS `Math.round` (halfway cases round toward +infinity, not away from zero).
#[inline]
fn js_round(v: f64) -> f64 {
    if v.fract() == -0.5 {
        v.ceil()
    } else {
        v.round()
    }
}

#[inline]
fn r1(v: f64) -> f64 {
    js_round(v * 10.) / 10.
}

/// Fast ASCII integer formatting without `core::fmt` overhead on the hot SVG path loop.
#[inline]
fn push_i64(d: &mut String, n: i64) {
    if n == 0 {
        d.push('0');
        return;
    }
    let mut buf = [0u8; 20];
    let mut i = buf.len();
    let neg = n < 0;
    let mut u = n.unsigned_abs();
    while u > 0 {
        i -= 1;
        buf[i] = b'0' + (u % 10) as u8;
        u /= 10;
    }
    if neg {
        i -= 1;
        buf[i] = b'-';
    }
    if let Ok(s) = std::str::from_utf8(&buf[i..]) {
        d.push_str(s);
    }
}

/// Writes a coordinate as JS's `String(number)` would for values rounded to 1 decimal.
#[inline]
fn num(d: &mut String, v: f64) {
    if v == v.trunc() && v.abs() < 1e15 {
        push_i64(d, v as i64);
    } else {
        let _ = write!(d, "{v}");
    }
}

#[inline]
fn blocks(n: usize, level: usize) -> usize {
    let shift = FAN_BITS as usize * level;
    n.div_ceil(1usize << shift)
}

fn levels_for(n: usize) -> usize {
    let mut l = 0;
    while n > 1 << (FAN_BITS as usize * l) && l < MAX_LEVELS {
        l += 1;
    }
    l
}

#[inline]
fn extend_f64_le(dst: &mut Vec<f64>, bytes: &[u8]) {
    dst.reserve(bytes.len() / 8);
    for c in bytes.chunks_exact(8) {
        dst.push(f64::from_le_bytes([c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7]]));
    }
}

fn validate_bytes(x_bytes: &[u8], ys_bytes: &[u8], series: usize) -> Result<(usize, usize), String> {
    if x_bytes.len() % 8 != 0 || ys_bytes.len() % 8 != 0 {
        return Err(format!(
            "expected 8-byte aligned f64 buffers, got {} and {} bytes",
            x_bytes.len(),
            ys_bytes.len()
        ));
    }
    let k = x_bytes.len() / 8;
    let y_vals = ys_bytes.len() / 8;
    if k == 0 {
        if y_vals != 0 {
            return Err(format!("expected 0 values for empty x, got {y_vals} values"));
        }
        return Ok((0, 0));
    }
    if y_vals % k != 0 || y_vals / k > series {
        return Err(format!("expected up to {series} series of {k} values, got {y_vals} values"));
    }
    Ok((k, y_vals / k))
}

impl Series {
    pub fn new(series: usize, max_points: usize) -> Self {
        let series = series.max(1);
        Series {
            x: Vec::new(),
            y: vec![Vec::new(); series],
            pyr: (0..series).map(|_| Pyramid::default()).collect(),
            levels: 0,
            max_points: if max_points == 0 { usize::MAX } else { max_points },
        }
    }

    pub fn series_count(&self) -> usize {
        self.y.len()
    }

    pub fn len(&self) -> usize {
        self.x.len()
    }

    pub fn is_empty(&self) -> bool {
        self.x.is_empty()
    }

    pub fn times(&self) -> &[f64] {
        &self.x
    }

    pub fn values(&self, s: usize) -> Option<&[f64]> {
        self.y.get(s).map(Vec::as_slice)
    }

    pub fn x(&self, i: usize) -> Option<f64> {
        self.x.get(i).copied()
    }

    pub fn y(&self, s: usize, i: usize) -> Option<f64> {
        self.y.get(s).and_then(|c| c.get(i)).copied()
    }

    pub fn reserve(&mut self, additional: usize) {
        self.x.reserve(additional);
        for col in &mut self.y {
            col.reserve(additional);
        }
    }

    /// Replaces everything: `ys[s]` is series s (shorter ones padded with NaN).
    pub fn set_data(&mut self, mut x: Vec<f64>, ys: Vec<Vec<f64>>) {
        let total = x.len();
        let skip = total.saturating_sub(self.max_points);
        let keep = total - skip;
        if skip > 0 {
            x.drain(..skip);
        }
        self.x = x;
        for (s, col) in self.y.iter_mut().enumerate() {
            col.clear();
            if let Some(src) = ys.get(s) {
                let end = src.len().min(total);
                if end > skip {
                    col.extend_from_slice(&src[skip..end]);
                }
            }
            col.resize(keep, f64::NAN);
        }
        self.rebuild(0);
    }

    /// Replaces everything directly from little-endian `f64` byte slices (no intermediate `Vec<f64>`).
    pub fn set_data_bytes(&mut self, x_bytes: &[u8], ys_bytes: &[u8]) -> Result<(), String> {
        let (k, cols) = validate_bytes(x_bytes, ys_bytes, self.y.len())?;
        let skip = k.saturating_sub(self.max_points);
        let keep = k - skip;
        self.x.clear();
        extend_f64_le(&mut self.x, &x_bytes[skip * 8..]);
        for (s, col) in self.y.iter_mut().enumerate() {
            col.clear();
            if s < cols {
                let start_b = (s * k + skip) * 8;
                let end_b = (s + 1) * k * 8;
                extend_f64_le(col, &ys_bytes[start_b..end_b]);
            } else {
                col.resize(keep, f64::NAN);
            }
        }
        self.rebuild(0);
        Ok(())
    }

    /// Adds samples at the end: `ys[s]` holds series s's values for them (missing ones NaN).
    pub fn append(&mut self, x: &[f64], ys: &[Vec<f64>]) {
        let k = x.len();
        if k == 0 {
            return;
        }
        if k >= self.max_points {
            let skip = k - self.max_points;
            let keep = self.max_points;
            self.x.clear();
            self.x.extend_from_slice(&x[skip..]);
            for (s, col) in self.y.iter_mut().enumerate() {
                col.clear();
                if let Some(src) = ys.get(s) {
                    let end = src.len().min(k);
                    if end > skip {
                        col.extend_from_slice(&src[skip..end]);
                    }
                }
                col.resize(keep, f64::NAN);
            }
            self.rebuild(0);
            return;
        }
        let start = self.x.len();
        self.x.extend_from_slice(x);
        for (s, col) in self.y.iter_mut().enumerate() {
            match ys.get(s) {
                Some(src) => {
                    col.extend_from_slice(&src[..src.len().min(k)]);
                    col.resize(start + k, f64::NAN);
                }
                None => col.resize(start + k, f64::NAN),
            }
        }
        // Fold the new samples in first: trimming shifts the pyramid as it is.
        self.extend(start);
        self.trim(true);
    }

    /// Adds samples directly from little-endian `f64` byte slices (no intermediate `Vec<f64>`).
    pub fn append_bytes(&mut self, x_bytes: &[u8], ys_bytes: &[u8]) -> Result<(), String> {
        let (k, cols) = validate_bytes(x_bytes, ys_bytes, self.y.len())?;
        if k == 0 {
            return Ok(());
        }
        if k >= self.max_points {
            return self.set_data_bytes(x_bytes, ys_bytes);
        }
        let start = self.x.len();
        extend_f64_le(&mut self.x, x_bytes);
        for (s, col) in self.y.iter_mut().enumerate() {
            if s < cols {
                let start_b = s * k * 8;
                let end_b = (s + 1) * k * 8;
                extend_f64_le(col, &ys_bytes[start_b..end_b]);
            } else {
                col.resize(start + k, f64::NAN);
            }
        }
        self.extend(start);
        self.trim(true);
        Ok(())
    }

    /// Adds one sample without allocating per-series temporary vectors.
    pub fn append_row(&mut self, x: f64, row: &[f64]) {
        let start = self.x.len();
        self.x.push(x);
        for (s, col) in self.y.iter_mut().enumerate() {
            col.push(row.get(s).copied().unwrap_or(f64::NAN));
        }
        self.extend(start);
        self.trim(true);
    }

    pub fn clear(&mut self) {
        self.x.clear();
        if self.x.capacity() > CLEAR_SHRINK_THRESHOLD {
            self.x.shrink_to_fit();
        }
        for col in &mut self.y {
            col.clear();
            if col.capacity() > CLEAR_SHRINK_THRESHOLD {
                col.shrink_to_fit();
            }
        }
        self.rebuild(0);
    }

    /// Drops all samples and immediately releases all backing memory.
    pub fn dispose(&mut self) {
        self.x = Vec::new();
        for col in &mut self.y {
            *col = Vec::new();
        }
        for p in &mut self.pyr {
            p.min = Vec::new();
            p.max = Vec::new();
        }
        self.levels = 0;
    }

    /// Drops old samples past `max_points` (in batches when `batched`); true when the pyramid was redone.
    fn trim(&mut self, batched: bool) -> bool {
        let n = self.x.len();
        if n <= self.max_points {
            return false;
        }
        let over = n - self.max_points;
        let slop = (self.max_points >> 3).max(64);
        if batched && over < slop {
            return false;
        }
        if !batched || over >= self.max_points {
            self.x.drain(..over);
            for col in &mut self.y {
                col.drain(..over);
            }
            self.rebuild(0);
            return true;
        }
        // Cap the alignment block to `slop` so `over % block` never leaves the buffer
        // arbitrarily far above `max_points` after a large batch append.
        let max_block = slop.min(over);
        let mut keep = 0usize;
        while keep < self.levels && (FAN << (FAN_BITS as usize * keep)) <= max_block {
            keep += 1;
        }
        let block = 1usize << (FAN_BITS as usize * keep);
        let drop = over - over % block;
        self.x.drain(..drop);
        for col in &mut self.y {
            col.drain(..drop);
        }
        if keep == 0 || drop == 0 || drop % block != 0 {
            self.rebuild(0);
            return true;
        }
        let n = self.x.len();
        let new_levels = levels_for(n);
        let valid_keep = keep.min(new_levels);
        for p in &mut self.pyr {
            for l in 1..=valid_keep {
                let shift = drop >> (FAN_BITS as usize * l);
                let count = blocks(n, l);
                p.min[l - 1].drain(..shift);
                p.max[l - 1].drain(..shift);
                p.min[l - 1].truncate(count);
                p.max[l - 1].truncate(count);
            }
        }
        self.rebuild(valid_keep);
        true
    }

    /// Works out every level above `from` again from the one below, reusing existing level buffers.
    fn rebuild(&mut self, from: usize) {
        let n = self.x.len();
        let levels = levels_for(n);
        for (s, p) in self.pyr.iter_mut().enumerate() {
            p.min.truncate(levels);
            p.max.truncate(levels);
            let start_level = from.min(p.min.len()) + 1;
            for l in start_level..=levels {
                let count = blocks(n, l);
                if p.min.len() < l {
                    p.min.push(Vec::with_capacity(count));
                    p.max.push(Vec::with_capacity(count));
                }
                if l == 1 {
                    let y = &self.y[s];
                    let mn = &mut p.min[0];
                    let mx = &mut p.max[0];
                    mn.clear();
                    mx.clear();
                    mn.reserve(count);
                    mx.reserve(count);
                    for chunk in y.chunks(FAN) {
                        let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
                        for &v in chunk {
                            if v < lo {
                                lo = v;
                            }
                            if v > hi {
                                hi = v;
                            }
                        }
                        mn.push(lo);
                        mx.push(hi);
                    }
                } else {
                    let (prev_mins, cur_mins) = p.min.split_at_mut(l - 1);
                    let (prev_maxs, cur_maxs) = p.max.split_at_mut(l - 1);
                    let cmn = &prev_mins[l - 2];
                    let cmx = &prev_maxs[l - 2];
                    let mn = &mut cur_mins[0];
                    let mx = &mut cur_maxs[0];
                    mn.clear();
                    mx.clear();
                    mn.reserve(count);
                    mx.reserve(count);
                    for (c_lo, c_hi) in cmn.chunks(FAN).zip(cmx.chunks(FAN)) {
                        let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
                        for (&a, &b) in c_lo.iter().zip(c_hi.iter()) {
                            if a < lo {
                                lo = a;
                            }
                            if b > hi {
                                hi = b;
                            }
                        }
                        mn.push(lo);
                        mx.push(hi);
                    }
                }
            }
        }
        self.levels = levels;
    }

    /// Folds samples from `start` on into the pyramid bottom-up (level `l` from level `l - 1`).
    fn extend(&mut self, start: usize) {
        let n = self.x.len();
        if start >= n {
            return;
        }
        let levels = levels_for(n);
        let old = self.levels;
        let upto = levels.min(old);
        for (s, p) in self.pyr.iter_mut().enumerate() {
            let y = &self.y[s];
            let mut block_start = start;
            for l in 1..=upto {
                let first = block_start >> FAN_BITS;
                let count = blocks(n, l);
                if l == 1 {
                    let mn = &mut p.min[0];
                    let mx = &mut p.max[0];
                    mn.resize(count, f64::INFINITY);
                    mx.resize(count, f64::NEG_INFINITY);
                    let mut b = first;
                    let mut lo = if (block_start & MASK) == 0 { f64::INFINITY } else { mn[b] };
                    let mut hi = if (block_start & MASK) == 0 { f64::NEG_INFINITY } else { mx[b] };
                    let first_end = ((b + 1) << FAN_BITS).min(n);
                    for &v in &y[block_start..first_end] {
                        if v < lo {
                            lo = v;
                        }
                        if v > hi {
                            hi = v;
                        }
                    }
                    mn[b] = lo;
                    mx[b] = hi;
                    b += 1;
                    for chunk in y[first_end..n].chunks(FAN) {
                        let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
                        for &v in chunk {
                            if v < lo {
                                lo = v;
                            }
                            if v > hi {
                                hi = v;
                            }
                        }
                        mn[b] = lo;
                        mx[b] = hi;
                        b += 1;
                    }
                } else {
                    let (prev_mins, cur_mins) = p.min.split_at_mut(l - 1);
                    let (prev_maxs, cur_maxs) = p.max.split_at_mut(l - 1);
                    let cmn = &prev_mins[l - 2];
                    let cmx = &prev_maxs[l - 2];
                    let mn = &mut cur_mins[0];
                    let mx = &mut cur_maxs[0];
                    let below = cmn.len();
                    mn.resize(count, f64::INFINITY);
                    mx.resize(count, f64::NEG_INFINITY);
                    for b in first..count {
                        let c0 = b << FAN_BITS;
                        let c1 = ((b + 1) << FAN_BITS).min(below);
                        let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
                        for (&a, &d) in cmn[c0..c1].iter().zip(&cmx[c0..c1]) {
                            if a < lo {
                                lo = a;
                            }
                            if d > hi {
                                hi = d;
                            }
                        }
                        mn[b] = lo;
                        mx[b] = hi;
                    }
                }
                block_start = first;
            }
        }
        if levels > old {
            self.rebuild(old);
        }
    }

    pub fn lower_bound(&self, x: f64) -> usize {
        self.x.partition_point(|&v| v < x)
    }

    pub fn upper_bound(&self, x: f64) -> usize {
        self.x.partition_point(|&v| v <= x)
    }

    pub fn nearest(&self, x: f64) -> Option<usize> {
        let n = self.x.len();
        if n == 0 {
            return None;
        }
        let i = self.lower_bound(x);
        if i == 0 {
            return Some(0);
        }
        if i >= n {
            return Some(n - 1);
        }
        Some(if x - self.x[i - 1] <= self.x[i] - x { i - 1 } else { i })
    }

    /// The min and max of series `s` over [a, b), NaNs skipped: (inf, -inf) when none.
    pub fn range_min_max(&self, s: usize, mut a: usize, mut b: usize) -> (f64, f64) {
        let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
        let Some(y) = self.y.get(s) else {
            return (lo, hi);
        };
        let p = &self.pyr[s];
        b = b.min(y.len());
        if a >= b {
            return (lo, hi);
        }
        let mut l = 0;
        let take = |v: f64, lo: &mut f64, hi: &mut f64| {
            if v < *lo {
                *lo = v;
            }
            if v > *hi {
                *hi = v;
            }
        };
        while a < b {
            if l < self.levels && b - a >= FAN * 2 {
                if l == 0 {
                    while a & MASK != 0 {
                        take(y[a], &mut lo, &mut hi);
                        a += 1;
                    }
                    while b & MASK != 0 {
                        b -= 1;
                        take(y[b], &mut lo, &mut hi);
                    }
                } else {
                    let (mn, mx) = (&p.min[l - 1], &p.max[l - 1]);
                    while a & MASK != 0 {
                        if mn[a] < lo {
                            lo = mn[a];
                        }
                        if mx[a] > hi {
                            hi = mx[a];
                        }
                        a += 1;
                    }
                    while b & MASK != 0 {
                        b -= 1;
                        if mn[b] < lo {
                            lo = mn[b];
                        }
                        if mx[b] > hi {
                            hi = mx[b];
                        }
                    }
                }
                a >>= FAN_BITS;
                b >>= FAN_BITS;
                l += 1;
            } else if l == 0 {
                for &v in &y[a..b] {
                    take(v, &mut lo, &mut hi);
                }
                a = b;
            } else {
                let (mn, mx) = (&p.min[l - 1], &p.max[l - 1]);
                for i in a..b {
                    if mn[i] < lo {
                        lo = mn[i];
                    }
                    if mx[i] > hi {
                        hi = mx[i];
                    }
                }
                a = b;
            }
        }
        (lo, hi)
    }

    /// Series `s` for a viewport as SVG path data: every sample when few enough, else M4 per pixel column.
    pub fn trace(&self, s: usize, o: &Trace) -> (String, Stats) {
        let mut stats = Stats::default();
        let n = self.x.len();
        let mut d = String::new();
        if n == 0
            || s >= self.y.len()
            || !o.x0.is_finite()
            || !o.x1.is_finite()
            || !o.y0.is_finite()
            || !o.y1.is_finite()
            || !o.left.is_finite()
            || !o.top.is_finite()
            || !o.width.is_finite()
            || !o.height.is_finite()
            || !(o.x1 > o.x0)
            || !(o.width > 0.)
            || !(o.height > 0.)
        {
            return (d, stats);
        }
        let xs = &self.x;
        let y = &self.y[s];
        let scale = if o.scale.is_finite() && o.scale > 0. { o.scale } else { 0. };
        let rr = move |v: f64| if scale > 0. { js_round(v * scale) } else { r1(v) };
        let kx = o.width / (o.x1 - o.x0);
        let ky = if o.y1 == o.y0 { 0. } else { o.height / (o.y1 - o.y0) };
        let bottom = o.top + o.height;
        let mid_y = rr(o.top + o.height / 2.);
        let baseline = if o.baseline.is_finite() { rr(o.baseline) } else { f64::NAN };
        let fill = !baseline.is_nan();
        let py_of = |v: f64| if ky == 0. { mid_y } else { rr(bottom - (v - o.y0) * ky) };
        let mut i0 = self.lower_bound(o.x0);
        i0 = i0.saturating_sub(1);
        let mut i1 = self.upper_bound(o.x1);
        if i1 < n {
            i1 += 1;
        }
        let density = if o.density.is_finite() && o.density > 0. { o.density } else { 1. };
        let cols = ((o.width * density).ceil() as usize).max(1);
        let samples = i1.saturating_sub(i0);
        stats.samples = samples;
        d.reserve(samples.min(cols).min(MAX_RESERVE_COLS) * 24);
        let mut open = false;
        let mut run_x = 0.;
        let close = |d: &mut String, run_x: f64| {
            d.push('V');
            num(d, baseline);
            d.push('H');
            num(d, run_x);
            d.push('Z');
        };
        let begin = |d: &mut String, px: f64, py: f64| {
            d.push('M');
            num(d, px);
            d.push(' ');
            if fill {
                num(d, baseline);
                d.push('V');
            }
            num(d, py);
        };
        let join = |d: &mut String, px: f64, py: f64| {
            if o.step {
                d.push('H');
                num(d, px);
                d.push('V');
            } else {
                d.push('L');
                num(d, px);
                d.push(' ');
            }
            num(d, py);
        };
        if samples <= cols.saturating_mul(2) {
            for i in i0..i1 {
                let v = y[i];
                if v.is_nan() {
                    if !o.span_gaps && open {
                        if fill {
                            close(&mut d, run_x);
                        }
                        open = false;
                    }
                    continue;
                }
                let px = rr(o.left + (xs[i] - o.x0) * kx);
                let py = py_of(v);
                if !open {
                    begin(&mut d, px, py);
                    open = true;
                    run_x = px;
                } else {
                    join(&mut d, px, py);
                }
                stats.points += 1;
            }
        } else {
            stats.decimated = true;
            let col_w = (o.x1 - o.x0) / cols as f64;
            let px_w = o.width / cols as f64;
            let mut a = i0;
            if xs[a] < o.x0 {
                if !y[a].is_nan() {
                    let px = rr(o.left + (xs[a] - o.x0) * kx);
                    begin(&mut d, px, py_of(y[a]));
                    open = true;
                    run_x = px;
                    stats.points += 1;
                }
                a += 1;
            }
            let c0 = if a < i1 { (((xs[a] - o.x0) / col_w).floor()).max(0.) as usize } else { cols + 1 };
            let mut c = c0;
            while c <= cols && a < i1 {
                let b = if c == cols {
                    i1
                } else {
                    // Gallop from where an even spread of the samples left would put the edge, then bisect.
                    let edge = o.x0 + (c + 1) as f64 * col_w;
                    let guess = (a + (i1 - a) / (cols - c + 1)).min(i1 - 1);
                    let mut stride = 1usize;
                    let (lo2, hi2) = if xs[guess] < edge {
                        let mut lo = guess + 1;
                        let mut hi = lo;
                        while hi < i1 && xs[hi] < edge {
                            lo = hi + 1;
                            hi = hi.saturating_add(stride);
                            stride = stride.saturating_mul(2);
                        }
                        (lo, hi.min(i1))
                    } else {
                        let mut hi = guess;
                        let mut lo = guess.saturating_sub(1);
                        while lo > a && xs[lo] >= edge {
                            hi = lo;
                            lo = lo.saturating_sub(stride);
                            stride = stride.saturating_mul(2);
                        }
                        (lo.max(a), hi)
                    };
                    lo2 + xs[lo2..hi2].partition_point(|&v| v < edge)
                };
                if b == a {
                    c += 1;
                    continue;
                }
                let px = if c == cols { rr(o.left + (xs[b - 1] - o.x0) * kx) } else { rr(o.left + (c as f64 + 0.5) * px_w) };
                let (first, last) = (y[a], y[b - 1]);
                let (lo, hi) = if b - a == 1 { (first, first) } else { self.range_min_max(s, a, b) };
                a = b;
                c += 1;
                if !(lo <= hi) {
                    if !o.span_gaps && open {
                        if fill {
                            close(&mut d, run_x);
                        }
                        open = false;
                    }
                    continue;
                }
                let p_first = if first.is_nan() { lo } else { first };
                let p_last = if last.is_nan() { hi } else { last };
                let (y_first, y_lo, y_hi, y_last) = (py_of(p_first), py_of(lo), py_of(hi), py_of(p_last));
                if !open {
                    begin(&mut d, px, y_first);
                    open = true;
                    run_x = px;
                } else {
                    join(&mut d, px, y_first);
                }
                stats.points += 1;
                if y_lo != y_hi {
                    if y_first != y_lo {
                        d.push('V');
                        num(&mut d, y_lo);
                        stats.points += 1;
                    }
                    d.push('V');
                    num(&mut d, y_hi);
                    stats.points += 1;
                    if y_last != y_hi {
                        d.push('V');
                        num(&mut d, y_last);
                        stats.points += 1;
                    }
                } else if y_last != y_first {
                    d.push('V');
                    num(&mut d, y_last);
                    stats.points += 1;
                }
            }
        }
        if open && fill {
            close(&mut d, run_x);
        }
        (d, stats)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wave(n: usize) -> (Vec<f64>, Vec<f64>) {
        let x: Vec<f64> = (0..n).map(|i| i as f64 * 10.).collect();
        let y: Vec<f64> = (0..n).map(|i| ((i as f64) * 0.013).sin() * 50. + ((i * 7919) % 101) as f64 * 0.1).collect();
        (x, y)
    }

    fn brute(y: &[f64], a: usize, b: usize) -> (f64, f64) {
        y[a..b].iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(lo, hi), &v| (if v < lo { v } else { lo }, if v > hi { v } else { hi }))
    }

    #[test]
    fn range_min_max_matches_a_scan() {
        let (x, y) = wave(70_000);
        let mut s = Series::new(1, 0);
        s.set_data(x, vec![y.clone()]);
        for &(a, b) in &[(0, 70_000), (3, 9), (5, 4096), (1, 69_999), (12_345, 54_321), (511, 513), (0, 1)] {
            assert_eq!(s.range_min_max(0, a, b), brute(&y, a, b), "{a}..{b}");
        }
        assert_eq!(s.range_min_max(99, 0, 10), (f64::INFINITY, f64::NEG_INFINITY));
        assert_eq!(s.range_min_max(0, 10, 5), (f64::INFINITY, f64::NEG_INFINITY));
    }

    #[test]
    fn appending_builds_the_same_pyramid() {
        let (x, y) = wave(20_000);
        let mut whole = Series::new(1, 0);
        whole.set_data(x.clone(), vec![y.clone()]);
        let mut parts = Series::new(1, 0);
        for (cx, cy) in x.chunks(777).zip(y.chunks(777)) {
            parts.append(cx, &[cy.to_vec()]);
        }
        for &(a, b) in &[(0, 20_000), (100, 19_000), (4095, 4097)] {
            assert_eq!(whole.range_min_max(0, a, b), parts.range_min_max(0, a, b));
        }
        let o = Trace { x0: 0., x1: 200_000., y0: -60., y1: 60., left: 0., top: 0., width: 300., height: 100., density: 1., baseline: f64::NAN, span_gaps: false, step: false, scale: 0. };
        assert_eq!(whole.trace(0, &o), parts.trace(0, &o));
    }

    #[test]
    fn append_row_and_bytes_match_set_data() {
        let (x, y) = wave(5_000);
        let mut whole = Series::new(1, 0);
        whole.set_data(x.clone(), vec![y.clone()]);

        let mut by_row = Series::new(1, 0);
        for (&xi, &yi) in x.iter().zip(&y) {
            by_row.append_row(xi, &[yi]);
        }

        let mut by_bytes = Series::new(1, 0);
        let x_bytes: Vec<u8> = x.iter().flat_map(|v| v.to_le_bytes()).collect();
        let y_bytes: Vec<u8> = y.iter().flat_map(|v| v.to_le_bytes()).collect();
        by_bytes.set_data_bytes(&x_bytes, &y_bytes).unwrap();

        for &(a, b) in &[(0, 5_000), (7, 4_993), (511, 513)] {
            assert_eq!(whole.range_min_max(0, a, b), by_row.range_min_max(0, a, b));
            assert_eq!(whole.range_min_max(0, a, b), by_bytes.range_min_max(0, a, b));
        }
        assert!(by_bytes.set_data_bytes(&[1, 2, 3], &[]).is_err());
        assert!(by_bytes.set_data_bytes(&[], &[0; 8]).is_err());
    }

    #[test]
    fn trimming_keeps_the_newest_and_stays_correct() {
        let (x, y) = wave(50_000);
        let mut s = Series::new(1, 10_000);
        for (cx, cy) in x.chunks(500).zip(y.chunks(500)) {
            s.append(cx, &[cy.to_vec()]);
        }
        assert!(s.len() >= 10_000 && s.len() <= 10_000 + 10_000 / 8 + 500, "{}", s.len());
        assert_eq!(*s.times().last().unwrap(), 499_990.);
        let n = s.len();
        let tail = &y[50_000 - n..];
        assert_eq!(s.range_min_max(0, 0, n), brute(tail, 0, n));
        assert_eq!(s.range_min_max(0, 17, n - 3), brute(tail, 17, n - 3));

        // Large batch append past max_points must never retain multiples of max_points.
        let mut small = Series::new(1, 1_000);
        small.append(&x[..900], &[y[..900].to_vec()]);
        small.append(&x[900..1_800], &[y[900..1_800].to_vec()]);
        assert!(small.len() >= 1_000 && small.len() <= 1_000 + 125, "{}", small.len());
        let tail = &y[1_800 - small.len()..1_800];
        assert_eq!(small.range_min_max(0, 0, small.len()), brute(tail, 0, small.len()));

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
        let o = Trace { x0: 0., x1: 10_000_000., y0: -60., y1: 60., left: 10., top: 5., width: 800., height: 300., density: 1., baseline: f64::NAN, span_gaps: false, step: false, scale: 0. };
        let (d, stats) = s.trace(0, &o);
        assert!(stats.decimated);
        assert!(stats.points <= 801 * 4, "{}", stats.points);
        assert!(d.starts_with('M'));
    }

    #[test]
    fn gaps_break_the_line_and_non_finite_trace_inputs_are_safe() {
        let x: Vec<f64> = (0..10).map(|i| i as f64).collect();
        let mut y: Vec<f64> = (0..10).map(|i| i as f64).collect();
        y[5] = f64::NAN;
        let mut s = Series::new(1, 0);
        s.set_data(x, vec![y]);
        let o = Trace { x0: 0., x1: 9., y0: 0., y1: 9., left: 0., top: 0., width: 90., height: 90., density: 1., baseline: f64::NAN, span_gaps: false, step: false, scale: 0. };
        let (d, _) = s.trace(0, &o);
        assert_eq!(d.matches('M').count(), 2, "{d}");

        let bad = Trace { width: f64::INFINITY, density: f64::INFINITY, ..o };
        assert_eq!(s.trace(0, &bad), (String::new(), Stats::default()));
    }

    #[test]
    fn js_round_and_num_match_js_semantics() {
        assert_eq!(js_round(-0.5), 0.0);
        assert_eq!(js_round(-1.5), -1.0);
        assert_eq!(js_round(0.5), 1.0);
        assert_eq!(js_round(0.49999999999999994), 0.0);
        let mut out = String::new();
        num(&mut out, -0.0);
        assert_eq!(out, "0");
        out.clear();
        num(&mut out, -12345.0);
        assert_eq!(out, "-12345");
    }
}
