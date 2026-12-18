// Tiered changesets: rewrite the unpushed commits on the current branch into
// at most three commits, cosmetic, then logic, then critical, so commit
// boundaries match review priority (design doc, "Tiered changesets").
//
// Deterministic: every hunk between the base and the branch tip is classified
// with the base branch's .review-risk.toml, and each commit adds one tier's
// hunks. Nothing here asks the agent; the result is checked anyway:
//   - the last commit's tree is byte-identical to the original tip's tree
//   - each new commit passes the repo's test command on its own (when set and
//     when the original tip passes it); a tier whose commit fails is folded
//     into the next one up
//   - cosmetic hunks are cosmetic only by proof (whitespace-only, docs or
//     generated paths), the same rule the editor uses
// If a check fails the branch is left as it was. Built with git plumbing and a
// temporary index, so the working tree and your index are never touched.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffLines, splitLines, type Hunk } from "./diff.ts";
import { classifyHunk, parseRulesToml, rulesFromText, RULES_FILE, TIER_RANK, type Tier } from "./risk.ts";

export const TRAILER = "Review-Tier";
const TIERS: Tier[] = ["cosmetic", "logic", "critical"];
const ZERO = /^0+$/;

export interface Unit {
  path: string;
  tier: Tier;
  reasons: string[];
  hunk: Hunk | null; // null: the whole file at once (binary, or a mode-only change)
}

export interface FileChange {
  path: string;
  oldMode: string;
  newMode: string;
  oldSha: string | null; // null: file added
  newSha: string | null; // null: file deleted
  base: string;
  tip: string;
  binary: boolean;
}

export interface Group {
  tier: Tier; // the highest tier in the group
  tiers: Tier[]; // tiers folded into it
  units: Unit[];
}

export interface Result {
  ok: boolean; // the branch was (or, with dryRun, would be) rewritten
  changed: boolean;
  message: string; // what happened, for a person
  log: string[]; // step by step
  branch?: string;
  oldTip?: string;
  newTip?: string;
  groups?: { tier: Tier; tiers: Tier[]; files: string[]; hunks: number; sha?: string }[];
}

export interface Options {
  base?: string; // the last pushed commit; default: @{upstream}, else what --remote has
  remote?: string; // remote to compare with when there is no upstream
  dryRun?: boolean;
  test?: boolean; // run the test command (default true)
  timeoutMs?: number; // per test run
}

function git(repo: string, args: string[], opts: { input?: string; env?: NodeJS.ProcessEnv; buffer?: boolean } = {}): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: opts.buffer ? undefined : "utf8",
    input: opts.input,
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 256 << 20,
  }) as unknown as string;
}
// A file's text at rev:path, or "" if it doesn't exist there (or is binary).
const tryShow = (repo: string, spec: string) => {
  try {
    const b = git(repo, ["cat-file", "blob", spec], { buffer: true }) as unknown as Buffer;
    return b.includes(0) ? "" : b.toString("utf8");
  } catch {
    return "";
  }
};
const tryGit = (repo: string, args: string[]) => {
  try {
    return git(repo, args).trim();
  } catch {
    return "";
  }
};

// The commit the unpushed work sits on.
export function findBase(repo: string, opts: Options = {}): string | null {
  if (opts.base && !ZERO.test(opts.base)) return git(repo, ["rev-parse", opts.base + "^{commit}"]).trim();
  const up = tryGit(repo, ["rev-parse", "-q", "--verify", "@{upstream}"]);
  if (up) return git(repo, ["merge-base", "HEAD", up]).trim();
  const remotes = opts.remote ? [`--remotes=${opts.remote}`] : ["--remotes"];
  const unpushed = tryGit(repo, ["rev-list", "--reverse", "HEAD", "--not", ...remotes]).split("\n").filter(Boolean);
  if (!unpushed.length) return git(repo, ["rev-parse", "HEAD"]).trim();
  const parent = tryGit(repo, ["rev-parse", "-q", "--verify", unpushed[0] + "^"]);
  return parent || null; // null: nothing was ever pushed (the root commit is unpushed)
}

