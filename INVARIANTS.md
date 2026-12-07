# Formal Invariant Audit & Counterexample Report (`nsh-o11y`)

**Audited Commit:** `deebd06` (HEAD)
**Executable Verification Suites:**
- Rust: `native/src/invariant_tests.rs` (wired via `#[cfg(test)] mod invariant_tests;` in `native/src/lib.rs`) — **17/17 tests passing** via `cargo test`
- TypeScript: `example/invariant-counterexamples.test.ts` — **34/34 tests passing** via `nsh test example/invariant-counterexamples.test.ts`

> Every counterexample below is **machine-verified on HEAD**: the corresponding `ce_*` / `CE-TS-*` test executes the minimal input and asserts the exact invariant violation observed on HEAD. No production code was modified in this phase.

---

## 1. Executive Summary

| Module Group | Files Audited | Total Invariants | Formally Proven (Unconditional) | Conditional (Proven under Preconditions) | Refuted with Counterexample | Critical | High | Medium | Low |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Rust LOD & FFI | `native/src/lod.rs`, `native/src/lib.rs`, `src/native.ts` | 12 | 3 | 2 | 7 | 0 | 2 | 4 | 1 |
| TS Series Store | `src/store.ts` | 6 | 1 | 1 | 4 | 0 | 3 | 1 | 0 |
| Scale, Chart, Render, Draw | `src/scale.ts`, `src/chart.ts`, `src/render.ts`, `src/draw.ts` | 10 | 2 | 3 | 5 | 0 | 3 | 2 | 0 |
| Distribution / Heatmap | `src/distribution.ts` | 5 | 1 | 2 | 2 | 0 | 2 | 0 | 0 |
| Logs & Log Volume | `src/logs.ts`, `src/logvolume.ts` | 8 | 1 | 2 | 5 | 2 | 2 | 1 | 0 |
| Traces, Waterfall, Diff | `src/traces.ts`, `src/waterfall.ts`, `src/tracediff.ts` | 8 | 3 | 2 | 3 | 0 | 1 | 2 | 0 |
| Service Graph | `src/servicegraph.ts` | 6 | 3 | 1 | 2 | 1 | 1 | 0 | 0 |
| Profile & Flamegraph | `src/profile.ts`, `src/flame.ts` | 6 | 1 | 3 | 2 | 0 | 2 | 0 | 0 |
| Sync & Controller | `src/sync.ts`, `src/controller.ts`, `src/TimeSeriesChart.tsx` | 3 | 1 | 1 | 1 | 0 | 1 | 0 | 0 |
| **TOTAL** | **21 files** | **64** | **16** | **17** | **31** | **3** | **17** | **10** | **1** |

### Top Critical & High-Impact Highlights
1. **`CE-TS-12` (Critical — `src/logs.ts:331-368`)**: `LogStore.histogram(t0, t1, step, f)` **silently drops all log entries at `time === t1`** whenever `(t1 - start) % effStep === 0` (both with and without text filters), breaking `sum(histogram) === query({ ...f, from: t0, to: t1 }).length`.
2. **`CE-TS-13` (Critical — `src/logs.ts:285`)**: `LogStore.query()` builds its LRU cache key via `JSON.stringify([bits, needle, f.from ?? null, f.to ?? null])`. Because `JSON.stringify` turns `Infinity`, `-Infinity`, and `NaN` into `null`, `query({ from: Infinity })` poisons the cache entry for `query({})`, causing subsequent unfiltered queries to return `[]`.
3. **`CE-TS-20` (Critical — `src/servicegraph.ts:81-100`)**: `serviceGraph()` skips spans whose parent belongs to the same service. When an intra-service parent cycle occurs in service `A` (calling `B`), `A` is **omitted from `graph.nodes`** while edge `A -> B` is emitted in `graph.edges`, producing a **dangling edge** (and a pure intra-service cycle produces `traces: 1, nodes: []`).
4. **`CE-R1` & `CE-TS-3` (High — `native/src/lod.rs:762-795`, `src/store.ts:666-706`)**: In M4 decimated `trace()`, samples at `x === x1` fall into overflow column `c === cols` together with the right-lookahead sample `xs[i1 - 1] > x1`, and the entire bucket is plotted at `px(xs[i1 - 1])` — **teleporting a right-edge spike off-screen** out of `[left, left + width]`.
5. **`CE-TS-5` (High — `src/scale.ts:193-211`)**: `niceRange()` returns **inverted ranges (`nlo > nhi`)** on empty data with `softMin > 1` or `softMax < 0` or `softMin > softMax`, AND **violates containment (`nlo > lo` / `nhi < hi`)** via IEEE-754 rounding (e.g., `niceRange(1.7, 2.2, 200)` returns `nlo = 1.7000000000000002 > 1.7`, causing cursor dots and thresholds at `1.7` to vanish).
6. **`CE-TS-14` (High — `src/logs.ts:311-315`)**: `LogStore.levelCounts({ from, to })` returns **negative counts** when `from > to` (and no text filter), because prefix-sum subtraction `c[l][b] - c[l][a]` does not clamp `a <= b`.
7. **`CE-TS-21` (High — `src/servicegraph.ts:308-351`)**: `ServiceMapEngine.layout()` claims `"Columns never overlap"`, but clamping box width to `w >= 36` while computing column spacing `(width - 24 - 36) / (cols - 1)` causes **adjacent columns to overlap** whenever `width < 36 * cols + 24` (e.g., 4 layers on `width = 160`).
8. **`CE-TS-22` & `CE-TS-23` (High — `src/profile.ts`, `src/flame.ts`)**: `profileFromFoldedAsync` enters an **infinite async loop** when `linesPerSlice <= 0`; `profileFromStacks` accepts `Infinity` causing `FlameEngine.layout()` to emit `w: NaN`; `diffColor(r)` returns `undefined` for `|r| > 1.083` or `NaN`; and `FlameEngine.moveCursor("child")` gets stuck after `sortProfile(diff, "name")` whenever `children[0].value === 0`.

---

## 2. Formally Proven & Conditional Invariants

Below, **Proven** means the invariant holds unconditionally across all type-valid inputs; **Conditional** means it is formally proven under the explicitly stated preconditions (and where an unvalidated precondition can be violated, the corresponding counterexample is cross-referenced).

### 2.1 Rust LOD Engine & FFI (`native/src/lod.rs`, `native/src/lib.rs`)

