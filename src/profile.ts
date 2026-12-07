/** Profile call trees: folded-stack/tree builders, diff, sandwich, top functions, search. Pure TS. */

export interface ProfileNode {
  name: string; value: number; self: number; children: ProfileNode[]; parent: ProfileNode | null; depth: number;
  baseline?: number; baselineSelf?: number;
}
export interface ProfileTreeInput { name: string; value?: number; children?: ProfileTreeInput[]; }
export interface FunctionTotal { name: string; self: number; total: number; }

const SCAN = 4;
const KIDS_DICT = Symbol();
const SORT_SYM = Symbol.for("nsh.profile.sort");
const SORT_GEN = Symbol.for("nsh.profile.gen");
type InternalNode = ProfileNode & { [KIDS_DICT]?: Record<string, ProfileNode>; [SORT_SYM]?: "value" | "name"; [SORT_GEN]?: number };

let sortGen = 0;

function node(name: string, parent: ProfileNode | null): ProfileNode {
  return { name, value: 0, self: 0, children: [], parent, depth: parent ? parent.depth + 1 : 0 };
}

function childOf(at: ProfileNode, name: string): ProfileNode {
  const kids = at.children, n = kids.length;
  if (n <= SCAN) {
    for (let i = 0; i < n; i++) if (kids[i].name === name) return kids[i];
    const c = node(name, at);
    kids.push(c);
    if (n === SCAN) {
      const d: Record<string, ProfileNode> = Object.create(null);
      for (let i = 0; i <= SCAN; i++) d[kids[i].name] = kids[i];
      (at as InternalNode)[KIDS_DICT] = d;
    }
    return c;
  }
  const d = (at as InternalNode)[KIDS_DICT]!;
  let c = d[name];
  if (!c) { c = node(name, at); kids.push(c); d[name] = c; }
  return c;
}

export function diffProfiles(before: ProfileNode, after: ProfileNode): ProfileNode {
  const make = (a: ProfileNode | undefined, b: ProfileNode | undefined, parent: ProfileNode | null): ProfileNode => ({
    name: (a ?? b)!.name, value: a?.value ?? 0, self: a?.self ?? 0, children: [], parent,
    depth: parent ? parent.depth + 1 : 0, baseline: b?.value ?? 0, baselineSelf: b?.self ?? 0,
  });
  const root = make(after, before, null);
  const stA: (ProfileNode | undefined)[] = [after], stB: (ProfileNode | undefined)[] = [before], stN: ProfileNode[] = [root];
  while (stN.length) {
    const a = stA.pop(), b = stB.pop(), n = stN.pop()!;
    const aKids = a?.children, bKidsArr = b?.children, na = aKids ? aKids.length : 0, nb = bKidsArr ? bKidsArr.length : 0;
    if (!na && !nb) continue;
    if (!nb) { for (let i = 0; i < na; i++) { const c = aKids![i], ch = make(c, undefined, n); n.children.push(ch); stA.push(c); stB.push(undefined); stN.push(ch); } continue; }
    if (!na) { for (let i = 0; i < nb; i++) { const c = bKidsArr![i], ch = make(undefined, c, n); n.children.push(ch); stA.push(undefined); stB.push(c); stN.push(ch); } continue; }
    const bKids = new Map<string, { list: ProfileNode[]; next: number }>();
    for (let i = 0; i < nb; i++) {
      const c = bKidsArr![i]; let e = bKids.get(c.name);
      if (!e) bKids.set(c.name, (e = { list: [], next: 0 }));
      e.list.push(c);
    }
    for (let i = 0; i < na; i++) {
      const c = aKids![i], e = bKids.get(c.name), bc = e && e.next < e.list.length ? e.list[e.next++] : undefined;
      const ch = make(c, bc, n); n.children.push(ch); stA.push(c); stB.push(bc); stN.push(ch);
    }
    for (const e of bKids.values()) {
      for (let i = e.next; i < e.list.length; i++) {
        const bc = e.list[i], ch = make(undefined, bc, n); n.children.push(ch); stA.push(undefined); stB.push(bc); stN.push(ch);
      }
    }
  }
  sortProfile(root, "value");
  return root;
}

export function diffRatio(n: ProfileNode, root: ProfileNode): number {
  if (n.baseline === undefined || root.baseline === undefined) return 0;
  const a = root.value > 0 ? n.value / root.value : 0, b = root.baseline > 0 ? n.baseline / root.baseline : 0;
  const m = a > b ? a : b;
  return m > 0 ? (a - b) / m : 0;
}

