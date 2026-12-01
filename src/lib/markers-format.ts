/**
 * Pure text formatting and parsing for the "markers" tool group: CSV, JSON and YouTube chapter
 * lists. Nothing here touches Premiere Pro or the file system, so it can be unit tested.
 */

/** Marker colour names by colour index (Premiere Pro's marker palette). */
export const MARKER_COLORS = ["green", "red", "purple", "orange", "yellow", "white", "blue", "cyan"] as const;
export type MarkerColor = (typeof MARKER_COLORS)[number];

export const MARKER_TYPES = ["comment", "chapter", "segmentation", "web_link"] as const;
export type MarkerType = (typeof MARKER_TYPES)[number];

export const MARKER_FILE_FORMATS = ["csv", "json", "youtube"] as const;
export type MarkerFileFormat = (typeof MARKER_FILE_FORMATS)[number];

/** A marker as the host reports it (list_markers). */
export interface MarkerRecord {
  marker_id?: string;
  index?: number;
  name: string;
  comment: string;
  time: number;
  end?: number;
  duration: number;
  timecode?: string | null;
  type: string;
  color_index?: number;
  color?: string | null;
  url?: string;
  frame_target?: string;
}

/** A marker to create (add_markers). */
export interface MarkerSpec {
  time: number;
  name?: string;
  comment?: string;
  duration?: number;
  type?: MarkerType;
  color?: number;
  url?: string;
  frame_target?: string;
}

export interface ParsedMarkers {
  markers: MarkerSpec[];
  /** Rows that could not be used, with the reason. Row numbers are 1-based file lines/entries. */
  skipped: { row: number; reason: string }[];
  warnings: string[];
}

export class MarkerFormatError extends Error {}

// ---- timestamps ------------------------------------------------------------------------------

const pad2 = (n: number) => String(n).padStart(2, "0");

/** "0:00", "12:34" or "1:02:03" (whole seconds, rounded down), the form YouTube reads as a chapter. */
export function formatYoutubeTimestamp(seconds: number, forceHours = false): string {
  const total = Math.max(0, Math.floor(seconds + 1e-6));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 || forceHours ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
}

/**
 * Parse a time cell into seconds. Accepts plain seconds ("12.5"), "M:SS(.fff)", "H:MM:SS(.fff)"
 * and frame timecode "HH:MM:SS:FF" (";" marks drop-frame), which needs `fps`.
 * Returns null when the text is not a time.
 */
export function parseTime(value: unknown, fps?: number): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text === "") return null;
  if (/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(text)) return Number(text);
  const negative = text.startsWith("-");
  const body = negative ? text.slice(1) : text;
  const sign = negative ? -1 : 1;
  const parts = body.split(/[:;]/);
  if (parts.length < 2 || parts.length > 4) return null;
  if (parts.length === 4) {
    if (!parts.every((p) => /^\d+$/.test(p))) return null;
    if (!fps || !(fps > 0)) return null;
    const [h, m, s, f] = parts.map(Number);
    const nominal = Math.round(fps);
    let frames = (h * 3600 + m * 60 + s) * nominal + f;
    const dropFrame = body.includes(";") && (nominal === 30 || nominal === 60) && Math.abs(fps - nominal) > 0.001;
    if (dropFrame) {
      const dropped = nominal === 30 ? 2 : 4;
      const minutes = h * 60 + m;
      frames -= dropped * (minutes - Math.floor(minutes / 10));
    }
    return (sign * frames) / fps;
  }
  const last = parts[parts.length - 1];
  if (!/^\d+(\.\d+)?$/.test(last)) return null;
  if (!parts.slice(0, -1).every((p) => /^\d+$/.test(p))) return null;
  const nums = parts.map(Number);
  const secs = parts.length === 3 ? nums[0] * 3600 + nums[1] * 60 + nums[2] : nums[0] * 60 + nums[1];
  return sign * secs;
}

