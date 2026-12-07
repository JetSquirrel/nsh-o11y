//! Property-based tests encoding every Rust bug ever fixed in the git history of `nsh-o11y`
//! (primarily audit-fixes commit `3921d97` across `native/src/lib.rs` and `native/src/lod.rs`).
//!
//! Zero external crate dependencies: uses a deterministic SplitMix64 PRNG and runs explicit
//! nasty boundary cases plus hundreds of randomized trials per property.

use crate::lod::{Series, Stats, Trace};
use crate::{SeriesBuffer, to_index};

/// Deterministic SplitMix64 PRNG.
struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed)
    }

    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn next_f64(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 * (1.0 / ((1u64 << 53) as f64))
    }

    fn usize_range(&mut self, lo: usize, hi: usize) -> usize {
        if hi <= lo {
            return lo;
        }
        lo + (self.next_u64() as usize % (hi - lo + 1))
    }

    fn f64_range(&mut self, lo: f64, hi: f64) -> f64 {
        lo + self.next_f64() * (hi - lo)
    }

    fn bool(&mut self, p: f64) -> bool {
        self.next_f64() < p
    }

    fn nasty_f64(&mut self) -> f64 {
        if self.bool(0.5) {
            const NASTY: [f64; 17] = [
                0.0,
                -0.0,
                f64::NAN,
                f64::INFINITY,
                f64::NEG_INFINITY,
                -1.0,
                -0.5,
                0.5,
                -1.5,
                1.5,
                -1e9,
                1e12,
                1e16,
                9_007_199_254_740_991.0,
                9_007_199_254_740_992.0,
                f64::MIN_POSITIVE,
                -f64::MIN_POSITIVE,
            ];
            NASTY[self.usize_range(0, NASTY.len() - 1)]
        } else {
            self.f64_range(-500.0, 500.0)
        }
    }
}

