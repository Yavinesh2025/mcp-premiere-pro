#!/usr/bin/env node
// Local CI.
//
//   node scripts/ci.mjs --quick   host gates + typecheck (the pre-commit hook)
//   node scripts/ci.mjs           host gates, lint, typecheck, build, unit tests, docs check
//
// Each step prints one status line with its duration. The run stops at the first failure and
// prints that step's output. A full pass writes .ci/last-pass.json with the commit it passed
// for; scripts/deploy.mjs refuses to release anything else. Git is only read, never written.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkAndBundle } from "./build-host.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const unknown = args.filter((a) => a !== "--quick");
if (unknown.length) {
  console.error(`ci: unknown argument ${unknown.join(" ")}\nusage: node scripts/ci.mjs [--quick]`);
  process.exit(2);
}
const quick = args.includes("--quick");

// CI must judge the repository, not the developer's shell: drop the switches that relax the
// registry (PMCP_DEV, PMCP_TEST_GROUPS) or hide tools.
const DEV_SWITCHES = ["PMCP_DEV", "PMCP_TEST_GROUPS", "PMCP_TOOLSETS", "PMCP_DISABLE_TOOLS", "PMCP_READ_ONLY", "PMCP_NO_SCRIPTS", "PMCP_NO_DESTRUCTIVE"];
for (const key of DEV_SWITCHES) delete process.env[key];

/** Run a Node script of this repo or of node_modules and capture its output. */
function node(script, scriptArgs = []) {
  const file = path.join(root, script);
  if (!fs.existsSync(file)) return { ok: false, output: `${script} not found. Run \`npm install\`.` };
  const res = spawnSync(process.execPath, [file, ...scriptArgs], { cwd: root, env: process.env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const output = `${res.stdout || ""}${res.stderr || ""}`.trimEnd();
  if (res.error) return { ok: false, output: `${output}\n${res.error.message}`.trim() };
  return { ok: res.status === 0, output };
}

function git(gitArgs) {
  const res = spawnSync("git", gitArgs, { cwd: root, encoding: "utf8" });
  return { ok: !res.error && res.status === 0, out: (res.stdout || "").trim() };
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;
/** The last output line matching `pattern`, without colour codes, for the status line. */
const lastLine = (output, pattern) =>
  output
    .replace(ANSI, "")
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/\s+/g, " "))
    .filter((l) => pattern.test(l))
    .pop();

const steps = {
  host: {
    name: "host gates",
    run() {
      const res = checkAndBundle({ write: false });
      return {
        ok: res.problems.length === 0,
        output: res.problems.map((p) => "  " + p).join("\n"),
        info: `${res.files.length} files, ${res.functions.length} functions`,
      };
    },
  },
  lint: { name: "lint", run: () => node("node_modules/eslint/bin/eslint.js", ["."]) },
  typecheck: { name: "typecheck", run: () => node("node_modules/typescript/bin/tsc", ["--noEmit", "-p", "tsconfig.json", "--pretty", "false"]) },
  build: {
    name: "build",
    run() {
      const res = node("scripts/build.mjs");
      return { ...res, info: res.ok ? lastLine(res.output, /^build ok/)?.replace(/^build ok:\s*(?:dist\/\s*)?\(?/, "").replace(/\)$/, "") : undefined };
    },
  },
  test: {
    name: "unit tests",
    run() {
      const res = node("node_modules/vitest/vitest.mjs", ["run"]);
      return { ...res, info: lastLine(res.output, /^Tests\s/)?.replace(/^Tests\s*/, "") };
    },
  },
  docs: {
    name: "docs up to date",
    run() {
      const res = node("scripts/gen-docs.mjs", ["--check"]);
      return { ...res, info: res.ok ? "docs/TOOLS.md" : undefined };
    },
  },
};

const plan = quick ? [steps.host, steps.typecheck] : [steps.host, steps.lint, steps.typecheck, steps.build, steps.test, steps.docs];
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
const mode = quick ? "quick" : "full";
const startedAt = Date.now();

for (const step of plan) {
  const t0 = Date.now();
  let res;
  try {
    res = step.run();
  } catch (err) {
    res = { ok: false, output: err?.stack || String(err) };
  }
  console.log(`${res.ok ? "PASS" : "FAIL"}  ${step.name.padEnd(16)} ${seconds(Date.now() - t0).padStart(7)}${res.info ? `  (${res.info})` : ""}`);
  if (!res.ok) {
    if (res.output) console.log("\n" + res.output + "\n");
    console.log(`CI FAILED (${mode}) at: ${step.name}`);
    process.exit(1);
  }
}

if (quick) {
  console.log(`CI OK (quick, ${seconds(Date.now() - startedAt)})`);
  process.exit(0);
}

// ---- full pass: record what passed ---------------------------------------------------------
const { loadToolDefs } = await import(pathToFileURL(path.join(root, "dist", "registry.js")).href);
const tools = (await loadToolDefs()).length;
const head = git(["rev-parse", "HEAD"]);
const status = git(["status", "--porcelain"]);
const record = {
  commit: head.ok ? head.out : null,
  // Unknown state counts as dirty: a deploy must never rest on a guess.
  dirty: !status.ok || status.out.length > 0,
  tools,
  time: new Date().toISOString(),
};
fs.mkdirSync(path.join(root, ".ci"), { recursive: true });
fs.writeFileSync(path.join(root, ".ci", "last-pass.json"), JSON.stringify(record, null, 2) + "\n");

console.log(`CI OK (full, ${seconds(Date.now() - startedAt)}): ${tools} tools, commit ${record.commit ? record.commit.slice(0, 12) : "none"}${record.dirty ? " + uncommitted changes" : ""} -> .ci/last-pass.json`);
if (record.dirty) console.log("Note: the working tree has uncommitted changes; commit and run CI again before deploying.");
