//! Formal invariant verification & concrete counterexample reproductions for `native/src/lod.rs`
//! and `native/src/lib.rs`.
//!
//! - `proven_*` tests perform bounded exhaustive / randomized verification backing the formal proofs
//!   in `INVARIANTS.md`.
//! - `ce_*` tests execute minimal concrete counterexamples and assert that each invariant violation
//!   genuinely reproduces on HEAD.

use crate::lod::{Series, Trace};
use crate::SeriesBuffer;

fn brute_min_max(y: &[f64], a: usize, b: usize) -> (f64, f64) {
    let b = b.min(y.len());
    if a >= b {
        return (f64::INFINITY, f64::NEG_INFINITY);
    }
    let mut lo = f64::INFINITY;
    let mut hi = f64::NEG_INFINITY;
    for &v in &y[a..b] {
        if v < lo {
            lo = v;
        }
        if v > hi {
            hi = v;
        }
    }
    (lo, hi)
}

fn lcg(state: &mut u64) -> u64 {
    *state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
    *state
}

fn default_trace(x0: f64, x1: f64, y0: f64, y1: f64, width: f64, height: f64) -> Trace {
    Trace {
        x0,
        x1,
        y0,
        y1,
        left: 0.,
        top: 0.,
        width,
        height,
        density: 1.,
        baseline: f64::NAN,
        span_gaps: false,
        step: false,
        scale: 0.,
    }
}

// ============================================================================
// BOUNDED VERIFICATION OF FORMALLY PROVEN INVARIANTS
// ============================================================================

#[test]
fn proven_pyramid_monoid_exactness_across_nans_infs_append_and_trim() {
    // Verifies INV-R1 (pyramid exactness) & INV-R2 (range_min_max == brute scan) across
    // NaN, +Inf, -Inf, -0.0, arbitrary chunk appends, single-row appends, and batched trims.
    let mut seed = 0x5EED_CAFE_1234_5678u64;
    let n = 1500usize;
    let mut x = Vec::with_capacity(n);
    let mut y = Vec::with_capacity(n);
    for i in 0..n {
        x.push(i as f64 * 10.0);
        let r = lcg(&mut seed) % 20;
        let v = match r {
            0 => f64::NAN,
            1 => f64::INFINITY,
            2 => f64::NEG_INFINITY,
            3 => -0.0,
            _ => ((lcg(&mut seed) % 2000) as f64) - 1000.0,
        };
        y.push(v);
    }

    let mut whole = Series::new(1, 0);
    whole.set_data(x.clone(), vec![y.clone()]);

    let mut chunked = Series::new(1, 0);
    let mut pos = 0;
    while pos < n {
        let step = ((lcg(&mut seed) % 37) + 1) as usize;
        let end = (pos + step).min(n);
        if end - pos == 1 {
            chunked.append_row(x[pos], &[y[pos]]);
        } else {
            chunked.append(&x[pos..end], &[y[pos..end].to_vec()]);
        }
        pos = end;
    }

    for &(a, b) in &[(0, n), (0, 1), (7, 8), (7, 9), (1, 17), (63, 513), (512, 1024), (13, 1499)] {
        let want = brute_min_max(&y, a, b);
        assert_eq!(whole.range_min_max(0, a, b), want, "whole [{a},{b})");
        assert_eq!(chunked.range_min_max(0, a, b), want, "chunked [{a},{b})");
    }

    // Also verify pyramid preservation under batched trim with multiple max_points values.
    for max_pts in [64usize, 128, 300, 512] {
        let mut trimmed = Series::new(1, max_pts);
        for chunk_start in (0..n).step_by(43) {
            let chunk_end = (chunk_start + 43).min(n);
            trimmed.append(&x[chunk_start..chunk_end], &[y[chunk_start..chunk_end].to_vec()]);
        }
        let m = trimmed.len();
        let tail = &y[n - m..];
        assert_eq!(trimmed.range_min_max(0, 0, m), brute_min_max(tail, 0, m));
        assert_eq!(trimmed.range_min_max(0, 5, m - 3), brute_min_max(tail, 5, m - 3));
        assert_eq!(trimmed.range_min_max(0, 0, 17.min(m)), brute_min_max(tail, 0, 17.min(m)));
    }
}

