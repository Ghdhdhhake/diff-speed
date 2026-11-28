// A fast, exact drop-in for makefun-diff 1.0.0's diffPatch.
//
// Same rule, same output, faster search. The reference builds a persistent
// path object — a linked list of components — for every cell of Myers's
// search, millions of small objects for the case sizes here, and compares
// lines as strings at every step of every snake. This version instead:
//
//   - interns every line of both texts to an integer id once, so the snake
//     comparisons are integer compares;
//   - keeps the search's furthest-x value per diagonal in flat Int32Array
//     rows, one row per edit count, with no object per cell;
//   - rebuilds the edit script by walking that trace backwards.
//
// The forward recurrence, the deletion-wins tie-break, the "no move past
// either end" rule and the no-pruning rule are the reference's, so the
// script — and the patch written from it — is identical.

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
export const CONTEXT = 3;

/** The op of a kept, a deleted and an inserted line, as the patch writes them. */
const KEEP = '=';
const DELETE = '-';
const INSERT = '+';

/** A diagonal the search has not reached. Chosen so the bounds checks do
 * double duty: UNSET + 1 and UNSET - k are both above any text length, so
 * a diagonal holding UNSET fails the "can move" check on its own. */
const UNSET = 0x7fffffff;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(parts[i] + '\n');
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/**
 * The runs of the edit script of id-arrays a into b: [{ kind, count }], in order.
 * a and b hold line ids; two lines are equal exactly when their ids are equal.
 * The search is Myers's greedy search from the reference: for d edits and each
 * diagonal k = x - y from -d to d in steps of 2, the furthest point a path of
 * d edits reaches on k is one old line past the furthest (d-1)-point on
 * diagonal k - 1 (a deletion) or one new line past the furthest (d-1)-point
 * on diagonal k + 1 (an insertion), whichever lies further into the old text,
 * and the deletion when both reach the same point; a move past the end of
 * either text is no candidate, and no edge diagonal is pruned. From that
 * point the path keeps every line equal in both texts as far as it can.
 *
 * The trace rows are kept in a module-level cache and reused across cases:
 * a case's search is tens of megabytes of rows, and allocating them fresh
 * per case is pure garbage-collector work.
 */
const traceRows = [];
function traceRow(d) {
  let row = traceRows[d];
  if (row === undefined || row.length < d + 1) {
    row = new Int32Array(d + 1);
    traceRows[d] = row;
  }
  row.fill(UNSET);
  return row;
}

function editRuns(a, b) {
  const n = a.length;
  const m = b.length;
  // traceRows[d] is the furthest old position (oldPos: last old line
  // consumed, -1 for none) reached on each diagonal k = -d, -d + 2, ..., d,
  // at index (k + d) / 2; UNSET where the diagonal was not reached.
  // d = 0: the snake from the start, diagonal 0.
  let row = traceRow(0);
  let x = -1;
  let y = -1;
  while (x + 1 < n && y + 1 < m && a[x + 1] === b[y + 1]) {
    x++;
    y++;
  }
  row[0] = x;
  let d = 0;
  let endK = 0;
  if (x + 1 < n || y + 1 < m) {
    outer: for (d = 1; d <= n + m; d++) {
      const prev = traceRows[d - 1];
      row = traceRow(d);
      // The two parents of cell i are prev[i - 1] (deletion) and prev[i]
      // (insertion); as i advances, this cell's insertion parent becomes
      // the next cell's deletion parent, so one read serves both.
      let k = -d;
      let xAdd = prev[0];
      let xRem = UNSET;
      for (let i = 0; i <= d; i++, k += 2) {
        // UNSET fails both checks on its own (see UNSET), so no separate
        // "was this diagonal reached" test is needed.
        const canRemove = xRem + 1 < n;
        const canAdd = xAdd - k < m;
        const nextXAdd = i + 1 < d ? prev[i + 1] : UNSET;
        if (canRemove || canAdd) {
          // Deletion when it reaches further into the old text, and on a tie.
          let xx;
          if (canRemove && (!canAdd || xRem + 1 >= xAdd)) xx = xRem + 1;
          else xx = xAdd;
          let yy = xx - k;
          while (xx + 1 < n && yy + 1 < m && a[xx + 1] === b[yy + 1]) {
            xx++;
            yy++;
          }
          row[i] = xx;
          if (xx + 1 >= n && yy + 1 >= m) {
            endK = k;
            break outer;
          }
        }
        xRem = xAdd;
        xAdd = nextXAdd;
      }
    }
    if (d > n + m) throw new Error('makefun-diff: the search ended without reaching both ends');
  }

  // Walk the trace backwards from the end point (n - 1, m - 1) on diagonal
  // endK, re-deriving each step's parent with the same rule the forward
  // pass used. Each step is one edit preceded by the snake that followed
  // it; the snake's length is the gap between the end point and the point
  // right after the edit, so no line is compared again here.
  const rev = [];
  x = n - 1;
  y = m - 1;
  let k = endK;
  for (; d >= 1; d--) {
    const prev = traceRows[d - 1];
    const i = (k + d) >> 1;
    const xRem = i > 0 ? prev[i - 1] : UNSET;
    const xAdd = i < d ? prev[i] : UNSET;
    const canRemove = xRem !== UNSET && xRem + 1 < n;
    const canAdd = xAdd !== UNSET && xAdd - k < m;
    let kind;
    let px;
    let py;
    if (canRemove && (!canAdd || xRem + 1 >= xAdd)) {
      kind = DELETE;
      px = xRem;
      py = xRem - (k - 1);
      const snake = x - (xRem + 1);
      if (snake > 0) rev.push({ kind: KEEP, count: snake });
    } else {
      kind = INSERT;
      px = xAdd;
      py = xAdd - (k + 1);
      const snake = x - xAdd;
      if (snake > 0) rev.push({ kind: KEEP, count: snake });
    }
    rev.push({ kind, count: 1 });
    x = px;
    y = py;
    k = x - y;
  }
  // The snake from the start.
  if (x + 1 > 0) rev.push({ kind: KEEP, count: x + 1 });
  // Reverse, merging runs of one kind (consecutive edits of the same kind
  // with no kept line between them are one run).
  const runs = [];
  for (let j = rev.length - 1; j >= 0; j--) {
    const r = rev[j];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** make.fun's own patch of input.old into input.new. */
export function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;
  // Intern both texts' lines in one table: equal lines share an id.
  const ids = new Map();
  let nextId = 0;
  const aIds = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const line = a[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = nextId++;
      ids.set(line, id);
    }
    aIds[i] = id;
  }
  const bIds = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    const line = b[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = nextId++;
      ids.set(line, id);
    }
    bIds[i] = id;
  }
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(aIds.slice(prefix, n - suffix), bIds.slice(prefix, m - suffix)));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.at(-1);
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.at(-1);
    const prev = h?.at(-1);
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h.at(-1);
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, a[at]));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  return diffPatch(input);
}
