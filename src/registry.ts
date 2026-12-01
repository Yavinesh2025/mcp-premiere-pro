import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { z } from "zod";
import type { BridgeClient } from "./bridge/client.js";

/** What a tool handler gets besides its validated arguments. */
export interface ToolContext {
  bridge: BridgeClient;
  /** Call a function of the ExtendScript host library inside Premiere Pro. */
  host<T = any>(fn: string, args?: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<T>;
  /** Every registered tool (used by the catalogue/search tools). */
  catalog(): ToolDef[];
}

export interface ToolAnnotations {
  /** The tool only reads state. */
  readOnly?: boolean;
  /** The tool can delete or irreversibly overwrite something. */
  destructive?: boolean;
  /** Calling it twice with the same arguments changes nothing the second time. */
  idempotent?: boolean;
}

export interface ToolDef {
  /** snake_case, unique across the server. */
  name: string;
  /** Toolset the tool belongs to (also the file it lives in). */
  group: string;
  /** Short human title. */
  title: string;
  /** What it does, when to use it, units of every argument, what it returns. */
  description: string;
  /** Zod raw shape for the arguments. */
  input: z.ZodRawShape;
  annotations?: ToolAnnotations;
  /** Host function to call when there is no custom handler. Defaults to `name`. */
  hostFn?: string;
  /** Per-call timeout in ms (default 30 s). Raise it for imports, renders and exports. */
  timeoutMs?: number;
  /** Custom handler for tools that need server-side work (files, ffmpeg, images, several host calls). */
  handler?: (args: any, ctx: ToolContext) => Promise<unknown>;
}

/** Identity helper that gives handlers typed arguments inferred from `input`. */
export function tool<S extends z.ZodRawShape>(
  def: Omit<ToolDef, "input" | "handler"> & {
    input: S;
    handler?: (args: z.infer<z.ZodObject<S>>, ctx: ToolContext) => Promise<unknown>;
  },
): ToolDef {
  return def as unknown as ToolDef;
}

export type ContentBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** Return this from a handler to control the MCP content blocks directly (e.g. images). */
export class RawResult {
  constructor(
    public content: ContentBlock[],
    public isError = false,
  ) {}
}

/** An image (from a file on disk) followed by optional JSON metadata. */
export function imageResult(filePath: string, meta?: unknown): RawResult {
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
  const blocks: ContentBlock[] = [{ type: "image", data: fs.readFileSync(filePath).toString("base64"), mimeType }];
  if (meta !== undefined) blocks.push({ type: "text", text: JSON.stringify(meta, null, 1) });
  return new RawResult(blocks);
}

/**
 * Discover every tool module in src/tools (or dist/tools once compiled). Each module
 * exports `tools: ToolDef[]`. Discovery by folder means adding a toolset never requires
 * editing a shared index file.
 */
export async function loadToolDefs(): Promise<ToolDef[]> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dir = path.join(here, "tools");
  const files = fs
    .readdirSync(dir)
    .filter((f) => /\.(js|ts)$/.test(f) && !f.endsWith(".d.ts"))
    .sort();
  const all: ToolDef[] = [];
  for (const file of files) {
    try {
      const mod = await import(pathToFileURL(path.join(dir, file)).href);
      if (!Array.isArray(mod.tools)) throw new Error(`Tool module ${file} must export an array named "tools".`);
      for (const def of mod.tools as ToolDef[]) all.push(def);
    } catch (err) {
      // PMCP_DEV=1: several people may be editing tool modules at once; one broken file
      // must not take the whole server down. Never set in production.
      if (!process.env.PMCP_DEV) throw err;
      process.stderr.write(`skipped tool module ${file}: ${(err as Error).message}` + "\n");
    }
  }
  return all;
}
