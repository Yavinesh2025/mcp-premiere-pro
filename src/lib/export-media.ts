/**
 * Server-side helpers for the "export" tool group: waiting for files Premiere writes
 * asynchronously, reading image headers, optional ffmpeg downscaling / ffprobe checks,
 * and scanning .epr export presets on disk.
 */
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- frame formats ----------------------------------------------------------------------

export type FrameFormat = "png" | "jpeg" | "tiff" | "bmp" | "targa";

/** QE method suffix and the extensions Premiere may append for each still format (first = canonical). */
export const FRAME_FORMATS: Record<FrameFormat, { method: string; exts: string[] }> = {
  png: { method: "PNG", exts: [".png"] },
  jpeg: { method: "JPEG", exts: [".jpg", ".jpeg"] },
  tiff: { method: "TIFF", exts: [".tif", ".tiff"] },
  bmp: { method: "BMP", exts: [".bmp"] },
  targa: { method: "Targa", exts: [".tga"] },
};

/** Map a file extension to a frame format, or null. */
export function formatFromExt(p: string): FrameFormat | null {
  const ext = path.extname(p).toLowerCase();
  for (const [fmt, info] of Object.entries(FRAME_FORMATS)) if (info.exts.includes(ext)) return fmt as FrameFormat;
  return null;
}

/** Strip a known still-image extension so the QE exporter can append its own. */
export function stripFrameExt(p: string): string {
  return formatFromExt(p) ? p.slice(0, -path.extname(p).length) : p;
}

// ---- waiting for files ------------------------------------------------------------------

/**
 * Wait until one of the candidate files exists with a non-zero size that has stopped changing.
 * Returns the path, or null on timeout.
 */
export async function waitForStableFile(candidates: string[], timeoutMs = 20000, stableMs = 300, sinceMs = 0): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  let last: { p: string; size: number; at: number } | null = null;
  while (Date.now() < deadline) {
    for (const p of candidates) {
      let st: fs.Stats | null;
      try {
        st = fs.statSync(p);
      } catch {
        st = null;
      }
      if (!st || st.size === 0 || (sinceMs && st.mtimeMs < sinceMs - 2000)) continue;
      if (last && last.p === p && last.size === st.size) {
        if (Date.now() - last.at >= stableMs && canOpenExclusive(p)) return p;
      } else {
        last = { p, size: st.size, at: Date.now() };
      }
      break;
    }
    await sleep(100);
  }
  return null;
}

/** On Windows a file still being written cannot be opened for appending by another process. */
function canOpenExclusive(p: string): boolean {
  try {
    const fd = fs.openSync(p, "r+");
    fs.closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

// ---- temp files ---------------------------------------------------------------------------

export const FRAME_TMP_DIR = path.join(os.tmpdir(), "pmcp-frames");

/** A fresh temp base path (no extension) under the OS temp folder; also prunes files older than 1 h. */
export function tempFrameBase(prefix = "frame"): string {
  fs.mkdirSync(FRAME_TMP_DIR, { recursive: true });
  try {
    const cutoff = Date.now() - 3600 * 1000;
    for (const f of fs.readdirSync(FRAME_TMP_DIR)) {
      const p = path.join(FRAME_TMP_DIR, f);
      try {
        if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { force: true });
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return path.join(FRAME_TMP_DIR, `${prefix}-${process.pid}-${crypto.randomBytes(5).toString("hex")}`);
}

export function removeQuietly(...paths: (string | null | undefined)[]): void {
  for (const p of paths) {
    if (!p) continue;
    try {
      fs.rmSync(p, { force: true });
    } catch {
      // ignore
    }
  }
}

// ---- image headers ------------------------------------------------------------------------

/** Width/height from a PNG, JPEG, BMP, GIF or TIFF file header (null if unknown). */
export function imageSize(p: string): { width: number; height: number; type: string } | null {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(p);
  } catch {
    return null;
  }
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), type: "png" };
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      const len = buf.readUInt16BE(i + 2);
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7), type: "jpeg" };
      }
      i += 2 + len;
    }
    return null;
  }
  if (buf.length > 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return { width: buf.readInt32LE(18), height: Math.abs(buf.readInt32LE(22)), type: "bmp" };
  }
  if (buf.length > 10 && buf.toString("ascii", 0, 3) === "GIF") {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), type: "gif" };
  }
  return null;
}

