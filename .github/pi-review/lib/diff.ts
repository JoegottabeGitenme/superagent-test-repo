// Minimal line diff: trims common prefix/suffix, then LCS on the middle.
// Good enough for a POC; swap for Myers/patience diff in a real build.

export interface Hunk {
  oldStart: number; // 0-based line in "before"
  oldLines: string[];
  newStart: number; // 0-based line in "after"
  newLines: string[];
}

export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

const MAX_CELLS = 4_000_000;

export function diffLines(beforeText: string, afterText: string): Hunk[] {
  const a = splitLines(beforeText);
  const b = splitLines(afterText);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (
    suf < a.length - pre &&
    suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]
  )
    suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);
  if (am.length === 0 && bm.length === 0) return [];
  if (am.length * bm.length > MAX_CELLS || am.length === 0 || bm.length === 0) {
    return [{ oldStart: pre, oldLines: am, newStart: pre, newLines: bm }];
  }

  // LCS table
  const n = am.length;
  const m = bm.length;
  const dp: Uint32Array[] = [];
  for (let i = 0; i <= n; i++) dp.push(new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = am[i] === bm[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  let cur: Hunk | null = null;
  const flush = () => {
    if (cur) hunks.push(cur);
    cur = null;
  };
  while (i < n || j < m) {
    if (i < n && j < m && am[i] === bm[j]) {
      flush();
      i++;
      j++;
    } else if (j < m && (i === n || dp[i][j + 1] >= dp[i + 1][j])) {
      cur ??= { oldStart: pre + i, oldLines: [], newStart: pre + j, newLines: [] };
      cur.newLines.push(bm[j++]);
    } else {
      cur ??= { oldStart: pre + i, oldLines: [], newStart: pre + j, newLines: [] };
      cur.oldLines.push(am[i++]);
    }
  }
  flush();
  return hunks;
}
