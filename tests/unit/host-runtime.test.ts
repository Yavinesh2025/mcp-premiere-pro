// Runs the real host library (host/00_json.jsx + host/01_core.jsx) in node:vm and tests it.
import { beforeEach, describe, expect, it } from "vitest";
import { BridgeError, parseHostEnvelope } from "../../src/bridge/client.js";
import {
  TICKS_PER_SECOND,
  createHostVm,
  failure,
  fakeBin,
  fakeClip,
  fakeItem,
  fakeProject,
  fakeSequence,
  ITEM_TYPE,
  plain,
  type HostVm,
} from "./_host-vm.js";

const ASCII_PRINTABLE = /^[\x20-\x7e]*$/;

let host: HostVm;
let P: any;

beforeEach(() => {
  host = createHostVm();
  P = host.P;
});

describe("loading", () => {
  it("defines $._pmcp with an empty function table and no global leaks", () => {
    const fresh = createHostVm({ load: false });
    const before = Object.keys(fresh.sandbox).sort();
    fresh.load();
    expect(Object.keys(fresh.sandbox).sort()).toEqual(before);
    expect(typeof fresh.P.dispatch).toBe("function");
    expect(Object.keys(fresh.P.fn)).toEqual([]);
  });

  it("does not extend the built-in prototypes (all CEP panels share one engine)", () => {
    const protoKeys = (h: HostVm) => h.run("[Object.getOwnPropertyNames(Array.prototype), Object.getOwnPropertyNames(Object.prototype), Object.getOwnPropertyNames(String.prototype)]").map((l: string[]) => [...l].sort());
    expect(protoKeys(host)).toEqual(protoKeys(createHostVm({ load: false })));
  });
});

describe("P.json.stringify", () => {
  const str = (source: string): string => host.run(`$._pmcp.json.stringify(${source})`);

  it("writes primitives the way JSON does", () => {
    expect(str("null")).toBe("null");
    expect(str("true")).toBe("true");
    expect(str("false")).toBe("false");
    expect(str("0")).toBe("0");
    expect(str("-12.5")).toBe("-12.5");
    expect(str('"text"')).toBe('"text"');
    expect(str('""')).toBe('""');
  });

  it("writes null for values JSON cannot hold", () => {
    expect(str("undefined")).toBe("null");
    expect(str("function () {}")).toBe("null");
    expect(str("NaN")).toBe("null");
    expect(str("Infinity")).toBe("null");
    expect(str("-Infinity")).toBe("null");
  });

  it("round-trips nested structures through a standard JSON parser", () => {
    const value = {
      id: "000f4240",
      time: 1.5,
      big: 914457600000000,
      tiny: 1e-7,
      negative: -3,
      flags: { on: true, off: false, none: null },
      list: [1, "two", [3, [4, { five: 5 }]], {}, []],
      "key with spaces": 1,
      "": "empty key",
    };
    const text = P.json.stringify(host.into(value));
    expect(JSON.parse(text)).toEqual(value);
  });

  it("round-trips unicode, quotes, backslashes and control characters as pure ASCII", () => {
    const samples = [
      'He said "hi" \\ and left',
      "C:\\Users\\name\\clip \"final\".mp4",
      "line1\nline2\r\n\ttab",
      "caf\u00e9 \u65e5\u672c\u8a9e \u0440\u0443\u0441",
      "emoji \ud83d\ude00\ud83c\udfac",
      "\u2028 and \u2029 separators",
      "nul \u0000 bell \u0007 esc \u001b del \u007f nbsp \u00a0 bom \ufeff last \uffff",
      "</script> & <b>",
    ];
    for (const s of samples) {
      const text = P.json.stringify(s);
      expect(text).toMatch(ASCII_PRINTABLE);
      expect(JSON.parse(text)).toBe(s);
    }
  });

  it("round-trips every code unit from 0 to 0x2ff, also as an object key", () => {
    let all = "";
    for (let c = 0; c < 0x300; c++) all += String.fromCharCode(c);
    const text = P.json.stringify(host.into({ [all]: all }));
    expect(text).toMatch(ASCII_PRINTABLE);
    expect(JSON.parse(text)).toEqual({ [all]: all });
  });

  it("drops object members that are undefined or functions, and nulls them in arrays", () => {
    expect(JSON.parse(str("({ a: 1, b: undefined, c: function () {}, d: null, e: [undefined, function () {}, 2] })"))).toEqual({ a: 1, d: null, e: [null, null, 2] });
  });

  it("skips members another panel added to Object.prototype in the shared engine", () => {
    host.run("Object.prototype.addedByAnotherPanel = function () {}; Object.prototype.alsoAdded = 1;");
    try {
      expect(JSON.parse(str("({ own: 2, list: [{ inner: 3 }] })"))).toEqual({ own: 2, list: [{ inner: 3 }] });
      expect(plain(host.run("$._pmcp.keys({ own: 2 })"))).toEqual(["own"]);
    } finally {
      host.run("delete Object.prototype.addedByAnotherPanel; delete Object.prototype.alsoAdded;");
    }
  });

  it("writes a Date as a string", () => {
    const text = str("new Date(2026, 0, 2, 3, 4, 5)");
    expect(typeof JSON.parse(text)).toBe("string");
    expect(JSON.parse(text)).toContain("2026");
  });

  it("describes a host object instead of walking into it", () => {
    host.run(`
      function ProjectItem() { this.name = "clip.mp4"; this.secret = { deep: [1, 2, 3] }; this.parent = this; }
      ProjectItem.prototype.toString = function () { return "[object ProjectItem]"; };
    `);
    expect(JSON.parse(str("({ item: new ProjectItem(), list: [new ProjectItem()], n: 1 })"))).toEqual({ item: "[object ProjectItem]", list: ["[object ProjectItem]"], n: 1 });
  });

  it("copes with host objects that throw when inspected", () => {
    host.run(`
      var touchy = {};
      Object.defineProperty(touchy, "constructor", { get: function () { throw new Error("no constructor for you"); } });
      touchy.toString = function () { return "[object Touchy]"; };
      var hostile = {};
      Object.defineProperty(hostile, "constructor", { get: function () { throw new Error("nope"); } });
      hostile.toString = function () { throw new Error("nope"); };
    `);
    expect(JSON.parse(str("[touchy, hostile, 1]"))).toEqual(["[object Touchy]", "[host object]", 1]);
  });

  it("treats an object from another script engine as a host object", () => {
    // Created in the test's realm: its constructor is not the engine's Object.
    const foreign = { name: "x", children: { numItems: 3 } };
    expect(JSON.parse(P.json.stringify(foreign))).toBe("[object Object]");
  });

  it("stops at a maximum depth instead of hanging on a cycle", () => {
    const text = str("(function () { var a = { name: 'loop' }; a.self = a; return a; })()");
    expect(text).toContain("[max depth]");
    expect(() => JSON.parse(text)).not.toThrow();
    const list = str("(function () { var a = []; a.push(a); return a; })()");
    expect(() => JSON.parse(list)).not.toThrow();
  });
});