export function sandwichProfile(root: ProfileNode, name: string): { callers: ProfileNode; callees: ProfileNode } | null {
  const outer: ProfileNode[] = [], st = [root];
  while (st.length) {
    const n = st.pop()!;
    if (n.parent && n.name === name) outer.push(n);
    else for (let i = 0; i < n.children.length; i++) st.push(n.children[i]);
  }
  if (!outer.length) return null;
  const callers = node(name, null), callees = node(name, null), mFrom: ProfileNode[] = [], mInto: ProfileNode[] = [];
  for (let i = 0; i < outer.length; i++) {
    const n = outer[i];
    callers.value += n.value; callers.self += n.value;
    let at = callers;
    for (let p = n.parent; p && p.parent; p = p.parent) {
      at.self -= n.value; at = childOf(at, p.name); at.value += n.value; at.self += n.value;
    }
    mFrom.push(n); mInto.push(callees);
    while (mFrom.length) {
      const from = mFrom.pop()!, into = mInto.pop()!;
      into.value += from.value; into.self += from.self;
      for (let k = 0; k < from.children.length; k++) { const c = from.children[k]; mFrom.push(c); mInto.push(childOf(into, c.name)); }
    }
  }
  sortProfile(callers, "value"); sortProfile(callees, "value");
  return { callers, callees };
}

export function profileFromStacks(stacks: Iterable<{ frames: readonly string[]; value?: number }>, rootName = "all"): ProfileNode {
  const root = node(rootName, null);
  for (const { frames, value = 1 } of stacks) {
    if (!(value > 0) || !Number.isFinite(value)) continue;
    root.value += value;
    let at = root;
    for (let i = 0; i < frames.length; i++) { at = childOf(at, frames[i]); at.value += value; }
    at.self += value;
  }
  sortProfile(root, "value");
  return root;
}

function parseFoldedSlice(text: string, pos: number, lines: number, root: ProfileNode): number {
  const n = text.length;
  for (let k = 0; k < lines && pos < n; k++) {
    let end = text.indexOf("\n", pos);
    if (end < 0) end = n;
    let a = pos, b = end;
    pos = end + 1;
    while (a < b && text.charCodeAt(a) <= 32) a++;
    while (b > a && text.charCodeAt(b - 1) <= 32) b--;
    if (a === b || text.charCodeAt(a) === 35) continue;
    let valStart = b;
    while (valStart > a && text.charCodeAt(valStart - 1) > 32) valStart--;
    if (valStart <= a) continue;
    let stackEnd = valStart;
    while (stackEnd > a && text.charCodeAt(stackEnd - 1) <= 32) stackEnd--;
    if (stackEnd <= a) continue;
    let value = 0;
    for (let i = valStart; i < b; i++) {
      const ch = text.charCodeAt(i) - 48;
      if (ch < 0 || ch > 9) { value = Number(text.slice(valStart, b)); break; }
      value = value * 10 + ch;
    }
    if (!(value > 0) || !Number.isFinite(value)) continue;
    root.value += value;
    let at = root, f = a;
    while (f < stackEnd) {
      let semi = text.indexOf(";", f);
      if (semi < 0 || semi > stackEnd) semi = stackEnd;
      if (semi > f) {
        const fn = text.slice(f, semi), kids = at.children, kn = kids.length;
        let next: ProfileNode | undefined;
        if (kn <= SCAN) {
          for (let i = 0; i < kn; i++) if (kids[i].name === fn) { next = kids[i]; break; }
          if (!next) {
            next = { name: fn, value: 0, self: 0, children: [], parent: at, depth: at.depth + 1 };
            kids.push(next);
            if (kn === SCAN) {
              const d: Record<string, ProfileNode> = Object.create(null);
              for (let i = 0; i <= SCAN; i++) d[kids[i].name] = kids[i];
              (at as InternalNode)[KIDS_DICT] = d;
            }
          }
        } else {
          const d = (at as InternalNode)[KIDS_DICT]!;
          next = d[fn];
          if (!next) { next = { name: fn, value: 0, self: 0, children: [], parent: at, depth: at.depth + 1 }; kids.push(next); d[fn] = next; }
        }
        at = next; at.value += value;
      }
      f = semi + 1;
    }
    at.self += value;
  }
  return pos;
}

export function profileFromFolded(text: string, rootName = "all"): ProfileNode {
  const root = node(rootName, null);
  parseFoldedSlice(text, 0, Infinity, root);
  sortProfile(root, "value");
  return root;
}

export async function profileFromFoldedAsync(
  text: string,
  options: { rootName?: string; linesPerSlice?: number; yieldTo?: () => Promise<unknown>; onProgress?: (done: number) => void; signal?: AbortSignal } = {},
): Promise<ProfileNode> {
  const checkAbort = () => { if (options.signal?.aborted) throw options.signal.reason ?? new Error("Aborted"); };
  checkAbort();
  const root = node(options.rootName ?? "all", null), pause = options.yieldTo ?? (() => new Promise((r) => setTimeout(r, 0)));
  const raw = options.linesPerSlice ?? 2000;
  const slice = raw === Infinity ? Infinity : Math.max(1, Math.floor(Number.isFinite(raw) ? raw : 2000));
  const n = text.length;
  let pos = 0;
  while (pos < n) {
    checkAbort();
    pos = parseFoldedSlice(text, pos, slice, root);
    options.onProgress?.(pos >= n ? 1 : Math.min(1, pos / n));
    if (pos < n) { await pause(); checkAbort(); }
  }
  sortProfile(root, "value");
  return root;
}