// ---- normalising cells -----------------------------------------------------------------------

/** "Chapter", "Web Link", "WebLink", "web_link" -> canonical type; null when unknown. */
export function normalizeMarkerType(value: unknown): MarkerType | null {
  if (typeof value !== "string") return null;
  const s = value.toLowerCase().replace(/marker/g, "").replace(/[\s_-]+/g, "");
  if (s === "weblink") return "web_link";
  if (s === "comment" || s === "chapter" || s === "segmentation") return s;
  return null;
}

/** Colour index from an index (number or digits) or a colour name; null when unknown. */
export function normalizeMarkerColor(value: unknown): number | null {
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 && value < MARKER_COLORS.length ? value : null;
  if (typeof value !== "string") return null;
  const s = value.trim().toLowerCase();
  if (/^\d+$/.test(s)) return normalizeMarkerColor(Number(s));
  const i = (MARKER_COLORS as readonly string[]).indexOf(s);
  return i >= 0 ? i : null;
}

// ---- CSV ---------------------------------------------------------------------------------------

export const CSV_COLUMNS = ["name", "time", "duration", "comment", "type", "color", "url", "frame_target", "timecode"] as const;

function csvCell(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Seconds with at most 6 decimals and no exponent or trailing zeros. */
function csvNumber(n: number): string {
  if (!Number.isFinite(n)) return "0";
  return String(Math.round(n * 1e6) / 1e6);
}

/** CSV text (RFC 4180, CRLF line ends) with the columns of CSV_COLUMNS. Round-trips through parseMarkersCsv. */
export function markersToCsv(markers: MarkerRecord[]): string {
  const lines = [CSV_COLUMNS.join(",")];
  for (const m of markers) {
    lines.push(
      [m.name, csvNumber(m.time), csvNumber(m.duration || 0), m.comment, m.type, m.color ?? "", m.url ?? "", m.frame_target ?? "", m.timecode ?? ""].map(csvCell).join(","),
    );
  }
  return lines.join("\r\n") + "\r\n";
}

/** Pick the delimiter (comma, tab or semicolon) that splits the first line into the most cells. */
export function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  let best = ",";
  let bestCount = 0;
  for (const d of [",", "\t", ";"]) {
    const count = splitCsv(firstLine, d)[0]?.length ?? 0;
    if (count > bestCount) {
      best = d;
      bestCount = count;
    }
  }
  return best;
}

/** Parse delimited text into rows of cells. Handles quotes, doubled quotes and line breaks inside quotes. */
export function splitCsv(text: string, delimiter = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let wasQuoted = false;
  const src = text.replace(/^\uFEFF/, "");
  const endCell = () => {
    row.push(wasQuoted ? cell : cell.trim());
    cell = "";
    wasQuoted = false;
  };
  const endRow = () => {
    endCell();
    if (row.length > 1 || row[0] !== "") rows.push(row);
    row = [];
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"' && cell.trim() === "") {
      quoted = true;
      wasQuoted = true;
      cell = "";
    } else if (ch === delimiter) {
      endCell();
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      endRow();
    } else {
      cell += ch;
    }
  }
  if (cell !== "" || row.length > 0) endRow();
  return rows;
}

const HEADER_ALIASES: Record<string, keyof RawRow> = {
  name: "name",
  markername: "name",
  title: "name",
  time: "time",
  start: "time",
  in: "time",
  seconds: "time",
  timeseconds: "time",
  timecode: "timecode",
  duration: "duration",
  end: "end",
  out: "end",
  comment: "comment",
  comments: "comment",
  description: "comment",
  notes: "comment",
  type: "type",
  markertype: "type",
  color: "color",
  colour: "color",
  colorindex: "color",
  url: "url",
  frametarget: "frame_target",
};

interface RawRow {
  name?: unknown;
  time?: unknown;
  timecode?: unknown;
  duration?: unknown;
  end?: unknown;
  comment?: unknown;
  type?: unknown;
  color?: unknown;
  url?: unknown;
  frame_target?: unknown;
}