function changes(repo: string, base: string, tip: string): FileChange[] {
  const raw = git(repo, ["diff", "--raw", "-z", "--no-renames", "--no-abbrev", base, tip]);
  const parts = raw.split("\0").filter((x) => x !== "");
  const out: FileChange[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const [oldMode, newMode, oldSha, newSha] = parts[i].replace(/^:/, "").split(" ");
    const path = parts[i + 1];
    if (oldMode === "160000" || newMode === "160000") throw new Error(`${path} is a submodule; tiered changesets do not handle submodules`);
    const blob = (sha: string) => (ZERO.test(sha) ? null : sha);
    const read = (sha: string | null) => (sha ? (git(repo, ["cat-file", "blob", sha], { buffer: true }) as unknown as Buffer) : Buffer.alloc(0));
    const a = read(blob(oldSha)), b = read(blob(newSha));
    const binary = a.includes(0) || b.includes(0);
    out.push({ path, oldMode, newMode, oldSha: blob(oldSha), newSha: blob(newSha), base: binary ? "" : a.toString("utf8"), tip: binary ? "" : b.toString("utf8"), binary });
  }
  return out;
}

// Every hunk between base and tip, with its tier from the base branch's rules.
export function classify(repo: string, base: string, tip: string): { units: Unit[]; files: FileChange[]; testCmd: string | null } {
  let rulesText: string | null = null;
  try {
    rulesText = git(repo, ["show", `${base}:${RULES_FILE}`]);
  } catch {}
  const rules = rulesFromText(rulesText);
  const testCmd = rulesText ? (parseRulesToml(rulesText).sections.changesets?.test ?? null) : null;
  const files = changes(repo, base, tip);
  const units: Unit[] = [];
  for (const f of files) {
    if (f.binary) {
      const c = classifyHunk(f.path, { oldStart: 0, oldLines: [], newStart: 0, newLines: [] }, rules);
      units.push({ path: f.path, tier: c.tier === "cosmetic" ? "cosmetic" : maxT(c.tier, "logic"), reasons: [...c.reasons, "binary file"], hunk: null });
      continue;
    }
    const hunks = diffLines(f.base, f.tip);
    if (!hunks.length) {
      // only the mode or the final newline changed
      const c = classifyHunk(f.path, { oldStart: 0, oldLines: [], newStart: 0, newLines: [] }, rules);
      units.push({ path: f.path, tier: maxT(c.tier, "logic"), reasons: [...c.reasons, f.oldMode !== f.newMode ? "mode change" : "line ending change"], hunk: null });
      continue;
    }
    for (const h of hunks) {
      const c = classifyHunk(f.path, h, rules);
      units.push({ path: f.path, tier: c.tier, reasons: c.reasons, hunk: h });
    }
  }
  return { units, files, testCmd };
}
const maxT = (a: Tier, b: Tier): Tier => (TIER_RANK[a] >= TIER_RANK[b] ? a : b);

// The file as it is once the given hunks (and no others) are applied to base.
function applyHunks(f: FileChange, units: Unit[]): { text: string | null; whole: boolean } {
  const mine = units.filter((u) => u.path === f.path);
  const all = diffLines(f.base, f.tip).length;
  if (mine.some((u) => u.hunk === null) || (mine.length && mine.length === all)) return { text: null, whole: true }; // exactly the tip's blob
  if (!mine.length) return { text: f.base, whole: false };
  const base = splitLines(f.base);
  const out: string[] = [];
  let i = 0;
  const hs = mine.map((u) => u.hunk!).sort((a, b) => a.oldStart - b.oldStart);
  for (const h of hs) {
    while (i < h.oldStart) out.push(base[i++]);
    out.push(...h.newLines);
    i += h.oldLines.length;
  }
  while (i < base.length) out.push(base[i++]);
  const eol = f.base === "" ? f.tip.endsWith("\n") : f.base.endsWith("\n");
  return { text: out.length ? out.join("\n") + (eol ? "\n" : "") : "", whole: false };
}

