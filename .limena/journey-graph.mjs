// limena journey graph: which pages render the files this pull request changed.
//
// This file is written into your repository by limena's install action, as
// .limena/journey-graph.mjs, and runs on your CI runner as one step of the
// `journeys` job. It is yours: it changes only when you merge a change to it.
// limena's install action opens an update pull request when a new version
// exists, and you review and merge that like any other change.
//
// What it does:
//   1. Lists the files in your repository (skipping node_modules and folders
//      whose names start with a dot).
//   2. Reads your source files as TEXT and finds their import statements:
//      import … from "x", export … from "x", import("x"), require("x").
//      .svelte and .vue files: their <script> blocks; .astro: the frontmatter.
//   3. Resolves each import to a file the way your project does: relative
//      paths, tsconfig.json / jsconfig.json "baseUrl" and "paths", and the
//      workspace packages your package.json names. A package from
//      node_modules is not followed.
//   4. Walks the imports backwards from each changed file to the page and
//      layout files that use it, directly or through other files.
//   5. Writes limena-graph.json, and prints it in full, before anything is
//      sent. The job's next step sends it to limena with curl.
//
// What it never does:
//   - No network. It makes no request of any kind.
//   - No dependencies. It uses only node:fs and node:path.
//   - It never runs, evaluates or transforms your code, and it reads
//     tsconfig.json as JSON (comments stripped), never as code.
//
// What leaves your environment, in limena-graph.json: for each changed file,
// the names of the page and layout files that use it. Not their contents, not
// the files in between, not your import statements.
//
// Limits, each named in the output when reached, never silently cut. A
// changed file it could not finish tracing is listed under "untraced", and
// limena then also checks your program's top journeys for it: a file this
// cannot trace never narrows the check.
//
// Usage: node .limena/journey-graph.mjs --changed changed.txt --out limena-graph.json
//   changed.txt: one changed file name per line, relative to the repository root.

import { readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, posix, resolve as resolvePath } from "node:path";

export const VERSION = 1;

export const LIMITS = {
  /** Source files read. */
  filesRead: 20_000,
  /** Bytes per source file; a larger file is skipped and named in the log. */
  bytesPerFile: 1_000_000,
  /** Files from a changed file to a page. */
  depth: 25,
  /** Wall time, in milliseconds. */
  wallMs: 60_000,
  /** Entries listed while walking the folders. */
  filesListed: 500_000,
  /** Page files sent for one changed file. */
  routesPerFile: 200,
  /** Page file names sent in all. */
  routesTotal: 5_000,
  /** Changed files traced. */
  changedFiles: 3_000,
};

/** Read as source. Everything else can still be imported (a .css file), but
 *  has no imports of its own to read. */
const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|svelte|vue|astro|mdx)$/;
const TRY_EXT = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".svelte", ".vue", ".astro", ".mdx", ".json"];
/** Listed (so an import can resolve to them) but not read: build output and
 *  static files are not where a page's imports come from. */
const NOT_READ = new Set(["dist", "build", "out", "coverage", "public", "static"]);

/* ── Page and layout files ───────────────────────────────────────────
 * The same conventions limena's server reads from file names
 * (src/lib/prJourneySelection.ts, routesForFiles). A test holds the two to
 * the same answer for every path it knows. */

function under(file, roots) {
  for (const root of roots) {
    if (file.startsWith(root)) return file.slice(root.length);
    const i = file.indexOf(`/${root}`);
    if (i >= 0) return file.slice(i + root.length + 1);
  }
  return null;
}

function nextApp(file) {
  const rest = under(file, ["src/app/", "app/"]);
  if (rest === null) return false;
  const parts = rest.split("/");
  const name = parts.pop() ?? "";
  const kind = /^page\.(tsx|ts|jsx|js|mdx)$/.test(name) || /^(layout|template)\.(tsx|ts|jsx|js)$/.test(name);
  return kind && !parts.some((p) => p.startsWith("_"));
}

function nextPages(file) {
  const rest = under(file, ["src/pages/", "pages/"]);
  if (rest === null || !/\.(tsx|ts|jsx|js|mdx)$/.test(rest)) return false;
  const parts = rest.replace(/\.(tsx|ts|jsx|js|mdx)$/, "").split("/");
  if (parts[0] === "api") return false;
  if (parts.length === 1 && (parts[0] === "_app" || parts[0] === "_document")) return true;
  return !parts.some((p) => p.startsWith("_"));
}

