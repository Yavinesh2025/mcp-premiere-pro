import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { BridgeClient, BridgeError } from "../../src/bridge/client.js";
import { isToolAllowed } from "../../src/policy.js";
import { imageResult, loadToolDefs, RawResult, tool, type ToolDef } from "../../src/registry.js";
import { buildServer, toErrorResult, toResult } from "../../src/server.js";
import { testGroups } from "./_host-vm.js";

// buildServer() discovers tools through loadToolDefs(). Most tests below hand it a small
// catalogue instead; with `catalogue.defs === null` the real registry is used.
const catalogue = vi.hoisted(() => ({ defs: null as any[] | null }));
vi.mock("../../src/registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/registry.js")>();
  return { ...actual, loadToolDefs: async () => catalogue.defs ?? actual.loadToolDefs() };
});

const textOf = (result: any): string => result.content.find((c: any) => c.type === "text").text;
const jsonOf = (result: any): any => JSON.parse(textOf(result));

describe("toResult", () => {
  it("returns a string as it is", () => {
    expect(toResult("already text")).toEqual({ content: [{ type: "text", text: "already text" }] });
  });

  it("serialises data as JSON text that parses back to the same value", () => {
    const data = { clip_id: "7", times: [0, 1.5], nested: { ok: true, none: null }, name: "caf\u00e9 \"x\"" };
    const result = toResult(data);
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe("text");
    expect(jsonOf(result)).toEqual(data);
    expect(result).not.toHaveProperty("isError", true);
  });

  it.each([
    ["undefined", undefined, null],
    ["null", null, null],
    ["zero", 0, 0],
    ["false", false, false],
    ["an empty array", [], []],
  ])("turns %s into valid JSON", (_label, value, expected) => {
    expect(jsonOf(toResult(value))).toEqual(expected);
  });

  it("passes the content blocks of a RawResult through untouched", () => {
    const blocks = [
      { type: "image" as const, data: "QUJD", mimeType: "image/png" },
      { type: "text" as const, text: '{"width":1920}' },
    ];
    const ok = toResult(new RawResult(blocks));
    expect(ok.content).toEqual(blocks);
    expect(ok.isError).toBeFalsy();
    expect(toResult(new RawResult(blocks, true)).isError).toBe(true);
  });
});

describe("toErrorResult", () => {
  const errorOf = (err: unknown) => {
    const result = toErrorResult(err);
    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    return jsonOf(result).error;
  };

  it("reports a BridgeError with code, message, hint and details", () => {
    expect(errorOf(new BridgeError("NOT_FOUND", "No clip with clip_id 9", "List the clips first.", { clip_id: "9" }))).toEqual({
      code: "NOT_FOUND",
      message: "No clip with clip_id 9",
      hint: "List the clips first.",
      details: { clip_id: "9" },
    });
  });

  it("leaves out hint and details when there are none", () => {
    expect(errorOf(new BridgeError("TIMEOUT", "Premiere Pro did not answer within 30 s."))).toEqual({ code: "TIMEOUT", message: "Premiere Pro did not answer within 30 s." });
  });

  it("keeps details that are falsy but present", () => {
    expect(errorOf(new BridgeError("FAILED", "x", undefined, 0)).details).toBe(0);
    expect(errorOf(new BridgeError("FAILED", "x", undefined, false)).details).toBe(false);
  });

  it("uses ERROR for a plain Error and keeps its message", () => {
    expect(errorOf(new Error("ffmpeg exited with code 1"))).toEqual({ code: "ERROR", message: "ffmpeg exited with code 1" });
  });

  it("uses the code of any error that carries one", () => {
    expect(errorOf(Object.assign(new Error("no such file"), { code: "ENOENT" }))).toMatchObject({ code: "ENOENT", message: "no such file" });
  });

  it.each([
    ["a string", "just text", "just text"],
    ["a number", 42, "42"],
    ["null", null, "null"],
    ["undefined", undefined, "undefined"],
  ])("survives %s being thrown", (_label, value, message) => {
    expect(errorOf(value)).toEqual({ code: "ERROR", message });
  });
});