| ID | Status | Statement & Code Citation | Formal Proof Sketch |
|---|---|---|---|
| **INV-R1** | Proven | **Pyramid Monoid Exactness (`lod.rs:402-547`)**: After any sequence of `set_data`, `set_data_bytes`, `append`, `append_bytes`, `append_row`, `clear`, and `trim`, $\forall s \in [0, S), \forall L \in [1, \text{levels}], \forall b \in [0, \text{blocks}(n, L))$: `pyr[s].min[L-1][b]` equals $\min(\{y[i] : i \in [b 8^L, \min((b+1)8^L, n)), \neg\text{isnan}(y[i])\} \cup \{+\infty\})$ and `pyr[s].max[L-1][b]` equals $\max(\{\dots\} \cup \{-\infty\})$. | $(\mathbb{R} \cup \{\pm\infty\}, \min, +\infty)$ and $(\mathbb{R} \cup \{\pm\infty\}, \max, -\infty)$ are commutative monoids. Base level 1 skips `NaN` because `NaN < lo` and `NaN > hi` are both `false`. In IEEE-754, `+inf < +inf` is false and `+inf > -inf` is true, so a singleton `[+inf]` yields `(+inf, +inf)` and all-`NaN` yields `(+inf, -inf)` (the identity). Inductive step: `rebuild` folds `FAN = 8` adjacent child blocks; `extend` updates the partial tail block `start >> 3` starting from existing `(mn[b], mx[b])` iff `start & 7 != 0`, then folds all affected ancestors bottom-up; `trim` shifts levels `1..=valid_keep` by `shift = drop >> (3L)` where $8^L \mid \text{drop}$ (so $\lceil n_{\text{old}}/8^L \rceil = \lceil n_{\text{new}}/8^L \rceil + \text{drop}/8^L$, making `drain(..shift)` exact without out-of-bounds) and calls `rebuild(valid_keep)`. Verified by `proven_pyramid_monoid_exactness_across_nans_infs_append_and_trim`. |
| **INV-R2** | Proven | **`range_min_max` Exactness & $O(\log n)$ Termination (`lod.rs:573-646`)**: For any $s, a, b$, `range_min_max(s, a, b)` returns the exact non-NaN `(min, max)` over `[a, min(b, n))` (or `(+inf, -inf)` if empty/all-NaN/out-of-bounds) in at most $2 \cdot 7 \cdot \text{MAX\_LEVELS} + 15 = 155$ reads. | The climb branch requires `l < self.levels && b - a >= 16`. The ragged-head loop advances `a` by $\le 7$ to $a' \equiv 0 \pmod 8$; the ragged-tail loop decrements `b` by $\le 7$ to $b' \equiv 0 \pmod 8$. Thus $b' - a' \ge 16 - 14 = 2$, and since $8 \mid (b' - a')$, $b' - a' \ge 8$, guaranteeing $a' \gg 3 < b' \gg 3 \le \lfloor \text{blocks}(n, l)/8 \rfloor \le \text{blocks}(n, l+1)$ by the identity $\lceil \lceil n/8^l \rceil / 8 \rceil = \lceil n/8^{l+1} \rceil$. The peeled elements plus aligned parent blocks partition $[a, b)$ disjointly. Since `l` strictly increases on climb and `a = b` on base case, termination is guaranteed in $\le \text{MAX\_LEVELS} + 1$ iterations. |
| **INV-R3** | Proven | **No Shift Overflow in Pyramid Indexing (`lod.rs:112-123`)**: For all `n: usize` and all `l <= MAX_LEVELS = 10`, `1usize << (FAN_BITS * l)` never overflows even on 32-bit `usize`. | `FAN_BITS = 3`, `MAX_LEVELS = 10`, so max shift is $3 \times 10 = 30 < 32$. In `levels_for`, the loop guard `l < MAX_LEVELS` keeps shift $\le 27 < 32$. |
| **INV-R4** | Conditional | **`lower_bound` / `upper_bound` / `nearest` Exactness & Overflow-Safe Distance (`lod.rs:549-570`)**: **Precondition:** `x` is sorted non-decreasing and finite, and query `t` is finite. **Postcondition:** `lb <= ub`, $\forall j < \text{lb}: x[j] < t$, $\forall j \in [\text{lb}, \text{ub}): x[j] = t$, $\forall j \ge \text{ub}: x[j] > t$; `nearest(t)` returns the index minimizing $|x[i] - t|$ (ties broken toward smaller index), even when $x[i] - x[i-1] > \text{f64::MAX}$. | Partition properties follow directly from Rust `slice::partition_point`. For `nearest(t)` when $0 < i < n$, we have $x[i-1] < t \le x[i]$. For $t - x[i-1]$ to overflow to $+\infty$ requires $x[i-1] < 0 < t$; then $0 \le x[i] - t \le \text{f64::MAX} - 0 = \text{f64::MAX}$ cannot overflow! Symmetrically, if $x[i] - t$ overflows to $+\infty$ ($t < 0 < x[i]$), then $t - x[i-1]$ cannot overflow. Thus at most one side overflows to $+\infty$, and the finite side is strictly closer. Verified by `proven_nearest_overflow_safety_at_extreme_f64_bounds` & `proven_lower_and_upper_bound_partition_properties`. |
| **INV-R5** | Conditional | **Galloping Search Exactness (`lod.rs:766-790`, `store.ts:674-703`)**: **Precondition:** `xs[a..i1]` is sorted non-decreasing, $a < i_1$, $c < \text{cols}$, and `edge` is finite. **Postcondition:** Returns $b^* = \min \{j \in [a, i_1] : j = i_1 \lor xs[j] \ge \text{edge}\}$. | `guess` lies in $[a, i_1 - 1]$. If `xs[guess] < edge`, then $b^* \ge \text{guess} + 1$; the doubling loop maintains `lo <= b*` and exits with `hi >= i1` or `xs[hi] >= edge` ($b^* \le \min(\text{hi}, i_1)$). If `xs[guess] >= edge`, then $b^* \le \text{guess}$; the backward loop maintains `b* <= hi` and exits with `lo <= a` or `xs[lo] < edge` ($\max(\text{lo}, a) \le b^*$). Rust uses `saturating_add`/`saturating_mul`/`saturating_sub`, preventing overflow; `partition_point` on the bracketed slice returns $b^*$ exactly. |

### 2.2 TypeScript Store (`src/store.ts`)

| ID | Status | Statement & Code Citation | Formal Proof Sketch |
|---|---|---|---|
| **INV-S1** | Proven | **Pyramid Exactness in TS (`store.ts:304-466`)**: For integer `series >= 1`, finite `capacity >= 1`, and integer `i0, i1`, `TimeSeries` maintains the exact same monoid pyramid invariant as `INV-R1` across `setData`, `append`, `extend`, `trim`, and `clear`. | Identical algebraic proof to `INV-R1`. Verified by `proven: pyramid extent matches brute scan across NaN/Inf/chunks/trims`. |
| **INV-S2** | Conditional | **Binary Search & `nearest` (`store.ts:468-501`)**: **Precondition:** `xs[0..n)` is finite and non-decreasing, query `x` is finite. **Postcondition:** Exact lower/upper bound and nearest index (identical to `INV-R4`). | Standard loop invariant on `[lo, hi]` with `(lo + hi) >>> 1` avoiding signed 32-bit overflow up to $n < 2^{31}$. |

### 2.3 Scale, Chart, Render, Draw (`src/scale.ts`, `src/chart.ts`, `src/render.ts`, `src/draw.ts`)

| ID | Status | Statement & Code Citation | Formal Proof Sketch |
|---|---|---|---|
| **INV-C1** | Proven | **`niceStep` Upper Bound & Positivity (`scale.ts:166-171`)**: $\forall \text{raw} > 0$ finite (with $\log_{10}(\text{raw})$ in normal range), `niceStep(raw)` is positive, finite, in $\{1, 2, 2.5, 5, 10\} \cdot 10^k$, and satisfies $\text{niceStep}(\text{raw}) \ge \text{raw}$ (up to 1 ULP from `Math.pow(10, floor(log10(raw)))`). | Let $p = 10^{\lfloor \log_{10}(\text{raw}) \rfloor}$ and $f = \text{raw}/p \in [1, 10)$. The piecewise selector picks $m \in \{1, 2, 2.5, 5, 10\}$ with $m \ge f$, so $m \cdot p \ge \text{raw}$. Verified by `proven: niceStep(raw) >= raw...`. |
| **INV-C2** | Proven | **`fitText` Termination & Width Bound (`draw.ts:11-25`)**: For any `max > 0` and width function with `measure("") === 0` and `measure("…") >= 0`, `fitText(cx, font, text, max)` terminates in $\le \text{text.length}$ iterations and returns `res` with `measure(res) <= max`. | Early returns emit `""` (width 0 $\le \text{max}$) or `text` (checked `w <= max`). Inside the loop, `n` decreases strictly by `Math.max(1, Math.floor(n * 0.1)) >= 1` per iteration until `n <= 0`, and returns `t` only after verifying `measureCached(cx, font, t) <= max`. Verified by `proven: fitText always terminates and fits within max width`. |
| **INV-C3** | Conditional | **Coordinate Transform Invertibility (`chart.ts:302-315`)**: **Precondition:** `plot.width > 0`, `plot.height > 0`, finite `x0 < x1`, finite `y0 < y1`. **Postcondition:** `toPx` and `fromPx` are strictly increasing affine bijections satisfying `fromPx(toPx(x)) == x` and `toPx(fromPx(px)) == px` (up to floating-point rounding); `toPy` is strictly decreasing with `toPy(y0) == plot.top + plot.height` and `toPy(y1) == plot.top`. | Direct substitution: `fromPx(toPx(x)) = x0 + (((x - x0)/span * W)/W) * span = x`. Fails when `x0, x1` are non-finite (`CE-TS-8`) or before `update()` (`plot.width === 0`). |
| **INV-C4** | Conditional | **`closeFillPath` Path Equivalence (`render.ts:81-98`)**: **Precondition:** `d` is a non-empty stroke path emitted by `trace(..., { scale: 10 })` with finite coordinates (no `NaN`/`Infinity`). **Postcondition:** `closeFillPath(d, b)` produces the exact same SVG string as `trace(..., { scale: 10, baseline: b / 10 })`. | Every subpath in `d` starts with `M<runX> <y0><rest>` with a single space separating `<runX>` and `<y0>`, and no subsequent `M` until the next subpath. `closeFillPath` rewrites each run to `M<runX> <b>V<y0><rest>V<b>H<runX>Z`, matching `store.ts:630,638` and `lod.rs:693-709` character-for-character. |
| **INV-C5** | Conditional | **History Stack Boundedness (`chart.ts:332-335`)**: `ChartEngine.history.length <= 50` at all times. | Only `setXRange` pushes to `history`, and immediately shifts when `history.length > 50`; `reset()` clears it and `back()` pops it. |

### 2.4 Distribution / Heatmap (`src/distribution.ts`)

