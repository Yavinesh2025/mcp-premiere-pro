/**
 * ffmpeg / ffprobe plumbing for the "analysis" tool group.
 *
 * Three parts:
 *   1. Pure parsers and signal maths (text or numbers in, data out). No I/O, unit tested with
 *      captured ffmpeg output in tests/unit/analysis.test.ts.
 *   2. Process spawning: always an argument array, never a shell; every process has a timeout
 *      and is killed when it expires.
 *   3. File-path guards: inputs must exist, outputs are never overwritten unless asked and are
 *      written to a temporary sibling first so a failed run leaves nothing half-written.
 */
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ---- errors -----------------------------------------------------------------------------------

export type AnalysisErrorCode = "FFMPEG_NOT_FOUND" | "FFMPEG_FAILED" | "FILE_NOT_FOUND" | "FILE_EXISTS" | "BAD_ARGS" | "TIMEOUT" | "NO_AUDIO" | "NO_VIDEO";

export const INSTALL_HINT =
  "Install ffmpeg (Windows: `winget install Gyan.FFmpeg`, macOS: `brew install ffmpeg`, Linux: `sudo apt install ffmpeg`) and restart the MCP client so the new PATH is seen, " +
  "or set the environment variables PMCP_FFMPEG and PMCP_FFPROBE to the full paths of the two programs. Run check_ffmpeg to verify.";

/** Build the error shape the server reports: `{ code, message, hint }`. */
export function analysisError(message: string, code: AnalysisErrorCode, hint?: string): Error {
  const err = Object.assign(new Error(message), { code }) as Error & { code: string; hint?: string };
  if (hint) err.hint = hint;
  return err;
}

export function fail(message: string, code: AnalysisErrorCode, hint?: string): never {
  throw analysisError(message, code, hint);
}

// ---- small pure helpers -----------------------------------------------------------------------

