//! nsh-o11y's native part (`nsh-o11y/native`): time series storage, level-of-detail and path tracing in
//! Rust.
//!
//! An app that adds the nsh-o11y nshm imports it and hands it to nsh-o11y once:
//!
//! ```ts
//! import * as native from "nsh-o11y/native";
//! import { setNativeBackend } from "nsh-o11y";
//! setNativeBackend(native);
//! ```
//!
//! From then on `createTimeSeries` keeps samples here: they cross into Rust once, when appended, and each
//! frame only the viewport goes in and one SVG path per series comes out. Bulk data crosses as
//! little-endian `f64` buffers in `Uint8Array`s.

use nsh_core::prelude::*;

pub mod lod;
#[cfg(test)]
mod invariant_tests;

use lod::{Series, Stats, Trace};

#[native_module("nsh-o11y/native")]
fn native(registry: &mut Registry) {
    registry.class::<SeriesBuffer>();
}

/// Converts a JS number index to `usize`, rejecting negative, NaN, infinite or out-of-range values.
#[inline]
fn to_index(v: f64) -> Option<usize> {
    if v.is_finite() && v >= 0. && v <= 9_007_199_254_740_991. && v < (usize::MAX as f64) {
        Some(v as usize)
    } else {
        None
    }
}

/// Samples of one or more series sharing their times, with a min/max pyramid for drawing any viewport
/// in time proportional to its width. nsh-o11y's `createTimeSeries` wraps it.
#[class]
pub struct SeriesBuffer {
    inner: Series,
    last_stats: Stats,
}

#[class]
impl SeriesBuffer {
    /// `series` y columns; keep at most `maxPoints` samples (0: no limit).
    pub fn new(series: f64, max_points: f64) -> Self {
        let count = if series.is_finite() { series.floor().clamp(1., 1024.) as usize } else { 1 };
        let max = if max_points.is_finite() && max_points >= 1. {
            max_points.floor().min((usize::MAX - 1) as f64) as usize
        } else {
            0
        };
        SeriesBuffer { inner: Series::new(count, max), last_stats: Stats::default() }
    }

    /// How many series (y columns) it holds.
    pub fn series_count(&self) -> f64 {
        self.inner.series_count() as f64
    }

    /// How many samples each series has.
    pub fn length(&self) -> f64 {
        self.inner.len() as f64
    }

    /// Pre-allocates room for at least `additional` more samples.
    pub fn reserve(&mut self, additional: f64) {
        if let Some(n) = to_index(additional) {
            self.inner.reserve(n);
        }
    }

    /// Replaces everything: `x` the times, `ys` the series one after another, each as long as `x` (f64 LE).
    pub fn set_data(&mut self, x: Vec<u8>, ys: Vec<u8>) -> Result<(), String> {
        self.inner.set_data_bytes(&x, &ys)
    }

    /// Adds samples: `x` their times, `ys` the series one after another, as many each (f64 LE).
    pub fn append(&mut self, x: Vec<u8>, ys: Vec<u8>) -> Result<(), String> {
        self.inner.append_bytes(&x, &ys)
    }

    /// Adds one sample: its time and each series' value.
    pub fn append_row(&mut self, x: f64, ys: Vec<f64>) {
        self.inner.append_row(x, &ys);
    }

    /// Drops every sample.
    pub fn clear(&mut self) {
        self.inner.clear();
        self.last_stats = Stats::default();
    }

    /// Drops every sample and releases all backing memory immediately.
    pub fn release(&mut self) {
        self.inner.dispose();
        self.last_stats = Stats::default();
    }

    /// The time of sample `i` (NaN past the end or invalid index).
    pub fn x(&self, i: f64) -> f64 {
        to_index(i).and_then(|i| self.inner.x(i)).unwrap_or(f64::NAN)
    }

    /// Series `s`'s value at sample `i` (NaN: none).
    pub fn y(&self, s: f64, i: f64) -> f64 {
        match (to_index(s), to_index(i)) {
            (Some(s), Some(i)) => self.inner.y(s, i).unwrap_or(f64::NAN),
            _ => f64::NAN,
        }
    }

    /// Every series' value at sample `i`.
    pub fn row(&self, i: f64) -> Vec<f64> {
        let count = self.inner.series_count();
        let Some(i) = to_index(i) else {
            return vec![f64::NAN; count];
        };
        (0..count).map(|s| self.inner.y(s, i).unwrap_or(f64::NAN)).collect()
    }

    /// The first sample at or after `x` (the length when none).
    pub fn lower_bound(&self, x: f64) -> f64 {
        self.inner.lower_bound(x) as f64
    }

    /// The first sample after `x` (the length when none).
    pub fn upper_bound(&self, x: f64) -> f64 {
        self.inner.upper_bound(x) as f64
    }

    /// The sample nearest `x`, -1 when empty.
    pub fn nearest(&self, x: f64) -> f64 {
        self.inner.nearest(x).map_or(-1., |i| i as f64)
    }

    /// [min, max] of series `s` over samples [i0, i1), NaNs skipped.
    pub fn extent(&self, s: f64, i0: f64, i1: f64) -> Vec<f64> {
        let Some(s) = to_index(s) else {
            return vec![f64::INFINITY, f64::NEG_INFINITY];
        };
        if s >= self.inner.series_count() || i0.is_nan() || i1.is_nan() {
            return vec![f64::INFINITY, f64::NEG_INFINITY];
        }
        let len = self.inner.len();
        let a = if i0 <= 0. { 0 } else if i0 >= len as f64 { len } else { i0 as usize };
        let b = if i1 <= 0. { 0 } else if i1 >= len as f64 { len } else { i1 as usize };
        let (lo, hi) = self.inner.range_min_max(s, a, b);
        vec![lo, hi]
    }

    /// Series `s` as SVG path data. `o`: x0, x1, y0, y1, left, top, width, height, density, baseline (NaN:
    /// a line), spanGaps (1/0), step (1/0), and optionally scale (integers in 1/scale points; 0: decimals).
    pub fn trace(&mut self, s: f64, o: Vec<f64>) -> Result<String, String> {
        let (x0, x1, y0, y1, left, top, width, height, density, baseline, span_gaps, step, scale) = match o[..] {
            [x0, x1, y0, y1, left, top, width, height, density, baseline, span_gaps, step] => {
                (x0, x1, y0, y1, left, top, width, height, density, baseline, span_gaps, step, 0.)
            }
            [x0, x1, y0, y1, left, top, width, height, density, baseline, span_gaps, step, scale] => {
                (x0, x1, y0, y1, left, top, width, height, density, baseline, span_gaps, step, scale)
            }
            _ => return Err(format!("trace takes 12 or 13 values, not {}", o.len())),
        };
        let Some(s) = to_index(s) else {
            self.last_stats = Stats::default();
            return Ok(String::new());
        };
        let t = Trace { x0, x1, y0, y1, left, top, width, height, density, baseline, span_gaps: span_gaps != 0., step: step != 0., scale };
        let (path, stats) = self.inner.trace(s, &t);
        self.last_stats = stats;
        Ok(path)
    }

    /// The last trace's samples, points and whether it decimated (1/0).
    pub fn stats(&self) -> Vec<f64> {
        let s = self.last_stats;
        vec![s.samples as f64, s.points as f64, if s.decimated { 1. } else { 0. }]
    }
}
