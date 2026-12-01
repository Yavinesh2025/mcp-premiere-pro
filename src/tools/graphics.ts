import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { BridgeError } from "../bridge/client.js";
import {
  buildSrt,
  CaptionFormatError,
  checkReadability,
  parseSrt,
  READABILITY_DEFAULTS,
  segmentsFromMarkers,
  shiftSegments,
  validateSegments,
  type CaptionSegment,
} from "../lib/graphics-captions.js";
import { defaultMogrtFolders, MogrtError, readMogrt, walkMogrts } from "../lib/graphics-mogrt.js";
import { captionTracksFromProjectXml, decodeProjectFile, type ProjectCaptionTrack } from "../lib/graphics-prproj.js";
import { tool, type ToolContext, type ToolDef } from "../registry.js";
import { binRef, clipRef, itemRef, seqRef } from "../schemas.js";

/**
 * Group "graphics": Motion Graphics Templates (.mogrt) on the timeline, text through templates,
 * caption tracks, and SRT caption files. Times are seconds.
 */

const MOGRT_TIMEOUT = 120000;

function bad(message: string, details?: unknown): never {
  throw new BridgeError("BAD_ARGS", message, undefined, details);
}

function absFile(p: string, what = "file_path"): string {
  if (!path.isAbsolute(p)) bad(`${what} must be an absolute path.`);
  return path.resolve(p);
}

function requireFile(p: string): string {
  const file = absFile(p);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new BridgeError("FILE_NOT_FOUND", `File not found: ${file}`);
  return file;
}

function decode(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
  return buf.toString("utf8");
}

function readSrtFile(p: string) {
  const file = requireFile(p);
  const parsed = parseSrt(decode(fs.readFileSync(file)));
  return { file, ...parsed };
}

