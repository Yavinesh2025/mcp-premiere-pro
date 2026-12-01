/**
 * Pure caption-file logic for the "graphics" tool group: SRT parsing and writing, timing shifts,
 * ordering/overlap validation and readability checks. Nothing here touches Premiere Pro or the
 * file system, so it can be unit tested.
 */

export interface CaptionSegment {
  /** Start time, seconds. */
  start: number;
  /** End time, seconds. */
  end: number;
  /** Caption text; lines separated by "\n". */
  text: string;
}

export interface ParsedSrt {
  segments: CaptionSegment[];
  /** Blocks that could not be read, with the reason. block is 1-based. */
  skipped: { block: number; reason: string }[];
}

export interface SegmentProblem {
  /** 0-based position of the segment in the list. */
  index: number;
  problem: "bad_time" | "end_before_start" | "out_of_order" | "overlap" | "empty_text";
  message: string;
}

export class CaptionFormatError extends Error {}

// ---- timestamps --------------------------------------------------------------------------------

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** "HH:MM:SS,mmm" (SRT form) from seconds. Negative values are clamped to 0. */
export function formatSrtTime(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms % 1000, 3)}`;
}

/** Seconds from an SRT/VTT timestamp: "HH:MM:SS,mmm", "HH:MM:SS.mmm", "MM:SS.mmm". null if unreadable. */
export function parseSrtTime(text: string): number | null {
  const m = /^\s*(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[,.](\d{1,3}))?\s*$/.exec(text);
  if (!m) return null;
  const h = m[1] ? Number(m[1]) : 0;
  const min = Number(m[2]);
  const s = Number(m[3]);
  if (min > 59 || s > 59) return null;
  const frac = m[4] ? Number(m[4].padEnd(3, "0")) / 1000 : 0;
  return h * 3600 + min * 60 + s + frac;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

// ---- SRT ------------------------------------------------------------------------------------------

/** Parse SRT text (BOM, CRLF, missing index lines and "." millisecond separators tolerated). */
export function parseSrt(text: string): ParsedSrt {
  const clean = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const blocks = clean.split(/\n[ \t]*\n+/).map((b) => b.replace(/^\n+|\s+$/g, "")).filter((b) => b.length > 0);
  const segments: CaptionSegment[] = [];
  const skipped: { block: number; reason: string }[] = [];
  blocks.forEach((block, bi) => {
    const lines = block.split("\n");
    let li = lines.findIndex((l) => l.includes("-->"));
    if (li < 0) {
      skipped.push({ block: bi + 1, reason: "no timing line (start --> end)" });
      return;
    }
    if (li > 1) {
      skipped.push({ block: bi + 1, reason: "unexpected text before the timing line" });
      return;
    }
    const [a, rest] = lines[li].split("-->");
    const start = parseSrtTime(a);
    // Anything after the end time (VTT cue settings, SRT coordinates) is ignored.
    const end = parseSrtTime((rest || "").trim().split(/\s+/)[0] || "");
    if (start === null || end === null) {
      skipped.push({ block: bi + 1, reason: `unreadable timing line "${lines[li]}"` });
      return;
    }
    li++;
    const body = lines.slice(li).join("\n").trim();
    segments.push({ start: round3(start), end: round3(end), text: body });
  });
  return { segments, skipped };
}

/** Check segments: valid numbers, end > start, sorted by start, no overlaps, non-empty text. */
export function validateSegments(segments: CaptionSegment[], opts: { allowOverlap?: boolean; allowEmpty?: boolean } = {}): SegmentProblem[] {
  const problems: SegmentProblem[] = [];
  segments.forEach((s, i) => {
    if (!Number.isFinite(s.start) || !Number.isFinite(s.end) || s.start < 0) {
      problems.push({ index: i, problem: "bad_time", message: `segment ${i}: start and end must be numbers >= 0` });
      return;
    }
    if (s.end <= s.start) problems.push({ index: i, problem: "end_before_start", message: `segment ${i}: end (${s.end}) must be after start (${s.start})` });
    if (!opts.allowEmpty && !String(s.text ?? "").trim()) problems.push({ index: i, problem: "empty_text", message: `segment ${i}: text is empty` });
    if (i > 0) {
      const p = segments[i - 1];
      if (s.start < p.start) problems.push({ index: i, problem: "out_of_order", message: `segment ${i} starts (${s.start}) before segment ${i - 1} (${p.start})` });
      else if (!opts.allowOverlap && s.start < p.end - 1e-6)
        problems.push({ index: i, problem: "overlap", message: `segment ${i} starts (${s.start}) before segment ${i - 1} ends (${p.end})` });
    }
  });
  return problems;
}

/** SRT text from segments (numbered from 1, CRLF line ends, trailing blank line). */
export function buildSrt(segments: CaptionSegment[]): string {
  return segments
    .map((s, i) => `${i + 1}\r\n${formatSrtTime(s.start)} --> ${formatSrtTime(s.end)}\r\n${String(s.text).replace(/\r\n?/g, "\n").split("\n").join("\r\n")}\r\n`)
    .join("\r\n");
}

export interface ShiftResult {
  segments: CaptionSegment[];
  /** Segments that ended up entirely before 0 and were dropped. */
  dropped: number;
  /** Segments whose start was clamped to 0. */
  clamped: number;
}

/**
 * Add offset seconds to every segment. Segments ending at or before 0 are dropped; segments
 * starting before 0 are clamped to start at 0. With strict, either case throws instead.
 */
export function shiftSegments(segments: CaptionSegment[], offset: number, opts: { strict?: boolean } = {}): ShiftResult {
  const out: CaptionSegment[] = [];
  let dropped = 0;
  let clamped = 0;
  for (const s of segments) {
    const start = round3(s.start + offset);
    const end = round3(s.end + offset);
    if (end <= 0) {
      if (opts.strict) throw new CaptionFormatError(`A caption (${s.start}-${s.end} s) would end before 0 after shifting by ${offset} s.`);
      dropped++;
      continue;
    }
    if (start < 0) {
      if (opts.strict) throw new CaptionFormatError(`A caption (${s.start}-${s.end} s) would start before 0 after shifting by ${offset} s.`);
      clamped++;
      out.push({ start: 0, end, text: s.text });
      continue;
    }
    out.push({ start, end, text: s.text });
  }
  return { segments: out, dropped, clamped };
}

// ---- readability ------------------------------------------------------------------------------

export interface ReadabilityOptions {
  /** Maximum characters per second (spaces counted, line breaks not). Default 17 (Netflix adult). */
  max_cps?: number;
  /** Maximum characters on one line. Default 42. */
  max_line_length?: number;
  /** Maximum lines per caption. Default 2. */
  max_lines?: number;
  /** Minimum time on screen, seconds. Default 0.833 (5/6 s). */
  min_duration?: number;
  /** Maximum time on screen, seconds. Default 7. */
  max_duration?: number;
  /** Minimum gap between two captions, seconds (0 = back to back is fine). Default 0.083 (2 frames at 24 fps). */
  min_gap?: number;
}

export const READABILITY_DEFAULTS: Required<ReadabilityOptions> = {
  max_cps: 17,
  max_line_length: 42,
  max_lines: 2,
  min_duration: 0.833,
  max_duration: 7,
  min_gap: 0.083,
};

export type ReadabilityIssue = "too_fast" | "line_too_long" | "too_many_lines" | "too_short" | "too_long" | "gap_too_small" | "overlap" | "empty" | "bad_time";

export interface CaptionReport {
  index: number;
  start: number;
  end: number;
  duration: number;
  chars: number;
  cps: number;
  lines: number;
  longest_line: number;
  /** Gap to the previous caption, seconds (null for the first). */
  gap_before: number | null;
  warnings: { issue: ReadabilityIssue; message: string }[];
}

export interface ReadabilityReport {
  options: Required<ReadabilityOptions>;
  total: number;
  with_warnings: number;
  counts: Partial<Record<ReadabilityIssue, number>>;
  max_cps_found: number;
  captions: CaptionReport[];
}

/** Characters a viewer reads: line breaks do not count, other whitespace runs count as one. */
export function readableChars(text: string): number {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/\s+/g, " "))
    .join("").length;
}

export function checkReadability(segments: CaptionSegment[], options: ReadabilityOptions = {}): ReadabilityReport {
  const o: Required<ReadabilityOptions> = { ...READABILITY_DEFAULTS };
  for (const k of Object.keys(options) as (keyof ReadabilityOptions)[]) if (options[k] !== undefined) o[k] = options[k] as number;
  const counts: Partial<Record<ReadabilityIssue, number>> = {};
  let maxCps = 0;
  const captions = segments.map((s, i): CaptionReport => {
    const warnings: CaptionReport["warnings"] = [];
    const add = (issue: ReadabilityIssue, message: string) => {
      warnings.push({ issue, message });
      counts[issue] = (counts[issue] || 0) + 1;
    };
    const text = String(s.text ?? "");
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
    const chars = readableChars(text);
    const duration = round3(s.end - s.start);
    const longest = lines.reduce((m, l) => Math.max(m, l.length), 0);
    const cps = duration > 0 ? Math.round((chars / duration) * 10) / 10 : 0;
    const prev = i > 0 ? segments[i - 1] : null;
    const gap = prev ? round3(s.start - prev.end) : null;
    if (!Number.isFinite(s.start) || !Number.isFinite(s.end) || duration <= 0) add("bad_time", `end (${s.end}) must be after start (${s.start})`);
    if (chars === 0) add("empty", "no text");
    if (duration > 0) {
      if (cps > o.max_cps) add("too_fast", `${cps} characters per second (max ${o.max_cps}); needs at least ${round3(chars / o.max_cps)} s`);
      if (duration < o.min_duration) add("too_short", `${duration} s on screen (min ${o.min_duration} s)`);
      if (duration > o.max_duration) add("too_long", `${duration} s on screen (max ${o.max_duration} s)`);
      maxCps = Math.max(maxCps, cps);
    }
    if (longest > o.max_line_length) add("line_too_long", `longest line has ${longest} characters (max ${o.max_line_length})`);
    if (lines.length > o.max_lines) add("too_many_lines", `${lines.length} lines (max ${o.max_lines})`);
    if (gap !== null) {
      if (gap < 0) add("overlap", `overlaps the previous caption by ${round3(-gap)} s`);
      else if (gap > 0 && gap < o.min_gap) add("gap_too_small", `${gap} s gap to the previous caption (min ${o.min_gap} s; 0 = back to back is fine)`);
    }
    return { index: i, start: s.start, end: s.end, duration, chars, cps, lines: lines.length, longest_line: longest, gap_before: gap, warnings };
  });
  return {
    options: o,
    total: segments.length,
    with_warnings: captions.filter((c) => c.warnings.length > 0).length,
    counts,
    max_cps_found: maxCps,
    captions,
  };
}

// ---- markers -> captions -------------------------------------------------------------------------

export interface MarkerLike {
  time: number;
  duration: number;
  name: string;
  comment: string;
}

/**
 * Captions from sequence markers. Text = marker name (or comment when text_from = "comment", or
 * the name falling back to the comment for "name_or_comment"). A point marker lasts until the next
 * marker, at most default_duration seconds (and until sequenceEnd when it is the last one).
 */
export function segmentsFromMarkers(
  markers: MarkerLike[],
  opts: { textFrom?: "name" | "comment" | "name_or_comment"; defaultDuration?: number; sequenceEnd?: number } = {},
): { segments: CaptionSegment[]; skipped: { time: number; reason: string }[] } {
  const from = opts.textFrom || "name_or_comment";
  const defDur = opts.defaultDuration ?? 3;
  const segments: CaptionSegment[] = [];
  const skipped: { time: number; reason: string }[] = [];
  const textOf = (m: MarkerLike) => {
    let text = from === "comment" ? m.comment : m.name;
    if (from === "name_or_comment" && !String(text || "").trim()) text = m.comment;
    return String(text || "").trim();
  };
  const sorted = [...markers]
    .sort((a, b) => a.time - b.time)
    .filter((m) => {
      if (textOf(m)) return true;
      skipped.push({ time: m.time, reason: "marker has no text" });
      return false;
    });
  sorted.forEach((m, i) => {
    const text = textOf(m);
    let end: number;
    if (m.duration > 0) end = m.time + m.duration;
    else {
      end = m.time + defDur;
      const next = sorted.slice(i + 1).find((n) => n.time > m.time + 1e-6);
      if (next) end = Math.min(end, next.time);
      if (!next && opts.sequenceEnd !== undefined && opts.sequenceEnd > m.time) end = Math.min(end, opts.sequenceEnd);
    }
    if (end <= m.time) {
      skipped.push({ time: m.time, reason: "no room before the next marker" });
      return;
    }
    segments.push({ start: round3(m.time), end: round3(end), text });
  });
  return { segments, skipped };
}
