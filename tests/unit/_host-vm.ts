// Runs the real ExtendScript host library (host/*.jsx) inside node:vm with small fakes for the
// ExtendScript globals it touches. Nothing here needs Premiere Pro.
//
// Realm note: the host library uses `instanceof Array` and `constructor === Object`, which are
// realm-sensitive. Data that must look "plain" to the library has to be created inside the
// context: use `vm.into(value)` or `vm.run("...source...")`.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const HOST_DIR = path.join(ROOT, "host");
export const CORE_FILES = ["00_json.jsx", "01_core.jsx"];
export const TICKS_PER_SECOND = 254016000000;

/** Groups named in PMCP_TEST_GROUPS, or null when the checks are strict over everything. */
export function testGroups(env: NodeJS.ProcessEnv = process.env): string[] | null {
  const list = (env.PMCP_TEST_GROUPS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length ? list : null;
}

// ExtendScript globals, defined inside the context so `new Time()` / `new File()` are in-realm.
const FAKE_GLOBALS = `
var ProjectItemType = { CLIP: 1, BIN: 2, ROOT: 3, FILE: 4 };

function Time() { this.ticks = "0"; }
Object.defineProperty(Time.prototype, "seconds", {
  get: function () { return Number(this.ticks) / ${TICKS_PER_SECOND}; },
  set: function (s) { this.ticks = String(Math.round(Number(s) * ${TICKS_PER_SECOND})); }
});
Time.prototype.getFormatted = function (frameRate, displayFormat) {
  return "tc(" + this.ticks + "," + frameRate.ticks + "," + displayFormat + ")";
};

// An in-memory file system: __fs maps a path to its text. Paths under /readonly/ cannot be written.
var __fs = {};
function File(p) {
  this.fsName = String(p);
  this.encoding = "";
  this.exists = Object.prototype.hasOwnProperty.call(__fs, this.fsName);
}
File.prototype.open = function (mode) {
  if (mode === "w") {
    if (this.fsName.indexOf("/readonly/") >= 0) { return false; }
    __fs[this.fsName] = "";
    this.exists = true;
    return true;
  }
  return this.exists;
};
File.prototype.read = function () { return __fs[this.fsName]; };
File.prototype.write = function (s) { __fs[this.fsName] += String(s); return true; };
File.prototype.close = function () { return true; };
`;

export interface HostVm {
  /** The context's global object: $, app, Time, File, ProjectItemType, __fs. */
  sandbox: any;
  /** $._pmcp once the library is loaded. */
  readonly P: any;
  /** Evaluate source inside the context and return the value. */
  run(code: string): any;
  /** Deep-copy JSON-compatible data into the context's realm. */
  into(value: unknown): any;
  /** Load host files (by default the core library) the way the bundle does. */
  load(files?: string[]): void;
}

export function createHostVm(opts: { os?: string; load?: boolean } = {}): HostVm {
  const sandbox: any = {
    $: { os: opts.os ?? "Windows 11 64-bit", locale: "en_US", version: "4.5.6" },
    app: { version: "26.5.2", project: null, enableQE() {} },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(FAKE_GLOBALS, ctx, { filename: "fake-extendscript-globals.js" });
  // $.evalFile(new File(path)) evaluates a real file from disk in this engine, like ExtendScript.
  sandbox.$.evalFile = (file: { fsName: string }) => vm.runInContext(fs.readFileSync(file.fsName, "utf8"), ctx, { filename: file.fsName });

  const host: HostVm = {
    sandbox,
    get P() {
      return sandbox.$._pmcp;
    },
    run: (code) => vm.runInContext(code, ctx),
    into: (value) => vm.runInContext(`(${JSON.stringify(value)})`, ctx),
    load(files = CORE_FILES) {
      for (const f of files) vm.runInContext(fs.readFileSync(path.join(HOST_DIR, f), "utf8"), ctx, { filename: f });
    },
  };
  if (opts.load !== false) host.load();
  return host;
}

/** Source text of the core host library, as one bundle a fake Premiere can $.evalFile. */
export function coreBundleSource(extra = ""): string {
  return CORE_FILES.map((f) => fs.readFileSync(path.join(HOST_DIR, f), "utf8")).join("\n") + "\n" + extra;
}

/** Copy a value out of the context into this realm (drops functions and undefined). */
export function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

/** Run a host helper that is expected to P.fail() and return what it threw. */
export function failure(fn: () => unknown): { code: string | undefined; message: string; details: unknown } {
  try {
    fn();
  } catch (e: any) {
    return { code: e.pmcpCode, message: String(e.message), details: e.pmcpDetails };
  }
  throw new Error("expected the host helper to fail, but it returned");
}

// ---- fake Premiere object model ------------------------------------------------------------

/** A Premiere-style collection: indexed members plus a count property. */
export function collection<T>(items: T[], countKey: string): any {
  const c: any = { [countKey]: items.length };
  items.forEach((it, i) => (c[i] = it));
  return c;
}

export const ITEM_TYPE = { CLIP: 1, BIN: 2, ROOT: 3, FILE: 4 };

export function fakeBin(nodeId: string, name: string, children: any[] = []): any {
  return { nodeId, name, type: ITEM_TYPE.BIN, children: collection(children, "numItems") };
}

export function fakeItem(nodeId: string, name: string, extra: Record<string, unknown> = {}): any {
  return {
    nodeId,
    name,
    type: ITEM_TYPE.CLIP,
    isSequence: () => false,
    getMediaPath: () => `C:/media/${name}`,
    isOffline: () => false,
    ...extra,
  };
}

export function fakeTime(seconds: number): { ticks: string; seconds: number } {
  return { ticks: String(Math.round(seconds * TICKS_PER_SECOND)), seconds };
}

export function fakeClip(nodeId: string, name: string, start: number, end: number, extra: Record<string, unknown> = {}): any {
  return {
    nodeId,
    name,
    start: fakeTime(start),
    end: fakeTime(end),
    duration: fakeTime(end - start),
    inPoint: fakeTime(0),
    outPoint: fakeTime(end - start),
    mediaType: "Video",
    ...extra,
  };
}

export function fakeTrack(clips: any[]): any {
  return { clips: collection(clips, "numItems") };
}

export function fakeSequence(sequenceID: string, name: string, video: any[][], audio: any[][], fps = 30): any {
  return {
    sequenceID,
    name,
    timebase: String(Math.round(TICKS_PER_SECOND / fps)),
    end: String(10 * TICKS_PER_SECOND),
    frameSizeHorizontal: 1920,
    frameSizeVertical: 1080,
    videoTracks: collection(video.map(fakeTrack), "numTracks"),
    audioTracks: collection(audio.map(fakeTrack), "numTracks"),
  };
}

export function fakeProject(rootChildren: any[], sequences: any[] = [], activeSequence: any = null): any {
  return {
    name: "fake.prproj",
    path: "C:/projects/fake.prproj",
    rootItem: { nodeId: "root", name: "fake.prproj", type: ITEM_TYPE.ROOT, children: collection(rootChildren, "numItems") },
    sequences: collection(sequences, "numSequences"),
    activeSequence,
  };
}