export function profileFromTree(tree: ProfileTreeInput): ProfileNode {
  const root = node(tree.name, null);
  const stIn: ProfileTreeInput[] = [tree], stOut: ProfileNode[] = [root], stExp: number[] = [0];
  while (stIn.length) {
    const idx = stIn.length - 1;
    if (!stExp[idx]) {
      stExp[idx] = 1;
      const kids = stIn[idx].children;
      if (kids && kids.length) {
        const parent = stOut[idx];
        for (let i = 0; i < kids.length; i++) parent.children.push(node(kids[i].name, parent));
        for (let i = kids.length - 1; i >= 0; i--) { stIn.push(kids[i]); stOut.push(parent.children[i]); stExp.push(0); }
        continue;
      }
    }
    const inp = stIn.pop()!, out = stOut.pop()!; stExp.pop();
    let sum = 0;
    for (let i = 0; i < out.children.length; i++) sum += out.children[i].value;
    const raw = inp.value, valid = raw !== undefined && Number.isFinite(raw) && raw >= 0 ? raw : sum;
    out.value = Math.max(valid, sum);
    out.self = out.value > sum ? out.value - sum : 0;
  }
  sortProfile(root, "value");
  return root;
}

export function normalizeProfile(input: ProfileNode | string | ProfileTreeInput | { toTree(): ProfileNode }): ProfileNode;
export function normalizeProfile(input: ProfileNode | string | ProfileTreeInput | { toTree(): ProfileNode } | null | undefined): ProfileNode | null;
export function normalizeProfile(input: ProfileNode | string | ProfileTreeInput | { toTree(): ProfileNode } | null | undefined): ProfileNode | null {
  if (input == null) return null;
  if (typeof input === "string") return profileFromFolded(input);
  if ("toTree" in input && typeof input.toTree === "function") return input.toTree();
  if ("self" in input && input.self !== undefined && "depth" in input && input.depth !== undefined) return input as ProfileNode;
  return profileFromTree(input as ProfileTreeInput);
}

export function sortProfile(root: ProfileNode, by: "value" | "name") {
  (root as InternalNode)[SORT_SYM] = by;
  (root as InternalNode)[SORT_GEN] = ++sortGen;
  const cmp = by === "value"
    ? (a: ProfileNode, b: ProfileNode) => b.value - a.value || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    : (a: ProfileNode, b: ProfileNode) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const stack = [root];
  while (stack.length) {
    const n = stack.pop()!, kids = n.children, len = kids.length;
    if (len > SCAN) delete (n as InternalNode)[KIDS_DICT];
    if (len > 1) kids.sort(cmp);
    for (let i = 0; i < len; i++) if (kids[i].children.length) stack.push(kids[i]);
  }
}

export function ancestry(n: ProfileNode): ProfileNode[] {
  const out: ProfileNode[] = [];
  for (let p: ProfileNode | null = n; p; p = p.parent) out.push(p);
  return out.reverse();
}

export function topFunctions(root: ProfileNode, limit = Infinity): FunctionTotal[] {
  const map = new Map<string, FunctionTotal>(), onStack = new Map<string, number>();
  const stN: ProfileNode[] = [root], stI: number[] = [0];
  while (stN.length) {
    const top = stN.length - 1, n = stN[top], next = stI[top];
    if (next === 0 && n.parent) {
      let f = map.get(n.name);
      if (!f) map.set(n.name, (f = { name: n.name, self: 0, total: 0 }));
      f.self += n.self;
      const d = onStack.get(n.name) ?? 0;
      if (d === 0) f.total += n.value;
      onStack.set(n.name, d + 1);
    }
    if (next < n.children.length) { stI[top] = next + 1; stN.push(n.children[next]); stI.push(0); }
    else { stN.pop(); stI.pop(); if (n.parent) onStack.set(n.name, onStack.get(n.name)! - 1); }
  }
  return [...map.values()].sort((a, b) => b.self - a.self || b.total - a.total).slice(0, limit);
}

export function matchedValue(root: ProfileNode, text: string): number {
  const needle = text.trim().toLowerCase();
  if (!needle) return 0;
  let sum = 0;
  const stack = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.parent && n.name.toLowerCase().indexOf(needle) >= 0) sum += n.value;
    else for (let i = 0; i < n.children.length; i++) stack.push(n.children[i]);
  }
  return sum;
}
