import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { tool, type ToolDef, type ToolContext } from "../registry.js";
import { seqRef, binRef, trackType, filePath } from "../schemas.js";

const videoDisplayFormat = z
  .enum([
    "24_timecode",
    "25_timecode",
    "29.97_drop_timecode",
    "29.97_non_drop_timecode",
    "30_timecode",
    "50_timecode",
    "59.94_drop_timecode",
    "59.94_non_drop_timecode",
    "60_timecode",
    "frames",
    "23.976_timecode",
    "feet_frames_16mm",
    "feet_frames_35mm",
    "48_timecode",
  ])
  .describe(
    'How video time is displayed in the timeline. Pick the one that matches the sequence frame rate (e.g. "25_timecode" for 25 fps, "29.97_drop_timecode" for 29.97 fps); "frames" shows a plain frame count, "feet_frames_*" shows film feet+frames. Omit to keep the current format.',
  );

const audioDisplayFormat = z
  .enum(["audio_samples", "milliseconds"])
  .describe("How audio time is displayed when the timeline shows audio time units: samples or milliseconds. Omit to keep the current format.");

const fieldType = z.enum(["progressive", "upper_first", "lower_first"]).describe('Field order: "progressive" (no fields), "upper_first" or "lower_first" (interlaced).');

const pixelAspectRatio = z
  .string()
  .regex(/^\d+(\.\d+)?:\d+(\.\d+)?$/)
  .describe('Pixel aspect ratio as "numerator:denominator", e.g. "1:1" (square pixels), "4:3" (HD anamorphic 1.333), "10:11" (D1/DV NTSC 0.9091).');

/** The settings that set_sequence_settings and create_sequence both accept. */
const settingsShape = {
  frame_width: z.number().int().min(16).max(16384).optional().describe("Frame width in pixels, 16-16384."),
  frame_height: z.number().int().min(16).max(16384).optional().describe("Frame height in pixels, 16-16384."),
  fps: z.number().min(1).max(240).optional().describe("Frame rate in frames per second, 1-240, e.g. 23.976, 24, 25, 29.97, 30, 50, 59.94, 60. 23.976 / 29.97 / 59.94 are stored exactly (24000/1001 etc.)."),
  pixel_aspect_ratio: pixelAspectRatio.optional(),
  field_type: fieldType.optional(),
  audio_sample_rate: z.number().int().min(8000).max(192000).optional().describe("Audio sample rate in Hz, 8000-192000, e.g. 44100 or 48000."),
  preview_width: z.number().int().min(16).max(16384).optional().describe("Width of rendered preview files in pixels, 16-16384."),
  preview_height: z.number().int().min(16).max(16384).optional().describe("Height of rendered preview files in pixels, 16-16384."),
  max_bit_depth: z.boolean().optional().describe("true = render at maximum bit depth."),
  max_render_quality: z.boolean().optional().describe("true = render at maximum render quality."),
  video_display_format: videoDisplayFormat.optional(),
  audio_display_format: audioDisplayFormat.optional(),
  working_color_space: z.string().optional().describe('Name of the working colour space as listed in get_sequence_settings.available_working_color_spaces (case-insensitive), e.g. "Rec. 709". An unknown name fails with BAD_ARGS.'),
};

/** Check on disk that an export really produced a non-empty file. */
function fileInfo(p: string): { exists: boolean; size_bytes: number } {
  try {
    const st = fs.statSync(p);
    return { exists: st.isFile(), size_bytes: st.size };
  } catch {
    return { exists: false, size_bytes: 0 };
  }
}

async function exportViaHost(fn: string, args: any, ctx: ToolContext, timeoutMs: number) {
  const out = path.resolve(String(args.output_path));
  const dir = path.dirname(out);
  if (!fs.existsSync(dir)) throw Object.assign(new Error(`The output folder does not exist: ${dir}`), { code: "FILE_NOT_FOUND" });
  if (fs.existsSync(out)) {
    if (!args.overwrite) throw Object.assign(new Error(`The output file already exists: ${out}. Pass overwrite=true to replace it.`), { code: "BAD_ARGS" });
    fs.rmSync(out, { force: true });
  }
  const r = await ctx.host<any>(fn, { ...args, output_path: out }, { timeoutMs });
  const info = fileInfo(out);
  if (!info.exists || info.size_bytes === 0) {
    throw Object.assign(new Error(`Premiere Pro reported no error but did not write ${out}.`), { code: "FAILED" });
  }
  return { ...r, output_path: out, size_bytes: info.size_bytes };
}

