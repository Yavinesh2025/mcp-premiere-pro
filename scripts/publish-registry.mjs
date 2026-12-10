#!/usr/bin/env node
// Manual-approval listing in the official MCP Registry (registry.modelcontextprotocol.io) of the
// version that npm run publish:npm already put on npm, as described by server.json.
//
//   node scripts/publish-registry.mjs        (npm run publish:registry)
//
// Listing is never automatic. Every run must pass these gates, in order:
//   0. no arguments, and no npm --dry-run (this script has no dry run)
//   1. the mcp-publisher binary: $MCP_PUBLISHER (its full path), else mcp-publisher on PATH
//   2. server.json agrees with package.json (name = mcpName, version, the npm package entry)
//   3. the working tree is clean and the tag v<version> points to HEAD, so the server.json being
//      listed is the one that shipped to npm
//   4. npm has <name>@<version> and its "mcpName" is exactly server.json's "name" (the registry
//      checks the same thing; failing here gives a clearer message)
//   5. mcp-publisher validate server.json passes
//   6. a person at an interactive terminal types exactly PUBLISH
//   7. HEAD, the tag and the clean tree are unchanged after the answer
// There is deliberately no --yes flag and no environment override.
//
// Then: mcp-publisher login github (a device login in the browser, as the GitHub account that owns
// the io.github.<account>/ namespace), mcp-publisher publish server.json, and in every case
// mcp-publisher logout afterwards, so no registry token stays on disk.
//
// mcp-publisher is one binary from https://github.com/modelcontextprotocol/registry/releases/latest:
// download mcp-publisher_<os>_<arch>.tar.gz, check its sha256 against the digest shown on the
// release page, extract it, and set MCP_PUBLISHER to the binary's full path.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELEASES = "https://github.com/modelcontextprotocol/registry/releases/latest";
const REGISTRY = "https://registry.modelcontextprotocol.io";

function git(args) {
  const res = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return {
    ok: !res.error && res.status === 0,
    out: (res.stdout || "").trim(),
    err: res.error ? res.error.message : (res.stderr || "").trim(),
  };
}

// npm is npm.cmd on Windows, which only starts through a shell. Node 24+ warns (DEP0190) when an
// args array is combined with shell: true, so there the command goes as one string, and every
// argument is limited to characters that cmd.exe passes through literally.
function npm(args) {
  const bad = args.find((a) => !/^[A-Za-z0-9@/._~+-]+$/.test(a));
  if (bad !== undefined) stop(`refusing to pass ${JSON.stringify(bad)} to npm. Check "name" and "version" in package.json.`);
  const options = { cwd: root, encoding: "utf8" };
  const res = process.platform === "win32" ? spawnSync(["npm", ...args].join(" "), { ...options, shell: true }) : spawnSync("npm", args, options);
  return {
    ok: !res.error && res.status === 0,
    why: res.error ? res.error.message : res.signal ? `stopped by ${res.signal}` : `exit ${res.status}`,
    out: (res.stdout || "").trim(),
    err: res.error ? res.error.message : (res.stderr || "").trim(),
  };
}

/** npm's own reason for a failure, e.g. "npm error code E404 | npm error 404 Not Found - GET ...". */
function npmReason(res) {
  const lines = res.err
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/complete log of this run/i.test(l));
  return lines.slice(0, 2).join(" | ") || res.why;
}

/** Runs mcp-publisher with the terminal attached. It is a real executable, so no shell. */
function runPublisher(publisher, args) {
  const res = spawnSync(publisher, args, { cwd: root, stdio: "inherit" });
  return {
    ok: !res.error && res.status === 0,
    why: res.error ? res.error.message : res.signal ? `stopped by ${res.signal}` : `exit ${res.status}`,
  };
}

function stop(message) {
  console.error(`\npublish:registry: STOP  ${message}`);
  process.exit(1);
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    let answered = false;
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      resolve(answer);
    });
    rl.on("close", () => {
      if (!answered) resolve(null);
    });
  });
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

