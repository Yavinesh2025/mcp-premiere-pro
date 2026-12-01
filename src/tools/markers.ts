import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { BridgeError } from "../bridge/client.js";
import {
  buildYoutubeChapters,
  decodeText,
  detectMarkerFormat,
  MARKER_COLORS,
  MARKER_FILE_FORMATS,
  MARKER_TYPES,
  MarkerFormatError,
  markersToCsv,
  markersToJson,
  parseMarkersCsv,
  parseMarkersJson,
  parseYoutubeChapters,
  type MarkerRecord,
  type ParsedMarkers,
} from "../lib/markers-format.js";
import { tool, type ToolContext, type ToolDef } from "../registry.js";
import { seqRef, trackType } from "../schemas.js";

/**
 * Group "markers": markers on a sequence's timeline (not markers on source clips: those are in
 * group "footage"). Marker times are seconds from the start of the timeline.
 */

const MAX_BATCH = 2000;

const COLOR_HELP = "0 green, 1 red, 2 purple, 3 orange, 4 yellow, 5 white, 6 blue, 7 cyan";

const markerColor = (what: string) => z.union([z.number().int().min(0).max(7), z.enum(MARKER_COLORS)]).describe(`${what} Colour index or name: ${COLOR_HELP}.`);

const markerType = (what: string) => z.enum(MARKER_TYPES).describe(`${what} One of "comment", "chapter", "segmentation", "web_link".`);

/** One marker of the resolved sequence. */
const markerRef = {
  marker_id: z.string().optional().describe("Stable marker id (from list_markers, add_marker ...). Preferred."),
  marker_index: z.number().int().min(0).optional().describe("0-based position of the marker in time order; used when marker_id is not given. Shifts when markers are added, moved or deleted."),
};

/** Narrow a set of markers. Every given condition must hold. */
const markerFilter = {
  type: markerType("Only markers of this type.").optional(),
  color: markerColor("Only markers of this colour.").optional(),
  from_time: z.number().optional().describe("Only markers that start at or after this sequence time, in seconds."),
  to_time: z.number().optional().describe("Only markers that start at or before this sequence time, in seconds."),
  text: z.string().optional().describe("Only markers whose name or comment contains this text (plain substring, case-insensitive)."),
};

const linkArgs = {
  url: z.string().min(1).optional().describe('Link address of a web_link marker. Required when type is "web_link" (unless the marker already is one); only web_link markers use it.'),
  frame_target: z.string().optional().describe('Frame target of a web_link marker, e.g. "_blank". Default empty.'),
};

/** What add_marker accepts for one marker; add_markers takes an array of these. */
const markerFields = {
  name: z.string().optional().describe("Marker name. Default empty."),
  comment: z.string().optional().describe("Marker comment (the Comments field of the marker dialog). Default empty."),
  duration: z.number().min(0).optional().describe("Length of the marker span, in seconds. Default 0 (a point marker)."),
  color: markerColor("Marker colour.").optional(),
  type: markerType('Marker type. Default "comment".').optional(),
  ...linkArgs,
};

const activate = z.boolean().optional().describe("Also make the sequence the active one in the timeline. Default false: the sequence's playhead moves but the active sequence does not change.");

const youtubeOptions = {
  ensure_zero_start: z.boolean().optional().describe("Add a chapter at 0:00 when no marker starts in the first second (YouTube ignores lists that do not start at 0:00). Default true."),
  intro_title: z.string().optional().describe('Title of that added 0:00 chapter. Default "Intro".'),
};

function bad(message: string, details?: unknown): never {
  throw new BridgeError("BAD_ARGS", message, undefined, details);
}

function pickSeq(args: { sequence_id?: string; sequence_name?: string }) {
  return { sequence_id: args.sequence_id, sequence_name: args.sequence_name };
}

function pickFilter(args: { type?: string; color?: string | number; from_time?: number; to_time?: number; text?: string }) {
  return { type: args.type, color: args.color, from_time: args.from_time, to_time: args.to_time, text: args.text };
}