| ID | Status | Statement & Code Citation | Formal Proof Sketch |
|---|---|---|---|
| **INV-D1** | Proven | **Column Time Ordering (`distribution.ts:115-127`)**: `HeatmapStore.cols` is strictly increasing in `.time` after any sequence of `add`, `addExemplar`, `addCounts`, `clear`, and `maxColumns` trims. | `col(t)` snaps `time = Math.floor(t / step) * step` for finite `t`. If `time` matches the last column it returns it; if `time < last.time` it binary-searches via `lower(time)` and either returns existing `cols[i]` (when equal) or splices at `i` (where `cols[i-1].time < time < cols[i].time`). Prefix trimming (`splice(0, k)`) preserves strict monotonicity. |
| **INV-D2** | Conditional | **Quantile Monotonicity & Range Containment (`distribution.ts:237-250`)**: **Precondition:** $0 \le q_1 \le q_2 \le 1$, $\forall b: \text{counts}[b] \ge 0$, $\sum_b \text{counts}[b] = \text{total} > 0$, and finite `edges` (i.e. `max / min` finite in log mode). **Postcondition:** `min <= quantileOf(counts, total, q1) <= quantileOf(counts, total, q2) <= max`. | Let $b(q)$ be the first bucket with $\text{acc}_b + n_b \ge q \cdot \text{total}$ and $n_b > 0$. Because every earlier non-empty bucket had $\text{acc}_j + n_j < q \cdot \text{total}$ (or $q = 0 \implies \text{acc}_b = 0$), we have $0 \le q \cdot \text{total} - \text{acc}_b \le n_b$, so $f = (q \cdot \text{total} - \text{acc}_b)/n_b \in [0, 1]$. For $q_1 \le q_2$, either $b_1 < b_2 \implies b_1 + f_1 \le b_1 + 1 \le b_2 \le b_2 + f_2$, or $b_1 = b_2 \implies f_1 \le f_2$. Strict monotonicity of `valueAt` completes the proof. Verified by `proven: quantileOf is monotone...`. Fails when $q < 0$ or $q = \text{NaN}$ (`CE-TS-10`). |
| **INV-D3** | Conditional | **View-Column Aggregation Conservation (`distribution.ts:447-470`)**: **Precondition:** `s.buckets >= 1` finite integer and `x0 < x1` finite with finite `span = s.step * k`. **Postcondition:** Sum of `vc.total` over `e.cols` equals sum of `s.column(i).total` over `[i0, i1)`, and each `vc.total == sum(vc.counts)`. | Each store column $i \in [i_0, i_1)$ is folded into exactly one `HeatmapViewColumn` (aligned by `Math.floor(c.time / span) * span`), adding `c.counts[b]` element-wise and `c.total` to `cur.total`. |

### 2.5 Logs & Log Volume (`src/logs.ts`, `src/logvolume.ts`)

| ID | Status | Statement & Code Citation | Formal Proof Sketch |
|---|---|---|---|
| **INV-L1** | Proven | **Stacked Bar Top Clamping (`logvolume.ts:183-195`)**: In `renderLogVolume`, every drawn bar segment has `top >= plot.top` and `top + drawH <= plot.top + plot.height`, with adjacent levels non-overlapping. | `curBottom` starts at `bottom = plot.top + plot.height`. Each iteration sets `top = Math.max(plot.top, Math.min(curBottom - 1, idealTop))`, so `plot.top <= top <= curBottom`. Only drawn when `drawH = curBottom - top > 0`, then `curBottom = top`, yielding disjoint vertical intervals inside `[plot.top, bottom]`. |
| **INV-L2** | Conditional | **Incremental `query()` Cache Soundness (`logs.ts:281-303`)**: **Precondition:** All entry timestamps and filter `from`/`to` are finite (or `undefined`). **Postcondition:** `query(f)` returns the exact sorted indices matching `f` even across arbitrary appends, out-of-order inserts, and `maxEntries` drops. | Any out-of-order insert, sort, or trim calls `moved()`, incrementing `epoch` and clearing `queries`. While `epoch` is unchanged, entries `[0, hit.scanned)` are immutable and `[hit.scanned, n)` are appended in non-decreasing time order. Thus scanning `[Math.max(a, hit.scanned), b)` and concatenating onto `hit.result` visits every new in-range match exactly once. Breaks on `Infinity`/`NaN` cache key collision (`CE-TS-13`) and `time: NaN` (`CE-TS-15`). |
| **INV-L3** | Conditional | **Histogram Count Conservation (`logs.ts:324-377`)**: **Precondition:** Finite sorted logs, finite $t_0 \le t_1$, finite `step > 0`, and **no matching log has `time === t1` when `(t1 - start) % effStep === 0`**. **Postcondition:** $\sum_{l, k} \text{counts}[l][k] = |\text{query}(\{\text{levels}, \text{text}, \text{from}: t_0, \text{to}: t_1\})|$. | Under the precondition, every entry in $[t_0, t_1]$ satisfies $t < \text{start} + \text{buckets} \cdot \text{effStep}$, so both the prefix-sum difference path (`!needle`) and the index-bucketing path (`needle`) partition `[lower(t0), upper(t1))` across buckets $0 \dots \text{buckets}-1$. Refuted without the boundary exclusion (`CE-TS-12`). |

### 2.6 Traces, Waterfall, Trace Diff (`src/traces.ts`, `src/waterfall.ts`, `src/tracediff.ts`)

| ID | Status | Statement & Code Citation | Formal Proof Sketch |
|---|---|---|---|
| **INV-T1** | Proven | **Forest Acyclicity & Complete Coverage (`traces.ts:56-98, 128-184`)**: For ANY input span array (including self-loops, arbitrary parent cycles, missing parents, and disconnected components), `TraceModel` produces a strict forest over `unique = [...byId.values()]`: `rows()` visits every unique span **exactly once**, `parent()` walks terminate in $\le |V|$ steps, and `depth(r.span) === r.depth` for every row `r`. | Every node in `unique` has at most one parent (in-degree $\le 1$ in the `parent -> child` directed graph). Thus every weak component is either a rooted tree (marked by `mark(r)` from `roots`) or a directed cycle with trees directed outward from the cycle. In the repair loop (lines 81-94), any unreached node `s` has its incoming edge from `s.parentId` deleted and is added to `roots` and `cycleRoots`. Because every remaining node still has in-degree $\le 1$ and `s` now has in-degree 0, no path from `s` can return to `s` or enter any cycle; `mark(s)` marks a finite tree. Repeat until `reached.size === unique.length`. Verified by `proven: TraceModel cycle-breaking always yields a forest...`. |
| **INV-T2** | Proven | **`compareTraces` Bijective Span Coverage (`tracediff.ts:33-80`)**: For any two `TraceModel`s `a` and `b`, every unique span in `a` appears as `row.a` in **exactly one** `ComparisonRow`, every unique span in `b` appears as `row.b` in **exactly one** `ComparisonRow`, every row has `a || b`, and paired rows share identical `(service, name, depth)`. | `pair(as, bs)` places each element of `as` once (consuming at most one unmatched element of `bs` with matching `(service, name)` via monotonic cursor `entry.next++`) and then appends every remaining unmatched element of `bs` once. By structural induction over the forests `a` and `b` (`INV-T1`), every unique span of `a` and `b` is emitted exactly once at its exact tree depth. Verified by `proven: compareTraces bijectively covers every unique span...`. |
| **INV-T3** | Proven | **`ComparisonEngine.filter()` (`changedOnly`) Exact Ancestor Closure (`tracediff.ts:138-157`)**: For any DFS pre-order tree `all` produced by `compareTraces`, row `i` is kept iff `kind(all[i]) !== "same"` OR some strict descendant `j` of `i` has `kind(all[j]) !== "same"`. | Backward induction on `i = n-1 .. 0`. Suppose node `x` at depth `d+1` sets `need[d+1] = true`. In DFS pre-order, `x`'s parent `p` sits at index `idx(p) < idx(x)` with depth `d`, and every node between `p` and `x` is a descendant of `p` with depth $\ge d+1$. Therefore `p` is the **first** node at depth `d` encountered while walking backward from `x`; `p` reads `need[d+1] === true`, keeps itself, propagates `need[d] = true`, and resets `need[d+1] = false` before any earlier sibling at depth `d` is visited. No cross-subtree leakage can occur. Verified by `proven: compareTraces... and changedOnly keeps exact ancestors`. |
| **INV-T4** | Conditional | **`TraceModel.self(s)` Exact Interval-Union Self Time (`traces.ts:142-159`)**: **Precondition:** All spans have finite `start` and `duration >= 0`. **Postcondition:** `self(s) = s.duration - measure([s.start, s.start + s.duration] \cap \bigcup_{c \in \text{children}(s)} [c.start, c.start + c.duration]) \in [0, s.duration]`. | Children are sorted ascending by `c.start` (line 97). The sweep maintains high-water mark `at` monotonically in `[s.start, end]`, accumulating pairwise disjoint clipped intervals `[max(at, c.start), min(end, c.end))`. Breaks on `duration < 0` or `start: NaN` (`CE-TS-17`). |
| **INV-T5** | Conditional | **`WaterfallEngine` Scroll Clamping (`waterfall.ts:157-160`)**: **Precondition:** `rowHeight >= 0`, `height` finite. **Postcondition:** `0 <= scrollY <= max(0, contentHeight - (height - header))`. | Direct consequence of `Math.max(0, Math.min(max, this.scrollY))`. |

### 2.7 Service Graph (`src/servicegraph.ts`)