// A tree for base plus the given units, built in a throwaway index.
function buildTree(repo: string, base: string, files: FileChange[], units: Unit[], tmp: string): string {
  const env = { GIT_INDEX_FILE: join(tmp, "index") };
  git(repo, ["read-tree", base], { env });
  for (const f of files) {
    const { text, whole } = applyHunks(f, units);
    if (whole) {
      if (f.newSha) git(repo, ["update-index", "--add", "--cacheinfo", `${f.newMode},${f.newSha},${f.path}`], { env });
      else git(repo, ["update-index", "--force-remove", "--", f.path], { env });
    } else if (text === f.base) {
      continue; // untouched in this state
    } else if (f.newSha === null && text === "") {
      git(repo, ["update-index", "--force-remove", "--", f.path], { env });
    } else {
      const sha = git(repo, ["hash-object", "-w", "--stdin"], { input: text! }).trim();
      const mode = f.oldSha ? f.oldMode : f.newMode;
      git(repo, ["update-index", "--add", "--cacheinfo", `${mode},${sha},${f.path}`], { env });
    }
  }
  return git(repo, ["write-tree"], { env }).trim();
}

// One commit per tier, in order. A folded tier's hunks ride along with the
// next tier that has hunks of its own.
function groupsFor(units: Unit[], folded: Set<Tier>): Group[] {
  const out: Group[] = [];
  let carry: Unit[] = [];
  let tiers: Tier[] = [];
  TIERS.forEach((t, i) => {
    const us = units.filter((u) => u.tier === t);
    if (us.length) {
      carry.push(...us);
      tiers.push(t);
    }
    const last = i === TIERS.length - 1;
    if (carry.length && (!folded.has(t) || last) && (us.length || last)) {
      out.push({ tier: tiers[tiers.length - 1], tiers, units: carry });
      carry = [];
      tiers = [];
    }
  });
  return out;
}

