import { describe, expect, it } from "vitest";
import {
  buildYoutubeChapters,
  decodeText,
  detectDelimiter,
  detectMarkerFormat,
  formatYoutubeTimestamp,
  MarkerFormatError,
  markersToCsv,
  markersToJson,
  normalizeMarkerColor,
  normalizeMarkerType,
  parseMarkersCsv,
  parseMarkersJson,
  parseTime,
  parseYoutubeChapters,
  splitCsv,
  type MarkerRecord,
} from "../../src/lib/markers-format.js";

const rec = (time: number, name: string, extra: Partial<MarkerRecord> = {}): MarkerRecord => ({
  name,
  comment: "",
  time,
  duration: 0,
  type: "comment",
  ...extra,
});

describe("formatYoutubeTimestamp", () => {
  it("uses M:SS below an hour and H:MM:SS above", () => {
    expect(formatYoutubeTimestamp(0)).toBe("0:00");
    expect(formatYoutubeTimestamp(75.9)).toBe("1:15");
    expect(formatYoutubeTimestamp(3723)).toBe("1:02:03");
  });

  it("can force the hour field so every line of a long video lines up", () => {
    expect(formatYoutubeTimestamp(65, true)).toBe("0:01:05");
  });

  it("never prints a negative time", () => {
    expect(formatYoutubeTimestamp(-4)).toBe("0:00");
  });
});

describe("parseTime", () => {
  it("reads plain seconds, M:SS and H:MM:SS", () => {
    expect(parseTime("12.5")).toBe(12.5);
    expect(parseTime(3)).toBe(3);
    expect(parseTime("1:30")).toBe(90);
    expect(parseTime("1:00:02.5")).toBe(3602.5);
    expect(parseTime("-0:05")).toBe(-5);
  });

  it("reads frame timecode only when the frame rate is known", () => {
    expect(parseTime("00:00:01:15", 30)).toBe(1.5);
    expect(parseTime("00:00:01:15")).toBeNull();
  });

  it("applies drop-frame counting for 29.97 timecode written with a semicolon", () => {
    // 00:01:00;02 is the first valid frame of minute 1 in drop-frame: frame 1800.
    expect(parseTime("00:01:00;02", 29.97)).toBeCloseTo(1800 / 29.97, 6);
    // The same digits as non-drop timecode count 1802 frames.
    expect(parseTime("00:01:00:02", 29.97)).toBeCloseTo(1802 / 29.97, 6);
  });

  it("returns null for text that is not a time", () => {
    for (const bad of ["", "abc", "1:2:3:4:5", "1:xx", null, undefined, Number.NaN, {}]) expect(parseTime(bad as never)).toBeNull();
  });
});

describe("normalizeMarkerType / normalizeMarkerColor", () => {
  it("maps the spellings Premiere and people use to canonical types", () => {
    expect(normalizeMarkerType("Chapter")).toBe("chapter");
    expect(normalizeMarkerType("Web Link")).toBe("web_link");
    expect(normalizeMarkerType("WebLink")).toBe("web_link");
    expect(normalizeMarkerType("Segmentation Marker")).toBe("segmentation");
    expect(normalizeMarkerType("flash cue")).toBeNull();
    expect(normalizeMarkerType(3)).toBeNull();
  });

  it("accepts colour indices 0-7 and the colour names", () => {
    expect(normalizeMarkerColor(0)).toBe(0);
    expect(normalizeMarkerColor("7")).toBe(7);
    expect(normalizeMarkerColor("Red")).toBe(1);
    expect(normalizeMarkerColor("cyan")).toBe(7);
    expect(normalizeMarkerColor(8)).toBeNull();
    expect(normalizeMarkerColor(1.5)).toBeNull();
    expect(normalizeMarkerColor("magenta")).toBeNull();
  });
});

describe("CSV", () => {
  it("splits quoted cells with delimiters, doubled quotes and line breaks", () => {
    const rows = splitCsv('name,comment\r\n"a, b","say ""hi""\nthere"\r\nplain,x\r\n');
    expect(rows).toEqual([
      ["name", "comment"],
      ["a, b", 'say "hi"\nthere'],
      ["plain", "x"],
    ]);
  });

  it("detects tab and semicolon delimiters from the header", () => {
    expect(detectDelimiter("Marker Name\tDescription\tIn\tOut\n")).toBe("\t");
    expect(detectDelimiter("name;time;comment\n")).toBe(";");
    expect(detectDelimiter("name,time\n")).toBe(",");
  });

  it("round-trips markers through markersToCsv and parseMarkersCsv", () => {
    const markers = [
      rec(0.5, "Intro, part 1", { comment: 'He said "go"', type: "chapter", color: "red", duration: 2 }),
      rec(12.25, "Second", { comment: "multi\nline" }),
    ];
    const parsed = parseMarkersCsv(markersToCsv(markers));
    expect(parsed.skipped).toEqual([]);
    expect(parsed.markers).toHaveLength(2);
    expect(parsed.markers[0]).toMatchObject({ time: 0.5, name: "Intro, part 1", comment: 'He said "go"', type: "chapter", color: 1, duration: 2 });
    expect(parsed.markers[1]).toMatchObject({ time: 12.25, name: "Second", comment: "multi\nline" });
  });

  it("reads the live suite's fixture layout (name,time,duration,comment,type)", () => {
    const text = "name,time,duration,comment,type\nIntro,0.5,0,first marker,comment\nMiddle,2,1,second marker,chapter\n";
    const parsed = parseMarkersCsv(text);
    // "comment" is Premiere's default marker type, so the parser leaves it unset.
    expect(parsed.markers.map((m) => [m.name, m.time, m.type ?? "comment"])).toEqual([
      ["Intro", 0.5, "comment"],
      ["Middle", 2, "chapter"],
    ]);
  });

  it("accepts a headerless file whose second column is a time", () => {
    const parsed = parseMarkersCsv("A,1.5\nB,3\n");
    expect(parsed.markers.map((m) => m.time)).toEqual([1.5, 3]);
  });

  it("rejects a header without any time column", () => {
    expect(() => parseMarkersCsv("name,comment\nA,B\n")).toThrow(MarkerFormatError);
  });

  it("skips rows without a usable time and says which row", () => {
    const parsed = parseMarkersCsv("name,time\nok,1\nbad,soon\n");
    expect(parsed.markers).toHaveLength(1);
    expect(parsed.skipped).toHaveLength(1);
    expect(parsed.skipped[0].row).toBe(3);
  });
});