const headerKey = (h: string) => h.toLowerCase().replace(/[^a-z]/g, "");

/** Turn one loosely typed row into a marker to create, or explain why it cannot be used. */
function rowToSpec(raw: RawRow, fps: number | undefined, warnings: string[], label: string): MarkerSpec | string {
  const timeSource = raw.time !== undefined && raw.time !== "" && raw.time !== null ? raw.time : raw.timecode;
  if (timeSource === undefined || timeSource === null || timeSource === "") return "no time";
  const time = parseTime(timeSource, fps);
  if (time === null) return `cannot read the time "${String(timeSource)}"`;
  if (time < 0) return `negative time ${time}`;
  const spec: MarkerSpec = { time };
  if (raw.name !== undefined && raw.name !== null && String(raw.name) !== "") spec.name = String(raw.name);
  if (raw.comment !== undefined && raw.comment !== null && String(raw.comment) !== "") spec.comment = String(raw.comment);

  let duration = 0;
  if (raw.duration !== undefined && raw.duration !== null && raw.duration !== "") {
    const d = parseTime(raw.duration, fps);
    if (d === null || d < 0) warnings.push(`${label}: ignored the duration "${String(raw.duration)}"`);
    else duration = d;
  }
  if (duration === 0 && raw.end !== undefined && raw.end !== null && raw.end !== "") {
    const e = parseTime(raw.end, fps);
    if (e === null) warnings.push(`${label}: ignored the end time "${String(raw.end)}"`);
    else if (e > time) duration = e - time;
  }
  if (duration > 0) spec.duration = Math.round(duration * 1e6) / 1e6;

  if (raw.type !== undefined && raw.type !== null && String(raw.type).trim() !== "") {
    const type = normalizeMarkerType(String(raw.type));
    if (type === null) warnings.push(`${label}: unknown type "${String(raw.type)}", used "comment"`);
    else if (type !== "comment") spec.type = type;
  }
  if (raw.color !== undefined && raw.color !== null && String(raw.color).trim() !== "") {
    const color = normalizeMarkerColor(raw.color as string | number);
    if (color === null) warnings.push(`${label}: unknown colour "${String(raw.color)}", kept the default`);
    else spec.color = color;
  }
  const url = raw.url !== undefined && raw.url !== null ? String(raw.url).trim() : "";
  if (spec.type === "web_link") {
    if (url === "") {
      warnings.push(`${label}: web_link without a url, used "comment"`);
      delete spec.type;
    } else {
      spec.url = url;
      if (raw.frame_target !== undefined && raw.frame_target !== null && String(raw.frame_target) !== "") spec.frame_target = String(raw.frame_target);
    }
  }
  return spec;
}

/**
 * Parse marker CSV. The first row is a header; recognised columns (any order, case-insensitive):
 * name | marker name | title, time | start | in | timecode, duration, end | out,
 * comment | comments | description | notes, type | marker type, color | colour, url, frame_target.
 * Premiere Pro's own marker export (tab separated: Marker Name, Description, In, Out, Duration,
 * Marker Type) is read too. Without a header the columns are name,time,duration,comment,type.
 */
