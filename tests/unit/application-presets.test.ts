import { describe, expect, it } from "vitest";
import { describeSequencePreset, listSequencePresets } from "../../src/lib/application-presets.js";
import { tools } from "../../src/tools/application.js";

const WIN_ROOT = "C:\\Program Files\\Adobe\\Adobe Premiere Pro 2026\\Settings\\SequencePresets";
const MAC_ROOT = "/Applications/Adobe Premiere Pro 2026/Adobe Premiere Pro 2026.app/Contents/Settings/SequencePresets";

const PATHS = [
  `${WIN_ROOT}\\Digital SLR\\1080p\\DSLR 1080p25.sqpreset`,
  `${WIN_ROOT}\\Digital SLR\\1080p\\DSLR 1080p30.sqpreset`,
  `${WIN_ROOT}\\Digital SLR\\720p\\DSLR 720p25.sqpreset`,
  `${WIN_ROOT}\\AVCHD\\1080p\\AVCHD 1080p25.sqpreset`,
  `${WIN_ROOT}\\HDR\\HLG\\HLG 2160p50.sqpreset`,
];

describe("describeSequencePreset", () => {
  it("splits a Windows path into name and category folder, keeping the original path", () => {
    const p = PATHS[0];
    expect(describeSequencePreset(p)).toEqual({ name: "DSLR 1080p25", folder: "Digital SLR/1080p", path: p });
  });

  it("handles macOS paths", () => {
    const p = `${MAC_ROOT}/AVCHD/1080p/AVCHD 1080p25.sqpreset`;
    expect(describeSequencePreset(p)).toEqual({ name: "AVCHD 1080p25", folder: "AVCHD/1080p", path: p });
  });

  it("removes the .sqpreset extension case-insensitively and only at the end", () => {
    expect(describeSequencePreset(`${WIN_ROOT}\\X\\Mine.SQPRESET`).name).toBe("Mine");
    expect(describeSequencePreset(`${WIN_ROOT}\\X\\a.sqpreset.bak`).name).toBe("a.sqpreset.bak");
  });

  it("gives an empty folder for a preset directly in SequencePresets", () => {
    expect(describeSequencePreset(`${WIN_ROOT}\\Top.sqpreset`)).toMatchObject({ name: "Top", folder: "" });
  });

  it("uses the deepest SequencePresets folder when the name occurs twice", () => {
    expect(describeSequencePreset("/a/SequencePresets/b/SequencePresets/c/d/x.sqpreset").folder).toBe("c/d");
  });

  it("falls back to the parent folder name when the path has no SequencePresets folder", () => {
    expect(describeSequencePreset("D:/custom/My Presets/Custom.sqpreset")).toMatchObject({ name: "Custom", folder: "My Presets" });
    // The marker is matched case-sensitively.
    expect(describeSequencePreset("/x/sequencepresets/Cat/Sub/p.sqpreset").folder).toBe("Sub");
  });

  it("copes with a bare file name and an empty string", () => {
    expect(describeSequencePreset("only.sqpreset")).toEqual({ name: "only", folder: "", path: "only.sqpreset" });
    expect(describeSequencePreset("")).toEqual({ name: "", folder: "", path: "" });
  });
});

describe("listSequencePresets", () => {
  it("returns everything (in order) when there is no filter", () => {
    const r = listSequencePresets(PATHS);
    expect(r).toMatchObject({ total: 5, matched: 5, returned: 5 });
    expect(r.presets.map((p) => p.name)).toEqual(["DSLR 1080p25", "DSLR 1080p30", "DSLR 720p25", "AVCHD 1080p25", "HLG 2160p50"]);
  });

  it("treats an empty or blank filter as no filter", () => {
    expect(listSequencePresets(PATHS, "").matched).toBe(5);
    expect(listSequencePresets(PATHS, "   \t ").matched).toBe(5);
  });

  it("requires every word, case-insensitively, in the name or the folder", () => {
    expect(listSequencePresets(PATHS, "1080P 25").presets.map((p) => p.name)).toEqual(["DSLR 1080p25", "AVCHD 1080p25"]);
    // "digital" only appears in the folder, "720p" in the name (and folder).
    expect(listSequencePresets(PATHS, "digital 720p").presets.map((p) => p.name)).toEqual(["DSLR 720p25"]);
    // A folder-only word works too.
    expect(listSequencePresets(PATHS, "hdr").presets.map((p) => p.name)).toEqual(["HLG 2160p50"]);
    expect(listSequencePresets(PATHS, "  avchd   1080p ").matched).toBe(1);
  });

  it("returns an empty list when nothing matches, but still reports the total", () => {
    expect(listSequencePresets(PATHS, "8k")).toEqual({ total: 5, matched: 0, returned: 0, presets: [] });
    expect(listSequencePresets([], "x")).toEqual({ total: 0, matched: 0, returned: 0, presets: [] });
  });

  it("caps the list with limit while matched keeps the full count", () => {
    const r = listSequencePresets(PATHS, "dslr", 2);
    expect(r).toMatchObject({ total: 5, matched: 3, returned: 2 });
    expect(r.presets.map((p) => p.name)).toEqual(["DSLR 1080p25", "DSLR 1080p30"]);
  });

  it("defaults the limit to 50", () => {
    const many = Array.from({ length: 120 }, (_, i) => `${WIN_ROOT}\\Bulk\\P${i}.sqpreset`);
    const r = listSequencePresets(many);
    expect(r).toMatchObject({ total: 120, matched: 120, returned: 50 });
    expect(r.presets[49].name).toBe("P49");
  });
});

describe("list_sequence_presets tool handler", () => {
  const def = tools.find((t) => t.name === "list_sequence_presets");

  it("names and filters the host's raw paths on the server", async () => {
    const calls: unknown[] = [];
    const ctx = {
      host: async (fn: string, args: unknown) => {
        calls.push([fn, args]);
        return { paths: PATHS };
      },
    };
    const r = (await def!.handler!({ filter: "1080p 25" }, ctx as never)) as ReturnType<typeof listSequencePresets>;
    expect(calls).toEqual([["list_sequence_presets", {}]]);
    expect(r).toMatchObject({ total: 5, matched: 2, returned: 2 });
  });

  it("survives a host result without paths and stringifies non-string entries", async () => {
    const empty = await def!.handler!({}, { host: async () => ({}) } as never);
    expect(empty).toEqual({ total: 0, matched: 0, returned: 0, presets: [] });
    const odd = (await def!.handler!({ limit: 1 }, { host: async () => ({ paths: [42, PATHS[0]] }) } as never)) as ReturnType<typeof listSequencePresets>;
    expect(odd).toMatchObject({ total: 2, matched: 2, returned: 1 });
    expect(odd.presets[0]).toEqual({ name: "42", folder: "", path: "42" });
  });
});
