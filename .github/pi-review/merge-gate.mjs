#!/usr/bin/env node
// pi-review merge gate (design: "Merge gate"). A GitHub Action step that
// blocks a pull request until every critical thread is resolved by a person
// allowed to resolve it, and reopens a signed-off thread when a later push
// changes the code under it.
//
// A repo commits this file as .github/pi-review/merge-gate.mjs, with the
// workflow from gate/pi-review-gate.yml. The workflow runs it from the
// default branch, so a pull request cannot change the rules it is judged by.
// No dependencies: Node 20+ (fetch). Result: a commit status
// "pi-review/merge-gate" on the PR's head, plus the job summary.
//
// Markers (in comments, hidden when rendered):
//   <!-- pi:critical -->                 thread on a critical change (first comment)
//   <!-- pi:critical resolver=alice -->  only alice may resolve it
//   <!-- pi:assign resolver=alice -->    a reply assigning alice
//   <!-- pi:signoff sha=... line=N symbol=S[,T...] -->  posted by the gate when it accepts a resolve
//     (every definition the thread's lines touch; none: the whole file is watched)
//   <!-- pi:reopened sha=... -->         posted by the gate when it reopens a thread
//   <!-- pi:reopen-needed sha=... -->    posted when it can't (the built-in token may not
//                                        unresolve threads): pi's sync reopens it with the
//                                        user's own login, and the thread blocks until then
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const CONTEXT = "pi-review/merge-gate";
// The pi-review release this gate came with. Markers are shared with the
// extension, which warns when the repo's installed gate is a different one.
export const GATE_VERSION = "0.1.0";
export const CRITICAL = /<!--\s*pi:critical(?:\s+resolver=@?([\w.-]+))?\s*-->/;
export const ASSIGN = /<!--\s*pi:assign\s+resolver=@?([\w.-]+)\s*-->/;
export const SIGNOFF = /<!--\s*pi:signoff\s+sha=([0-9a-f]{7,40})(?:\s+line=(\d+))?(?:\s+symbol=(\S+?))?\s*-->/;
export const REOPENED = /<!--\s*pi:reopened\s+sha=([0-9a-f]{7,40})\s*-->/;
export const REOPEN_NEEDED = /<!--\s*pi:reopen-needed\s+sha=([0-9a-f]{7,40})\s*-->/;
const BOTS = new Set(["github-actions", "github-actions[bot]"]);

// ---------- GitHub API (REST + GraphQL over fetch)
export function github(token, base = process.env.GITHUB_API_URL || "https://api.github.com") {
  const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "pi-review-merge-gate" };
  return {
    async rest(method, path, body) {
      const r = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      if (!r.ok) throw Object.assign(new Error(`${method} ${path}: ${r.status} ${text.slice(0, 200)}`), { status: r.status });
      return text ? JSON.parse(text) : null;
    },
    async graphql(query, variables) {
      const r = await fetch(`${base}/graphql`, { method: "POST", headers, body: JSON.stringify({ query, variables }) });
      const j = await r.json();
      if (j.errors?.length) throw new Error(j.errors.map((e) => e.message).join("; "));
      return j.data;
    },
  };
}

// ---------- small helpers, shared with the editor side
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return re;
}

// CODEOWNERS: the last matching line wins. Returns logins (teams dropped).
export function codeownersFor(text, path) {
  let owners = [];
  for (const raw of (text ?? "").split("\n")) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) continue;
    const [pat, ...who] = line.split(/\s+/);
    let p = pat;
    const anchored = p.startsWith("/");
    if (anchored) p = p.slice(1);
    const dir = p.endsWith("/");
    if (dir) p += "**";
    const body = globToRegExp(p);
    const re = new RegExp(`^${anchored || p.includes("/") ? "" : "(?:.*/)?"}${body}${dir ? "" : "(?:/.*)?"}$`);
    if (re.test(path)) owners = who;
  }
  return owners.filter((o) => o.startsWith("@") && !o.includes("/")).map((o) => o.slice(1));
}

