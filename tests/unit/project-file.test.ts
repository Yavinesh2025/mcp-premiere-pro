import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { isPremiereProjectXml, readProjectXml, sequencesInProjectXml } from "../../src/lib/project-file.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmcp-project-file-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const UID_A = "0b9b8c1e-2a3f-4c5d-8e6f-7a8b9c0d1e2f";
const UID_B = "11111111-2222-3333-4444-555555555555";

/** A cut-down project in Premiere's layout: tab indentation, nested <Name> elements inside a sequence. */
const PROJECT_XML = [
  '<?xml version="1.0" encoding="UTF-8" ?>',
  '<PremiereData Version="3">',
  '\t<Project ObjectRef="1"/>',
  `\t<Sequence ObjectUID="${UID_A}" ClassID="6a15d903-8739-11d5-af2d-9b7855ad8974" Version="11">`,
  "\t\t<Node Version=\"1\">",
  "\t\t\t<Properties Version=\"1\">",
  "\t\t\t\t<Name>Nested property name</Name>",
  "\t\t\t</Properties>",
  "\t\t</Node>",
  "\t\t<Name>Main Edit</Name>",
  "\t</Sequence>",
  '\t<Sequence ObjectRef="7"/>',
  `\t<Sequence ObjectUID="${UID_B.toUpperCase()}" ClassID="x" Version="11">`,
  "\t\t<Name>Rough &amp; Ready &lt;v2&gt;</Name>",
  "\t</Sequence>",
  "</PremiereData>",
  "",
].join("\n");

describe("readProjectXml", () => {
  it("gunzips a compressed .prproj", () => {
    const file = path.join(tmp, "gz.prproj");
    fs.writeFileSync(file, zlib.gzipSync(Buffer.from(PROJECT_XML, "utf8")));
    expect(readProjectXml(file)).toBe(PROJECT_XML);
  });

  it("reads an uncompressed project as UTF-8 text", () => {
    const file = path.join(tmp, "plain.prproj");
    const xml = PROJECT_XML.replace("Main Edit", "Café ünïcode");
    fs.writeFileSync(file, xml, "utf8");
    expect(readProjectXml(file)).toBe(xml);
  });

  it("treats a file that is only the 2-byte gzip magic as plain text", () => {
    const file = path.join(tmp, "magic.prproj");
    fs.writeFileSync(file, Buffer.from([0x1f, 0x8b]));
    expect(readProjectXml(file)).toBe(Buffer.from([0x1f, 0x8b]).toString("utf8"));
  });

  it("throws for a missing file and for a corrupt gzip stream", () => {
    expect(() => readProjectXml(path.join(tmp, "nope.prproj"))).toThrow(/ENOENT/);
    const file = path.join(tmp, "corrupt.prproj");
    fs.writeFileSync(file, Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02, 0x03]));
    expect(() => readProjectXml(file)).toThrow();
  });
});

