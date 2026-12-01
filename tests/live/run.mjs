#!/usr/bin/env node
// Live test suite: drives the real MCP server (over stdio) against a running Premiere Pro.
//
//   node tests/live/run.mjs                 run every spec, require every tool to be covered
//   node tests/live/run.mjs --only markers  run one or more specs (comma separated)
//   node tests/live/run.mjs --keep          leave the scratch project open afterwards
//
// Safety: the suite creates its own scratch project in the OS temp folder and refuses to run
// while any other project is open. It never touches real work.
//
// Exit codes: 0 all good, 1 failures or untested tools, 3 Premiere/bridge not reachable.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ensureMedia, pruneRuns, stageMedia, TMP_ROOT } from "./media.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const only = (opt("--only") || "").split(",").map((s) => s.trim()).filter(Boolean);
const keep = flag("--keep");
const SCRATCH_ROOT = path.join(TMP_ROOT, "projects");
const LOCK_DIR = path.join(TMP_ROOT, ".lock");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class LiveError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

// ---- one live run at a time (several developers/agents may share one Premiere) -----------
let lockHeld = false;
async function acquireLock() {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const deadline = Date.now() + 30 * 60 * 1000;
  let announced = false;
  for (;;) {
    try {
      fs.mkdirSync(LOCK_DIR);
      lockHeld = true;
      fs.writeFileSync(path.join(LOCK_DIR, "owner.json"), JSON.stringify({ pid: process.pid, only, since: new Date().toISOString() }));
      return;
    } catch {
      let stale = false;
      try {
        const owner = JSON.parse(fs.readFileSync(path.join(LOCK_DIR, "owner.json"), "utf8"));
        try {
          process.kill(owner.pid, 0);
        } catch {
          stale = true;
        }
        if (Date.now() - Date.parse(owner.since) > 25 * 60 * 1000) stale = true;
      } catch {
        stale = fs.existsSync(LOCK_DIR) && Date.now() - fs.statSync(LOCK_DIR).mtimeMs > 15000;
      }
      if (stale) {
        fs.rmSync(LOCK_DIR, { recursive: true, force: true });
        continue;
      }
      if (!announced) {
        console.log("another live run holds the lock; waiting for it to finish...");
        announced = true;
      }
      if (Date.now() > deadline) throw new LiveError("LOCK_TIMEOUT", "Gave up waiting for the live-test lock.");
      await sleep(1500 + Math.random() * 1000);
    }
  }
}
function releaseLock() {
  if (!lockHeld) return;
  lockHeld = false;
  fs.rmSync(LOCK_DIR, { recursive: true, force: true });
}