| ID | Status | Statement & Code Citation | Formal Proof Sketch |
|---|---|---|---|
| **INV-G1** | Proven | **DFS Back-Edge Removal Produces a DAG & Topological Layering (`servicegraph.ts:206-293, 325`)**: For any directed graph `(nodes, edges)` (including multi-cycles and self-loops), removing `backEdges` leaves a strict DAG; Kahn's algorithm visits all `n` nodes; every forward edge (`!back`) satisfies `layer[from] < layer[to]`. | In DFS, an edge `(u, v)` is placed in `back` iff `state[v] === 1` (`v` is on the active stack, i.e., an ancestor of `u`, including `v == u`). Every non-back edge `(u, v)` satisfies `finish[u] > finish[v]` (tree, forward, or cross edge), which is a strict topological ordering; hence the forward subgraph is acyclic. Kahn's algorithm processes all `n` vertices and relaxes `layer[w] = max(layer[w], layer[v] + 1)`, ensuring `layer[v] < layer[w]` for every non-back edge. Verified by `proven: ServiceMapEngine.rank() produces a DAG...`. |
| **INV-G2** | Proven | **Service Quantile & Error-Count Consistency (`servicegraph.ts:56-59, 87-112`)**: For every node `u` and edge `e` from `serviceGraph()`: `0 <= u.errors <= u.requests`, `0 <= e.errors <= e.calls`, and when `durations.length > 0`, `p50 <= p95` (both `NaN` when empty). | `errors` is incremented only in the same branch that increments `n`, so `0 <= errors <= n`. `durations` is sorted ascending, and $\lceil 0.5 k \rceil - 1 \le \lceil 0.95 k \rceil - 1$ for all $k \ge 1$, so `quantile(d, 0.5) <= quantile(d, 0.95)`. |
| **INV-G3** | Proven | **Vertical Non-Overlap Within Every Column (`servicegraph.ts:342-350`)**: Within each layer `ls`, consecutive boxes satisfy `p_{k+1}.y >= p_k.y + h + 4 > p_k.y + h` (no two boxes in the same layer ever overlap). | `gap >= 4`, `y` increments by `h + gap` (`h` integer, `gap >= 4`), so `Math.round(y + h + gap) - Math.round(y) >= h + 3 > h`. |
| **INV-G4** | Conditional | **Node Request Conservation (`servicegraph.ts:81-100`)**: **Precondition:** No span has a parent in the same service forming a cycle without an entry root (and no duplicate `spanId`s). **Postcondition:** For every node `S`, `S.requests >= sum_{e.to === S} e.calls`, with equality iff `!S.entry`. | Every cross-service span `s` increments both `nodes.get(s.service).n` and `edges.get(p.service -> s.service).n`; root spans increment only `nodes.get(s.service).n` and set `entry = true`. Refuted for intra-service cycles (`CE-TS-20`). |

### 2.8 Profile & Flamegraph (`src/profile.ts`, `src/flame.ts`)

| ID | Status | Statement & Code Citation | Formal Proof Sketch |
|---|---|---|---|
| **INV-P1** | Proven | **`profileFromFolded` Tree Width & Self-Time Invariant (`profile.ts:220-268`)**: For any input string `text`, every node `n` in the returned tree has `n.value >= 0`, `n.self >= 0`, `n.value == n.self + sum(c.value)` (up to floating-point addition order), `c.depth == n.depth + 1`, and distinct child names per parent. | Line 240 filters `!(value > 0) || !Number.isFinite(value)`. Each valid line adds `value` to `root` and to exactly one child per frame along a single root-to-leaf path, then adds `value` to the terminal node's `self`. By induction over lines, every node's `value` equals the sum of its `self` plus its children's `value`s. `TreeBuilder` merges identical sibling names. |
| **INV-P2** | Conditional | **`diffRatio` Boundedness (`profile.ts:75-81`)**: **Precondition:** `n.value >= 0`, `n.baseline >= 0`, `root.value >= 0`, `root.baseline >= 0` (all finite). **Postcondition:** `diffRatio(n, root) in [-1, 1]`. | $a \ge 0, b \ge 0, m = \max(a, b)$. If $m = 0$, returns `0`. If $m > 0$, $-m \le -b \le a - b \le a \le m \implies (a - b)/m \in [-1, 1]$. Verified by `proven: valid profiles satisfy...`. |
| **INV-P3** | Conditional | **`sandwichProfile` Callers/Callees Conservation (`profile.ts:89-137`)**: **Precondition:** Input tree satisfies `INV-P1` (non-negative finite values, `n.value >= sum(c.value)`). **Postcondition:** `callers.value == callees.value == sum_{n in outer} n.value` (each recursive stack counted once via outermost frame), and both `callers` and `callees` satisfy `parent.value >= sum(children.value)`. | Outer DFS stops descending at `n.name === name` (line 94-95), so no descendant of any `n in outer` is also in `outer`. For each `n in outer`, `callers` adds `n.value` along one single path from `callers` up to the root's child (decrementing `at.self` whenever advancing to a child), and `merge(n, callees)` preserves linearity of `value` and `self`. Verified by `proven: valid profiles satisfy...`. |
| **INV-P4** | Conditional | **`FlameEngine` Frame Containment & Non-Overlap (`flame.ts:104-131`)**: **Precondition:** Tree satisfies `n.value >= sum(c.value)`, `n.value >= 0` finite, `f.value > 0`, `width >= 0.35`. **Postcondition:** Every laid-out frame lies in `[0, width]`, every child lies inside its parent's `[x, x + w]`, and all frames at any depth `d` are pairwise non-overlapping in `x`. | `scale = width / f.value > 0`. Focus `f` spans `[0, width]`. Children of any node `n` placed at `[x, x + n.value * scale]` are tiled sequentially at `cx_0 = x, cx_{j+1} = cx_j + c_j.value * scale`; since $\sum c_j.\text{value} \le n.\text{value}$, all children lie in `[x, x + n.value * scale]` and are disjoint. Induction on depth yields global non-overlap per depth. Verified by `proven: valid profiles satisfy...`. Breaks on `Infinity` (`CE-TS-22`) and `width < 0.35` `maxDepth` (`CE-TS-23`). |

### 2.9 Sync & Controller (`src/sync.ts`, `src/controller.ts`, `src/TimeSeriesChart.tsx`)

| ID | Status | Statement & Code Citation | Formal Proof Sketch |
|---|---|---|---|
| **INV-Y1** | Proven | **Unmounted `ChartController` Safety (`controller.ts:58-87`)**: Calling `setRange`, `zoom`, `reset`, `back`, or `toggleSeries` before `_attach` or after `_detach` is always a safe no-op; `_detach(other)` never detaches a different mounted engine. | `act()` checks `if (!this.engine) return;` and `_detach` checks `if (this.engine !== engine) return;`. |
| **INV-Y2** | Conditional | **Cross-Chart Sync Re-Entrancy / Infinite-Loop Freedom (`sync.ts:28-59`, `TimeSeriesChart.tsx:139-146, 245-272`)**: **Precondition:** Linked charts pass finite valid ranges with `x1 - x0 >= MIN_SPAN = 1` and finite cursor times. **Postcondition:** Updating cursor or range on chart $A$ propagates at most one hop to every other linked chart $B \ne A$ and terminates with zero feedback cycles. | Every chart gets a unique `id = sync._join()`. Sender $A$ writes `{ ..., from: id_A }`; $A$'s own effect exits on `r.from === id_A`. Receiver $B$ applies `engine.setXRange(..., false)` / `engine.setCursorTime(...)` inside `untracked(...)`, updates `lastRange`, and calls `invalidate()` without calling `viewChanged()` or `sync._setCursor()`. Verified by `proven: ChartSync prevents self-echo...`. Breaks deduplication on `NaN` and violates `zoom: false` on `reset()` (`CE-TS-24`). |

---

## 3. Refuted Invariants & Concrete Counterexamples

Every entry below has an executable reproduction test verified to trigger on HEAD.

### 3.1 Rust LOD Engine & FFI (`native/src/lod.rs`, `native/src/lib.rs`)

#### `CE-R1` [High] — Decimated M4 Right-Edge Spike Teleported Off-Screen
- **Broken Invariant:** Every finite sample with $x \in [x_0, x_1]$ has its $y$-extreme rendered inside the horizontal viewport $[\text{left}, \text{left} + \text{width}]$.
- **Root Cause:** `native/src/lod.rs:762-795` (also duplicated in `src/store.ts:666-706`). Column $c = \text{cols} - 1$ partitions with `v < edge` where `edge = x0 + cols * col_w = x1`. Samples at $x = x_1$ (strictly inside $[x_0, x_1]$) are excluded from column $\text{cols} - 1$ and lumped into the overflow iteration `c == cols` together with the right-lookahead sample `xs[i1 - 1] > x1`. Line 795 then places the entire bucket at `px = rr(left + (xs[b - 1] - x0) * kx)` — **past `left + width`**.
- **Minimal Counterexample:** `x = [0, 1, ..., 100, 200]`, `y = [0, ..., 0, 100, 0]` (spike `y = 100` at `x = 100`), viewport `x0 = 0, x1 = 100, y0 = 0, y1 = 100, left = 0, width = 10, height = 100`.
- **Observed vs Expected:** Spike `py = 0` is emitted ONLY at `px = 20` (`L20 0`, outside `[0, 10]`); visible `[0, 10]` path stays flat at `py = 100`. Expected: `x == x1` samples stay in the last visible column (`c = cols - 1`) and the off-screen sample `xs[i1 - 1] > x1` is emitted separately at `c == cols`.
- **Test:** `native/src/invariant_tests.rs::ce_r1_decimated_right_edge_spike_teleported_offscreen`.

#### `CE-R2` [High] — `±Infinity` Data Values Emit Invalid `"inf"` / `"-inf"` SVG Coordinates
- **Broken Invariant:** `Series::trace()` always outputs syntactically valid SVG path data containing only finite numbers.
- **Root Cause:** `native/src/lod.rs:725` (undecimated) and `800-838` (decimated) guard `v.is_nan()` rather than `!v.is_finite()`. `py_of(±inf)` produces `±inf`, and `num()` writes literal `"inf"` / `"-inf"` into the SVG string.
- **Minimal Counterexample:** `x = [0, 1, 2]`, `y = [1, f64::INFINITY, 2]`, viewport `[0, 2] × [0, 10]` (undecimated), and 50 samples with `y[25] = f64::NEG_INFINITY` at `width = 5` (decimated).
- **Observed vs Expected:** Output contains `"inf"` / `"-inf"`. Expected: treat non-finite `y` as missing/gap (or clamp).
- **Test:** `native/src/invariant_tests.rs::ce_r2_infinite_y_emits_invalid_svg_inf_coordinates`.

