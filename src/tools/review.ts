import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { BridgeError } from "../bridge/client.js";
import {
  AUDIT_CHECKS,
  auditSequence,
  editStatistics,
  MEDIA_LIST_COLUMNS,
  mediaList,
  projectReport,
  reportHtml,
  reportMarkdown,
  summarizeIssues,
  toCsv,
  type ProjectRead,
  type RvSequence,
} from "../lib/review-analysis.js";
import { checkSpec, DELIVERY_SPECS, DELIVERY_TARGETS, fieldOrderName, type DeliverySpec } from "../lib/review-specs.js";
import { tool, type ToolContext, type ToolDef } from "../registry.js";
import { seqRef } from "../schemas.js";

/**
 * Group "review": read-only checks and reports run before handing work on. One host call per
 * sequence/project collects raw data (host/82_review.jsx); all analysis is in src/lib/review-*.ts.
 * Nothing here changes the project. Tools that write a report file write only to the given path
 * and never replace an existing file unless overwrite is true.
 */

const pickSeq = (a: { sequence_id?: string; sequence_name?: string }) => ({ sequence_id: a.sequence_id, sequence_name: a.sequence_name });

async function readSequence(ctx: ToolContext, a: { sequence_id?: string; sequence_name?: string }, opts: Record<string, unknown> = {}): Promise<RvSequence> {
  return ctx.host<RvSequence>("review_read_sequence", { ...pickSeq(a), ...opts }, { timeoutMs: 120000 });
}

function bad(message: string): never {
  throw new BridgeError("BAD_ARGS", message);
}

/** Write a report file: absolute path, never overwrite unless asked. Returns path and bytes. */
function writeReport(filePath: string, text: string, overwrite?: boolean): { file_path: string; bytes: number } {
  if (!path.isAbsolute(filePath)) bad("file_path must be an absolute path.");
  const file = path.resolve(filePath);
  if (fs.existsSync(file) && !overwrite) throw new BridgeError("FILE_EXISTS", `The file already exists: ${file}`, "Pass overwrite=true to replace it, or choose another file_path.");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  return { file_path: file, bytes: fs.statSync(file).size };
}

const filePathArg = z.string().min(1).optional();
const overwriteArg = z.boolean().optional().describe("Replace file_path if it already exists. Default false (the call fails with FILE_EXISTS).");

const customSpec = z
  .object({
    width: z.number().int().positive().optional().describe("Frame width in pixels."),
    height: z.number().int().positive().optional().describe("Frame height in pixels."),
    fps: z.union([z.number().positive(), z.array(z.number().positive()).min(1)]).optional().describe("Accepted frame rate(s), frames per second (29.97 matches 30000/1001)."),
    pixel_aspect_ratio: z.number().positive().optional().describe("Pixel aspect ratio as a number (1 = square pixels)."),
    field_order: z.enum(["progressive", "upper_first", "lower_first"]).optional().describe("Required field order."),
    audio_sample_rate: z.union([z.number().int().positive(), z.array(z.number().int().positive()).min(1)]).optional().describe("Accepted audio sample rate(s) in Hz."),
    audio_channels: z.union([z.number().int().positive(), z.array(z.number().int().positive()).min(1)]).optional().describe("Accepted audio channel count(s)."),
    min_duration: z.number().min(0).optional().describe("Shortest allowed sequence duration, in seconds."),
    max_duration: z.number().positive().optional().describe("Longest allowed sequence duration, in seconds."),
  })
  .describe("Your own spec; any field left out is not checked. Overrides the same fields of target when both are given.");

const arr = <T>(v: T | T[] | undefined): T[] | undefined => (v === undefined ? undefined : Array.isArray(v) ? v : [v]);