/** Group "sequences": create, inspect, configure and export whole sequences (timelines). */
export const tools: ToolDef[] = [
  // ---- finding and switching ---------------------------------------------------------------
  tool({
    name: "list_sequences",
    group: "sequences",
    title: "List sequences",
    description:
      "List every sequence in the active project: sequence_id, name, is_active, duration in seconds, fps, frame size, track counts, and the item_id and bin path of its project item. Also returns count and active_sequence_id. Use find_sequences to search by name and get_sequence_structure to read the clips of one sequence.",
    input: {},
    annotations: { readOnly: true },
  }),
  tool({
    name: "find_sequences",
    group: "sequences",
    title: "Find sequences by name",
    description:
      "Search the active project's sequences by name. By default the pattern is a case-insensitive substring; set regex=true to use a regular expression, or exact=true to require the whole name to match. Returns count and the same fields as list_sequences for each match (an empty list when nothing matches).",
    input: {
      name_pattern: z.string().min(1).describe("Text to look for in the sequence name (or a regular expression when regex=true)."),
      regex: z.boolean().optional().describe("Treat name_pattern as a case-insensitive JavaScript regular expression, without slashes. Default false."),
      exact: z.boolean().optional().describe("Require the name to equal name_pattern exactly (case-sensitive). Takes precedence over regex. Default false."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_active_sequence",
    group: "sequences",
    title: "Get the active sequence",
    description:
      "Return the sequence that is currently active (frontmost in the Timeline panel): id, name, duration in seconds, fps, frame size, track counts and player_position (playhead, seconds from the sequence start). Returns has_active_sequence=false and sequence=null when no sequence is open. Most tools act on the active sequence when no sequence_id is passed.",
    input: {},
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_active_sequence",
    group: "sequences",
    title: "Make a sequence active",
    description:
      "Open a sequence in the Timeline panel and make it the active sequence, so tools called without sequence_id act on it. Returns the sequence description with is_active=true. Use get_active_sequence to read which one is active.",
    input: { ...seqRef },
    annotations: { idempotent: true },
  }),
  tool({
    name: "close_sequence",
    group: "sequences",
    title: "Close a sequence tab",
    description:
      "Close a sequence's tab in the Timeline panel. The sequence stays in the project (use delete_sequence to remove it) and can be reopened with set_active_sequence. Fails with FAILED if Premiere keeps the tab open. Returns closed=true and the id and name of the sequence that is active afterwards (null when no sequence is left open).",
    input: { ...seqRef },
    annotations: { idempotent: true },
  }),

  // ---- creating ----------------------------------------------------------------------------
  tool({
    name: "create_sequence_from_preset",
    group: "sequences",
    title: "Create a sequence from a preset",
    description:
      "Create a new empty sequence from a sequence preset file (.sqpreset) without opening a dialog, and make it active. Get preset paths from list_sequence_presets. Use create_sequence instead when you know the frame size and frame rate you want, and create_sequence_from_clips to match the settings of existing footage. The bin_* arguments choose where its project item goes (default: the project root). Returns the new sequence.",
    input: {
      name: z.string().min(1).describe("Name of the new sequence."),
      preset_path: filePath("The .sqpreset file to use"),
      ...binRef,
    },
  }),
  tool({
    name: "create_sequence_from_clips",
    group: "sequences",
    title: "Create a sequence from project items",
    description:
      "Create a new sequence whose settings match the first given project item, with all the items placed back to back from time 0 in the order given (like dragging clips onto the New Item button). Bins are refused. Unlike the other create tools it does not make the new sequence active. The bin_* arguments choose where its project item goes (default: the project root). Returns the new sequence and its clip_count. Use create_sequence for an empty sequence with explicit settings.",
    input: {
      name: z.string().min(1).describe("Name of the new sequence."),
      item_ids: z.array(z.string()).min(1).describe("Project item ids (item_id from list_project_items) of the clips to place, in timeline order. The first one decides the sequence settings."),
      ...binRef,
    },
    timeoutMs: 120000,
  }),
  tool({
    name: "create_sequence",
    group: "sequences",
    title: "Create a sequence with explicit settings",
    description:
      "Create a new empty sequence with a given frame size and frame rate, with no dialog, and make it active. It is created from a base preset, then the settings are applied and read back: `applied` and `not_applied` list what Premiere accepted. Unless passed, pixel aspect ratio is 1:1, field type progressive, the preview size equals the frame size and the video display format matches the frame rate. Returns the new sequence, the base preset path and its full settings. Use create_sequence_from_preset to keep a preset's settings unchanged.",
    input: {
      name: z.string().min(1).describe("Name of the new sequence."),
      ...settingsShape,
      frame_width: z.number().int().min(16).max(16384).describe("Frame width in pixels, 16-16384, e.g. 1920."),
      frame_height: z.number().int().min(16).max(16384).describe("Frame height in pixels, 16-16384, e.g. 1080."),
      fps: z.number().min(1).max(240).describe("Frame rate in frames per second, 1-240, e.g. 23.976, 24, 25, 29.97, 30, 50, 59.94, 60."),
      preset_path: z.string().optional().describe("Absolute path of the base .sqpreset (from list_sequence_presets); it decides the track layout, audio channel type and preview codec. Default: an installed HD 1080p preset (25 fps preferred)."),
      ...binRef,
    },
  }),
  tool({
    name: "duplicate_sequence",
    group: "sequences",
    title: "Duplicate a sequence",
    description:
      "Make an independent copy of a sequence, including all its clips, effects and markers. The copy is not made active. Premiere names it \"<name> Copy\" unless new_name is given. Returns the new sequence (new_sequence) and the id and name of the source.",
    input: {
      ...seqRef,
      new_name: z.string().min(1).optional().describe("Name for the copy. Omit to keep Premiere's \"<name> Copy\"."),
    },
  }),
  tool({
    name: "delete_sequence",
    group: "sequences",
    title: "Delete a sequence",
    description:
      "Delete a sequence from the project (its clips on the timeline go with it; source media stays in the project). Pass sequence_id or sequence_name: unlike other tools it never falls back to the active sequence (BAD_ARGS when both are missing). Returns the deleted sequence's id and name and the number of sequences left. Use close_sequence to only close its tab.",
    input: {
      sequence_id: z.string().optional().describe("Stable sequence id (from list_sequences) of the sequence to delete. Pass this or sequence_name."),
      sequence_name: z.string().optional().describe("Name of the sequence to delete; used only when sequence_id is not given."),
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "rename_sequence",
    group: "sequences",
    title: "Rename a sequence",
    description: "Rename a sequence; the name of its project item changes with it. Returns the sequence with its new name and previous_name. rename_project_item does the same by item id.",
    input: {
      ...seqRef,
      new_name: z.string().min(1).describe("The new sequence name."),
    },
    annotations: { idempotent: true },
  }),

  // ---- settings ----------------------------------------------------------------------------
  tool({
    name: "get_sequence_settings",
    group: "sequences",
    title: "Get sequence settings",
    description:
      "Read a sequence's full settings: frame size (pixels), fps, pixel aspect ratio, field type, audio sample rate (Hz), channel type and count, preview size / codec / file format, video and audio display formats (name and numeric id), max bit depth, max render quality, linear-colour compositing, working colour space (plus the list of available ones), VR properties, editing mode id, and the start time (zero point) in seconds and as timecode. Use set_sequence_settings to change them.",
    input: { ...seqRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_sequence_settings",
    group: "sequences",
    title: "Change sequence settings",
    description:
      "Change one or more settings of a sequence; anything not passed stays as it is, and passing nothing fails with BAD_ARGS. Every requested value is read back: the result lists `applied` and `not_applied` (requested vs actual) and the full settings afterwards; the call fails with FAILED only if Premiere accepted none of them. Changing fps or frame size does not move or scale existing clips. Use set_sequence_frame_size for just the frame size and set_sequence_display_format for just the display formats.",
    input: { ...seqRef, ...settingsShape },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_sequence_frame_size",
    group: "sequences",
    title: "Set sequence frame size",
    description:
      "Set a sequence's frame size in pixels, for example 1080x1920 for vertical video. Existing clips keep their scale and position; nothing is reframed (use auto_reframe_sequence for a reframed copy). By default the preview file size is set to the same size. Returns the frame and preview size read back and any not_applied settings.",
    input: {
      ...seqRef,
      width: z.number().int().min(16).max(16384).describe("New frame width in pixels, 16-16384."),
      height: z.number().int().min(16).max(16384).describe("New frame height in pixels, 16-16384."),
      match_preview_size: z.boolean().optional().describe("Also set the preview file size to width x height. Default true."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_sequence_display_format",
    group: "sequences",
    title: "Set time display format",
    description:
      "Set how a sequence displays time: the video display format (timecode flavour, frames, or feet+frames) and/or the audio display format (samples or milliseconds). Pass at least one. This changes the timecode strings shown in the timeline and used by sequence_time_to_timecode and set_playhead_timecode; it does not change the frame rate. Returns both formats read back, with names and numeric ids, and an example timecode.",
    input: {
      ...seqRef,
      video_display_format: videoDisplayFormat.optional(),
      audio_display_format: audioDisplayFormat.optional(),
    },
    annotations: { idempotent: true },
  }),

  // ---- reading the timeline ------------------------------------------------------------------
  tool({
    name: "get_sequence_structure",
    group: "sequences",
    title: "Read the timeline",
    description:
      "Read a whole timeline: the sequence description plus every track (index, name, locked, muted, targeted, clip and transition counts) with its clips in order. This is the main tool for reading a timeline. Each clip has clip_id, name, start / end / duration on the timeline and in_point / out_point in the source (all in seconds), media_type, disabled, selected, speed, reversed and the source item_id. Restrict with track_type, skip empty tracks with include_empty_tracks=false, and cap the size with max_clips (truncated=true when clips were left out). For totals only use get_sequence_summary; for one track use list_track_clips.",
    input: {
      ...seqRef,
      track_type: trackType.optional().describe('Only return "video" or "audio" tracks. Omit for both.'),
      max_clips: z.number().int().min(0).max(100000).optional().describe("Maximum clips described over the whole sequence (video tracks first, then audio), 0-100000. Default 2000. 0 returns the tracks without clips."),
      include_empty_tracks: z.boolean().optional().describe("Include tracks that have no clips. Default true."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_sequence_summary",
    group: "sequences",
    title: "Summarise a sequence",
    description:
      "Summarise a sequence without listing clips: duration in seconds and as timecode, content_end (where the last clip ends), fps, frame size, clip counts per track and in total, number of gaps (including the gap before the first clip of each track) and total gap time in seconds, disabled clips, distinct source items used and their ids, number of sequence markers, and whether in/out points are set. Use get_sequence_structure for the clips themselves, find_sequence_gaps for the gaps.",
    input: { ...seqRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "find_sequence_gaps",
    group: "sequences",
    title: "Find gaps in a sequence",
    description:
      "Find the empty stretches on every track of a sequence: before the first clip (from time 0) and between clips; time after the last clip is not a gap. Returns one entry per gap with track_type, track_index, start, end and duration in seconds and the indices of the neighbouring clips, plus count and total_gap_duration. Empty tracks report nothing. Use get_track_gaps for one track, close_all_gaps to remove gaps.",
    input: {
      ...seqRef,
      track_type: trackType.optional().describe('Only look at "video" or "audio" tracks. Omit for both.'),
      min_duration: z.number().min(0).optional().describe("Ignore gaps shorter than this, in seconds. Default and minimum: half a frame (smaller values are raised to it)."),
      include_leading: z.boolean().optional().describe("Also report the gap between time 0 and the first clip of a track. Default true."),
    },
    annotations: { readOnly: true },
  }),

  // ---- in/out, work area, start time ---------------------------------------------------------
  tool({
    name: "get_sequence_in_out",
    group: "sequences",
    title: "Get sequence in/out points",
    description:
      "Read a sequence's in and out points, in seconds from the sequence start. Returns in_set / out_set; an unset point is null, and effective_in / effective_out give the range Premiere would use (the sequence start and end), with its duration. Use get_work_area for the work area bar.",
    input: { ...seqRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_sequence_in_out",
    group: "sequences",
    title: "Set sequence in/out points",
    description:
      "Set a sequence's in point and/or out point, in seconds from the sequence start. Pass one or both (BAD_ARGS when neither); the other is left as it is. Times are snapped to whole frames. The in/out range is what create_subsequence and \"in to out\" exports use. Returns the points read back, as get_sequence_in_out does. Use clear_sequence_in_out to remove them.",
    input: {
      ...seqRef,
      in_point: z.number().min(0).optional().describe("In point, in seconds from the sequence start. Omit to keep the current in point."),
      out_point: z.number().min(0).optional().describe("Out point, in seconds from the sequence start. Must be after the in point. Omit to keep the current out point."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "clear_sequence_in_out",
    group: "sequences",
    title: "Clear sequence in/out points",
    description: "Remove a sequence's in point, out point or both (default both), like Clear In and Out in Premiere. Returns the in/out state read back and which point was cleared.",
    input: {
      ...seqRef,
      which: z.enum(["both", "in", "out"]).optional().describe('Which point to clear. Default "both".'),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "get_work_area",
    group: "sequences",
    title: "Get the work area",
    description:
      "Read a sequence's work area: whether the work area bar is enabled, and its in point, out point and duration in seconds from the sequence start. The work area is the range that \"work area\" exports use when it is enabled. Use get_sequence_in_out for the in/out points.",
    input: { ...seqRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_work_area_enabled",
    group: "sequences",
    title: "Show or hide the work area bar",
    description:
      "Enable or disable the work area bar of a sequence. The work area range itself cannot be moved by script in Premiere Pro 26.5 (the user must drag the bar); use set_sequence_in_out for a scriptable range. Returns the enabled state and the work area range read back.",
    input: {
      ...seqRef,
      enabled: z.boolean().describe("true = enable the work area bar, false = disable it."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_sequence_start_time",
    group: "sequences",
    title: "Set sequence start timecode",
    description:
      "Set the start time (zero point) of a sequence: the timecode shown at the first frame of the timeline, such as 01:00:00:00 (3600 s). Pass start_time in seconds or start_timecode in the sequence's display format (one is required); the value is snapped to a whole frame. Clip positions (seconds from the sequence start) do not change. Returns the start time in seconds, as timecode and in ticks.",
    input: {
      ...seqRef,
      start_time: z.number().min(0).optional().describe("Start time in seconds, e.g. 3600 for one hour. Takes precedence over start_timecode."),
      start_timecode: z.string().optional().describe('Start time as a timecode string in the sequence\'s display format, e.g. "01:00:00:00". Used when start_time is not given.'),
    },
    annotations: { idempotent: true },
  }),

  // ---- derived sequences ---------------------------------------------------------------------
  tool({
    name: "create_subsequence",
    group: "sequences",
    title: "Create a subsequence from the in/out range",
    description:
      "Create a new sequence that contains the part of a sequence between its in and out points (Make Subsequence). Pass in_point and/or out_point to set the range first (they stay set on the source); otherwise the existing points are used, and the call fails with BAD_ARGS unless both are set. The source's clips are not changed. Returns the range used and the new sequence (new_sequence).",
    input: {
      ...seqRef,
      in_point: z.number().min(0).optional().describe("Start of the range, in seconds from the sequence start. Omit to use the current in point."),
      out_point: z.number().min(0).optional().describe("End of the range, in seconds from the sequence start. Omit to use the current out point."),
      ignore_track_targeting: z.boolean().optional().describe("true = take clips from every track; false = only from targeted tracks. Default true."),
      new_name: z.string().min(1).optional().describe('Name for the new sequence. Omit to keep Premiere\'s "<name>_Sub_01".'),
    },
  }),
  tool({
    name: "auto_reframe_sequence",
    group: "sequences",
    title: "Auto Reframe a sequence",
    description:
      "Create a copy of a sequence in another aspect ratio using Auto Reframe, which analyses the picture and adds motion keyframes to keep the subject in frame. The ratio is numerator:denominator (9:16 vertical, 1:1 square, 4:5, 16:9). The source sequence is not changed; use set_sequence_frame_size to change a frame size without reframing. Analysis continues in the background after the call returns: poll get_sequence_render_status until analysis_done=true. Returns the new sequence (new_sequence) and analysis_done.",
    input: {
      ...seqRef,
      numerator: z.number().int().min(1).max(100).describe("Aspect ratio numerator (width part), 1-100, e.g. 9 for 9:16."),
      denominator: z.number().int().min(1).max(100).describe("Aspect ratio denominator (height part), 1-100, e.g. 16 for 9:16."),
      motion_preset: z.enum(["slower", "default", "faster"]).optional().describe('How quickly the reframing follows motion. Default "default".'),
      new_name: z.string().min(1).optional().describe('Name of the new sequence. Default "<name> - (<numerator>x<denominator>)".'),
      use_nested_sequences: z.boolean().optional().describe("true = nest each clip so that existing motion adjustments are kept. Default false."),
    },
    timeoutMs: 180000,
  }),

  // ---- export of the whole sequence ----------------------------------------------------------
  tool({
    name: "export_sequence_fcp_xml",
    group: "sequences",
    title: "Export a sequence as Final Cut Pro XML",
    description:
      "Export one sequence as a Final Cut Pro 7 XML file, the interchange format read by DaVinci Resolve, Final Cut and others. No dialog is shown. The folder must exist (FILE_NOT_FOUND otherwise). Returns the output path and file size in bytes; fails with FAILED if no file was written. Use export_project_fcp_xml for the whole project and export_sequence for rendered media.",
    input: {
      ...seqRef,
      output_path: filePath('Where to write the file, including the ".xml" extension (it is not added)'),
      overwrite: z.boolean().optional().describe("Replace the file if it already exists. Default false (fail with BAD_ARGS)."),
    },
    timeoutMs: 180000,
    handler: async (args, ctx) => exportViaHost("export_sequence_fcp_xml", args, ctx, 180000),
  }),
  tool({
    name: "export_sequence_as_project",
    group: "sequences",
    title: "Export a sequence as its own project",
    description:
      "Write a new Premiere Pro project file that contains only this sequence and the project items it uses; media files are not copied. The current project stays open and unchanged. The folder must exist. Returns the output path and file size in bytes; fails with FAILED if no file was written. Use consolidate_project to also collect the media.",
    input: {
      ...seqRef,
      output_path: filePath('Where to write the file, including the ".prproj" extension (it is not added)'),
      overwrite: z.boolean().optional().describe("Replace the file if it already exists. Default false (fail with BAD_ARGS)."),
    },
    timeoutMs: 180000,
    handler: async (args, ctx) => exportViaHost("export_sequence_as_project", args, ctx, 180000),
  }),

  // ---- render status -------------------------------------------------------------------------
  tool({
    name: "get_sequence_render_status",
    group: "sequences",
    title: "Get render bar status",
    description:
      "Read the render bar of a sequence: the time ranges (seconds from the sequence start) that are green (preview files rendered), yellow (unrendered, expected to play in real time) and red (unrendered, needs rendering for real-time playback), with the total seconds of each colour, fully_rendered and needs_render. Also reports whether background video effects are incomplete and whether effect analysis (after auto_reframe_sequence, for example) has finished. The sequence is made active for the reading and the previously active sequence is restored.",
    input: { ...seqRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "render_sequence_previews",
    group: "sequences",
    title: "Render preview files",
    description:
      "Render preview files for the entire sequence, whatever its in/out points, so yellow and red parts of the render bar turn green. The call blocks Premiere Pro until rendering is done, which can take minutes on long or heavy sequences; other tools get ENGINE_BUSY meanwhile (timeout 30 min). Returns fully_rendered, the rendered (green) seconds before and after, render_seconds (time taken) and the render status afterwards. Use get_sequence_render_status first to see whether anything needs rendering, and delete_sequence_previews to discard the files.",
    input: { ...seqRef },
    timeoutMs: 1800000,
  }),
  tool({
    name: "delete_sequence_previews",
    group: "sequences",
    title: "Delete preview files",
    description:
      "Discard the rendered preview files of a sequence, for the whole sequence or a time range; the render bar of that range goes back to unrendered. Clips and effects are not touched. Returns deleted_duration (seconds of rendered previews removed), the green seconds before and after, and the render status afterwards.",
    input: {
      ...seqRef,
      start: z.number().min(0).optional().describe("Start of the range, in seconds from the sequence start, snapped to a frame. Default 0."),
      end: z.number().min(0).optional().describe("End of the range, in seconds from the sequence start, snapped to a frame and capped at the sequence end. Must be after start. Default: the end of the sequence."),
    },
    annotations: { destructive: true, idempotent: true },
    timeoutMs: 120000,
  }),

  // ---- scene edit detection --------------------------------------------------------------------
  tool({
    name: "detect_scene_edits",
    group: "sequences",
    title: "Detect scene cuts in clips",
    description:
      'Run Premiere\'s Scene Edit Detection on video clips of a sequence to find the original cut points inside already-edited footage. operation "create_markers" (default) adds a clip marker on the source project item at each detected cut and leaves the timeline as it is; "apply_cuts" razors the clips at each detected cut. Pass clip_ids to choose the clips (the timeline selection is replaced by them and stays so); without clip_ids the selected video clips are analysed, and BAD_ARGS when none is selected. The call blocks until the analysis is done (roughly the footage duration on first analysis; timeout 15 min). Returns the clips analysed, the new cut times on the timeline in seconds (apply_cuts), the new markers with their source time in seconds (create_markers), and the video clip count before and after. Use detect_scene_changes_in_file to analyse a file on disk instead.',
    input: {
      ...seqRef,
      clip_ids: z.array(z.string()).min(1).optional().describe("Ids of the video clips to analyse (clip_id from get_sequence_structure). Omit to analyse the clips currently selected in the timeline."),
      operation: z.enum(["create_markers", "apply_cuts"]).optional().describe('"create_markers": add clip markers at the detected cuts. "apply_cuts": cut the clips there. Default "create_markers".'),
      sensitivity: z.enum(["low", "medium", "high"]).optional().describe('Detection sensitivity. Default "medium".'),
      apply_cuts_to_linked_audio: z.boolean().optional().describe("With apply_cuts, also cut the audio linked to each clip. Default false."),
    },
    timeoutMs: 900000,
  }),

  // ---- custom properties -----------------------------------------------------------------------
  tool({
    name: "attach_sequence_custom_property",
    group: "sequences",
    title: "Attach a custom property to a sequence",
    description:
      "Store a custom key/value pair on a sequence, saved inside the project file, so pipelines can tag sequences with their own ids or states. It travels with the sequence, for example into a project written by export_sequence_as_project. The scripting API cannot read such properties back, so keep your own record of what you attached. Attaching the same property_id again replaces its value. Returns attached=true with the id and value.",
    input: {
      ...seqRef,
      property_id: z
        .string()
        .regex(/^[A-Za-z_][A-Za-z0-9_.-]*$/)
        .describe('Property name: letters, digits, dots, hyphens and underscores, starting with a letter or underscore, e.g. "mycompany.shot_id".'),
      value: z.string().describe("Value to store (text)."),
    },
    annotations: { idempotent: true },
  }),

  // ---- misc ----------------------------------------------------------------------------------
  tool({
    name: "sequence_time_to_timecode",
    group: "sequences",
    title: "Convert seconds to sequence timecode",
    description:
      "Convert a time in seconds from the sequence start to the timecode string Premiere shows for it in that sequence, honouring the sequence's frame rate, video display format and start time. Also returns the 0-based frame number and the time snapped to a whole frame. Use convert_time for arithmetic at any frame rate without a sequence, sequence_timecode_to_time for the reverse.",
    input: {
      ...seqRef,
      time: z.number().min(0).describe("Time in seconds from the sequence start."),
      include_start_time: z.boolean().optional().describe("true = add the sequence start time (zero point) so the result matches the timeline ruler; false = timecode counted from 00:00:00:00. Default true."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "sequence_timecode_to_time",
    group: "sequences",
    title: "Convert sequence timecode to seconds",
    description:
      'Convert a timecode string in a sequence\'s own display format to seconds from the sequence start, honouring its frame rate and start time. Accepts "00:01:02:15", drop-frame "00;01;02;15", a frame count or feet+frames ("12+08"), matching the display format; malformed text or a time before the sequence start fails with BAD_ARGS. Returns the time in seconds, the 0-based frame number and the normalised timecode. Use set_playhead_timecode to move the playhead to a timecode.',
    input: {
      ...seqRef,
      timecode: z.string().min(1).describe('Timecode in the sequence\'s video display format, as shown on the timeline ruler, e.g. "01:00:04:10".'),
      includes_start_time: z.boolean().optional().describe("true = the timecode is a ruler position that includes the sequence start time (zero point), which is subtracted; false = counted from 00:00:00:00. Default true."),
    },
    annotations: { readOnly: true },
  }),
];