interface MarkerListing {
  sequence_id: string;
  sequence_name: string;
  fps: number;
  sequence_duration: number;
  total: number;
  matched: number;
  markers: MarkerRecord[];
}

async function listMarkers(ctx: ToolContext, args: Record<string, unknown>): Promise<MarkerListing> {
  return ctx.host<MarkerListing>("list_markers", args);
}

export const tools: ToolDef[] = [
  // ---- add -----------------------------------------------------------------------------------
  tool({
    name: "add_marker",
    group: "markers",
    title: "Add sequence marker",
    description:
      "Add one marker to a sequence's timeline, at a time in seconds or at the playhead when time is omitted. Optionally set its name, comment, duration (a span marker), colour and type. " +
      "Returns the new marker: marker_id, index, name, comment, time, end, duration, timecode, type, color_index, color. " +
      "Use add_markers for several markers in one call, and add_item_marker for a marker on a source clip (project item).",
    input: {
      ...seqRef,
      time: z.number().min(0).optional().describe("Marker position in sequence time, in seconds from the start of the timeline. Omit to use the playhead position."),
      ...markerFields,
      snap_to_frame: z.boolean().optional().describe("Round the time to the nearest frame of the sequence. Default false (the time is used as given)."),
    },
    annotations: { readOnly: false },
  }),
  tool({
    name: "add_markers",
    group: "markers",
    title: "Add several sequence markers",
    description:
      `Add up to ${MAX_BATCH} markers to a sequence in one call. Every entry is validated before anything is created, so a bad entry adds nothing. ` +
      "Returns added, total (markers now in the sequence) and the new markers in time order with their ids. Use import_markers to create markers from a CSV, JSON or chapter-list file, add_markers_at_interval or add_markers_at_clip_starts for generated positions.",
    input: {
      ...seqRef,
      markers: z
        .array(z.object({ time: z.number().min(0).describe("Marker position in sequence time, in seconds from the start of the timeline."), ...markerFields }))
        .min(1)
        .max(MAX_BATCH)
        .describe("The markers to create, each with time and optional name, comment, duration, color, type, url, frame_target (as add_marker)."),
      time_offset: z.number().optional().describe("Seconds added to every marker time (may be negative; no marker may end up before 0). Default 0."),
    },
    annotations: { readOnly: false },
    timeoutMs: 120000,
  }),
  tool({
    name: "add_markers_at_clip_starts",
    group: "markers",
    title: "Add markers at clip starts",
    description:
      "Add one sequence marker at the start of every clip of one track, named name_prefix + the clip name. Useful to turn an edit into chapters or a shot list. " +
      `At most ${MAX_BATCH} markers per call. Returns clips (on the track), added, skipped_existing and the new markers.`,
    input: {
      ...seqRef,
      track_type: trackType.optional().describe('Track type: "video" or "audio". Default "video".'),
      track_index: z.number().int().min(0).optional().describe("0-based track index (0 = V1 or A1). Default 0."),
      name_prefix: z.string().optional().describe('Text put before each clip name, e.g. "Shot: ". Default none.'),
      comment: z.string().optional().describe("Comment given to every new marker. Default empty."),
      span_clips: z.boolean().optional().describe("Give each marker the duration of its clip instead of making point markers. Default false."),
      skip_existing: z.boolean().optional().describe("Do not add a marker where one already starts within half a frame. Default false."),
      color: markerColor("Colour of the new markers.").optional(),
      type: markerType('Type of the new markers. Default "comment".').optional(),
      ...linkArgs,
    },
    annotations: { readOnly: false },
    timeoutMs: 120000,
  }),
  tool({
    name: "add_markers_at_interval",
    group: "markers",
    title: "Add markers at a regular interval",
    description:
      `Add a marker every N seconds over a time range of a sequence (default: from 0 to the end of the sequence; a marker lands on both ends when they fall on the grid). At most ${MAX_BATCH} markers per call. ` +
      'Markers are named name_prefix + a running number ("Marker 1", "Marker 2" ...). Returns added, skipped_existing and the new markers.',
    input: {
      ...seqRef,
      interval: z.number().positive().describe("Distance between markers, in seconds. Must be greater than 0."),
      start: z.number().min(0).optional().describe("Sequence time of the first marker, in seconds. Default 0."),
      end: z.number().min(0).optional().describe("No marker is placed after this sequence time, in seconds. Must not be before start. Default: the end of the sequence."),
      name_prefix: z.string().optional().describe('Text before the running number. Default "Marker ".'),
      start_number: z.number().int().optional().describe("Number of the first marker. Default 1."),
      number_names: z.boolean().optional().describe("Append the running number to name_prefix. Default true; false names every marker exactly name_prefix."),
      comment: z.string().optional().describe("Comment given to every new marker. Default empty."),
      snap_to_frames: z.boolean().optional().describe("Round each time to the nearest frame of the sequence. Default true."),
      skip_existing: z.boolean().optional().describe("Do not add a marker where one already starts within half a frame. Default false."),
      color: markerColor("Colour of the new markers.").optional(),
      type: markerType('Type of the new markers. Default "comment".').optional(),
      ...linkArgs,
    },
    annotations: { readOnly: false },
    timeoutMs: 120000,
  }),

  // ---- read ----------------------------------------------------------------------------------
  tool({
    name: "list_markers",
    group: "markers",
    title: "List sequence markers",
    description:
      "List the markers of a sequence in time order, optionally filtered by type, colour, time range and text. " +
      "Returns total (all markers in the sequence), matched, fps, sequence_duration, playhead and markers: marker_id, index, name, comment, time, end, duration (seconds), timecode, type, color_index, color, plus url and frame_target for web_link markers. " +
      "Use find_markers to search text across all sequences and count_markers for totals only.",
    input: {
      ...seqRef,
      ...markerFilter,
      limit: z.number().int().min(1).max(5000).optional().describe("Maximum markers returned. Default: all matches."),
      offset: z.number().int().min(0).optional().describe("Skip this many matches first (for paging). Default 0."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_marker",
    group: "markers",
    title: "Get one sequence marker",
    description:
      "Return one marker of a sequence by marker_id (or by marker_index, its 0-based position in time order): name, comment, time, end, duration (seconds), timecode, type, color_index, color, and url / frame_target of a web_link marker. Fails with NOT_FOUND for an unknown id or index.",
    input: { ...seqRef, ...markerRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "find_markers",
    group: "markers",
    title: "Search markers by text",
    description:
      "Search marker names and comments for a text, in one sequence or in every sequence of the project (all_sequences=true). " +
      "Returns matched and the matching markers, each with its sequence_id, sequence_name and matched_in (name and/or comment). " +
      "Use list_markers to filter one sequence by type, colour or time range.",
    input: {
      ...seqRef,
      query: z.string().min(1).describe("Text to look for (a plain substring, not a pattern)."),
      search_in: z.enum(["both", "name", "comment"]).optional().describe('Where to look. Default "both".'),
      case_sensitive: z.boolean().optional().describe("Match upper/lower case exactly. Default false."),
      all_sequences: z.boolean().optional().describe("Search every sequence of the project instead of one. Default false."),
      limit: z.number().int().min(1).max(5000).optional().describe("Maximum markers returned. Default 500; matched still counts all."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "count_markers",
    group: "markers",
    title: "Count sequence markers",
    description:
      "Count the markers of a sequence without listing them, optionally filtered by type, colour, time range and text. " +
      "Returns total, matched, by_type, by_color, with_duration (span markers), first_time and last_time in seconds.",
    input: { ...seqRef, ...markerFilter },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_nearest_marker",
    group: "markers",
    title: "Get the marker nearest to a time",
    description:
      "Find the marker closest to a time (default: the playhead) without moving the playhead. direction limits the search to markers at or before / at or after that time. " +
      "Returns found, marker, offset (marker time minus the time, in seconds) and inside_marker (the time lies within the marker's span). " +
      "Use go_to_next_marker / go_to_previous_marker to move the playhead instead.",
    input: {
      ...seqRef,
      time: z.number().optional().describe("Time to measure from, in seconds. Default: the playhead position."),
      direction: z.enum(["nearest", "before", "after"]).optional().describe('"nearest" (default), "before" (at or before the time) or "after" (at or after the time).'),
      ...markerFilter,
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "list_marker_colors",
    group: "markers",
    title: "List marker colours",
    description:
      "Return the eight sequence-marker colours (color_index 0-7 with their names), the marker types and the colour Premiere Pro gives each type by default. Every marker tool accepts the index or the name. Project item colour labels are different: see list_color_labels.",
    input: {},
    annotations: { readOnly: true },
  }),

  // ---- change --------------------------------------------------------------------------------
  tool({
    name: "update_marker",
    group: "markers",
    title: "Update a sequence marker",
    description:
      "Change any of a marker's name, comment, time, duration, colour and type in one call; fields that are not given stay as they are. Changing time moves the marker and keeps its duration. " +
      "Changing the type also sets the colour to that type's default unless color or keep_color is given. Returns the updated marker and changed (the fields that were written).",
    input: {
      ...seqRef,
      ...markerRef,
      name: z.string().optional().describe("New name."),
      comment: z.string().optional().describe("New comment."),
      time: z.number().min(0).optional().describe("New start time in sequence time, in seconds from the start of the timeline."),
      duration: z.number().min(0).optional().describe("New duration, in seconds. 0 makes it a point marker."),
      color: markerColor("New colour.").optional(),
      type: markerType("New type.").optional(),
      ...linkArgs,
      keep_color: z.boolean().optional().describe("When the type changes, keep the marker's current colour. Default false."),
    },
    annotations: { readOnly: false, idempotent: true },
  }),
  tool({
    name: "set_marker_color",
    group: "markers",
    title: "Set marker colour",
    description:
      "Set the colour of one marker (marker_id or marker_index) or of several (marker_ids). Returns changed and the markers with their new colour. See list_marker_colors for the palette.",
    input: {
      ...seqRef,
      ...markerRef,
      marker_ids: z.array(z.string()).min(1).max(MAX_BATCH).optional().describe("Ids of several markers to recolour; when given, marker_id / marker_index are ignored."),
      color: markerColor("The colour to set."),
    },
    annotations: { readOnly: false, idempotent: true },
  }),
  tool({
    name: "set_marker_type",
    group: "markers",
    title: "Set marker type",
    description:
      'Change a marker\'s type to "comment", "chapter", "segmentation" or "web_link" (a web link needs url, and optionally frame_target). ' +
      "When the type changes, the colour is set to the new type's default (comment green, chapter red, segmentation purple, web link orange) unless keep_color is true. Returns the marker and previous_type.",
    input: {
      ...seqRef,
      ...markerRef,
      type: markerType("The type to set."),
      ...linkArgs,
      keep_color: z.boolean().optional().describe("Keep the marker's current colour instead of the new type's default colour. Default false."),
    },
    annotations: { readOnly: false, idempotent: true },
  }),
  tool({
    name: "shift_markers",
    group: "markers",
    title: "Shift markers in time",
    description:
      "Move all markers of a sequence, or only those chosen by marker_ids and/or the filters, by an offset in seconds (negative = earlier). Durations are kept. " +
      "If a marker would land before 0 the call fails and moves nothing, unless clamp_to_zero is true. Returns shifted, clamped_to_zero and the moved markers at their new times. " +
      "Use it after inserting or removing material at the head of a sequence.",
    input: {
      ...seqRef,
      offset: z.number().describe("Seconds to add to each marker's time. Negative moves markers earlier."),
      marker_ids: z.array(z.string()).min(1).max(MAX_BATCH).optional().describe("Only shift these markers (combined with any filters). Omit: all markers that match the filters."),
      ...markerFilter,
      clamp_to_zero: z.boolean().optional().describe("Place markers that would land before the start of the sequence at 0 instead of failing. Default false."),
    },
    annotations: { readOnly: false },
    timeoutMs: 120000,
  }),
  tool({
    name: "copy_markers_to_sequence",
    group: "markers",
    title: "Copy markers to another sequence",
    description:
      "Copy the markers of one sequence (all, or those matching marker_ids / the filters) to another sequence, keeping name, comment, duration, type, colour and link, with an optional time offset. The source is not changed. " +
      "Markers that would land before 0 are skipped and counted. Target and source may be the same sequence only with a non-zero time_offset (duplicates markers). Returns copied, skipped_before_start, cleared_in_target and the new markers of the target.",
    input: {
      ...seqRef,
      target_sequence_id: z.string().optional().describe("Id of the sequence that receives the copies (from list_sequences). Give this or target_sequence_name."),
      target_sequence_name: z.string().optional().describe("Name of the receiving sequence; used when target_sequence_id is not given."),
      time_offset: z.number().optional().describe("Seconds added to every copied marker's time (negative = earlier). Default 0."),
      marker_ids: z.array(z.string()).min(1).max(MAX_BATCH).optional().describe("Only copy these markers (combined with any filters). Omit: all markers that match the filters."),
      ...markerFilter,
      clear_target: z.boolean().optional().describe("Delete every marker of the target sequence first (destructive). Default false."),
    },
    annotations: { readOnly: false, destructive: true },
    timeoutMs: 120000,
  }),

  // ---- delete --------------------------------------------------------------------------------
  tool({
    name: "delete_marker",
    group: "markers",
    title: "Delete a sequence marker",
    description: "Delete one marker of a sequence by marker_id (or marker_index). Returns deleted, remaining and the marker as it was, so it can be recreated with add_marker.",
    input: { ...seqRef, ...markerRef },
    annotations: { destructive: true },
  }),
  tool({
    name: "delete_markers",
    group: "markers",
    title: "Delete several sequence markers",
    description:
      "Delete the markers of a sequence chosen by marker_ids and/or by filters (type, colour, time range, text); at least one of them is required. " +
      "Returns deleted, remaining and deleted_markers (id, name, time). Use delete_all_markers to remove every marker.",
    input: {
      ...seqRef,
      marker_ids: z.array(z.string()).min(1).max(MAX_BATCH).optional().describe("Ids of the markers to delete (combined with any filters)."),
      ...markerFilter,
    },
    annotations: { destructive: true },
    timeoutMs: 120000,
  }),
  tool({
    name: "delete_all_markers",
    group: "markers",
    title: "Delete all sequence markers",
    description: "Delete every marker of a sequence. Returns deleted, remaining (0) and deleted_markers (id, name, time). Export them first with export_markers if they may be needed again.",
    input: { ...seqRef },
    annotations: { destructive: true },
    timeoutMs: 120000,
  }),

  // ---- playhead ------------------------------------------------------------------------------
  tool({
    name: "go_to_marker",
    group: "markers",
    title: "Move the playhead to a marker",
    description:
      "Move the playhead of a sequence to the start of a marker given by marker_id (or marker_index). Use get_nearest_marker to look a marker up without moving. Returns moved, previous_playhead, playhead (seconds) and the marker.",
    input: { ...seqRef, ...markerRef, activate },
    annotations: { readOnly: false, idempotent: true },
  }),
  tool({
    name: "go_to_next_marker",
    group: "markers",
    title: "Move the playhead to the next marker",
    description:
      "Move the playhead to the first marker strictly after its current position (optionally only markers matching the filters). " +
      "When there is none it returns moved=false and leaves the playhead where it is, unless wrap is true. Returns moved, previous_playhead, playhead and the marker.",
    input: {
      ...seqRef,
      ...markerFilter,
      wrap: z.boolean().optional().describe("Jump to the first marker when there is none after the playhead. Default false."),
      activate,
    },
    annotations: { readOnly: false },
  }),
  tool({
    name: "go_to_previous_marker",
    group: "markers",
    title: "Move the playhead to the previous marker",
    description:
      "Move the playhead to the last marker strictly before its current position (optionally only markers matching the filters). " +
      "When there is none it returns moved=false and leaves the playhead where it is, unless wrap is true. Returns moved, previous_playhead, playhead and the marker.",
    input: {
      ...seqRef,
      ...markerFilter,
      wrap: z.boolean().optional().describe("Jump to the last marker when there is none before the playhead. Default false."),
      activate,
    },
    annotations: { readOnly: false },
  }),

  // ---- files and text ------------------------------------------------------------------------
  tool({
    name: "export_markers",
    group: "markers",
    title: "Export markers to a file",
    description:
      'Write the markers of a sequence (optionally filtered) to a file: "csv" (columns name,time,duration,comment,type,color,url,frame_target,timecode; times in seconds), ' +
      '"json" (the full marker list with the sequence it came from) or "youtube" (a chapter list of "0:00 Title" lines). CSV and JSON files can be read back with import_markers. ' +
      "Returns file_path, format, count and bytes. Fails with FILE_EXISTS if the file exists unless overwrite is true.",
    input: {
      ...seqRef,
      file_path: z.string().min(1).describe("File to write. Absolute path; missing folders are created."),
      format: z.enum(MARKER_FILE_FORMATS).optional().describe('"csv", "json" or "youtube". Default: from the extension (.csv, .json, .txt = youtube); BAD_ARGS when it cannot be told.'),
      ...markerFilter,
      ...youtubeOptions,
      overwrite: z.boolean().optional().describe("Replace the file if it already exists. Default false."),
    },
    annotations: { readOnly: false },
    handler: async (args, ctx) => {
      if (!path.isAbsolute(args.file_path)) bad("file_path must be an absolute path.");
      const file = path.resolve(args.file_path);
      const format = detectMarkerFormat(file, args.format);
      if (!format) bad('Cannot tell the format from the file extension. Pass format: "csv", "json" or "youtube".');
      if (fs.existsSync(file) && !args.overwrite) {
        throw new BridgeError("FILE_EXISTS", `The file already exists: ${file}`, "Pass overwrite=true to replace it, or choose another file_path.");
      }
      const listed = await listMarkers(ctx, { ...pickSeq(args), ...pickFilter(args) });
      const out: Record<string, unknown> = { file_path: file, format, sequence_id: listed.sequence_id, sequence_name: listed.sequence_name, count: listed.markers.length };
      let text: string;
      if (format === "csv") {
        text = markersToCsv(listed.markers);
      } else if (format === "json") {
        text = markersToJson(listed.markers, {
          sequence_id: listed.sequence_id,
          sequence_name: listed.sequence_name,
          fps: listed.fps,
          sequence_duration: listed.sequence_duration,
        });
      } else {
        const yt = buildYoutubeChapters(listed.markers, { ensureZeroStart: args.ensure_zero_start, introTitle: args.intro_title });
        text = yt.text + (yt.text ? "\n" : "");
        out.count = yt.chapters.length;
        out.warnings = yt.warnings;
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text, "utf8");
      out.bytes = fs.statSync(file).size;
      return out;
    },
  }),
  tool({
    name: "import_markers",
    group: "markers",
    title: "Import markers from a file",
    description:
      "Create sequence markers from a file. CSV: a header row with a time column (time, start, in or timecode) and any of name, duration, end/out, comment/description, type, color, url, frame_target; " +
      "comma, semicolon or tab separated, including Premiere Pro's own marker export. JSON: an array of marker objects or {markers: [...]} as written by export_markers. " +
      'A .txt chapter list ("0:00 Title" lines) becomes chapter markers. Times are seconds, M:SS, H:MM:SS or HH:MM:SS:FF timecode. ' +
      `At most ${MAX_BATCH} markers per file. Returns imported, the new markers, skipped rows with reasons and warnings. dry_run=true only parses the file.`,
    input: {
      ...seqRef,
      file_path: z.string().min(1).describe("File to read. Absolute path."),
      format: z.enum(MARKER_FILE_FORMATS).optional().describe('"csv", "json" or "youtube". Default: from the extension (.csv/.tsv, .json, .txt = youtube chapter list).'),
      time_offset: z.number().optional().describe("Seconds added to every imported marker time (negative = earlier). Default 0."),
      dry_run: z.boolean().optional().describe("Parse the file and return what would be created without adding markers. Default false."),
    },
    annotations: { readOnly: false },
    timeoutMs: 120000,
    handler: async (args, ctx) => {
      if (!path.isAbsolute(args.file_path)) bad("file_path must be an absolute path.");
      const file = path.resolve(args.file_path);
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new BridgeError("FILE_NOT_FOUND", `File not found: ${file}`);
      const format = detectMarkerFormat(file, args.format);
      if (!format) bad('Cannot tell the format from the file extension. Pass format: "csv", "json" or "youtube".');
      // Resolves the sequence (failing early if it does not exist) and gives the frame rate for timecodes.
      const info = await listMarkers(ctx, { ...pickSeq(args), limit: 0 });
      const text = decodeText(fs.readFileSync(file));
      let parsed: ParsedMarkers;
      try {
        if (format === "csv") parsed = parseMarkersCsv(text, info.fps);
        else if (format === "json") parsed = parseMarkersJson(text, info.fps);
        else parsed = parseYoutubeChapters(text);
      } catch (err) {
        if (err instanceof MarkerFormatError) bad(err.message);
        throw err;
      }
      if (parsed.markers.length === 0) bad("The file contains no usable markers.", { skipped: parsed.skipped.slice(0, 50) });
      if (parsed.markers.length > MAX_BATCH) bad(`The file holds ${parsed.markers.length} markers; the limit per call is ${MAX_BATCH}.`);
      const base = {
        file_path: file,
        format,
        sequence_id: info.sequence_id,
        sequence_name: info.sequence_name,
        parsed: parsed.markers.length,
        skipped: parsed.skipped,
        warnings: parsed.warnings,
      };
      if (args.dry_run) return { ...base, dry_run: true, imported: 0, markers: parsed.markers };
      const added = await ctx.host<{ added: number; total: number; markers: MarkerRecord[] }>(
        "add_markers",
        { sequence_id: info.sequence_id, markers: parsed.markers, time_offset: args.time_offset },
        { timeoutMs: 120000 },
      );
      return { ...base, dry_run: false, imported: added.added, total: added.total, markers: added.markers };
    },
  }),
  tool({
    name: "markers_to_youtube_chapters",
    group: "markers",
    title: "Markers as YouTube chapters",
    description:
      'Return the markers of a sequence as a YouTube chapter list: text with one "0:00 Title" line per marker (H:MM:SS for sequences of an hour or more), ready to paste into a video description. ' +
      'Titles come from the marker name, else the first comment line. Filter by type (e.g. "chapter") or colour to use only some markers. ' +
      "Returns text, chapters (time, timestamp, title), intro_added and warnings about YouTube's rules (start at 0:00, at least 3 chapters, 10 s minimum). Use export_markers with format \"youtube\" to write the list to a file.",
    input: { ...seqRef, ...markerFilter, ...youtubeOptions },
    annotations: { readOnly: true },
    handler: async (args, ctx) => {
      const listed = await listMarkers(ctx, { ...pickSeq(args), ...pickFilter(args) });
      const yt = buildYoutubeChapters(listed.markers, { ensureZeroStart: args.ensure_zero_start, introTitle: args.intro_title });
      return {
        sequence_id: listed.sequence_id,
        sequence_name: listed.sequence_name,
        markers_used: listed.markers.length,
        count: yt.chapters.length,
        text: yt.text,
        chapters: yt.chapters,
        intro_added: yt.intro_added,
        warnings: yt.warnings,
      };
    },
  }),
];
