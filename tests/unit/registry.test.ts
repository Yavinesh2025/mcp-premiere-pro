// Consistency of the whole tool surface: definitions (src/tools), host functions (host/*.jsx)
// and live specs (tests/live/*.live.mjs) must agree.
//
// PMCP_TEST_GROUPS=app,markers restricts every check to the named groups, for use while other
// groups are still being written. Unset, the checks are strict over everything.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { checkAndBundle, checkHostFile } from "../../scripts/build-host.mjs";
import { ARBITRARY_CODE_TOOLS } from "../../src/policy.js";
import { loadToolDefs, type ToolDef } from "../../src/registry.js";
import { ROOT, testGroups } from "./_host-vm.js";

const TOOLS_DIR = path.join(ROOT, "src", "tools");
const LIB_DIR = path.join(ROOT, "src", "lib");
const HOST_DIR = path.join(ROOT, "host");
const LIVE_DIR = path.join(ROOT, "tests", "live");
/** Host files that are shared infrastructure, not a tool group. */
const CORE_HOST_GROUPS = new Set(["json", "core", "testkit"]);

const only = testGroups();
const inScope = (group: string): boolean => !only || only.includes(group);
const scopeLabel = only ? `groups ${only.join(", ")}` : "all groups";

const listFiles = (dir: string, test: (f: string) => boolean): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).filter(test).sort() : []);
const hostGroupOf = (file: string): string => file.replace(/^\d+_/, "").replace(/\.jsx$/, "");

// ---- load the three sides -------------------------------------------------------------------

interface Loaded {
  def: ToolDef;
  /** Group according to the file the definition lives in. */
  file: string;
}

const moduleFiles = listFiles(TOOLS_DIR, (f) => f.endsWith(".ts") && !f.endsWith(".d.ts"));
const moduleErrors: string[] = [];
const loaded: Loaded[] = [];
for (const f of moduleFiles) {
  const group = f.replace(/\.ts$/, "");
  if (!inScope(group)) continue;
  try {
    const mod = await import(pathToFileURL(path.join(TOOLS_DIR, f)).href);
    if (!Array.isArray(mod.tools)) throw new Error('must export an array named "tools"');
    if (mod.tools.length === 0) throw new Error("exports no tools");
    for (const def of mod.tools as ToolDef[]) loaded.push({ def, file: group });
  } catch (err) {
    moduleErrors.push(`src/tools/${f}: ${(err as Error).message.split("\n")[0]}`);
  }
}
const defs = loaded.map((l) => l.def);
const toolNames = new Set(defs.map((d) => d.name));

const hostFiles = listFiles(HOST_DIR, (f) => f.endsWith(".jsx"));
const bundle = checkAndBundle({ write: false });
const hostFunctions = new Set<string>(bundle.functions);
/** Host functions per file, for the files in scope. */
const hostFunctionsInScope: Array<{ name: string; where: string }> = [];
for (const f of hostFiles) {
  const group = hostGroupOf(f);
  if (!inScope(group) && !CORE_HOST_GROUPS.has(group)) continue;
  const source = fs.readFileSync(path.join(HOST_DIR, f), "utf8").replace(/^\ufeff/, "");
  hostFunctionsInScope.push(...checkHostFile(path.join(HOST_DIR, f), source).functions);
}

/** Source with whole-line comments removed, so commented-out code does not count. */
const readCode = (file: string): string =>
  fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join("\n");