#[test]
fn proven_nearest_overflow_safety_at_extreme_f64_bounds() {
    // Verifies INV-R3: for sorted finite x, at most one side of (x - xs[i-1]) vs (xs[i] - x)
    // can overflow to +Inf, so nearest() still selects the mathematically closer endpoint.
    let mut s = Series::new(1, 0);
    s.set_data(vec![-1.5e308, 1.5e308], vec![vec![0.0, 1.0]]);
    assert_eq!(s.nearest(5e307), Some(1));
    assert_eq!(s.nearest(-5e307), Some(0));
    assert_eq!(s.nearest(0.0), Some(0));
}

#[test]
fn proven_lower_and_upper_bound_partition_properties() {
    // Verifies INV-R4: for sorted finite x, lower_bound(t) <= upper_bound(t) and exact partition.
    let mut s = Series::new(1, 0);
    let xs = vec![-10.0, 0.0, 0.0, 0.0, 5.0, 10.0, 10.0, 20.0];
    s.set_data(xs.clone(), vec![vec![1.0; xs.len()]]);
    for t in [-100.0, -10.0, -1.0, 0.0, 2.5, 5.0, 10.0, 20.0, 99.0] {
        let lb = s.lower_bound(t);
        let ub = s.upper_bound(t);
        assert!(lb <= ub);
        assert!(xs[..lb].iter().all(|&v| v < t));
        assert!(xs[lb..ub].iter().all(|&v| v == t));
        assert!(xs[ub..].iter().all(|&v| v > t));
    }
}

// ============================================================================
// CONCRETE COUNTEREXAMPLES (VERIFIED TO TRIGGER ON HEAD)
// ============================================================================

#[test]
fn ce_r1_decimated_right_edge_spike_teleported_offscreen() {
    // Refutes invariant: "Every finite sample with x in [x0, x1] has its y-extreme drawn inside
    // the horizontal viewport [left, left + width]."
    //
    // Root cause: native/src/lod.rs:762-795 — column c = cols - 1 uses `v < edge` where
    // edge = x0 + cols * col_w = x1, so samples at x == x1 are pushed into c == cols along with
    // the off-screen lookahead sample xs[i1 - 1] > x1, and the ENTIRE bucket is plotted at
    // px = left + (xs[i1 - 1] - x0) * kx (far right of left + width!).
    let mut x: Vec<f64> = (0..=100).map(|i| i as f64).collect();
    let mut y: Vec<f64> = vec![0.0; 101];
    y[100] = 100.0; // Giant spike right at x == x1 == 100.0 (inside [0, 100]!)
    x.push(200.0);  // Next sample off-screen to the right
    y.push(0.0);

    let mut s = Series::new(1, 0);
    s.set_data(x, vec![y]);

    // width = 10 -> cols = 10, samples = 102 > 20 -> decimated mode.
    let o = default_trace(0., 100., 0., 100., 10., 100.);
    let (d, stats) = s.trace(0, &o);
    assert!(stats.decimated);

    // The spike y = 100 maps to py = 0.0 (top of plot).
    // Check where py = 0 appears in the SVG path: it ONLY appears after `L20 ` (x = 20 = 2 * width,
    // completely outside [0, 10]!), NEVER inside x in [0, 10]!
    assert!(
        d.contains("L20 0") || d.contains("L20 100V0"),
        "expected spike at x=100 to be teleported to off-screen px=20, got: {d}"
    );
    let before_offscreen = d.split("L20 ").next().unwrap();
    assert!(
        !before_offscreen.contains("V0") && !before_offscreen.contains(" 0"),
        "spike should have vanished from visible [0, 10] portion of path, got: {before_offscreen}"
    );
}

