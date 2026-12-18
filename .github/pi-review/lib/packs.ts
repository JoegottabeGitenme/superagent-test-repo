// Rule packs: the language and library layers of the risk rules.
// Language packs turn on by file type, library packs by a dependency in the
// manifest (pyproject.toml, requirements*.txt, package.json, Cargo.toml, go.mod).
// Purpose rules are not here: they are written per repository at onboarding
// and live in its .review-risk.toml, which also lists the packs it enables.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface PackRule {
  re: string; // regex source (pattern/removed) or glob (path)
  label: string;
}

export interface Pack {
  id: string;
  kind: "base" | "language" | "library";
  title: string;
  ext?: string[]; // language packs: file extensions that turn them on
  deps?: string[]; // library packs: dependency names that turn them on (normalized)
  paths?: PackRule[]; // critical path globs
  patterns?: PackRule[]; // critical when an added line matches
  removed?: PackRule[]; // critical when a removed line matches
  cosmetic?: PackRule[]; // cosmetic path globs (docs, generated files)
}

const r = (re: string, label: string): PackRule => ({ re, label });

export const PACKS: Pack[] = [
  {
    id: "base",
    kind: "base",
    title: "Every repository",
    paths: [
      r("**/auth/**", "auth code"),
      r("**/payments/**", "payments code"),
      r("migrations/**", "database migration"),
      r("**/migrations/**", "database migration"),
      r(".github/**", "CI config"),
      r(".githooks/**", "git hooks"),
      r(".review-risk.toml", "the review rules themselves"),
      r("**/Dockerfile", "container build"),
      r("**/*.tf", "infrastructure config"),
    ],
    patterns: [r("\\b(SELECT|INSERT|UPDATE|DELETE)\\b\\s", "SQL statement")],
    cosmetic: [r("**/*.md", "docs"), r("docs/**", "docs")],
  },

  // ---------- languages ----------
  {
    id: "typescript",
    kind: "language",
    title: "TypeScript and JavaScript",
    ext: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
    paths: [r("package.json", "dependency manifest"), r("**/package.json", "dependency manifest")],
    patterns: [
      r("catch\\s*(\\([^)]*\\))?\\s*\\{\\s*\\}", "empty catch block"),
      r("child_process|execSync|spawn\\(", "shell or subprocess call"),
      r("fetch\\(|http\\.request", "network call"),
      r("\\beval\\(|new Function\\(", "eval"),
    ],
    removed: [r("\\bassert|expect\\(", "assertion"), r("\\bcatch\\b", "error handling"), r("\\bthrow\\b", "throw")],
    cosmetic: [r("**/package-lock.json", "lockfile"), r("**/pnpm-lock.yaml", "lockfile"), r("**/yarn.lock", "lockfile")],
  },
  {
    id: "python",
    kind: "language",
    title: "Python",
    ext: [".py"],
    paths: [
      r("pyproject.toml", "dependency manifest"),
      r("requirements*.txt", "dependency manifest"),
      r("setup.py", "build script"),
      r("setup.cfg", "build config"),
    ],
    patterns: [
      r("except\\s*(Exception\\s*)?:\\s*(pass)?$", "swallowed exception"),
      r("subprocess|os\\.system", "shell or subprocess call"),
      r("\\beval\\(|\\bexec\\(|pickle\\.loads?\\(", "eval, exec or pickle"),
    ],
    removed: [r("\\bassert", "assertion"), r("\\bexcept\\b", "error handling"), r("\\braise\\b", "raise"), r("pytest\\.raises", "test check")],
    cosmetic: [r("**/*.lock", "lockfile")],
  },
  {
    id: "rust",
    kind: "language",
    title: "Rust",
    ext: [".rs"],
    paths: [
      r("**/Cargo.toml", "dependency manifest"),
      r("**/build.rs", "build script"),
      r("rust-toolchain*", "toolchain"),
      r("deny.toml", "supply-chain policy"),
    ],
    patterns: [
      r("\\bunsafe\\b", "unsafe code"),
      r("\\b(panic|todo|unimplemented)!", "panic or todo!"),
      r("mem::(transmute|forget)|\\*(mut|const) \\w|extern \"C\"|#\\[no_mangle\\]", "raw memory or FFI"),
      r("#!?\\[allow\\(", "silenced lint"),
      r("Command::new", "shell command"),
      r("let _ = .*\\?|let _ = [\\w.:]+\\(", "ignored error"),
    ],
    removed: [r("#\\[test\\]|#\\[should_panic|debug_assert|\\bassert", "test or assertion"), r("\\?;", "? error check")],
    cosmetic: [r("**/Cargo.lock", "lockfile")],
  },
  {
    id: "go",
    kind: "language",
    title: "Go",
    ext: [".go"],
    paths: [r("go.mod", "dependency manifest")],
    patterns: [r("\\b_\\s*=\\s*err\\b|_\\s*,\\s*_\\s*=", "ignored error"), r("exec\\.Command", "shell command"), r("\\bunsafe\\.", "unsafe code")],
    removed: [r("if err != nil", "error check"), r("t\\.(Error|Fatal)", "test check")],
    cosmetic: [r("go.sum", "lockfile")],
  },

  // ---------- libraries ----------
  {
    id: "numpy",
    kind: "library",
    title: "numpy: tolerances, error states, precision",
    deps: ["numpy"],
    patterns: [
      r("\\b(tol|atol|rtol)\\b|max_?iter", "tolerance or iteration limit"),
      r("np\\.seterr|np\\.errstate|warnings\\.(filterwarnings|simplefilter)", "silenced numeric warnings"),
      r("astype\\(\\s*(np\\.)?['\"]?(float16|float32|int8|int16|int32)", "precision-reducing cast"),
      r("np\\.random\\.seed|default_rng\\(", "random seed"),
    ],
    removed: [r("assert_allclose|assert_array_\\w+", "numeric test check")],
  },
  {
    id: "scipy",
    kind: "library",
    title: "scipy: solver tolerances and limits",
    deps: ["scipy"],
    patterns: [
      r("\\b(xtol|ftol|gtol|maxiter|maxfev|epsabs|epsrel)\\b", "solver tolerance or limit"),
      r("full_output\\s*=\\s*False|disp\\s*=\\s*False", "solver diagnostics hidden"),
    ],
  },
  {
    id: "pandas",
    kind: "library",
    title: "pandas: dropped rows and coerced values",
    deps: ["pandas", "polars"],
    patterns: [
      r("\\.dropna\\(|\\.drop_duplicates\\(", "rows dropped"),
      r("errors\\s*=\\s*['\"](coerce|ignore)", "errors coerced"),
      r("\\.fillna\\(", "missing values filled"),
    ],
  },
  {
    id: "django",
    kind: "library",
    title: "Django: migrations, raw SQL, CSRF",
    deps: ["django"],
    paths: [r("**/settings*.py", "Django settings")],
    patterns: [
      r("\\.raw\\(|\\.extra\\(|cursor\\.execute", "raw SQL"),
      r("csrf_exempt", "CSRF check off"),
      r("mark_safe|\\|\\s*safe\\b", "unescaped HTML"),
    ],
  },
  {
    id: "http-client",
    kind: "library",
    title: "HTTP clients: TLS verification and timeouts",
    deps: ["requests", "httpx", "urllib3", "aiohttp"],
    patterns: [r("verify\\s*=\\s*False", "TLS verification off"), r("timeout\\s*=\\s*None", "timeout removed")],
  },
  {
    id: "payments",
    kind: "library",
    title: "Payment SDKs: any call",
    deps: ["stripe", "braintree", "paypalrestsdk", "@paypal/checkout-server-sdk", "async-stripe"],
    patterns: [r("\\bstripe\\.|Stripe\\(|braintree\\.|paypal", "payment call")],
  },
  {
    id: "jwt",
    kind: "library",
    title: "JWT and sessions",
    deps: ["jsonwebtoken", "jose", "pyjwt", "express-session", "jsonwebtoken-rs"],
    patterns: [r("jwt\\.(sign|verify|decode)|algorithms\\s*[:=]|ignoreExpiration|verify_signature", "token handling")],
  },
  {
    id: "tokio",
    kind: "library",
    title: "tokio: blocking in async code",
    deps: ["tokio"],
    patterns: [
      r("std::thread::sleep|block_on\\(|std::fs::", "blocking call in async code"),
      r("spawn_blocking", "spawn_blocking"),
      r("runtime::Builder|#\\[tokio::main\\(", "runtime configuration"),
    ],
  },
  {
    id: "sql-rust",
    kind: "library",
    title: "sqlx and diesel: raw SQL, migrations",
    deps: ["sqlx", "diesel"],
    paths: [r("**/migrations/**", "database migration")],
    patterns: [r("sqlx::query\\(|sql_query\\(|\\.execute\\(\\s*\"", "raw SQL instead of checked query! macros")],
  },
  {
    id: "serde",
    kind: "library",
    title: "serde: input validation",
    deps: ["serde"],
    patterns: [r("#\\[serde\\((default|flatten)", "serde default or flatten"), r("impl<'de>[^{]*Deserialize<'de>", "custom Deserialize")],
    removed: [r("deny_unknown_fields", "deny_unknown_fields")],
  },
  {
    id: "tls-rust",
    kind: "library",
    title: "reqwest and rustls: certificate checks, timeouts",
    deps: ["reqwest", "rustls"],
    patterns: [r("danger_accept_invalid_(certs|hostnames)|ServerCertVerifier", "certificate check off")],
    removed: [r("\\.timeout\\(", "timeout")],
  },
  {
    id: "crypto-rust",
    kind: "library",
    title: "Cryptography crates: any use",
    deps: ["ring", "aes", "aes-gcm", "sha2", "hmac", "ed25519-dalek", "chacha20poly1305", "rsa"],
    patterns: [r("\\b(ring|aes|aes_gcm|sha2|hmac|ed25519_dalek|chacha20poly1305|rsa)::", "cryptography")],
  },
  {
    id: "casts-rust",
    kind: "library",
    title: "bytemuck and zerocopy: casts",
    deps: ["bytemuck", "zerocopy"],
    patterns: [r("bytemuck::|cast_slice|from_bytes|transmute_ref|FromBytes|AsBytes", "type cast via trait promises")],
  },
];