function writeFileSafe(p: string, text: string, overwrite?: boolean): { file_path: string; bytes: number } {
  const file = absFile(p);
  if (fs.existsSync(file) && !overwrite) {
    throw new BridgeError("FILE_EXISTS", `The file already exists: ${file}`, "Pass overwrite=true to replace it, or choose another file_path.");
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  return { file_path: file, bytes: fs.statSync(file).size };
}

function assertValid(segments: CaptionSegment[], allowOverlap?: boolean) {
  const problems = validateSegments(segments, { allowOverlap });
  if (problems.length) bad(`${problems.length} problem(s) in the caption segments: ${problems.slice(0, 5).map((p) => p.message).join("; ")}`, { problems: problems.slice(0, 100) });
}

interface CaptionTracksRead {
  sequence_id: string;
  sequence_name: string;
  tracks: ProjectCaptionTrack[];
}

/**
 * The caption tracks of a sequence. The scripting DOM cannot list them, so the sequence is
 * exported to a temporary project file (Sequence.exportAsProject), parsed and the file deleted.
 */
async function readCaptionTracks(ctx: ToolContext, seq: { sequence_id?: string; sequence_name?: string }): Promise<CaptionTracksRead> {
  const dir = path.join(os.tmpdir(), "mcp-premiere-pro");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `captions-${process.pid}-${crypto.randomBytes(6).toString("hex")}.prproj`);
  try {
    const r = await ctx.host<{ sequence_id: string; name: string }>("graphics_export_sequence_project", { ...seq, output_path: file }, { timeoutMs: MOGRT_TIMEOUT });
    let parsed;
    try {
      parsed = captionTracksFromProjectXml(decodeProjectFile(fs.readFileSync(file)), r.sequence_id);
    } catch (err) {
      throw new BridgeError("FAILED", `Could not read the caption tracks from the exported sequence: ${(err as Error).message}`);
    }
    return { sequence_id: r.sequence_id, sequence_name: r.name, tracks: parsed.tracks };
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/** Create a caption track with a host call and confirm it by reading the tracks before and after. */
async function createCaptionTrackVerified(ctx: ToolContext, hostFn: string, args: Record<string, unknown>) {
  const seq = { sequence_id: args.sequence_id as string | undefined, sequence_name: args.sequence_name as string | undefined };
  const before = await readCaptionTracks(ctx, seq);
  const created = await ctx.host<Record<string, unknown>>(hostFn, { ...args, sequence_id: before.sequence_id, sequence_name: undefined }, { timeoutMs: MOGRT_TIMEOUT });
  const after = await readCaptionTracks(ctx, { sequence_id: before.sequence_id });
  if (after.tracks.length !== before.tracks.length + 1) {
    throw new BridgeError("FAILED", `Premiere reported success but the sequence has ${after.tracks.length} caption track(s), as before (${before.tracks.length}).`, undefined, created);
  }
  // The new track is the one whose captions no earlier track had.
  const seen = before.tracks.map((t) => JSON.stringify(t.captions));
  const fresh = after.tracks.find((t) => {
    const i = seen.indexOf(JSON.stringify(t.captions));
    if (i >= 0) {
      seen.splice(i, 1);
      return false;
    }
    return true;
  });
  return { ...created, caption_track_created: true, caption_tracks: after.tracks.length, track: fresh ?? after.tracks[after.tracks.length - 1] };
}

const segmentSchema = z.object({
  start: z.number().min(0).describe("Start time, in seconds from the start of the file (or sequence)."),
  end: z.number().min(0).describe("End time, in seconds; must be after start."),
  text: z.string().describe('Caption text. Use "\\n" for a line break.'),
});

const readabilityOptions = {
  max_cps: z.number().positive().optional().describe(`Maximum reading speed, characters per second (spaces count, line breaks do not). Default ${READABILITY_DEFAULTS.max_cps}.`),
  max_line_length: z.number().int().positive().optional().describe(`Maximum characters on one line. Default ${READABILITY_DEFAULTS.max_line_length}.`),
  max_lines: z.number().int().positive().optional().describe(`Maximum lines per caption. Default ${READABILITY_DEFAULTS.max_lines}.`),
  min_duration: z.number().min(0).optional().describe(`Minimum time on screen, in seconds. Default ${READABILITY_DEFAULTS.min_duration}.`),
  max_duration: z.number().positive().optional().describe(`Maximum time on screen, in seconds. Default ${READABILITY_DEFAULTS.max_duration}.`),
  min_gap: z.number().min(0).optional().describe(`Minimum gap between two captions that are not back to back, in seconds. Default ${READABILITY_DEFAULTS.min_gap}.`),
};

const mogrtParamRef = {
  param_name: z.string().optional().describe("Parameter name as listed by list_mogrt_parameters (case-insensitive). Give this or param_index."),
  param_index: z.number().int().min(0).optional().describe("0-based parameter index from list_mogrt_parameters; used when param_name is not given."),
};

const captionFormat = z
  .enum(["subtitle", "cea608", "cea708", "teletext", "open_ebu", "op42", "op47"])
  .optional()
  .describe('Caption track format: "subtitle" (default; plain subtitles), "cea608", "cea708" (broadcast closed captions), "teletext", "open_ebu" (EBU open subtitles), "op42", "op47".');

export const tools: ToolDef[] = [
  // ---- template files (server side) ---------------------------------------------------------
  tool({
    name: "find_mogrt_files",
    group: "graphics",
    title: "Find Motion Graphics Template files",
    description:
      "Search folders for .mogrt files (Motion Graphics Templates). By default searches Premiere Pro's bundled templates folder (…/Adobe Premiere Pro <version>/Essential Graphics) and the user's Essential Graphics folders " +
      "(%APPDATA%/Adobe/Common/Motion Graphics Templates and …/Essential Graphics; ~/Library/Application Support/Adobe/Common/... on macOS). Reads the disk directly; Premiere is not needed and nothing is opened in it. " +
      "Returns folders_searched (with exists), total and files: file_path, name (file name without extension), folder, bytes; with details=true also the template's title, author_app (\"aefx\" = After Effects template whose text and fields can be set by script; \"ppro\" = Premiere-made, not scriptable), duration and controls (as inspect_mogrt_file). " +
      "Pass a result's file_path to import_mogrt or add_text_title.",
    input: {
      folders: z.array(z.string().min(1)).optional().describe("Absolute folders to search, recursively, instead of the default ones. Omit for the defaults."),
      query: z.string().optional().describe('Only files whose name or relative path contains all these words (case-insensitive), e.g. "lower third". Omit for all files.'),
      details: z.boolean().optional().describe("Also read each template's definition (title, controls, duration). Slower. Default false."),
      limit: z.number().int().min(1).max(5000).optional().describe("Maximum files returned. Default 500."),
    },
    annotations: { readOnly: true },
    handler: async (args) => {
      const limit = args.limit ?? 500;
      const folders = args.folders?.length ? args.folders.map((f) => ({ path: absFile(f, "folders[]"), source: "given" })) : defaultMogrtFolders();
      const words = (args.query || "").toLowerCase().split(/\s+/).filter(Boolean);
      const searched: { path: string; source: string; exists: boolean; found: number }[] = [];
      const files: Record<string, unknown>[] = [];
      let total = 0;
      for (const f of folders) {
        const exists = fs.existsSync(f.path) && fs.statSync(f.path).isDirectory();
        let found = 0;
        if (exists) {
          for (const p of walkMogrts(f.path, 20000)) {
            const rel = path.relative(f.path, p);
            const hay = rel.toLowerCase();
            if (!words.every((w) => hay.includes(w))) continue;
            found++;
            total++;
            if (files.length >= limit) continue;
            const entry: Record<string, unknown> = { file_path: p, name: path.basename(p, path.extname(p)), folder: path.dirname(rel) === "." ? "" : path.dirname(rel), source: f.source, bytes: fs.statSync(p).size };
            if (args.details) {
              try {
                const info = readMogrt(p);
                Object.assign(entry, { title: info.name, author_app: info.author_app, duration: info.duration, width: info.width, height: info.height, controls: info.controls.map((c) => ({ name: c.name, type: c.type })) });
              } catch (err) {
                entry.error = (err as Error).message;
              }
            }
            files.push(entry);
          }
        }
        searched.push({ path: f.path, source: f.source, exists, found });
      }
      return { folders_searched: searched, total, returned: files.length, files };
    },
  }),
  tool({
    name: "inspect_mogrt_file",
    group: "graphics",
    title: "Inspect a .mogrt file",
    description:
      "Read a .mogrt file's definition without placing it: template title, author_app (\"aefx\" = made in After Effects, \"ppro\" = made in Premiere Pro), duration (seconds), frame_rate, width, height, fonts, " +
      "and controls (each editable field with name, type text/checkbox/slider/color/point/group and its default value). Reads the file directly; Premiere is not needed. " +
      "Only After Effects templates can be edited by script after placing (set_mogrt_text, set_mogrt_parameter); Premiere-made ones keep their default text. Use list_mogrt_parameters for a template already on the timeline.",
    input: { file_path: z.string().min(1).describe("The .mogrt file. Absolute path.") },
    annotations: { readOnly: true },
    handler: async (args) => {
      const file = requireFile(args.file_path);
      try {
        return readMogrt(file);
      } catch (err) {
        if (err instanceof MogrtError) bad(err.message);
        throw err;
      }
    },
  }),

  // ---- templates on the timeline ------------------------------------------------------------
  tool({
    name: "import_mogrt",
    group: "graphics",
    title: "Place a Motion Graphics Template",
    description:
      "Place a .mogrt file on a sequence's timeline at a time, on a video track (its audio, if any, goes to audio_track_index). Missing video tracks are added. Templates take a few seconds to load. Optionally sets the clip's duration. " +
      'Returns the new clip (clip_id, track_index, start, end, duration ...), kind ("after_effects" = editable fields, "premiere" = made in Premiere Pro, fields not scriptable), editable, texts and parameters (index, name, type, value). ' +
      "Use add_text_title to place a title and set its text in one call; set_mogrt_text / set_mogrt_parameter to edit an After Effects template afterwards.",
    input: {
      ...seqRef,
      file_path: z.string().min(1).describe("The .mogrt file. Absolute path (see find_mogrt_files)."),
      time: z.number().min(0).optional().describe("Where the clip starts, in seconds of sequence time. Default 0."),
      video_track_index: z.number().int().min(0).optional().describe("0-based video track (0 = V1). Default 1 (V2), so the graphic sits above V1 footage. Missing tracks are added."),
      audio_track_index: z.number().int().min(0).optional().describe("0-based audio track for templates with sound. Default 0."),
      duration: z.number().positive().optional().describe("Trim or extend the clip to this length, in seconds. Default: the template's own length."),
    },
    annotations: { readOnly: false },
    timeoutMs: MOGRT_TIMEOUT,
  }),
  tool({
    name: "list_mogrt_parameters",
    group: "graphics",
    title: "List a template clip's parameters",
    description:
      "List the fields of a Motion Graphics Template clip (what the Essential Graphics panel shows): index, name, type (text, number, boolean, color, point, group), value (text as plain text, colours as \"#rrggbb\" plus rgb), and font / font_size for text. " +
      'For a graphic made in Premiere Pro (kind "premiere", e.g. Basic Title) Premiere exposes no fields: parameters is empty, editable=false and text_layers lists its text layer names. ' +
      "Fails with BAD_ARGS when the clip is not a template (check with is_mogrt_clip). Use the name or index with set_mogrt_parameter or set_mogrt_text.",
    input: { ...seqRef, ...clipRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_mogrt_parameter",
    group: "graphics",
    title: "Set a template clip parameter",
    description:
      "Set one field of an After Effects Motion Graphics Template clip by name or index (see list_mogrt_parameters). value: a number (sliders), true/false (checkboxes), [r, g, b] 0-255 or \"#rrggbb\" (colours), [x, y] (points) or a string. A value of the wrong form fails with BAD_ARGS. " +
      "For a text field a plain string changes only the text and keeps font and style (as set_mogrt_text); raw=true writes the string as the field's whole JSON document. " +
      "Returns before and after, read back from Premiere. Graphics made in Premiere Pro fail with UNSUPPORTED (their fields are not scriptable).",
    input: {
      ...seqRef,
      ...clipRef,
      ...mogrtParamRef,
      value: z.union([z.string(), z.number(), z.boolean(), z.array(z.number())]).describe("The new value (see the description for the form each parameter type takes)."),
      raw: z.boolean().optional().describe("Write a string value exactly as given, even to a text field (its JSON document). Default false."),
    },
    annotations: { readOnly: false, idempotent: true },
  }),
  tool({
    name: "set_mogrt_text",
    group: "graphics",
    title: "Set the text of a template clip",
    description:
      "Change the text of an After Effects Motion Graphics Template clip, keeping its font, size and style: the field's JSON document is read, only its textEditValue is replaced, and it is written back. " +
      'By default the first text field changes; pass param_name or param_index for another (e.g. "Subtitle"). Use "\\n" for a line break. Returns index, name, previous_text and text (read back). ' +
      "Graphics made in Premiere Pro (e.g. the bundled Basic Title) fail with UNSUPPORTED: Premiere does not expose their text to scripting.",
    input: {
      ...seqRef,
      ...clipRef,
      ...mogrtParamRef,
      text: z.string().describe('The new text. Use "\\n" for a line break.'),
    },
    annotations: { readOnly: false, idempotent: true },
  }),
  tool({
    name: "add_text_title",
    group: "graphics",
    title: "Add a text title",
    description:
      "Put a text title on the timeline in one call: places a title template, sets its text (and subtitle), its duration and optionally its position. " +
      'Premiere Pro\'s scripting API cannot create native text layers (Graphics > New Layer > Text), and Premiere-made templates such as Basic Title do not expose their text, so the title is an After Effects template: by default Premiere\'s bundled "[AE] Sports Package/Sports Text Background.mogrt" (Title + Subtitle). ' +
      "Any After Effects template with a text field works as template_path (see find_mogrt_files with details=true). Returns the clip, text and subtitle (read back), text_field, position and template_path. Edit it later with set_mogrt_text.",
    input: {
      ...seqRef,
      text: z.string().min(1).describe('Title text (the template\'s first text field). Use "\\n" for a line break.'),
      subtitle: z.string().optional().describe("Text for the template's second text field, if it has one. Default empty."),
      time: z.number().min(0).optional().describe("Start, in seconds of sequence time. Default 0."),
      duration: z.number().positive().optional().describe("Length of the title, in seconds. Default 5."),
      video_track_index: z.number().int().min(0).optional().describe("0-based video track (0 = V1). Default 1 (V2). Missing tracks are added."),
      position: z
        .tuple([z.number(), z.number()])
        .optional()
        .describe("Motion > Position of the clip, normalised [x, y] (0-1 of the frame): [0.5, 0.5] = unchanged centre, [0.5, 0.8] moves the graphic down. Default: the template's own placement."),
      template_path: z.string().min(1).optional().describe("Another .mogrt made in After Effects (absolute path); its first text field receives text. A Premiere-made template or one without a text field fails with UNSUPPORTED before anything is placed. Default: the bundled Sports Text Background template."),
    },
    annotations: { readOnly: false },
    timeoutMs: MOGRT_TIMEOUT,
    handler: async (args, ctx) => {
      if (args.template_path) {
        // Check the template before placing anything: Premiere-made templates cannot take text.
        const file = requireFile(args.template_path);
        let info;
        try {
          info = readMogrt(file);
        } catch (err) {
          if (err instanceof MogrtError) bad(err.message);
          throw err;
        }
        if (info.author_app === "ppro" || !info.controls.some((c) => c.type === "text")) {
          throw new BridgeError(
            "UNSUPPORTED",
            `"${info.name}" ${info.author_app === "ppro" ? "was made in Premiere Pro, whose templates do not expose their text to scripting" : "has no text field"}. Use a template made in After Effects (author_app "aefx" in find_mogrt_files details).`,
          );
        }
      }
      return ctx.host("add_text_title", args as Record<string, unknown>, { timeoutMs: MOGRT_TIMEOUT });
    },
  }),
  tool({
    name: "is_mogrt_clip",
    group: "graphics",
    title: "Is a clip a template clip",
    description:
      "Tell whether a timeline clip is a Motion Graphics Template or a graphic made in Premiere Pro. Returns is_mogrt, kind (\"after_effects\", \"premiere\" or null), editable, template (clip name), text (its first text) and texts. " +
      "For Premiere-made graphics the texts are the text layer names (source \"layer_name\"), which equal the text unless a layer was renamed.",
    input: { ...seqRef, ...clipRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "list_mogrt_clips",
    group: "graphics",
    title: "List template clips in a sequence",
    description:
      "List every Motion Graphics Template and Premiere graphic clip on the video tracks of a sequence, in track then time order: the clip (clip_id, track_index, start, end ...), kind, editable, template name, text (first text) and texts (every text field). " +
      "Use it to find titles to edit with set_mogrt_text, or to read the on-screen text of an edit. Captions are not graphics clips: use list_caption_tracks for them.",
    input: {
      ...seqRef,
      track_index: z.number().int().min(0).optional().describe("Only this 0-based video track. Default: all video tracks."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "replace_mogrt_text",
    group: "graphics",
    title: "Find and replace text in template clips",
    description:
      "Find and replace text in the text fields of every After Effects template clip of a sequence (or one video track), keeping fonts and styles. Plain text matching, not a pattern. Graphics made in Premiere Pro are skipped and counted. " +
      "Returns replaced (fields changed), clips_scanned, premiere_graphics_skipped and changes: clip_id, index, name, before, after (read back). dry_run=true only reports what would change.",
    input: {
      ...seqRef,
      find: z.string().min(1).describe("Text to look for."),
      replace: z.string().describe("Replacement text (may be empty)."),
      case_sensitive: z.boolean().optional().describe("Match upper/lower case exactly. Default false."),
      track_index: z.number().int().min(0).optional().describe("Only this 0-based video track. Default: all video tracks."),
      dry_run: z.boolean().optional().describe("Report the changes without making them. Default false."),
    },
    annotations: { readOnly: false },
    timeoutMs: MOGRT_TIMEOUT,
  }),

  // ---- captions in Premiere -----------------------------------------------------------------
  tool({
    name: "create_caption_track",
    group: "graphics",
    title: "Create a caption track from a caption item",
    description:
      "Add a caption track to a sequence from a caption project item already in the project (an imported .srt, .scc, .mcc, .xml or .stl file), with the file's 0:00 at a time on the timeline. The track count is checked before and after, which exports the sequence to a temporary project file twice, so the call takes a few seconds. " +
      "The result is read back: returns the caption item, start, format, caption_tracks (count after) and track (the new track's captions: start, end in sequence seconds, text). " +
      "Fails with BAD_ARGS when the item is not a caption file. Use import_captions_file to import a file and create the track in one call.",
    input: {
      ...seqRef,
      ...itemRef,
      start: z.number().min(0).optional().describe("Timeline time the caption file's 0:00 maps to, in seconds. Default 0."),
      format: captionFormat,
    },
    annotations: { readOnly: false },
    timeoutMs: MOGRT_TIMEOUT * 3,
    handler: async (args, ctx) => createCaptionTrackVerified(ctx, "create_caption_track", args as Record<string, unknown>),
  }),
  tool({
    name: "import_captions_file",
    group: "graphics",
    title: "Import a caption file onto a sequence",
    description:
      "Import a caption file (.srt, .scc, .mcc, .xml, .stl) into the project (root or a bin) and create a caption track from it on a sequence, in one call. Use create_caption_track when the caption file is already a project item. " +
      "Returns file_path, item (the new caption project item), start, format, caption_tracks and track (the new track's captions read back, as create_caption_track). Use write_srt_file or srt_from_markers first to make an .srt.",
    input: {
      ...seqRef,
      file_path: z.string().min(1).describe("The caption file. Absolute path."),
      start: z.number().min(0).optional().describe("Timeline time the caption file's 0:00 maps to, in seconds. Default 0."),
      format: captionFormat,
      ...binRef,
    },
    annotations: { readOnly: false },
    timeoutMs: MOGRT_TIMEOUT * 3,
    handler: async (args, ctx) => {
      requireFile(args.file_path);
      return createCaptionTrackVerified(ctx, "import_captions_file", args as Record<string, unknown>);
    },
  }),
  tool({
    name: "list_caption_tracks",
    group: "graphics",
    title: "List caption tracks and their text",
    description:
      "Read the caption tracks of a sequence: for each track (0-based, top first) its captions with start and end (seconds of sequence time) and text. " +
      "Premiere's scripting API has no caption access, so the sequence is exported to a temporary project file (Sequence.exportAsProject), parsed and the file deleted; nothing in the open project changes. " +
      "text is null for a caption whose stored text could not be decoded. Use parse_srt_file to read a caption file instead.",
    input: {
      ...seqRef,
      track_index: z.number().int().min(0).optional().describe("Only this 0-based caption track. Default: all."),
    },
    annotations: { readOnly: true },
    timeoutMs: MOGRT_TIMEOUT,
    handler: async (args, ctx) => {
      const r = await readCaptionTracks(ctx, { sequence_id: args.sequence_id, sequence_name: args.sequence_name });
      if (args.track_index !== undefined && args.track_index >= r.tracks.length) {
        throw new BridgeError("NOT_FOUND", `Caption track ${args.track_index} does not exist (the sequence has ${r.tracks.length}).`);
      }
      const tracks = args.track_index === undefined ? r.tracks : [r.tracks[args.track_index]];
      return { sequence_id: r.sequence_id, sequence_name: r.sequence_name, caption_tracks: r.tracks.length, tracks: tracks.map((t) => ({ index: t.index, count: t.captions.length, captions: t.captions })) };
    },
  }),

  // ---- SRT files (server side) ---------------------------------------------------------------
  tool({
    name: "write_srt_file",
    group: "graphics",
    title: "Write an SRT caption file",
    description:
      "Write an .srt subtitle file from a list of {start, end, text} segments (seconds). Segments must be in time order with end > start and must not overlap (allow_overlap=true permits overlaps). Nothing is written when a segment is invalid (BAD_ARGS). Writes the file directly; Premiere is not needed. " +
      "Returns file_path, count, bytes, duration (end of the last caption) and readability warnings (as check_caption_readability). Fails with FILE_EXISTS if the file exists unless overwrite is true. Pass the file to import_captions_file to put it on a sequence.",
    input: {
      file_path: z.string().min(1).describe("The .srt file to write. Absolute path; missing folders are created."),
      segments: z.array(segmentSchema).min(1).max(20000).describe("The captions in time order."),
      allow_overlap: z.boolean().optional().describe("Allow a caption to start before the previous one ends. Default false."),
      overwrite: z.boolean().optional().describe("Replace the file if it exists. Default false."),
    },
    annotations: { readOnly: false },
    handler: async (args) => {
      const segments = args.segments as CaptionSegment[];
      assertValid(segments, args.allow_overlap);
      const written = writeFileSafe(args.file_path, buildSrt(segments), args.overwrite);
      const rep = checkReadability(segments);
      return {
        ...written,
        count: segments.length,
        duration: segments[segments.length - 1].end,
        readability_warnings: rep.with_warnings,
        warnings: rep.captions.filter((c) => c.warnings.length).slice(0, 50).map((c) => ({ index: c.index, warnings: c.warnings.map((w) => w.message) })),
      };
    },
  }),
  tool({
    name: "parse_srt_file",
    group: "graphics",
    title: "Read an SRT caption file",
    description:
      "Read an .srt (or simple .vtt) caption file and return its captions as {start, end, text} segments in seconds, plus count, duration, skipped blocks with reasons and problems (ordering, overlaps, empty text). Reads the file directly; Premiere is not needed. Use list_caption_tracks for captions already on a sequence.",
    input: {
      file_path: z.string().min(1).describe("The caption file. Absolute path."),
      limit: z.number().int().min(1).max(20000).optional().describe("Maximum segments returned. Default: all (count still reports every segment)."),
    },
    annotations: { readOnly: true },
    handler: async (args) => {
      const r = readSrtFile(args.file_path);
      const segs = r.segments;
      return {
        file_path: r.file,
        count: segs.length,
        duration: segs.length ? Math.max(...segs.map((s) => s.end)) : 0,
        skipped: r.skipped,
        problems: validateSegments(segs, { allowEmpty: true }).slice(0, 100),
        segments: args.limit ? segs.slice(0, args.limit) : segs,
      };
    },
  }),
  tool({
    name: "shift_srt_file",
    group: "graphics",
    title: "Shift the timing of an SRT file",
    description:
      "Add an offset in seconds to every caption of an .srt file (negative = earlier) and write the result. Captions that would end before 0 are dropped and ones that would start before 0 start at 0, unless strict=true makes that an error. " +
      "Writes to output_path (default: the same file, which needs overwrite=true). Works on the file directly; Premiere is not needed. To shift captions already on a sequence, re-import the shifted file. Returns file_path, count, dropped, clamped, first_start and last_end.",
    input: {
      file_path: z.string().min(1).describe("The .srt file to read. Absolute path."),
      offset: z.number().describe("Seconds added to every start and end time. Negative moves captions earlier."),
      output_path: z.string().min(1).optional().describe("Where to write the shifted file. Absolute path. Default: file_path itself."),
      overwrite: z.boolean().optional().describe("Replace output_path if it exists (required when writing over the source). Default false."),
      strict: z.boolean().optional().describe("Fail instead of dropping or clamping captions pushed before 0. Default false."),
    },
    annotations: { readOnly: false },
    handler: async (args) => {
      const src = readSrtFile(args.file_path);
      if (!src.segments.length) bad("The file contains no readable captions.", { skipped: src.skipped });
      let shifted;
      try {
        shifted = shiftSegments(src.segments, args.offset, { strict: args.strict });
      } catch (err) {
        if (err instanceof CaptionFormatError) bad(err.message);
        throw err;
      }
      const written = writeFileSafe(args.output_path || src.file, buildSrt(shifted.segments), args.overwrite);
      const segs = shifted.segments;
      return {
        ...written,
        source: src.file,
        offset: args.offset,
        count: segs.length,
        dropped: shifted.dropped,
        clamped: shifted.clamped,
        skipped_in_source: src.skipped.length,
        first_start: segs.length ? segs[0].start : null,
        last_end: segs.length ? segs[segs.length - 1].end : null,
      };
    },
  }),
  tool({
    name: "check_caption_readability",
    group: "graphics",
    title: "Check caption readability",
    description:
      "Check captions against common subtitle rules: reading speed (characters per second), line length, number of lines, minimum and maximum time on screen, gaps and overlaps between captions. " +
      "Give either segments or the file_path of an .srt file. Returns options used, total, with_warnings, counts per issue, max_cps_found and captions: index, start, end, duration, chars, cps, lines, longest_line, gap_before and warnings ({issue, message}). " +
      "only_problems=true lists only captions with warnings. Works without Premiere.",
    input: {
      file_path: z.string().min(1).optional().describe("An .srt file to check. Absolute path. Give this or segments."),
      segments: z.array(segmentSchema).min(1).max(20000).optional().describe("Captions to check instead of a file; takes precedence over file_path."),
      ...readabilityOptions,
      only_problems: z.boolean().optional().describe("Return only the captions that have warnings. Default false."),
    },
    annotations: { readOnly: true },
    handler: async (args) => {
      let segments: CaptionSegment[];
      let file: string | undefined;
      if (args.segments) segments = args.segments as CaptionSegment[];
      else if (args.file_path) {
        const r = readSrtFile(args.file_path);
        segments = r.segments;
        file = r.file;
      } else bad("Pass segments or file_path.");
      const rep = checkReadability(segments, {
        max_cps: args.max_cps,
        max_line_length: args.max_line_length,
        max_lines: args.max_lines,
        min_duration: args.min_duration,
        max_duration: args.max_duration,
        min_gap: args.min_gap,
      });
      return { file_path: file, ...rep, captions: args.only_problems ? rep.captions.filter((c) => c.warnings.length) : rep.captions };
    },
  }),
  tool({
    name: "srt_from_markers",
    group: "graphics",
    title: "Write an SRT file from sequence markers",
    description:
      "Turn a sequence's markers into an .srt caption file: each marker becomes a caption at its time, with the marker's name (or comment) as text. A marker with a duration lasts that long; a point marker lasts until the next marker, at most default_duration seconds. " +
      "Fails with BAD_ARGS when no marker has text. Returns file_path, count, skipped markers (no text, no room) and the segments. Fails with FILE_EXISTS if the file exists unless overwrite is true. Follow with import_captions_file to put the captions on the sequence.",
    input: {
      ...seqRef,
      file_path: z.string().min(1).describe("The .srt file to write. Absolute path; missing folders are created."),
      text_from: z.enum(["name", "comment", "name_or_comment"]).optional().describe('Which marker field becomes the caption text. Default "name_or_comment" (the name, or the comment when the name is empty).'),
      default_duration: z.number().positive().optional().describe("Length of captions made from point markers, in seconds (shortened to end at the next marker). Default 3."),
      overwrite: z.boolean().optional().describe("Replace the file if it exists. Default false."),
    },
    annotations: { readOnly: false },
    handler: async (args, ctx) => {
      const file = absFile(args.file_path);
      if (fs.existsSync(file) && !args.overwrite) throw new BridgeError("FILE_EXISTS", `The file already exists: ${file}`, "Pass overwrite=true to replace it, or choose another file_path.");
      const listed = await ctx.host<{ sequence_id: string; sequence_name: string; duration: number; markers: { time: number; duration: number; name: string; comment: string }[] }>("graphics_sequence_markers", {
        sequence_id: args.sequence_id,
        sequence_name: args.sequence_name,
      });
      const r = segmentsFromMarkers(listed.markers, { textFrom: args.text_from, defaultDuration: args.default_duration, sequenceEnd: listed.duration });
      if (!r.segments.length) bad(`Sequence "${listed.sequence_name}" has no markers with text (${listed.markers.length} markers).`, { skipped: r.skipped });
      const written = writeFileSafe(file, buildSrt(r.segments), args.overwrite);
      return { ...written, sequence_id: listed.sequence_id, sequence_name: listed.sequence_name, markers: listed.markers.length, count: r.segments.length, skipped: r.skipped, problems: validateSegments(r.segments), segments: r.segments };
    },
  }),
];
