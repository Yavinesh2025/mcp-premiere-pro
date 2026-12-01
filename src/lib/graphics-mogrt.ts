/**
 * Read-only access to .mogrt files (Motion Graphics Templates) for the "graphics" tool group.
 * A .mogrt is a zip archive with a definition.json that names the template and lists its editable
 * controls. This file has a minimal zip reader (stored and deflated entries, no ZIP64) so no
 * dependency is needed. Nothing here talks to Premiere Pro.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

export class MogrtError extends Error {}

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

/** List the entries of a zip archive held in memory. */
export function zipEntries(buf: Buffer): ZipEntry[] {
  const minEocd = 22;
  if (buf.length < minEocd) throw new MogrtError("Not a zip archive (file too small).");
  let eocd = -1;
  const stop = Math.max(0, buf.length - 65557);
  for (let i = buf.length - minEocd; i >= stop; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new MogrtError("Not a zip archive (no end-of-central-directory record).");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new MogrtError("Corrupt zip central directory.");
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    out.push({
      method: buf.readUInt16LE(p + 10),
      compressedSize: buf.readUInt32LE(p + 20),
      size: buf.readUInt32LE(p + 24),
      localOffset: buf.readUInt32LE(p + 42),
      name: buf.toString("utf8", p + 46, p + 46 + nameLen),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** The bytes of one zip entry. */
export function zipRead(buf: Buffer, e: ZipEntry): Buffer {
  const p = e.localOffset;
  if (buf.readUInt32LE(p) !== 0x04034b50) throw new MogrtError(`Corrupt zip entry ${e.name}.`);
  const start = p + 30 + buf.readUInt16LE(p + 26) + buf.readUInt16LE(p + 28);
  const data = buf.subarray(start, start + e.compressedSize);
  if (e.method === 0) return Buffer.from(data);
  if (e.method === 8) return zlib.inflateRawSync(data);
  throw new MogrtError(`Unsupported zip compression method ${e.method} for ${e.name}.`);
}

// ---- definition.json ------------------------------------------------------------------------

/**
 * Control type codes of definition.json clientControls, as found in the 156 templates installed
 * on the development PC (2026-12-01). Other codes are reported as "type_<n>".
 */
const CONTROL_TYPES: Record<number, string> = {
  1: "checkbox",
  2: "slider",
  4: "color",
  5: "point",
  6: "text",
  8: "group",
};

export interface MogrtControl {
  id: string;
  name: string;
  type: string;
  type_code: number;
  default_value: unknown;
}

export interface MogrtInfo {
  file_path: string;
  name: string;
  /** "ae" (made in After Effects, needs AE's renderer) or "ppro" (made in Premiere Pro). */
  author_app: string | null;
  duration: number | null;
  frame_rate: number | null;
  width: number | null;
  height: number | null;
  /** Font names the template uses (from usedFontsLocalized), if listed. */
  fonts: string[];
  controls: MogrtControl[];
  has_thumbnail: boolean;
  bytes: number;
}

function localized(v: unknown, locale = "en_US"): unknown {
  if (v && typeof v === "object" && Array.isArray((v as { strDB?: unknown[] }).strDB)) {
    const db = (v as { strDB: { localeString: string; str: unknown }[] }).strDB;
    const hit = db.find((s) => s.localeString === locale) || db[0];
    return hit ? hit.str : "";
  }
  return v;
}

function rational(v: unknown): number | null {
  if (v && typeof v === "object" && "value" in v && "scale" in v) {
    const { value, scale } = v as { value: number; scale: number };
    if (Number(scale) > 0) return Math.round((Number(value) / Number(scale)) * 1000) / 1000;
  }
  return null;
}

function usedFonts(def: Record<string, any>): string[] {
  // Shape: {"en_US": ["MyriadPro-Regular"], "ja_JP": [...]}
  const fl = def.usedFontsLocalized;
  if (!fl || typeof fl !== "object") return [];
  const list = (fl as Record<string, unknown>)["en_US"] ?? Object.values(fl)[0];
  return Array.isArray(list) ? [...new Set(list.filter((x): x is string => typeof x === "string" && x.length > 0))].slice(0, 50) : [];
}

/** Read the name, size, duration and editable controls of a .mogrt file. */
export function readMogrt(filePath: string): MogrtInfo {
  const buf = fs.readFileSync(filePath);
  const entries = zipEntries(buf);
  const defEntry = entries.find((e) => e.name.toLowerCase() === "definition.json");
  if (!defEntry) throw new MogrtError(`${filePath} has no definition.json; it is not a Motion Graphics Template.`);
  let def: Record<string, any>;
  try {
    def = JSON.parse(zipRead(buf, defEntry).toString("utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new MogrtError(`definition.json of ${filePath} is not valid JSON: ${(err as Error).message}`);
  }
  const src = def.sourceInfoLocalized && typeof def.sourceInfoLocalized === "object" ? def.sourceInfoLocalized["en_US"] || Object.values(def.sourceInfoLocalized)[0] : null;
  let fps: number | null = null;
  const tpf = src?.framerate?.ticksperframe;
  if (typeof tpf === "number" && tpf > 0 && tpf < 1e15) fps = Math.round((254016000000 / tpf) * 1000) / 1000;
  const controls: MogrtControl[] = (Array.isArray(def.clientControls) ? def.clientControls : []).map((c: Record<string, unknown>) => ({
    id: String(c.id ?? ""),
    name: String(localized(c.uiName) ?? ""),
    type: CONTROL_TYPES[Number(c.type)] || `type_${c.type}`,
    type_code: Number(c.type),
    default_value: localized(c.value),
  }));
  return {
    file_path: filePath,
    name: String(localized(def.capsuleNameLocalized) || def.capsuleName || path.basename(filePath, path.extname(filePath))),
    author_app: typeof def.authorApp === "string" ? def.authorApp : null,
    duration: rational(src?.duration),
    frame_rate: fps,
    width: typeof src?.framesize?.size?.x === "number" ? src.framesize.size.x : null,
    height: typeof src?.framesize?.size?.y === "number" ? src.framesize.size.y : null,
    fonts: usedFonts(def),
    controls,
    has_thumbnail: entries.some((e) => /^thumb\.(png|jpg)$/i.test(e.name)),
    bytes: buf.length,
  };
}

// ---- where templates live --------------------------------------------------------------------

/** Folders where Premiere Pro and the Essential Graphics panel keep .mogrt files on this OS. */
export function defaultMogrtFolders(): { path: string; source: string }[] {
  const out: { path: string; source: string }[] = [];
  const add = (p: string, source: string) => {
    if (!out.some((o) => o.path.toLowerCase() === p.toLowerCase())) out.push({ path: p, source });
  };
  if (process.platform === "win32") {
    const pf = [process.env["ProgramW6432"], process.env["ProgramFiles"], "C:\\Program Files"].filter(Boolean) as string[];
    for (const base of pf) {
      const adobe = path.join(base, "Adobe");
      let dirs: string[] = [];
      try {
        dirs = fs.readdirSync(adobe).filter((d) => /^Adobe Premiere Pro/i.test(d));
      } catch {
        // no Adobe folder here
      }
      for (const d of dirs.sort().reverse()) add(path.join(adobe, d, "Essential Graphics"), `bundled (${d})`);
    }
    const appData = process.env["APPDATA"] || path.join(os.homedir(), "AppData", "Roaming");
    add(path.join(appData, "Adobe", "Common", "Motion Graphics Templates"), "user: Motion Graphics Templates");
    add(path.join(appData, "Adobe", "Common", "Essential Graphics"), "user: Essential Graphics");
  } else if (process.platform === "darwin") {
    let dirs: string[] = [];
    try {
      dirs = fs.readdirSync("/Applications").filter((d) => /^Adobe Premiere Pro/i.test(d));
    } catch {
      // ignore
    }
    for (const d of dirs.sort().reverse()) {
      const appDir = path.join("/Applications", d);
      let apps: string[] = [];
      try {
        apps = fs.readdirSync(appDir).filter((a) => a.endsWith(".app"));
      } catch {
        // ignore
      }
      for (const a of apps) add(path.join(appDir, a, "Contents", "Essential Graphics"), `bundled (${d})`);
    }
    const lib = path.join(os.homedir(), "Library", "Application Support", "Adobe", "Common");
    add(path.join(lib, "Motion Graphics Templates"), "user: Motion Graphics Templates");
    add(path.join(lib, "Essential Graphics"), "user: Essential Graphics");
  }
  return out;
}

/** Every .mogrt file under a folder (recursive, symlinks not followed), up to limit. */
export function walkMogrts(root: string, limit: number, maxDepth = 8): string[] {
  const out: string[] = [];
  const visit = (dir: string, depth: number) => {
    if (out.length >= limit || depth > maxDepth) return;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of ents) {
      if (out.length >= limit) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) visit(p, depth + 1);
      else if (e.isFile() && e.name.toLowerCase().endsWith(".mogrt")) out.push(p);
    }
  };
  visit(root, 0);
  return out;
}