export function round(value: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

/** "30000/1001" -> 29.97..., "25" -> 25, "0/0" -> null. */
export function parseFraction(text: unknown): number | null {
  if (typeof text === "number") return Number.isFinite(text) && text > 0 ? text : null;
  if (typeof text !== "string" || !text.trim()) return null;
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*(?:[/:]\s*(-?\d+(?:\.\d+)?))?\s*$/.exec(text);
  if (!m) return null;
  const num = Number(m[1]);
  const den = m[2] === undefined ? 1 : Number(m[2]);
  if (!den || !Number.isFinite(num / den) || num / den <= 0) return null;
  return num / den;
}

/** A number printed by ffmpeg, or null for "-inf", "nan", "N/A" and friends. */
export function parseNumber(text: unknown): number | null {
  if (typeof text === "number") return Number.isFinite(text) ? text : null;
  if (typeof text !== "string") return null;
  const t = text.trim();
  if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export interface TimeRange {
  start: number;
  end: number;
  duration: number;
}

/** Times rounded to the millisecond; the duration is derived from the rounded ends so the three numbers always agree. */
const makeRange = (start: number, end: number): TimeRange => ({ start: round(start), end: round(end), duration: round(round(end) - round(start)) });

/** Cap a list so a long file cannot return megabytes. */
export function capList<T>(items: T[], max: number): { items: T[]; total: number; truncated: boolean } {
  return { items: items.length > max ? items.slice(0, max) : items, total: items.length, truncated: items.length > max };
}

/** Shift every range by `offset` seconds (used when only a part of a file was analysed). */
export function offsetRanges(ranges: TimeRange[], offset: number): TimeRange[] {
  return offset ? ranges.map((r) => makeRange(r.start + offset, r.end + offset)) : ranges;
}

/**
 * Shrink each range by `padding` seconds on both sides; ranges that vanish are dropped.
 * A side that touches `bounds.from` or `bounds.to` (the edge of the analysed part) is not
 * shrunk: there is nothing beyond it to protect.
 */
export function shrinkRanges(ranges: TimeRange[], padding: number, bounds?: { from: number; to: number }): TimeRange[] {
  if (!(padding > 0)) return ranges;
  const out: TimeRange[] = [];
  for (const r of ranges) {
    const start = bounds && r.start <= bounds.from + 0.001 ? r.start : r.start + padding;
    const end = bounds && r.end >= bounds.to - 0.001 ? r.end : r.end - padding;
    if (end - start > 1e-6) out.push(makeRange(start, end));
  }
  return out;
}

/** Clip ranges to [from, to]; ranges outside it are dropped. */
export function clampRanges(ranges: TimeRange[], from: number, to: number): TimeRange[] {
  const out: TimeRange[] = [];
  for (const r of ranges) {
    const start = Math.max(from, r.start);
    const end = Math.min(to, r.end);
    if (end - start > 1e-6) out.push(makeRange(start, end));
  }
  return out;
}

/** The gaps between `ranges` inside [from, to]: the complement. Gaps shorter than `minDuration` are dropped. */
export function invertRanges(ranges: TimeRange[], from: number, to: number, minDuration = 0): TimeRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const out: TimeRange[] = [];
  let cursor = from;
  const push = (start: number, end: number) => {
    if (end - start > 1e-6 && end - start >= minDuration) out.push(makeRange(start, end));
  };
  for (const r of sorted) {
    if (r.end <= from) continue;
    if (r.start >= to) break;
    push(cursor, Math.min(r.start, to));
    cursor = Math.max(cursor, r.end);
  }
  push(cursor, to);
  return out;
}

// ---- parsers: ffmpeg / ffprobe text -> data ---------------------------------------------------

/** First line of `ffmpeg -version`: "ffmpeg version 8.0.1-full_build-www.gyan.dev Copyright ..." -> "8.0.1-full_build-www.gyan.dev". */
export function parseVersion(text: string): string | null {
  const m = /^(?:ffmpeg|ffprobe)\s+version\s+(\S+)/im.exec(text || "");
  return m ? m[1] : null;
}

export interface StreamInfo {
  index: number;
  type: string;
  codec: string | null;
  codec_long_name?: string;
  profile?: string;
  duration?: number;
  bit_rate?: number;
  language?: string;
  timecode?: string;
  is_default?: boolean;
  is_attached_picture?: boolean;
  // video
  width?: number;
  height?: number;
  fps?: number;
  frame_rate?: string;
  frame_count?: number;
  pixel_format?: string;
  bit_depth?: number;
  field_order?: string;
  pixel_aspect_ratio?: string;
  display_aspect_ratio?: string;
  rotation?: number;
  display_width?: number;
  display_height?: number;
  color_space?: string;
  color_transfer?: string;
  color_primaries?: string;
  color_range?: string;
  // audio
  sample_rate?: number;
  channels?: number;
  channel_layout?: string;
  sample_format?: string;
  bits_per_sample?: number;
}

export interface MediaInfo {
  container: string | null;
  container_long_name: string | null;
  duration: number | null;
  start_time: number | null;
  size_bytes: number | null;
  bit_rate: number | null;
  timecode: string | null;
  creation_time: string | null;
  is_still_image: boolean;
  stream_count: number;
  video_stream_count: number;
  audio_stream_count: number;
  streams: StreamInfo[];
}

const STILL_FORMATS = /(^|,)(image2|[a-z0-9]+_pipe|ico|gif_pipe)(,|$)/;

function bitDepthOf(stream: any): number | undefined {
  const raw = parseNumber(String(stream.bits_per_raw_sample ?? ""));
  if (raw && raw > 0) return raw;
  const m = /(?:p|gray|rgb|bgr|a)(9|10|12|14|16)(?:le|be)?$/.exec(String(stream.pix_fmt || ""));
  if (m) return Number(m[1]);
  return stream.pix_fmt ? 8 : undefined;
}

/** Clockwise rotation (0, 90, 180, 270) a player applies to show the picture upright. */
function rotationOf(stream: any): number {
  let deg: number | null = null;
  for (const sd of Array.isArray(stream.side_data_list) ? stream.side_data_list : []) {
    const r = parseNumber(typeof sd?.rotation === "number" ? sd.rotation : String(sd?.rotation ?? ""));
    // The display matrix reports counter-clockwise degrees.
    if (r !== null) deg = -r;
  }
  if (deg === null) {
    const tag = parseNumber(String(stream.tags?.rotate ?? ""));
    if (tag !== null) deg = tag;
  }
  if (deg === null) return 0;
  return ((Math.round(deg) % 360) + 360) % 360;
}

/** Parse `ffprobe -print_format json -show_format -show_streams` output into a compact description. */
export function parseProbeJson(text: string): MediaInfo {
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw analysisError("ffprobe returned output that is not JSON.", "FFMPEG_FAILED");
  }
  const format = data?.format || {};
  const rawStreams: any[] = Array.isArray(data?.streams) ? data.streams : [];
  const lowerTags = (tags: any): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(tags || {})) out[k.toLowerCase()] = String(v);
    return out;
  };
  const formatTags = lowerTags(format.tags);

  const streams: StreamInfo[] = rawStreams.map((s, i) => {
    const tags = lowerTags(s.tags);
    const out: StreamInfo = { index: typeof s.index === "number" ? s.index : i, type: String(s.codec_type || "unknown"), codec: s.codec_name ? String(s.codec_name) : null };
    if (s.codec_long_name && s.codec_long_name !== "unknown") out.codec_long_name = String(s.codec_long_name);
    if (s.profile && s.profile !== "unknown") out.profile = String(s.profile);
    const duration = parseNumber(String(s.duration ?? ""));
    if (duration !== null) out.duration = round(duration);
    const bitRate = parseNumber(String(s.bit_rate ?? ""));
    if (bitRate !== null) out.bit_rate = bitRate;
    if (tags.language && tags.language !== "und") out.language = tags.language;
    if (tags.timecode) out.timecode = tags.timecode;
    if (s.disposition?.default) out.is_default = true;
    if (s.disposition?.attached_pic) out.is_attached_picture = true;

    if (out.type === "video") {
      if (typeof s.width === "number") out.width = s.width;
      if (typeof s.height === "number") out.height = s.height;
      const fps = parseFraction(s.avg_frame_rate) ?? parseFraction(s.r_frame_rate);
      if (fps !== null) {
        out.fps = round(fps, 3);
        out.frame_rate = String(parseFraction(s.avg_frame_rate) !== null ? s.avg_frame_rate : s.r_frame_rate);
      }
      const frames = parseNumber(String(s.nb_frames ?? ""));
      if (frames !== null) out.frame_count = frames;
      if (s.pix_fmt) out.pixel_format = String(s.pix_fmt);
      const depth = bitDepthOf(s);
      if (depth) out.bit_depth = depth;
      if (s.field_order && s.field_order !== "unknown") out.field_order = String(s.field_order);
      if (s.sample_aspect_ratio && s.sample_aspect_ratio !== "0:1") out.pixel_aspect_ratio = String(s.sample_aspect_ratio);
      if (s.display_aspect_ratio && s.display_aspect_ratio !== "0:1") out.display_aspect_ratio = String(s.display_aspect_ratio);
      out.rotation = rotationOf(s);
      if ((out.rotation === 90 || out.rotation === 270) && out.width && out.height) {
        out.display_width = out.height;
        out.display_height = out.width;
      }
      if (s.color_space && s.color_space !== "unknown") out.color_space = String(s.color_space);
      if (s.color_transfer && s.color_transfer !== "unknown") out.color_transfer = String(s.color_transfer);
      if (s.color_primaries && s.color_primaries !== "unknown") out.color_primaries = String(s.color_primaries);
      if (s.color_range && s.color_range !== "unknown") out.color_range = String(s.color_range);
    } else if (out.type === "audio") {
      const rate = parseNumber(String(s.sample_rate ?? ""));
      if (rate !== null) out.sample_rate = rate;
      if (typeof s.channels === "number") out.channels = s.channels;
      if (s.channel_layout) out.channel_layout = String(s.channel_layout);
      if (s.sample_fmt) out.sample_format = String(s.sample_fmt);
      const bits = Number(s.bits_per_sample) || Number(s.bits_per_raw_sample) || 0;
      if (bits > 0) out.bits_per_sample = bits;
    }
    return out;
  });

  const video = streams.filter((s) => s.type === "video" && !s.is_attached_picture);
  const audio = streams.filter((s) => s.type === "audio");
  const formatName = format.format_name ? String(format.format_name) : null;
  const durationRaw = parseNumber(String(format.duration ?? ""));
  const streamDuration = streams.reduce((max, s) => Math.max(max, s.duration ?? 0), 0);
  const isStill = !!formatName && STILL_FORMATS.test(formatName) && audio.length === 0 && video.length === 1 && (video[0].frame_count ?? 1) <= 1;
  const duration = isStill ? null : (durationRaw ?? (streamDuration > 0 ? streamDuration : null));
  const timecode = formatTags.timecode || streams.find((s) => s.timecode)?.timecode || null;

  return {
    container: formatName,
    container_long_name: format.format_long_name ? String(format.format_long_name) : null,
    duration: duration === null ? null : round(duration),
    start_time: parseNumber(String(format.start_time ?? "")),
    size_bytes: parseNumber(String(format.size ?? "")),
    bit_rate: parseNumber(String(format.bit_rate ?? "")),
    timecode,
    creation_time: formatTags.creation_time || null,
    is_still_image: isStill,
    stream_count: streams.length,
    video_stream_count: video.length,
    audio_stream_count: audio.length,
    streams,
  };
}

