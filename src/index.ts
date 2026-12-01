#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { packageRoot } from "./bridge/paths.js";
import { buildServer, SERVER_NAME, SERVER_VERSION } from "./server.js";

const USAGE = `${SERVER_NAME} ${SERVER_VERSION}

Usage:
  ${SERVER_NAME}                    run the MCP server over stdio (what MCP clients start)
  ${SERVER_NAME} install-panel      install the bridge panel into Premiere Pro (then restart Premiere)
  ${SERVER_NAME} uninstall-panel    remove the bridge panel
  ${SERVER_NAME} status             check that Premiere Pro and its bridge answer
  ${SERVER_NAME} --list-tools       print every tool
  ${SERVER_NAME} --version
`;

/** Run one of the package's helper scripts with the same Node, passing extra arguments through. */
function runScript(script: string, args: string[]): number {
  const res = spawnSync(process.execPath, [path.join(packageRoot(), "scripts", script), ...args], { stdio: "inherit" });
  return res.status ?? 1;
}

/**
 * MCP clients launched from the macOS Dock get launchd's minimal PATH (/usr/bin:/bin:...), which
 * misses Homebrew. Add its standard folders so ffmpeg/ffprobe are found without configuration.
 */
function extendMacPath(): void {
  if (process.platform !== "darwin") return;
  const parts = (process.env.PATH || "").split(":").filter(Boolean);
  for (const dir of ["/opt/homebrew/bin", "/usr/local/bin"]) if (!parts.includes(dir)) parts.push(dir);
  process.env.PATH = parts.join(":");
}

async function main(): Promise<void> {
  extendMacPath();
  const arg = process.argv[2];
  const rest = process.argv.slice(3);
  if (arg === "--version" || arg === "-v") {
    process.stdout.write(`${SERVER_NAME} ${SERVER_VERSION}\n`);
    return;
  }
  if (arg === "--help" || arg === "-h" || arg === "help") {
    process.stdout.write(USAGE);
    return;
  }
  if (arg === "install-panel") process.exit(runScript("install-panel.mjs", rest));
  if (arg === "uninstall-panel") process.exit(runScript("install-panel.mjs", ["--uninstall", ...rest]));
  if (arg === "status") process.exit(runScript("pmcp.mjs", ["status", ...rest]));
  const { server, bridge, tools } = await buildServer();
  if (arg === "--list-tools") {
    for (const t of tools) process.stdout.write(`${t.group}\t${t.name}\t${t.title}\n`);
    return;
  }
  // stdout belongs to the MCP protocol; diagnostics go to stderr.
  process.stderr.write(`${SERVER_NAME} ${SERVER_VERSION}: ${tools.length} tools ready (stdio)\n`);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const stop = () => {
    bridge.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((err) => {
  process.stderr.write(`${SERVER_NAME} failed to start: ${err?.stack || err}\n`);
  process.exit(1);
});