function remix(file) {
  if (/(^|\/)app\/root\.(tsx|jsx|ts|js)$/.test(file)) return true;
  const rest = under(file, ["app/routes/"]);
  if (rest === null) return false;
  const slash = rest.indexOf("/");
  if (slash >= 0) return /^route\.(tsx|ts|jsx|js|mdx)$/.test(rest.slice(slash + 1));
  return /\.(tsx|ts|jsx|js|mdx|md)$/.test(rest);
}

function sveltekit(file) {
  const rest = under(file, ["src/routes/"]);
  if (rest === null) return false;
  const name = rest.split("/").pop() ?? "";
  return /^\+(page|layout)(\.server)?\.(svelte|ts|js)$/.test(name);
}

function astro(file) {
  const rest = under(file, ["src/pages/"]);
  if (rest === null || !/\.(astro|md|mdx)$/.test(rest)) return false;
  return !rest.replace(/\.(astro|md|mdx)$/, "").split("/").some((p) => p.startsWith("_"));
}

/** A page or layout file, by its name alone. */
export function isRouteFile(file) {
  return nextApp(file) || sveltekit(file) || remix(file) || astro(file) || nextPages(file);
}

/* ── Finding import specifiers ───────────────────────────────────────
 * A small tokenizer: it skips comments, strings, template literals and
 * regular expressions, and records the string after `from`, after a bare
 * `import`, and inside `import(` and `require(`. It never evaluates anything. */

const REGEX_AFTER_WORD = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);
const REGEX_AFTER_PUNCT = "(,=:[!&|?{};+-*%<>~^";

/** The text of a file that holds its imports. */
export function scriptOf(file, text) {
  if (/\.(vue|svelte)$/.test(file)) return scriptBlocks(text);
  if (file.endsWith(".astro")) {
    const m = /^\s*---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    return (m ? m[1] : "") + "\n;\n" + scriptBlocks(text);
  }
  if (file.endsWith(".mdx")) return withoutFences(text);
  return text;
}

/** The <script> blocks' contents. A single forward scan, so no input can
 *  make it slow (a regular expression here was quadratic on many unclosed
 *  `<script ` tags). */
function scriptBlocks(text) {
  const lower = text.toLowerCase();
  const out = [];
  let at = 0;
  for (;;) {
    const open = lower.indexOf("<script", at);
    if (open < 0) break;
    const after = lower[open + 7];
    if (after !== ">" && !/\s/.test(after ?? "")) { at = open + 7; continue; }
    const start = lower.indexOf(">", open + 7);
    if (start < 0) break;
    const end = lower.indexOf("</script", start + 1);
    if (end < 0) break;
    out.push(text.slice(start + 1, end));
    at = end + 8;
  }
  return out.join("\n;\n");
}

