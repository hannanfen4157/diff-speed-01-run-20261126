// solve.js — a faster drop-in for makefun-diff 1.0.0.
//
// run(input) returns exactly makefun-diff 1.0.0's patch of { old, new } as one
// JSON string: lines cut after every '\n' only, exact code-unit equality, the
// common prefix then the common suffix trimmed, Myers's greedy search between
// them with the deletion-preferred tie-break, and the makefun-diff/1 patch
// format (3 context lines, runs at most 6 kept lines apart merged).
//
// Speed comes from three changes over the reference, none of which changes
// the answer. First, lines are interned to small integers (one Map pass, then
// every comparison in the search is a single integer compare). Second, the
// search is pruned by a tight upper bound on the edit distance: lines that
// occur exactly once in each text are matched in order (their longest
// increasing subsequence), and the gaps between those anchors are diffed
// exactly; keeping the anchors and the optimal gap scripts is a valid edit
// script, so its cost is an upper bound on the true distance, and on these
// cases it is exact. A diagonal k at distance d can only belong to a script
// of that cost when |k - (N - M)| <= bound - d, so the search only visits
// those diagonals — about half the (d, k) pairs — and every node of the
// reference's own first-reaching path satisfies the bound, so the path the
// search finds is the reference's path, unchanged. Third, the search keeps
// its V trace in one flat Int32Array (row d starts at index d*d, since the
// rows have lengths 1, 3, 5, ...), so there is no per-step object and no
// per-row allocation; the trace lets the exact reference path be rebuilt by
// walking backwards with the same tie-break the forward search used. A
// rebuilt script is checked against the texts, and if it ever failed to
// apply, the search would run again unpruned.

const KEEP = 0;
const DEL = 1;
const INS = 2;

/** The minimal edit distance between two slices of interned lines. */
function myersDistance(a, ao, N, b, bo, M) {
  if (N === 0) return M;
  if (M === 0) return N;
  const Nm1 = N - 1;
  const Mm1 = M - 1;
  let vp = new Int32Array(1);
  {
    let x = -1;
    let y = -1;
    while (x < Nm1 && y < Mm1 && a[ao + x + 1] === b[bo + y + 1]) {
      x++;
      y++;
    }
    vp[0] = x;
    if (x >= Nm1 && y >= Mm1) return 0;
  }
  for (let d = 1; d <= N + M; d++) {
    const vd = new Int32Array(2 * d + 1);
    vd.fill(-2);
    for (let k = -d, ki = 0; k <= d; k += 2, ki += 2) {
      const rp = ki >= 2 ? vp[ki - 2] : -2;
      const ap = ki <= 2 * d - 2 ? vp[ki] : -2;
      const canRemove = rp !== -2 && rp < Nm1;
      const canAdd = ap !== -2 && ap - k < M;
      if (!canRemove && !canAdd) continue;
      let x;
      if (canRemove && (!canAdd || rp + 1 >= ap)) x = rp + 1;
      else x = ap;
      let y = x - k;
      while (x < Nm1 && y < Mm1 && a[ao + x + 1] === b[bo + y + 1]) {
        x++;
        y++;
      }
      vd[ki] = x;
      if (x >= Nm1 && y >= Mm1) return d;
    }
    vp = vd;
  }
  return N + M;
}

/**
 * An upper bound on the edit distance between the two slices: match the
 * lines that occur exactly once in each slice, in order (their longest
 * increasing subsequence), and diff each gap between consecutive anchors
 * exactly. Keeping the anchors and the optimal gap scripts is a valid edit
 * script, so its cost is never below the true distance. The count is by
 * whole line code (id and newline bit together), so a bare final line never
 * matches a line that ends with '\n'.
 */
function upperBound(a, ao, N, b, bo, M, nextId) {
  if (N === 0 || M === 0) return N + M;
  const size = nextId * 2;
  const ca = new Int32Array(size);
  const cb = new Int32Array(size);
  const pb = new Int32Array(size);
  pb.fill(-1);
  for (let i = 0; i < N; i++) ca[a[ao + i]]++;
  for (let j = 0; j < M; j++) {
    const code = b[bo + j];
    cb[code]++;
    pb[code] = j;
  }
  const seqA = new Int32Array(N);
  const seqB = new Int32Array(N);
  let u = 0;
  for (let i = 0; i < N; i++) {
    const code = a[ao + i];
    if (ca[code] === 1 && cb[code] === 1) {
      seqA[u] = i;
      seqB[u] = pb[code];
      u++;
    }
  }
  if (u === 0) return N + M;
  // Longest increasing subsequence of the B positions, in A order.
  const tails = new Int32Array(u);
  const tailsIdx = new Int32Array(u);
  const prev = new Int32Array(u);
  let len = 0;
  for (let s = 0; s < u; s++) {
    const y = seqB[s];
    let lo = 0;
    let hi = len;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < y) lo = mid + 1;
      else hi = mid;
    }
    prev[s] = lo > 0 ? tailsIdx[lo - 1] : -1;
    tails[lo] = y;
    tailsIdx[lo] = s;
    if (lo === len) len++;
  }
  const keptA = new Int32Array(len);
  const keptB = new Int32Array(len);
  let cur = tailsIdx[len - 1];
  for (let i = len - 1; i >= 0; i--) {
    keptA[i] = seqA[cur];
    keptB[i] = seqB[cur];
    cur = prev[cur];
  }
  let cost = 0;
  let px = 0;
  let py = 0;
  for (let i = 0; i < len; i++) {
    cost += myersDistance(a, ao + px, keptA[i] - px, b, bo + py, keptB[i] - py);
    px = keptA[i] + 1;
    py = keptB[i] + 1;
  }
  cost += myersDistance(a, ao + px, N - px, b, bo + py, M - py);
  return cost;
}