// [gate] self_resolve = true in .review-risk.toml
export function selfResolveSetting(toml) {
  let section = "";
  for (const raw of (toml ?? "").split("\n")) {
    const line = raw.replace(/#.*/, "").trim();
    const s = /^\[([^\]]+)\]$/.exec(line);
    if (s) section = s[1].trim();
    else if (section === "gate" && /^self_resolve\s*=\s*true$/.test(line)) return true;
  }
  return false;
}

const DEF = /^(\s*)(?:export\s+)?(?:default\s+)?(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:def|class|function\*?|fn|func|interface|type|struct|enum|trait|impl)\s+([A-Za-z_$][\w$]*)/;
const ASSIGNED_FN = /^(\s*)(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\(|function|[A-Za-z_$][\w$]*\s*=>)/;
const defName = (l) => { const m = DEF.exec(l) ?? ASSIGNED_FN.exec(l); return m ? { indent: m[1].length, name: m[2] } : null; };
const indentOf = (l) => l.match(/^\s*/)[0].length;

export function enclosingSymbol(lines, l0) {
  const own = indentOf(lines[l0] ?? "");
  for (let i = l0; i >= 0; i--) {
    const d = defName(lines[i] ?? "");
    if (d && (i === l0 || d.indent < own || (lines[l0] ?? "").trim() === "")) return d.name;
  }
  return null;
}

// Every definition the lines s0..e0 (0-based) sit in, in order. Null when a
// non-blank line is outside any (module-level code): then the whole file counts.
export function symbolsIn(lines, s0, e0) {
  const out = [];
  for (let i = s0; i <= e0; i++) {
    const sym = enclosingSymbol(lines, i);
    if (!sym) {
      if ((lines[i] ?? "").trim() === "") continue;
      return null;
    }
    if (!out.includes(sym)) out.push(sym);
  }
  return out.length ? out : null;
}
const listNames = (syms) => syms.length === 1 ? syms[0] : syms.slice(0, -1).join(", ") + " or " + syms.at(-1);

// The text of a definition: its line and every following line indented
// deeper (or blank), up to the next line at its own indent or less.
// Braced languages: up to the matching closing line at the same indent.
export function symbolBlock(text, name) {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => defName(l)?.name === name);
  if (at < 0) return null;
  const ind = indentOf(lines[at]);
  let end = at + 1;
  while (end < lines.length && (lines[end].trim() === "" || indentOf(lines[end]) > ind)) end++;
  if (end < lines.length && /^\s*[}\])]/.test(lines[end]) && indentOf(lines[end]) === ind) end++;
  return lines.slice(at, end).join("\n").trimEnd();
}

// ---------- reading a PR
const PR_QUERY = `query($owner:String!,$repo:String!,$n:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$n){
  number state author{login} headRefOid baseRefName url
  reviewThreads(first:100){nodes{id isResolved resolvedBy{login} path line startLine originalLine originalStartLine
    comments(first:100){nodes{databaseId body createdAt lastEditedAt author{login} editor{login}}}}}}}}`;

async function fileAt(gh, owner, repo, path, ref) {
  try {
    const j = await gh.rest("GET", `/repos/${owner}/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`);
    return Buffer.from(j.content ?? "", "base64").toString("utf8");
  } catch {
    return null;
  }
}

