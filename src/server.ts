import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { BridgeClient, BridgeError } from "./bridge/client.js";
import { callRefusal, isToolAllowed } from "./policy.js";
import { loadToolDefs, RawResult, type ToolContext, type ToolDef } from "./registry.js";

export const SERVER_NAME = "mcp-premiere-pro";
export const SERVER_VERSION = "1.0.0";

const INSTRUCTIONS = [
  "Controls a running Adobe Premiere Pro through a bridge panel.",
  "Start with get_project_overview (or ping if a call fails) to see what is open.",
  "All times are seconds (floats) unless a parameter says frames, ticks or timecode.",
  "Sequences are addressed by sequence_id (stable) or sequence_name; omit both for the active sequence.",
  "Clips are addressed by clip_id (stable) or by track_type + track_index + clip_index (all 0-based; indices shift after edits, so re-read after structural changes).",
  "Project items are addressed by item_id (stable), item_path (\"Bin/Sub/Name\") or item_name.",
  "Use capture_frame to look at the result of visual changes. Use find_tools to search the tool catalogue by keyword.",
].join(" ");

/** Turn whatever a handler returned into MCP content. */
export function toResult(out: unknown) {
  if (out instanceof RawResult) return { content: out.content, isError: out.isError || undefined };
  const text = typeof out === "string" ? out : JSON.stringify(out === undefined ? null : out, null, 1);
  return { content: [{ type: "text" as const, text }] };
}

export function toErrorResult(err: unknown) {
  const e = err as any;
  const body: Record<string, unknown> = {
    code: e instanceof BridgeError ? e.code : e?.code || "ERROR",
    message: e?.message ? String(e.message) : String(err),
  };
  if (e?.hint) body.hint = e.hint;
  if (e?.details !== undefined) body.details = e.details;
  return { content: [{ type: "text" as const, text: JSON.stringify({ error: body }, null, 1) }], isError: true };
}

export interface BuiltServer {
  server: McpServer;
  bridge: BridgeClient;
  tools: ToolDef[];
}

export async function buildServer(env: NodeJS.ProcessEnv = process.env, bridge = new BridgeClient()): Promise<BuiltServer> {
  const all = await loadToolDefs();
  const seen = new Set<string>();
  const tools = all.filter((def) => {
    if (!isToolAllowed(def, env)) return false;
    if (seen.has(def.name)) {
      // Duplicate names are a build error (caught by the unit tests); in dev mode keep going.
      if (!env.PMCP_DEV) throw new Error(`Duplicate tool name: ${def.name}`);
      process.stderr.write(`skipped duplicate tool ${def.name} (group ${def.group})\n`);
      return false;
    }
    seen.add(def.name);
    return true;
  });

  const ctx: ToolContext = {
    bridge,
    host: (fn, args, opts) => bridge.call(fn, args ?? {}, opts),
    catalog: () => tools,
  };

  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });

  for (const def of tools) {
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.input,
        annotations: {
          title: def.title,
          readOnlyHint: !!def.annotations?.readOnly,
          destructiveHint: !!def.annotations?.destructive,
          idempotentHint: !!def.annotations?.idempotent || !!def.annotations?.readOnly,
          openWorldHint: false,
        },
      },
      async (args: any) => {
        try {
          const refusal = callRefusal(def, args, env);
          if (refusal) throw Object.assign(new Error(refusal), { code: "REFUSED_BY_POLICY" });
          const out = def.handler
            ? await def.handler(args ?? {}, ctx)
            : await ctx.host(def.hostFn ?? def.name, args ?? {}, { timeoutMs: def.timeoutMs });
          return toResult(out);
        } catch (err) {
          return toErrorResult(err);
        }
      },
    );
  }

  return { server, bridge, tools };
}