/**
 * Parse the `silencedetect` filter log. A silence that is still open at the end of the file is
 * closed at `totalDuration`. Times are seconds from the start of the analysed part.
 */
export function parseSilenceDetect(log: string, totalDuration?: number): TimeRange[] {
  const out: TimeRange[] = [];
  let open: number | null = null;
  for (const line of (log || "").split(/\r?\n/)) {
    const s = /silence_start:\s*(-?[\d.]+(?:e[-+]?\d+)?)/i.exec(line);
    if (s) {
      open = Math.max(0, Number(s[1]));
      continue;
    }
    const e = /silence_end:\s*(-?[\d.]+(?:e[-+]?\d+)?)(?:\s*\|\s*silence_duration:\s*([\d.]+(?:e[-+]?\d+)?))?/i.exec(line);
    if (e) {
      const end = Number(e[1]);
      const start = open !== null ? open : e[2] !== undefined ? Math.max(0, end - Number(e[2])) : 0;
      open = null;
      if (end > start) out.push(makeRange(start, end));
    }
  }
  if (open !== null && totalDuration !== undefined && totalDuration > open) out.push(makeRange(open, totalDuration));
  return out;
}

export interface SceneCut {
  time: number;
  score: number | null;
}

/** Parse the stdout of `select='gt(scene,T)',metadata=print:file=-`. */
export function parseSceneChanges(text: string): SceneCut[] {
  const out: SceneCut[] = [];
  let pending: SceneCut | null = null;
  for (const line of (text || "").split(/\r?\n/)) {
    const t = /pts_time:\s*(-?[\d.]+(?:e[-+]?\d+)?)/.exec(line);
    if (t) {
      if (pending) out.push(pending);
      pending = { time: round(Number(t[1])), score: null };
      continue;
    }
    const sc = /lavfi\.scene_score=([\d.]+)/.exec(line);
    if (sc && pending) {
      pending.score = round(Number(sc[1]), 4);
      out.push(pending);
      pending = null;
    }
  }
  if (pending) out.push(pending);
  return out;
}

/** Drop cuts closer than `minSpacing` seconds to the previous kept cut. */
export function spaceCuts(cuts: SceneCut[], minSpacing: number): SceneCut[] {
  if (!(minSpacing > 0)) return cuts;
  const out: SceneCut[] = [];
  for (const c of cuts) {
    if (!out.length || c.time - out[out.length - 1].time >= minSpacing) out.push(c);
  }
  return out;
}

/** Parse the `blackdetect` filter log: "black_start:2 black_end:4 black_duration:2". */
export function parseBlackDetect(log: string): TimeRange[] {
  const out: TimeRange[] = [];
  const re = /black_start:\s*(-?[\d.]+)\s+black_end:\s*(-?[\d.]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(log || ""))) {
    const start = Math.max(0, Number(m[1]));
    const end = Number(m[2]);
    if (end > start) out.push(makeRange(start, end));
  }
  return out;
}

/** Parse the `freezedetect` filter log. A freeze that lasts to the end has no freeze_end line: it is closed at `totalDuration`. */
export function parseFreezeDetect(log: string, totalDuration?: number): TimeRange[] {
  const out: TimeRange[] = [];
  let open: number | null = null;
  for (const line of (log || "").split(/\r?\n/)) {
    const s = /freezedetect\.freeze_start:\s*(-?[\d.]+)/.exec(line);
    if (s) {
      open = Math.max(0, Number(s[1]));
      continue;
    }
    const e = /freezedetect\.freeze_end:\s*(-?[\d.]+)/.exec(line);
    if (e && open !== null) {
      const end = Number(e[1]);
      if (end > open) out.push(makeRange(open, end));
      open = null;
    }
  }
  if (open !== null && totalDuration !== undefined && totalDuration > open) out.push(makeRange(open, totalDuration));
  return out;
}

export interface LoudnessSummary {
  integrated_lufs: number | null;
  integrated_threshold_lufs: number | null;
  loudness_range_lu: number | null;
  lra_low_lufs: number | null;
  lra_high_lufs: number | null;
  true_peak_dbtp: number | null;
}

/** Parse the "Summary:" block the `ebur128=peak=true` filter prints at the end. Returns null when there is none. */
export function parseEbur128Summary(log: string): LoudnessSummary | null {
  const at = (log || "").lastIndexOf("Summary:");
  if (at < 0) return null;
  const block = log.slice(at);
  const grab = (re: RegExp): number | null => {
    const m = re.exec(block);
    return m ? parseNumber(m[1]) : null;
  };
  const summary: LoudnessSummary = {
    integrated_lufs: grab(/\bI:\s+(\S+)\s+LUFS/),
    integrated_threshold_lufs: grab(/Integrated loudness:[\s\S]*?Threshold:\s+(\S+)\s+LUFS/),
    loudness_range_lu: grab(/\bLRA:\s+(\S+)\s+LU\b/),
    lra_low_lufs: grab(/LRA low:\s+(\S+)\s+LUFS/),
    lra_high_lufs: grab(/LRA high:\s+(\S+)\s+LUFS/),
    true_peak_dbtp: grab(/\bPeak:\s+(\S+)\s+dBFS/),
  };
  return summary;
}