export async function gather(gh, owner, repo, number) {
  const d = await gh.graphql(PR_QUERY, { owner, repo, n: number });
  const p = d.repository.pullRequest;
  const base = p.baseRefName;
  const toml = await fileAt(gh, owner, repo, ".review-risk.toml", base);
  let codeowners = null;
  for (const f of [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]) {
    codeowners = await fileAt(gh, owner, repo, f, base);
    if (codeowners !== null) break;
  }
  // Who can write, and who maintains. Unknown (null) if the token can't list it.
  let writers = null, maintainers = null;
  try {
    const cs = await gh.rest("GET", `/repos/${owner}/${repo}/collaborators?per_page=100`);
    writers = new Set(cs.filter((c) => c.permissions?.push || c.permissions?.maintain || c.permissions?.admin).map((c) => c.login));
    maintainers = new Set(cs.filter((c) => c.permissions?.maintain || c.permissions?.admin).map((c) => c.login));
  } catch {}
  return {
    owner, repo,
    pr: { number: p.number, state: p.state, author: p.author?.login ?? "", head: p.headRefOid, base, url: p.url },
    threads: (p.reviewThreads?.nodes ?? []).map((t) => ({
      id: t.id, resolved: !!t.isResolved, resolvedBy: t.resolvedBy?.login ?? null, path: t.path, line: t.line, startLine: t.startLine,
      originalLine: t.originalLine ?? null, originalStartLine: t.originalStartLine ?? null,
      comments: (t.comments?.nodes ?? []).map((c) => ({ id: c.databaseId, body: c.body ?? "", author: c.author?.login ?? "", edited: !!c.lastEditedAt, editor: c.editor?.login ?? null })),
    })),
    selfResolve: selfResolveSetting(toml),
    codeowners,
    writers,
    maintainers,
  };
}

// ---------- the rules
// Who must resolve one critical thread, from its marker and assign replies.
export function resolverOf(t, data) {
  const notes = [];
  const first = t.comments[0];
  const isMaintainer = (u) => !!data.maintainers?.has(u);
  let resolver = null;
  // The marker counts as posted. An edit since, unless by a maintainer, may
  // have changed or removed a resolver, and the old text is not visible
  // here: the thread blocks until a maintainer assigns it in a reply.
  let tampered = first.edited && !isMaintainer(first.editor ?? first.author);
  const m = CRITICAL.exec(first.body);
  if (tampered) notes.push(`the critical comment was edited after it was posted (by @${first.editor ?? first.author}), so a maintainer must assign a resolver in a reply`);
  else if (m?.[1]) resolver = m[1];
  for (const c of t.comments.slice(1)) {
    const a = ASSIGN.exec(c.body);
    if (!a) continue;
    if (isMaintainer(c.author)) {
      resolver = a[1];
      tampered = false;
    } else if (resolver === null && !tampered) resolver = a[1];
    else notes.push(`@${c.author} tried to ${tampered ? "assign" : "reassign"} it to @${a[1]}; only a maintainer can ${tampered ? "assign it now" : "reassign"}`);
  }
  if (tampered) return { resolver: null, tampered: true, notes };
  if (resolver) {
    const owner = codeownersFor(data.codeowners, t.path).includes(resolver);
    const writes = data.writers?.has(resolver);
    if (!owner && data.writers && !writes) {
      notes.push(`@${resolver} is neither a CODEOWNER of ${t.path} nor has write access, so cannot be the resolver`);
      return { resolver: null, invalid: resolver, notes };
    }
  }
  return { resolver, notes };
}

export function evaluate(data) {
  const author = data.pr.author;
  const soloRepo = data.writers ? data.writers.size <= 1 : false;
  const selfOk = data.selfResolve || soloRepo;
  const items = [];
  for (const t of data.threads) {
    const first = t.comments[0];
    if (!first || !CRITICAL.test(first.body)) continue;
    // GitHub drops line (outdated) once a push changes the lines; the original stays
    const [s0, e0] = t.line == null ? [t.originalStartLine, t.originalLine] : [t.startLine, t.line];
    const where = `${t.path}:${s0 && s0 !== e0 ? `${s0}-${e0}` : e0 ?? "?"}${t.line == null ? " (outdated)" : ""}`;
    const { resolver, invalid, tampered, notes } = resolverOf(t, data);
    const item = { thread: t, where, resolver, notes, ok: false, why: "" };
    if (tampered) item.why = "its critical comment was edited after posting; a maintainer must assign a resolver";
    else if (invalid) item.why = `assigned to @${invalid}, who cannot resolve it`;
    else if (!t.resolved) item.why = resolver ? `waiting on @${resolver}` : selfOk ? "waiting to be resolved" : `waiting on a reviewer other than @${author}`;
    else if (resolver && t.resolvedBy !== resolver) item.why = `resolved by @${t.resolvedBy}, but only @${resolver} may resolve it`;
    else if (!resolver && t.resolvedBy === author && !selfOk) item.why = `resolved by the PR author @${author}; someone else must resolve it`;
    else if (BOTS.has(t.resolvedBy ?? "")) item.why = `resolved by a bot`;
    else item.ok = true;
    items.push(item);
  }
  const blocking = items.filter((i) => !i.ok);
  const ok = blocking.length === 0;
  let description;
  if (!items.length) description = "No critical threads.";
  else if (ok) description = `All ${items.length} critical thread${items.length === 1 ? "" : "s"} resolved by an allowed person.`;
  else description = `${blocking.length} of ${items.length} critical blocking: ` + blocking.map((i) => `${i.where} ${i.why}`).join("; ");
  return { ok, items, description: description.length > 140 ? description.slice(0, 139) + "…" : description, full: description, selfOk };
}

