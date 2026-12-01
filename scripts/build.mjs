// Full build: clean dist/, compile TypeScript, bundle the ExtendScript host library.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkAndBundle } from "./build-host.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");

// The live host bundle may be loaded in Premiere right now; rebuilding in place is fine
// because the client re-hashes the file and hot-loads the new version on the next call.
for (const entry of fs.existsSync(dist) ? fs.readdirSync(dist) : []) {
  if (entry === "host.jsx" || entry === "host.meta.json") continue;
  fs.rmSync(path.join(dist, entry), { recursive: true, force: true });
}

const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
execFileSync(process.execPath, [tsc, "-p", path.join(root, "tsconfig.json")], { stdio: "inherit", cwd: root });

const res = checkAndBundle({ write: true });
if (res.problems.length) {
  console.error(`host: ${res.problems.length} problem(s)`);
  for (const p of res.problems) console.error("  " + p);
  process.exit(1);
}
console.log(`build ok: dist/ (${res.functions.length} host functions, hash ${res.hash})`);