#[test]
fn ce_r2_infinite_y_emits_invalid_svg_inf_coordinates() {
    // Refutes invariant: "trace() always emits syntactically valid SVG path data containing only
    // finite numeric coordinates."
    //
    // Root cause: native/src/lod.rs:725 (undecimated) and 800-838 (decimated) check `is_nan()`
    // instead of `!is_finite()`, so ±Infinity produces literal `inf` / `-inf` in SVG path data.
    let mut s = Series::new(1, 0);
    s.set_data(vec![0., 1., 2.], vec![vec![1., f64::INFINITY, 2.]]);
    let o = default_trace(0., 2., 0., 10., 100., 100.);
    let (d_undec, stats_undec) = s.trace(0, &o);
    assert!(!stats_undec.decimated);
    assert!(
        d_undec.contains("inf"),
        "expected invalid 'inf' token in undecimated SVG path, got: {d_undec}"
    );

    // Also triggers in decimated mode:
    let x: Vec<f64> = (0..50).map(|i| i as f64).collect();
    let mut y = vec![5.0; 50];
    y[25] = f64::NEG_INFINITY;
    s.set_data(x, vec![y]);
    let o_dec = default_trace(0., 49., 0., 10., 5., 100.);
    let (d_dec, stats_dec) = s.trace(0, &o_dec);
    assert!(stats_dec.decimated);
    assert!(
        d_dec.contains("inf"),
        "expected invalid 'inf' token in decimated SVG path, got: {d_dec}"
    );
}

#[test]
fn ce_r3_finite_scale_or_left_overflows_r1_to_inf_in_svg() {
    // Refutes invariant: "Whenever all Trace fields and data values are finite, trace() emits only
    // finite SVG coordinates."
    //
    // Root cause: native/src/lod.rs:72-74 (`r1(v) = js_round(v * 10.) / 10.`) and line 672
    // (`js_round(v * scale)`) overflow to ±Infinity for large finite `left`/`top`/`scale`.
    let mut s = Series::new(1, 0);
    s.set_data(vec![0., 1.], vec![vec![0., 1.]]);

    let mut o_scale = default_trace(0., 1., 0., 1., 100., 100.);
    o_scale.scale = 1e308;
    let (d1, _) = s.trace(0, &o_scale);
    assert!(d1.contains("inf"), "expected 'inf' from scale overflow, got: {d1}");

    let mut o_left = default_trace(0., 1., 0., 1., 100., 100.);
    o_left.left = 1e308;
    let (d2, _) = s.trace(0, &o_left);
    assert!(d2.contains("inf"), "expected 'inf' from left * 10 overflow in r1, got: {d2}");
}

#[test]
fn ce_r4_decimated_points_exceeds_4_times_cols_plus_1_bound() {
    // Refutes invariant asserted in native/src/lod.rs:950 (`stats.points <= (cols + 1) * 4`).
    //
    // Root cause: native/src/lod.rs:750-838 emits 1 point for the left-lookahead sample `xs[i0] < x0`
    // PLUS up to 4 points for EACH of `cols + 1` columns (c = 0..=cols), giving up to `4 * cols + 5`.
    let cols = 2usize;
    let mut x = vec![-1.0]; // left lookahead sample -> 1 point
    let mut y = vec![5.0];
    // Column 0: [0, 1) with 4 distinct values -> 4 points (first != lo != hi != last)
    x.extend_from_slice(&[0.1, 0.2, 0.3, 0.4]);
    y.extend_from_slice(&[3.0, 0.0, 10.0, 6.0]);
    // Column 1: [1, 2) with 4 distinct values -> 4 points
    x.extend_from_slice(&[1.1, 1.2, 1.3, 1.4]);
    y.extend_from_slice(&[4.0, 0.0, 10.0, 7.0]);
    // Column 2 (c == cols): samples at x == x1 == 2.0 plus lookahead x > 2.0 -> 4 points
    x.extend_from_slice(&[2.0, 2.0, 2.0, 3.0]);
    y.extend_from_slice(&[4.0, 0.0, 10.0, 7.0]);

    let mut s = Series::new(1, 0);
    s.set_data(x, vec![y]);
    let o = default_trace(0., 2., 0., 10., cols as f64, 100.);
    let (_, stats) = s.trace(0, &o);
    assert!(stats.decimated);
    assert_eq!(stats.points, 4 * cols + 5, "reached 4*cols+5 = 13 > 4*(cols+1) = 12");
    assert!(stats.points > 4 * (cols + 1));
}

