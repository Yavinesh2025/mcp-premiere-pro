import { describe, expect, it } from "vitest";
import { cell, firstSentence, renderToolsDoc } from "../../scripts/gen-docs.mjs";

const def = (name: string, group: string, extra: Record<string, unknown> = {}) => ({
  name,
  group,
  title: `Title of ${name}`,
  description: `Does ${name}. Second sentence that must not appear.`,
  input: {},
  ...extra,
});

describe("firstSentence", () => {
  it("keeps the first sentence only", () => {
    expect(firstSentence("Add a marker to a sequence at a time. Returns the new marker's id.")).toBe("Add a marker to a sequence at a time.");
    expect(firstSentence("Is the bridge up? Call this first.")).toBe("Is the bridge up?");
  });

  it("returns a description without a sentence break unchanged, on one line", () => {
    expect(firstSentence("List the toolsets")).toBe("List the toolsets");
    expect(firstSentence("Trim the clip\n  to the given\tduration.")).toBe("Trim the clip to the given duration.");
    expect(firstSentence("")).toBe("");
  });

  it("does not stop at abbreviations, decimals or file names", () => {
    expect(firstSentence("Search by keyword, e.g. Opacity or Blur. Returns matches.")).toBe("Search by keyword, e.g. Opacity or Blur.");
    expect(firstSentence("Works since Premiere Pro 26.5 and writes clip.mp4 next to it. Then returns.")).toBe("Works since Premiere Pro 26.5 and writes clip.mp4 next to it.");
    expect(firstSentence("Use ids, i.e. Stable ones. Done.")).toBe("Use ids, i.e. Stable ones.");
  });
});

describe("cell", () => {
  it("escapes what would break a Markdown table", () => {
    expect(cell("a | b")).toBe("a \\| b");
    expect(cell("line one\nline two")).toBe("line one line two");
    expect(cell("width <px> & more")).toBe("width &lt;px&gt; & more");
  });

  it("leaves code spans readable", () => {
    expect(cell("pass `<name>` or `a|b`")).toBe("pass `<name>` or `a\\|b`");
  });
});

describe("renderToolsDoc", () => {
  const defs = [
    def("zoom_timeline", "navigation"),
    def("ping", "app", { annotations: { readOnly: true } }),
    def("delete_bin", "project", { annotations: { destructive: true }, description: "Delete a bin | and its contents. Cannot be undone." }),
    def("get_app_info", "app", { annotations: { readOnly: true, idempotent: true } }),
    def("execute_extendscript", "app", { annotations: { destructive: true } }),
  ];
  const doc = renderToolsDoc(defs);
  const lines = doc.split("\n");

  it("uses LF line endings and ends with a single newline", () => {
    expect(doc).not.toContain("\r");
    expect(doc.endsWith("\n")).toBe(true);
    expect(doc.endsWith("\n\n")).toBe(false);
  });

  it("is deterministic and independent of the order groups were registered in", () => {
    expect(renderToolsDoc(defs)).toBe(doc);
    const regrouped = [defs[1], defs[3], defs[4], defs[2], defs[0]];
    expect(renderToolsDoc(regrouped)).toBe(doc);
  });

  it("summarises the groups, sorted by name, with counts", () => {
    const summary = lines.filter((l) => /^\| (\[|\*\*Total)/.test(l));
    expect(summary).toEqual(["| [app](#app) | 3 | 2 | 1 |", "| [navigation](#navigation) | 1 | 0 | 0 |", "| [project](#project) | 1 | 0 | 1 |", "| **Total** | **5** | **2** | **2** |"]);
    expect(doc).toContain("5 tools in 3 groups.");
  });

  it("has one section per group, in the same order", () => {
    expect(lines.filter((l) => l.startsWith("## "))).toEqual(["## app", "## navigation", "## project"]);
  });

  it("lists tools in registration order with title, one-line description and flags", () => {
    const rows = lines.filter((l) => l.startsWith("| `"));
    expect(rows).toEqual([
      "| `ping` | Title of ping | Does ping. | read-only |",
      "| `get_app_info` | Title of get_app_info | Does get_app_info. | read-only |",
      "| `execute_extendscript` | Title of execute_extendscript | Does execute_extendscript. | destructive |",
      "| `zoom_timeline` | Title of zoom_timeline | Does zoom_timeline. |  |",
      "| `delete_bin` | Title of delete_bin | Delete a bin \\| and its contents. | destructive |",
    ]);
  });

  it("keeps every table row on one line with the same number of columns as its header", () => {
    const columns = (line: string) => line.replace(/\\\|/g, "").split("|").length;
    let header = 0;
    for (const line of lines) {
      if (!line.startsWith("|")) {
        header = 0;
        continue;
      }
      if (!header) header = columns(line);
      expect(columns(line)).toBe(header);
    }
  });

  it("renders an empty registry without failing", () => {
    expect(renderToolsDoc([])).toContain("0 tools in 0 groups.");
  });
});
