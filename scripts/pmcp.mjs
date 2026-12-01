#!/usr/bin/env node
// Developer CLI that talks to the bridge directly (no MCP client needed).
//
//   node scripts/pmcp.mjs status
//   node scripts/pmcp.mjs eval "app.version"
//   node scripts/pmcp.mjs call <host_function> '{"json":"args"}'      (or @args.json)
//   node scripts/pmcp.mjs reflect "app.project"  [--values]
//   node scripts/pmcp.mjs reload-panel
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const clientFile = path.join(root, "dist", "bridge", "client.js");
if (!fs.existsSync(clientFile)) {
  console.error("dist/ is missing. Run `npm run build` first.");
  process.exit(1);
}
const { BridgeClient } = await import(pathToFileURL(clientFile).href);

const [cmd, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith("--")));
const pos = rest.filter((a) => !a.startsWith("--"));

function readArgs(text) {
  if (!text) return {};
  if (text.startsWith("@")) return JSON.parse(fs.readFileSync(text.slice(1), "utf8"));
  return JSON.parse(text);
}

const bridge = new BridgeClient({ defaultTimeoutMs: Number(process.env.PMCP_TIMEOUT_MS || 60000) });
let code = 0;
try {
  if (cmd === "status") {
    const info = await bridge.connect();
    console.log(JSON.stringify({ ...info, token: undefined }, null, 2));
  } else if (cmd === "eval") {
    console.log(await bridge.evalRaw(pos[0] ?? ""));
  } else if (cmd === "call") {
    const data = await bridge.call(pos[0], readArgs(pos[1]));
    console.log(JSON.stringify(data, null, 2));
  } else if (cmd === "reflect") {
    const data = await bridge.call("inspect_dom_object", { expression: pos[0], include_values: flags.has("--values") });
    console.log(JSON.stringify(data, null, 2));
  } else if (cmd === "reload-panel") {
    await bridge.reloadPanel();
    console.log("panel reload requested");
  } else {
    console.error("usage: pmcp status | eval <script> | call <fn> [json|@file] | reflect <expr> [--values] | reload-panel");
    code = 2;
  }
} catch (err) {
  console.error(JSON.stringify({ error: { code: err.code || "ERROR", message: err.message, hint: err.hint, details: err.details } }, null, 2));
  code = 1;
} finally {
  bridge.close();
}
process.exit(code);
