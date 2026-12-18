// Risk tiers: deterministic rules from .review-risk.toml, raise-only agent input.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Hunk } from "./diff.ts";
import { PACKS, packById, type PackRule } from "./packs.ts";

export type Tier = "cosmetic" | "logic" | "critical";
export const TIER_RANK: Record<Tier, number> = { cosmetic: 0, logic: 1, critical: 2 };

export function maxTier(a: Tier, b: Tier | undefined): Tier {
  if (!b) return a;
  return TIER_RANK[b] > TIER_RANK[a] ? b : a;
}

export type RuleKind = "path" | "pattern" | "removed" | "cosmetic";

export interface CompiledRule {
  kind: RuleKind; // path: critical path glob; pattern/removed: added/removed line regex; cosmetic: cosmetic path glob
  re: RegExp;
  src: string; // the glob or regex as written
  label: string; // short reason shown on signs and in lists
  why?: string; // one-line reason from the rules file (purpose rules)
  from: string; // "the numpy pack", ".review-risk.toml", ...
  core?: boolean; // a core area: what the repo is for
}

export interface Rules {
  list: CompiledRule[];
  packs: string[]; // enabled pack ids
  declined: string[]; // packs the team chose not to enable
  source: string; // where the rules came from
  hasFile: boolean;
}

export interface ClassifiedHunk extends Hunk {
  tier: Tier;
  reasons: string[]; // short, for signs and lists
  details: string[]; // which rule matched and on what, for "why is this marked?"
}

export const RULES_FILE = ".review-risk.toml";

// ---------- a small TOML subset ----------
// [section] and [[rule]] headers; values: "basic" or 'literal' strings, true/false,
// numbers, and arrays of those (one line, or spread over several lines).

function parseValue(text: string): any {
  let i = 0;
  const ws = () => {
    while (i < text.length && /[\s,]/.test(text[i])) i++;
  };
  const one = (): any => {
    ws();
    const c = text[i];
    if (c === "'") {
      const j = text.indexOf("'", i + 1);
      const v = text.slice(i + 1, j);
      i = j + 1;
      return v;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const v = JSON.parse(text.slice(i, j + 1));
      i = j + 1;
      return v;
    }
    if (c === "[") {
      i++;
      const arr: any[] = [];
      for (;;) {
        ws();
        if (text[i] === "]" || i >= text.length) {
          i++;
          return arr;
        }
        arr.push(one());
      }
    }
    const m = text.slice(i).match(/^(true|false|-?\d+(\.\d+)?)/);
    if (!m) throw new Error(`cannot read value: ${text.slice(i, i + 30)}`);
    i += m[0].length;
    return m[1] === "true" ? true : m[1] === "false" ? false : Number(m[0]);
  };
  return one();
}

// Strip a trailing # comment that is outside quotes.
function stripComment(line: string): string {
  let q = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === "\\" && q === '"') i++;
      else if (c === q) q = "";
    } else if (c === '"' || c === "'") q = c;
    else if (c === "#") return line.slice(0, i);
  }
  return line;
}

export interface ParsedRules {
  sections: Record<string, Record<string, any>>;
  rules: Record<string, any>[]; // [[rule]] blocks, in order
}

export function parseRulesToml(text: string): ParsedRules {
  const out: ParsedRules = { sections: {}, rules: [] };
  let target: Record<string, any> | null = null;
  let pending = ""; // a multi-line array being collected
  let pendingKey = "";
  const depth = (s: string) => {
    let d = 0, q = "";
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (q) {
        if (c === "\\" && q === '"') i++;
        else if (c === q) q = "";
      } else if (c === '"' || c === "'") q = c;
      else if (c === "[") d++;
      else if (c === "]") d--;
    }
    return d;
  };
  for (const raw of text.split("\n")) {
    const line = stripComment(raw).trim();
    if (pending) {
      pending += " " + line;
      if (depth(pending) <= 0) {
        if (target) target[pendingKey] = parseValue(pending);
        pending = "";
      }
      continue;
    }
    if (!line) continue;
    const arr = line.match(/^\[\[([\w.-]+)\]\]$/);
    if (arr) {
      target = {};
      if (arr[1] === "rule") out.rules.push(target);
      continue;
    }
    const sec = line.match(/^\[([\w.-]+)\]$/);
    if (sec) {
      target = out.sections[sec[1]] ??= {};
      continue;
    }
    const kv = line.match(/^([\w-]+)\s*=\s*(.+)$/);
    if (!kv || !target) continue;
    if (kv[2].startsWith("[") && depth(kv[2]) > 0) {
      pending = kv[2];
      pendingKey = kv[1];
      continue;
    }
    target[kv[1]] = parseValue(kv[2]);
  }
  return out;
}