// ---- ffmpeg / ffprobe ---------------------------------------------------------------------

function run(cmd: string, args: string[], timeoutMs = 60000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as any).code === "number" ? (err as any).code : -1) : 0;
      resolve({ code, stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

let ffmpegCache: string | null | undefined;
/** The ffmpeg executable (env PMCP_FFMPEG, else "ffmpeg" on PATH), or null when not available. */
export async function findFfmpeg(): Promise<string | null> {
  if (ffmpegCache !== undefined) return ffmpegCache;
  const cand = process.env.PMCP_FFMPEG || "ffmpeg";
  const r = await run(cand, ["-version"], 15000);
  ffmpegCache = r.code === 0 ? cand : null;
  return ffmpegCache;
}

/** ffprobe next to the chosen ffmpeg (env PMCP_FFPROBE wins), or null. */
export async function findFfprobe(): Promise<string | null> {
  const ff = await findFfmpeg();
  const cands = [process.env.PMCP_FFPROBE, ff ? ff.replace(/ffmpeg(\.exe)?$/i, (m) => m.replace(/ffmpeg/i, "ffprobe")) : null, "ffprobe"].filter(Boolean) as string[];
  for (const c of cands) {
    const r = await run(c, ["-version"], 15000);
    if (r.code === 0) return c;
  }
  return null;
}

/** Downscale an image to max_width (keeping aspect) into outPath. Returns true on success. */
export async function downscaleImage(ffmpeg: string, input: string, outPath: string, maxWidth: number): Promise<boolean> {
  const args = ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-vf", `scale=${Math.round(maxWidth)}:-2:flags=lanczos`];
  if (/\.jpe?g$/i.test(outPath)) args.push("-q:v", "3");
  args.push("-frames:v", "1", outPath);
  const r = await run(ffmpeg, args, 60000);
  return r.code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 0;
}

export interface ProbeInfo {
  duration: number | null;
  video: { codec: string; width: number; height: number; fps: number | null } | null;
  audio: { codec: string; sample_rate: number; channels: number } | null;
}

/** Duration and first video/audio stream of a media file via ffprobe (null when ffprobe is missing or fails). */
export async function probeMedia(p: string): Promise<ProbeInfo | null> {
  const fp = await findFfprobe();
  if (!fp) return null;
  const r = await run(fp, ["-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name,width,height,avg_frame_rate,sample_rate,channels", "-of", "json", p], 60000);
  if (r.code !== 0) return null;
  try {
    const j = JSON.parse(r.stdout);
    const v = (j.streams || []).find((s: any) => s.codec_type === "video");
    const a = (j.streams || []).find((s: any) => s.codec_type === "audio");
    const fps = v && v.avg_frame_rate && /^\d+\/\d+$/.test(v.avg_frame_rate) ? (() => {
      const [n, d] = v.avg_frame_rate.split("/").map(Number);
      return d ? Math.round((n / d) * 1000) / 1000 : null;
    })() : null;
    return {
      duration: j.format && j.format.duration ? Math.round(Number(j.format.duration) * 1000) / 1000 : null,
      video: v ? { codec: v.codec_name, width: Number(v.width), height: Number(v.height), fps } : null,
      audio: a ? { codec: a.codec_name, sample_rate: Number(a.sample_rate), channels: Number(a.channels) } : null,
    };
  } catch {
    return null;
  }
}

// ---- export presets (.epr) ----------------------------------------------------------------

export interface PresetInfo {
  name: string;
  path: string;
  source: string;
  preset_id: string | null;
  exporter_class_id: number | null;
  exporter_file_type: number | null;
  file_type_code: string | null;
  folder: string | null;
  does_video: boolean | null;
  does_audio: boolean | null;
}

function tag(xml: string, name: string): string | null {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? m[1].trim() : null;
}

/** Decode Adobe "$$$/key=Value" localisation wrappers to the plain value. */
function unloc(s: string | null): string | null {
  if (s === null) return null;
  const m = /^\(?\$\$\$\/[^=]*=([\s\S]*?)\)?$/.exec(s);
  return (m ? m[1] : s).replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

function fourCC(n: number | null): string | null {
  if (n === null || !Number.isFinite(n) || n <= 0) return null;
  const s = String.fromCharCode((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
  return /^[\x20-\x7e]{4}$/.test(s) ? s.trim() : null;
}

/** Read the identifying header fields of one .epr file. */
export function readPreset(p: string, source: string): PresetInfo | null {
  let head: string;
  try {
    const fd = fs.openSync(p, "r");
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    head = buf.toString("utf8", 0, n);
  } catch {
    return null;
  }
  const num = (s: string | null) => (s !== null && /^-?\d+$/.test(s) ? Number(s) : null);
  const bool = (s: string | null) => (s === "true" ? true : s === "false" ? false : null);
  const cls = num(tag(head, "ExporterClassID"));
  const ft = num(tag(head, "ExporterFileType"));
  const name = unloc(tag(head, "PresetName")) || path.basename(p, ".epr");
  return {
    name,
    path: p,
    source,
    preset_id: tag(head, "PresetID"),
    exporter_class_id: cls,
    exporter_file_type: ft,
    file_type_code: fourCC(ft),
    folder: unloc(tag(head, "FolderDisplayPath")),
    does_video: bool(tag(head, "DoVideo")),
    does_audio: bool(tag(head, "DoAudio")),
  };
}

function listEpr(dir: string, depth: number, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth > 0) listEpr(p, depth - 1, out);
    } else if (/\.epr$/i.test(e.name)) out.push(p);
  }
}

export interface PresetRoot {
  source: string;
  dir: string;
}

/**
 * The preset folders on this machine: Premiere's system presets, its Settings/EncoderPresets,
 * Media Encoder's system presets and the user's custom Media Encoder presets.
 */
export function presetRoots(premiereAppPath: string | null, documentsPath: string | null): PresetRoot[] {
  const roots: PresetRoot[] = [];
  const add = (source: string, dir: string) => {
    if (dir && fs.existsSync(dir) && !roots.some((r) => path.resolve(r.dir) === path.resolve(dir))) roots.push({ source, dir });
  };
  if (premiereAppPath) {
    const app = premiereAppPath.replace(/[\\/]+$/, "");
    add("premiere_system", path.join(app, "MediaIO", "systempresets"));
    add("premiere_settings", path.join(app, "Settings", "EncoderPresets"));
    // macOS: the app path may be the .app bundle or its parent.
    add("premiere_system", path.join(app, "Contents", "MediaIO", "systempresets"));
    // Media Encoder installs next to Premiere (same year preferred, else the newest).
    const parent = path.dirname(app);
    const year = (/(\d{4})/.exec(path.basename(app)) || [])[1];
    let ames: string[];
    try {
      ames = fs.readdirSync(parent).filter((n) => /^Adobe Media Encoder/i.test(n) && !/beta/i.test(n));
    } catch {
      ames = [];
    }
    ames.sort((a, b) => (year && a.includes(year) ? -1 : year && b.includes(year) ? 1 : b.localeCompare(a)));
    if (ames.length) {
      const ame = path.join(parent, ames[0]);
      add("media_encoder_system", path.join(ame, "MediaIO", "systempresets"));
      add("media_encoder_system", path.join(ame, `${ames[0]}.app`, "Contents", "MediaIO", "systempresets"));
    }
  }
  const docs = documentsPath || path.join(os.homedir(), "Documents");
  const ameDocs = path.join(docs, "Adobe", "Adobe Media Encoder");
  try {
    const vers = fs
      .readdirSync(ameDocs)
      .filter((n) => /^\d+(\.\d+)?$/.test(n))
      .sort((a, b) => Number(b) - Number(a));
    if (vers.length) add("user", path.join(ameDocs, vers[0], "Presets"));
  } catch {
    // no user presets
  }
  return roots;
}

/** Every .epr under the preset roots, with its header fields. */
export function scanPresets(roots: PresetRoot[]): PresetInfo[] {
  const out: PresetInfo[] = [];
  const seen = new Set<string>();
  for (const r of roots) {
    const files: string[] = [];
    listEpr(r.dir, 4, files);
    for (const f of files) {
      const info = readPreset(f, r.source);
      if (!info) continue;
      // Premiere and Media Encoder ship identical system presets: keep the first copy of each id.
      const key = `${info.preset_id || f}|${r.source.startsWith("premiere_settings") ? f : ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(info);
    }
  }
  return out;
}