// ---- Premiere availability ----------------------------------------------------------------
function premiereIsRunning() {
  return new Promise((resolve) => {
    const cmd = process.platform === "win32" ? ["tasklist", ["/FI", "IMAGENAME eq Adobe Premiere Pro.exe", "/NH"]] : ["pgrep", ["-f", "Adobe Premiere Pro"]];
    const p = spawn(cmd[0], cmd[1], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("close", () => resolve(/Premiere/i.test(out) || (process.platform !== "win32" && out.trim().length > 0)));
    p.on("error", () => resolve(false));
  });
}

const APP_PATH_FILE = path.join(TMP_ROOT, "premiere-app-path.txt");

/** Connect to the bridge. If Premiere crashed (process gone), start it again and wait. */
async function connectBridge(BridgeClient) {
  const bridge = new BridgeClient({ defaultTimeoutMs: 120000 });
  try {
    await bridge.connect();
    return bridge;
  } catch (err) {
    if (await premiereIsRunning()) {
      throw new LiveError("PREMIERE_DOWN", `Premiere Pro is running but its bridge does not answer (${err.message}). A modal dialog may be open in Premiere.`);
    }
    if (!fs.existsSync(APP_PATH_FILE) || flag("--no-relaunch")) {
      throw new LiveError("PREMIERE_DOWN", "Premiere Pro is not running. Start it and try again.");
    }
    const exe = path.join(fs.readFileSync(APP_PATH_FILE, "utf8").trim(), "Adobe Premiere Pro.exe");
    console.log("Premiere Pro is not running; starting it...");
    spawn(exe, [], { detached: true, stdio: "ignore" }).unref();
    for (let i = 0; i < 90; i++) {
      await sleep(2000);
      try {
        await bridge.connect();
        await sleep(4000);
        return bridge;
      } catch {
        // keep waiting
      }
    }
    throw new LiveError("PREMIERE_DOWN", "Premiere Pro was started but the bridge did not come up within 3 minutes.");
  }
}

// ---- reporting ------------------------------------------------------------------------------
const results = new Map(); // tool -> {status, spec, message, ms}
const specErrors = [];
function record(tool, status, spec, message, ms) {
  const prev = results.get(tool);
  // A pass never overwrites a fail; a fail overwrites anything.
  if (prev && prev.status === "fail" && status !== "fail") return;
  results.set(tool, { status, spec, message: message || "", ms: ms || 0 });
}

function parseToolResult(name, res) {
  const text = (res.content || []).find((c) => c.type === "text")?.text;
  let data = text;
  if (typeof text === "string") {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (res.isError) {
    const e = data && data.error ? data.error : { message: String(text) };
    throw new LiveError(e.code || "TOOL_ERROR", `${name}: ${e.message}`, e.details);
  }
  return data;
}

// ---- main -------------------------------------------------------------------------------------
async function main() {
  const distClient = path.join(root, "dist", "bridge", "client.js");
  if (!fs.existsSync(distClient)) throw new LiveError("NO_BUILD", "dist/ is missing. Run `npm run build` first.");
  const { BridgeClient } = await import(pathToFileURL(distClient).href);

  const specFiles = fs
    .readdirSync(here)
    .filter((f) => f.endsWith(".live.mjs"))
    .sort();
  const selected = only.length ? specFiles.filter((f) => only.includes(f.replace(".live.mjs", ""))) : specFiles;
  if (only.length && selected.length !== only.length) {
    const missing = only.filter((o) => !specFiles.includes(`${o}.live.mjs`));
    throw new LiveError("NO_SPEC", `No spec file for: ${missing.join(", ")}`);
  }

  // Repair/generate the shared originals before queueing, so a missing file never costs a lock slot.
  ensureMedia();
  await acquireLock();
  let bridge;
  let client;
  let exitCode = 0;
  const startedAt = Date.now();
  try {
    bridge = await connectBridge(BridgeClient);
    const appInfo = await bridge.call("get_app_info");
    if (appInfo.app_path) fs.writeFileSync(APP_PATH_FILE, appInfo.app_path);

    const runDir = path.join(SCRATCH_ROOT, `run-${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`);
    const outDir = path.join(runDir, "out");
    fs.mkdirSync(outDir, { recursive: true });
    // This run's own writable copies: specs may relink, overwrite or delete them freely, and
    // Premiere never holds the shared originals open.
    const media = stageMedia(runDir);
    // Every spec gets a FRESH scratch project, so state one spec leaves behind (an item set
    // offline, extra bins, changed settings) can never make another spec fail.
    const openProject = (label) =>
      bridge.call(
        "_test_open",
        {
          scratch_root: SCRATCH_ROOT,
          project_path: path.join(runDir, `pmcp_live_${label}.prproj`),
          files: { video_a: media.video_a, video_b: media.video_b, video_c: media.video_c, audio_gaps: media.audio_gaps, music: media.music, still: media.still, still_b: media.still_b },
        },
        { timeoutMs: 180000 },
      );
    let opened = await openProject(selected.length === 1 ? selected[0].replace(".live.mjs", "") : "first");
    // Earlier runs' projects are closed now, so their folders can go (the newest few are kept).
    pruneRuns(SCRATCH_ROOT, 8, runDir);

    // The server under test, exactly as an MCP client would start it.
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(root, "dist", "index.js")],
      env: { ...process.env, PMCP_DEV: only.length ? "1" : "" },
      stderr: "pipe",
    });
    let serverStderr = "";
    transport.stderr?.on("data", (d) => (serverStderr += d));
    client = new Client({ name: "pmcp-live-suite", version: "1.0.0" });
    await client.connect(transport);
    const listed = [];
    let cursor;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined);
      listed.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    const toolNames = new Set(listed.map((t) => t.name));
    console.log(`Premiere Pro ${appInfo.version} | ${listed.length} tools | ${selected.length} spec file(s)\n`);

    let seqCounter = 0;
    let firstSpec = true;
    for (const file of selected) {
      const specName = file.replace(".live.mjs", "");
      if (!firstSpec) opened = await openProject(specName);
      firstSpec = false;
      let current = null; // tool under test in the running t.tool() block
      let currentOk = false;

      const t = {
        spec: specName,
        media,
        items: opened.items,
        project_path: opened.project_path,
        dir: outDir,
        /** Absolute path for an output file of this run. */
        out: (name) => path.join(outDir, name),
        log: (msg) => console.log(`      ${msg}`),
        /** Call an MCP tool and return its parsed JSON result. Throws when the tool reports an error. */
        async call(name, args = {}) {
          if (!toolNames.has(name)) throw new LiveError("NO_SUCH_TOOL", `Tool ${name} is not registered on the server.`);
          const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600000 });
          const data = parseToolResult(name, res);
          if (name === current) currentOk = true;
          return data;
        },
        /** Call an MCP tool and return the raw MCP result ({content:[...]}), e.g. to check image blocks. */
        async callRaw(name, args = {}) {
          if (!toolNames.has(name)) throw new LiveError("NO_SUCH_TOOL", `Tool ${name} is not registered on the server.`);
          const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600000 });
          if (res.isError) parseToolResult(name, res);
          if (name === current) currentOk = true;
          return res;
        },
        /** Assert that a tool call fails (optionally with a specific error code). */
        async fails(name, args = {}, code) {
          const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600000 });
          if (!res.isError) throw new LiveError("ASSERT", `${name} was expected to fail but succeeded.`);
          if (code) {
            const text = res.content?.find((c) => c.type === "text")?.text || "";
            if (!text.includes(`"${code}"`)) throw new LiveError("ASSERT", `${name} failed, but not with code ${code}: ${text.slice(0, 200)}`);
          }
        },
        /** Call a host function directly (setup/verification only; does not count as tool coverage). */
        host: (fn, args = {}) => bridge.call(fn, args),
        ok(cond, message) {
          if (!cond) throw new LiveError("ASSERT", message || "assertion failed");
        },
        eq(actual, expected, message) {
          if (JSON.stringify(actual) !== JSON.stringify(expected)) {
            throw new LiveError("ASSERT", `${message || "values differ"}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
          }
        },
        near(actual, expected, tolerance = 0.05, message) {
          if (typeof actual !== "number" || Math.abs(actual - expected) > tolerance) {
            throw new LiveError("ASSERT", `${message || "value out of tolerance"}: expected ${expected} +/- ${tolerance}, got ${actual}`);
          }
        },
        /** A fresh sequence built from imported items (default: video_a then video_b, 6 s each, with audio). */
        async sequence(label, itemKeys = ["video_a", "video_b"]) {
          seqCounter++;
          return bridge.call("_test_sequence", {
            scratch_root: SCRATCH_ROOT,
            name: `T${seqCounter}_${specName}_${label}`,
            item_ids: itemKeys.map((k) => opened.items[k] || k),
          });
        },
        /**
         * Test one tool. The block must call that tool successfully at least once.
         * A thrown error marks the tool as failed and the suite moves on.
         */
        async tool(name, fn) {
          if (!toolNames.has(name)) {
            record(name, "fail", specName, "tool is not registered on the server");
            console.log(`  FAIL  ${name}  (not registered)`);
            return false;
          }
          current = name;
          currentOk = false;
          const started = Date.now();
          try {
            await fn();
            if (!currentOk) throw new LiveError("ASSERT", `the test block never called ${name} successfully`);
            record(name, "pass", specName, "", Date.now() - started);
            console.log(`  ok    ${name}  (${Date.now() - started} ms)`);
            return true;
          } catch (err) {
            record(name, "fail", specName, `${err.code ? err.code + ": " : ""}${err.message}`, Date.now() - started);
            console.log(`  FAIL  ${name}  ${err.code ? err.code + ": " : ""}${err.message}`);
            if (err.code === "DISCONNECTED" || err.code === "NOT_RUNNING") throw err;
            return false;
          } finally {
            current = null;
          }
        },
        /** Declare that a tool cannot be exercised in this environment, with the reason. */
        skip(name, reason) {
          record(name, "skip", specName, reason);
          console.log(`  skip  ${name}  (${reason})`);
        },
      };

      console.log(`${specName}`);
      try {
        await bridge.call("_test_guard", { scratch_root: SCRATCH_ROOT });
        const mod = await import(pathToFileURL(path.join(here, file)).href + `?t=${Date.now()}`);
        if (typeof mod.default !== "function") throw new LiveError("BAD_SPEC", `${file} must export a default async function (t) {...}`);
        await mod.default(t);
      } catch (err) {
        specErrors.push({ spec: specName, message: `${err.code ? err.code + ": " : ""}${err.message}` });
        console.log(`  SPEC ERROR  ${err.code ? err.code + ": " : ""}${err.message}`);
        if (["DISCONNECTED", "NOT_RUNNING", "PREMIERE_DOWN", "FOREIGN_PROJECT_OPEN"].includes(err.code)) {
          exitCode = 3;
          break;
        }
      }
      console.log("");
    }

    // ---- summary -------------------------------------------------------------------------
    const groupOf = new Map();
    try {
      const { loadToolDefs } = await import(pathToFileURL(path.join(root, "dist", "registry.js")).href);
      process.env.PMCP_DEV = "1";
      for (const def of await loadToolDefs()) groupOf.set(def.name, def.group);
    } catch {
      // group names are only used for scoping the report
    }
    const inScope = only.length ? listed.filter((tl) => only.includes(groupOf.get(tl.name)) || results.has(tl.name)) : listed;
    const rows = inScope.map((tl) => ({ tool: tl.name, group: groupOf.get(tl.name) || "", ...(results.get(tl.name) || { status: "untested", spec: "", message: "no t.tool() block ran for this tool", ms: 0 }) }));
    const count = (s) => rows.filter((r) => r.status === s).length;
    const summary = { premiere: appInfo.version, tools_in_scope: rows.length, pass: count("pass"), fail: count("fail"), skip: count("skip"), untested: count("untested"), spec_errors: specErrors, seconds: Math.round((Date.now() - startedAt) / 1000) };
    console.log(`RESULT  pass ${summary.pass}  fail ${summary.fail}  skip ${summary.skip}  untested ${summary.untested}  (${summary.seconds} s)`);
    for (const r of rows.filter((x) => x.status === "fail")) console.log(`  FAIL      ${r.tool}: ${r.message}`);
    for (const r of rows.filter((x) => x.status === "untested")) console.log(`  UNTESTED  ${r.tool}`);
    for (const e of specErrors) console.log(`  SPEC ERR  ${e.spec}: ${e.message}`);
    if (serverStderr.includes("skipped tool module")) console.log(serverStderr.split("\n").filter((l) => l.includes("skipped tool module")).join("\n"));

    fs.mkdirSync(path.join(root, ".ci"), { recursive: true });
    const reportFile = path.join(root, ".ci", only.length ? `live-report-${only.join("+")}.json` : "live-report.json");
    fs.writeFileSync(reportFile, JSON.stringify({ generated: new Date().toISOString(), scope: only.length ? only : "all", summary, tools: rows }, null, 1));
    if (summary.fail || summary.untested || specErrors.length) exitCode = exitCode || 1;
  } finally {
    try {
      if (client) await client.close();
    } catch {}
    try {
      if (bridge && !keep) await bridge.call("_test_close", { scratch_root: SCRATCH_ROOT });
    } catch {}
    if (bridge) bridge.close();
    releaseLock();
  }
  return exitCode;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    releaseLock();
    console.error(`${err.code || "ERROR"}: ${err.message}`);
    process.exit(err.code === "PREMIERE_DOWN" || err.code === "NOT_RUNNING" ? 3 : 1);
  });