/** The mcp-publisher to run: $MCP_PUBLISHER, else the first mcp-publisher on PATH. */
function findPublisher() {
  const win = process.platform === "win32";
  const fromEnv = process.env.MCP_PUBLISHER;
  if (fromEnv) {
    let isFile = false;
    try {
      isFile = fs.statSync(fromEnv).isFile();
    } catch {}
    if (!isFile) stop(`MCP_PUBLISHER is set to ${JSON.stringify(fromEnv)}, but there is no such file. Set it to the full path of the extracted mcp-publisher${win ? ".exe" : ""}.`);
    if (win && !/\.exe$/i.test(fromEnv)) stop(`on Windows MCP_PUBLISHER must name mcp-publisher.exe (got ${JSON.stringify(fromEnv)}).`);
    return path.resolve(fromEnv);
  }
  // "$PATH:" makes where.exe search PATH only, not the current folder first.
  const res = win ? spawnSync("where", ["$PATH:mcp-publisher"], { encoding: "utf8" }) : spawnSync("which", ["mcp-publisher"], { encoding: "utf8" });
  const found = (!res.error && res.status === 0 ? res.stdout || "" : "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  // Without a shell, Windows can only start a real .exe.
  const usable = found.filter((p) => !win || /\.exe$/i.test(p));
  if (usable.length) return usable[0];
  const os = { win32: "windows", darwin: "darwin", linux: "linux" }[process.platform] || "<os>";
  const arch = { x64: "amd64", arm64: "arm64" }[process.arch] || "<arch>";
  const hash = win ? "Get-FileHash <file>" : process.platform === "darwin" ? "shasum -a 256 <file>" : "sha256sum <file>";
  const example = win ? '$env:MCP_PUBLISHER = "C:\\tools\\mcp-publisher\\mcp-publisher.exe"' : 'export MCP_PUBLISHER="$HOME/tools/mcp-publisher"';
  stop(
    `mcp-publisher was not found: MCP_PUBLISHER is not set and there is no mcp-publisher on PATH${found.length ? ` (only ${found.join(", ")}, not an .exe)` : ""}. To get it:\n` +
      `    1. download mcp-publisher_${os}_${arch}.tar.gz from ${RELEASES}\n` +
      `    2. check its sha256 against the digest shown for that file on the release page: ${hash}\n` +
      `    3. extract it (tar -xzf <file>) and set MCP_PUBLISHER to the binary's full path, e.g.: ${example}`,
  );
}

/** server.json, or why it disagrees with package.json. */
function readServerJson(pkg) {
  const file = path.join(root, "server.json");
  if (!fs.existsSync(file)) return { problem: "there is no server.json in the repository root" };
  let server;
  try {
    server = readJson(file);
  } catch (err) {
    return { problem: `server.json is not valid JSON (${err.message})` };
  }
  if (!server || typeof server !== "object") return { problem: "server.json is not a JSON object" };
  if (!pkg.mcpName) return { problem: 'package.json has no "mcpName" (the MCP Registry checks it on npm)' };
  if (server.name !== pkg.mcpName) return { problem: `server.json "name" is ${JSON.stringify(server.name)} but package.json "mcpName" is ${JSON.stringify(pkg.mcpName)}` };
  if (server.version !== pkg.version) return { problem: `server.json "version" is ${JSON.stringify(server.version)} but package.json "version" is ${JSON.stringify(pkg.version)}` };
  const entry = (Array.isArray(server.packages) ? server.packages : []).find((p) => p && p.registryType === "npm" && p.identifier === pkg.name);
  if (!entry) return { problem: `server.json has no packages[] entry with registryType "npm" and identifier ${JSON.stringify(pkg.name)}` };
  if (entry.version !== pkg.version) return { problem: `the npm entry in server.json packages[] has version ${JSON.stringify(entry.version)} but package.json "version" is ${JSON.stringify(pkg.version)}` };
  return { server };
}

async function main() {
  // ---- gate 0: arguments ---------------------------------------------------------------
  if (process.argv.length > 2) {
    stop(`this script takes no arguments (got: ${process.argv.slice(2).join(" ")}). Approval is typed by a person; there is no flag to skip it.`);
  }
  if (process.env.npm_config_dry_run === "true") {
    stop("npm --dry-run is not supported here: mcp-publisher has no dry run, so the listing would be real. To check server.json only, run: mcp-publisher validate server.json");
  }

  let pkg;
  try {
    pkg = readJson(path.join(root, "package.json"));
  } catch (err) {
    stop(`package.json is unreadable (${err.message}).`);
  }
  const spec = `${pkg.name}@${pkg.version}`;
  const tag = `v${pkg.version}`;

  // ---- gate 1: the publisher binary ----------------------------------------------------
  const publisher = findPublisher();

  // ---- gate 2: server.json matches package.json ----------------------------------------
  const { server, problem } = readServerJson(pkg);
  if (problem) stop(`server.json does not match package.json: ${problem}. Make them match; a changed server.json ships as a new version: npm run publish:npm`);

  // ---- gate 3: this is the commit that shipped to npm -----------------------------------
  const head = git(["rev-parse", "HEAD"]);
  if (!head.ok) stop("git rev-parse HEAD failed: this folder is not a git repository with at least one commit.\n  " + head.err);
  const status = git(["status", "--porcelain"]);
  if (!status.ok) stop("git status failed:\n  " + status.err);
  if (status.out) {
    const lines = status.out.split(/\r?\n/);
    stop("the working tree is not clean, so server.json may not be the one that shipped to npm. Commit or stash these first:\n    " + lines.slice(0, 15).join("\n    ") + (lines.length > 15 ? "\n    ..." : ""));
  }
  const tagged = git(["rev-parse", "-q", "--verify", `refs/tags/${tag}^{commit}`]);
  if (!tagged.ok || !tagged.out) {
    stop(`there is no tag ${tag} here, so ${spec} was not published from this repository yet. Publish to npm first: npm run publish:npm (if another clone published it: git fetch --tags)`);
  }
  if (tagged.out !== head.out) {
    stop(`tag ${tag} is ${tagged.out.slice(0, 12)} but HEAD is ${head.out.slice(0, 12)}; the server.json to list must be the one that shipped to npm. Run this from the tag (git switch --detach ${tag}), or publish a new version first: npm run publish:npm`);
  }

  // ---- gate 4: npm has this version, with the same mcpName -------------------------------
  const view = npm(["view", spec, "mcpName"]);
  if (!view.ok) {
    if (/\bE404\b/.test(view.err)) stop(`${spec} is not on npm yet. Publish it first: npm run publish:npm`);
    stop(`npm view ${spec} mcpName failed (${npmReason(view)}). Check the network and try again.`);
  }
  if (view.out !== server.name) {
    stop(
      view.out
        ? `npm has mcpName ${JSON.stringify(view.out)} for ${spec}, but server.json "name" is ${JSON.stringify(server.name)}; the registry requires them to match. Release a new version where they do: npm run publish:npm`
        : `npm shows no "mcpName" for ${spec}: either that version is not on npm yet (npm run publish:npm), or it was published without "mcpName" in package.json, which the registry refuses (release a new version with it).`,
    );
  }

  // ---- gate 5: the publisher accepts server.json ----------------------------------------
  console.log(`== mcp-publisher validate server.json   (${publisher})`);
  const validated = runPublisher(publisher, ["validate", "server.json"]);
  if (!validated.ok) {
    stop(`mcp-publisher validate failed (${validated.why}; its output is above). Fix server.json and release it as a new version (npm run publish:npm). If it says "validate" is an unknown command, download a newer mcp-publisher.`);
  }

  // ---- gate 6: a person approves -------------------------------------------------------
  if (!process.stdin.isTTY) {
    stop("approval needs an interactive terminal (stdin is not a TTY). Run npm run publish:registry yourself in a terminal.");
  }
  const account = /^io\.github\.([^/]+)\//.exec(server.name)?.[1];
  const subject = git(["log", "-1", "--format=%s"]).out;
  console.log("\nAbout to list in the official MCP Registry:");
  console.log(`  server     ${server.name} ${server.version}`);
  console.log(`  npm        ${spec} (its mcpName matches)`);
  console.log(`  commit     ${head.out}  ${subject}  (tag ${tag})`);
  console.log(`  publisher  ${publisher}`);
  console.log("This will run:");
  console.log(`  1. mcp-publisher login github        prints a link and a one-time code: open the link, sign in to GitHub${account ? ` as ${account}` : ""}, enter the code`);
  console.log("  2. mcp-publisher publish server.json");
  console.log("  3. mcp-publisher logout              always, also after a failure, so no registry token stays on disk");

  const answer = await ask(`\nType PUBLISH to list ${server.name} ${server.version} in the official MCP Registry, anything else to cancel: `);
  if (answer !== "PUBLISH") {
    console.log("publish:registry: cancelled. Nothing was published.");
    process.exit(1);
  }

  // ---- gate 7: the tree is still what was approved -------------------------------------
  const headNow = git(["rev-parse", "HEAD"]);
  const statusNow = git(["status", "--porcelain"]);
  const tagNow = git(["rev-parse", "-q", "--verify", `refs/tags/${tag}^{commit}`]);
  if (!headNow.ok || headNow.out !== head.out || !statusNow.ok || statusNow.out || tagNow.out !== head.out) {
    stop("the repository changed while waiting for approval. Nothing was published; run npm run publish:registry again.");
  }

  // ---- login, publish, always logout ---------------------------------------------------
  // No stop() in here: process.exit() would skip the finally block and leave the token on disk.
  // Ctrl+C also reaches mcp-publisher (same terminal) and ends it; this process stays alive so the
  // finally block still logs out.
  process.on("SIGINT", () => {});
  let listed = false;
  try {
    console.log("\n== mcp-publisher login github");
    const login = runPublisher(publisher, ["login", "github"]);
    if (!login.ok) {
      console.error(`\npublish:registry: mcp-publisher login github failed (${login.why}). Nothing was published.`);
    } else {
      console.log("\n== mcp-publisher publish server.json");
      const published = runPublisher(publisher, ["publish", "server.json"]);
      if (published.ok) listed = true;
      else console.error(`\npublish:registry: mcp-publisher publish failed (${published.why}); its output above says why.`);
    }
  } finally {
    console.log("\n== mcp-publisher logout");
    const logout = runPublisher(publisher, ["logout"]);
    if (!logout.ok) console.error(`publish:registry: logout failed (${logout.why}). Log out yourself so no registry token stays on disk: "${publisher}" logout`);
  }
  if (!listed) process.exit(1);

  const q = encodeURIComponent(server.name);
  console.log(`\npublish:registry: listed ${server.name} ${server.version} in the official MCP Registry.`);
  console.log(`  search     ${REGISTRY}/?q=${q}`);
  console.log(`  API check  ${REGISTRY}/v0/servers?search=${q}`);
}

main().catch((err) => {
  console.error(`publish:registry: ${err?.stack || err}`);
  process.exit(1);
});
