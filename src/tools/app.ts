import { z } from "zod";
import { BridgeError } from "../bridge/client.js";
import { tool, type ToolDef } from "../registry.js";

/**
 * inspect_dom_object is read-only, so its expression must not be able to run code. Accept only a
 * property path: identifiers, [n] indices and argument-less getter-style calls (get/is/has/can...),
 * rooted at app or qe, and refuse members that expose the user's Adobe account.
 * Returns a reason when the path is not acceptable, else null.
 */
export function inspectPathProblem(expression: string): string | null {
  const expr = expression.trim();
  const segment = String.raw`[A-Za-z_$][\w$]*(?:\(\d{0,6}\))?|\[\d{1,6}\]`;
  const shape = new RegExp(String.raw`^(?:app|qe)(?:\.(?:${segment})|\[\d{1,6}\])*$`);
  if (!shape.test(expr.replace(/\.(\[)/g, "$1"))) {
    return 'expression must be a property path rooted at app or qe, e.g. "app.project.activeSequence.videoTracks[0]" (names, [index] and get*/is*/has*/can* calls with no argument or one number).';
  }
  for (const call of expr.match(/[A-Za-z_$][\w$]*\(\d{0,6}\)/g) ?? []) {
    if (!/^(get|is|has|can)[A-Z_]/.test(call)) return `only get*/is*/has*/can* calls with no argument or one number are allowed in a path (got ${call}).`;
  }
  if (/\banywhere\b|\buserGuid\b|Token|Password|Credential/i.test(expr)) return "account and credential members (app.anywhere, userGuid, tokens) cannot be inspected.";
  return null;
}

/** Group "app": connection, diagnostics, tool discovery and the scripting escape hatches. */
export const tools: ToolDef[] = [
  tool({
    name: "ping",
    group: "app",
    title: "Ping Premiere Pro",
    description:
      "Check that Premiere Pro answers a script call. Returns pong=true, the Premiere and host-library versions, whether a project is open and its name. Call it first when another tool reports NOT_RUNNING or TIMEOUT; if it fails too, use get_bridge_status, which also works while Premiere's script engine is stuck.",
    input: {},
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_bridge_status",
    group: "app",
    title: "Get bridge status",
    description:
      "Report the connection between this server and the Premiere Pro bridge panel: endpoint, panel and Premiere versions, round-trip latency in milliseconds, and whether Premiere's script engine is running a call (and for how long). It does not run a script, so it works while the engine is stuck. Never fails: when Premiere is not reachable it returns connected=false with an error code and a hint.",
    input: {},
    annotations: { readOnly: true },
    handler: async (_args, ctx) => {
      try {
        const info = await ctx.bridge.connect();
        const started = Date.now();
        const pong: any = await ctx.bridge.ping();
        const { token: _token, ...safe } = info;
        // engine: whether Premiere's script engine is running a call right now, and for how long.
        return { connected: true, latency_ms: Date.now() - started, engine: pong?.engine ?? null, ...safe };
      } catch (err) {
        const e = err as BridgeError;
        return { connected: false, code: e.code || "ERROR", message: e.message, hint: e.hint };
      }
    },
  }),
  tool({
    name: "get_app_info",
    group: "app",
    title: "Get Premiere Pro info",
    description:
      "Return Premiere Pro's version and build, install path, OS, locale, ExtendScript and host-library versions, whether the QE DOM is available, the open projects (name, path), the active project, whether proxies are enabled, and the preference folder paths. Use ping for a quick liveness check and list_open_projects for more detail on projects.",
    input: {},
    annotations: { readOnly: true },
  }),
  tool({
    name: "find_tools",
    group: "app",
    title: "Search the tool catalogue",
    description:
      "Search this server's tools by keyword and/or toolset. Use it to find the right tool instead of guessing a name. Every word of the query must appear (case-insensitive substring) in the tool's name, title or description. Returns total (all matches) and, for up to limit matches, name, toolset, title and the first sentence of the description.",
    input: {
      query: z.string().optional().describe('Space-separated words, e.g. "keyframe opacity". All words must match. Omit to list every tool (of the group, if given).'),
      group: z.string().optional().describe("Restrict to one toolset, exact name as returned by list_toolsets, e.g. \"timeline\". Omit to search all toolsets."),
      limit: z.number().int().min(1).max(200).optional().describe("Maximum tools returned, 1-200. Default 40."),
    },
    annotations: { readOnly: true },
    handler: async (args, ctx) => {
      const words = (args.query || "").toLowerCase().split(/\s+/).filter(Boolean);
      const matches = ctx
        .catalog()
        .filter((t) => !args.group || t.group === args.group)
        .filter((t) => {
          const hay = `${t.name} ${t.title} ${t.description}`.toLowerCase();
          return words.every((w) => hay.includes(w));
        });
      const limit = args.limit ?? 40;
      return {
        total: matches.length,
        tools: matches.slice(0, limit).map((t) => ({ name: t.name, group: t.group, title: t.title, description: t.description.split(". ")[0] + "." })),
      };
    },
  }),
  tool({
    name: "list_toolsets",
    group: "app",
    title: "List toolsets",
    description: "List the toolsets (groups) this server exposes, sorted by name, with the number of tools in each and the overall total. Pass a toolset name to find_tools (group) to see its tools.",
    input: {},
    annotations: { readOnly: true },
    handler: async (_args, ctx) => {
      const counts = new Map<string, number>();
      for (const t of ctx.catalog()) counts.set(t.group, (counts.get(t.group) || 0) + 1);
      return { total_tools: ctx.catalog().length, toolsets: [...counts].map(([group, tools]) => ({ group, tools })).sort((a, b) => a.group.localeCompare(b.group)) };
    },
  }),
  tool({
    name: "execute_extendscript",
    group: "app",
    title: "Run ExtendScript",
    description:
      "Run arbitrary ExtendScript inside Premiere Pro and return its result. Use it only when no dedicated tool covers the task (search with find_tools first); it can change or delete anything. ExtendScript is ES3: no let/const, arrow functions, JSON or Array.prototype.map. The helper library is available as $._pmcp (e.g. $._pmcp.seq({}), $._pmcp.json.stringify). Returns {result, type}; host objects in the result are converted to plain data. Premiere runs one script at a time, so a long script blocks every other tool until it ends; avoid loops of QE calls and never call APIs that open a dialog.",
    input: {
      script: z.string().min(1).describe("ExtendScript source. Without as_function, the value of the last expression is returned."),
      as_function: z.boolean().optional().describe("Wrap the script in a function body so it can use `return`. Default false."),
      enable_qe: z.boolean().optional().describe("Enable the QE DOM (global `qe`) before running. Default false."),
      timeout_seconds: z.number().min(1).max(3600).optional().describe("How long the server waits for the result, in seconds, 1-3600. Default 60."),
    },
    annotations: { destructive: true },
    handler: async (args, ctx) =>
      ctx.host("execute_extendscript", { script: args.script, as_function: args.as_function, enable_qe: args.enable_qe }, { timeoutMs: (args.timeout_seconds ?? 60) * 1000 }),
  }),
  tool({
    name: "inspect_dom_object",
    group: "app",
    title: "Inspect a scripting object",
    description:
      'List the members of a Premiere Pro scripting object: class name, property names (optionally with current values) and method names. Use it to discover API members before writing execute_extendscript code. Example paths: "app", "app.project", "app.project.activeSequence.videoTracks[0]", "app.project.activeSequence.getSettings()", "qe.project.getActiveSequence()"; a path starting with "qe" enables the QE DOM first. ' +
      "Only a property path is accepted: names, [index] and get*/is*/has*/can* calls with no argument or one number, so inspecting cannot change anything. Account and credential members (app.anywhere, userGuid) are refused.",
    input: {
      expression: z
        .string()
        .min(1)
        .max(300)
        .describe('Property path of the object, e.g. "app.project.activeSequence.videoTracks[0]". No arguments, operators or assignments.'),
      include_values: z.boolean().optional().describe("Also read each property's current value. Default false."),
      max_items: z.number().int().min(1).max(1000).optional().describe("Maximum properties and, separately, maximum methods returned, 1-1000. Default 300."),
    },
    annotations: { readOnly: true },
    handler: async (args, ctx) => {
      const problem = inspectPathProblem(args.expression);
      if (problem) throw Object.assign(new Error(problem), { code: "BAD_ARGS" });
      return ctx.host("inspect_dom_object", { expression: args.expression.trim(), include_values: args.include_values, max_items: args.max_items });
    },
  }),
];