export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

// One [[rule]] block -> a compiled rule. Throws with a readable message.
export function compileRule(b: Record<string, any>, from: string): CompiledRule {
  const kinds = (["path", "pattern", "removed"] as const).filter((k) => typeof b[k] === "string");
  if (kinds.length !== 1) throw new Error("a rule needs exactly one of path, pattern or removed");
  const k = kinds[0];
  const tier = b.tier ?? "critical";
  if (tier !== "critical" && tier !== "cosmetic") throw new Error(`tier must be "critical" or "cosmetic", not "${tier}"`);
  if (tier === "cosmetic" && k !== "path") throw new Error("only a path rule can be cosmetic (demotion needs proof)");
  const src: string = b[k];
  let re: RegExp;
  try {
    re = k === "path" ? globToRegExp(src) : new RegExp(src);
  } catch (e: any) {
    throw new Error(`bad regex /${src}/: ${e.message}`);
  }
  const kind: RuleKind = tier === "cosmetic" ? "cosmetic" : k;
  return { kind, re, src, label: String(b.label ?? (k === "path" ? "sensitive path" : describePattern(src))), why: b.why, from, core: !!b.core };
}

export function loadRules(cwd: string): { rules: Rules; source: string } {
  const file = join(cwd, RULES_FILE);
  const hasFile = existsSync(file);
  const rules = rulesFromText(hasFile ? readFileSync(file, "utf8") : null);
  return { source: hasFile ? file : "built-in defaults", rules };
}

// Rules from a rules file's text (null: no file, so the built-in defaults).
// Used directly for the base branch's copy, so a change cannot loosen the
// rules that judge it.
export function rulesFromText(text: string | null): Rules {
  const hasFile = text !== null;
  const parsed = hasFile ? parseRulesToml(text) : { sections: {}, rules: [] } as ParsedRules;
  const list: CompiledRule[] = [];
  const push = (r: CompiledRule) => {
    if (!list.some((x) => x.kind === r.kind && x.src === r.src)) list.push(r);
  };
  // Packs: listed in the file; with no file, the base and all language packs.
  const packSec = parsed.sections.packs;
  const packs: string[] = hasFile
    ? (packSec?.enabled ?? [])
    : PACKS.filter((p) => p.kind !== "library").map((p) => p.id);
  for (const id of packs) {
    const p = packById(id);
    if (!p) continue;
    const from = hasFile ? `the ${id} pack` : `built-in defaults (${id} pack)`;
    const add = (kind: RuleKind, xs: PackRule[] | undefined) => {
      for (const x of xs ?? []) push({ kind, re: kind === "path" || kind === "cosmetic" ? globToRegExp(x.re) : new RegExp(x.re), src: x.re, label: x.label, from });
    };
    add("path", p.paths);
    add("pattern", p.patterns);
    add("removed", p.removed);
    add("cosmetic", p.cosmetic);
  }
  // Purpose rules, one [[rule]] block each.
  for (const b of parsed.rules) {
    try {
      push(compileRule(b, RULES_FILE));
    } catch {
      // a broken rule is skipped here; review-init and accept report it
    }
  }
  // Older flat form: [critical] paths/patterns/removed_patterns, [cosmetic] paths.
  const c = parsed.sections.critical ?? {};
  const k = parsed.sections.cosmetic ?? {};
  const legacy = (kind: RuleKind, xs: string[] | undefined, labels?: string[]) =>
    (xs ?? []).forEach((src, i) =>
      push({
        kind,
        re: kind === "path" || kind === "cosmetic" ? globToRegExp(src) : new RegExp(src),
        src,
        label: labels?.[i] ?? (kind === "path" ? "sensitive path" : kind === "cosmetic" ? "docs or generated file" : describePattern(src)),
        from: RULES_FILE,
      }),
    );
  legacy("path", c.paths);
  legacy("pattern", c.patterns, c.pattern_labels);
  legacy("removed", c.removed_patterns, c.removed_labels);
  legacy("cosmetic", k.paths);
  return { list, packs, declined: packSec?.declined ?? [], source: hasFile ? RULES_FILE : "built-in defaults", hasFile };
}