#### `CE-R3` [Medium] — Finite `Trace` Inputs Overflow `r1`/`rr` to `"inf"` in SVG Output
- **Broken Invariant:** When all `Trace` fields and series values are finite, `trace()` emits only finite coordinates.
- **Root Cause:** `native/src/lod.rs:72-74` (`r1(v) = js_round(v * 10.) / 10.`) and `672` (`js_round(v * scale)`) multiply by `10.` or `scale` without overflow checks, even though `o.left` and `o.scale` passed `.is_finite()`.
- **Minimal Counterexample:** `x = [0, 1]`, `y = [0, 1]` with `scale = 1e308` OR `left = 1e308`.
- **Observed vs Expected:** SVG path contains `"inf"`. Expected: reject or guard coordinates whose scaled representation is non-finite.
- **Test:** `native/src/invariant_tests.rs::ce_r3_finite_scale_or_left_overflows_r1_to_inf_in_svg`.

#### `CE-R4` [Medium] — Decimated `stats.points` Exceeds `4 * (cols + 1)` Bound
- **Broken Invariant:** Decimated `trace()` emits at most `4 * (cols + 1)` points (asserted in `lod.rs:950`).
- **Root Cause:** `native/src/lod.rs:750-838` emits up to 1 point for `xs[i0] < x0` PLUS up to 4 points for each of `cols + 1` columns (`c = 0..=cols`), yielding a tight upper bound of `4 * cols + 5`.
- **Minimal Counterexample:** `cols = 2`, 1 sample at `x = -1`, 4 distinct-value samples in `[0, 1)`, 4 in `[1, 2)`, and 4 at `[2, 2, 2, 3]`.
- **Observed vs Expected:** `stats.points == 13 == 4 * 2 + 5 > 12 == 4 * (cols + 1)`.
- **Test:** `native/src/invariant_tests.rs::ce_r4_decimated_points_exceeds_4_times_cols_plus_1_bound`.

#### `CE-R5` [Medium] — `append_row` vs `append` Inconsistency & 64× `max_points` Overshoot
- **Broken Invariant:** `append_row(x, &[y])` is semantically equivalent to `append(&[x], &[vec![y]])`, and `max_points` bounds length to `max_points + max_points / 8`.
- **Root Cause:** `native/src/lod.rs:251` fast-paths `if k >= self.max_points` in `append()`, while `append_row()` (`lod.rs:311`) skips this check and falls through to `trim(true)` where `slop = (max_points >> 3).max(64)` (`lod.rs:355`).
- **Minimal Counterexample:** `Series::new(1, 1)` fed 64 single samples via `append(&[t], &[vec![t]])` vs `append_row(t, &[t])`.
- **Observed vs Expected:** `by_slice.len() == 1`, whereas `by_row.len() == 64` (64× `max_points`). (Same discrepancy exists in TS `TimeSeries.append(scalar)` vs `TimeSeries.append([scalar])`.)
- **Test:** `native/src/invariant_tests.rs::ce_r5_max_points_append_row_vs_append_inconsistency_and_64x_overshoot`.

#### `CE-R6` [Medium] — Decimated Mode Silently Bridges Sub-Column `NaN` Gaps (`span_gaps = false`)
- **Broken Invariant:** With `span_gaps = false`, every `NaN` sample breaks the drawn polyline.
- **Root Cause:** `native/src/lod.rs:800-810` (and `src/store.ts:768-777`) only breaks the path when an entire column is all-`NaN` (`!(lo <= hi)`), and replaces `first = NaN` with `lo` and `last = NaN` with `hi`.
- **Minimal Counterexample:** 100 samples with `y[45..50] = NaN`; undecimated (`width = 200`) emits 2 subpaths (`'M'` count = 2), while decimated (`width = 5`) emits 1 continuous subpath (`'M'` count = 1).
- **Test:** `native/src/invariant_tests.rs::ce_r6_decimated_trace_bridges_nan_gaps_when_span_gaps_false`.

#### `CE-R7` [Low] — FFI `SeriesBuffer::new` Silent Clamping & `NaN` Flag Coercion to `true`
- **Broken Invariant:** `SeriesBuffer::new(s, m)` matches TS `TimeSeries({ series: s })`, and `NaN` boolean flags in `SeriesBuffer::trace` default to `false` (matching JS truthiness `!!NaN === false`).
- **Root Cause:** `native/src/lib.rs:49` silently clamps `series` to `1024.` (diverging from TS); `native/src/lib.rs:170` converts `span_gaps` and `step` via `!= 0.`, where `f64::NAN != 0.` evaluates to `true`.
- **Minimal Counterexample:** `SeriesBuffer::new(2000., 0.).series_count() == 1024.`; `buf.trace(0., [..., f64::NAN, f64::NAN])` enables both `span_gaps` and `step`.
- **Test:** `native/src/invariant_tests.rs::ce_r7_ffi_series_buffer_clamps_series_and_coerces_nan_flags_to_true`.

---

### 3.2 TypeScript Store (`src/store.ts`)

#### `CE-TS-1` [High] — `TimeSeries.extent()` Throws on Out-of-Bounds Series & Corrupts on Fractional Indices
- **Broken Invariant:** `extent(s, i0, i1)` safely returns `[Infinity, -Infinity]` for invalid `s` (matching Rust `range_min_max` and `trace`) and computes exact min/max for numeric index bounds.
- **Root Cause:** `src/store.ts:503-525` does not bounds-check `s` (so `this.ys[s]` is `undefined` and `y[a]` throws `TypeError`) and does not `Math.floor`/`| 0` `i0, i1` — so `a = 1.5` loops `(a & 7) !== 0` reading `y[1.5] === undefined`, `y[2.5] === undefined`, ..., skipping indices `1..7` completely!
- **Minimal Counterexample:** 20 samples with `y[2] = 999` and others `1`: `ts.extent(99, 0, 5)` throws `TypeError`; `ts.extent(0, 1.5, 20)` returns `[1, 1]` (completely missing `999`!).
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-1`.

#### `CE-TS-2` [High] — `NaN` `capacity` or `series` Silently Breaks `TimeSeries` Storage
- **Broken Invariant:** `new TimeSeries(options)` always constructs a store with `seriesCount >= 1` and capacity sufficient to retain `setData`/`append` samples.
- **Root Cause:** `src/store.ts:147, 152` compute `Math.max(1, Math.floor(options.series ?? 1))` and `Math.max(16, Math.floor(options.capacity ?? 1024))` without `Number.isFinite` guards. `Math.max(16, NaN) === NaN`; `new Float64Array(NaN)` has length 0; `while (cap < n) cap *= 2` never executes because `NaN < n` is `false`.
- **Minimal Counterexample:** `new TimeSeries({ capacity: NaN })` followed by `setData([1, 2, 3], [[10, 20, 30]])`: `length() === 3`, yet `x(0) === undefined` and `y(0, 0) === undefined`!
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-2`.

#### `CE-TS-3` [High] — Decimated Right-Edge Spike Teleportation, `±Infinity` SVG Corruption, & `x1 - x0 = Infinity` Empty Path (TS/Rust Divergence)
- **Broken Invariant:** Same as `CE-R1`/`CE-R2`, plus: for finite viewport `x0 < x1` containing finite data, `trace()` draws non-empty geometry matching Rust.
- **Root Cause:** `src/store.ts:628, 665-706`. In addition to `CE-R1` (right-edge spike at `x == x1` teleported off-screen) and `CE-R2` (`y = Infinity` emits `"Infinity"`), when `x0 = -1e308, x1 = 1e308` and `xs[a] = 9e307`, `colW = Infinity` and `xs[a] - x0 = Infinity`, so `c0 = Math.max(0, Math.floor(Infinity / Infinity)) = NaN`. In JS, `for (var c = NaN; c <= cols; c++)` terminates immediately returning `""`, whereas Rust's `(NaN_f64).max(0.)` returns `0.0` and draws the data!
- **Minimal Counterexample:** 20 points in `[9e307, 1e308]` with `x0 = -1e308, x1 = 1e308, width = 2` -> `stats.decimated === true`, path is `""`.
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-3`.

#### `CE-TS-4` [Medium] — `setData()` Truncation Branch Turns `null` Timestamps into `0` Instead of `NaN`
- **Broken Invariant:** `setData` normalizes `null`/`undefined` entries uniformly to `NaN` regardless of `maxPoints`.
- **Root Cause:** `src/store.ts:231` (`for (let i = 0; i < n; i++) this.xs[i] = x[skip + i];`) bypasses `copyValues` when `skip > 0`, and assigning `null` into a `Float64Array` coerces to `0` rather than `NaN`.
- **Minimal Counterexample:** `new TimeSeries({ maxPoints: 2 }).setData([1, null, 3], [[10, 20, 30]])` -> `ts.x(0) === 0` (expected `NaN`).
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-4`.

---

### 3.3 Scale, Chart, Render, Draw (`src/scale.ts`, `src/chart.ts`, `src/render.ts`, `src/draw.ts`)

