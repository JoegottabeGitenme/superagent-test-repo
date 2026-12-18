// Which critical changes of a pull request still need a thread. Shared by pi's
// GitHub sync and the merge gate's workflow, so both open the same threads:
// /review-setup copies this file and the classifier it needs (changesets.ts,
// diff.ts, risk.ts, packs.ts) to .github/pi-review/lib/. It reads git objects
// only, and the rules come from the base side, so a PR can't change them.
import { execFileSync } from "node:child_process";
import { classify } from "./changesets.ts";

export const CRITICAL_MARKER = "<!-- pi:critical -->";
export const MARKER_RE = /<!--\s*pi:critical[^>]*-->\s*/;

export interface Range {
  start: number;
  end: number;
}
export interface CriticalChange extends Range {
  path: string;
  reasons: string[];
}
// The parts of a review thread this needs (GitHub's GraphQL fields).
export interface ThreadPos {
  path: string;
  line: number | null;
  startLine?: number | null;
  originalLine?: number | null;
  originalStartLine?: number | null;
  firstBody: string;
}

export const overlaps = (a: Range, b: Range) => a.start <= b.end && b.start <= a.end;

// Lines of the head side GitHub accepts a line comment on: each diff hunk's
// new-side range, three lines of context included. path -> [[from, to]].
export function commentableRanges(unifiedDiff: string): Map<string, [number, number][]> {
  const out = new Map<string, [number, number][]>();
  let file: string | null = null;
  for (const line of unifiedDiff.split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line === "+++ /dev/null" ? null : line.slice(4).replace(/^b\//, "");
      if (file && !out.has(file)) out.set(file, []);
    } else if (file && line.startsWith("@@")) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(line);
      if (!m) continue;
      const from = Number(m[1]);
      const n = m[2] === undefined ? 1 : Number(m[2]);
      if (n > 0) out.get(file)!.push([from, from + n - 1]);
    }
  }
  return out;
}

// Fit a range into one commentable block. null: no line of it is in the diff.
export function fitRange(blocks: [number, number][] | undefined, start: number, end: number): Range | null {
  for (const [a, b] of blocks ?? []) {
    if (end < a || start > b) continue;
    return { start: Math.max(start, a), end: Math.min(end, b) };
  }
  return null;
}

// The PR's critical hunks, in head line numbers, with the rules read from base.
export function criticalChanges(repo: string, base: string, head: string): CriticalChange[] {
  const out: CriticalChange[] = [];
  for (const u of classify(repo, base, head).units) {
    if (u.tier !== "critical" || !u.hunk) continue;
    const s = u.hunk.newStart + 1;
    const added = u.hunk.newLines.length;
    // a pure deletion is anchored on the line before it
    out.push({ path: u.path, start: added ? s : Math.max(1, s - 1), end: added ? s + added - 1 : Math.max(1, s - 1), reasons: u.reasons });
  }
  return out;
}

// A critical change is covered by a thread that carries the critical marker on
// lines it overlaps. An outdated thread (a push moved its lines) still covers
// the change its original lines overlap: one thread per change, not per push.
// A plain comment does not cover it: the gate only counts marked threads.
export function isCovered(c: CriticalChange, threads: ThreadPos[]): boolean {
  return threads.some((t) => {
    if (t.path !== c.path || !MARKER_RE.test(t.firstBody)) return false;
    if (t.line != null) return overlaps(c, { start: t.startLine ?? t.line, end: t.line });
    return t.originalLine != null && overlaps(c, { start: t.originalStartLine ?? t.originalLine, end: t.originalLine });
  });
}

export function seedQuestion(c: CriticalChange, note?: string): string {
  return `**Critical change** (${c.reasons.join(", ")}). A person must resolve this thread before merge.` + (note ? `\n\nAuthor's note: ${note}` : "");
}

// Every critical change of base..head without a marked thread, fitted to lines
// GitHub accepts a comment on. Changes outside the diff's lines are skipped.
export function toSeed(repo: string, base: string, head: string, threads: ThreadPos[]): CriticalChange[] {
  const diff = execFileSync("git", ["diff", "--unified=3", "--no-color", "--no-renames", base, head], { cwd: repo, encoding: "utf8", maxBuffer: 256 << 20 });
  const blocks = commentableRanges(diff);
  const out: CriticalChange[] = [];
  for (const c of criticalChanges(repo, base, head)) {
    if (isCovered(c, threads)) continue;
    const fit = fitRange(blocks.get(c.path), c.start, c.end);
    if (fit) out.push({ ...c, ...fit });
  }
  return out;
}