// ---------- sign-offs: reopen a resolved thread when its code changes
// The gate's own record on a thread, from its bot comments in order.
export function gateState(t) {
  let signoff = null, needsReopen = false, symbol = null;
  for (const c of t.comments) {
    if (!BOTS.has(c.author)) continue;
    const m = SIGNOFF.exec(c.body);
    const syms = m?.[3] ? m[3].split(",").filter(Boolean) : null;
    if (m) signoff = { sha: m[1], line: m[2] ? Number(m[2]) : null, symbols: syms };
    if (syms) symbol = syms; // remembered past a reopen, for outdated threads
    if (REOPENED.test(c.body)) { signoff = null; needsReopen = false; }
    if (REOPEN_NEEDED.test(c.body)) { signoff = null; needsReopen = true; }
  }
  return { signoff, needsReopen, symbol };
}

async function reply(gh, data, t, body) {
  await gh.rest("POST", `/repos/${data.owner}/${data.repo}/pulls/${data.pr.number}/comments/${t.comments[0].id}/replies`, { body });
}

// For each accepted thread: record a sign-off at the head commit, or, if one
// exists for an older commit and the code under the thread changed since,
// reopen the thread. Returns the threads it reopened.
export async function signoffs(gh, data, result) {
  const reopened = [];
  const notes = [];
  for (const item of result.items) {
    const t = item.thread;
    const { signoff: s, needsReopen, symbol: knownSymbol } = gateState(t);
    // A reopen this gate could not do itself: still resolved means nobody has
    // looked again, so it blocks. Seen open: acknowledge, and a new resolve counts.
    if (needsReopen) {
      if (t.resolved) {
        item.ok = false;
        item.why = "its code changed after the sign-off; reopen it and resolve it again (pi's sync reopens it)";
        notes.push(item.why);
      } else {
        // pi reopened it (with the user's login); this only records that the gate saw it open
        await reply(gh, data, t, `Seen reopened. Resolve it again once the new code has had a look; that resolve counts.\n<!-- pi:reopened sha=${data.pr.head} -->`);
      }
      continue;
    }
    if (!item.ok) continue;
    const headText = await fileAt(gh, data.owner, data.repo, t.path, data.pr.head);
    if (!s) {
      // An outdated thread (GitHub dropped its line) keeps the symbol of its
      // earlier sign-off; with none known, the whole file is compared.
      const syms = t.line != null && headText ? symbolsIn(headText.split("\n"), (t.startLine ?? t.line) - 1, t.line - 1) : knownSymbol;
      const scope = syms ? `the code in ${listNames(syms)}` : `${t.path}`;
      await reply(gh, data, t, `Signed off: @${t.resolvedBy} resolved this at ${data.pr.head.slice(0, 7)}. A later push that changes ${scope} reopens it.\n<!-- pi:signoff sha=${data.pr.head}${t.line != null ? ` line=${t.line}` : ""}${syms ? ` symbol=${syms.join(",")}` : ""} -->`);
      continue;
    }
    if (s.sha === data.pr.head) continue;
    const before = await fileAt(gh, data.owner, data.repo, t.path, s.sha);
    let changed;
    if (headText === null) changed = true; // file gone
    else if (before === null) changed = false; // can't read the signed-off version: keep the sign-off
    else if (s.symbols) changed = s.symbols.some((name) => symbolBlock(before, name) !== symbolBlock(headText, name));
    else changed = before !== headText;
    if (!changed) continue;
    try {
      await gh.graphql(`mutation($id:ID!){unresolveReviewThread(input:{threadId:$id}){thread{isResolved}}}`, { id: t.id });
      await reply(gh, data, t, `Reopened: the code under this thread changed in ${data.pr.head.slice(0, 7)} after @${t.resolvedBy} signed off at ${s.sha.slice(0, 7)}. Please look again.\n<!-- pi:reopened sha=${data.pr.head} -->`);
      item.ok = false;
      item.why = `reopened: its code changed after the sign-off`;
      reopened.push(item);
    } catch (e) {
      // the built-in token may not unresolve threads: ask for it instead
      await reply(gh, data, t, `Needs another look: the code under this thread changed in ${data.pr.head.slice(0, 7)} after @${t.resolvedBy} signed off at ${s.sha.slice(0, 7)}. The merge gate blocks until it is reopened and resolved again (pi's sync reopens it; this workflow's token cannot: ${String(e.message).slice(0, 60)}).\n<!-- pi:reopen-needed sha=${data.pr.head} -->`);
      item.ok = false;
      item.why = "its code changed after the sign-off; reopen it and resolve it again (pi's sync reopens it)";
      notes.push(item.why);
    }
  }
  if (reopened.length || notes.length) {
    const blocking = result.items.filter((i) => !i.ok);
    result.ok = false;
    result.full = `${blocking.length} of ${result.items.length} critical blocking: ` + blocking.map((i) => `${i.where} ${i.why}`).join("; ");
    result.description = result.full.length > 140 ? result.full.slice(0, 139) + "…" : result.full;
  }
  return reopened;
}

