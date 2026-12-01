// Builds dist/host.jsx from host/*.jsx and enforces the rules ExtendScript (ES3) needs.
//
//   node scripts/build-host.mjs            build + check
//   node scripts/build-host.mjs --check    check only (used by the pre-commit hook)
//
// Gates:
//   1. ASCII only (ExtendScript's file decoding is locale dependent; \uXXXX escapes are safe)
//   2. parses as ES3: no let/const/arrow functions/template strings/trailing commas,
//      no reserved words as identifiers or property names
//   3. no ES5+ runtime helpers that ExtendScript lacks (use the P.* helpers instead)
//   4. no nested ternary without parentheses (ExtendScript mis-associates them)
//   5. every P.fn.<name> is defined exactly once
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as acorn from "acorn";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hostDir = path.join(root, "host");
const outFile = path.join(root, "dist", "host.jsx");
const metaFile = path.join(root, "dist", "host.meta.json");

const BANNED_METHODS = new Set(["forEach", "map", "filter", "reduce", "reduceRight", "some", "every", "trim", "bind", "includes", "startsWith", "endsWith", "padStart", "padEnd", "repeat", "find", "findIndex", "flat", "flatMap"]);
const BANNED_GLOBALS = new Set(["JSON", "Promise", "Symbol", "Map", "Set", "WeakMap", "console", "require", "window"]);
const BANNED_STATIC = new Set(["Object.keys", "Object.assign", "Object.values", "Object.entries", "Array.isArray", "Array.from", "Date.now", "Number.isFinite", "Number.isInteger", "Number.isNaN"]);

function walk(node, visit) {
  if (!node || typeof node.type !== "string") return;
  visit(node);
  for (const key of Object.keys(node)) {
    const v = node[key];
    if (Array.isArray(v)) v.forEach((c) => walk(c, visit));
    else if (v && typeof v.type === "string") walk(v, visit);
  }
}

export function checkHostFile(file, source) {
  const problems = [];
  const rel = path.basename(file);
  const at = (pos) => {
    const before = source.slice(0, pos);
    const line = before.split("\n").length;
    return `${rel}:${line}`;
  };

  // eslint-disable-next-line no-control-regex
  const nonAscii = /[^\x09\x0a\x0d\x20-\x7e]/g;
  let m;
  while ((m = nonAscii.exec(source))) {
    problems.push(`${at(m.index)} non-ASCII character U+${m[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")} (use a \\uXXXX escape)`);
    if (problems.length > 20) break;
  }

  let ast;
  try {
    ast = acorn.parse(source, {
      ecmaVersion: 3,
      sourceType: "script",
      allowReserved: "never",
      preserveParens: true,
      onTrailingComma: (pos) => problems.push(`${at(pos)} trailing comma (ExtendScript rejects it)`),
    });
  } catch (err) {
    problems.push(`${at(err.pos ?? 0)} not valid ES3: ${err.message}`);
    return { problems, functions: [] };
  }

  const functions = [];
  const unwrap = (n) => {
    while (n && n.type === "ParenthesizedExpression") n = n.expression;
    return n;
  };
  walk(ast, (node) => {
    // ExtendScript parses a ? x : b ? y : z as (a ? x : b) ? y : z. Demand parentheses.
    if (node.type === "ConditionalExpression") {
      for (const part of [node.test, node.consequent, node.alternate]) {
        if (part.type === "ConditionalExpression") {
          problems.push(`${at(part.start)} nested ternary without parentheses (ExtendScript mis-associates it; use if/else or wrap it in parentheses)`);
        }
      }
    }
    if (node.type === "CallExpression" && node.callee.type === "MemberExpression" && !node.callee.computed) {
      const prop = node.callee.property.name;
      const obj = unwrap(node.callee.object);
      const objName = obj.type === "Identifier" ? obj.name : null;
      if (BANNED_METHODS.has(prop) && objName !== "P") {
        problems.push(`${at(node.start)} .${prop}() does not exist in ExtendScript (use P.${prop === "forEach" ? "each" : prop})`);
      }
      if (objName && BANNED_STATIC.has(`${objName}.${prop}`)) {
        problems.push(`${at(node.start)} ${objName}.${prop}() does not exist in ExtendScript`);
      }
    }
    if (node.type === "MemberExpression" && node.object.type === "Identifier" && BANNED_GLOBALS.has(node.object.name)) {
      problems.push(`${at(node.start)} ${node.object.name} does not exist in ExtendScript${node.object.name === "JSON" ? " (use P.json)" : ""}`);
    }
    // P.fn.<name> = function ...
    if (
      node.type === "AssignmentExpression" &&
      node.left.type === "MemberExpression" &&
      !node.left.computed &&
      node.left.object.type === "MemberExpression" &&
      !node.left.object.computed &&
      node.left.object.object.type === "Identifier" &&
      node.left.object.object.name === "P" &&
      node.left.object.property.name === "fn"
    ) {
      functions.push({ name: node.left.property.name, where: at(node.start) });
    }
  });
  return { problems, functions };
}