#### `CE-TS-5` [High] — `niceRange()` Returns Inverted `[nlo, nhi]` AND Violates Data Containment (`nlo > lo`, `nhi < hi`)
- **Broken Invariant:** `niceRange(lo, hi, height, softMin, softMax)` always returns `[nlo, nhi]` with `nlo < nhi` AND, whenever `lo <= hi` are finite, `nlo <= lo && hi <= nhi`.
- **Root Cause:**
  1. `src/scale.ts:194-197`: When `!(lo <= hi)` (empty data), `lo = softMin ?? 0; hi = softMax ?? 1;` never enforces `lo <= hi`. Passing `softMin = 100` yields `[100, 1]`; `softMax = -50` yields `[0, -50]`; `softMin = 10, softMax = 5` yields `[10, 5]`.
  2. `src/scale.ts:208-209`: `Math.floor(lo / step) * step` and `Math.ceil(hi / step) * step` suffer IEEE-754 rounding errors for decimal steps (`0.1`, `0.2`, `0.05`, `0.001`). For `lo = 1.7, hi = 2.2, height = 200` (`step = 0.1`), `Math.floor(1.7 / 0.1) = 17` and `17 * 0.1 = 1.7000000000000002 > 1.7`! Symmetrically, `niceRange(-2.2, -1.7, 200)` returns `nhi = -1.7000000000000002 < -1.7`! Downstream, `renderOverlay` (`render.ts:372`) checks `v < y0 || v > y1` and hides cursor dots at `1.7`, and `renderPlot` (`render.ts:261`) hides thresholds at `1.7`.
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-5`.

#### `CE-TS-6` [High] — `valueTicks()` Emits 200 Identical Duplicate Ticks Past `2^53` & Lacks Finite Guard
- **Broken Invariant:** `valueTicks(v0, v1, height, minGap)` returns strictly increasing finite ticks covering `[v0, v1]`, and `[]` on non-finite inputs.
- **Root Cause:** `src/scale.ts:174-185` lacks `isFinite(v0) && isFinite(v1)` checks, and computes `k = Math.ceil(v0 / step - 1e-9); k++`. When `|v0 / step| >= 2^53`, `k++` is an IEEE-754 no-op (`k + 1 === k`), so the loop repeats the exact same tick until `guard === 200`!
- **Minimal Counterexample:** `valueTicks(1e17, 1e17 + 16, 100)` returns 200 copies of `1e17` (`Set.size === 1`); `valueTicks(0, Infinity, 200)` returns 200 bogus ticks `[0..199]`.
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-6`.

#### `CE-TS-7` [Medium] — `timeTicks()` Duplicate Ticks on Huge Timestamps, Year `0..99` Bug, & `minGap <= 0` Truncation
- **Broken Invariant:** `timeTicks(t0, t1, width, minGap, tz)` returns strictly increasing ticks spanning `[t0, t1]` for any valid finite timestamps.
- **Root Cause:**
  1. `src/scale.ts:151-154`: At `t0 = 1e16, t1 = 1e16 + 5` (`step = 1`), `t + 1 === t` in f64, emitting 1000 identical ticks!
  2. `src/scale.ts:87`: No guard on `minGap > 0`; `minGap = 0` picks `step = 1ms`, hitting `guard = 1000` and truncating the axis at `999ms` out of `10_000ms`.
  3. `src/scale.ts:55, 100`: `Date.UTC(y, ...)` maps years `0..99` to `1900..1999`, so ranges in years `40..60` immediately satisfy `t > t1` and return 0 ticks.
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-7`.

#### `CE-TS-8` [High] — `ChartEngine` Non-Finite `x0/x1`, `NaN` `yMin`, Narrow Viewport Plot Overflow, & `zoomAt` Overflow to `Infinity`
- **Broken Invariant:** `ChartEngine` always maintains finite `x0 < x1`, finite `y0 < y1`, and `plot` contained in `[0, width] × [0, height]`.
- **Root Cause:**
  1. `src/chart.ts:326`: `setXRange` checks `if (!(x1 > x0)) return;` without `isFinite`, accepting `(-Infinity, Infinity)` and poisoning `toPx`/`fromPx` to `NaN`.
  2. `src/chart.ts:288-296`: `min !== null` is true for `NaN`, setting `y0 = NaN`, `y1 = NaN + 1 = NaN`.
  3. `src/chart.ts:210`: `plot = { left, top, width: Math.max(1, this.width - left - right), height: h }` puts `plot.left + plot.width > this.width` whenever `width < left + right + 1` (e.g., `width = 30`).
  4. `src/chart.ts:343-348`: `zoomAt(1e-308, plot.left)` with `store === null` computes `x1 = Infinity` and passes it straight into `setXRange(0, Infinity)`.
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-8`.

#### `CE-TS-9` [Medium] — `drawTooltip()` Overflows Canvas on Narrow Width & Off-Canvas `x`
- **Broken Invariant:** `drawTooltip(cx, theme, lines, x, y, width, height)` keeps the tooltip rectangle inside `[0, width] × [0, height]` (stated in `draw.ts:77`).
- **Root Cause:** `src/draw.ts:90` uses `Math.max(120, width - 8)` (forcing width up to `120 > width` when `width < 128`), and `src/draw.ts:94` clamps `left = Math.max(4, left)` without an upper clamp `Math.min(..., width - w - 4)` (unlike `top` on line 97), so large `x` places the tooltip completely off-screen.
- **Minimal Counterexample:** `width = 100` yields `rect.w > 100`; `x = 500, width = 200` yields `rect.x > 200`.
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-9`.

---

### 3.4 Distribution / Heatmap (`src/distribution.ts`)

#### `CE-TS-10` [High] — `HeatmapStore.quantileOf()` Violates Range Bounds on `q < 0` & Returns `max` on `q = NaN`
- **Broken Invariant:** `quantileOf(counts, total, q)` returns values inside `[min, max]` for valid `q` and `NaN` for invalid `q = NaN`.
- **Root Cause:** `src/distribution.ts:237-250` does not validate `q`: for `q = -0.5`, `want < 0`, so the first non-empty bucket yields `f < 0` and returns a value `< min` (negative even when `min = 0`); for `q = NaN`, `acc + n >= NaN` is always `false`, falling off the loop to `return this.edges[this.buckets]` (`this.max` instead of `NaN`)!
- **Minimal Counterexample:** Linear store `[0, 100]` with `[5, 50, 95]`: `quantile(0, -0.5) < 0` and `quantile(0, NaN) === 100`.
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-10`.

#### `CE-TS-11` [High] — `HeatmapStore` Log Ratio Overflow, `buckets: NaN` Total Mismatch, `maxColumns: 0.5` Drop-All, Empty `NaN` Columns, & Empty Log `yTicks`
- **Broken Invariant:** Every constructed `HeatmapStore` has finite strictly increasing `edges`, `sum(col.counts) === col.total`, `maxColumns > 0` keeps $\ge 1$ column, `add(t, NaN)` is a no-op, and `HeatmapEngine.valueTicks` returns $\ge 2$ ticks.
- **Root Cause:**
  1. `src/distribution.ts:80-89`: `min = 1e-200, max = 1e200, scale = "log"` passes validation, but `max / min = Infinity`, making all `edges[1..buckets] = Infinity` and collapsing every finite value into bucket `0`.
  2. `src/distribution.ts:76`: `buckets = Math.max(1, Math.round(NaN)) = NaN`; `add(1000, 50)` writes `c.counts[NaN]++` (no-op) while incrementing `c.total` to `1` (`sum(counts) = 0 !== total = 1`).
  3. `src/distribution.ts:77`: `maxColumns = 0.5` passes `> 0` then floors to `0`, splicing away every column on every `add()`.
  4. `src/distribution.ts:144`: `add(1000, NaN)` calls `this.col(t)` before checking if any value is non-NaN, inserting an empty `total === 0` column.
  5. `src/distribution.ts:481-489`: Log `valueTicks` over `[1.1, 1.9]` finds zero 1-2-5 values in `[1.0989, 1.9019]` and returns `[]` (no fallback to `[min, max]`, unlike linear mode).
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-11`.

---

### 3.5 Logs & Log Volume (`src/logs.ts`, `src/logvolume.ts`)

#### `CE-TS-12` [Critical] — `LogStore.histogram()` Drops Entries at `time === t1` & Exceeds `MAX_BUCKETS`
- **Broken Invariant:** The sum of all counts in `store.histogram(t0, t1, step, f)` equals `store.query({ ...f, from: t0, to: t1 }).length`, and `buckets <= MAX_BUCKETS (100_000)`.
- **Root Cause:** `src/logs.ts:333` computes `buckets = Math.max(1, Math.ceil((t1 - start) / effStep) + (t1 === start ? 1 : 0))`. Whenever `t1 > start` and `(t1 - start)` is an exact multiple of `effStep`, the right edge of the last bucket is `start + buckets * effStep === t1`:
  - Without text filter (`logs.ts:350`): `this.lower(t1)` excludes all entries with `time === t1`.
  - With text filter (`logs.ts:366-367`): `k = Math.floor((t1 - start) / effStep) === buckets`, failing `k < buckets`!
  - Additionally (`logs.ts:335-337`), when `t0` is unaligned to `effStep = (t1 - t0) / MAX_BUCKETS`, `Math.ceil((t1 - start) / effStep)` becomes `MAX_BUCKETS + 1 = 100_001`.
- **Minimal Counterexample:** Single entry at `time = 1000`; `query({ from: 0, to: 1000 }).length === 1`, while `histogram(0, 1000, 1000)` sums to `0` (both with and without `{ text: "boom" }`); `histogram(500, 100_000_500, 1).buckets === 100_001`.
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-12`.