export const packById = (id: string) => PACKS.find((p) => p.id === id);
const norm = (name: string) => name.trim().toLowerCase().replace(/_/g, "-");

// ---------- detection ----------

export interface Detected {
  languages: { id: string; files: number }[];
  deps: { name: string; manifest: string }[];
  packs: { id: string; why: string }[]; // packs to enable, with the reason
}

function repoFiles(cwd: string): string[] {
  try {
    return execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd, encoding: "utf8", maxBuffer: 64 << 20 })
      .split("\n")
      // dot directories (.github, .githooks) hold tooling, such as pi-review's
      // own merge-gate.mjs, not the project's languages; the walk below skips them too
      .filter((f) => f && !/(^|\/)\./.test(f.replace(/\/[^/]*$/, "")));
  } catch {
    const out: string[] = [];
    const walk = (dir: string, pre: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith(".") || e.name === "node_modules" || e.name === "target") continue;
        if (e.isDirectory()) walk(join(dir, e.name), pre + e.name + "/");
        else out.push(pre + e.name);
        if (out.length > 20000) return;
      }
    };
    walk(cwd, "");
    return out;
  }
}

const read = (f: string) => {
  try {
    return readFileSync(f, "utf8");
  } catch {
    return "";
  }
};

// Dependency names from the manifests at the repo root (and Cargo/package
// manifests anywhere, for workspaces). Names only; versions are ignored.
export function manifestDeps(cwd: string, files = repoFiles(cwd)): { name: string; manifest: string }[] {
  const out: { name: string; manifest: string }[] = [];
  const add = (name: string, manifest: string) => {
    const n = norm(name);
    if (n && !out.some((d) => d.name === n)) out.push({ name: n, manifest });
  };
  for (const f of files) {
    const base = f.split("/").pop()!;
    if (f === "pyproject.toml") {
      // PEP 621 arrays ("numpy>=1.26") and poetry tables (numpy = "^1.26").
      let section = "";
      let inArray = false;
      for (const raw of read(join(cwd, f)).split("\n")) {
        const line = raw.replace(/#.*/, "").trim();
        const sec = line.match(/^\[+([^\]]+)\]+$/);
        if (sec) {
          section = sec[1];
          inArray = false;
          continue;
        }
        const depKey = /^(dependencies|optional-dependencies|dev-dependencies|[\w-]+)\s*=\s*\[/.test(line) &&
          (/^dependencies\s*=/.test(line) || /dependencies|dependency-groups/.test(section));
        if (depKey) inArray = true;
        if (inArray || /^project\.optional-dependencies$|^dependency-groups$/.test(section)) {
          for (const m of line.matchAll(/["']([A-Za-z0-9][A-Za-z0-9._-]*)/g)) add(m[1], f);
        }
        if (inArray && line.includes("]")) inArray = false;
        if (/^tool\.poetry\.(dev-)?dependencies$|^tool\.poetry\.group\.[\w-]+\.dependencies$/.test(section)) {
          const kv = line.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)\s*=/);
          if (kv && kv[1] !== "python") add(kv[1], f);
        }
      }
    } else if (/^requirements[^/]*\.txt$/.test(f)) {
      for (const raw of read(join(cwd, f)).split("\n")) {
        const m = raw.trim().match(/^([A-Za-z0-9][A-Za-z0-9._-]*)/);
        if (m && !raw.trim().startsWith("-")) add(m[1], f);
      }
    } else if (base === "package.json" && !f.includes("node_modules/")) {
      try {
        const j = JSON.parse(read(join(cwd, f)));
        for (const k of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"])
          for (const name of Object.keys(j[k] ?? {})) add(name, f);
      } catch {}
    } else if (base === "Cargo.toml") {
      let section = "";
      for (const raw of read(join(cwd, f)).split("\n")) {
        const line = raw.replace(/#.*/, "").trim();
        const sec = line.match(/^\[([^\]]+)\]$/);
        if (sec) {
          section = sec[1];
          const sub = section.match(/(?:^|\.)(?:dev-|build-)?dependencies\.([\w-]+)$/);
          if (sub) add(sub[1], f);
          continue;
        }
        if (/(^|\.)(dev-|build-)?dependencies$/.test(section)) {
          const kv = line.match(/^([A-Za-z0-9_-]+)\s*=/);
          if (kv) add(kv[1], f);
        }
      }
    } else if (f === "go.mod") {
      for (const m of read(join(cwd, f)).matchAll(/^\s*(?:require\s+)?([\w.-]+\.[\w.-]+\/[^\s]+)\s+v[\d.]/gm)) add(m[1], f);
    }
  }
  return out;
}

export function detect(cwd: string): Detected {
  const files = repoFiles(cwd);
  const languages: Detected["languages"] = [];
  for (const p of PACKS.filter((x) => x.kind === "language")) {
    const n = files.filter((f) => p.ext!.some((e) => f.endsWith(e))).length;
    if (n) languages.push({ id: p.id, files: n });
  }
  const deps = manifestDeps(cwd, files);
  const packs: Detected["packs"] = [{ id: "base", why: "always on" }];
  for (const l of languages) packs.push({ id: l.id, why: `${l.files} ${packById(l.id)!.title} file${l.files === 1 ? "" : "s"}` });
  for (const p of PACKS.filter((x) => x.kind === "library")) {
    const hit = deps.filter((d) => p.deps!.includes(d.name));
    if (hit.length) packs.push({ id: p.id, why: `${hit.map((d) => d.name).join(", ")} in ${hit[0].manifest}` });
  }
  return { languages, deps, packs };
}

// Library packs the manifest now asks for that the rules file neither enables
// nor has declined (e.g. the payments pack once stripe is added).
export function newPacks(cwd: string, enabled: string[], declined: string[]): { id: string; why: string }[] {
  return detect(cwd).packs.filter((p) => !enabled.includes(p.id) && !declined.includes(p.id));
}

export const isManifest = (relPath: string) =>
  /(^|\/)(package\.json|Cargo\.toml)$/.test(relPath) || /^(pyproject\.toml|requirements[^/]*\.txt|go\.mod)$/.test(relPath);