/**
 * tolerant=true (development): files that fail the gates are left out of the bundle instead
 * of blocking it, so several people can work on different host files against one Premiere.
 */
export function checkAndBundle({ write = true, tolerant = false } = {}) {
  const files = fs
    .readdirSync(hostDir)
    .filter((f) => f.endsWith(".jsx"))
    .sort();
  const problems = [];
  const seen = new Map();
  const parts = [];
  const skipped = [];
  for (const f of files) {
    const full = path.join(hostDir, f);
    const source = fs.readFileSync(full, "utf8").replace(/^\uFEFF/, "");
    const res = checkHostFile(full, source);
    const fileProblems = [...res.problems];
    for (const fn of res.functions) {
      if (seen.has(fn.name)) fileProblems.push(`${fn.where} P.fn.${fn.name} is already defined at ${seen.get(fn.name)}`);
      else seen.set(fn.name, fn.where);
    }
    problems.push(...fileProblems);
    if (tolerant && fileProblems.length) {
      skipped.push(f);
      continue;
    }
    // Each file loads inside its own try/catch: a load-time error in one group must not
    // stop the others from registering. Errors are kept for get_bridge_status/ping.
    parts.push(
      `// ======== ${f} ========\ntry {\n${source.trimEnd()}\n} catch (pmcpLoadError) {\n` +
        `  if (typeof $._pmcp !== "undefined") { if (!$._pmcp.loadErrors) { $._pmcp.loadErrors = []; } ` +
        `$._pmcp.loadErrors.push(${JSON.stringify(f)} + ": " + pmcpLoadError.message + " (line " + pmcpLoadError.line + ")"); }\n}\n`,
    );
  }
  const bundle = `if (typeof $._pmcp !== "undefined") { $._pmcp.loadErrors = []; }\n` + parts.join("\n");
  const hash = crypto.createHash("sha256").update(bundle).digest("hex").slice(0, 16);
  const functions = [...seen.keys()].sort();
  if (write && (tolerant || problems.length === 0)) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    // Write-then-rename so a reader (Premiere's $.evalFile) never sees a half-written bundle.
    const tmp = `${outFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, bundle);
    fs.renameSync(tmp, outFile);
    fs.writeFileSync(metaFile, JSON.stringify({ hash, files: files.filter((f) => !skipped.includes(f)), functions }, null, 2));
  }
  return { problems, files, functions, hash, bytes: bundle.length, skipped };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const checkOnly = process.argv.includes("--check");
  const res = checkAndBundle({ write: !checkOnly });
  if (res.problems.length) {
    console.error(`host: ${res.problems.length} problem(s)`);
    for (const p of res.problems) console.error("  " + p);
    process.exit(1);
  }
  console.log(`host: ${res.files.length} files, ${res.functions.length} functions, ${(res.bytes / 1024).toFixed(1)} KB${checkOnly ? " (check only)" : " -> dist/host.jsx"}`);
}