describe("JSON", () => {
  it("round-trips through markersToJson and parseMarkersJson, keeping metadata out of the markers", () => {
    const text = markersToJson([rec(1, "A"), rec(2.5, "B", { type: "segmentation" })], { sequence: "Main" });
    expect(JSON.parse(text)).toMatchObject({ sequence: "Main", count: 2 });
    const parsed = parseMarkersJson(text);
    expect(parsed.markers.map((m) => [m.name, m.time])).toEqual([
      ["A", 1],
      ["B", 2.5],
    ]);
    expect(parsed.markers[1].type).toBe("segmentation");
  });

  it("accepts a bare array and reports non-object entries as skipped", () => {
    const parsed = parseMarkersJson('[{"time": 4, "name": "x"}, 7, {"start": "0:10"}]');
    expect(parsed.markers.map((m) => m.time)).toEqual([4, 10]);
    expect(parsed.skipped).toEqual([{ row: 2, reason: "not an object" }]);
  });

  it("throws MarkerFormatError for invalid JSON or the wrong shape", () => {
    expect(() => parseMarkersJson("{oops")).toThrow(MarkerFormatError);
    expect(() => parseMarkersJson('{"items": []}')).toThrow(MarkerFormatError);
  });
});

describe("YouTube chapters", () => {
  it("adds a 0:00 intro, uses names (or the comment's first line) as titles, and warns on YouTube's rules", () => {
    const r = buildYoutubeChapters([rec(30, "Setup"), rec(95, "", { comment: "Results\nmore text" }), rec(12, "Hook")]);
    expect(r.intro_added).toBe(true);
    expect(r.text).toBe("0:00 Intro\n0:12 Hook\n0:30 Setup\n1:35 Results");
    expect(r.warnings).toEqual([]);
  });

  it("keeps only the first marker within the same second and warns about it", () => {
    const r = buildYoutubeChapters([rec(0, "A"), rec(0.4, "B"), rec(20, "C"), rec(40, "D")]);
    expect(r.chapters.map((c) => c.title)).toEqual(["A", "C", "D"]);
    expect(r.warnings.some((w) => w.includes("share a second"))).toBe(true);
  });

  it("warns when there are fewer than 3 chapters or one is shorter than 10 s", () => {
    expect(buildYoutubeChapters([rec(0, "A"), rec(20, "B")]).warnings.some((w) => w.includes("at least 3"))).toBe(true);
    expect(buildYoutubeChapters([rec(0, "A"), rec(5, "B"), rec(30, "C")]).warnings.some((w) => w.includes("10 s"))).toBe(true);
  });

  it("can leave out the intro and then warns that YouTube needs 0:00", () => {
    const r = buildYoutubeChapters([rec(15, "A"), rec(40, "B"), rec(70, "C")], { ensureZeroStart: false });
    expect(r.intro_added).toBe(false);
    expect(r.warnings.some((w) => w.includes("0:00"))).toBe(true);
  });

  it("parses chapter lists in the common styles back into chapter markers", () => {
    const parsed = parseYoutubeChapters("0:00 Intro\n[1:05] Part two\n1:02:03 - Finale\nnot a chapter\n");
    expect(parsed.markers).toEqual([
      { time: 0, type: "chapter", name: "Intro" },
      { time: 65, type: "chapter", name: "Part two" },
      { time: 3723, type: "chapter", name: "Finale" },
    ]);
    expect(parsed.skipped).toEqual([{ row: 4, reason: "does not start with a timestamp" }]);
  });
});

describe("files", () => {
  it("decodes UTF-8 with or without a BOM and UTF-16 with a BOM", () => {
    const utf8 = new TextEncoder().encode("\uFEFFname,time");
    expect(decodeText(utf8)).toBe("name,time");
    const le = new Uint8Array([0xff, 0xfe, 0x41, 0x00, 0x42, 0x00]);
    expect(decodeText(le)).toBe("AB");
    const be = new Uint8Array([0xfe, 0xff, 0x00, 0x41, 0x00, 0x42]);
    expect(decodeText(be)).toBe("AB");
  });

  it("picks the format from an explicit value or the extension", () => {
    expect(detectMarkerFormat("C:/x/markers.CSV")).toBe("csv");
    expect(detectMarkerFormat("/x/m.tsv")).toBe("csv");
    expect(detectMarkerFormat("/x/m.json")).toBe("json");
    expect(detectMarkerFormat("/x/chapters.txt")).toBe("youtube");
    expect(detectMarkerFormat("/x/m.xml")).toBeNull();
    expect(detectMarkerFormat("/x/m.txt", "json")).toBe("json");
    expect(detectMarkerFormat("/x/m.txt", "xml")).toBeNull();
  });
});