function runTests(repo: string, sha: string, cmd: string, timeoutMs: number): { ok: boolean; out: string } {
  const dir = mkdtempSync(join(tmpdir(), "pi-review-tier-"));
  try {
    git(repo, ["worktree", "add", "--detach", "--quiet", dir, sha]);
    const r = spawnSync("sh", ["-c", cmd.replaceAll("{repo}", repo)], { cwd: dir, encoding: "utf8", timeout: timeoutMs, env: { ...process.env, PI_REVIEW_REPO: repo } });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").slice(-6).join("\n");
    return { ok: r.status === 0, out: r.error ? String(r.error.message) : out };
  } finally {
    tryGit(repo, ["worktree", "remove", "--force", dir]);
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Original {
  sha: string;
  subject: string;
  files: Set<string>; // paths the commit changed
  lines: Map<string, Set<string>>; // path -> the (trimmed, non-blank) lines it added or removed
}

const sig = (ls: string[]) => ls.map((l) => l.trim()).filter(Boolean);

function message(group: Group, originals: Original[], trailers: string[]): string {
  const files = [...new Set(group.units.map((u) => u.path))];
  const reasons = [...new Set(group.units.flatMap((u) => u.reasons))].filter(Boolean);
  const head = files.length <= 3 ? files.join(", ") : `${files.slice(0, 3).join(", ")} and ${files.length - 3} more`;
  const what: Record<Tier, string> = {
    cosmetic: "Proven cosmetic: formatting, docs or generated files. Safe to approve without a close read.",
    logic: "Behavior changes that are neither cosmetic nor critical.",
    critical: "Sensitive or core changes: review these closely.",
  };
  const lines = [`${group.tier}: ${head}`, "", what[group.tier]];
  if (group.tiers.length > 1) lines.push(`Includes the ${group.tiers.filter((t) => t !== group.tier).join(" and ")} hunks, folded up because they did not pass the tests on their own.`);
  if (reasons.length) lines.push(`Why: ${reasons.slice(0, 8).join("; ")}.`);
  lines.push("", "Files:");
  for (const f of files) {
    const us = group.units.filter((u) => u.path === f);
    const add = us.reduce((n, u) => n + (u.hunk?.newLines.length ?? 0), 0);
    const del = us.reduce((n, u) => n + (u.hunk?.oldLines.length ?? 0), 0);
    lines.push(`  ${f} (${us.length} hunk${us.length === 1 ? "" : "s"}, +${add} -${del})`);
  }
  lines.push("", "Regrouped by tier from:");
  // only the commits whose own changes are in this one: a changed line in
  // common, or (for whole-file units) the same file
  const from = originals.filter((o) =>
    group.units.some((u) => {
      if (!o.files.has(u.path)) return false;
      if (!u.hunk) return true;
      const mine = o.lines.get(u.path);
      return sig([...u.hunk.oldLines, ...u.hunk.newLines]).some((l) => mine?.has(l));
    }),
  );
  for (const o of from.length ? from : originals) lines.push(`  ${o.sha.slice(0, 9)} ${o.subject}`);
  lines.push("", ...trailers, `${TRAILER}: ${group.tier}`);
  return lines.join("\n") + "\n";
}

export function restructure(repo: string, opts: Options = {}): Result {
  const log: string[] = [];
  const say = (s: string) => log.push(s);
  const fail = (m: string): Result => ({ ok: false, changed: false, message: m, log });
  repo = git(repo, ["rev-parse", "--show-toplevel"]).trim();
  const branchRef = tryGit(repo, ["symbolic-ref", "-q", "HEAD"]);
  if (!branchRef) return fail("HEAD is detached; check out the branch you want to push.");
  const branch = branchRef.replace(/^refs\/heads\//, "");
  const tip = git(repo, ["rev-parse", "HEAD"]).trim();
  const base = findBase(repo, opts);
  if (!base) return fail("Nothing on this branch has been pushed yet, so there is no base to regroup onto. Push the first commit as it is.");
  if (base === tip) return { ok: true, changed: false, message: "No unpushed commits.", log, branch };
  const originals = git(repo, ["log", "--reverse", "--format=%H%x00%s", `${base}..${tip}`])
    .split("\n")
    .filter(Boolean)
    .map((l): Original => {
      const [sha, subject] = l.split("\0");
      const files = git(repo, ["diff-tree", "--no-commit-id", "--name-only", "-r", "--no-renames", "-z", sha]).split("\0").filter(Boolean);
      const lines = new Map<string, Set<string>>();
      for (const f of files) {
        const show = (rev: string) => tryShow(repo, `${rev}:${f}`);
        const hs = diffLines(show(`${sha}^`), show(sha));
        lines.set(f, new Set(hs.flatMap((h) => sig([...h.oldLines, ...h.newLines]))));
      }
      return { sha, subject, files: new Set(files), lines };
    });
  if (tryGit(repo, ["rev-list", "--merges", `${base}..${tip}`])) return fail("The unpushed commits include a merge; tiered changesets only regroup a straight line of commits.");
  const tagged = originals.filter((o) => git(repo, ["log", "-1", `--format=%(trailers:key=${TRAILER},valueonly)`, o.sha]).trim());
  if (tagged.length === originals.length) return { ok: true, changed: false, message: `All ${originals.length} unpushed commit(s) already carry ${TRAILER}.`, log, branch };
  say(`${originals.length} unpushed commit(s) on ${branch} since ${base.slice(0, 9)}`);

  const { units, files, testCmd } = classify(repo, base, tip);
  if (!units.length) return fail("The unpushed commits change nothing overall; nothing to regroup.");
  for (const t of TIERS) {
    const n = units.filter((u) => u.tier === t).length;
    if (n) say(`${t}: ${n} hunk(s) in ${new Set(units.filter((u) => u.tier === t).map((u) => u.path)).size} file(s)`);
  }

  // Trailers worth keeping (Co-authored-by and the like), and the author.
  const trailers = [
    ...new Set(
      originals.flatMap((o) =>
        git(repo, ["log", "-1", "--format=%(trailers:only,unfold)", o.sha])
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith(`${TRAILER}:`)),
      ),
    ),
  ];
  const [an, ae, ad] = git(repo, ["log", "-1", "--format=%an%x00%ae%x00%aI", tip]).trim().split("\0");
  const env = { GIT_AUTHOR_NAME: an, GIT_AUTHOR_EMAIL: ae, GIT_AUTHOR_DATE: ad };
  const tipTree = git(repo, ["rev-parse", `${tip}^{tree}`]).trim();

  const tmp = mkdtempSync(join(tmpdir(), "pi-review-index-"));
  try {
    const build = (groups: Group[]) => {
      let parent = base;
      let acc: Unit[] = [];
      const shas: string[] = [];
      groups.forEach((g, i) => {
        acc = [...acc, ...g.units];
        const tree = i === groups.length - 1 ? tipTree : buildTree(repo, base, files, acc, tmp);
        parent = git(repo, ["commit-tree", tree, "-p", parent, "-F", "-"], { input: message(g, originals, trailers), env }).trim();
        shas.push(parent);
      });
      return shas;
    };

    // Each commit must pass the tests by itself; a tier that does not is
    // folded into the next one up (the design's "entanglement" rule).
    const folded = new Set<Tier>();
    let groups = groupsFor(units, folded);
    let shas = build(groups);
    const test = opts.test !== false && testCmd;
    if (opts.test !== false && !testCmd) say(`no [changesets] test command in ${RULES_FILE} on the base branch: commits not tested`);
    if (test) {
      say(`testing with: ${testCmd}`);
      const t0 = runTests(repo, tip, testCmd!, opts.timeoutMs ?? 300_000);
      if (!t0.ok) {
        say(`the tests fail on the original tip too, so they cannot judge the split; commits not tested:\n${t0.out}`);
      } else {
        for (;;) {
          let bad = -1;
          for (let i = 0; i < shas.length - 1; i++) {
            const r = runTests(repo, shas[i], testCmd!, opts.timeoutMs ?? 300_000);
            say(`  ${groups[i].tier} commit alone: ${r.ok ? "passes" : "fails"}`);
            if (!r.ok) {
              bad = i;
              break;
            }
          }
          if (bad < 0) break;
          for (const t of groups[bad].tiers) folded.add(t);
          folded.add(groups[bad].tier);
          say(`  folding ${groups[bad].tiers.join(" and ")} into the next tier up`);
          groups = groupsFor(units, folded);
          shas = build(groups);
        }
      }
    }

    // Verify without trusting the construction.
    const newTip = shas[shas.length - 1];
    const newTree = git(repo, ["rev-parse", `${newTip}^{tree}`]).trim();
    if (newTree !== tipTree || git(repo, ["diff", "--stat", tip, newTip]).trim()) {
      return fail(`Verification failed: the regrouped tree differs from ${tip.slice(0, 9)}. Branch left unchanged.`);
    }
    for (const sha of shas) {
      const body = git(repo, ["log", "-1", `--format=%(trailers:key=${TRAILER},valueonly)`, sha]).trim();
      if (!TIERS.includes(body as Tier)) return fail(`Verification failed: ${sha.slice(0, 9)} has no ${TRAILER} trailer. Branch left unchanged.`);
    }
    say(`verified: the final tree is identical to the original tip (${tipTree.slice(0, 9)})`);

    const summary = groups.map((g, i) => ({
      tier: g.tier,
      tiers: g.tiers,
      files: [...new Set(g.units.map((u) => u.path))],
      hunks: g.units.length,
      sha: opts.dryRun ? undefined : shas[i],
    }));
    const desc = summary.map((g) => `${g.tier} (${g.hunks} hunk${g.hunks === 1 ? "" : "s"})`).join(", ");
    if (opts.dryRun) {
      return { ok: true, changed: false, message: `Would regroup ${originals.length} commit(s) into ${groups.length}: ${desc}.`, log, branch, oldTip: tip, groups: summary };
    }
    // Keep the old tip reachable, then move the branch only if it has not moved.
    git(repo, ["update-ref", "-m", "pi-review: before tiered regroup", `refs/pi-review/before-regroup/${branch}`, tip]);
    git(repo, ["update-ref", "-m", "pi-review: regrouped by risk tier", branchRef, newTip, tip]);
    say(`${branch}: ${tip.slice(0, 9)} -> ${newTip.slice(0, 9)} (undo: git reset --keep refs/pi-review/before-regroup/${branch})`);
    return {
      ok: true,
      changed: true,
      message: `Regrouped ${originals.length} commit(s) into ${groups.length}: ${desc}.`,
      log,
      branch,
      oldTip: tip,
      newTip,
      groups: summary,
    };
  } catch (e: any) {
    return fail(`Branch left unchanged: ${String(e.stderr || e.message).trim().split("\n")[0]}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