describe("sequencesInProjectXml", () => {
  it("finds every sequence with its direct-child name, skipping ObjectRef references", () => {
    expect(sequencesInProjectXml(PROJECT_XML)).toEqual([
      { sequence_id: UID_A, name: "Main Edit" },
      { sequence_id: UID_B.toUpperCase(), name: "Rough & Ready <v2>" },
    ]);
  });

  it("works on XML read back from a gzipped file", () => {
    const file = path.join(tmp, "roundtrip.prproj");
    fs.writeFileSync(file, zlib.gzipSync(PROJECT_XML));
    const xml = readProjectXml(file);
    expect(isPremiereProjectXml(xml)).toBe(true);
    expect(sequencesInProjectXml(xml).map((s) => s.name)).toEqual(["Main Edit", "Rough & Ready <v2>"]);
  });

  it("finds the direct-child name with one-space-per-level indentation", () => {
    const xml = PROJECT_XML.replace(/\t/g, " ");
    expect(sequencesInProjectXml(xml)[0]).toEqual({ sequence_id: UID_A, name: "Main Edit" });
  });

  // BUG (minor, src/lib/project-file.ts:46): the direct-child regex assumes each nesting level adds
  // exactly ONE whitespace character. With 2-space indentation it finds no direct child and falls
  // back to the first <Name> anywhere, returning "Nested property name". Premiere writes tabs, so
  // real .prproj files are not affected today.
  it("finds the direct-child name with 2-space indentation", () => {
    const xml = PROJECT_XML.replace(/\t/g, "  ");
    expect(sequencesInProjectXml(xml)[0]).toEqual({ sequence_id: UID_A, name: "Main Edit" });
  });

  it("falls back to the first <Name> anywhere in the sequence when indentation gives no direct child", () => {
    const oneLine = `<PremiereData Version="3"><Sequence ObjectUID="${UID_A}"><Node><Name>Deep</Name></Node><Name>Direct</Name></Sequence></PremiereData>`;
    expect(sequencesInProjectXml(oneLine)).toEqual([{ sequence_id: UID_A, name: "Deep" }]);
  });

  it("returns an empty name when the sequence has no <Name>", () => {
    const xml = `<PremiereData>\n\t<Sequence ObjectUID="${UID_A}">\n\t\t<Other/>\n\t</Sequence>\n\t<Name>Outside</Name>\n</PremiereData>`;
    expect(sequencesInProjectXml(xml)).toEqual([{ sequence_id: UID_A, name: "" }]);
  });

  it("reads to the end of the text when </Sequence> is missing", () => {
    const xml = `<PremiereData>\n\t<Sequence ObjectUID="${UID_A}">\n\t\t<Name>Truncated</Name>`;
    expect(sequencesInProjectXml(xml)).toEqual([{ sequence_id: UID_A, name: "Truncated" }]);
  });

  it("ignores elements whose ObjectUID is not a 36-character GUID, and similar tag names", () => {
    const xml = [
      "<PremiereData>",
      '\t<Sequence ObjectUID="short-id">',
      "\t\t<Name>Bad id</Name>",
      "\t</Sequence>",
      `\t<SequenceSource ObjectUID="${UID_A}">`,
      "\t\t<Name>Not a sequence</Name>",
      "\t</SequenceSource>",
      "</PremiereData>",
    ].join("\n");
    expect(sequencesInProjectXml(xml)).toEqual([]);
    expect(sequencesInProjectXml("")).toEqual([]);
  });

  it("decodes named, decimal and hexadecimal character references", () => {
    const xml = `<Sequence ObjectUID="${UID_A}">\n\t<Name>&quot;Q&quot; &apos;s&apos; &#233;t&#xE9; &#x1F600; a&amp;b</Name>\n</Sequence>`;
    expect(sequencesInProjectXml(xml)[0].name).toBe("\"Q\" 's' été \u{1F600} a&b");
  });

  it("decodes &amp; last, so an escaped entity stays literal", () => {
    const xml = `<Sequence ObjectUID="${UID_A}">\n\t<Name>&amp;lt;tag&amp;gt; &amp;amp;</Name>\n</Sequence>`;
    expect(sequencesInProjectXml(xml)[0].name).toBe("&lt;tag&gt; &amp;");
  });

  // BUG (src/lib/project-file.ts:20-22): unescapeXml decodes numeric references before &amp;, so a
  // numeric reference that produces "&" is decoded a second time. "&#38;amp;" is the XML for the
  // literal text "&amp;", but the function returns "&".
  it("decodes a numeric reference to '&' only once", () => {
    const xml = `<Sequence ObjectUID="${UID_A}">\n\t<Name>&#38;amp; &#x26;lt;</Name>\n</Sequence>`;
    expect(sequencesInProjectXml(xml)[0].name).toBe("&amp; &lt;");
  });
});

describe("isPremiereProjectXml", () => {
  it("recognises the PremiereData root element", () => {
    expect(isPremiereProjectXml(PROJECT_XML)).toBe(true);
    expect(isPremiereProjectXml("<PremiereData>")).toBe(true);
    expect(isPremiereProjectXml("<PremiereData\n Version='3'>")).toBe(true);
  });

  it("rejects other XML, similar tag names and an empty string", () => {
    expect(isPremiereProjectXml('<?xml version="1.0"?><xmeml version="4"/>')).toBe(false);
    expect(isPremiereProjectXml("<PremiereDataX>")).toBe(false);
    expect(isPremiereProjectXml("<premieredata>")).toBe(false);
    expect(isPremiereProjectXml("")).toBe(false);
  });

  it("only looks at the first 2000 characters", () => {
    expect(isPremiereProjectXml(" ".repeat(1980) + "<PremiereData>")).toBe(true);
    expect(isPremiereProjectXml(" ".repeat(1990) + "<PremiereData>")).toBe(false);
  });
});
