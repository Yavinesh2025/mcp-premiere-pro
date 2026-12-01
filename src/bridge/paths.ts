import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const APP_ID = "mcp-premiere-pro";

/** Folder shared with the CEP panel. Must resolve identically on both sides. */
export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PMCP_STATE_DIR) return env.PMCP_STATE_DIR;
  if (process.platform === "win32") {
    // LOCALAPPDATA is never redirected by OneDrive/Dropbox "known folder move".
    return path.join(env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), APP_ID);
  }
  return path.join(os.homedir(), "Library", "Application Support", APP_ID);
}

/** bridge.json: written by the panel, holds the endpoint and the session token. */
export function infoFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(stateDir(env), "bridge.json");
}

/** Root of the installed package (the folder that contains dist/ and panel/). */
export function packageRoot(): string {
  // Compiled: dist/bridge/paths.js -> ../..   Source (vitest): src/bridge/paths.ts -> ../..
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

/** The concatenated ExtendScript host library produced by `npm run build`. */
export function hostBundlePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.PMCP_HOST_BUNDLE || path.join(packageRoot(), "dist", "host.jsx");
}