/** Parse the `volumedetect` filter log. */
export function parseVolumeDetect(log: string): { mean_volume_db: number | null; max_volume_db: number | null; samples: number | null } | null {
  // ffmpeg can print an empty "n_samples: 0" block first; the last value of each kind is the real one.
  const grab = (re: RegExp): number | null => {
    let last: string | null = null;
    let m: RegExpExecArray | null;
    while ((m = re.exec(log || ""))) last = m[1];
    return last === null ? null : parseNumber(last);
  };
  if (!/mean_volume:/.test(log || "")) return null;
  return { mean_volume_db: grab(/mean_volume:\s*(\S+)\s*dB/g), max_volume_db: grab(/max_volume:\s*(\S+)\s*dB/g), samples: grab(/n_samples:\s*(\d+)/g) };
}

export interface LoudnormStats {
  input_i: number | null;
  input_tp: number | null;
  input_lra: number | null;
  input_thresh: number | null;
  output_i: number | null;
  output_tp: number | null;
  output_lra: number | null;
  output_thresh: number | null;
  normalization_type: string | null;
  target_offset: number | null;
}

/** Parse the JSON block `loudnorm=print_format=json` prints at the end of a run. */
export function parseLoudnormJson(log: string): LoudnormStats | null {
  const text = log || "";
  const key = text.lastIndexOf('"input_i"');
  if (key < 0) return null;
  const open = text.lastIndexOf("{", key);
  const close = text.indexOf("}", key);
  if (open < 0 || close < 0) return null;
  let data: any;
  try {
    data = JSON.parse(text.slice(open, close + 1));
  } catch {
    return null;
  }
  const num = (k: string) => parseNumber(String(data[k] ?? ""));
  return {
    input_i: num("input_i"),
    input_tp: num("input_tp"),
    input_lra: num("input_lra"),
    input_thresh: num("input_thresh"),
    output_i: num("output_i"),
    output_tp: num("output_tp"),
    output_lra: num("output_lra"),
    output_thresh: num("output_thresh"),
    normalization_type: data.normalization_type ? String(data.normalization_type) : null,
    target_offset: num("target_offset"),
  };
}

export interface CropBox {
  width: number;
  height: number;
  x: number;
  y: number;
}

/** The last `crop=w:h:x:y` the `cropdetect` filter printed (with reset=0 the last one covers all frames seen). */
export function parseCropDetect(log: string): CropBox | null {
  const re = /crop=(\d+):(\d+):(\d+):(\d+)/g;
  let m: RegExpExecArray | null;
  let last: CropBox | null = null;
  while ((m = re.exec(log || ""))) last = { width: Number(m[1]), height: Number(m[2]), x: Number(m[3]), y: Number(m[4]) };
  return last;
}

/** The smallest box that contains every given box. */
export function unionCropBoxes(boxes: CropBox[]): CropBox | null {
  if (!boxes.length) return null;
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  const right = Math.max(...boxes.map((b) => b.x + b.width));
  const bottom = Math.max(...boxes.map((b) => b.y + b.height));
  return { width: right - x, height: bottom - y, x, y };
}