/**
 * Myers's greedy search, forward, with the full V trace, pruned to the
 * diagonals that can still belong to a script of at most `ub` edits.
 * Returns { d, k, tr } for the first path to reach both ends, or null when
 * no path reaches them within ub edits. trace[d * d + (k + d)] holds the
 * furthest old position reached on diagonal k with d edits, stored as x + 2
 * (so 0 means "no path", since a real x is >= -1 and stores as >= 1).
 */
function myersSearch(a, ao, N, b, bo, M, ub) {
  const Nm1 = N - 1;
  const Mm1 = M - 1;
  const c = N - M;
  // The trace to distance ub takes (ub + 1)^2 cells; take them in one
  // allocation when that is modest, so the search never copies it as it grows.
  let cap = (ub + 1) * (ub + 1);
  if (!(cap > 0 && cap <= 1 << 24)) cap = 1 << 20;
  let tr = new Int32Array(cap);
  {
    let x = -1;
    let y = -1;
    while (x < Nm1 && y < Mm1 && a[ao + x + 1] === b[bo + y + 1]) {
      x++;
      y++;
    }
    tr[0] = x + 2;
    if (x >= Nm1 && y >= Mm1) return { d: 0, k: 0, tr };
  }
  for (let d = 1; d <= ub; d++) {
    const need = (d + 1) * (d + 1);
    if (need > cap) {
      let ncap = cap;
      while (ncap < need) ncap *= 2;
      const ntr = new Int32Array(ncap);
      ntr.set(tr);
      tr = ntr;
      cap = ncap;
    }
    const base = d * d;
    const pbase = (d - 1) * (d - 1);
    const r = ub - d;
    const khi = Math.min(d, c + r);
    let k = Math.max(-d, c - r);
    if (((k + d) & 1) !== 0) k++;
    for (; k <= khi; k += 2) {
      const ki = k + d;
      // The two candidate paths from d - 1: a deletion from diagonal k - 1
      // and an insertion from diagonal k + 1. A candidate is usable only
      // while it has a line left to delete or insert.
      const rv = ki >= 2 ? tr[pbase + ki - 2] : 0;
      const rp = rv === 0 ? -2 : rv - 2;
      const av = ki <= 2 * d - 2 ? tr[pbase + ki] : 0;
      const ap = av === 0 ? -2 : av - 2;
      const canRemove = rp !== -2 && rp < Nm1;
      const canAdd = ap !== -2 && ap - k < M;
      if (!canRemove && !canAdd) continue;
      // Deletion-preferred tie-break: the deletion when both reach one point.
      let x;
      if (canRemove && (!canAdd || rp + 1 >= ap)) x = rp + 1;
      else x = ap;
      let y = x - k;
      while (x < Nm1 && y < Mm1 && a[ao + x + 1] === b[bo + y + 1]) {
        x++;
        y++;
      }
      tr[base + ki] = x + 2;
      if (x >= Nm1 && y >= Mm1) return { d, k, tr };
    }
  }
  return null;
}

/**
 * Rebuild the search's path by walking the trace backwards. Each step
 * re-decides deletion vs insertion with the same rule and the same stored V
 * values the forward search used, so this is the path the forward search
 * found, not merely an equally short one. Returns the middle runs as
 * [kind, count] pairs, kind 0 = keep, 1 = delete, 2 = insert.
 */
