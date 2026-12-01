#!/usr/bin/env node
// Installs (or removes) the CEP bridge panel for the current user.
//
//   node scripts/install-panel.mjs              install / update
//   node scripts/install-panel.mjs --uninstall  remove
//   node scripts/install-panel.mjs --dev        also enable the panel DevTools ports (development only;
//                                              needed by scripts/panel-debug.mjs)
//
// The panel is unsigned, so CEP's PlayerDebugMode must be on. This script only adds the
// flag where it is missing; it never changes an existing value.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const EXTENSION_ID = "com.mcppremierepro.bridge";
const CSXS_VERSIONS = [9, 10, 11, 12, 13, 14, 15, 16];
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.join(root, "panel");

function extensionsDir() {
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Adobe", "CEP", "extensions");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Adobe", "CEP", "extensions");
  }
  throw new Error("Premiere Pro runs on Windows and macOS only.");
}

function debugModeIsOn(v) {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("reg", ["query", `HKCU\\Software\\Adobe\\CSXS.${v}`, "/v", "PlayerDebugMode"], { stdio: ["ignore", "pipe", "ignore"] }).toString();
      return /PlayerDebugMode\s+REG_SZ\s+1/.test(out);
    }
    return execFileSync("defaults", ["read", `com.adobe.CSXS.${v}`, "PlayerDebugMode"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim() === "1";
  } catch {
    return false;
  }
}

function enableDebugMode() {
  const added = [];
  for (const v of CSXS_VERSIONS) {
    if (debugModeIsOn(v)) continue;
    try {
      if (process.platform === "win32") {
        execFileSync("reg", ["add", `HKCU\\Software\\Adobe\\CSXS.${v}`, "/v", "PlayerDebugMode", "/t", "REG_SZ", "/d", "1", "/f"], { stdio: "ignore" });
      } else {
        execFileSync("defaults", ["write", `com.adobe.CSXS.${v}`, "PlayerDebugMode", "1"], { stdio: "ignore" });
      }
      added.push(v);
    } catch {
      // A missing CSXS version is not an error; Premiere only reads the one it ships with.
    }
  }
  return added;
}

const dest = path.join(extensionsDir(), EXTENSION_ID);

if (process.argv.includes("--uninstall")) {
  fs.rmSync(dest, { recursive: true, force: true });
  console.log(`Removed ${dest}`);
  console.log("Restart Premiere Pro to unload the panel.");
} else {
  if (!fs.existsSync(path.join(source, "CSXS", "manifest.xml"))) throw new Error(`Panel source not found at ${source}`);
  const existed = fs.existsSync(dest);
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(source, dest, { recursive: true });
  // panel/.debug opens Chrome DevTools ports (8871/8872) on localhost, through which any local
  // process could run code in the panel. Only developers who ask for it get it.
  const devMode = process.argv.includes("--dev");
  if (!devMode) fs.rmSync(path.join(dest, ".debug"), { force: true });
  const added = enableDebugMode();
  console.log(`${existed ? "Updated" : "Installed"} the bridge panel at:\n  ${dest}`);
  console.log(added.length ? `Enabled CEP PlayerDebugMode for CSXS ${added.join(", ")}.` : "CEP PlayerDebugMode was already enabled.");
  console.log("\nNext: quit and reopen Premiere Pro. The bridge starts with the app;");
  console.log("its status panel is at Window > Extensions > MCP Premiere Pro Bridge.");
}