/** Last meaningful lines of an ffmpeg log, for error messages. */
export function lastLogLines(log: string, count = 3): string {
  const lines = (log || "")
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter((l) => l && !/^(size=|frame=|video:|\[out#)/.test(l));
  return lines.slice(-count).join(" | ").slice(0, 600);
}

/** Content of a list file for ffmpeg's concat demuxer. Single quotes in paths are escaped the way ffmpeg expects. */
export function concatListFile(paths: string[]): string {
  return paths.map((p) => `file '${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n") + "\n";
}

/** "#rrggbb", "rrggbb", "#rgb" or [r, g, b] (0-255) -> "0xRRGGBB" for ffmpeg. Returns null when it is not a colour. */
export function parseColor(input: unknown): string | null {
  if (Array.isArray(input)) {
    if (input.length !== 3 || input.some((v) => typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 255)) return null;
    return "0x" + input.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("").toUpperCase();
  }
  if (typeof input !== "string") return null;
  let hex = input.trim().replace(/^#|^0x/i, "");
  if (/^[0-9a-f]{3}$/i.test(hex)) hex = hex.split("").map((c) => c + c).join("");
  return /^[0-9a-f]{6}$/i.test(hex) ? "0x" + hex.toUpperCase() : null;
}

const VIDEO_EXT = new Set(["mp4", "mov", "m4v", "mxf", "avi", "mkv", "webm", "mpg", "mpeg", "mts", "m2ts", "m2t", "ts", "wmv", "flv", "3gp", "r3d", "braw", "vob", "ogv", "mpe", "m2v"]);
const AUDIO_EXT = new Set(["wav", "mp3", "aif", "aiff", "aac", "m4a", "flac", "ogg", "oga", "opus", "wma", "bwf", "ac3", "caf"]);
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "tif", "tiff", "psd", "bmp", "gif", "tga", "exr", "dpx", "webp", "heic", "heif", "ai", "eps", "svg", "dng", "cr2", "cr3", "nef", "arw"]);

export type MediaKind = "video" | "audio" | "image";

/** Classify a file by its extension (with or without the dot). Null for anything that is not media. */
export function mediaKindOfExtension(ext: string): MediaKind | null {
  const e = (ext || "").toLowerCase().replace(/^\./, "");
  if (VIDEO_EXT.has(e)) return "video";
  if (AUDIO_EXT.has(e)) return "audio";
  if (IMAGE_EXT.has(e)) return "image";
  return null;
}

// ---- signal maths on decoded PCM --------------------------------------------------------------

/**
 * Turns a stream of interleaved signed 16-bit little-endian PCM into one peak (0-1) and one RMS
 * (0-1) value per hop. Chunks may split a sample; the odd byte is carried over.
 */
export class PcmEnvelope {
  readonly peaks: number[] = [];
  readonly rms: number[] = [];
  /** Sample frames consumed so far. */
  frames = 0;
  private carry: Buffer | null = null;
  private count = 0;
  private peak = 0;
  private sumSq = 0;
  private readonly samplesPerHop: number;

  constructor(
    readonly hopFrames: number,
    readonly channels = 1,
  ) {
    if (!(hopFrames >= 1) || !(channels >= 1)) throw new Error("hopFrames and channels must be at least 1");
    this.samplesPerHop = Math.floor(hopFrames) * Math.floor(channels);
  }

  push(chunk: Buffer): void {
    const buf = this.carry ? Buffer.concat([this.carry, chunk]) : chunk;
    const usable = buf.length - (buf.length % 2);
    for (let i = 0; i < usable; i += 2) {
      const v = buf.readInt16LE(i) / 32768;
      const a = v < 0 ? -v : v;
      if (a > this.peak) this.peak = a;
      this.sumSq += v * v;
      if (++this.count === this.samplesPerHop) this.flush();
    }
    this.carry = usable < buf.length ? Buffer.from(buf.subarray(usable)) : null;
  }

  /** Close the last partial hop. Call once after the stream ends. */
  finish(): this {
    if (this.count > 0) this.flush();
    return this;
  }

  private flush(): void {
    this.peaks.push(Math.min(1, this.peak));
    this.rms.push(Math.sqrt(this.sumSq / this.count));
    this.frames += this.count / this.channels;
    this.count = 0;
    this.peak = 0;
    this.sumSq = 0;
  }
}

/** Reduce (or stretch) a list of peak values to exactly `points` values, keeping the maximum of each bucket. */
export function resamplePeaks(values: number[], points: number): number[] {
  const n = values.length;
  if (points <= 0) return [];
  if (n === 0) return new Array(points).fill(0);
  const out: number[] = new Array(points);
  for (let p = 0; p < points; p++) {
    const from = Math.floor((p * n) / points);
    const to = Math.max(from + 1, Math.floor(((p + 1) * n) / points));
    let max = 0;
    for (let i = from; i < to && i < n; i++) if (values[i] > max) max = values[i];
    out[p] = max;
  }
  return out;
}

/**
 * Onset strength per hop: the rise of the log-compressed energy from the previous hop
 * (half-wave rectified). `startsFromSilence` treats the hop before the first one as silent, so a
 * sound that starts at the very beginning counts as an onset.
 */
export function onsetStrength(rms: number[], startsFromSilence = true): number[] {
  const out: number[] = new Array(rms.length);
  let prev = startsFromSilence || rms.length === 0 ? 0 : Math.log1p(1000 * rms[0]);
  for (let i = 0; i < rms.length; i++) {
    const cur = Math.log1p(1000 * rms[i]);
    out[i] = cur > prev ? cur - prev : 0;
    prev = cur;
  }
  return out;
}

export interface Onset {
  time: number;
  strength: number;
}

/**
 * Pick onset peaks: local maxima of the onset strength that stand out from the local average,
 * at least `minSpacing` seconds apart (the stronger one wins). `sensitivity` 0-1: higher finds
 * more, weaker onsets. Strengths are returned relative to the strongest onset (0-1).
 */
export function pickOnsets(strength: number[], hopSeconds: number, opts: { minSpacing?: number; sensitivity?: number } = {}): Onset[] {
  const n = strength.length;
  if (n === 0) return [];
  const minSpacing = opts.minSpacing ?? 0.25;
  const sensitivity = Math.min(1, Math.max(0, opts.sensitivity ?? 0.5));
  let sum = 0;
  let sumSq = 0;
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    sum += strength[i];
    sumSq += strength[i] * strength[i];
    prefix[i + 1] = sum;
  }
  const mean = sum / n;
  const std = Math.sqrt(Math.max(0, sumSq / n - mean * mean));
  if (std <= 1e-9) return [];
  const k = 2.5 - 2.2 * sensitivity;
  const half = Math.max(1, Math.round(0.5 / hopSeconds));

  const candidates: Array<{ index: number; value: number }> = [];
  for (let i = 0; i < n; i++) {
    const v = strength[i];
    if (v <= 0) continue;
    const left = i > 0 ? strength[i - 1] : -Infinity;
    const right = i < n - 1 ? strength[i + 1] : -Infinity;
    if (v < left || v <= right) continue;
    const from = Math.max(0, i - half);
    const to = Math.min(n, i + half + 1);
    const localMean = (prefix[to] - prefix[from]) / (to - from);
    if (v >= localMean + k * std) candidates.push({ index: i, value: v });
  }
  if (!candidates.length) return [];

  const gap = Math.max(1, Math.round(minSpacing / hopSeconds));
  const byStrength = [...candidates].sort((a, b) => b.value - a.value || a.index - b.index);
  const taken: number[] = [];
  const kept: Array<{ index: number; value: number }> = [];
  for (const c of byStrength) {
    if (taken.some((t) => Math.abs(t - c.index) < gap)) continue;
    taken.push(c.index);
    kept.push(c);
  }
  const top = byStrength[0].value;
  return kept.sort((a, b) => a.index - b.index).map((c) => ({ time: round(c.index * hopSeconds), strength: round(c.value / top, 3) }));
}

/**
 * Estimate the tempo from the onset strength by autocorrelation, with a preference for tempi
 * near 120 BPM (so 60 and 240 are not mistaken for it). Returns null for signals without a pulse.
 */
export function estimateTempo(strength: number[], hopSeconds: number, opts: { minBpm?: number; maxBpm?: number } = {}): { bpm: number; confidence: number } | null {
  const n = strength.length;
  const minBpm = opts.minBpm ?? 60;
  const maxBpm = opts.maxBpm ?? 200;
  const minLag = Math.max(1, Math.floor(60 / maxBpm / hopSeconds));
  const maxLag = Math.min(n - 2, Math.ceil(60 / minBpm / hopSeconds));
  if (!(maxLag > minLag)) return null;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += strength[i];
  mean /= n;
  const x = new Float64Array(n);
  let ac0 = 0;
  for (let i = 0; i < n; i++) {
    x[i] = strength[i] - mean;
    ac0 += x[i] * x[i];
  }
  ac0 /= n;
  if (ac0 <= 1e-12) return null;
  const acAt = (lag: number): number => {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += x[i] * x[i + lag];
    return s / (n - lag);
  };
  let best = -1;
  let bestScore = -Infinity;
  let bestAc = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const ac = acAt(lag);
    const bpm = 60 / (lag * hopSeconds);
    const octaves = Math.log2(bpm / 120);
    const score = ac * Math.exp(-0.5 * octaves * octaves);
    if (score > bestScore) {
      bestScore = score;
      best = lag;
      bestAc = ac;
    }
  }
  if (best < 0 || bestAc <= 0) return null;
  // Parabolic interpolation between neighbouring lags for sub-hop precision.
  let lag = best;
  if (best > 1 && best + 1 < n) {
    const a = acAt(best - 1);
    const c = acAt(best + 1);
    const denom = a - 2 * bestAc + c;
    if (denom < 0) lag = best + Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / denom));
  }
  return { bpm: round(60 / (lag * hopSeconds), 1), confidence: round(Math.max(0, Math.min(1, bestAc / ac0)), 3) };
}

/** RMS (0-1) per hop -> level in dB with a floor, the feature used to align two recordings. */
export function levelDb(rms: number[], floorDb = -70): number[] {
  const floor = 10 ** (floorDb / 20);
  return rms.map((v) => 20 * Math.log10(Math.max(v, floor)));
}

export interface OffsetMatch {
  /** Seconds into the reference at which the other signal starts (negative: it starts before the reference). */
  offset: number;
  /** Normalised correlation at the best offset, -1 to 1. */
  score: number;
  /** Best score at an offset more than 0.5 s away from the winner: how ambiguous the match is. */
  runner_up_score: number;
}

/**
 * Find the time offset between two level envelopes by cross-correlation.
 * score(L) = sum over i of reference[i + L] * other[i], after removing the mean of each.
 * Long inputs are searched at a coarser resolution first and refined around the best candidates.
 */
export function findEnvelopeOffset(reference: number[], other: number[], hopSeconds: number, maxOffsetSeconds: number): OffsetMatch | null {
  const prep = (v: number[]): { x: Float64Array; norm: number } => {
    let mean = 0;
    for (const s of v) mean += s;
    mean /= v.length || 1;
    const x = new Float64Array(v.length);
    let energy = 0;
    for (let i = 0; i < v.length; i++) {
      x[i] = v[i] - mean;
      energy += x[i] * x[i];
    }
    return { x, norm: Math.sqrt(energy) };
  };
  if (reference.length < 4 || other.length < 4) return null;
  const a = prep(reference);
  const b = prep(other);
  if (a.norm <= 1e-9 || b.norm <= 1e-9) return null;
  const scale = a.norm * b.norm;
  const maxLag = Math.max(1, Math.round(maxOffsetSeconds / hopSeconds));
  const lo = Math.max(-maxLag, -(b.x.length - 1));
  const hi = Math.min(maxLag, a.x.length - 1);
  if (lo > hi) return null;

  const corr = (ax: Float64Array, bx: Float64Array, lag: number): number => {
    const from = Math.max(0, -lag);
    const to = Math.min(bx.length, ax.length - lag);
    let s = 0;
    for (let i = from; i < to; i++) s += ax[i + lag] * bx[i];
    return s;
  };

  // Coarse pass when the full search would be too expensive.
  const cost = Math.min(a.x.length, b.x.length) * (hi - lo + 1);
  const factor = cost > 2e8 ? Math.ceil(Math.sqrt(cost / 2e8)) : 1;
  let lags: number[] = [];
  if (factor > 1) {
    const decimate = (x: Float64Array): Float64Array => {
      const out = new Float64Array(Math.floor(x.length / factor));
      for (let i = 0; i < out.length; i++) {
        let s = 0;
        for (let j = 0; j < factor; j++) s += x[i * factor + j];
        out[i] = s / factor;
      }
      return out;
    };
    const ad = decimate(a.x);
    const bd = decimate(b.x);
    const coarse: Array<{ lag: number; score: number }> = [];
    for (let lag = Math.ceil(lo / factor); lag <= Math.floor(hi / factor); lag++) coarse.push({ lag, score: corr(ad, bd, lag) });
    coarse.sort((p, q) => q.score - p.score);
    const picked: number[] = [];
    for (const c of coarse) {
      if (picked.length >= 4) break;
      if (picked.some((p) => Math.abs(p - c.lag) <= 2)) continue;
      picked.push(c.lag);
    }
    const seen = new Set<number>();
    for (const p of picked) {
      for (let lag = (p - 2) * factor; lag <= (p + 2) * factor; lag++) {
        if (lag >= lo && lag <= hi) seen.add(lag);
      }
    }
    lags = [...seen].sort((p, q) => p - q);
  } else {
    for (let lag = lo; lag <= hi; lag++) lags.push(lag);
  }

  const scores = new Map<number, number>();
  let best = lags[0];
  let bestScore = -Infinity;
  for (const lag of lags) {
    const s = corr(a.x, b.x, lag) / scale;
    scores.set(lag, s);
    if (s > bestScore) {
      bestScore = s;
      best = lag;
    }
  }
  const exclude = Math.max(1, Math.round(0.5 / hopSeconds));
  let runnerUp = -1;
  for (const [lag, s] of scores) {
    if (Math.abs(lag - best) > exclude && s > runnerUp) runnerUp = s;
  }
  let refined = best;
  const left = scores.get(best - 1);
  const right = scores.get(best + 1);
  if (left !== undefined && right !== undefined) {
    const denom = left - 2 * bestScore + right;
    if (denom < 0) refined = best + Math.max(-0.5, Math.min(0.5, (0.5 * (left - right)) / denom));
  }
  return { offset: round(refined * hopSeconds), score: round(bestScore, 3), runner_up_score: round(Math.max(-1, runnerUp), 3) };
}

// ---- locating and running the binaries --------------------------------------------------------

export interface Binaries {
  ffmpeg: string;
  ffprobe: string;
}

/** PMCP_FFMPEG / PMCP_FFPROBE when set, else the names to be found on PATH. */
export function resolveBinaries(env: NodeJS.ProcessEnv = process.env): Binaries {
  const ffmpeg = (env.PMCP_FFMPEG || "").trim() || "ffmpeg";
  let ffprobe = (env.PMCP_FFPROBE || "").trim();
  if (!ffprobe) {
    ffprobe = "ffprobe";
    // Only PMCP_FFMPEG given as a full path: use the ffprobe that sits next to it, if any.
    if (path.isAbsolute(ffmpeg)) {
      const sibling = path.join(path.dirname(ffmpeg), "ffprobe" + path.extname(ffmpeg));
      if (fs.existsSync(sibling)) ffprobe = sibling;
    }
  }
  return { ffmpeg, ffprobe };
}

/** Where a program would be found: the path itself when it has a directory part, else the first match on PATH. Null when not found. */
export function findOnPath(program: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const isFile = (p: string): boolean => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const exts = process.platform === "win32" ? ["", ...(env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)] : [""];
  const withExt = (base: string): string | null => {
    for (const ext of exts) {
      if (isFile(base + ext)) return base + ext;
    }
    return null;
  };
  if (path.isAbsolute(program) || /[\\/]/.test(program)) return withExt(path.resolve(program));
  const pathVar = env.PATH || env.Path || "";
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    const hit = withExt(path.join(dir.replace(/^"|"$/g, ""), program));
    if (hit) return hit;
  }
  return null;
}

export interface RunOptions {
  /** Kill the process after this long. Default 120 s. */
  timeoutMs?: number;
  /** Receive stdout as it arrives instead of collecting it (for decoded PCM). */
  onStdout?: (chunk: Buffer) => void;
  /** Cap on the bytes kept of each collected stream. Default 16 MB. */
  maxBytes?: number;
}

export interface RunResult {
  stdout: string;
  stderr: string;
  ms: number;
}

/**
 * Kill a process and, on Windows, everything it started. ffmpeg installed through scoop or
 * chocolatey is a small launcher ("shim") that starts the real ffmpeg as a child; killing only
 * the launcher would leave the real one running.
 */
function killTree(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid) {
    try {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
      killer.on("error", () => child.kill("SIGKILL"));
      return;
    } catch {
      // fall through to a plain kill
    }
  }
  child.kill("SIGKILL");
}

/**
 * Run a program with an argument array (no shell, so paths with spaces or quotes are safe).
 * Rejects with FFMPEG_NOT_FOUND when the program does not exist, TIMEOUT when it had to be
 * killed, FFMPEG_FAILED on a non-zero exit code.
 */
export function runProcess(bin: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const timeoutMs = opts.timeoutMs ?? 120000;
  const maxBytes = opts.maxBytes ?? 16 * 1024 * 1024;
  const program = path.basename(bin).replace(/\.exe$/i, "");
  return new Promise<RunResult>((resolve, reject) => {
    const started = Date.now();
    const notFound = () => analysisError(`${program} was not found (looked for "${bin}").`, "FFMPEG_NOT_FOUND", INSTALL_HINT);
    let child: ChildProcess;
    try {
      child = spawn(bin, args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      reject(e.code === "ENOENT" ? notFound() : analysisError(`Could not start ${program}: ${e.message}`, "FFMPEG_FAILED"));
      return;
    }
    const out: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let tail = "";
    let settled = false;
    let timedOut = false;
    let streamError: unknown;

    const timeoutError = () =>
      analysisError(`${program} was stopped after ${Math.round(timeoutMs / 1000)} s without finishing.`, "TIMEOUT", "Raise timeout_seconds, or analyse a shorter part of the file with start/end.");
    let graceTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // If something still holds the pipes open, do not wait for it.
      graceTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.stdout?.destroy();
        child.stderr?.destroy();
        reject(timeoutError());
      }, 5000);
    }, timeoutMs);

    child.stdout?.on("data", (d: Buffer) => {
      if (opts.onStdout) {
        if (streamError) return;
        try {
          opts.onStdout(d);
        } catch (err) {
          streamError = err;
          killTree(child);
        }
        return;
      }
      if (outBytes < maxBytes) {
        out.push(d);
        outBytes += d.length;
      }
    });
    child.stderr?.on("data", (d: Buffer) => {
      if (errBytes < maxBytes) {
        errChunks.push(d);
        errBytes += d.length;
      }
      tail = (tail + d.toString("utf8")).slice(-4000);
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      reject(err.code === "ENOENT" ? notFound() : analysisError(`Could not start ${program}: ${err.message}`, "FFMPEG_FAILED"));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      const ms = Date.now() - started;
      if (streamError) {
        reject(streamError);
        return;
      }
      if (timedOut) {
        reject(timeoutError());
        return;
      }
      if (code !== 0) {
        // Windows reports negative exit codes as large unsigned numbers.
        const shown = typeof code === "number" && code > 0x7fffffff ? code - 0x100000000 : code;
        reject(analysisError(`${program} failed (exit code ${shown}): ${lastLogLines(tail) || "no error output"}`, "FFMPEG_FAILED"));
        return;
      }
      resolve({ stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(errChunks).toString("utf8"), ms });
    });
  });
}

let ffmpegChecked = false;

/** Throw FFMPEG_NOT_FOUND unless both programs can be started. A success is remembered for the life of the process. */
export async function ensureFfmpeg(): Promise<Binaries> {
  const bins = resolveBinaries();
  if (ffmpegChecked) return bins;
  await runProcess(bins.ffmpeg, ["-version"], { timeoutMs: 20000 });
  await runProcess(bins.ffprobe, ["-version"], { timeoutMs: 20000 });
  ffmpegChecked = true;
  return bins;
}

/** Run ffmpeg quietly (no banner, no progress, no stdin). */
export function runFfmpeg(args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return runProcess(resolveBinaries().ffmpeg, ["-hide_banner", "-nostdin", "-nostats", ...args], opts);
}

/** Probe a media file with ffprobe. */
export async function probeFile(file: string, timeoutMs = 60000): Promise<MediaInfo> {
  const r = await runProcess(resolveBinaries().ffprobe, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file], { timeoutMs });
  return parseProbeJson(r.stdout);
}

/** Version and location of one program. Never throws. */
export async function describeBinary(bin: string): Promise<{ found: boolean; command: string; path: string | null; version: string | null; error?: string }> {
  const located = findOnPath(bin);
  try {
    const r = await runProcess(bin, ["-version"], { timeoutMs: 20000 });
    return { found: true, command: bin, path: located, version: parseVersion(r.stdout) };
  } catch (err) {
    return { found: false, command: bin, path: located, version: null, error: (err as Error).message };
  }
}

// ---- file guards ------------------------------------------------------------------------------

const samePath = (a: string, b: string): boolean => {
  const norm = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  return norm(a) === norm(b);
};

/** An existing input file as an absolute path, or FILE_NOT_FOUND / BAD_ARGS. */
export function requireFile(value: unknown, argName = "path"): string {
  if (typeof value !== "string" || !value.trim()) fail(`${argName} is required.`, "BAD_ARGS");
  const p = value as string;
  if (!path.isAbsolute(p)) fail(`${argName} must be an absolute path, got "${p}".`, "BAD_ARGS");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(p);
  } catch {
    fail(`File not found: ${p}`, "FILE_NOT_FOUND");
  }
  if (!stat.isFile()) fail(`Not a file: ${p}`, "FILE_NOT_FOUND", stat.isDirectory() ? "The path is a folder. Use list_media_files_in_folder to see what it contains." : undefined);
  return path.resolve(p);
}

/** An existing folder as an absolute path, or FILE_NOT_FOUND / BAD_ARGS. */
export function requireFolder(value: unknown, argName = "folder"): string {
  if (typeof value !== "string" || !value.trim()) fail(`${argName} is required.`, "BAD_ARGS");
  const p = value as string;
  if (!path.isAbsolute(p)) fail(`${argName} must be an absolute path, got "${p}".`, "BAD_ARGS");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(p);
  } catch {
    fail(`Folder not found: ${p}`, "FILE_NOT_FOUND");
  }
  if (!stat.isDirectory()) fail(`Not a folder: ${p}`, "FILE_NOT_FOUND");
  return path.resolve(p);
}

export interface OutputTarget {
  /** Where the result ends up. */
  finalPath: string;
  /** Where ffmpeg writes: a temporary sibling with the same extension. */
  tempPath: string;
  /** Move the finished temporary file to the final path. */
  commit(): void;
  /** Remove the temporary file after a failure. */
  discard(): void;
}

/**
 * Validate an output path. It must be absolute, have one of `extensions` (when given), must not
 * be one of the input files, and must not exist unless `overwrite` is true. ffmpeg writes to a
 * temporary file in the same folder, so a failed run never leaves a broken file at the final
 * path and never destroys the file it was going to replace.
 */
export function prepareOutput(value: unknown, opts: { overwrite?: boolean; inputs?: string[]; extensions?: string[]; argName?: string } = {}): OutputTarget {
  const argName = opts.argName ?? "output_path";
  if (typeof value !== "string" || !value.trim()) fail(`${argName} is required.`, "BAD_ARGS");
  const raw = value as string;
  if (!path.isAbsolute(raw)) fail(`${argName} must be an absolute path, got "${raw}".`, "BAD_ARGS");
  const finalPath = path.resolve(raw);
  const ext = path.extname(finalPath).toLowerCase().replace(/^\./, "");
  if (!ext) fail(`${argName} needs a file extension${opts.extensions ? ` (${opts.extensions.join(", ")})` : ""}: ${finalPath}`, "BAD_ARGS");
  if (opts.extensions && !opts.extensions.includes(ext)) fail(`${argName} has the extension .${ext}; this tool writes ${opts.extensions.map((e) => "." + e).join(", ")}.`, "BAD_ARGS");
  for (const input of opts.inputs || []) {
    if (samePath(input, finalPath)) fail(`${argName} is the same file as an input (${finalPath}). Choose a different output path.`, "BAD_ARGS");
  }
  let exists = false;
  try {
    const stat = fs.statSync(finalPath);
    exists = true;
    if (stat.isDirectory()) fail(`${argName} is an existing folder: ${finalPath}`, "BAD_ARGS");
  } catch (err) {
    if ((err as any)?.code === "BAD_ARGS") throw err;
  }
  if (exists && !opts.overwrite) fail(`The output file already exists: ${finalPath}`, "FILE_EXISTS", "Pass overwrite: true to replace it, or choose another output_path.");
  fs.mkdirSync(path.dirname(finalPath), { recursive: true });
  const tempPath = path.join(path.dirname(finalPath), `.pmcp-${crypto.randomBytes(5).toString("hex")}.${ext}`);
  const discard = () => {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {}
  };
  return {
    finalPath,
    tempPath,
    discard,
    commit() {
      let size = 0;
      try {
        size = fs.statSync(tempPath).size;
      } catch {}
      if (size <= 0) {
        discard();
        fail("ffmpeg finished but produced no output file.", "FFMPEG_FAILED");
      }
      if (exists) fs.rmSync(finalPath, { force: true });
      fs.renameSync(tempPath, finalPath);
    },
  };
}

/** Run `work` with a private temporary folder that is removed afterwards. */
export async function withTempDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmcp-analysis-"));
  try {
    return await work(dir);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

/** Hash a file as a stream (constant memory). `maxBytes` hashes only the first bytes. */
export function hashFile(file: string, algorithm: "md5" | "sha256" | "sha1", maxBytes?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash(algorithm);
    const stream = fs.createReadStream(file, maxBytes !== undefined ? { start: 0, end: Math.max(0, maxBytes - 1) } : undefined);
    stream.on("data", (d) => hash.update(d));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}