/** Markdown without its fenced code blocks, line by line. */
function withoutFences(text) {
  const out = [];
  let fence = null;
  for (const line of text.split("\n")) {
    const m = /^(```|~~~)/.exec(line);
    if (fence) { if (m && m[1] === fence) fence = null; continue; }
    if (m) { fence = m[1]; continue; }
    out.push(line);
  }
  return out.join("\n");
}

/** Every module specifier in a piece of JavaScript or TypeScript. */
export function findSpecifiers(code) {
  const specs = [];
  const n = code.length;
  let i = 0;
  let prev = "";            // the last token: a word, a punctuation mark, "str" or "num"
  let afterDot = false;     // the last token was "." (so a word is a property)
  let inModuleStmt = false; // inside an import/export statement, before its string
  let fromReady = false;    // the last token was that statement's `from`
  let call = 0;             // 1: saw import/require before "(", 2: saw the "("
  const templates = [];     // brace depth at each open ${ … }
  let depth = 0;

  const isIdStart = (c) => /[A-Za-z_$]/.test(c);
  const isId = (c) => /[\w$]/.test(c);
  const nextChar = (j) => {
    while (j < n && /\s/.test(code[j])) j++;
    return code[j] ?? "";
  };
  // A template literal's text from j (just inside a backtick, or just after
  // the `}` closing a ${ … }): where it ends, and whether it opened a ${.
  const templateText = (j) => {
    while (j < n) {
      const c = code[j];
      if (c === "\\") { j += 2; continue; }
      if (c === "`") return { at: j + 1, opened: false };
      if (c === "$" && code[j + 1] === "{") return { at: j + 2, opened: true };
      j++;
    }
    return { at: n, opened: false };
  };
  const token = (t) => {
    fromReady = false;
    if (call === 2 || (call === 1 && t !== "(")) call = 0;
    afterDot = t === ".";
    prev = t;
  };

  while (i < n) {
    const c = code[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "/" && code[i + 1] === "/") { const e = code.indexOf("\n", i); i = e < 0 ? n : e; continue; }
    if (c === "/" && code[i + 1] === "*") { const e = code.indexOf("*/", i + 2); i = e < 0 ? n : e + 2; continue; }
    if (c === "'" || c === '"') {
      let j = i + 1;
      let value = "";
      while (j < n && code[j] !== c && code[j] !== "\n") {
        if (code[j] === "\\") { value += code[j + 1] ?? ""; j += 2; continue; }
        value += code[j++];
      }
      i = j + 1;
      const bare = inModuleStmt && prev === "import"; // import "./side-effect.css"
      if (fromReady || call === 2 || bare) specs.push(value);
      if (fromReady || bare) inModuleStmt = false;
      fromReady = false;
      call = 0;
      afterDot = false;
      prev = "str";
      continue;
    }
    if (c === "`") {
      const r = templateText(i + 1);
      i = r.at;
      if (r.opened) templates.push(depth);
      token("str");
      continue;
    }
    if (c === "/" && (prev === "" || REGEX_AFTER_PUNCT.includes(prev) || REGEX_AFTER_WORD.has(prev))) {
      let j = i + 1;
      let cls = false;
      while (j < n && code[j] !== "\n") {
        const d = code[j];
        if (d === "\\") { j += 2; continue; }
        if (d === "[") cls = true;
        else if (d === "]") cls = false;
        else if (d === "/" && !cls) break;
        j++;
      }
      j++;
      while (j < n && isId(code[j])) j++;
      i = j;
      token("num");
      continue;
    }
    if (isIdStart(c)) {
      let j = i + 1;
      while (j < n && isId(code[j])) j++;
      const word = code.slice(i, j);
      i = j;
      if (!afterDot) {
        if (word === "import" && nextChar(i) === "(") { token(word); call = 1; continue; }
        if (word === "import" && nextChar(i) !== ".") { token(word); inModuleStmt = true; continue; }
        if (word === "export") { token(word); inModuleStmt = true; continue; }
        if (word === "require" && nextChar(i) === "(") { token(word); call = 1; continue; }
        if (word === "from" && inModuleStmt) { token(word); fromReady = true; continue; }
      }
      token(word);
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w.]/.test(code[j])) j++;
      i = j;
      token("num");
      continue;
    }
    // Punctuation, one character at a time.
    i++;
    if (c === "(" && call === 1) { call = 2; afterDot = false; prev = c; continue; }
    if (c === ";") inModuleStmt = false;
    if (c === "{") depth++;
    if (c === "}") {
      if (templates.length > 0 && templates[templates.length - 1] === depth) {
        templates.pop();
        const r = templateText(i);
        i = r.at;
        if (r.opened) templates.push(depth);
        token("str");
        continue;
      }
      depth--;
    }
    token(c);
  }
  return specs;
}

/* ── Resolving a specifier to a file ─────────────────────────────────── */

/** JSON with comments and trailing commas, as tsconfig.json allows. Null
 *  when it still does not parse. Never evaluated as code. */
export function parseJsonc(text) {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2);
      i = e < 0 ? n : e + 2;
    } else if (c === ",") {
      let j = i + 1;
      while (j < n && /\s/.test(text[j])) j++;
      if (text[j] !== "}" && text[j] !== "]") out += c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  try { return JSON.parse(out); } catch { return null; }
}

const dirOf = (file) => posix.dirname(file) === "." ? "" : posix.dirname(file);

