#!/usr/bin/env node
// Development build for one tool group. Safe to run while other people build other groups.
//
//   node scripts/dev-build.mjs <group>
//
// Compiles all TypeScript (emitting even if some other file has errors) and rebuilds the host
// bundle (leaving out host files that fail the ES3 gates). Only problems in <group>'s own files
// are reported and reflected in the exit code:
//   src/tools/<group>.ts, src/lib/<group>*.ts, host/NN_<group>.jsx, tests/live/<group>.live.mjs
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkAndBundle } from "./build-host.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const group = process.argv[2];
if (!group) {
  console.error("usage: node scripts/dev-build.mjs <group>");
  process.exit(2);
}

const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
const res = spawnSync(process.execPath, [tsc, "-p", path.join(root, "tsconfig.json"), "--pretty", "false"], { cwd: root, encoding: "utf8" });
const tsLines = `${res.stdout || ""}${res.stderr || ""}`.split(/\r?\n/).filter(Boolean);
const mineTs = (line) => new RegExp(`src[\\\\/](tools[\\\\/]${group}\\.ts|lib[\\\\/]${group}[^\\\\/]*\\.ts)`).test(line);
const ownTs = tsLines.filter((l) => /error TS/.test(l) && mineTs(l));
const otherTs = tsLines.filter((l) => /error TS/.test(l) && !mineTs(l)).length;

const host = checkAndBundle({ write: true, tolerant: true });
const mineHost = (p) => new RegExp(`^\\d+_${group}\\.jsx:`).test(p);
const ownHost = host.problems.filter(mineHost);
const otherHost = host.problems.length - ownHost.length;

// Syntax-check the group's live spec.
const spec = path.join(root, "tests", "live", `${group}.live.mjs`);
let specProblem = "";
if (fs.existsSync(spec)) {
  const chk = spawnSync(process.execPath, ["--check", spec], { encoding: "utf8" });
  if (chk.status !== 0) specProblem = (chk.stderr || "").trim();
}

for (const l of ownTs) console.error(l);
for (const p of ownHost) console.error("host: " + p);
if (specProblem) console.error(specProblem);
const own = ownTs.length + ownHost.length + (specProblem ? 1 : 0);
console.log(
  `dev-build ${group}: ${own === 0 ? "ok" : own + " problem(s) in your files"}` +
    (otherTs || otherHost ? `  (ignored ${otherTs} TS error(s) and ${otherHost} host problem(s) in other groups' files)` : "") +
    `  | host hash ${host.hash}`,
);
process.exit(own === 0 ? 0 : 1);