// ---- buildServer --------------------------------------------------------------------------

interface FakeBridge {
  calls: Array<{ fn: string; args: unknown; opts: unknown }>;
  call: (fn: string, args?: unknown, opts?: unknown) => Promise<unknown>;
  close: () => void;
}

function fakeBridge(impl: (fn: string, args: any) => unknown = () => ({ ok: true })): FakeBridge {
  const bridge: FakeBridge = {
    calls: [],
    call: async (fn, args, opts) => {
      bridge.calls.push({ fn, args, opts });
      return impl(fn, args);
    },
    close: () => {},
  };
  return bridge;
}

const open: Array<{ close: () => Promise<void> }> = [];

async function connect(defs: ToolDef[] | null, bridge: FakeBridge, env: NodeJS.ProcessEnv = {}) {
  catalogue.defs = defs;
  const built = await buildServer(env, bridge as unknown as BridgeClient);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "unit-test", version: "1.0.0" });
  await built.server.connect(serverSide);
  await client.connect(clientSide);
  open.push(client, built.server);
  return { ...built, client };
}

const sampleDefs = (): ToolDef[] => [
  tool({
    name: "get_thing",
    group: "things",
    title: "Get a thing",
    description: "Read one thing by id. Returns its name and duration in seconds.",
    input: { thing_id: z.string().describe("Stable id of the thing."), detail: z.boolean().optional().describe("Include details. Default false.") },
    annotations: { readOnly: true },
  }),
  tool({
    name: "rename_thing",
    group: "things",
    title: "Rename a thing",
    description: "Rename a thing. Returns the old and the new name of the thing.",
    input: { thing_id: z.string().describe("Stable id of the thing."), name: z.string().min(1).describe("New name.") },
    hostFn: "set_thing_name",
    timeoutMs: 120000,
  }),
  tool({
    name: "delete_thing",
    group: "things",
    title: "Delete a thing",
    description: "Delete a thing for good. Returns the id of the deleted thing.",
    input: { thing_id: z.string().describe("Stable id of the thing.") },
    annotations: { destructive: true, idempotent: true },
  }),
  tool({
    name: "count_things",
    group: "reports",
    title: "Count things",
    description: "Count things on the server side by combining two host calls.",
    input: { factor: z.number().int().optional().describe("Multiply the count by this. Default 1.") },
    annotations: { readOnly: true },
    handler: async (args, ctx) => {
      const a = await ctx.host<{ n: number }>("count_a");
      const b = await ctx.host<{ n: number }>("count_b", { deep: true }, { timeoutMs: 5000 });
      return { total: (a.n + b.n) * (args.factor ?? 1), catalogue: ctx.catalog().map((d) => d.name) };
    },
  }),
  tool({
    name: "break_thing",
    group: "reports",
    title: "Break a thing",
    description: "A handler that throws an ordinary exception, for the error path.",
    input: {},
    handler: async () => {
      throw new Error("the handler blew up");
    },
  }),
];