describe("P.json.parse", () => {
  it("returns null for nothing", () => {
    expect(P.json.parse("")).toBeNull();
    expect(P.json.parse(null)).toBeNull();
    expect(P.json.parse(undefined)).toBeNull();
  });

  it("parses what a standard JSON serialiser produces", () => {
    const value = {
      text: 'quote " backslash \\ newline \n tab \t unicode \u00e9\u65e5\ud83d\ude00 del \u007f',
      path: "C:\\clips\\a.mp4",
      numbers: [0, -1, 2.5, 1e21, 1e-9],
      nested: { a: { b: { c: [true, false, null] } } },
      "odd key \"x\"": 1,
    };
    expect(plain(P.json.parse(JSON.stringify(value)))).toEqual(value);
    expect(plain(P.json.parse(JSON.stringify(value, null, 2)))).toEqual(value);
  });

  it("parses top-level arrays and scalars", () => {
    expect(plain(P.json.parse("[1,[2,3]]"))).toEqual([1, [2, 3]]);
    expect(P.json.parse('"x"')).toBe("x");
    expect(P.json.parse("12")).toBe(12);
    expect(P.json.parse("null")).toBeNull();
  });

  it("produces engine-native arrays and plain objects that stringify back to the same data", () => {
    const value = { list: [1, { deep: ["x", null] }], s: "caf\u00e9", t: true };
    const parsed = P.json.parse(JSON.stringify(value));
    expect(P.isArray(parsed.list)).toBe(true);
    expect(P.isPlainObject(parsed)).toBe(true);
    expect(JSON.parse(P.json.stringify(parsed))).toEqual(value);
  });
});