fn brute_min_max(y: &[f64], a: usize, b: usize) -> (f64, f64) {
    let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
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

fn f64s_to_le_bytes(vals: &[f64]) -> Vec<u8> {
    let mut out = Vec::with_capacity(vals.len() * 8);
    for &v in vals {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

fn pack_cols_le_bytes(cols: &[Vec<f64>]) -> Vec<u8> {
    let total: usize = cols.iter().map(Vec::len).sum();
    let mut out = Vec::with_capacity(total * 8);
    for col in cols {
        for &v in col {
            out.extend_from_slice(&v.to_le_bytes());
        }
    }
    out
}

fn gen_monotonic_times(rng: &mut Rng, n: usize) -> Vec<f64> {
    let mode = rng.usize_range(0, 4);
    let mut xs = Vec::with_capacity(n);
    let mut t = rng.f64_range(-1000.0, 1000.0).floor();
    for i in 0..n {
        if i > 0 {
            match mode {
                0 => t += rng.f64_range(1.0, 100.0).floor(),
                1 => {
                    if !rng.bool(0.4) {
                        t += rng.f64_range(1.0, 20.0).floor();
                    }
                }
                2 => {
                    if rng.bool(0.9) {
                        t += 0.25;
                    } else {
                        t += rng.f64_range(500.0, 10_000.0).floor();
                    }
                }
                3 => t += 10f64.powf(rng.f64_range(0.0, 3.5)),
                _ => {
                    // All identical timestamps
                }
            }
        }
        xs.push(t);
    }
    xs
}

fn gen_values(rng: &mut Rng, n: usize, nan_rate: f64) -> Vec<f64> {
    let mut ys = Vec::with_capacity(n);
    let mut v = rng.f64_range(-50.0, 50.0);
    for _ in 0..n {
        if rng.bool(nan_rate) {
            ys.push(f64::NAN);
        } else if rng.bool(0.08) {
            const SPECIAL: [f64; 7] = [-0.0, 0.0, -0.5, 0.5, -1.5, 1.5, 250.5];
            ys.push(SPECIAL[rng.usize_range(0, SPECIAL.len() - 1)]);
        } else {
            v += rng.f64_range(-15.0, 15.0);
            ys.push(v);
        }
    }
    ys
}

/// Computes exact data-point count from SVG commands, accounting for fill (`begin`/`close`) and `step` (`H`).
/// Exact identity across all `(fill, step)` combinations: `count(M|L|V|H) == stats.points + count(H) + 2 * count(Z)`.
fn count_svg_points(d: &str) -> usize {
    let cmds = d.bytes().filter(|&b| matches!(b, b'M' | b'L' | b'V' | b'H')).count();
    let hs = d.bytes().filter(|&b| b == b'H').count();
    let zs = d.bytes().filter(|&b| b == b'Z').count();
    cmds - hs - 2 * zs
}

/// Parses every (x, y) vertex visited by an SVG path (M, L, V, H).
fn parse_svg_vertices(d: &str) -> Vec<(f64, f64)> {
    let bytes = d.as_bytes();
    let mut i = 0;
    let mut x = 0.0;
    let mut y = 0.0;
    let mut out = Vec::new();
    while i < bytes.len() {
        let cmd = bytes[i];
        i += 1;
        let start = i;
        while i < bytes.len() && !matches!(bytes[i], b'M' | b'L' | b'V' | b'H' | b'Z') {
            i += 1;
        }
        let nums: Vec<f64> = d[start..i]
            .split(|c: char| c == ' ' || c == ',')
            .filter(|s| !s.is_empty())
            .map(|s| s.parse::<f64>().expect("valid finite SVG coordinate"))
            .collect();
        match cmd {
            b'M' | b'L' => {
                x = nums[0];
                y = nums[1];
                out.push((x, y));
            }
            b'V' => {
                y = nums[0];
                out.push((x, y));
            }
            b'H' => {
                x = nums[0];
                out.push((x, y));
            }
            b'Z' => {}
            other => panic!("unexpected SVG command {}", other as char),
        }
    }
    out
}

/// Reference JS `Math.round`: halfway values round toward +infinity.
fn ref_js_round(v: f64) -> f64 {
    (v + 0.5).floor()
}

#[test]
fn prop_to_index_and_series_buffer_rejects_invalid_indices() {
    // [3921d97] native/src/lib.rs: negative, NaN, infinite, and > MAX_SAFE_INTEGER indices
    // from JS must be rejected instead of saturating (e.g. `-1.0 as usize == 0`).
    let mut rng = Rng::new(0x1001);

    // Explicit edge cases for to_index.
    for bad in [-1.0, -0.0001, -1e9, f64::NAN, f64::INFINITY, f64::NEG_INFINITY, 9_007_199_254_740_992.0, 1e20] {
        assert_eq!(to_index(bad), None, "to_index({bad}) should be None");
    }
    assert_eq!(to_index(0.0), Some(0));
    assert_eq!(to_index(-0.0), Some(0));
    assert_eq!(to_index(42.9), Some(42));
    assert_eq!(to_index(9_007_199_254_740_991.0), Some(9_007_199_254_740_991));

    // Constructor clamping on nasty inputs.
    for _ in 0..200 {
        let s_in = rng.nasty_f64();
        let mp_in = rng.nasty_f64();
        let buf = SeriesBuffer::new(s_in, mp_in);
        let sc = buf.series_count();
        assert!(sc >= 1.0 && sc <= 1024.0, "series_count out of bounds: {sc} for {s_in}");
    }

    // Populate a buffer and verify negative/NaN/Inf/out-of-range reads NEVER alias index 0!
    let mut buf = SeriesBuffer::new(2.0, 0.0);
    let xs = vec![10.0, 20.0, 30.0, 40.0];
    let ys = vec![vec![100.0, 200.0, 300.0, 400.0], vec![-1.0, -2.0, -3.0, -4.0]];
    buf.set_data(f64s_to_le_bytes(&xs), pack_cols_le_bytes(&ys)).unwrap();

    for _ in 0..300 {
        let bad = if rng.bool(0.5) {
            rng.f64_range(-1000.0, -0.001)
        } else {
            let pool = [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, 4.0, 100.0, 1e20];
            pool[rng.usize_range(0, pool.len() - 1)]
        };
        assert!(buf.x(bad).is_nan(), "x({bad}) should be NaN, got {}", buf.x(bad));
        assert!(buf.y(0.0, bad).is_nan(), "y(0, {bad}) should be NaN");
        assert!(buf.y(bad, 0.0).is_nan(), "y({bad}, 0) should be NaN");
        let row = buf.row(bad);
        assert_eq!(row.len(), 2);
        assert!(row.iter().all(|v| v.is_nan()), "row({bad}) should be all NaN: {row:?}");

        let ext = buf.extent(bad, 0.0, 4.0);
        assert_eq!(ext, vec![f64::INFINITY, f64::NEG_INFINITY]);

        let tr = buf
            .trace(bad, vec![10.0, 40.0, -10.0, 500.0, 0.0, 0.0, 100.0, 50.0, 1.0, f64::NAN, 0.0, 0.0])
            .unwrap();
        assert_eq!(tr, "");
        assert_eq!(buf.stats(), vec![0.0, 0.0, 0.0]);
    }

    // extent with NaN bounds must return [INF, -INF].
    assert_eq!(buf.extent(0.0, f64::NAN, 4.0), vec![f64::INFINITY, f64::NEG_INFINITY]);
    assert_eq!(buf.extent(0.0, 0.0, f64::NAN), vec![f64::INFINITY, f64::NEG_INFINITY]);
    // trace with wrong options length must return Err.
    for bad_len in [0, 1, 11, 14, 20] {
        assert!(buf.trace(0.0, vec![0.0; bad_len]).is_err());
    }
}

#[test]
fn prop_trace_non_finite_and_huge_width_oom_safety() {
    // [3921d97] native/src/lod.rs: Series::trace must survive non-finite viewport fields,
    // invalid series indices, and huge width*density without OOM, overflow, or NaN coordinates.
    let mut rng = Rng::new(0x1002);

    for trial in 0..300 {
        let n = if trial < 10 { trial } else { rng.usize_range(0, 400) };
        let mut s = Series::new(2, 0);
        if n > 0 {
            let xs = gen_monotonic_times(&mut rng, n);
            let y0 = gen_values(&mut rng, n, 0.2);
            let y1 = gen_values(&mut rng, n, 0.2);
            s.set_data(xs, vec![y0, y1]);
        }

        let o = Trace {
            x0: rng.nasty_f64(),
            x1: rng.nasty_f64(),
            y0: rng.nasty_f64(),
            y1: rng.nasty_f64(),
            left: rng.nasty_f64(),
            top: rng.nasty_f64(),
            width: if trial % 15 == 0 { 1e12 } else { rng.nasty_f64() },
            height: rng.nasty_f64(),
            density: if trial % 15 == 1 { 1e12 } else { rng.nasty_f64() },
            baseline: rng.nasty_f64(),
            span_gaps: rng.bool(0.5),
            step: rng.bool(0.5),
            scale: rng.nasty_f64(),
        };
        let si = if rng.bool(0.2) { rng.usize_range(2, 20) } else { rng.usize_range(0, 1) };
        let (path, stats) = s.trace(si, &o);

        assert!(!path.contains("NaN"), "trial {trial}: path contained NaN: {path}");
        assert!(!path.contains("inf"), "trial {trial}: path contained inf: {path}");
        assert!(!path.contains("INF"), "trial {trial}: path contained INF: {path}");

        let invalid = n == 0
            || si >= 2
            || !o.x0.is_finite()
            || !o.x1.is_finite()
            || !o.y0.is_finite()
            || !o.y1.is_finite()
            || !o.left.is_finite()
            || !o.top.is_finite()
            || !o.width.is_finite()
            || !o.height.is_finite()
            || !(o.x1 > o.x0)
            || !(o.width > 0.0)
            || !(o.height > 0.0);
        if invalid {
            assert_eq!(path, "", "trial {trial}: expected empty path for invalid trace");
            assert_eq!(stats, Stats::default());
        } else {
            assert_eq!(stats.points, count_svg_points(&path), "trial {trial}: stats.points mismatch");
        }
    }
}

#[test]
fn prop_single_nan_decimated_column_and_gaps() {
    // [3921d97] native/src/lod.rs: a single NaN alone in a decimated pixel column (`b - a == 1`)
    // must be treated as a gap (never emit NaN coordinates), break runs when `!span_gaps`,
    // bridge when `span_gaps`, and close fills cleanly.
    let mut rng = Rng::new(0x1003);

    for trial in 0..200 {
        let left_n = rng.usize_range(120, 300);
        let right_n = rng.usize_range(120, 300);
        let mut xs = Vec::with_capacity(left_n + 1 + right_n);
        let mut ys = Vec::with_capacity(left_n + 1 + right_n);
        for i in 0..left_n {
            xs.push(i as f64 * (20.0 / left_n as f64));
            ys.push(rng.f64_range(0.0, 100.0));
        }
        // Isolated single-NaN sample alone in the middle pixel column!
        xs.push(50.0);
        ys.push(f64::NAN);
        for i in 0..right_n {
            xs.push(80.0 + i as f64 * (20.0 / right_n as f64));
            ys.push(rng.f64_range(0.0, 100.0));
        }

        let mut s = Series::new(1, 0);
        s.set_data(xs, vec![ys]);
        let width = rng.usize_range(40, 100) as f64;
        let fill = rng.bool(0.5);
        let baseline = if fill { 60.0 } else { f64::NAN };

        for span_gaps in [false, true] {
            let o = Trace {
                x0: 0.0,
                x1: 100.0,
                y0: 0.0,
                y1: 100.0,
                left: 0.0,
                top: 0.0,
                width,
                height: 60.0,
                density: 1.0,
                baseline,
                span_gaps,
                step: rng.bool(0.3),
                scale: if rng.bool(0.5) { 10.0 } else { 0.0 },
            };
            let (d, stats) = s.trace(0, &o);
            assert!(stats.decimated, "trial {trial}: expected decimated path");
            assert!(!d.contains("NaN"), "trial {trial}: NaN leaked into path: {d}");
            assert!(!d.contains("inf"), "trial {trial}: inf leaked into path: {d}");
            let m_count = d.matches('M').count();
            if span_gaps {
                assert_eq!(m_count, 1, "trial {trial}: span_gaps=true should have 1 run");
            } else {
                assert_eq!(m_count, 2, "trial {trial}: single-NaN column should split into 2 runs");
            }
            if fill {
                assert_eq!(d.matches('Z').count(), m_count, "trial {trial}: every fill run must close with Z");
            }
            assert_eq!(stats.points, count_svg_points(&d), "trial {trial}: stats.points mismatch");
        }
    }
}

#[test]
fn prop_js_round_and_negative_zero_parity() {
    // [3921d97] native/src/lod.rs: negative halfway rounding (`.5`) must match JS `Math.round`
    // (toward +infinity, not away from zero), and `-0.0` must format as `"0"`, never `"-0"`.
    let mut rng = Rng::new(0x1004);

    // Exhaustive check on negative and positive half-integers mapped directly onto y coordinates.
    for k in -200..=200 {
        let half = k as f64 - 0.5;
        // Choose viewport so py = bottom - (v - y0) * ky = half directly:
        // top = 0, height = 100, bottom = 100, y0 = 0, y1 = 100 => ky = 1, py = 100 - v => v = 100 - half.
        let v = 100.0 - half;
        let mut s = Series::new(1, 0);
        s.set_data(vec![0.0, 1.0], vec![vec![v, v]]);
        let o = Trace {
            x0: 0.0,
            x1: 1.0,
            y0: 0.0,
            y1: 100.0,
            left: 0.0,
            top: 0.0,
            width: 10.0,
            height: 100.0,
            density: 1.0,
            baseline: f64::NAN,
            span_gaps: false,
            step: false,
            scale: 1.0, // integer coordinates via js_round(v * 1.0)
        };
        let (d, _) = s.trace(0, &o);
        assert!(!d.contains("-0"), "path emitted -0: {d}");
        let verts = parse_svg_vertices(&d);
        let expected_y = ref_js_round(half);
        assert_eq!(verts[0].1, expected_y, "half={half} produced {} instead of JS round {expected_y}", verts[0].1);
    }

    // Randomized scale=0 (tenths via r1) and scale=10 checks for `-0` absence and exact JS rounding.
    for _ in 0..200 {
        let raw_y = (rng.usize_range(0, 400) as f64 - 200.0) * 0.05; // hits exact .05/.15/.25...
        let v = 100.0 - raw_y;
        let mut s = Series::new(1, 0);
        s.set_data(vec![0.0, 1.0], vec![vec![v, v]]);
        let o = Trace {
            x0: 0.0,
            x1: 1.0,
            y0: 0.0,
            y1: 100.0,
            left: 0.0,
            top: 0.0,
            width: 10.0,
            height: 100.0,
            density: 1.0,
            baseline: f64::NAN,
            span_gaps: false,
            step: false,
            scale: 0.0,
        };
        let (d, _) = s.trace(0, &o);
        assert!(!d.contains("-0 ") && !d.ends_with("-0"), "path emitted -0: {d}");
        let verts = parse_svg_vertices(&d);
        // Compare against the exact unrounded py that `trace()` passes into `r1`: `bottom - (v - y0) * ky`.
        let actual_py = 100.0 - v;
        let expected = ref_js_round(actual_py * 10.0) / 10.0;
        assert!((verts[0].1 - expected).abs() < 1e-9, "actual_py={actual_py}: got {}, want {expected}", verts[0].1);
    }
}

#[test]
fn prop_trim_max_points_slop_and_pyramid_exactness() {
    // [3921d97] native/src/lod.rs:
    // - `set_data` / `append` with `k >= max_points` keeps exact newest `max_points`.
    // - Batched `trim` caps alignment block to `slop = (max_points >> 3).max(64)` so len never
    //   retains multiples of `max_points`.
    // - `valid_keep = keep.min(new_levels)` and `rebuild` truncation keep pyramid exact.
    let mut rng = Rng::new(0x1005);
    const MAX_CHOICES: [usize; 8] = [1, 7, 8, 16, 64, 128, 300, 1000];

    for trial in 0..150 {
        let max_points = MAX_CHOICES[trial % MAX_CHOICES.len()];
        let series_cnt = rng.usize_range(1, 3);
        let total = rng.usize_range(max_points, max_points * 4 + 200);
        let batch = rng.usize_range(1, max_points * 2 + 50);
        let xs = gen_monotonic_times(&mut rng, total);
        let ys: Vec<Vec<f64>> = (0..series_cnt).map(|_| gen_values(&mut rng, total, 0.1)).collect();

        // 1. set_data with total >= max_points keeps exact newest max_points.
        let mut s_set = Series::new(series_cnt, max_points);
        s_set.set_data(xs.clone(), ys.clone());
        let want_n = total.min(max_points);
        assert_eq!(s_set.len(), want_n, "trial {trial}: set_data len");
        let skip = total - want_n;
        for si in 0..series_cnt {
            assert_eq!(s_set.range_min_max(si, 0, want_n), brute_min_max(&ys[si][skip..], 0, want_n));
        }

        // 2. Chunked appends stay bounded by `max_points + slop` and match brute force everywhere.
        let mut s_app = Series::new(series_cnt, max_points);
        let slop = (max_points >> 3).max(64);
        let mut pos = 0;
        while pos < total {
            let end = (pos + batch).min(total);
            if end - pos == 1 && rng.bool(0.5) {
                let row: Vec<f64> = ys.iter().map(|c| c[pos]).collect();
                s_app.append_row(xs[pos], &row);
            } else {
                let cols: Vec<Vec<f64>> = ys.iter().map(|c| c[pos..end].to_vec()).collect();
                s_app.append(&xs[pos..end], &cols);
            }
            assert!(
                s_app.len() <= max_points + slop,
                "trial {trial}: len {} exceeded max_points ({max_points}) + slop ({slop})",
                s_app.len()
            );
            pos = end;
        }
        let n = s_app.len();
        assert!(n >= total.min(max_points));
        assert_eq!(*s_app.times().last().unwrap(), xs[total - 1]);
        let tail_off = total - n;
        for si in 0..series_cnt {
            let tail = &ys[si][tail_off..];
            assert_eq!(s_app.range_min_max(si, 0, n), brute_min_max(tail, 0, n), "trial {trial} full");
            for _ in 0..10 {
                let a = rng.usize_range(0, n);
                let b = rng.usize_range(a, n);
                assert_eq!(s_app.range_min_max(si, a, b), brute_min_max(tail, a, b), "trial {trial} [{a}..{b})");
            }
        }
    }
}

#[test]
fn prop_extend_bottom_up_and_bytes_match_set_data() {
    // [3921d97] native/src/lod.rs: bottom-up `extend`, `append_row`, `set_data_bytes`, and
    // `append_bytes` must build the exact same data, pyramid extents, and traced SVG paths as `set_data`.
    let mut rng = Rng::new(0x1006);

    for trial in 0..100 {
        let series_cnt = rng.usize_range(1, 3);
        let n = rng.usize_range(1, 1500);
        let xs = gen_monotonic_times(&mut rng, n);
        let ys: Vec<Vec<f64>> = (0..series_cnt).map(|_| gen_values(&mut rng, n, 0.1)).collect();

        let mut whole = Series::new(series_cnt, 0);
        whole.set_data(xs.clone(), ys.clone());

        let mut by_bytes = Series::new(series_cnt, 0);
        by_bytes.set_data_bytes(&f64s_to_le_bytes(&xs), &pack_cols_le_bytes(&ys)).unwrap();

        let mut by_chunks = Series::new(series_cnt, 0);
        let mut by_chunk_bytes = Series::new(series_cnt, 0);
        let mut pos = 0;
        while pos < n {
            let step = rng.usize_range(1, 137).min(n - pos);
            let cols: Vec<Vec<f64>> = ys.iter().map(|c| c[pos..pos + step].to_vec()).collect();
            if step == 1 && rng.bool(0.5) {
                let row: Vec<f64> = cols.iter().map(|c| c[0]).collect();
                by_chunks.append_row(xs[pos], &row);
            } else {
                by_chunks.append(&xs[pos..pos + step], &cols);
            }
            by_chunk_bytes
                .append_bytes(&f64s_to_le_bytes(&xs[pos..pos + step]), &pack_cols_le_bytes(&cols))
                .unwrap();
            pos += step;
        }

        let x0 = xs[0];
        let x1 = xs[n - 1].max(x0 + 1.0);
        let o = Trace {
            x0,
            x1,
            y0: -200.0,
            y1: 200.0,
            left: 10.0,
            top: 5.0,
            width: 120.0,
            height: 80.0,
            density: 1.0,
            baseline: f64::NAN,
            span_gaps: false,
            step: false,
            scale: 10.0,
        };

        for si in 0..series_cnt {
            for _ in 0..8 {
                let a = rng.usize_range(0, n);
                let b = rng.usize_range(a, n);
                let want = whole.range_min_max(si, a, b);
                assert_eq!(by_bytes.range_min_max(si, a, b), want, "trial {trial} by_bytes");
                assert_eq!(by_chunks.range_min_max(si, a, b), want, "trial {trial} by_chunks");
                assert_eq!(by_chunk_bytes.range_min_max(si, a, b), want, "trial {trial} by_chunk_bytes");
            }
            let want_trace = whole.trace(si, &o);
            assert_eq!(by_bytes.trace(si, &o), want_trace, "trial {trial} trace by_bytes");
            assert_eq!(by_chunks.trace(si, &o), want_trace, "trial {trial} trace by_chunks");
            assert_eq!(by_chunk_bytes.trace(si, &o), want_trace, "trial {trial} trace by_chunk_bytes");
        }
    }
}

#[test]
fn prop_galloping_m4_covers_extremes_and_exact_stats() {
    // [3921d97] native/src/lod.rs: galloping column-edge search on clustered, duplicate, exponential,
    // all-before-x0, and uniform timestamp distributions must preserve every global/column extreme,
    // stay within (cols + 1) * 4 points, and report exact `stats.points`.
    let mut rng = Rng::new(0x1007);

    for trial in 0..160 {
        let n = rng.usize_range(100, 3000);
        let xs = gen_monotonic_times(&mut rng, n);
        let nan_rate = rng.f64_range(0.0, 0.2);
        let ys = gen_values(&mut rng, n, nan_rate);
        let mut s = Series::new(1, 0);
        s.set_data(xs.clone(), vec![ys.clone()]);

        let all_before = trial % 16 == 0;
        let (x0, x1) = if all_before {
            (xs[n - 1] + 100.0, xs[n - 1] + 500.0)
        } else {
            let i_lo = rng.usize_range(0, n / 3);
            let i_hi = rng.usize_range(i_lo, n - 1);
            let a = xs[i_lo];
            let b = xs[i_hi].max(a + 1.0);
            (a, b)
        };
        let width = rng.usize_range(15, 120) as f64;
        let density = if rng.bool(0.5) { 2.0 } else { 1.0 };
        let o = Trace {
            x0,
            x1,
            y0: -300.0,
            y1: 300.0,
            left: 0.0,
            top: 0.0,
            width,
            height: 200.0,
            density,
            baseline: f64::NAN,
            span_gaps: false,
            step: false,
            scale: 10.0,
        };

        let (d, stats) = s.trace(0, &o);
        assert!(!d.contains("NaN"), "trial {trial}: NaN in path");
        assert_eq!(stats.points, count_svg_points(&d), "trial {trial}: stats.points mismatch");

        if all_before {
            // At most the single preceding sample (i0 - 1) is inspected, and its x must lie left of `o.left`.
            assert!(stats.points <= 1, "trial {trial}: all-before-x0 drew {} points", stats.points);
            for (vx, _) in parse_svg_vertices(&d) {
                assert!(vx < o.left, "trial {trial}: all-before-x0 point {vx} not left of {}", o.left);
            }
            continue;
        }
        let cols = (width * density).ceil() as usize;
        if stats.decimated {
            assert!(stats.points <= (cols + 1) * 4 + 2, "trial {trial}: too many points {}", stats.points);
        }

        // Global min & max of finite samples strictly inside [x0, x1] must be covered by traced y vertices!
        let mut lo = f64::INFINITY;
        let mut hi = f64::NEG_INFINITY;
        for i in 0..n {
            if xs[i] >= x0 && xs[i] <= x1 && ys[i].is_finite() {
                if ys[i] < lo {
                    lo = ys[i];
                }
                if ys[i] > hi {
                    hi = ys[i];
                }
            }
        }
        if lo <= hi {
            let verts = parse_svg_vertices(&d);
            assert!(!verts.is_empty(), "trial {trial}: non-empty finite range produced empty path");
            let ky = o.height / (o.y1 - o.y0);
            let py_hi = ref_js_round((o.top + o.height - (hi - o.y0) * ky) * 10.0); // highest value -> smallest py
            let py_lo = ref_js_round((o.top + o.height - (lo - o.y0) * ky) * 10.0); // lowest value -> largest py
            let min_py = verts.iter().map(|v| v.1).fold(f64::INFINITY, f64::min);
            let max_py = verts.iter().map(|v| v.1).fold(f64::NEG_INFINITY, f64::max);
            assert!(min_py <= py_hi + 1.0, "trial {trial}: max value not reached: min_py={min_py} > py_hi={py_hi}");
            assert!(max_py >= py_lo - 1.0, "trial {trial}: min value not reached: max_py={max_py} < py_lo={py_lo}");
        }
    }
}

#[test]
fn prop_validate_bytes_and_clear_release_reuse() {
    // [3921d97] native/src/lod.rs & lib.rs: byte validation errors leave state intact;
    // `clear()` and `release()`/`dispose()` free data and keep the buffer reusable.
    let mut rng = Rng::new(0x1008);

    for _ in 0..120 {
        let series_cnt = rng.usize_range(1, 4);
        let mut buf = SeriesBuffer::new(series_cnt as f64, 0.0);
        let xs = vec![1.0, 2.0, 3.0];
        let ys = vec![vec![10.0, 20.0, 30.0]; series_cnt];
        buf.set_data(f64s_to_le_bytes(&xs), pack_cols_le_bytes(&ys)).unwrap();

        // Unaligned x or ys bytes -> Err, length unchanged.
        let bad_rem = rng.usize_range(1, 7);
        assert!(buf.set_data(vec![0u8; bad_rem], vec![]).is_err());
        assert!(buf.append(vec![0u8; 8], vec![0u8; bad_rem]).is_err());
        // Empty x with non-empty ys -> Err.
        assert!(buf.set_data(vec![], vec![0u8; 8]).is_err());
        // Too many series in ys -> Err.
        assert!(buf.set_data(vec![0u8; 16], vec![0u8; 16 * (series_cnt + 1)]).is_err());
        // Not a multiple of k -> Err.
        assert!(buf.append(vec![0u8; 24], vec![0u8; 16]).is_err());
        // Previous valid data remains intact!
        assert_eq!(buf.length(), 3.0);

        // release() empties and zeros stats, and buffer stays usable afterwards.
        buf.release();
        assert_eq!(buf.length(), 0.0);
        assert_eq!(buf.stats(), vec![0.0, 0.0, 0.0]);
        buf.append_row(99.0, vec![7.0; series_cnt]);
        assert_eq!(buf.length(), 1.0);
        assert_eq!(buf.x(0.0), 99.0);
        assert_eq!(buf.y(0.0, 0.0), 7.0);

        // clear() empties and zeros stats, and buffer stays usable afterwards.
        buf.clear();
        assert_eq!(buf.length(), 0.0);
        buf.append_row(100.0, vec![8.0; series_cnt]);
        assert_eq!(buf.length(), 1.0);
        assert_eq!(buf.y(0.0, 0.0), 8.0);
    }
}

#[test]
fn prop_range_min_max_bounds_and_search_invariants() {
    // [3921d97] native/src/lod.rs: range_min_max out-of-range guards and search invariants.
    let mut rng = Rng::new(0x1009);

    for _ in 0..150 {
        let n = rng.usize_range(0, 200);
        let xs = gen_monotonic_times(&mut rng, n);
        let ys = gen_values(&mut rng, n, 0.25);
        let mut s = Series::new(1, 0);
        s.set_data(xs.clone(), vec![ys.clone()]);

        // Out-of-range series or inverted range never panics.
        assert_eq!(s.range_min_max(5, 0, n + 10), (f64::INFINITY, f64::NEG_INFINITY));
        assert_eq!(s.range_min_max(0, n + 5, n), (f64::INFINITY, f64::NEG_INFINITY));
        if n > 0 {
            assert_eq!(s.range_min_max(0, n, n), (f64::INFINITY, f64::NEG_INFINITY));
            assert_eq!(s.range_min_max(0, 0, n + 50), brute_min_max(&ys, 0, n));
        }

        // lower_bound, upper_bound, nearest invariants.
        for _ in 0..10 {
            let q = rng.f64_range(-2000.0, 50_000.0);
            let lb = s.lower_bound(q);
            let ub = s.upper_bound(q);
            assert!(lb <= ub && ub <= n);
            if lb > 0 {
                assert!(xs[lb - 1] < q);
            }
            if lb < n {
                assert!(xs[lb] >= q);
            }
            if ub > 0 {
                assert!(xs[ub - 1] <= q);
            }
            if ub < n {
                assert!(xs[ub] > q);
            }
            match s.nearest(q) {
                None => assert_eq!(n, 0),
                Some(idx) => {
                    assert!(idx < n);
                    let best = (xs[idx] - q).abs();
                    if idx > 0 {
                        assert!(best <= (xs[idx - 1] - q).abs() + 1e-9);
                    }
                    if idx + 1 < n {
                        assert!(best <= (xs[idx + 1] - q).abs() + 1e-9);
                    }
                }
            }
        }
    }
}