export function parseMarkersCsv(text: string, fps?: number): ParsedMarkers {
  const rows = splitCsv(text, detectDelimiter(text));
  const out: ParsedMarkers = { markers: [], skipped: [], warnings: [] };
  if (rows.length === 0) return out;
  let columns: (keyof RawRow | null)[] = rows[0].map((h) => HEADER_ALIASES[headerKey(h)] ?? null);
  let first = 1;
  const hasTime = columns.includes("time") || columns.includes("timecode");
  if (!hasTime) {
    if (rows[0].length >= 2 && parseTime(rows[0][1], fps) !== null) {
      columns = ["name", "time", "duration", "comment", "type"];
      first = 0;
    } else {
      throw new MarkerFormatError(
        `The CSV header has no time column (found: ${rows[0].join(", ")}). Expected a column named time, start, in or timecode.`,
      );
    }
  }
  for (let r = first; r < rows.length; r++) {
    const raw: RawRow = {};
    rows[r].forEach((cellText, c) => {
      const key = columns[c];
      // The first column that maps to a key wins (e.g. "time" before a redundant "timecode").
      if (key && (raw[key] === undefined || raw[key] === "")) raw[key] = cellText;
    });
    const label = `row ${r + 1}`;
    const spec = rowToSpec(raw, fps, out.warnings, label);
    if (typeof spec === "string") out.skipped.push({ row: r + 1, reason: spec });
    else out.markers.push(spec);
  }
  return out;
}

// ---- JSON --------------------------------------------------------------------------------------

/** JSON text for a marker list, with the sequence it came from. Round-trips through parseMarkersJson. */
export function markersToJson(markers: MarkerRecord[], meta: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...meta, count: markers.length, markers }, null, 2) + "\n";
}

