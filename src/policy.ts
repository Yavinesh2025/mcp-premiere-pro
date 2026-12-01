import type { ToolDef } from "./registry.js";

/**
 * Which tools does this server expose?
 *
 * This is the one place that decides the safety posture of the whole server, so it is kept
 * small and free of side effects. It runs once per tool at startup.
 *
 * Environment switches (all optional):
 *   PMCP_TOOLSETS       comma-separated groups to expose, e.g. "app,project,timeline". Default: all.
 *   PMCP_DISABLE_TOOLS  comma-separated tool names to hide.
 *   PMCP_READ_ONLY=1    expose only tools annotated readOnly (inspection without edit rights).
 *   PMCP_NO_SCRIPTS=1   hide the arbitrary-code tools (execute_extendscript).
 *   PMCP_NO_DESTRUCTIVE=1  hide tools annotated destructive (deletes, closing without saving).
 */
export function isToolAllowed(def: ToolDef, env: NodeJS.ProcessEnv = process.env): boolean {
  const list = (value: string | undefined) =>
    (value || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

  const toolsets = list(env.PMCP_TOOLSETS);
  if (toolsets.length && !toolsets.includes("all") && !toolsets.includes(def.group.toLowerCase())) return false;

  if (list(env.PMCP_DISABLE_TOOLS).includes(def.name.toLowerCase())) return false;

  const on = (value: string | undefined) => !!value && value !== "0" && value.toLowerCase() !== "false";

  if (on(env.PMCP_READ_ONLY) && !def.annotations?.readOnly) return false;
  if (on(env.PMCP_NO_SCRIPTS) && ARBITRARY_CODE_TOOLS.has(def.name)) return false;
  if (on(env.PMCP_NO_DESTRUCTIVE) && def.annotations?.destructive) return false;

  return true;
}

/**
 * Per-call check, for what annotations alone cannot express: under PMCP_NO_DESTRUCTIVE a tool that
 * is not destructive by itself still must not replace an existing file, so `overwrite: true` is
 * refused. Returns a reason, or null when the call may proceed.
 */
export function callRefusal(def: ToolDef, args: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env.PMCP_NO_DESTRUCTIVE;
  const on = !!v && v !== "0" && v.toLowerCase() !== "false";
  if (on && args && args.overwrite === true) {
    return `${def.name}: overwrite=true is disabled on this server (PMCP_NO_DESTRUCTIVE is set). Choose a new output path instead.`;
  }
  return null;
}

/** Tools that run caller-supplied code inside Premiere Pro. */
export const ARBITRARY_CODE_TOOLS = new Set(["execute_extendscript"]);