export const tools: ToolDef[] = [
  tool({
    name: "audit_sequence",
    group: "review",
    title: "Audit a sequence for problems",
    description:
      "One read-only pass that finds problems in a sequence before hand-off: gaps between clips on a track (warning when nothing on another video track covers it, i.e. black in the program; info otherwise and on audio), " +
      "overlapping clips on one track, flash frames (video clips of at most flash_frame_max_frames frames), disabled clips, clips whose media is offline, clips running past the end of their media, empty tracks, " +
      "video clips whose source has audio but no audio clip of it plays with them (audio_missing), linked or overlapping audio of the same source that is out of sync (start offset in seconds and frames), and markers with no name. " +
      "Returns issues sorted by time (track-less issues last), each with type, severity (error/warning/info), time/end in seconds, track (V1/A1 ...), clip_id, message and suggested_fix (the name of the tool that fixes it), plus a summary by type and severity. " +
      "Use checks to run only some checks. Never changes the project.",
    input: {
      ...seqRef,
      checks: z.array(z.enum(AUDIT_CHECKS)).optional().describe(`Checks to run. Default all: ${AUDIT_CHECKS.join(", ")}.`),
      min_gap_seconds: z.number().min(0).optional().describe("Shortest gap reported, in seconds. Default: one frame (half a frame is always the minimum)."),
      flash_frame_max_frames: z.number().int().min(1).max(30).optional().describe("A video clip this many frames long or shorter is a flash frame. Default 2."),
      sync_tolerance_frames: z.number().int().min(0).max(30).optional().describe("Sync offsets up to this many frames are accepted. Default 0 (any whole-frame offset is reported)."),
      max_issues: z.number().int().min(1).max(10000).optional().describe("Return at most this many issues (the summary still counts all). Default 500."),
    },
    annotations: { readOnly: true },
    timeoutMs: 120000,
    handler: async (args, ctx) => {
      const seq = await readSequence(ctx, args, { markers: !args.checks || args.checks.includes("unnamed_markers") });
      const issues = auditSequence(seq, args);
      const max = args.max_issues ?? 500;
      return {
        sequence_id: seq.sequence_id,
        name: seq.name,
        duration: seq.duration,
        fps: seq.fps,
        checks: args.checks?.length ? args.checks : AUDIT_CHECKS,
        summary: summarizeIssues(issues),
        clean: issues.length === 0,
        truncated: issues.length > max,
        issues: issues.slice(0, max),
      };
    },
  }),

  tool({
    name: "check_delivery_spec",
    group: "review",
    title: "Check a sequence against a delivery spec",
    description:
      "Compare a sequence's settings (frame size, fps, pixel aspect ratio, field order, audio sample rate and channel count, duration limits) with a named delivery target or your own spec. " +
      `Targets: ${DELIVERY_TARGETS.join(", ")} (call with list_targets=true to see their values). ` +
      "Returns pass (all fields pass), one entry per checked field with expected, actual and pass, and the spec used. Read-only; fix failures with set_sequence_settings.",
    input: {
      ...seqRef,
      target: z.enum(DELIVERY_TARGETS).optional().describe("Named delivery target."),
      custom: customSpec.optional(),
      list_targets: z.boolean().optional().describe("Only return the table of named targets; no sequence is read. Default false."),
    },
    annotations: { readOnly: true },
    handler: async (args, ctx) => {
      if (args.list_targets) return { targets: DELIVERY_SPECS };
      if (!args.target && !args.custom) bad("Pass target (one of " + DELIVERY_TARGETS.join(", ") + ") or custom.");
      const spec: DeliverySpec = { ...(args.target ? DELIVERY_SPECS[args.target] : { label: "custom" }) };
      if (args.custom) {
        const c = args.custom;
        if (args.target) spec.label += " + custom";
        if (c.width !== undefined) spec.width = c.width;
        if (c.height !== undefined) spec.height = c.height;
        if (c.fps !== undefined) spec.fps = arr(c.fps);
        if (c.pixel_aspect_ratio !== undefined) spec.pixel_aspect_ratio = c.pixel_aspect_ratio;
        if (c.field_order !== undefined) spec.field_order = c.field_order;
        if (c.audio_sample_rate !== undefined) spec.audio_sample_rate = arr(c.audio_sample_rate);
        if (c.audio_channels !== undefined) spec.audio_channels = arr(c.audio_channels);
        if (c.min_duration !== undefined) spec.min_duration = c.min_duration;
        if (c.max_duration !== undefined) spec.max_duration = c.max_duration;
      }
      const seq = await readSequence(ctx, args, { clips: false, markers: false });
      const s = seq.settings;
      const res = checkSpec({ ...s, duration: seq.duration ?? 0 }, spec);
      return {
        sequence_id: seq.sequence_id,
        name: seq.name,
        target: args.target ?? "custom",
        pass: res.pass,
        failed: res.checks.filter((c) => !c.pass).map((c) => c.field),
        checks: res.checks,
        spec,
        sequence_settings: { ...s, field_order: fieldOrderName(s.field_type_id), duration: seq.duration },
      };
    },
  }),

  tool({
    name: "get_project_report",
    group: "review",
    title: "Project report",
    description:
      "A structured summary of the whole project: totals, items by kind and media type, bins with item counts, every sequence (duration in seconds, frame size, fps, track and clip counts), offline items, " +
      "items not used by any sequence, and the total duration of the video/audio media (stills excluded; an item's own in/out counts when set). " +
      'Optionally writes it as a Markdown (.md) or HTML (.html) file to file_path (format by extension or format). Returns the report (and file_path, bytes when written). Never changes the project.',
    input: {
      file_path: filePathArg.describe("Write the report to this file. Absolute path; .md or .html. Omit to only return the data."),
      format: z.enum(["markdown", "html"]).optional().describe("File format. Default: by extension (.html/.htm = html, otherwise markdown)."),
      overwrite: overwriteArg,
      max_listed: z.number().int().min(0).max(100000).optional().describe("List at most this many unused and offline items in the returned data (the file lists them all). Default 200."),
    },
    annotations: { readOnly: true },
    timeoutMs: 180000,
    handler: async (args, ctx) => {
      const p = await ctx.host<ProjectRead>("review_read_project", {}, { timeoutMs: 180000 });
      const rep = projectReport(p);
      let written: { file_path: string; bytes: number; format: string } | undefined;
      if (args.file_path) {
        const format = args.format ?? (/\.html?$/i.test(args.file_path) ? "html" : "markdown");
        written = { ...writeReport(args.file_path, format === "html" ? reportHtml(rep) : reportMarkdown(rep), args.overwrite), format };
      }
      const max = args.max_listed ?? 200;
      return {
        ...rep,
        offline_items: rep.offline_items.slice(0, max),
        unused_items: rep.unused_items.slice(0, max),
        lists_truncated: rep.offline_items.length > max || rep.unused_items.length > max,
        ...(written ? { written } : {}),
      };
    },
  }),

  tool({
    name: "get_sequence_media_list",
    group: "review",
    title: "Sequence media list (EDL-like)",
    description:
      "Every clip of a sequence in timeline order as an EDL-like list: event number, track (V1/A1 ...), clip and source names, media path, source in/out and timeline in/out (seconds), duration, speed, disabled and offline flags. " +
      "Also returns the distinct sources with their use count. Optionally writes the list as CSV (file_path). Read-only.",
    input: {
      ...seqRef,
      track_type: z.enum(["video", "audio"]).optional().describe("Only clips of this track type. Default both."),
      include_disabled: z.boolean().optional().describe("Include disabled clips. Default true."),
      file_path: filePathArg.describe("Write the list as CSV to this file. Absolute path."),
      overwrite: overwriteArg,
    },
    annotations: { readOnly: true },
    timeoutMs: 120000,
    handler: async (args, ctx) => {
      const seq = await readSequence(ctx, args, { links: false, markers: false });
      const rows = mediaList(seq, { track_type: args.track_type, include_disabled: args.include_disabled });
      const sources = new Map<string, { item_id: string | null; source_name: string | null; media_path: string | null; uses: number; offline: boolean }>();
      for (const row of rows) {
        const key = row.item_id ?? `clip:${row.clip_id}`;
        const e = sources.get(key) ?? { item_id: row.item_id, source_name: row.source_name, media_path: row.media_path, uses: 0, offline: row.offline };
        e.uses++;
        sources.set(key, e);
      }
      const out: Record<string, unknown> = { sequence_id: seq.sequence_id, name: seq.name, count: rows.length, source_count: sources.size, sources: [...sources.values()], events: rows };
      if (args.file_path) out.written = writeReport(args.file_path, toCsv(rows as unknown as Array<Record<string, unknown>>, MEDIA_LIST_COLUMNS), args.overwrite);
      return out;
    },
  }),

  tool({
    name: "get_edit_statistics",
    group: "review",
    title: "Edit statistics",
    description:
      "Editing statistics of a sequence, measured on the program picture (the top-most enabled video clip at each moment): shot count, cut count (shot-to-shot edits), gaps (black), average and median shot length, " +
      "shortest and longest shot (seconds, with clip id), shots per minute, per-track usage (clips, seconds covered, coverage % of the sequence duration) and the most-used sources by screen time. Read-only.",
    input: {
      ...seqRef,
      top_sources: z.number().int().min(1).max(500).optional().describe("How many most-used sources to list. Default 10."),
    },
    annotations: { readOnly: true },
    timeoutMs: 120000,
    handler: async (args, ctx) => {
      const seq = await readSequence(ctx, args, { links: false, markers: false });
      return editStatistics(seq, { top_sources: args.top_sources });
    },
  }),

  tool({
    name: "check_project_media",
    group: "review",
    title: "Check project media files on disk",
    description:
      "Check, on the server's file system, that the media file of every project item exists: returns per item the media path, whether it exists, its size in bytes and Premiere's offline flag, " +
      "plus the list of missing files, total bytes and counts. Items without a media file (bins, sequences, synthetic media) are skipped. Read-only; relink with replace_clip_media or Premiere's Link Media.",
    input: {
      only_problems: z.boolean().optional().describe("Return only items whose file is missing or that Premiere reports offline. Default false."),
      max_items: z.number().int().min(1).max(100000).optional().describe("Return at most this many item entries (counts include all). Default 1000."),
    },
    annotations: { readOnly: true },
    timeoutMs: 180000,
    handler: async (args, ctx) => {
      const p = await ctx.host<ProjectRead>("review_read_project", {}, { timeoutMs: 180000 });
      const entries = [];
      let bytes = 0;
      const seenPaths = new Set<string>();
      for (const it of p.items) {
        if (it.kind === "bin" || it.kind === "sequence" || !it.media_path) continue;
        let exists: boolean;
        let size: number | null = null;
        try {
          const st = fs.statSync(it.media_path);
          exists = st.isFile() || st.isDirectory();
          size = st.isFile() ? st.size : null;
        } catch {
          exists = false;
        }
        const key = path.resolve(it.media_path).toLowerCase();
        if (exists && size !== null && !seenPaths.has(key)) bytes += size;
        seenPaths.add(key);
        entries.push({ item_id: it.item_id, name: it.name, path: it.path, media_path: it.media_path, exists, size_bytes: size, offline: !!it.offline });
      }
      const missing = entries.filter((e) => !e.exists);
      const offlineOnly = entries.filter((e) => e.exists && e.offline);
      const listed = args.only_problems ? entries.filter((e) => !e.exists || e.offline) : entries;
      const max = args.max_items ?? 1000;
      return {
        checked: entries.length,
        existing: entries.length - missing.length,
        missing_count: missing.length,
        offline_but_present_count: offlineOnly.length,
        total_bytes: bytes,
        all_present: missing.length === 0,
        missing: missing.map((m) => ({ item_id: m.item_id, name: m.name, path: m.path, media_path: m.media_path })),
        truncated: listed.length > max,
        items: listed.slice(0, max),
      };
    },
  }),
];