/** Parse marker JSON: an array of marker objects, or an object with a `markers` array. */
export function parseMarkersJson(text: string, fps?: number): ParsedMarkers {
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new MarkerFormatError(`The file is not valid JSON: ${(err as Error).message}`);
  }
  const list = Array.isArray(data) ? data : data && typeof data === "object" ? (data as { markers?: unknown }).markers : undefined;
  if (!Array.isArray(list)) throw new MarkerFormatError('The JSON must be an array of markers or an object with a "markers" array.');
  const out: ParsedMarkers = { markers: [], skipped: [], warnings: [] };
  list.forEach((entry, i) => {
    const label = `entry ${i + 1}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      out.skipped.push({ row: i + 1, reason: "not an object" });
      return;
    }
    const raw: RawRow = {};
    for (const [k, v] of Object.entries(entry as Record<string, unknown>)) {
      const key = HEADER_ALIASES[headerKey(k)];
      if (!key) continue;
      // Canonical keys win over aliases ("time" over "start", "color_index" over a null "color").
      if (raw[key] === undefined || raw[key] === null || raw[key] === "" || k === key) {
        if (v !== null && v !== undefined) raw[key] = v as unknown;
      }
    }
    const spec = rowToSpec(raw, fps, out.warnings, label);
    if (typeof spec === "string") out.skipped.push({ row: i + 1, reason: spec });
    else out.markers.push(spec);
  });
  return out;
}

// ---- YouTube chapters --------------------------------------------------------------------------

export interface YoutubeChapter {
  time: number;
  timestamp: string;
  title: string;
}

export interface YoutubeChapterOptions {
  /** Add a chapter at 0:00 when no marker sits in the first second. Default true (YouTube requires it). */
  ensureZeroStart?: boolean;
  /** Title of that added chapter. Default "Intro". */
  introTitle?: string;
}

export interface YoutubeChapters {
  text: string;
  chapters: YoutubeChapter[];
  /** Reasons YouTube may not turn the list into chapters. */
  warnings: string[];
  intro_added: boolean;
}

/**
 * Build a YouTube chapter list ("0:00 Title" lines) from markers. Titles come from the marker
 * name, else the first line of its comment, else "Chapter N". Two markers within the same second
 * keep only the first.
 */
export function buildYoutubeChapters(markers: MarkerRecord[], opts: YoutubeChapterOptions = {}): YoutubeChapters {
  const ensureZero = opts.ensureZeroStart !== false;
  const sorted = [...markers].filter((m) => Number.isFinite(m.time) && m.time >= 0).sort((a, b) => a.time - b.time);
  const warnings: string[] = [];
  const entries: { time: number; title: string }[] = [];
  let dropped = 0;
  for (const m of sorted) {
    const second = Math.floor(m.time + 1e-6);
    if (entries.length && Math.floor(entries[entries.length - 1].time + 1e-6) === second) {
      dropped++;
      continue;
    }
    const fromComment = (m.comment || "").split(/\r?\n/)[0].trim();
    const title = (m.name || "").replace(/\s+/g, " ").trim() || fromComment;
    entries.push({ time: m.time, title });
  }
  let introAdded = false;
  if (ensureZero && entries.length && Math.floor(entries[0].time + 1e-6) > 0) {
    entries.unshift({ time: 0, title: (opts.introTitle ?? "Intro").trim() || "Intro" });
    introAdded = true;
  }
  const forceHours = entries.length > 0 && entries[entries.length - 1].time >= 3600;
  const chapters: YoutubeChapter[] = entries.map((e, i) => ({
    time: e.time,
    timestamp: formatYoutubeTimestamp(e.time, forceHours),
    title: e.title || `Chapter ${i + 1}`,
  }));
  if (dropped) warnings.push(`${dropped} marker(s) share a second with an earlier marker and were left out.`);
  if (chapters.length === 0) warnings.push("There are no markers to turn into chapters.");
  else {
    if (Math.floor(chapters[0].time + 1e-6) !== 0) warnings.push("YouTube requires the first chapter to start at 0:00.");
    if (chapters.length < 3) warnings.push(`YouTube requires at least 3 chapters; this list has ${chapters.length}.`);
    for (let i = 1; i < chapters.length; i++) {
      if (Math.floor(chapters[i].time) - Math.floor(chapters[i - 1].time) < 10) {
        warnings.push(`YouTube requires every chapter to be at least 10 s long; "${chapters[i - 1].title}" at ${chapters[i - 1].timestamp} is shorter.`);
        break;
      }
    }
  }
  return { text: chapters.map((c) => `${c.timestamp} ${c.title}`).join("\n"), chapters, warnings, intro_added: introAdded };
}

// ---- files -------------------------------------------------------------------------------------

/** Decode a text file: UTF-8 (with or without BOM), or UTF-16 LE/BE with a BOM (Premiere Pro's CSV export). */
export function decodeText(buf: Uint8Array): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder("utf-16le").decode(buf.subarray(2));
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder("utf-16be").decode(buf.subarray(2));
  return new TextDecoder("utf-8").decode(buf).replace(/^\uFEFF/, "");
}

/** The format to use for a marker file: the explicit one, else by extension (.csv/.tsv, .json, .txt = youtube). */
export function detectMarkerFormat(filePath: string, explicit?: string): MarkerFileFormat | null {
  if (explicit) return (MARKER_FILE_FORMATS as readonly string[]).includes(explicit) ? (explicit as MarkerFileFormat) : null;
  const ext = (/\.([^.\\/]+)$/.exec(filePath)?.[1] ?? "").toLowerCase();
  if (ext === "csv" || ext === "tsv") return "csv";
  if (ext === "json") return "json";
  if (ext === "txt") return "youtube";
  return null;
}

/**
 * Parse a YouTube-style chapter list ("0:00 Title" per line; also "[0:00] Title", "0:00 - Title")
 * into markers. Lines that do not start with a timestamp are skipped.
 */
export function parseYoutubeChapters(text: string): ParsedMarkers {
  const out: ParsedMarkers = { markers: [], skipped: [], warnings: [] };
  text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .forEach((line, i) => {
      if (line.trim() === "") return;
      const m = /^\s*[[(]?(\d{1,3}(?::\d{2}){1,2})[\])]?\s*[-–—:|]?\s*(.*)$/.exec(line);
      const time = m ? parseTime(m[1]) : null;
      if (!m || time === null) {
        out.skipped.push({ row: i + 1, reason: "does not start with a timestamp" });
        return;
      }
      const spec: MarkerSpec = { time, type: "chapter" };
      if (m[2].trim() !== "") spec.name = m[2].trim();
      out.markers.push(spec);
    });
  return out;
}