// ctx.host("name", ...) / ctx.host<T>("name", ...) calls in server-side code.
const hostCallNames = new Set<string>();
for (const dir of [TOOLS_DIR, LIB_DIR]) {
  for (const f of listFiles(dir, (x) => x.endsWith(".ts") && !x.endsWith(".d.ts"))) {
    for (const m of readCode(path.join(dir, f)).matchAll(/\bhost\s*(?:<[^()]*>)?\(\s*["'`]([A-Za-z0-9_]+)["'`]/g)) hostCallNames.add(m[1]);
  }
}

// t.tool("name", ...) and t.skip("name", ...) declarations per live spec.
const liveSpecs = listFiles(LIVE_DIR, (f) => f.endsWith(".live.mjs")).map((f) => {
  const code = readCode(path.join(LIVE_DIR, f));
  const names = (method: string) => [...code.matchAll(new RegExp(`\\bt\\.${method}\\(\\s*["'\`]([A-Za-z0-9_]+)["'\`]`, "g"))].map((m) => m[1]);
  return { file: f, group: f.replace(/\.live\.mjs$/, ""), tested: names("tool"), skipped: names("skip") };
});
const liveCovered = new Set(liveSpecs.flatMap((s) => [...s.tested, ...s.skipped]));

const describeTool = (l: Loaded): string => `${l.def.name} (src/tools/${l.file}.ts)`;
/** Tools that break a rule, as readable lines. An empty list is a pass. */
const offenders = (bad: (l: Loaded) => boolean | string | undefined | null): string[] =>
  loaded.flatMap((l) => {
    const result = bad(l);
    if (!result) return [];
    return [typeof result === "string" ? `${describeTool(l)}: ${result}` : describeTool(l)];
  });

// ---- the checks -----------------------------------------------------------------------------

describe(`tool registry (${scopeLabel})`, () => {
  afterEach(() => vi.unstubAllEnvs());

  it("loads every tool module", () => {
    if (only) {
      const missing = only.filter((g) => !moduleFiles.includes(`${g}.ts`));
      expect(missing, "PMCP_TEST_GROUPS names groups without a src/tools/<group>.ts").toEqual([]);
    }
    expect(moduleErrors).toEqual([]);
    expect(defs.length).toBeGreaterThan(0);
  });

  it("loadToolDefs() returns exactly the tools of the modules, in file then registration order", async () => {
    // Unfinished modules of other groups must not fail a restricted run; a strict run must
    // not hide a broken module behind the development switch.
    vi.stubEnv("PMCP_DEV", only ? "1" : "");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let all: ToolDef[];
    try {
      all = await loadToolDefs();
    } finally {
      stderr.mockRestore();
    }
    expect(all.filter((d) => inScope(d.group) || loaded.some((l) => l.def === d)).map((d) => d.name)).toEqual(defs.map((d) => d.name));
  });

  it("gives every tool a unique name", () => {
    const seen = new Map<string, string>();
    const duplicates: string[] = [];
    for (const l of loaded) {
      const first = seen.get(l.def.name);
      if (first) duplicates.push(`${l.def.name}: ${first} and src/tools/${l.file}.ts`);
      else seen.set(l.def.name, `src/tools/${l.file}.ts`);
    }
    expect(duplicates).toEqual([]);
  });

  it("names tools in snake_case, at most 64 characters", () => {
    expect(offenders((l) => typeof l.def.name !== "string" || !/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(l.def.name))).toEqual([]);
    expect(offenders((l) => String(l.def.name).length > 64 && `${String(l.def.name).length} characters`)).toEqual([]);
  });

  it("sets each tool's group to the name of the file it lives in", () => {
    expect(offenders((l) => l.def.group !== l.file && `group is ${JSON.stringify(l.def.group)}`)).toEqual([]);
  });

  it("gives every tool a title", () => {
    expect(offenders((l) => typeof l.def.title !== "string" || l.def.title.trim().length === 0)).toEqual([]);
    expect(offenders((l) => typeof l.def.title === "string" && /[\r\n]/.test(l.def.title) && "title spans several lines")).toEqual([]);
  });

  it("gives every tool a description of at least 40 characters", () => {
    expect(offenders((l) => (typeof l.def.description !== "string" || l.def.description.trim().length < 40) && `description is ${String(l.def.description ?? "").trim().length} characters`)).toEqual([]);
  });

  it("describes every input field", () => {
    expect(
      offenders((l) => {
        const input = l.def.input;
        if (!input || typeof input !== "object") return "input must be an object of zod schemas";
        const keys = Object.keys(input);
        if (keys.length === 0) return false;
        let properties: Record<string, { description?: string }> = {};
        try {
          const schema = z.toJSONSchema(z.object(input as z.ZodRawShape), { io: "input", unrepresentable: "any" }) as any;
          properties = schema.properties || {};
        } catch (err) {
          return `input is not a valid zod shape: ${(err as Error).message}`;
        }
        // The JSON schema is what a model reads; fall back to the zod metadata for fields
        // that JSON schema cannot represent.
        const undescribed = keys.filter((key) => {
          const text = properties[key]?.description ?? (input as any)[key]?.description;
          return typeof text !== "string" || text.trim().length === 0;
        });
        return undescribed.length ? `no .describe() on ${undescribed.join(", ")}` : false;
      }),
    ).toEqual([]);
  });

  it("names input fields in snake_case", () => {
    expect(
      offenders((l) => {
        const bad = Object.keys(l.def.input || {}).filter((key) => !/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(key));
        return bad.length ? `fields ${bad.join(", ")}` : false;
      }),
    ).toEqual([]);
  });

  it("never annotates a tool as both read-only and destructive", () => {
    expect(offenders((l) => !!l.def.annotations?.readOnly && !!l.def.annotations?.destructive)).toEqual([]);
  });

  it("uses only known annotation keys with boolean values", () => {
    const known = new Set(["readOnly", "destructive", "idempotent"]);
    expect(
      offenders((l) => {
        const bad = Object.entries(l.def.annotations || {}).filter(([key, value]) => !known.has(key) || (value !== undefined && typeof value !== "boolean"));
        return bad.length ? `annotations ${bad.map(([key]) => key).join(", ")}` : false;
      }),
    ).toEqual([]);
  });

  it("never annotates an arbitrary-code tool as read-only (PMCP_READ_ONLY would expose it)", () => {
    expect(offenders((l) => ARBITRARY_CODE_TOOLS.has(l.def.name) && !!l.def.annotations?.readOnly)).toEqual([]);
  });

  it("uses a positive timeout when a tool sets one", () => {
    expect(offenders((l) => l.def.timeoutMs !== undefined && !(typeof l.def.timeoutMs === "number" && l.def.timeoutMs > 0) && `timeoutMs is ${l.def.timeoutMs}`)).toEqual([]);
  });
});

describe(`host library (${scopeLabel})`, () => {
  it("passes the ExtendScript gates", () => {
    const relevant = bundle.problems.filter((p: string) => {
      const file = p.split(":")[0];
      const group = hostGroupOf(file);
      return inScope(group) || CORE_HOST_GROUPS.has(group);
    });
    expect(relevant).toEqual([]);
  });

  it("has a host function for every tool without a custom handler", () => {
    expect(
      offenders((l) => {
        if (l.def.handler) return false;
        const fn = l.def.hostFn ?? l.def.name;
        return !hostFunctions.has(fn) && `no P.fn.${fn} in host/*.jsx`;
      }),
    ).toEqual([]);
  });

  it("points hostFn at an existing host function", () => {
    expect(offenders((l) => l.def.hostFn !== undefined && !hostFunctions.has(l.def.hostFn) && `hostFn ${l.def.hostFn} does not exist`)).toEqual([]);
  });

  it("only calls host functions that exist from server-side code", () => {
    if (only) return; // other groups' host files may not be written yet
    expect([...hostCallNames].filter((name) => !hostFunctions.has(name)).sort()).toEqual([]);
  });

  it("has no public host function that nothing uses", () => {
    const referenced = new Set<string>(hostCallNames);
    for (const d of defs) {
      referenced.add(d.name);
      if (d.hostFn) referenced.add(d.hostFn);
    }
    const unused = hostFunctionsInScope.filter((fn) => !fn.name.startsWith("_") && !referenced.has(fn.name)).map((fn) => `P.fn.${fn.name} (${fn.where})`);
    expect(unused).toEqual([]);
  });
});

describe(`live suite coverage (${scopeLabel})`, () => {
  it("covers every tool with t.tool() or t.skip() in a live spec", () => {
    expect(offenders((l) => !liveCovered.has(l.def.name) && "no t.tool() or t.skip() in tests/live/*.live.mjs")).toEqual([]);
  });

  it("declares only registered tools in the live specs", () => {
    const stale = liveSpecs
      .filter((s) => inScope(s.group))
      .flatMap((s) => [...s.tested, ...s.skipped].filter((name) => !toolNames.has(name)).map((name) => `${name} (tests/live/${s.file})`));
    expect(stale).toEqual([]);
  });

  // One spec owns each tool. Inside that spec a t.skip may sit next to the t.tool block as the
  // fallback for a missing prerequisite (e.g. "skip when ffmpeg is not installed"), so a test and
  // a skip in the SAME file are fine; two t.tool blocks, or coverage spread over files, are not.
  it("tests each tool in one spec only, with at most one t.tool block", () => {
    const where = new Map<string, { file: string; kind: "tool" | "skip" }[]>();
    for (const s of liveSpecs.filter((x) => inScope(x.group))) {
      for (const name of s.tested) where.set(name, [...(where.get(name) || []), { file: s.file, kind: "tool" }]);
      for (const name of s.skipped) where.set(name, [...(where.get(name) || []), { file: s.file, kind: "skip" }]);
    }
    const repeated = [...where]
      .filter(([, places]) => new Set(places.map((p) => p.file)).size > 1 || places.filter((p) => p.kind === "tool").length > 1)
      .map(([name, places]) => `${name}: ${places.map((p) => `t.${p.kind} in ${p.file}`).join(", ")}`);
    expect(repeated).toEqual([]);
  });
});