#### `CE-TS-13` [Critical] — `LogStore.query()` Cache Poisoning via `JSON.stringify` of `Infinity`/`-Infinity`/`NaN`
- **Broken Invariant:** `query(f1)` never alters the result returned by an unrelated subsequent `query(f2)`.
- **Root Cause:** `src/logs.ts:285`: `const key = JSON.stringify([bits, needle, f.from ?? null, f.to ?? null]);`. In JSON, `Infinity`, `-Infinity`, and `NaN` serialize identically to `null`! Thus `query({ from: Infinity })` caches `[]` under the same key `[-1,"",null,null]` as `query({})`.
- **Minimal Counterexample:** 2-entry store -> `store.query({ from: Infinity })` returns `[]` -> subsequent `store.query({})` hits the poisoned cache and returns `[]` instead of `[0, 1]`!
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-13`.

#### `CE-TS-14` [High] — `LogStore.levelCounts()` Returns Negative Counts When `from > to`
- **Broken Invariant:** $\forall l: \text{levelCounts}(f)[l] \ge 0$, and $\sum_l \text{levelCounts}(f)[l] === \text{query}(\{\text{text}: f.\text{text}, \text{from}: f.\text{from}, \text{to}: f.\text{to}\}).\text{length}$.
- **Root Cause:** `src/logs.ts:313-315` computes `const [a, b] = this.bounds(f); counts[l] = c[l][b] - c[l][a];` without guarding `if (a >= b)`. When `from > to`, `a > b`, producing negative counts!
- **Minimal Counterexample:** Entries at `100, 200, 300`; `store.levelCounts({ from: 350, to: 150 })` returns `{ info: -1, error: -1, ... }` while `query({ from: 350, to: 150 })` returns `[]`.
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-14`.

#### `CE-TS-15` [High] — `LogStore.append()` With `time: NaN` Breaks Monotonic Ordering & `maxEntries: 0.5` Drops All Logs
- **Broken Invariant:** `LogStore` entries remain sorted by time and `maxEntries > 0` keeps at least 1 entry.
- **Root Cause:** `src/logs.ts:115` detects out-of-order via `if (t < prevTime)` which is `false` whenever `t` or `prevTime` is `NaN`, appending `[100, NaN, 50]` directly without sorting! And `src/logs.ts:84` floors `maxEntries = 0.5` to `0`, splicing away every log on append.
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-15`.

#### `CE-TS-16` [Medium] — `LogVolumeEngine.update()` Leaves Inverted Range When `x0 - x1 >= 60_000`
- **Broken Invariant:** After `LogVolumeEngine.update(store, filter, x0, x1)`, `this.x1 > this.x0`.
- **Root Cause:** `src/logvolume.ts:46-49` only pads `x0 -= 30_000; x1 += 30_000;` when `!(x1 > x0)`, which works for `x0 === x1` but leaves `x1 < x0` whenever `x0 - x1 >= 60_000`.
- **Minimal Counterexample:** `engine.update(store, {}, 100_000, 0)` sets `x0 = 70_000, x1 = 30_000`, resulting in `hist.buckets === 0` and inverted `toPx`/`fromPx`.
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-16`.

---

### 3.6 Traces, Waterfall, Trace Diff (`src/traces.ts`, `src/waterfall.ts`, `src/tracediff.ts`)

#### `CE-TS-17` [High] — `TraceModel` Spurious Cycle-Breaking of Non-Cycle Descendants, Duplicate `spanId` Count Mismatch, & Negative/NaN Bounds
- **Broken Invariant:** (a) Only spans actually on a parent cycle are detached into `cycles[]` (`traces.ts:47, 69`); (b) `rows().length === spans.length`; (c) `model.start <= model.end` (`duration >= 0`) and `0 <= self(s) <= s.duration`.
- **Root Cause:**
  1. `src/traces.ts:82-93`: Unreached spans are iterated by ascending `start` without first finding an actual cycle member. A clock-skewed child `C` (`start: 50`, `parentId: "A"`) hanging off cycle `A(100) <-> B(200)` is visited before `A`, severed from its valid parent `A`, and pushed into `cycles = ["C", "A"]`!
  2. `src/traces.ts:55-57`: Duplicate `spanId`s are kept in `this.spans` (length 2) while deduplicated in `byId` (`rows().length === 1`).
  3. `src/traces.ts:101-106, 156`: Negative `duration: -20` produces `model.duration === -20 < 0` and `self(s) === 0 > -20`; `start: NaN` leaves `model.start === Infinity, model.end === -Infinity`.
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-17`.

#### `CE-TS-18` [Medium] — `TraceModel.criticalPath()` Misses Trace-Ending Root; `WaterfallEngine` `NaN` View & Narrow Viewport Overflow
- **Broken Invariant:** `criticalPath()` includes the span(s) determining `model.end`; `WaterfallEngine.setView` maintains finite `0 <= v0 < v1 <= duration`; `timeline` stays inside `[0, width]`.
- **Root Cause:**
  1. `src/traces.ts:192`: Selects only the single root with largest `duration`, ignoring a later-starting root that actually extends `model.end` (`R1 [0, 50]` vs `R2 [40, 80]`).
  2. `src/waterfall.ts:115-128`: `setView(NaN, 50)` poisons `v0 = NaN, v1 = NaN` (no `isFinite` guard).
  3. `src/waterfall.ts:95-103`: `labelWidth` has floor `120`, so at `width = 100`, `timeline.left + timeline.width = 129 > 100`.
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-18`.

#### `CE-TS-19` [Medium] — `ComparisonEngine` Misclassifies `NaN` Duration as `"faster"` & Poisons `span`
- **Broken Invariant:** A span with `NaN` duration is never classified as `"faster"` or `"slower"`, and `ComparisonEngine.span` is always positive and finite.
- **Root Cause:** `src/tracediff.ts:241-242`: When `sa.duration = 10, sb.duration = NaN`, `delta = NaN`, `ratio = NaN`; `Math.abs(NaN) < threshold` is `false`, so line 242 evaluates `NaN > 0 ? "slower" : "faster"` -> **`"faster"`**! And `src/tracediff.ts:109` (`Math.max(1e-6, a.duration, b.duration)`) becomes `NaN` when a span has `start: Infinity, duration: 0` (`end - start = Infinity - Infinity = NaN`).
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-19`.

---

### 3.7 Service Graph (`src/servicegraph.ts`)

#### `CE-TS-20` [Critical] — `serviceGraph()` Produces Dangling Edges & Drops Services on Intra-Service Cycles; `NaN` Start Yields `seconds = Infinity`
- **Broken Invariant:** Every edge `(from, to)` in `graph.edges` references services present in `graph.nodes`; every non-empty trace contributes at least one node; `seconds` is finite and `rate` is `NaN` when trace timestamps are invalid.
- **Root Cause:**
  1. `src/servicegraph.ts:81-100`: `if (p && p.service === s.service) continue;` skips every span in an intra-service cycle `1 <-> 2` (both in `"A"`), so `"A"` is never inserted into `nodes`, while child span `3` (in `"B"`, parent `2`) inserts edge `{ from: "A", to: "B" }` — a **dangling edge**! A pure intra-service cycle produces `traces: 1, nodes: []`.
  2. `src/servicegraph.ts:74-80, 102-103`: A trace whose spans all have `start: NaN` leaves `start = Infinity`, setting `t1 = Infinity`, `seconds = Infinity`, and `rate = n / Infinity = 0` instead of `NaN`.
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-20`.

#### `CE-TS-21` [High] — `ServiceMapEngine.layout()` Overlaps Column Boxes on Narrow Viewports
- **Broken Invariant:** Explicitly stated in `servicegraph.ts:307`: `"Columns never overlap"` — for all nodes `u, v` with `u.layer < v.layer`, `u.x + u.w <= v.x`.
- **Root Cause:** `src/servicegraph.ts:315-316, 340`: Box width is floored at `w = Math.max(36, ...)`, while column spacing is `span / (cols - 1) = (width - 24 - 36) / (cols - 1)`. Whenever `width < 36 * cols + 24`, column spacing `< 36 == w`, causing every adjacent column pair to overlap!
- **Minimal Counterexample:** 4-layer chain `A -> B -> C -> D` on `width = 160, height = 200`: column 0 spans `[12, 48]`, column 1 spans `[45, 81]` (3px overlap).
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-21`.

---

### 3.8 Profile & Flamegraph (`src/profile.ts`, `src/flame.ts`)

#### `CE-TS-22` [High] — `profileFromStacks` Accepts `Infinity`, `profileFromTree` Overflow Yields `self: NaN`, & `profileFromFoldedAsync` Infinite Loops on `linesPerSlice <= 0`
- **Broken Invariant:** All profile builders produce finite non-negative `value`/`self` (`value >= sum(children)`), and `profileFromFoldedAsync` always terminates.
- **Root Cause:**
  1. `src/profile.ts:187`: `if (!(value > 0)) continue;` lacks `!Number.isFinite(value)` (present in `profileFromFolded:240`). Passing `value: Infinity` sets `root.value = Infinity`, causing `FlameEngine.layout()` (`flame.ts:115-120`) to compute `scale = width / Infinity = 0`, `w = Infinity * 0 = NaN`, and emit frames with `w: NaN`!
  2. `src/profile.ts:321-325`: Two children with `value: 1e308` sum to `Infinity`, yielding `top.out.self = Infinity - Infinity = NaN`.
  3. `src/profile.ts:286-288`: Passing `linesPerSlice: 0` (or negative) executes `for (let k = 0; k < 0; k++)`, making zero progress on `pos` and looping forever until externally aborted.
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-22`.