/** A path inside the repository, or null when it leaves it. */
function inside(path) {
  const p = posix.normalize(path).replace(/^\.\//, "").replace(/\/$/, "");
  if (p === ".." || p.startsWith("../") || p.startsWith("/")) return null;
  return p === "." ? "" : p;
}

/**
 * Resolves import specifiers the way the project does. `files` is every
 * listed file (a Set of repository-relative names); `readText` reads one of
 * them, or answers null.
 *
 * resolve() answers { file } for a file in the repository, { unresolved }
 * for something that looks like the project's own code but is not there
 * (an alias this does not know, a generated file), or null for what is not
 * the project's code: a package from node_modules, node:fs, a URL.
 */
export function makeResolver(files, readText) {
  const json = (file) => {
    const t = files.has(file) ? readText(file) : null;
    return t === null ? null : parseJsonc(t);
  };

  const tryFile = (base) => {
    if (base === null) return null;
    if (files.has(base)) return base;
    const js = /\.(js|jsx|mjs|cjs)$/.exec(base);
    if (js) {
      const stem = base.slice(0, -js[0].length);
      const ts = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] }[js[0]];
      for (const e of ts) if (files.has(stem + e)) return stem + e;
    }
    for (const e of TRY_EXT) if (files.has(base + e)) return base + e;
    const index = base === "" ? "index" : `${base}/index`;
    for (const e of TRY_EXT) if (files.has(index + e)) return index + e;
    return null;
  };

  // tsconfig.json / jsconfig.json: baseUrl and paths, following relative
  // `extends` and, for a solution-style file with neither, its references.
  const configs = new Map();
  const loadConfig = (file, hops = 0) => {
    if (configs.has(file)) return configs.get(file);
    configs.set(file, null); // a cycle reads as nothing
    const raw = json(file);
    let out = null;
    if (raw && typeof raw === "object") {
      const dir = dirOf(file);
      out = { baseUrl: null, paths: null, pathsBase: dir };
      const parents = typeof raw.extends === "string" ? [raw.extends] : Array.isArray(raw.extends) ? raw.extends : [];
      for (const p of parents) {
        if (hops >= 5 || typeof p !== "string" || !p.startsWith(".")) continue;
        const target = inside(posix.join(dir, p));
        const f = target === null ? null : files.has(target) ? target : files.has(`${target}.json`) ? `${target}.json` : null;
        const parent = f ? loadConfig(f, hops + 1) : null;
        if (parent) out = { ...out, ...Object.fromEntries(Object.entries(parent).filter(([, v]) => v !== null)) };
      }
      const co = raw.compilerOptions && typeof raw.compilerOptions === "object" ? raw.compilerOptions : {};
      if (typeof co.baseUrl === "string") out.baseUrl = inside(posix.join(dir, co.baseUrl));
      if (co.paths && typeof co.paths === "object") { out.paths = co.paths; out.pathsBase = dir; }
      if (out.baseUrl === null && out.paths === null && Array.isArray(raw.references) && hops < 5) {
        for (const ref of raw.references) {
          const p = ref && typeof ref.path === "string" ? inside(posix.join(dir, ref.path)) : null;
          if (p === null) continue;
          const f = p.endsWith(".json") ? p : `${p === "" ? "" : `${p}/`}tsconfig.json`;
          const r = files.has(f) ? loadConfig(f, hops + 1) : null;
          if (r && (r.baseUrl !== null || r.paths !== null)) { out = r; break; }
        }
      }
    }
    configs.set(file, out);
    return out;
  };
  const nearest = new Map();
  const configFor = (dir) => {
    if (nearest.has(dir)) return nearest.get(dir);
    let found = null;
    for (const name of ["tsconfig.json", "jsconfig.json"]) {
      const f = dir === "" ? name : `${dir}/${name}`;
      if (files.has(f)) { found = loadConfig(f); if (found) break; }
    }
    if (!found && dir !== "") found = configFor(dirOf(dir));
    nearest.set(dir, found);
    return found;
  };

  // Workspace packages: package.json "workspaces", or pnpm-workspace.yaml.
  const packages = new Map(); // name -> folder
  {
    const patterns = [];
    const rootPkg = json("package.json");
    const ws = rootPkg && (Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : rootPkg.workspaces?.packages);
    if (Array.isArray(ws)) patterns.push(...ws.filter((p) => typeof p === "string"));
    const pnpm = files.has("pnpm-workspace.yaml") ? readText("pnpm-workspace.yaml") : null;
    if (pnpm) for (const m of pnpm.matchAll(/^\s*-\s*['"]?([^'"#\n]+?)['"]?\s*$/gm)) patterns.push(m[1]);
    const manifests = [...files].filter((f) => f.endsWith("/package.json"));
    for (const raw of patterns) {
      if (raw.startsWith("!")) continue;
      const p = raw.replace(/^\.\//, "").replace(/\/$/, "");
      const deep = p.endsWith("/**");
      const one = !deep && p.endsWith("/*");
      const prefix = deep ? p.slice(0, -3) : one ? p.slice(0, -2) : p;
      for (const m of manifests) {
        const dir = dirOf(m);
        const ok = deep ? dir.startsWith(`${prefix}/`)
          : one ? dir.startsWith(`${prefix}/`) && !dir.slice(prefix.length + 1).includes("/")
          : dir === prefix;
        if (!ok) continue;
        const pkg = json(m);
        if (pkg && typeof pkg.name === "string" && !packages.has(pkg.name)) packages.set(pkg.name, dir);
      }
    }
  }
  const packageEntry = (dir) => {
    const pkg = json(`${dir}/package.json`) ?? {};
    const exp = typeof pkg.exports === "string" ? pkg.exports
      : pkg.exports && typeof pkg.exports["."] === "string" ? pkg.exports["."]
      : pkg.exports?.["."]?.import ?? pkg.exports?.["."]?.default;
    // Source before build output: a workspace package's `main` is often dist/.
    for (const field of [pkg.source, null, pkg.module, pkg.main, exp]) {
      const hit = field === null
        ? tryFile(`${dir}/src/index`) ?? tryFile(`${dir}/index`)
        : typeof field === "string" ? tryFile(inside(posix.join(dir, field))) : null;
      if (hit) return hit;
    }
    return null;
  };

  const lastName = (spec) => (spec.split("/").filter(Boolean).pop() ?? "").replace(/\.[^.]+$/, "");
  const PACKAGE = /^(@[\w.-]+\/)?[\w][\w.-]*(\/|$)/;

  return function resolve(spec, from) {
    // "./x.svg?raw" is ./x.svg; a leading # is a subpath import (#components/x).
    const s = spec.slice(0, 1) + spec.slice(1).split(/[?#]/)[0];
    if (s === "" || /^[a-z][a-z0-9+.-]*:/i.test(s)) return null; // node:fs, virtual:x, https://…
    const miss = { unresolved: true, name: lastName(s) };
    if (s.startsWith(".")) {
      const base = inside(posix.join(dirOf(from), s));
      if (base === null) return null;
      const f = tryFile(base);
      return f ? { file: f } : miss;
    }
    if (s.startsWith("/")) {
      // A bundler's root-relative import, or a file served from public/.
      const f = tryFile(inside(s.slice(1))) ?? tryFile(inside(`public${s}`));
      return f ? { file: f } : null;
    }
    const cfg = configFor(dirOf(from));
    if (cfg?.paths) {
      let best = null;
      for (const [pattern, targets] of Object.entries(cfg.paths)) {
        if (!Array.isArray(targets)) continue;
        const star = pattern.indexOf("*");
        const prefix = star < 0 ? pattern : pattern.slice(0, star);
        const suffix = star < 0 ? "" : pattern.slice(star + 1);
        const hit = star < 0 ? s === pattern : s.startsWith(prefix) && s.endsWith(suffix) && s.length >= prefix.length + suffix.length;
        if (hit && (!best || prefix.length > best.prefix.length)) {
          best = { prefix, targets, rest: star < 0 ? "" : s.slice(prefix.length, s.length - suffix.length) };
        }
      }
      if (best) {
        const base = cfg.baseUrl ?? cfg.pathsBase;
        for (const t of best.targets) {
          if (typeof t !== "string") continue;
          const f = tryFile(inside(posix.join(base, t.replace("*", best.rest))));
          if (f) return { file: f };
        }
        return miss;
      }
    }
    if (cfg?.baseUrl !== null && cfg?.baseUrl !== undefined) {
      const f = tryFile(inside(posix.join(cfg.baseUrl, s)));
      if (f) return { file: f };
    }
    if (s === "$lib" || s.startsWith("$lib/")) {
      const f = tryFile(inside(`src/lib${s.slice(4)}`));
      return f ? { file: f } : miss;
    }
    for (const [name, dir] of packages) {
      if (s === name) { const f = packageEntry(dir); return f ? { file: f } : miss; }
      if (s.startsWith(`${name}/`)) {
        const sub = s.slice(name.length + 1);
        const f = tryFile(inside(`${dir}/${sub}`)) ?? tryFile(inside(`${dir}/src/${sub}`));
        return f ? { file: f } : miss;
      }
    }
    // A package from node_modules is not the project's code. Anything that
    // cannot be a package name (@/x, ~/x, #x) is an alias this did not know.
    return PACKAGE.test(s) ? null : miss;
  };
}

/* ── The graph ───────────────────────────────────────────────────────── */

/** Every file under root, relative and in a stable order. Skips
 *  node_modules, folders whose names start with a dot, and symbolic links. */
export function listFiles(root, state) {
  const out = [];
  const stack = [""];
  while (stack.length > 0) {
    if (state.now() > state.deadline) { state.hit("time"); break; }
    const dir = stack.pop();
    let entries;
    try { entries = readdirSync(dir === "" ? root : join(root, dir), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      const rel = dir === "" ? e.name : `${dir}/${e.name}`;
      if (e.isDirectory()) stack.push(rel);
      else if (e.isFile()) {
        if (out.length >= state.limits.filesListed) { state.hit("files_listed"); return out.sort(); }
        out.push(rel);
      }
    }
  }
  return out.sort();
}

/** Read for imports: source files, outside build output and static files. */
function readable(file) {
  if (!SOURCE.test(file)) return false;
  const parts = file.split("/");
  return !NOT_READ.has(parts[0]) && !parts.includes("dist");
}

/** The names an import of this file might use: its own, or its folder's
 *  for an index file. */
function namesOf(file) {
  const base = posix.basename(file).replace(/\.[^.]+$/, "");
  return base === "index" ? [base, posix.basename(dirOf(file))] : [base];
}

/**
 * Traces each changed file to the page and layout files that use it.
 * Returns what is sent (`result`) and what is only printed (`skipped`).
 */
export function buildGraph({ root, changed, limits = LIMITS, now = Date.now }) {
  const deadline = now() + limits.wallMs;
  const limitsHit = new Set();
  const state = { limits, deadline, now, hit: (l) => limitsHit.add(l) };

  const listed = listFiles(root, state);
  const listingCut = limitsHit.has("files_listed") ? "files_listed" : limitsHit.has("time") ? "time" : null;
  const files = new Set(listed);
  const readText = (f) => { try { return readFileSync(join(root, f), "utf8"); } catch { return null; } };
  const resolve = makeResolver(files, readText);

  const importers = new Map();
  const unresolvedNames = new Set();
  const skipped = [];
  let unresolved = 0;
  let filesRead = 0;
  let stoppedBy = limitsHit.has("time") ? "time" : limitsHit.has("files_listed") ? "files_listed" : null;
  for (const f of listed) {
    if (stoppedBy) break;
    if (!readable(f)) continue;
    if (now() > deadline) { stoppedBy = "time"; break; }
    if (filesRead >= limits.filesRead) { stoppedBy = "files_read"; break; }
    let size;
    try { size = statSync(join(root, f)).size; } catch { continue; }
    if (size > limits.bytesPerFile) { skipped.push(f); limitsHit.add("file_size"); continue; }
    const text = readText(f);
    if (text === null) continue;
    filesRead++;
    for (const spec of findSpecifiers(scriptOf(f, text))) {
      const r = resolve(spec, f);
      if (!r) continue;
      if (r.unresolved) { unresolved++; if (r.name) unresolvedNames.add(r.name); continue; }
      if (r.file === f) continue;
      let set = importers.get(r.file);
      if (!set) importers.set(r.file, (set = new Set()));
      set.add(f);
    }
  }
  if (stoppedBy) limitsHit.add(stoppedBy);

  // No prototype: a changed file named "__proto__" or "constructor" is a key
  // like any other.
  const reachedBy = Object.create(null);
  const untraced = Object.create(null);
  let total = 0;
  const wanted = [...new Set(changed.map((c) => c.replace(/^\.\//, "")).filter((c) => c !== ""))];
  wanted.forEach((c, index) => {
    if (index >= limits.changedFiles) { untraced[c] = "changed_files"; limitsHit.add("changed_files"); return; }
    if (!files.has(c)) {
      // Removed by this change, or in a folder never listed (node_modules,
      // .github). Unless the listing itself was cut short: then it may be a
      // file the listing never reached.
      if (listingCut) untraced[c] = listingCut;
      return;
    }
    if (!stoppedBy && now() > deadline) { stoppedBy = "time"; limitsHit.add("time"); }

    const visited = new Set([c]);
    const routes = new Set();
    let frontier = [c];
    let hops = 0;
    let cut = false;
    while (frontier.length > 0 && !(stoppedBy === "time" && now() > deadline)) {
      const next = [];
      for (const f of frontier) {
        for (const imp of importers.get(f) ?? []) {
          if (visited.has(imp)) continue;
          visited.add(imp);
          next.push(imp);
          if (isRouteFile(imp)) routes.add(imp);
        }
      }
      hops++;
      if (hops >= limits.depth && next.some((f) => [...(importers.get(f) ?? [])].some((x) => !visited.has(x)))) { cut = true; break; }
      frontier = next;
    }

    const sorted = [...routes].sort();
    const room = Math.max(0, Math.min(limits.routesPerFile, limits.routesTotal - total));
    if (sorted.length > 0 && room > 0) { reachedBy[c] = sorted.slice(0, room); total += reachedBy[c].length; }

    let reason = stoppedBy;
    if (!reason && cut) { reason = "depth"; limitsHit.add("depth"); }
    if (!reason && sorted.length > room) { reason = "routes"; limitsHit.add("routes"); }
    // Whether or not it reached a page: an import this could not resolve, or a
    // file it could not read, may lead to it from a page it never reached.
    // Untraced, so limena adds the top journeys rather than trusting a
    // partial answer.
    if (!reason) {
      const names = new Set([...visited].flatMap(namesOf));
      if ([...unresolvedNames].some((n) => names.has(n))) reason = "unresolved_import";
      else if (skipped.length > 0) reason = "file_size";
    }
    if (reason) untraced[c] = reason;
  });

  return {
    result: {
      version: VERSION,
      reached_by: reachedBy,
      untraced,
      files_read: filesRead,
      unresolved,
      limits_hit: [...limitsHit].sort(),
    },
    skipped,
  };
}

/* ── Running it ──────────────────────────────────────────────────────── */

const SAYS = {
  files_read: `it read its limit of ${LIMITS.filesRead.toLocaleString("en-US")} files`,
  files_listed: `it listed its limit of ${LIMITS.filesListed.toLocaleString("en-US")} files`,
  time: `it ran for its limit of ${LIMITS.wallMs / 1000} seconds`,
  depth: `an import chain was longer than ${LIMITS.depth} files`,
  file_size: "a file larger than 1 MB was skipped",
  routes: `a file is used by more than ${LIMITS.routesPerFile} pages`,
  changed_files: `more than ${LIMITS.changedFiles.toLocaleString("en-US")} files changed`,
};

function main(argv) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const changedPath = arg("--changed");
  const outPath = arg("--out") ?? "limena-graph.json";
  const root = resolvePath(arg("--root") ?? ".");
  if (!changedPath) throw new Error("usage: node .limena/journey-graph.mjs --changed changed.txt [--out limena-graph.json]");
  const changed = readFileSync(changedPath, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);

  const started = Date.now();
  const { result, skipped } = buildGraph({ root, changed });
  const text = JSON.stringify(result, null, 2) + "\n";
  writeFileSync(outPath, text);

  const lines = [`limena journey graph v${VERSION}: read ${result.files_read} source files in ${((Date.now() - started) / 1000).toFixed(1)}s.`];
  for (const f of skipped) lines.push(`Skipped, larger than 1 MB: ${f}`);
  for (const l of result.limits_hit) {
    lines.push(`Limit reached: ${SAYS[l] ?? l}. The files it could not finish tracing are listed under "untraced",`);
    lines.push("and limena also checks your top journeys for them.");
  }
  lines.push(`This is everything the next step sends to limena from the graph (${outPath}):`);
  process.stdout.write(lines.join("\n") + "\n" + text);
}

/** Run as a command, not imported (by the tests). Real paths on both sides:
 *  under a symbolic link the two spellings differ, and the script would
 *  otherwise exit 0 having done nothing. */
function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(decodeURIComponent(new URL(import.meta.url).pathname));
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`limena journey graph failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
