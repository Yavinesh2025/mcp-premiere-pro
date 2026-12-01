import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { readMogrt, walkMogrts, zipEntries, zipRead } from "../../src/lib/graphics-mogrt.js";
import { captionTracksFromProjectXml, decodeCaptionText, decodeProjectFile } from "../../src/lib/graphics-prproj.js";
import {
  buildSrt,
  CaptionFormatError,
  checkReadability,
  formatSrtTime,
  parseSrt,
  parseSrtTime,
  readableChars,
  segmentsFromMarkers,
  shiftSegments,
  validateSegments,
} from "../../src/lib/graphics-captions.js";

describe("SRT timestamps", () => {
  it("formats seconds", () => {
    expect(formatSrtTime(0)).toBe("00:00:00,000");
    expect(formatSrtTime(1.5)).toBe("00:00:01,500");
    expect(formatSrtTime(3723.0456)).toBe("01:02:03,046");
    expect(formatSrtTime(-2)).toBe("00:00:00,000");
  });
  it("parses comma, dot and short forms", () => {
    expect(parseSrtTime("00:00:01,500")).toBe(1.5);
    expect(parseSrtTime("01:02:03.250")).toBeCloseTo(3723.25, 6);
    expect(parseSrtTime("02:03.5")).toBeCloseTo(123.5, 6);
    expect(parseSrtTime("00:00:05")).toBe(5);
    expect(parseSrtTime("00:61:00,000")).toBeNull();
    expect(parseSrtTime("abc")).toBeNull();
  });
  it("round-trips", () => {
    for (const s of [0, 0.001, 59.999, 3600, 86399.5]) expect(parseSrtTime(formatSrtTime(s))).toBeCloseTo(s, 3);
  });
});

describe("parseSrt", () => {
  it("reads a normal file with CRLF, BOM and multi-line text", () => {
    const text = "﻿1\r\n00:00:00,500 --> 00:00:02,000\r\nFirst line\r\nsecond line\r\n\r\n2\r\n00:00:02,500 --> 00:00:04,000\r\nTwo\r\n";
    const r = parseSrt(text);
    expect(r.skipped).toEqual([]);
    expect(r.segments).toEqual([
      { start: 0.5, end: 2, text: "First line\nsecond line" },
      { start: 2.5, end: 4, text: "Two" },
    ]);
  });
  it("tolerates missing indices, extra blank lines and cue settings", () => {
    const r = parseSrt("\n\n00:00:01.000 --> 00:00:02.000 align:start\nA\n\n\n\n3\n00:00:03,000 --> 00:00:04,000\nB\n");
    expect(r.segments.map((s) => s.text)).toEqual(["A", "B"]);
    expect(r.segments[0].start).toBe(1);
  });
  it("skips broken blocks with a reason", () => {
    const r = parseSrt("1\nnot a time\nhello\n\n2\n00:00:01,000 --> xx\nB\n\n3\n00:00:05,000 --> 00:00:06,000\nC\n");
    expect(r.segments).toHaveLength(1);
    expect(r.skipped.map((s) => s.block)).toEqual([1, 2]);
  });
  it("round-trips through buildSrt", () => {
    const segs = [
      { start: 0.5, end: 2, text: "One\nTwo" },
      { start: 2.5, end: 4.25, text: "Three" },
    ];
    const srt = buildSrt(segs);
    expect(srt.startsWith("1\r\n00:00:00,500 --> 00:00:02,000\r\nOne\r\nTwo\r\n\r\n2\r\n")).toBe(true);
    expect(parseSrt(srt).segments).toEqual(segs);
  });
});