describe("P.dispatch", () => {
  const dispatch = (name: string, json?: string): any => {
    const text = P.dispatch(name, json);
    expect(typeof text).toBe("string");
    expect(text).toMatch(ASCII_PRINTABLE);
    return JSON.parse(text);
  };

  beforeEach(() => {
    host.run(`
      (function () {
        var P = $._pmcp;
        P.fn.echo = function (a) { return { got: a }; };
        P.fn.nothing = function () {};
        P.fn.needs_time = function (a) { return { time: P.need(a, "time"), has_name: P.has(a, "name") }; };
        P.fn.not_found = function (a) { P.fail("No clip with clip_id " + a.clip_id, "NOT_FOUND", { clip_id: a.clip_id, tried: [1, 2] }); };
        P.fn.fails_plainly = function () { P.fail("it did not work"); };
        P.fn.type_error = function () { var x = null; return x.y; };
        P.fn.throws_string = function () { throw "a bare string"; };
        P.fn.leaks_host_object = function () { return { time: new Time(), n: 1 }; };
      })();
    `);
  });

  it("wraps the result in a success envelope", () => {
    expect(dispatch("echo", '{"clip_id":"c1","time":1.5,"tags":["a","b"]}')).toEqual({ ok: true, data: { got: { clip_id: "c1", time: 1.5, tags: ["a", "b"] } } });
  });

  it("answers data:null when the function returns nothing", () => {
    expect(dispatch("nothing", "{}")).toEqual({ ok: true, data: null });
  });

  it.each([undefined, "", "null", "{}"])("passes an empty object when the arguments are %j", (json) => {
    expect(dispatch("echo", json)).toEqual({ ok: true, data: { got: {} } });
  });

  it("reports an unknown function as an error envelope", () => {
    const env = dispatch("no_such_function", "{}");
    expect(env.ok).toBe(false);
    expect(env.error.code).toBe("UNKNOWN_FUNCTION");
    expect(env.error.message).toContain("no_such_function");
  });

  it("carries the code, message and details of P.fail", () => {
    const env = dispatch("not_found", '{"clip_id":"zz"}');
    expect(env.ok).toBe(false);
    expect(env.error).toMatchObject({ code: "NOT_FOUND", message: "No clip with clip_id zz", details: { clip_id: "zz", tried: [1, 2] } });
  });

  it("uses FAILED when P.fail gives no code", () => {
    expect(dispatch("fails_plainly").error).toMatchObject({ code: "FAILED", message: "it did not work" });
  });

  it("reports an uncaught exception as SCRIPT_ERROR with its message", () => {
    const env = dispatch("type_error");
    expect(env.ok).toBe(false);
    expect(env.error.code).toBe("SCRIPT_ERROR");
    expect(env.error.message.length).toBeGreaterThan(0);
    expect(dispatch("throws_string").error).toMatchObject({ code: "SCRIPT_ERROR", message: "a bare string" });
  });

  it("reports malformed argument JSON as an error envelope, not an exception", () => {
    const env = dispatch("echo", '{"a": ');
    expect(env.ok).toBe(false);
    expect(env.error.code).toBe("SCRIPT_ERROR");
  });

  it("reports a missing required argument as BAD_ARGS and accepts falsy values", () => {
    expect(dispatch("needs_time", '{"name":"x"}').error).toMatchObject({ code: "BAD_ARGS", message: "Missing required argument: time" });
    expect(dispatch("needs_time", '{"time":null}').error.code).toBe("BAD_ARGS");
    expect(dispatch("needs_time", '{"time":0,"name":""}')).toEqual({ ok: true, data: { time: 0, has_name: true } });
    expect(dispatch("needs_time", '{"time":false,"name":null}')).toEqual({ ok: true, data: { time: false, has_name: false } });
  });

  it("still answers valid JSON when a function leaks a host object", () => {
    const env = dispatch("leaks_host_object");
    expect(env.ok).toBe(true);
    expect(env.data.n).toBe(1);
    expect(typeof env.data.time).toBe("string");
  });

  it("produces envelopes the server's parser understands", () => {
    expect(parseHostEnvelope("echo", P.dispatch("echo", '{"a":[1,2]}'))).toEqual({ got: { a: [1, 2] } });
    let caught: any;
    try {
      parseHostEnvelope("not_found", P.dispatch("not_found", '{"clip_id":"q"}'));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(BridgeError);
    expect(caught).toMatchObject({ code: "NOT_FOUND", message: "No clip with clip_id q", details: { clip_id: "q", tried: [1, 2] } });
  });
});

describe("small utilities", () => {
  it("P.each stops when the callback returns false; P.map and P.filter pass value and index", () => {
    const seen: number[] = [];
    P.each([10, 20, 30, 40], (v: number) => {
      seen.push(v);
      return v === 20 ? false : undefined;
    });
    expect(seen).toEqual([10, 20]);
    expect(plain(P.map([5, 6], (v: number, i: number) => v * 10 + i))).toEqual([50, 61]);
    expect(plain(P.filter([1, 2, 3, 4], (v: number, i: number) => v % 2 === 0 && i > 1))).toEqual([4]);
  });

  it("P.indexOf uses strict equality", () => {
    expect(P.indexOf(["a", "b", "c"], "c")).toBe(2);
    expect(P.indexOf([1, 2], "1")).toBe(-1);
    expect(P.indexOf([], 1)).toBe(-1);
  });

  it("P.keys lists own keys only; P.trim and P.lower coerce to string", () => {
    expect(plain(host.run("(function () { function B() { this.own = 1; } B.prototype.inherited = 2; return $._pmcp.keys(new B()); })()"))).toEqual(["own"]);
    expect(P.trim("  \t padded \n ")).toBe("padded");
    expect(P.trim(42)).toBe("42");
    expect(P.lower("MiXeD")).toBe("mixed");
  });

  it("P.attempt returns the fallback when the function throws or returns undefined", () => {
    expect(P.attempt(() => 7, 0)).toBe(7);
    expect(P.attempt(() => undefined, "fallback")).toBe("fallback");
    expect(
      P.attempt(() => {
        throw new Error("no such member");
      }, null),
    ).toBeNull();
    expect(P.attempt(() => false, true)).toBe(false);
  });

  it("P.plain converts host values to plain data", () => {
    const out = host.run(`
      (function () {
        function Item() { this.name = "x"; }
        Item.prototype.toString = function () { return "[object Item]"; };
        var t = new Time();
        t.ticks = "381024000000";
        return $._pmcp.json.stringify($._pmcp.plain({ time: t, item: new Item(), fn: function () {}, list: [1, undefined, "s"], none: null }));
      })()
    `);
    expect(JSON.parse(out)).toEqual({ time: { seconds: 1.5, ticks: "381024000000" }, item: "[object Item]", fn: "[function]", list: [1, null, "s"], none: null });
  });
});

describe("time helpers", () => {
  const seqAt = (timebase: string) => ({ timebase });
  const FPS_30 = "8467200000";
  const FPS_2997 = "8475667200";
  const FPS_23976 = "10594584000";
  const FPS_25 = "10160640000";

  it("P.secToTicks returns an integer string with 254016000000 ticks per second", () => {
    expect(P.secToTicks(1)).toBe("254016000000");
    expect(P.secToTicks(0)).toBe("0");
    expect(P.secToTicks(0.5)).toBe("127008000000");
    expect(P.secToTicks(1 / 30)).toBe(FPS_30);
    expect(P.secToTicks(3600)).toBe("914457600000000");
    expect(P.secToTicks(-2)).toBe("-508032000000");
    expect(P.secToTicks("2")).toBe("508032000000");
    for (const sec of [0.1, 1 / 3, 59.94, 86399.999]) expect(P.secToTicks(sec)).toMatch(/^\d+$/);
  });

  it("P.ticksToSec accepts ticks as string or number", () => {
    expect(P.ticksToSec("254016000000")).toBe(1);
    expect(P.ticksToSec(127008000000)).toBe(0.5);
    expect(P.ticksToSec("0")).toBe(0);
  });

  it("round-trips whole frames exactly at common frame rates", () => {
    for (const timebase of [FPS_30, FPS_2997, FPS_23976, FPS_25]) {
      for (const frames of [0, 1, 29, 30, 1001, 86400]) {
        const ticks = String(frames * Number(timebase));
        expect(P.secToTicks(P.ticksToSec(ticks))).toBe(ticks);
      }
    }
  });

  it("P.t builds a Time and P.sec reads it back in seconds", () => {
    const t = P.t(1.5);
    expect(t).toBeInstanceOf(host.sandbox.Time);
    expect(t.ticks).toBe("381024000000");
    expect(P.sec(t)).toBe(1.5);
    expect(P.sec(null)).toBeNull();
    expect(P.sec(undefined)).toBeNull();
    expect(P.sec({ ticks: "8467200000" })).toBe(0.033333);
  });

  it("P.fps reports the frame rate of a sequence", () => {
    expect(P.fps(seqAt(FPS_30))).toBe(30);
    expect(P.fps(seqAt(FPS_25))).toBe(25);
    expect(P.fps(seqAt(FPS_2997))).toBeCloseTo(29.97, 2);
    expect(P.fps(seqAt(FPS_23976))).toBeCloseTo(23.976, 3);
  });

  it("P.snap moves a time to the nearest frame boundary", () => {
    const seq = seqAt(FPS_30);
    expect(P.snap(seq, 0)).toBe(0);
    expect(P.snap(seq, 1)).toBe(1);
    expect(P.snap(seq, 1.01)).toBe(1); // 30.3 frames -> 30
    expect(P.snap(seq, 1.02)).toBeCloseTo(31 / 30, 12); // 30.6 frames -> 31
    expect(P.snap(seq, "2.5")).toBe(2.5);
    expect(P.snap(seq, 0.0166)).toBe(0); // just under half a frame
    expect(P.snap(seq, 0.0167)).toBeCloseTo(1 / 30, 12); // just over half a frame
  });

  it("P.snap follows NTSC frame rates", () => {
    expect(P.snap(seqAt(FPS_2997), 1)).toBeCloseTo(1.001, 12); // frame 30 of 29.97
    expect(P.snap(seqAt(FPS_23976), 10)).toBeCloseTo(10.01, 12); // frame 240 of 23.976
  });

  it("P.snap is idempotent and never moves a time by more than half a frame", () => {
    for (const timebase of [FPS_30, FPS_2997, FPS_23976, FPS_25]) {
      const seq = seqAt(timebase);
      const frame = Number(timebase) / TICKS_PER_SECOND;
      for (const sec of [0.001, 0.49, 1.2345, 7.77, 59.999, 3600.123]) {
        const snapped = P.snap(seq, sec);
        expect(Math.abs(snapped - sec)).toBeLessThanOrEqual(frame / 2 + 1e-9);
        expect(P.snap(seq, snapped)).toBe(snapped);
        const frames = (snapped * TICKS_PER_SECOND) / Number(timebase);
        expect(Math.abs(frames - Math.round(frames))).toBeLessThan(1e-6);
      }
    }
  });

  it("converts between seconds and frames", () => {
    expect(P.secToFrames(seqAt(FPS_30), 1.5)).toBe(45);
    expect(P.framesToSec(seqAt(FPS_30), 45)).toBe(1.5);
    expect(P.secToFrames(seqAt(FPS_2997), 1.001)).toBe(30);
    expect(P.framesToSec(seqAt(FPS_25), 50)).toBe(2);
    expect(P.secToFrames(seqAt(FPS_25), P.framesToSec(seqAt(FPS_25), 1234))).toBe(1234);
  });

  it("P.tc formats through the sequence's own frame rate and display format", () => {
    const seq = { getSettings: () => ({ videoFrameRate: { ticks: FPS_25 } }), videoDisplayFormat: 101 };
    expect(P.tc(seq, 2)).toBe(`tc(508032000000,${FPS_25},101)`);
  });
});

// ---- a small fake project ------------------------------------------------------------------
//
//   root
//   |- Footage (bin b1)
//   |    |- a.mp4 (i1)
//   |    |- Sub (bin b2)
//   |    |    |- deep.mov (i2)
//   |    |    `- a.mp4 (i3)
//   |    `- z.wav (i4)
//   |- Seq 1 (sequence item s1)
//   |- a.mp4 (i5)
//   `- Empty (bin b3)
function buildProject() {
  const i1 = fakeItem("i1", "a.mp4");
  const i2 = fakeItem("i2", "deep.mov", { type: ITEM_TYPE.FILE });
  const i3 = fakeItem("i3", "a.mp4");
  const i4 = fakeItem("i4", "z.wav", { isOffline: () => true, getMediaPath: () => "" });
  const i5 = fakeItem("i5", "a.mp4");
  const s1 = fakeItem("s1", "Seq 1", { isSequence: () => true });
  const b2 = fakeBin("b2", "Sub", [i2, i3]);
  const b1 = fakeBin("b1", "Footage", [i1, b2, i4]);
  const b3 = fakeBin("b3", "Empty");

  const c1 = fakeClip("c1", "a.mp4", 0, 6);
  const c2 = fakeClip("c2", "deep.mov", 6, 12);
  const c3 = fakeClip("c3", "title", 2, 4, { projectItem: i2, getSpeed: () => 2, isSpeedReversed: () => true });
  const c4 = fakeClip("c4", "a.mp4", 0, 6, { mediaType: "Audio" });
  const c5 = fakeClip("c5", "deep.mov", 6, 12, { mediaType: "Audio" });
  const main = fakeSequence("seq-1", "Main", [[c1, c2], [c3]], [[c4, c5], []]);
  const alt = fakeSequence("seq-2", "Alt", [[]], [[]], 25);

  const project = fakeProject([b1, s1, i5, b3], [main, alt], alt);
  return { project, main, alt, items: { i1, i2, i3, i4, i5, s1, b1, b2, b3 }, clips: { c1, c2, c3, c4, c5 } };
}

describe("project and sequence resolution", () => {
  let fx: ReturnType<typeof buildProject>;

  beforeEach(() => {
    fx = buildProject();
    host.sandbox.app.project = fx.project;
  });

  describe("P.walk", () => {
    it("visits depth-first with path, depth and parent", () => {
      const visits: Array<[string, string, number, string]> = [];
      P.walk(fx.project.rootItem, (item: any, path: string, depth: number, parent: any) => {
        visits.push([item.nodeId, path, depth, parent.nodeId]);
      });
      expect(visits).toEqual([
        ["b1", "Footage", 0, "root"],
        ["i1", "Footage/a.mp4", 1, "b1"],
        ["b2", "Footage/Sub", 1, "b1"],
        ["i2", "Footage/Sub/deep.mov", 2, "b2"],
        ["i3", "Footage/Sub/a.mp4", 2, "b2"],
        ["i4", "Footage/z.wav", 1, "b1"],
        ["s1", "Seq 1", 0, "root"],
        ["i5", "a.mp4", 0, "root"],
        ["b3", "Empty", 0, "root"],
      ]);
    });

    it("stops the whole walk as soon as the callback returns false", () => {
      const seen: string[] = [];
      P.walk(fx.project.rootItem, (item: any) => {
        seen.push(item.nodeId);
        return item.nodeId === "i2" ? false : undefined;
      });
      // Stopped inside a nested bin: neither its siblings nor the parents' siblings follow.
      expect(seen).toEqual(["b1", "i1", "b2", "i2"]);
    });

    it("stops on the very first item", () => {
      let count = 0;
      P.walk(fx.project.rootItem, () => {
        count++;
        return false;
      });
      expect(count).toBe(1);
    });

    it("does not treat other falsy return values as a stop", () => {
      let count = 0;
      P.walk(fx.project.rootItem, () => {
        count++;
        return count % 2 ? 0 : null;
      });
      expect(count).toBe(9);
    });

    it("honours maxDepth", () => {
      const ids = (maxDepth: number) => {
        const out: string[] = [];
        P.walk(fx.project.rootItem, (item: any) => void out.push(item.nodeId), maxDepth);
        return out;
      };
      expect(ids(0)).toEqual(["b1", "s1", "i5", "b3"]);
      expect(ids(1)).toEqual(["b1", "i1", "b2", "i4", "s1", "i5", "b3"]);
    });

    it("walks a subtree with paths relative to it, and copes with a leaf", () => {
      const paths: string[] = [];
      P.walk(fx.items.b2, (_item: any, path: string) => void paths.push(path));
      expect(paths).toEqual(["deep.mov", "a.mp4"]);
      expect(() => P.walk(fx.items.i1, () => undefined)).not.toThrow();
    });
  });

  describe("P.item", () => {
    it("finds an item by id anywhere in the tree", () => {
      expect(P.item({ item_id: "i3" })).toBe(fx.items.i3);
      expect(P.item({ item_id: "b2" })).toBe(fx.items.b2);
      expect(P.item({ item_id: "i5" })).toBe(fx.items.i5);
    });

    it("compares ids as strings", () => {
      fx.items.i2.nodeId = 4242;
      expect(P.item({ item_id: "4242" })).toBe(fx.items.i2);
      expect(P.item({ item_id: 4242 })).toBe(fx.items.i2);
    });

    it("finds an item by its full path", () => {
      expect(P.item({ item_path: "Footage/Sub/a.mp4" })).toBe(fx.items.i3);
      expect(P.item({ item_path: "Footage/a.mp4" })).toBe(fx.items.i1);
      expect(P.item({ item_path: "a.mp4" })).toBe(fx.items.i5);
      expect(P.item({ item_path: "Footage/Sub" })).toBe(fx.items.b2);
    });

    it("accepts backslashes and stray slashes in a path", () => {
      expect(P.item({ item_path: "Footage\\Sub\\deep.mov" })).toBe(fx.items.i2);
      expect(P.item({ item_path: "/Footage/Sub/deep.mov/" })).toBe(fx.items.i2);
    });

    it("finds the first item with a name, in walk order", () => {
      expect(P.item({ item_name: "a.mp4" })).toBe(fx.items.i1);
      expect(P.item({ item_name: "deep.mov" })).toBe(fx.items.i2);
      expect(P.item({ item_name: "Seq 1" })).toBe(fx.items.s1);
    });

    it("prefers id over path over name", () => {
      expect(P.item({ item_id: "i4", item_path: "a.mp4", item_name: "deep.mov" })).toBe(fx.items.i4);
      expect(P.item({ item_path: "a.mp4", item_name: "deep.mov" })).toBe(fx.items.i5);
      expect(P.item({ item_id: null, item_name: "deep.mov" })).toBe(fx.items.i2);
    });

    it("fails with NOT_FOUND when nothing matches", () => {
      expect(failure(() => P.item({ item_id: "nope" }))).toMatchObject({ code: "NOT_FOUND" });
      expect(failure(() => P.item({ item_path: "Footage/missing.mp4" })).code).toBe("NOT_FOUND");
      expect(failure(() => P.item({ item_name: "A.MP4" })).code).toBe("NOT_FOUND");
      // A path is a full path, not a name, and a name is not a path.
      expect(failure(() => P.item({ item_path: "deep.mov" })).code).toBe("NOT_FOUND");
      expect(failure(() => P.item({ item_name: "Footage/a.mp4" })).code).toBe("NOT_FOUND");
      expect(failure(() => P.item({ item_id: "nope" })).message).toContain("nope");
    });

    it("fails with BAD_ARGS when no reference is given", () => {
      expect(failure(() => P.item({})).code).toBe("BAD_ARGS");
      expect(failure(() => P.item({ bin_id: "b1" })).code).toBe("BAD_ARGS");
    });

    it("reads a prefixed reference", () => {
      expect(P.item({ target_id: "i2", item_id: "i1" }, "target_")).toBe(fx.items.i2);
      expect(P.item({ target_path: "Footage" }, "target_")).toBe(fx.items.b1);
      expect(failure(() => P.item({ item_id: "i1" }, "target_")).code).toBe("BAD_ARGS");
    });

    it("fails with NO_PROJECT when no project is open", () => {
      host.sandbox.app.project = null;
      expect(failure(() => P.item({ item_id: "i1" })).code).toBe("NO_PROJECT");
    });
  });

  describe("P.bin", () => {
    it("is the project root when no bin is named", () => {
      expect(P.bin({})).toBe(fx.project.rootItem);
      expect(P.bin({ item_id: "i1" })).toBe(fx.project.rootItem);
    });

    it("resolves a bin by id, path or name", () => {
      expect(P.bin({ bin_id: "b2" })).toBe(fx.items.b2);
      expect(P.bin({ bin_path: "Footage/Sub" })).toBe(fx.items.b2);
      expect(P.bin({ bin_name: "Empty" })).toBe(fx.items.b3);
      expect(P.bin({ dest_name: "Footage" }, "dest_")).toBe(fx.items.b1);
    });

    it("rejects something that is not a bin, or does not exist", () => {
      expect(failure(() => P.bin({ bin_id: "i1" })).code).toBe("BAD_ARGS");
      expect(failure(() => P.bin({ bin_name: "Nope" })).code).toBe("NOT_FOUND");
    });
  });

  describe("describing items", () => {
    it("P.itemKind tells bins, sequences, files and clips apart", () => {
      expect(P.itemKind(fx.items.b1)).toBe("bin");
      expect(P.itemKind(fx.project.rootItem)).toBe("root");
      expect(P.itemKind(fx.items.s1)).toBe("sequence");
      expect(P.itemKind(fx.items.i2)).toBe("file");
      expect(P.itemKind(fx.items.i1)).toBe("clip");
    });

    it("P.itemPath finds the path of an item, or null for a stranger", () => {
      expect(P.itemPath(fx.items.i3)).toBe("Footage/Sub/a.mp4");
      expect(P.itemPath(fx.items.i5)).toBe("a.mp4");
      expect(P.itemPath(fakeItem("ghost", "a.mp4"))).toBeNull();
    });

    it("P.describeItem reports ids, kind, path and media state as plain data", () => {
      expect(plain(P.describeItem(fx.items.b1))).toEqual({ item_id: "b1", name: "Footage", kind: "bin", path: "Footage", children: 3 });
      expect(plain(P.describeItem(fx.items.i3))).toEqual({ item_id: "i3", name: "a.mp4", kind: "clip", path: "Footage/Sub/a.mp4", media_path: "C:/media/a.mp4", offline: false });
      expect(plain(P.describeItem(fx.items.i4, "given/path"))).toEqual({ item_id: "i4", name: "z.wav", kind: "clip", path: "given/path", media_path: null, offline: true });
      expect(JSON.parse(P.json.stringify(P.describeItem(fx.items.i2)))).toMatchObject({ item_id: "i2", kind: "file" });
    });
  });

  describe("P.seq", () => {
    it("resolves by id, by name, or falls back to the active sequence", () => {
      expect(P.seq({ sequence_id: "seq-1" })).toBe(fx.main);
      expect(P.seq({ sequence_name: "Main" })).toBe(fx.main);
      expect(P.seq({})).toBe(fx.alt);
      expect(P.seq({ sequence_id: "seq-1", sequence_name: "Alt" })).toBe(fx.main);
    });

    it("fails with NOT_FOUND for an unknown id or name, without falling back", () => {
      expect(failure(() => P.seq({ sequence_id: "nope" })).code).toBe("NOT_FOUND");
      expect(failure(() => P.seq({ sequence_name: "main" })).code).toBe("NOT_FOUND");
    });

    it("fails with NO_SEQUENCE without an active sequence and NO_PROJECT without a project", () => {
      fx.project.activeSequence = null;
      expect(failure(() => P.seq({})).code).toBe("NO_SEQUENCE");
      expect(P.seq({ sequence_id: "seq-2" })).toBe(fx.alt);
      host.sandbox.app.project = null;
      expect(failure(() => P.seq({ sequence_id: "seq-2" })).code).toBe("NO_PROJECT");
    });

    it("P.describeSeq reports the sequence as plain data", () => {
      expect(plain(P.describeSeq(fx.alt))).toEqual({ sequence_id: "seq-2", name: "Alt", is_active: true, duration: 10, fps: 25, width: 1920, height: 1080, video_tracks: 1, audio_tracks: 1, item_id: null });
      expect(P.describeSeq(fx.main)).toMatchObject({ sequence_id: "seq-1", is_active: false, fps: 30, video_tracks: 2, audio_tracks: 2 });
    });
  });

  describe("P.eachClip", () => {
    it("visits video then audio clips with their positions", () => {
      const visits: any[] = [];
      P.eachClip(fx.main, (clip: any, type: string, ti: number, ci: number, track: any) => {
        visits.push([clip.nodeId, type, ti, ci, track === (type === "video" ? fx.main.videoTracks[ti] : fx.main.audioTracks[ti])]);
      });
      expect(visits).toEqual([
        ["c1", "video", 0, 0, true],
        ["c2", "video", 0, 1, true],
        ["c3", "video", 1, 0, true],
        ["c4", "audio", 0, 0, true],
        ["c5", "audio", 0, 1, true],
      ]);
    });

    it("stops when the callback returns false and can be limited to one track type", () => {
      const seen: string[] = [];
      P.eachClip(fx.main, (clip: any) => {
        seen.push(clip.nodeId);
        return clip.nodeId === "c2" ? false : undefined;
      });
      expect(seen).toEqual(["c1", "c2"]);
      const audio: string[] = [];
      P.eachClip(fx.main, (clip: any) => void audio.push(clip.nodeId), "audio");
      expect(audio).toEqual(["c4", "c5"]);
    });
  });

  describe("P.clipRef", () => {
    it("resolves a clip by id on any track", () => {
      const ref = P.clipRef(fx.main, { clip_id: "c3" });
      expect(ref.clip).toBe(fx.clips.c3);
      expect(ref.track).toBe(fx.main.videoTracks[1]);
      expect([ref.track_type, ref.track_index, ref.clip_index]).toEqual(["video", 1, 0]);

      const audio = P.clipRef(fx.main, { clip_id: "c5" });
      expect(audio.clip).toBe(fx.clips.c5);
      expect([audio.track_type, audio.track_index, audio.clip_index]).toEqual(["audio", 0, 1]);
    });

    it("resolves a clip by track and position, defaulting to the first video track", () => {
      expect(P.clipRef(fx.main, { clip_index: 1 }).clip).toBe(fx.clips.c2);
      expect(P.clipRef(fx.main, { track_type: "video", track_index: 1, clip_index: 0 }).clip).toBe(fx.clips.c3);
      const ref = P.clipRef(fx.main, { track_type: "audio", track_index: 0, clip_index: 0 });
      expect(ref.clip).toBe(fx.clips.c4);
      expect(ref.track).toBe(fx.main.audioTracks[0]);
      expect([ref.track_type, ref.track_index, ref.clip_index]).toEqual(["audio", 0, 0]);
    });

    it("accepts track type shorthands in any case", () => {
      expect(P.clipRef(fx.main, { track_type: "A", track_index: 0, clip_index: 1 }).clip).toBe(fx.clips.c5);
      expect(P.clipRef(fx.main, { track_type: "Video", track_index: 0, clip_index: 0 }).track_type).toBe("video");
    });

    it("prefers clip_id over a position", () => {
      expect(P.clipRef(fx.main, { clip_id: "c4", track_type: "video", track_index: 0, clip_index: 0 }).clip).toBe(fx.clips.c4);
    });

    it("reads prefixed references so a tool can take two clips", () => {
      const a = { source_clip_id: "c1", target_track_type: "audio", target_track_index: 0, target_clip_index: 1 };
      expect(P.clipRef(fx.main, a, "source_").clip).toBe(fx.clips.c1);
      expect(P.clipRef(fx.main, a, "target_").clip).toBe(fx.clips.c5);
      expect(P.clip(fx.main, a, "target_")).toBe(fx.clips.c5);
    });

    it("fails with NOT_FOUND for an unknown id or a position out of range", () => {
      expect(failure(() => P.clipRef(fx.main, { clip_id: "nope" }))).toMatchObject({ code: "NOT_FOUND" });
      expect(failure(() => P.clipRef(fx.main, { clip_id: "nope" })).message).toContain("nope");
      expect(failure(() => P.clipRef(fx.main, { clip_index: 2 })).code).toBe("NOT_FOUND");
      expect(failure(() => P.clipRef(fx.main, { clip_index: -1 })).code).toBe("NOT_FOUND");
      expect(failure(() => P.clipRef(fx.main, { track_index: 2, clip_index: 0 })).code).toBe("NOT_FOUND");
      expect(failure(() => P.clipRef(fx.main, { track_type: "audio", track_index: 1, clip_index: 0 })).code).toBe("NOT_FOUND");
      // A clip of another sequence is not found in this one.
      expect(failure(() => P.clipRef(fx.alt, { clip_id: "c1" })).code).toBe("NOT_FOUND");
    });

    it("fails with BAD_ARGS for no reference or a bad track type", () => {
      expect(failure(() => P.clipRef(fx.main, {})).code).toBe("BAD_ARGS");
      expect(failure(() => P.clipRef(fx.main, { track_type: "video", track_index: 0 })).code).toBe("BAD_ARGS");
      expect(failure(() => P.clipRef(fx.main, { track_type: "subtitle", track_index: 0, clip_index: 0 })).code).toBe("BAD_ARGS");
      expect(failure(() => P.clipRef(fx.main, { clip_id: "c1" }, "source_")).code).toBe("BAD_ARGS");
    });

    it("P.describeRef reports the clip in seconds as plain data", () => {
      expect(plain(P.describeRef(P.clipRef(fx.main, { clip_id: "c3" })))).toEqual({
        clip_id: "c3",
        name: "title",
        track_type: "video",
        track_index: 1,
        clip_index: 0,
        start: 2,
        end: 4,
        duration: 2,
        in_point: 0,
        out_point: 2,
        media_type: "Video",
        disabled: false,
        selected: false,
        speed: 2,
        reversed: true,
        item_id: "i2",
      });
      // Members that older builds lack fall back to defaults instead of throwing.
      expect(P.describeRef(P.clipRef(fx.main, { clip_id: "c1" }))).toMatchObject({ speed: 1, reversed: false, item_id: null });
    });
  });

  describe("P.track", () => {
    it("returns a track and range-checks the index", () => {
      expect(P.track(fx.main, "video", 1)).toBe(fx.main.videoTracks[1]);
      expect(P.track(fx.main, "audio")).toBe(fx.main.audioTracks[0]);
      expect(failure(() => P.track(fx.main, "video", 2)).code).toBe("NOT_FOUND");
      expect(failure(() => P.track(fx.main, "video", -1)).code).toBe("NOT_FOUND");
      expect(failure(() => P.track(fx.main, "video", "x")).code).toBe("NOT_FOUND");
    });
  });
});

describe("file helpers", () => {
  it("converts paths for the standard DOM and for the QE DOM", () => {
    expect(P.fsPath("C:\\clips\\a b.mp4")).toBe("C:/clips/a b.mp4");
    expect(P.nativePath("C:/clips/a b.mp4")).toBe("C:\\clips\\a b.mp4");
    const mac = createHostVm({ os: "Macintosh OS 14.5" });
    expect(mac.P.isWindows()).toBe(false);
    expect(mac.P.nativePath("/Users/me/a b.mp4")).toBe("/Users/me/a b.mp4");
  });

  it("writes and reads text, and reports missing or unwritable files", () => {
    expect(P.fileExists("C:\\out\\notes.txt")).toBe(false);
    expect(failure(() => P.requireFile("C:\\out\\notes.txt")).code).toBe("FILE_NOT_FOUND");
    expect(failure(() => P.readText("C:/out/notes.txt")).code).toBe("FILE_NOT_FOUND");

    expect(P.writeText("C:\\out\\notes.txt", "line 1\nline 2")).toBe("C:/out/notes.txt");
    expect(P.fileExists("C:/out/notes.txt")).toBe(true);
    expect(P.requireFile("C:\\out\\notes.txt")).toBe("C:/out/notes.txt");
    expect(P.readText("C:\\out\\notes.txt")).toBe("line 1\nline 2");

    expect(failure(() => P.writeText("C:/readonly/x.txt", "nope")).code).toBe("FILE_WRITE_FAILED");
  });
});

describe("P.inspect", () => {
  it("describes scalars and missing values without reflection", () => {
    expect(plain(P.inspect(null))).toMatchObject({ type: "null" });
    expect(plain(P.inspect(undefined))).toMatchObject({ type: "undefined" });
    expect(plain(P.inspect(12))).toMatchObject({ type: "number", value: 12 });
  });

  it("lists properties (with values on request) and method signatures of a reflectable object", () => {
    const obj = {
      name: "Seq",
      child: { reflect: { name: "Track" } },
      reflect: {
        name: "Sequence",
        properties: [{ name: "name", dataType: "string" }, { name: "child", dataType: "object" }, { name: "__proto__", dataType: "object" }, { name: "reflect", dataType: "object" }],
        methods: [{ name: "close", arguments: [] }, { name: "setPlayerPosition", arguments: [{ name: "ticks", dataType: "string" }] }],
      },
    };
    expect(plain(P.inspect(obj))).toEqual({
      type: "object",
      class_name: "Sequence",
      properties: [{ name: "name", data_type: "string" }, { name: "child", data_type: "object" }],
      methods: ["close()", "setPlayerPosition(ticks:string)"],
    });
    expect(plain(P.inspect(obj, true)).properties).toEqual([
      { name: "name", data_type: "string", value: "Seq" },
      { name: "child", data_type: "object", value: "[Track]" },
    ]);
    expect(plain(P.inspect(obj, false, 1))).toMatchObject({ properties: [{ name: "name" }], methods: ["close()"] });
  });
});