// A readable name for a pattern that has no label in the rules file:
// /\btol\b|\batol\b|max_?iter/ becomes "tol, atol, max_iter".
export function describePattern(src: string): string {
  const alts: string[] = [];
  let depth = 0, cur = "";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\\") { cur += ch + (src[i + 1] ?? ""); i++; continue; }
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "|" && depth === 0) { alts.push(cur); cur = ""; continue; }
    cur += ch;
  }
  alts.push(cur);
  const out = alts.map((a) =>
    a
      .replace(/\\b|\^|\$/g, "")
      .replace(/\\s[*+?]?/g, " ")
      .replace(/\[\^?(?:\\.|[^\]])*\][*+?]?/g, "…")
      .replace(/\.[*+]\??/g, "…")
      .replace(/\)\?/g, ")")
      .replace(/([^\\])\?/g, "$1")
      .replace(/\(\?:/g, "(")
      .replace(/(^|[^\\])[()]/g, "$1")
      .replace(/(^|[^\\])\|/g, "$1/")
      .replace(/\\(.)/g, "$1")
      .replace(/\s+/g, " ")
      .trim(),
  ).filter(Boolean);
  const text = [...new Set(out)].join(", ");
  return text.length > 40 ? text.slice(0, 39) + "…" : text;
}

const squash = (lines: string[]) => lines.join("\n").replace(/\s+/g, "");

export function classifyHunk(relPath: string, h: Hunk, rules: Rules): ClassifiedHunk {
  const reasons: string[] = [];
  const details: string[] = [];
  const clip = (l: string) => { const t = l.trim(); return t.length > 60 ? t.slice(0, 57) + "..." : t; };
  const why = (r: CompiledRule) => (r.why ? `. Why: ${r.why}` : "");
  const reason = (r: CompiledRule, text: string) => {
    const t = r.core ? `core: ${text}` : text;
    if (!reasons.includes(t)) reasons.push(t);
  };

  for (const r of rules.list) {
    if (r.kind === "path" && r.re.test(relPath)) {
      reason(r, r.label);
      details.push(`${relPath} matches the critical path "${r.src}" in ${r.from}${r.core ? " (a core area)" : ""}${why(r)}`);
    } else if (r.kind === "pattern") {
      const hit = h.newLines.find((l) => r.re.test(l));
      if (hit) {
        reason(r, r.label);
        details.push(`adds a line that is a critical change (${r.label}: /${r.src}/ in ${r.from}): ${clip(hit)}${why(r)}`);
      }
    } else if (r.kind === "removed") {
      const hit = h.oldLines.find((l) => r.re.test(l));
      if (hit) {
        reason(r, `removes ${r.label}`);
        details.push(`removes a line that is a critical change (${r.label}: /${r.src}/ in ${r.from}): ${clip(hit)}${why(r)}`);
      }
    }
  }
  if (reasons.length) return { ...h, tier: "critical", reasons, details };

  // Demotion needs proof: only whitespace-identical hunks, docs and generated files (lockfiles) become cosmetic.
  if (h.oldLines.length && squash(h.oldLines) === squash(h.newLines)) {
    reasons.push("whitespace-only (proven)");
    details.push("the old and new lines are identical once whitespace is removed");
    return { ...h, tier: "cosmetic", reasons, details };
  }
  const cos = rules.list.find((r) => r.kind === "cosmetic" && r.re.test(relPath));
  if (cos) {
    reasons.push("docs or generated file");
    details.push(`${relPath} matches the cosmetic path "${cos.src}" in ${cos.from} (${cos.label})`);
    return { ...h, tier: "cosmetic", reasons, details };
  }
  details.push("no critical rule matched, and it is not provably cosmetic, so it is a normal logic change");
  return { ...h, tier: "logic", reasons, details };
}
