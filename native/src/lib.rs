//! Native backend (`nsh-o11y/native`): Rust time-series storage, min/max pyramid and M4 tracer.

use nsh_core::prelude::*;

pub mod lod;
#[cfg(test)]
mod invariant_tests;

use lod::{Series, Stats, Trace};

#[native_module("nsh-o11y/native")]
fn native(registry: &mut Registry) { registry.class::<SeriesBuffer>(); }

#[inline]
fn to_index(v: f64) -> Option<usize> {
    (v.is_finite() && v >= 0. && v <= 9_007_199_254_740_991. && v < (usize::MAX as f64)).then_some(v as usize)
}
#[inline] fn clamp_idx(v: f64, len: usize) -> usize { if v <= 0. { 0 } else if v >= len as f64 { len } else { v as usize } }
#[inline]
fn make_trace(sh: [f64; 8], y0: f64, y1: f64, baseline: f64, span_gaps: f64, step: f64) -> Trace {
    Trace {
        x0: sh[0], x1: sh[1], y0, y1, left: sh[2], top: sh[3], width: sh[4], height: sh[5],
        density: sh[6], baseline, span_gaps: span_gaps != 0., step: step != 0., scale: sh[7],
    }
}

/// Columnar time series with a min/max pyramid (`createTimeSeries` wraps it).
#[class]
pub struct SeriesBuffer { inner: Series, last_stats: Stats }

#[class]
impl SeriesBuffer {
    pub fn new(series: f64, max_points: f64) -> Self {
        let count = if series.is_finite() { series.floor().clamp(1., 1024.) as usize } else { 1 };
        let max = if max_points.is_finite() && max_points >= 1. { max_points.floor().min((usize::MAX - 1) as f64) as usize } else { 0 };
        Self { inner: Series::new(count, max), last_stats: Stats::default() }
    }
    pub fn series_count(&self) -> f64 { self.inner.series_count() as f64 }
    pub fn length(&self) -> f64 { self.inner.len() as f64 }
    pub fn reserve(&mut self, additional: f64) { if let Some(n) = to_index(additional) { self.inner.reserve(n); } }
    pub fn set_data(&mut self, x: Vec<u8>, ys: Vec<u8>) -> Result<(), String> { self.inner.set_data_bytes(&x, &ys) }
    pub fn append(&mut self, x: Vec<u8>, ys: Vec<u8>) -> Result<(), String> { self.inner.append_bytes(&x, &ys) }
    pub fn append_row(&mut self, x: f64, ys: Vec<f64>) { self.inner.append_row(x, &ys); }
    pub fn clear(&mut self) { self.inner.clear(); self.last_stats = Stats::default(); }
    pub fn release(&mut self) { self.inner.dispose(); self.last_stats = Stats::default(); }
    pub fn x(&self, i: f64) -> f64 { to_index(i).and_then(|i| self.inner.x(i)).unwrap_or(f64::NAN) }
    pub fn y(&self, s: f64, i: f64) -> f64 { to_index(s).zip(to_index(i)).and_then(|(s, i)| self.inner.y(s, i)).unwrap_or(f64::NAN) }
    pub fn lower_bound(&self, x: f64) -> f64 { self.inner.lower_bound(x) as f64 }
    pub fn upper_bound(&self, x: f64) -> f64 { self.inner.upper_bound(x) as f64 }
    pub fn nearest(&self, x: f64) -> f64 { self.inner.nearest(x).map_or(-1., |i| i as f64) }
    pub fn stats(&self) -> Vec<f64> {
        let s = self.last_stats;
        vec![s.samples as f64, s.points as f64, if s.decimated { 1. } else { 0. }]
    }
    pub fn row(&self, i: f64) -> Vec<f64> {
        let n = self.inner.series_count();
        to_index(i).map_or_else(|| vec![f64::NAN; n], |i| (0..n).map(|s| self.inner.y(s, i).unwrap_or(f64::NAN)).collect())
    }
    pub fn extent(&self, s: f64, i0: f64, i1: f64) -> Vec<f64> {
        let Some(s) = to_index(s).filter(|&s| s < self.inner.series_count() && !i0.is_nan() && !i1.is_nan()) else {
            return vec![f64::INFINITY, f64::NEG_INFINITY];
        };
        let (lo, hi) = self.inner.range_min_max(s, clamp_idx(i0, self.inner.len()), clamp_idx(i1, self.inner.len()));
        vec![lo, hi]
    }
    /// Combined `[lo, hi]` across `series` over `[x0, x1]` with 1-sample padding on each side.
    pub fn range_extent(&self, x0: f64, x1: f64, series: Vec<f64>) -> Vec<f64> {
        if self.inner.is_empty() { return vec![f64::INFINITY, f64::NEG_INFINITY]; }
        let (i0, i1) = self.inner.padded_bounds(x0, x1);
        let (lo, hi) = series.into_iter().filter_map(to_index).fold((f64::INFINITY, f64::NEG_INFINITY), |(lo, hi), s| {
            let (a, b) = self.inner.range_min_max(s, i0, i1);
            (if a < lo { a } else { lo }, if b > hi { b } else { hi })
        });
        vec![lo, hi]
    }
    pub fn trace(&mut self, s: f64, o: Vec<f64>) -> Result<String, String> {
        let scale = match o.len() { 12 => 0., 13 => o[12], n => return Err(format!("trace takes 12 or 13 values, not {n}")) };
        let Some(s) = to_index(s) else { self.last_stats = Stats::default(); return Ok(String::new()); };
        let t = make_trace([o[0], o[1], o[4], o[5], o[6], o[7], o[8], scale], o[2], o[3], o[9], o[10], o[11]);
        let (path, stats) = self.inner.trace(s, &t);
        self.last_stats = stats;
        Ok(path)
    }
    /// Batched trace: `shared` = `[x0, x1, left, top, width, height, density, scale]` (8),
    /// `specs` = `k × [s, y0, y1, baseline, spanGaps, step]` (6 each). Returns `k` paths + `"samples,points,decimated"`.
    pub fn trace_batch(&mut self, shared: Vec<f64>, specs: Vec<f64>) -> Result<Vec<String>, String> {
        let Ok(sh) = <[f64; 8]>::try_from(shared.as_slice()) else {
            return Err(format!("traceBatch shared takes 8 values, not {}", shared.len()));
        };
        if specs.len() % 6 != 0 { return Err(format!("traceBatch specs must be a multiple of 6, got {}", specs.len())); }
        let (i0, i1) = self.inner.padded_bounds(sh[0], sh[1]);
        let (mut out, mut total) = (Vec::with_capacity(specs.len() / 6 + 1), Stats::default());
        for c in specs.chunks_exact(6) {
            if let Some(s) = to_index(c[0]) {
                let (path, st) = self.inner.trace_bounds(s, &make_trace(sh, c[1], c[2], c[3], c[4], c[5]), i0, i1);
                total.samples += st.samples; total.points += st.points; total.decimated |= st.decimated;
                out.push(path);
            } else { out.push(String::new()); }
        }
        self.last_stats = total;
        out.push(format!("{},{},{}", total.samples, total.points, usize::from(total.decimated)));
        Ok(out)
    }
}

#[cfg(test)]
mod bug_prop_tests;
