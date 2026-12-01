import { afterEach, describe, expect, it, vi } from "vitest";
import { ARBITRARY_CODE_TOOLS, isToolAllowed } from "../../src/policy.js";
import type { ToolDef } from "../../src/registry.js";

function def(name: string, group: string, annotations?: ToolDef["annotations"]): ToolDef {
  return { name, group, title: name, description: `${name} does something useful for the test.`, input: {}, annotations };
}

const reader = def("list_markers", "markers", { readOnly: true });
const writer = def("add_marker", "markers", {});
const bare = def("move_clip", "timeline");
const deleter = def("delete_bin", "project", { destructive: true });
const script = def("execute_extendscript", "app", { destructive: true });
const everything = [reader, writer, bare, deleter, script];

const allowed = (env: NodeJS.ProcessEnv) => everything.filter((d) => isToolAllowed(d, env)).map((d) => d.name);
const ALL = everything.map((d) => d.name);

describe("isToolAllowed", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("exposes everything when no switch is set", () => {
    expect(allowed({})).toEqual(ALL);
  });

  describe("PMCP_TOOLSETS", () => {
    it("keeps only the named groups", () => {
      expect(allowed({ PMCP_TOOLSETS: "markers" })).toEqual(["list_markers", "add_marker"]);
      expect(allowed({ PMCP_TOOLSETS: "markers,app" })).toEqual(["list_markers", "add_marker", "execute_extendscript"]);
    });

    it("ignores case, spaces and empty entries", () => {
      expect(allowed({ PMCP_TOOLSETS: " Markers , ,PROJECT," })).toEqual(["list_markers", "add_marker", "delete_bin"]);
    });

    it("matches a group whatever its own casing", () => {
      const mixed = def("grade_clip", "Lumetri");
      expect(isToolAllowed(mixed, { PMCP_TOOLSETS: "lumetri" })).toBe(true);
      expect(isToolAllowed(mixed, { PMCP_TOOLSETS: "LUMETRI" })).toBe(true);
      expect(isToolAllowed(mixed, { PMCP_TOOLSETS: "markers" })).toBe(false);
    });

    it('treats "all", an empty value and only-separators as no restriction', () => {
      expect(allowed({ PMCP_TOOLSETS: "all" })).toEqual(ALL);
      expect(allowed({ PMCP_TOOLSETS: "markers,ALL" })).toEqual(ALL);
      expect(allowed({ PMCP_TOOLSETS: "" })).toEqual(ALL);
      expect(allowed({ PMCP_TOOLSETS: " , " })).toEqual(ALL);
    });

    it("exposes nothing for a group that does not exist", () => {
      expect(allowed({ PMCP_TOOLSETS: "no_such_group" })).toEqual([]);
    });
  });

  describe("PMCP_DISABLE_TOOLS", () => {
    it("hides the named tools and nothing else", () => {
      expect(allowed({ PMCP_DISABLE_TOOLS: "add_marker, DELETE_BIN" })).toEqual(["list_markers", "move_clip", "execute_extendscript"]);
    });

    it("does not match on a prefix or on a group name", () => {
      expect(allowed({ PMCP_DISABLE_TOOLS: "add,markers,delete_" })).toEqual(ALL);
    });

    it("wins over PMCP_TOOLSETS", () => {
      expect(allowed({ PMCP_TOOLSETS: "markers", PMCP_DISABLE_TOOLS: "list_markers" })).toEqual(["add_marker"]);
    });
  });

  describe("PMCP_READ_ONLY", () => {
    it("keeps only tools annotated readOnly", () => {
      expect(allowed({ PMCP_READ_ONLY: "1" })).toEqual(["list_markers"]);
    });

    it("hides a tool that has no annotations at all", () => {
      expect(isToolAllowed(bare, { PMCP_READ_ONLY: "1" })).toBe(false);
      expect(isToolAllowed(def("x_y", "g", { readOnly: false }), { PMCP_READ_ONLY: "1" })).toBe(false);
    });

    it.each(["1", "true", "TRUE", "yes", "on"])("is on for %j", (value) => {
      expect(allowed({ PMCP_READ_ONLY: value })).toEqual(["list_markers"]);
    });

    it.each(["", "0", "false", "False", "FALSE"])("is off for %j", (value) => {
      expect(allowed({ PMCP_READ_ONLY: value })).toEqual(ALL);
    });
  });

  describe("PMCP_NO_SCRIPTS", () => {
    it("hides the arbitrary-code tools only", () => {
      expect(allowed({ PMCP_NO_SCRIPTS: "1" })).toEqual(["list_markers", "add_marker", "move_clip", "delete_bin"]);
      expect(allowed({ PMCP_NO_SCRIPTS: "0" })).toEqual(ALL);
      expect(allowed({ PMCP_NO_SCRIPTS: "false" })).toEqual(ALL);
    });

    it("covers every tool listed in ARBITRARY_CODE_TOOLS, whatever its annotations say", () => {
      expect(ARBITRARY_CODE_TOOLS.has("execute_extendscript")).toBe(true);
      for (const name of ARBITRARY_CODE_TOOLS) {
        expect(isToolAllowed(def(name, "app", { readOnly: true }), { PMCP_NO_SCRIPTS: "1" })).toBe(false);
        expect(isToolAllowed(def(name, "app", { readOnly: true }), {})).toBe(true);
      }
    });
  });

  describe("PMCP_NO_DESTRUCTIVE", () => {
    it("hides tools annotated destructive", () => {
      expect(allowed({ PMCP_NO_DESTRUCTIVE: "1" })).toEqual(["list_markers", "add_marker", "move_clip"]);
      expect(allowed({ PMCP_NO_DESTRUCTIVE: "0" })).toEqual(ALL);
      expect(allowed({ PMCP_NO_DESTRUCTIVE: "false" })).toEqual(ALL);
    });
  });

  it("applies all switches together (a tool must pass every one)", () => {
    const env = { PMCP_TOOLSETS: "markers,project,app", PMCP_DISABLE_TOOLS: "add_marker", PMCP_NO_DESTRUCTIVE: "1", PMCP_NO_SCRIPTS: "1" };
    expect(allowed(env)).toEqual(["list_markers"]);
    expect(allowed({ ...env, PMCP_READ_ONLY: "1", PMCP_DISABLE_TOOLS: "list_markers" })).toEqual([]);
  });

  it("reads process.env when no environment is passed", () => {
    for (const key of ["PMCP_TOOLSETS", "PMCP_DISABLE_TOOLS", "PMCP_READ_ONLY", "PMCP_NO_SCRIPTS", "PMCP_NO_DESTRUCTIVE"]) vi.stubEnv(key, "");
    expect(isToolAllowed(writer)).toBe(true);
    vi.stubEnv("PMCP_READ_ONLY", "1");
    expect(isToolAllowed(writer)).toBe(false);
    expect(isToolAllowed(reader)).toBe(true);
    vi.stubEnv("PMCP_READ_ONLY", "");
    vi.stubEnv("PMCP_DISABLE_TOOLS", "list_markers");
    expect(isToolAllowed(reader)).toBe(false);
  });

  it("does not modify the tool definition or the environment", () => {
    const env = Object.freeze({ PMCP_TOOLSETS: "markers", PMCP_READ_ONLY: "1" }) as NodeJS.ProcessEnv;
    const frozen = Object.freeze({ ...reader, annotations: Object.freeze({ readOnly: true }) }) as ToolDef;
    expect(isToolAllowed(frozen, env)).toBe(true);
  });
});