#[test]
fn ce_r5_max_points_append_row_vs_append_inconsistency_and_64x_overshoot() {
    // Refutes invariant: "append_row(x, &[y]) is equivalent to append(&[x], &[vec![y]])" and
    // "Series(max_points) keeps at most max_points + max_points/8 samples".
    //
    // Root cause: native/src/lod.rs:251 has `if k >= self.max_points` fast-path in `append()`,
    // while `append_row()` (line 311) skips it and relies on `trim(true)` where
    // `slop = (max_points >> 3).max(64)` allows up to `max_points + 63` samples.
    let mut by_slice = Series::new(1, 1);
    let mut by_row = Series::new(1, 1);
    for i in 0..64 {
        let t = i as f64;
        by_slice.append(&[t], &[vec![t]]);
        by_row.append_row(t, &[t]);
    }
    assert_eq!(by_slice.len(), 1);
    assert_eq!(by_row.len(), 64, "append_row retained 64x max_points!");
    assert_ne!(by_slice.len(), by_row.len());
}

#[test]
fn ce_r6_decimated_trace_bridges_nan_gaps_when_span_gaps_false() {
    // Refutes invariant: "With span_gaps = false, every NaN sample breaks the rendered polyline."
    //
    // Root cause: native/src/lod.rs:800-810 only breaks the path if an ENTIRE column is all-NaN
    // (`!(lo <= hi)`), and replaces `first = NaN` with `lo` and `last = NaN` with `hi`.
    let n = 100usize;
    let x: Vec<f64> = (0..n).map(|i| i as f64).collect();
    let mut y = vec![5.0; n];
    // Insert a 5-sample NaN gap inside column 2 (out of 5 columns, 20 samples/col).
    for i in 45..50 {
        y[i] = f64::NAN;
    }
    let mut s = Series::new(1, 0);
    s.set_data(x, vec![y]);

    // Undecimated (width = 200 -> 100 <= 400): gap breaks into 2 subpaths ('M' count == 2).
    let (d_undec, st_undec) = s.trace(0, &default_trace(0., 99., 0., 10., 200., 100.));
    assert!(!st_undec.decimated);
    assert_eq!(d_undec.matches('M').count(), 2);

    // Decimated (width = 5 -> 100 > 10): gap is silently bridged into 1 continuous subpath!
    let (d_dec, st_dec) = s.trace(0, &default_trace(0., 99., 0., 10., 5., 100.));
    assert!(st_dec.decimated);
    assert_eq!(d_dec.matches('M').count(), 1, "decimated trace silently bridged 5-sample NaN gap: {d_dec}");
}

#[test]
fn ce_r7_ffi_series_buffer_clamps_series_and_coerces_nan_flags_to_true() {
    // Refutes FFI invariants in native/src/lib.rs:
    // 1. Line 49: SeriesBuffer::new(2000., 0.) silently clamps series_count to 1024 (diverging from TS).
    // 2. Line 170: SeriesBuffer::trace treats `span_gaps = NaN` as `true` (`NaN != 0.`).
    let buf = SeriesBuffer::new(2000., 0.);
    assert_eq!(buf.series_count(), 1024.0, "silently clamped 2000 series to 1024");

    let mut buf2 = SeriesBuffer::new(1., 0.);
    buf2.append_row(0., vec![1.]);
    buf2.append_row(1., vec![f64::NAN]);
    buf2.append_row(2., vec![2.]);
    // Pass NaN for span_gaps (index 10) and step (index 11):
    let path_nan_flags = buf2
        .trace(0., vec![0., 2., 0., 10., 0., 0., 100., 100., 1., f64::NAN, f64::NAN, f64::NAN])
        .unwrap();
    // NaN coerced BOTH span_gaps=true (1 'M' instead of 2) AND step=true ('H'/'V' instead of 'L')!
    assert_eq!(path_nan_flags.matches('M').count(), 1, "NaN span_gaps coerced to true: {path_nan_flags}");
    assert!(path_nan_flags.contains('H'), "NaN step coerced to true: {path_nan_flags}");
}