describe("validateSegments", () => {
  it("accepts sorted, non-overlapping segments (back to back is fine)", () => {
    expect(validateSegments([{ start: 0, end: 1, text: "a" }, { start: 1, end: 2, text: "b" }])).toEqual([]);
  });
  it("flags end before start, disorder, overlap and empty text", () => {
    const p = validateSegments([
      { start: 2, end: 1, text: "a" },
      { start: 1, end: 3, text: "b" },
      { start: 2.5, end: 4, text: " " },
      { start: -1, end: 4, text: "x" },
    ]);
    const kinds = p.map((x) => `${x.index}:${x.problem}`);
    expect(kinds).toContain("0:end_before_start");
    expect(kinds).toContain("1:out_of_order");
    expect(kinds).toContain("2:overlap");
    expect(kinds).toContain("2:empty_text");
    expect(kinds).toContain("3:bad_time");
  });
  it("allowOverlap skips the overlap check", () => {
    expect(validateSegments([{ start: 0, end: 2, text: "a" }, { start: 1, end: 3, text: "b" }], { allowOverlap: true })).toEqual([]);
  });
});

describe("shiftSegments", () => {
  const segs = [
    { start: 0.5, end: 1, text: "a" },
    { start: 1.5, end: 3, text: "b" },
    { start: 4, end: 5, text: "c" },
  ];
  it("shifts later", () => {
    expect(shiftSegments(segs, 2).segments.map((s) => [s.start, s.end])).toEqual([[2.5, 3], [3.5, 5], [6, 7]]);
  });
  it("drops and clamps when shifting earlier", () => {
    const r = shiftSegments(segs, -2);
    expect(r.dropped).toBe(1);
    expect(r.clamped).toBe(1);
    expect(r.segments.map((s) => [s.start, s.end])).toEqual([[0, 1], [2, 3]]);
  });
  it("strict throws", () => {
    expect(() => shiftSegments(segs, -2, { strict: true })).toThrow(CaptionFormatError);
  });
});

describe("checkReadability", () => {
  it("counts readable characters without line breaks", () => {
    expect(readableChars("Hello  there\nfriend")).toBe("Hello therefriend".length);
  });
  it("reports clean captions as clean", () => {
    const r = checkReadability([{ start: 0, end: 2, text: "Short line" }]);
    expect(r.with_warnings).toBe(0);
    expect(r.captions[0].cps).toBe(5);
  });
  it("flags fast, long, short, too many lines, gaps and overlaps", () => {
    const r = checkReadability([
      { start: 0, end: 0.5, text: "This caption is far too fast to read in time" },
      { start: 0.55, end: 9, text: "a\nb\nc" },
      { start: 8, end: 9.5, text: "x".repeat(50) },
    ]);
    const issues = r.captions.map((c) => c.warnings.map((w) => w.issue));
    expect(issues[0]).toEqual(expect.arrayContaining(["too_fast", "too_short", "line_too_long"]));
    expect(issues[1]).toEqual(expect.arrayContaining(["too_many_lines", "too_long", "gap_too_small"]));
    expect(issues[2]).toEqual(expect.arrayContaining(["overlap", "line_too_long", "too_fast"]));
    expect(r.counts.line_too_long).toBe(2);
    expect(r.with_warnings).toBe(3);
  });
  it("honours custom limits", () => {
    const r = checkReadability([{ start: 0, end: 1, text: "0123456789" }], { max_cps: 5, max_line_length: 8 });
    expect(r.captions[0].warnings.map((w) => w.issue).sort()).toEqual(["line_too_long", "too_fast"]);
    expect(r.options.max_cps).toBe(5);
    expect(r.options.max_lines).toBe(2);
  });
});

describe("segmentsFromMarkers", () => {
  it("uses names, falls back to comments, and fills point markers to the next marker", () => {
    const r = segmentsFromMarkers(
      [
        { time: 4, duration: 0, name: "", comment: "Third" },
        { time: 0, duration: 1.5, name: "First", comment: "" },
        { time: 2, duration: 0, name: "Second", comment: "" },
        { time: 9, duration: 0, name: "", comment: "" },
      ],
      { defaultDuration: 3, sequenceEnd: 6 },
    );
    expect(r.segments).toEqual([
      { start: 0, end: 1.5, text: "First" },
      { start: 2, end: 4, text: "Second" },
      { start: 4, end: 6, text: "Third" },
    ]);
    expect(r.skipped).toEqual([{ time: 9, reason: "marker has no text" }]);
  });
});

// ---- .mogrt files -------------------------------------------------------------------------------