export function summary(data, result) {
  const lines = [`## pi-review merge gate: PR #${data.pr.number} ${result.ok ? "passes" : "is blocked"}`, "", `<sub>gate ${GATE_VERSION}</sub>`, ""];
  if (!result.items.length) lines.push("No critical threads.");
  for (const i of result.items) {
    lines.push(`- ${i.ok ? "✅" : "⛔"} \`${i.where}\` ${i.ok ? `resolved by @${i.thread.resolvedBy}` : i.why}`);
    for (const n of i.notes) lines.push(`  - ${n}`);
  }
  const who = data.writers ? `${data.writers.size} people can write to this repo` : "the collaborator list was not readable with this token, so single-maintainer detection is off";
  lines.push("", result.selfOk ? `The PR author may resolve unassigned critical threads (${data.selfResolve ? "`self_resolve = true`" : "single maintainer"}).` : `The PR author (@${data.pr.author}) may not resolve unassigned critical threads (${who}; \`self_resolve = true\` under [gate] in .review-risk.toml allows it).`);
  return lines.join("\n") + "\n";
}

// ---------- seeding
// Opens a critical thread on every critical change of the PR that has none, so
// a PR is covered whether or not anyone on it runs pi. The classifier is the
// one pi uses (lib/seed.ts and the files it imports, copied by /review-setup),
// with the rules from the base side. It reads git objects only: the PR's
// commits are fetched as data, never checked out or run.
async function seedModule() {
  for (const rel of ["./lib/seed.ts", "../pi-extension/seed.ts"]) {
    const url = new URL(rel, import.meta.url);
    if (existsSync(url)) return import(url.href);
  }
  return null;
}