describe("buildServer", () => {
  afterEach(async () => {
    catalogue.defs = null;
    for (const c of open.splice(0)) await c.close().catch(() => {});
    vi.unstubAllEnvs();
  });

  it("registers every tool with its title, description, argument schema and hints", async () => {
    const { client, tools } = await connect(sampleDefs(), fakeBridge());
    const listed = (await client.listTools()).tools;
    expect(listed.map((t) => t.name).sort()).toEqual(["break_thing", "count_things", "delete_thing", "get_thing", "rename_thing"]);
    expect(tools.map((t) => t.name)).toEqual(sampleDefs().map((t) => t.name));

    const byName = new Map(listed.map((t) => [t.name, t]));
    const get = byName.get("get_thing")!;
    expect(get.title ?? get.annotations?.title).toBe("Get a thing");
    expect(get.description).toBe("Read one thing by id. Returns its name and duration in seconds.");
    expect(get.inputSchema.properties).toMatchObject({ thing_id: { type: "string", description: "Stable id of the thing." }, detail: { description: "Include details. Default false." } });
    expect(get.inputSchema.required).toEqual(["thing_id"]);
    // A read-only tool is also idempotent; nothing here talks to the open world.
    expect(get.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(byName.get("rename_thing")!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(byName.get("delete_thing")!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
  });

  it("calls the host function named after the tool with the validated arguments", async () => {
    const bridge = fakeBridge(() => ({ name: "Intro", duration: 6 }));
    const { client } = await connect(sampleDefs(), bridge);
    const result = await client.callTool({ name: "get_thing", arguments: { thing_id: "t1", detail: true } });
    expect(result.isError).toBeFalsy();
    expect(jsonOf(result)).toEqual({ name: "Intro", duration: 6 });
    expect(bridge.calls).toHaveLength(1);
    expect(bridge.calls[0].fn).toBe("get_thing");
    expect(bridge.calls[0].args).toEqual({ thing_id: "t1", detail: true });
  });

  it("uses hostFn and the tool's timeout when they are set", async () => {
    const bridge = fakeBridge(() => ({ old: "A", new: "B" }));
    const { client } = await connect(sampleDefs(), bridge);
    await client.callTool({ name: "rename_thing", arguments: { thing_id: "t1", name: "B" } });
    expect(bridge.calls).toEqual([{ fn: "set_thing_name", args: { thing_id: "t1", name: "B" }, opts: { timeoutMs: 120000 } }]);
  });

  it("runs a custom handler with a context that reaches the host and the catalogue", async () => {
    const bridge = fakeBridge((fn) => ({ n: fn === "count_a" ? 2 : 5 }));
    const { client } = await connect(sampleDefs(), bridge);
    const result = await client.callTool({ name: "count_things", arguments: { factor: 3 } });
    expect(jsonOf(result)).toEqual({ total: 21, catalogue: ["get_thing", "rename_thing", "delete_thing", "count_things", "break_thing"] });
    expect(bridge.calls).toEqual([
      { fn: "count_a", args: {}, opts: undefined },
      { fn: "count_b", args: { deep: true }, opts: { timeoutMs: 5000 } },
    ]);
  });

  it("returns a failing host call as isError content with the bridge's code, not as an exception", async () => {
    const bridge = fakeBridge(() => {
      throw new BridgeError("NOT_FOUND", "No thing with thing_id nope", "List things first.", { thing_id: "nope" });
    });
    const { client } = await connect(sampleDefs(), bridge);
    const result = await client.callTool({ name: "get_thing", arguments: { thing_id: "nope" } });
    expect(result.isError).toBe(true);
    expect(jsonOf(result)).toEqual({ error: { code: "NOT_FOUND", message: "No thing with thing_id nope", hint: "List things first.", details: { thing_id: "nope" } } });
  });

  it("returns a throwing handler as isError content and keeps serving", async () => {
    const { client } = await connect(sampleDefs(), fakeBridge());
    const broken = await client.callTool({ name: "break_thing", arguments: {} });
    expect(broken.isError).toBe(true);
    expect(jsonOf(broken)).toEqual({ error: { code: "ERROR", message: "the handler blew up" } });
    const after = await client.callTool({ name: "delete_thing", arguments: { thing_id: "t1" } });
    expect(after.isError).toBeFalsy();
  });

  it("does not run a tool whose arguments fail validation", async () => {
    const bridge = fakeBridge();
    const { client } = await connect(sampleDefs(), bridge);
    const outcome = await client.callTool({ name: "rename_thing", arguments: { thing_id: "t1", name: "" } }).then(
      (r) => ({ rejected: false, isError: !!r.isError }),
      () => ({ rejected: true, isError: true }),
    );
    expect(outcome.isError).toBe(true);
    expect(bridge.calls).toEqual([]);
  });

  it("returns image content from a handler as an image block", async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pmcp-unit-img-")), "frame.png");
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    fs.writeFileSync(file, bytes);
    const defs = [
      tool({
        name: "capture_thing",
        group: "things",
        title: "Capture a thing",
        description: "Return a picture of a thing followed by its metadata as JSON.",
        input: {},
        annotations: { readOnly: true },
        handler: async () => imageResult(file, { width: 2, height: 1 }),
      }),
    ];
    try {
      const { client } = await connect(defs, fakeBridge());
      const result: any = await client.callTool({ name: "capture_thing", arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(result.content[0]).toEqual({ type: "image", data: bytes.toString("base64"), mimeType: "image/png" });
      expect(JSON.parse(result.content[1].text)).toEqual({ width: 2, height: 1 });
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it("exposes only the tools the policy allows", async () => {
    const readOnly = await connect(sampleDefs(), fakeBridge(), { PMCP_READ_ONLY: "1" });
    expect((await readOnly.client.listTools()).tools.map((t) => t.name).sort()).toEqual(["count_things", "get_thing"]);
    expect(readOnly.tools.map((t) => t.name)).toEqual(["get_thing", "count_things"]);
    await expect(
      readOnly.client.callTool({ name: "delete_thing", arguments: { thing_id: "t1" } }).then((r) => {
        if (r.isError) throw new Error("tool error");
        return r;
      }),
    ).rejects.toThrow();

    const oneGroup = await connect(sampleDefs(), fakeBridge(), { PMCP_TOOLSETS: "reports", PMCP_DISABLE_TOOLS: "break_thing" });
    expect((await oneGroup.client.listTools()).tools.map((t) => t.name)).toEqual(["count_things"]);
  });

  it("refuses to start with two tools of the same name, except in development mode", async () => {
    const twice = [...sampleDefs(), tool({ ...sampleDefs()[0], group: "other", title: "A second get_thing" })];
    catalogue.defs = twice;
    await expect(buildServer({}, fakeBridge() as unknown as BridgeClient)).rejects.toThrow(/get_thing/);

    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const built = await buildServer({ PMCP_DEV: "1" }, fakeBridge() as unknown as BridgeClient);
      expect(built.tools.filter((t) => t.name === "get_thing")).toHaveLength(1);
      expect(built.tools.find((t) => t.name === "get_thing")!.group).toBe("things");
      expect(built.tools).toHaveLength(sampleDefs().length);
    } finally {
      stderr.mockRestore();
    }
  });

  it("serves the real tool registry", async () => {
    const groups = testGroups();
    // While groups are still being written (PMCP_TEST_GROUPS), tolerate unfinished modules.
    if (groups) vi.stubEnv("PMCP_DEV", "1");
    else vi.stubEnv("PMCP_DEV", "");
    const env: NodeJS.ProcessEnv = groups ? { PMCP_TOOLSETS: groups.join(","), PMCP_DEV: "1" } : {};
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const bridge = fakeBridge(() => {
        throw new BridgeError("NOT_RUNNING", "Premiere Pro's MCP bridge is not running (no bridge.json found).", "Start Premiere Pro.");
      });
      const { client, tools } = await connect(null, bridge, env);
      const expected = (await loadToolDefs()).filter((d) => isToolAllowed(d, env)).map((d) => d.name);
      expect(expected.length).toBeGreaterThan(0);
      expect(tools.map((t) => t.name)).toEqual([...new Set(expected)]);

      const listed: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        listed.push(...page.tools.map((t) => t.name));
        cursor = page.nextCursor;
      } while (cursor);
      expect(listed.sort()).toEqual([...new Set(expected)].sort());

      // With Premiere not running, a real tool answers with an error result instead of throwing.
      if (listed.includes("ping")) {
        const result = await client.callTool({ name: "ping", arguments: {} });
        expect(result.isError).toBe(true);
        expect(jsonOf(result).error).toMatchObject({ code: "NOT_RUNNING", hint: "Start Premiere Pro." });
      }
    } finally {
      stderr.mockRestore();
    }
  });
});