#### `CE-TS-23` [High] — `diffColor` Returns `undefined` Out-of-Range/`NaN`, `FlameEngine.maxDepth` Ignores `above` Frames, & `moveCursor("child")` Fails After `sortProfile("name")`
- **Broken Invariant:** (a) `diffColor(r)` always returns a valid `#rrggbb` color string; (b) `engine.maxDepth >= max(fr.depth for fr in engine.frames)`; (c) `moveCursor("child")` descends whenever a node has any child with `value > 0`.
- **Root Cause:**
  1. `src/flame.ts:53-58`: `k = Math.max(1, Math.round(Math.abs(ratio) * DIFF_STEPS))` is never clamped to `DIFF_STEPS` (6) and does not guard `NaN`; `diffColor(2)`, `diffColor(-2)`, and `diffColor(NaN)` all return `undefined`.
  2. `src/flame.ts:112-122`: `above` caller frames do not update `this.maxDepth`. When `width < 0.35`, the focused frame is culled (`w < min`), leaving caller frames at depths `0..d-1` while `engine.maxDepth === 0` (breaking `contentHeight` and scrolling).
  3. `src/flame.ts:194`: `c.children[0] && c.children[0].value > 0` assumes children are sorted by descending `value`. After calling the public `sortProfile(diff, "name")`, a baseline-only child `"alpha"` (`value: 0`) sorts before `"beta"` (`value: 100`), causing `moveCursor("child")` to return `false` and refuse to descend!
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-23`.

---

### 3.9 Sync & Controller (`src/sync.ts`, `src/controller.ts`)

#### `CE-TS-24` [High] — `ChartSync.reset()` Ignores `zoom: false`, `NaN` Defeats Dedup, Inverted Ranges Unvalidated, & `ChartController.toImage()` Ignores Invalid `scale`
- **Broken Invariant:** (a) `ChartSync({ zoom: false })` never broadcasts range changes/resets; (b) repeated identical `_setCursor`/`_setRange` calls are deduplicated; (c) `sync.range()` is `null` or valid finite `[x0, x1]` with `x0 < x1`; (d) `toImage()` rejects invalid `scale <= 0` or non-finite `scale` with `RangeError` (just like `width`/`height`).
- **Root Cause:**
  1. `src/sync.ts:62-64`: `reset()` omits `if (!this.zoom) return;` (present on `_setRange:51`), triggering range-reset effects in every linked chart even when `zoom: false`!
  2. `src/sync.ts:45, 56`: Strict equality `===` fails for `NaN`, so `_setCursor(NaN, 1)` and `_setRange([NaN, NaN], 1)` fire reactive subscribers on every call.
  3. `src/sync.ts:50-59`: `_setRange` accepts inverted `[200, 100]` and non-finite ranges without validation.
  4. `src/controller.ts:96-98, 115`: `toImage()` validates `w` and `h` with `RangeError`, but passes `scale: -1` (or `0` / `NaN`) directly to `renderPlot` and `convertToBlob`.
- **Test:** `example/invariant-counterexamples.test.ts` — `CE-TS-24`.

---

## 4. Resolution Status (Wave 1–3 Fixes)

All TypeScript invariant violations discovered in this audit — except `CE-TS-3a/3b` (intentionally kept aligned with Rust `native/src/lod.rs` for byte-for-byte parity) — have been **FIXED** and converted into permanent passing regression tests in `example/invariant-counterexamples.test.ts`:

| ID | Status | Resolution Summary |
|---|---|---|
| **CE-R1 – CE-R7** | Open (Parity-Deferred) | Tracked in `native/src/invariant_tests.rs`; preserved as-is to keep byte-for-byte Rust/TS trace parity and FFI contract stability. |
| **CE-TS-1** | **FIXED** | `TimeSeries.extent()` guards out-of-bounds/non-finite `s` & `NaN` bounds, and floors/clamps fractional `i0`/`i1`. |
| **CE-TS-2** | **FIXED** | `TimeSeries` & `NativeTimeSeries` guard `NaN`/non-finite `capacity` and `series` with safe defaults. |
| **CE-TS-3a / 3b** | Open (Parity-Deferred) | Kept aligned with Rust `lod.rs` (`CE-R1`/`CE-R2`) for exact TS/Rust `trace()` parity. |
| **CE-TS-3c** | **FIXED** | `TimeSeries.trace()` guards `NaN` column index `c0` on huge finite spans (`x1 - x0 = Inf`), matching Rust `(NaN).max(0.) == 0`. |
| **CE-TS-4** | **FIXED** | `setData()` truncation routes through `copySlice`, normalizing `null`/`undefined` timestamps to `NaN`. |
| **CE-TS-5** | **FIXED** | `niceRange()` prevents inverted ranges on empty data with `softMin`/`softMax` and guarantees IEEE-754 containment (`nlo <= lo && hi <= nhi`). |
| **CE-TS-6** | **FIXED** | `valueTicks()` guards non-finite spans and breaks when `v <= prev` past `2^53`. |
| **CE-TS-7** | **FIXED** | `timeTicks()` guards `minGap <= 0`, stops on non-advancing timestamps (`t <= prev`), and handles years `0..99` via `setUTCFullYear`/`setFullYear`. |
| **CE-TS-8** | **FIXED** | `ChartEngine` rejects non-finite `x0`/`x1`, ignores non-finite `yMin`/`yMax`/`softMin`/`softMax`, clamps narrow-viewport `plot`, and guards `zoomAt` overflow. |
| **CE-TS-9** | **FIXED** | `drawTooltip()` clamps tooltip width to `width - 8` and clamps `left` symmetrically within `[4, width - w - 4]`. |
| **CE-TS-10** | **FIXED** | `HeatmapStore.quantileFractionOf()` returns `NaN` for `q = NaN` and clamps `q` to `[0, 1]`. |
| **CE-TS-11** | **FIXED** | `HeatmapStore` uses `log`/`exp` avoiding `max/min` overflow, guards `buckets: NaN`, clamps `maxColumns >= 1`, skips all-`NaN` adds, and `HeatmapEngine.valueTicks` falls back to `[min, max]`. |
| **CE-TS-12** | **FIXED** | `LogStore.histogram()` includes `time === t1` entries on exact bucket edges (both filtered & unfiltered) and caps buckets at `MAX_BUCKETS`. |
| **CE-TS-13** | **FIXED** | `LogStore.query()` uses explicit string key interpolation instead of `JSON.stringify`, preventing `Infinity`/`NaN`/`null` cache collisions. |
| **CE-TS-14** | **FIXED** | `LogStore.levelCounts()` guards `a < b` so `from > to` returns zeros instead of negative counts. |
| **CE-TS-15** | **FIXED** | `LogStore` filters non-finite timestamps to preserve sorted order and clamps `maxEntries >= 1`. |
| **CE-TS-16** | **FIXED** | `LogVolumeEngine.update()` normalizes inverted `x0 > x1` ranges before bucketing. |
| **CE-TS-17** | **FIXED** | `TraceModel` detects exact cycle members before cutting, deduplicates `spans` by `spanId`, and clamps negative durations / non-finite timestamps. |
| **CE-TS-18** | **FIXED** | `TraceModel.criticalPath()` picks the trace-ending root; `WaterfallEngine` guards `setView(NaN)` and clamps `timeline` within narrow viewports. |
| **CE-TS-19** | **FIXED** | `ComparisonEngine.kind()` treats non-finite deltas as `"same"` and keeps `span` finite & positive. |
| **CE-TS-20** | **FIXED** | `serviceGraph()` adds fallback entry nodes for intra-service cycles (eliminating dangling edges) and keeps `seconds` finite on `NaN` timestamps. |
| **CE-TS-21** | **FIXED** | `ServiceMapEngine.layout()` caps box width `w` to `floor(across / cols)` so adjacent columns never overlap. |
| **CE-TS-22** | **FIXED** | `profileFromStacks` skips non-finite values, `profileFromTree` guards overflow `self = 0`, and `profileFromFoldedAsync` clamps `linesPerSlice >= 1`. |
| **CE-TS-23** | **FIXED** | `diffColor()` clamps out-of-range/NaN ratios, `FlameEngine.layout()` tracks `maxDepth` over `above` frames, and `moveCursor("child")` scans all children for `value > 0`. |
| **CE-TS-24** | **FIXED** | `ChartSync.reset()` honors `zoom: false`, `_setCursor` deduplicates `NaN` via `Object.is`, `_setRange` validates finite `x0 < x1`, and `ChartController.toImage()` rejects invalid `scale` with `RangeError`. |

---

## 5. Reproducing All Results

```sh
# Rust proofs & counterexamples (17+ tests)
cargo test

# TypeScript proofs & fixed invariant regression tests (34/34 passing)
nsh test example/invariant-counterexamples.test.ts
```