export async function seedThreads(gh, data, { repoDir = process.cwd() } = {}) {
  const S = await seedModule();
  if (!S) return { seeded: 0, note: "seeding skipped: lib/seed.ts is not installed next to the gate" };
  const git = (...a) => execFileSync("git", a, { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 << 20 }).trim();
  const { owner, repo, pr } = data;
  const ref = `refs/remotes/pi-review/pr-${pr.number}`;
  try {
    git("fetch", "--quiet", "--no-tags", "origin", `+refs/pull/${pr.number}/head:${ref}`, `+refs/heads/${pr.base}:refs/remotes/origin/${pr.base}`);
  } catch (e) {
    return { seeded: 0, note: `seeding skipped: couldn't fetch the PR (${String(e.stderr || e.message).trim().split("\n")[0]})` };
  }
  // the PR moved since the gate read it: the run for the newer push seeds that
  if (git("rev-parse", ref) !== pr.head) return { seeded: 0, note: "seeding skipped: the PR has a newer push" };
  let base;
  try {
    base = git("merge-base", `refs/remotes/origin/${pr.base}`, pr.head);
  } catch {
    return { seeded: 0, note: "seeding skipped: no merge base (check out with fetch-depth: 0)" };
  }
  const threads = data.threads.map((t) => ({ path: t.path, line: t.line, startLine: t.startLine, originalLine: t.originalLine, originalStartLine: t.originalStartLine, firstBody: t.comments[0]?.body ?? "" }));
  let seeded = 0;
  const errors = [];
  for (const c of S.toSeed(repoDir, base, pr.head, threads)) {
    const body = { body: `${S.CRITICAL_MARKER}\n${S.seedQuestion(c)}`, commit_id: pr.head, path: c.path, line: c.end, side: "RIGHT" };
    if (c.start < c.end) Object.assign(body, { start_line: c.start, start_side: "RIGHT" });
    try {
      await gh.rest("POST", `/repos/${owner}/${repo}/pulls/${pr.number}/comments`, body);
      seeded++;
    } catch (e) {
      errors.push(`${c.path}:${c.start}: ${e.message}`);
    }
  }
  return { seeded, note: errors.length ? `couldn't open ${errors.length} thread(s): ${errors.join("; ")}` : "" };
}

export async function gate(gh, owner, repo, number, { targetUrl, seed = false, repoDir } = {}) {
  let data = await gather(gh, owner, repo, number);
  if (data.pr.state !== "OPEN") return { data, result: null };
  let seeding = null;
  if (seed) {
    seeding = await seedThreads(gh, data, { repoDir });
    if (seeding.note) console.log(`PR #${number}: ${seeding.note}`);
    if (seeding.seeded) data = await gather(gh, owner, repo, number);
  }
  const result = evaluate(data);
  await signoffs(gh, data, result);
  await gh.rest("POST", `/repos/${owner}/${repo}/statuses/${data.pr.head}`, {
    state: result.ok ? "success" : "failure",
    context: CONTEXT,
    description: result.description,
    target_url: targetUrl,
  });
  return { data, result, seeding };
}

// ---------- entry point (the workflow step)
async function main() {
  const token = process.env.GITHUB_TOKEN;
  const [owner, repo] = (process.env.GITHUB_REPOSITORY ?? "").split("/");
  if (!token || !owner) throw new Error("GITHUB_TOKEN and GITHUB_REPOSITORY are required");
  const gh = github(token);
  let ev = {};
  try { ev = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")); } catch {}
  const asked = Number(ev.pull_request?.number ?? ev.inputs?.pr ?? process.env.PR_NUMBER ?? 0);
  const numbers = asked ? [asked] : (await gh.rest("GET", `/repos/${owner}/${repo}/pulls?state=open&per_page=100`)).map((p) => p.number);
  const targetUrl = process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${owner}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}` : undefined;
  for (const n of numbers) {
    try {
      const { data, result, seeding } = await gate(gh, owner, repo, n, { targetUrl, seed: process.env.PI_REVIEW_SEED !== "0" });
      if (!result) continue;
      const text = summary(data, result) + (seeding?.seeded ? `\nOpened ${seeding.seeded} thread(s) on critical changes that had none.\n` : "");
      console.log(text);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
    } catch (e) {
      console.log(`PR #${n}: ${e.message}`);
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