/** A minimal zip archive (first entry stored, the others deflated). */
function makeZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  Object.entries(files).forEach(([name, text], i) => {
    const raw = Buffer.from(text, "utf8");
    const method = i === 0 ? 0 : 8;
    const data = method === 0 ? raw : zlib.deflateRawSync(raw);
    const nameBuf = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  });
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

describe("mogrt files", () => {
  const definition = {
    authorApp: "aefx",
    capsuleName: "My Title",
    capsuleNameLocalized: { strDB: [{ localeString: "en_US", str: "My Title" }] },
    clientControls: [
      { id: "1", type: 6, uiName: { strDB: [{ localeString: "en_US", str: "Title" }] }, value: { strDB: [{ localeString: "en_US", str: "Hello" }] } },
      { id: "2", type: 4, uiName: { strDB: [{ localeString: "en_US", str: "Main Color" }] }, value: [1, 0, 0, 1] },
      { id: "3", type: 1, uiName: { strDB: [{ localeString: "en_US", str: "Flip" }] }, value: false },
      { id: "4", type: 99, uiName: { strDB: [] }, value: null },
    ],
    sourceInfoLocalized: { en_US: { duration: { scale: 12000, value: 60000 }, framerate: { ticksperframe: 10594584000 }, framesize: { size: { x: 1920, y: 1080 } } } },
    usedFontsLocalized: { en_US: ["MyriadPro-Regular"] },
  };

  it("reads stored and deflated zip entries", () => {
    const zip = makeZip({ "a.txt": "stored text", "b.txt": "deflated text ".repeat(20) });
    const entries = zipEntries(zip);
    expect(entries.map((e) => e.name)).toEqual(["a.txt", "b.txt"]);
    expect(zipRead(zip, entries[0]).toString()).toBe("stored text");
    expect(zipRead(zip, entries[1]).toString()).toBe("deflated text ".repeat(20));
    expect(() => zipEntries(Buffer.from("not a zip at all, definitely not"))).toThrow();
  });

  it("reads a template definition and finds .mogrt files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmcp-graphics-"));
    try {
      fs.mkdirSync(path.join(dir, "Titles"));
      const file = path.join(dir, "Titles", "My Title.mogrt");
      fs.writeFileSync(file, makeZip({ "thumb.png": "x", "definition.json": JSON.stringify(definition) }));
      fs.writeFileSync(path.join(dir, "notes.txt"), "not a template");
      expect(walkMogrts(dir, 10)).toEqual([file]);
      const info = readMogrt(file);
      expect(info).toMatchObject({ name: "My Title", author_app: "aefx", duration: 5, frame_rate: 23.976, width: 1920, height: 1080, fonts: ["MyriadPro-Regular"], has_thumbnail: true });
      expect(info.controls.map((c) => [c.name, c.type, c.default_value])).toEqual([
        ["Title", "text", "Hello"],
        ["Main Color", "color", [1, 0, 0, 1]],
        ["Flip", "checkbox", false],
        ["", "type_99", null],
      ]);
      const bad = path.join(dir, "bad.mogrt");
      fs.writeFileSync(bad, makeZip({ "other.json": "{}" }));
      expect(() => readMogrt(bad)).toThrow(/definition\.json/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---- caption tracks in project XML ---------------------------------------------------------------

function flatText(...strings: string[]): string {
  const parts: Buffer[] = [Buffer.alloc(12, 0x11)];
  for (const s of strings) {
    const b = Buffer.from(s, "utf8");
    const len = Buffer.alloc(4);
    len.writeUInt32LE(b.length, 0);
    parts.push(len, b, Buffer.from([0, 0, 0, 0]));
  }
  return Buffer.concat(parts).toString("base64");
}

describe("caption tracks from project XML", () => {
  it("decodes the caption text of a block", () => {
    expect(decodeCaptionText(flatText("AnimationType", "LucidaConsole", "Two\rlines"))).toBe("Two\nlines");
    expect(decodeCaptionText(Buffer.from([1, 2, 3]).toString("base64"))).toBeNull();
  });

  const T = 254016000000;
  const xml = `<?xml version="1.0"?><PremiereData>
  <Sequence ObjectUID="11111111-1111-1111-1111-111111111111" ClassID="x" Version="12">
    <TrackGroups Version="1">
      <TrackGroup Version="1" Index="0"><First>video</First><Second ObjectRef="84"/></TrackGroup>
      <TrackGroup Version="1" Index="2"><First>data</First><Second ObjectRef="86"/></TrackGroup>
    </TrackGroups>
    <Name>My Seq</Name>
    <PreviewFormatIdentifier>x</PreviewFormatIdentifier>
  </Sequence>
  <VideoTrackGroup ObjectID="84" ClassID="x" Version="1"><TrackGroup Version="1"><Tracks Version="1"></Tracks></TrackGroup></VideoTrackGroup>
  <DataTrackGroup ObjectID="86" ClassID="x" Version="1"><TrackGroup Version="1"><Tracks Version="1">
    <Track Index="1" ObjectURef="33333333-3333-3333-3333-333333333333"/>
    <Track Index="0" ObjectURef="22222222-2222-2222-2222-222222222222"/>
  </Tracks></TrackGroup></DataTrackGroup>
  <CaptionDataClipTrack ObjectUID="22222222-2222-2222-2222-222222222222" ClassID="x" Version="1"><TrackItems Version="1">
    <TrackItem Index="1" ObjectRef="111"/>
    <TrackItem Index="0" ObjectRef="110"/>
  </TrackItems></CaptionDataClipTrack>
  <CaptionDataClipTrack ObjectUID="33333333-3333-3333-3333-333333333333" ClassID="x" Version="1"><TrackItems Version="1"><TrackItem Index="0" ObjectRef="112"/></TrackItems></CaptionDataClipTrack>
  <CaptionDataClipTrackItem ObjectID="110" ClassID="x" Version="3"><TrackItem Version="4"><Start>${T / 2}</Start><End>${2 * T}</End></TrackItem>
    <BlockVector Version="1"><BlockVectorItem Index="0" ObjectRef="130"/></BlockVector></CaptionDataClipTrackItem>
  <CaptionDataClipTrackItem ObjectID="111" ClassID="x" Version="3"><TrackItem Version="4"><Start>${3 * T}</Start><End>${4 * T}</End></TrackItem>
    <BlockVector Version="1"><BlockVectorItem Index="0" ObjectRef="131"/></BlockVector></CaptionDataClipTrackItem>
  <Block ObjectID="130" ClassID="x" Version="1"><FormattedTextData Encoding="base64">${flatText("AnimationType", "Font", "First")}</FormattedTextData></Block>
  <Block ObjectID="131" ClassID="x" Version="1"><FormattedTextData Encoding="base64" BinaryHash="h-cafe">${flatText("AnimationType", "Font", "Café")}</FormattedTextData></Block>
  <CaptionDataClipTrackItem ObjectID="112" ClassID="x" Version="3"><TrackItem Version="4"><Start>${5 * T}</Start><End>${6 * T}</End></TrackItem>
    <BlockVector Version="1"><BlockVectorItem Index="0" ObjectRef="132"/></BlockVector></CaptionDataClipTrackItem>
  <Block ObjectID="132" ClassID="x" Version="1"><FormattedTextData Encoding="base64" BinaryHash="h-cafe"/></Block>
</PremiereData>`;

  it("lists tracks in order with captions in order, times in seconds", () => {
    const r = captionTracksFromProjectXml(xml, "11111111-1111-1111-1111-111111111111");
    expect(r.sequence_name).toBe("My Seq");
    expect(r.tracks).toEqual([
      { index: 0, captions: [{ start: 0.5, end: 2, text: "First" }, { start: 3, end: 4, text: "Café" }] },
      { index: 1, captions: [{ start: 5, end: 6, text: "Café" }] },
    ]);
  });

  it("uses the only sequence when the id differs, and reads gzipped files", () => {
    expect(captionTracksFromProjectXml(decodeProjectFile(zlib.gzipSync(Buffer.from(xml))), "other").tracks).toHaveLength(2);
    expect(() => captionTracksFromProjectXml("<PremiereData></PremiereData>")).toThrow(/one sequence/);
  });
});