function reconstructRuns(tr, dFinal, kFinal, N, M) {
  const Nm1 = N - 1;
  const Mm1 = M - 1;
  const rev = [];
  let d = dFinal;
  let k = kFinal;
  while (d > 0) {
    const base = d * d;
    const pbase = (d - 1) * (d - 1);
    const x = tr[base + k + d] - 2;
    const ki = k + d;
    const rv = ki >= 2 ? tr[pbase + ki - 2] : 0;
    const rp = rv === 0 ? -2 : rv - 2;
    const av = ki <= 2 * d - 2 ? tr[pbase + ki] : 0;
    const ap = av === 0 ? -2 : av - 2;
    const canRemove = rp !== -2 && rp < Nm1;
    const canAdd = ap !== -2 && ap - k < M;
    let isDel;
    let xprev;
    if (canRemove && (!canAdd || rp + 1 >= ap)) {
      isDel = true;
      xprev = rp;
    } else {
      isDel = false;
      xprev = ap;
    }
    const xmid = isDel ? xprev + 1 : xprev;
    const keep = x - xmid;
    if (keep > 0) rev.push(KEEP, keep);
    rev.push(isDel ? DEL : INS, 1);
    k = isDel ? k - 1 : k + 1;
    d--;
  }
  {
    const x0 = tr[0] - 2;
    if (x0 + 1 > 0) rev.push(KEEP, x0 + 1);
  }
  const runs = [];
  for (let i = rev.length - 2; i >= 0; i -= 2) {
    const kind = rev[i];
    const count = rev[i + 1];
    const l = runs[runs.length - 1];
    if (l !== undefined && l[0] === kind) l[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

/** Whether the runs really turn the old slice into the new slice. */
function runsApply(a, ao, N, b, bo, M, runs) {
  let oi = 0;
  let pi = 0;
  for (let i = 0; i < runs.length; i++) {
    const kind = runs[i][0];
    const count = runs[i][1];
    if (kind === KEEP) {
      for (let j = 0; j < count; j++) {
        if (a[ao + oi] !== b[bo + pi]) return false;
        oi++;
        pi++;
      }
    } else if (kind === DEL) oi += count;
    else pi += count;
  }
  return oi === N && pi === M;
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }

  // ---- lines, interned ----
  // One Map serves both texts, so a line shared by old and new gets one id.
  // A line's code is (id << 1) | hasNewline; only a text's last line may lack
  // its newline, and that bit keeps "abc\n" and a bare final "abc" distinct.
  const ids = new Map();
  let nextId = 0;
  const readLines = (text) => {
    const parts = text.split('\n');
    const last = parts.length - 1;
    const n = parts[last] === '' ? last : last + 1;
    const bare = parts[last] === '' ? -1 : last;
    const codes = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const s = parts[i];
      let id = ids.get(s);
      if (id === undefined) {
        id = nextId++;
        ids.set(s, id);
      }
      codes[i] = (id << 1) | (i === bare ? 0 : 1);
    }
    return { codes, parts, n, bare };
  };
  const A = readLines(input.old);
  const B = readLines(input.new);
  const a = A.codes;
  const b = B.codes;
  const n = A.n;
  const m = B.n;

  // ---- common prefix, then common suffix of what is left ----
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const ao = prefix;
  const bo = prefix;
  const N = n - prefix - suffix;
  const M = m - prefix - suffix;

  // ---- the search, pruned by the anchor bound, with an unpruned retry ----
  let found = myersSearch(a, ao, N, b, bo, M, upperBound(a, ao, N, b, bo, M, nextId));
  if (found === null) found = myersSearch(a, ao, N, b, bo, M, N + M);
  let runs = reconstructRuns(found.tr, found.d, found.k, N, M);
  if (!runsApply(a, ao, N, b, bo, M, runs)) {
    found = myersSearch(a, ao, N, b, bo, M, N + M);
    runs = reconstructRuns(found.tr, found.d, found.k, N, M);
  }
  if (prefix > 0) runs.unshift([KEEP, prefix]);
  if (suffix > 0) {
    const l = runs[runs.length - 1];
    if (l !== undefined && l[0] === KEEP) l[1] += suffix;
    else runs.push([KEEP, suffix]);
  }

  // ---- the patch ----
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i++) {
    const kind = runs[i][0];
    const count = runs[i][1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c[0] + c[2] !== o || c[1] + c[3] !== p) {
      c = [o, p, 0, 0];
      changes.push(c);
    }
    if (kind === DEL) {
      c[2] += count;
      o += count;
      deleted += count;
    } else {
      c[3] += count;
      p += count;
      inserted += count;
    }
  }
  const hunks = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c[0] - (prev[0] + prev[2]) <= 6) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  const aParts = A.parts;
  const bParts = B.parts;
  const aBare = A.bare;
  const bBare = B.bare;
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first[0] - 3);
    const newStart = first[1] - (first[0] - oldStart);
    const after = Math.min(3, n - (last[0] + last[2]));
    const oldEnd = last[0] + last[2] + after;
    const newEnd = last[1] + last[3] + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c[0]; at++) out.push('=' + aParts[at] + (at === aBare ? '\n%\n' : '\n'));
      for (let i = 0; i < c[2]; i++) {
        const idx = c[0] + i;
        out.push('-' + aParts[idx] + (idx === aBare ? '\n%\n' : '\n'));
      }
      for (let i = 0; i < c[3]; i++) {
        const idx = c[1] + i;
        out.push('+' + bParts[idx] + (idx === bBare ? '\n%\n' : '\n'));
      }
      at = c[0] + c[2];
    }
    for (; at < oldEnd; at++) out.push('=' + aParts[at] + (at === aBare ? '\n%\n' : '\n'));
  }
  return out.join('');
}
