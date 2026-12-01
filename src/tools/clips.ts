import { z } from "zod";
import { tool, type ToolDef } from "../registry.js";
import { seqRef, clipRef, itemRef, trackRef, trackType } from "../schemas.js";

/**
 * Group "clips": properties of timeline clips (enabled, name, speed, interpolation), the timeline
 * selection, linking, and read-only queries about clips. Structural edits (insert, move, trim,
 * split, ripple, gaps) live in group "timeline".
 */

const matchMode = z
  .enum(["contains", "exact", "wildcard", "regex"])
  .optional()
  .describe(
    'How name_pattern is compared with the clip name. "contains" (default): substring. "exact": whole name. "wildcard": * = any text, ? = one character, whole name. "regex": a regular expression.',
  );

const caseSensitive = z.boolean().optional().describe("Compare names case-sensitively. Default false.");

const addToSelection = z.boolean().optional().describe("Keep the current selection and add to it. Default false: the current selection is replaced.");

const includeLinked = (what: string, dflt: boolean) =>
  z.boolean().optional().describe(`Also ${what} the clips linked to it (e.g. the audio of a video clip). Default ${dflt}.`);

/** Clip filter shared by find_clips, set_clips_enabled and rename_clips. All given conditions must hold. */
const clipFilter = {
  name_pattern: z.string().optional().describe("Only clips whose timeline name matches this pattern (see match). Omit: any name."),
  match: matchMode,
  case_sensitive: caseSensitive,
  track_type: trackType.optional().describe('Only clips on "video" or on "audio" tracks. Default: both.'),
  track_index: z.number().int().min(0).optional().describe("Only clips on this 0-based track (0 = V1 or A1). Needs track_type."),
  item_id: z.string().optional().describe("Only clips made from the project item with this id."),
  media_path: z.string().optional().describe("Only clips whose source media file path contains this text (case-insensitive, slashes normalised)."),
  disabled: z.boolean().optional().describe("true: only disabled clips. false: only enabled clips. Omit: both."),
  selected: z.boolean().optional().describe("true: only selected clips. false: only unselected clips. Omit: both."),
  adjustment_layer: z.boolean().optional().describe("true: only adjustment layers. false: exclude them. Omit: both."),
  mogrt: z.boolean().optional().describe("true: only Motion Graphics Template clips. false: exclude them. Omit: both."),
  min_duration: z.number().min(0).optional().describe("Only clips at least this long on the timeline, in seconds."),
  max_duration: z.number().min(0).optional().describe("Only clips at most this long on the timeline, in seconds."),
  range_start: z.number().min(0).optional().describe("Only clips that end after this sequence time, in seconds."),
  range_end: z.number().min(0).optional().describe("Only clips that start before this sequence time, in seconds. Must be greater than range_start."),
};

const clipIds = z.array(z.string()).min(1).describe("Clip ids (clip_id values from find_clips, list_clips or any tool that lists clips).");

export const tools: ToolDef[] = [
  // ---- selection ---------------------------------------------------------------------------
  tool({
    name: "get_selected_clips",
    group: "clips",
    title: "Get selected clips",
    description:
      "List the clips selected in a sequence's timeline (video and audio), each with clip_id, name, track, start/end in sequence seconds, speed and source item id. Returns selected_count 0 and an empty clips list when nothing is selected. To filter the selection further use find_clips with selected=true.",
    input: { ...seqRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "select_clips",
    group: "clips",
    title: "Select clips by id",
    description:
      "Select timeline clips by clip_id. Replaces the current selection unless add_to_selection is true. Linked partners are not selected unless include_linked is true. Fails with NOT_FOUND (changing nothing) if any id does not exist in the sequence. Like every select_* tool it returns matched_count (clips this call matched), selected_count and clips (the whole selection after the call).",
    input: {
      ...seqRef,
      clip_ids: clipIds,
      add_to_selection: addToSelection,
      include_linked: includeLinked("select", false),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "select_all_clips",
    group: "clips",
    title: "Select all clips",
    description:
      "Select every clip in a sequence, or every clip of one track type. Always replaces the current selection. Returns matched_count, selected_count and the selected clips.",
    input: {
      ...seqRef,
      track_type: trackType.optional().describe('Select only "video" or only "audio" clips (the other type is deselected). Default: both.'),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "deselect_all_clips",
    group: "clips",
    title: "Deselect all clips",
    description: "Clear the timeline clip selection of a sequence. Returns deselected_count (how many clips were selected before) and the now empty selection.",
    input: { ...seqRef },
    annotations: { idempotent: true },
  }),
  tool({
    name: "select_clips_by_name",
    group: "clips",
    title: "Select clips by name",
    description:
      "Select every timeline clip whose name matches a pattern (substring by default; exact, wildcard or regex via match). Clip names default to the source file name. Returns the matched clips; matching nothing is not an error (count 0) and, without add_to_selection, leaves nothing selected.",
    input: {
      ...seqRef,
      name_pattern: z.string().min(1).describe('Text to look for in the clip name, e.g. "interview" or "Shot *".'),
      match: matchMode,
      case_sensitive: caseSensitive,
      track_type: trackType.optional().describe('Only match "video" or only "audio" clips. Default: both.'),
      add_to_selection: addToSelection,
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "select_clips_in_range",
    group: "clips",
    title: "Select clips in a time range",
    description:
      'Select the clips that lie in a time range of the sequence. mode "overlap" (default) takes every clip that intersects the range; "inside" takes only clips entirely within it. Optionally limited to one track type or one track. Returns the matched clips and the resulting selection. To list clips in a range without selecting them use get_clips_in_range.',
    input: {
      ...seqRef,
      start: z.number().min(0).describe("Range start, in seconds of sequence time."),
      end: z.number().min(0).describe("Range end, in seconds of sequence time. Must be greater than start."),
      mode: z.enum(["overlap", "inside"]).optional().describe('"overlap" (default): clips that intersect the range. "inside": clips fully contained in it.'),
      track_type: trackType.optional().describe('Only "video" or only "audio" tracks. Default: both.'),
      track_index: z.number().int().min(0).optional().describe("Only this 0-based track (0 = V1 or A1). Needs track_type. Omit: all tracks."),
      add_to_selection: addToSelection,
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "select_clips_on_track",
    group: "clips",
    title: "Select clips on a track",
    description: "Select every clip on one video or audio track. Replaces the current selection unless add_to_selection is true. Returns the matched clips and the resulting selection.",
    input: { ...seqRef, ...trackRef, add_to_selection: addToSelection },
    annotations: { idempotent: true },
  }),
  tool({
    name: "select_clips_by_item",
    group: "clips",
    title: "Select clips made from a project item",
    description:
      "Select every timeline clip (video and audio) that was made from one project item, i.e. all uses of a source clip in the sequence. Returns the matched clips. To go the other way (timeline clip to project item) use select_clip_source_in_project.",
    input: {
      ...seqRef,
      ...itemRef,
      track_type: trackType.optional().describe('Only "video" or only "audio" clips. Default: both.'),
      add_to_selection: addToSelection,
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "invert_clip_selection",
    group: "clips",
    title: "Invert clip selection",
    description:
      "Invert the timeline selection: selected clips become unselected and the others selected. With track_type, only clips of that type are inverted and the other type keeps its state. Returns the resulting selection.",
    input: {
      ...seqRef,
      track_type: trackType.optional().describe('Invert only "video" or only "audio" clips. Default: both.'),
    },
    annotations: {},
  }),
  tool({
    name: "select_linked_clips",
    group: "clips",
    title: "Extend selection to linked clips",
    description:
      "Extend the current timeline selection so it also contains every clip linked to a selected clip (the audio of a selected video clip and vice versa). Script selection does not follow links by itself, so call this before remove_selected_clips when linked audio/video should go too. Returns how many clips were added and the resulting selection.",
    input: { ...seqRef },
    annotations: { idempotent: true },
  }),
  tool({
    name: "remove_selected_clips",
    group: "clips",
    title: "Remove selected clips",
    description:
      "Delete the selected clips from the timeline. ripple=false (default) leaves gaps. ripple=true also shifts later clips left to close a gap, but only where no clip on any other track still lies over the removed span (a video clip removed without its linked audio leaves its gap). Only selected clips are removed: unselected linked partners stay, so call select_linked_clips first to remove video and audio together. To remove clips by id without touching the selection use remove_clips (which removes linked clips by default). Fails with NOT_FOUND when nothing is selected. Returns the removed clips and remaining_clip_count.",
    input: {
      ...seqRef,
      ripple: z.boolean().optional().describe("Ripple delete: close the gaps left by the removed clips where all tracks are clear. Default false."),
    },
    annotations: { destructive: true },
  }),

  // ---- enabled / name ----------------------------------------------------------------------
  tool({
    name: "set_clip_enabled",
    group: "clips",
    title: "Enable or disable a clip",
    description:
      "Enable or disable one timeline clip (a disabled clip stays on the timeline but is not shown or heard). Linked clips are changed with it unless include_linked is false. Use set_clips_enabled for many clips. Returns the clip and the linked clips that were changed.",
    input: {
      ...seqRef,
      ...clipRef,
      enabled: z.boolean().describe("true = enable the clip, false = disable it."),
      include_linked: includeLinked("change", true),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_clips_enabled",
    group: "clips",
    title: "Enable or disable many clips",
    description:
      "Enable or disable several timeline clips in one call: either the clips listed in clip_ids, or every clip matching the filter arguments (all given conditions must hold). Pass clip_ids, at least one filter, or all=true (BAD_ARGS otherwise). Linked clips are not changed unless they match too. Returns matched_count, changed_count (clips whose state actually changed) and the matched clips.",
    input: {
      ...seqRef,
      enabled: z.boolean().describe("true = enable, false = disable."),
      clip_ids: z.array(z.string()).min(1).optional().describe("Exact clips to change. When given, the filter arguments and all are ignored."),
      all: z.boolean().optional().describe("true = target every clip in the sequence; needed when neither clip_ids nor a filter is given. Default false."),
      ...clipFilter,
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "rename_clip",
    group: "clips",
    title: "Rename a timeline clip",
    description:
      "Change the name of one clip instance on the timeline. The project item and the media file keep their names. Linked clips get the same name unless include_linked is false. Use rename_clips for a numbered batch. Returns the clip with its new name and the previous name.",
    input: {
      ...seqRef,
      ...clipRef,
      name: z.string().min(1).describe("New clip name."),
      include_linked: includeLinked("rename", true),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "rename_clips",
    group: "clips",
    title: "Rename many clips with a pattern",
    description:
      'Rename several timeline clips with a pattern such as "Shot {n}". Targets: clip_ids (numbered in the given order), or every clip matching the filter arguments (numbered in timeline order: by start time, then video before audio, then track), or all=true. Placeholders: {n} running number, {name} current clip name, {source} project item name, {track} track label such as V1 or A2, {index} 0-based position in its track. Linked clips are not renamed unless they are targets too (rename_clip renames them). Returns renamed_count and each clip with previous_name and name.',
    input: {
      ...seqRef,
      pattern: z.string().min(1).describe('New name pattern, e.g. "Shot {n}" or "{track} - {name}". Must not produce an empty name.'),
      start_number: z.number().int().optional().describe("First value of {n}. Default 1."),
      padding: z.number().int().min(1).max(8).optional().describe("Minimum digits of {n}, zero-padded (3 gives 001). Default 1."),
      clip_ids: z.array(z.string()).min(1).optional().describe("Exact clips to rename, in numbering order. When given, the filter arguments and all are ignored."),
      all: z.boolean().optional().describe("true = target every clip in the sequence; needed when neither clip_ids nor a filter is given. Default false."),
      ...clipFilter,
    },
    annotations: {},
  }),

  // ---- speed / interpolation -----------------------------------------------------------------
  tool({
    name: "get_clip_speed",
    group: "clips",
    title: "Get clip speed",
    description:
      "Read a clip's playback speed settings: speed as a multiplier (1 = 100 %, 2 = double speed), speed_percent, reversed, start/end/duration in sequence seconds, time_interpolation (frame_sampling, frame_blending or optical_flow) and frame_blend. The sequence is made active briefly to read the QE-only flags; the previously active sequence is restored.",
    input: { ...seqRef, ...clipRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_clip_speed",
    group: "clips",
    title: "Set clip speed",
    description:
      "Change a clip's playback speed (Speed/Duration). speed is a multiplier: 1 = 100 %, 2 = 200 %, 0.5 = 50 %. A faster clip gets shorter in proportion (2 halves it) and leaves a gap after it; nothing is rippled. A slower clip keeps its timeline duration, so it shows only the first part of its source: lengthen it afterwards with trim_clip_end to reveal the rest. " +
      "Reliable only on clips that show their whole source: on a trimmed or razored clip Premiere often applies a different speed, so the tool undoes the change and fails with UNSUPPORTED. Stills, adjustment layers and graphics have no speed (UNSUPPORTED). " +
      "Linked clips get the same speed unless include_linked is false; any Premiere refuses are listed in linked_not_changed. Use reverse_clip to only flip the direction. Leaves the sequence active. Returns the clip re-read after the change (speed, reversed, new duration), previous, and linked_changed.",
    input: {
      ...seqRef,
      ...clipRef,
      speed: z.number().min(0.01).max(100).describe("Speed multiplier: 1 = normal, 2 = twice as fast, 0.5 = half speed. Range 0.01 to 100."),
      reverse: z.boolean().optional().describe("true = play backwards, false = forwards. Omit to keep the clip's current direction."),
      include_linked: includeLinked("change", true),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "reverse_clip",
    group: "clips",
    title: "Reverse a clip",
    description:
      "Make a clip play backwards (or forwards again) while keeping its speed, its duration and the part of the source it shows. Works on trimmed clips too. Use set_clip_speed to change the speed as well. Linked clips are reversed with it unless include_linked is false; any Premiere refuses are listed in linked_not_changed. Stills and graphics cannot be reversed (UNSUPPORTED). Leaves the sequence active. Returns the clip re-read after the change, previous and linked_changed.",
    input: {
      ...seqRef,
      ...clipRef,
      reversed: z.boolean().optional().describe("true (default) = play backwards, false = play forwards."),
      include_linked: includeLinked("reverse", true),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_clip_frame_blend",
    group: "clips",
    title: "Set clip frame blending",
    description:
      "Turn frame blending on or off for a video clip. On is the same as time interpolation frame_blending; off returns the clip to frame_sampling. Use set_clip_time_interpolation to choose optical flow. Video clips only (BAD_ARGS for audio). Leaves the sequence active. Returns frame_blend and time_interpolation as read back.",
    input: {
      ...seqRef,
      ...clipRef,
      enabled: z.boolean().describe("true = frame blending on, false = off (frame sampling)."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_clip_time_interpolation",
    group: "clips",
    title: "Set clip time interpolation",
    description:
      "Choose how a video clip builds in-between frames when its speed or frame rate differs from the sequence: frame_sampling (repeat/drop frames), frame_blending (cross-fade frames) or optical_flow (synthesise frames from motion; slowest, smoothest for slow motion). Video clips only (BAD_ARGS for audio). Leaves the sequence active. Returns time_interpolation and frame_blend as read back.",
    input: {
      ...seqRef,
      ...clipRef,
      mode: z.enum(["frame_sampling", "frame_blending", "optical_flow"]).describe('Time interpolation mode: "frame_sampling", "frame_blending" or "optical_flow".'),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_clip_scale_to_frame_size",
    group: "clips",
    title: "Set clip Scale to Frame Size",
    description:
      "Turn the timeline option Scale to Frame Size on or off for a video clip. On resamples the clip to the sequence frame size (a 4K clip fills an HD frame at Scale 100). It does not change the Motion effect's Scale value (use set_clip_scale or fit_clip_to_frame for that). Video clips only (BAD_ARGS for audio). Leaves the sequence active. Returns scale_to_frame_size as read back.",
    input: {
      ...seqRef,
      ...clipRef,
      enabled: z.boolean().describe("true = scale the clip to the sequence frame size, false = original pixel size."),
    },
    annotations: { idempotent: true },
  }),

  // ---- linking -------------------------------------------------------------------------------
  tool({
    name: "link_clips",
    group: "clips",
    title: "Link clips",
    description:
      "Link timeline clips so they select and move together (Clip > Link): typically one video clip with one or more audio clips. Premiere refuses clips that already belong to another link group (unlink_clips them first) and clips on the same track. The timeline selection is replaced by the given clips and the sequence becomes active. Fails with FAILED, leaving the links as they were, if Premiere refuses. Returns the linked clips.",
    input: {
      ...seqRef,
      clip_ids: z.array(z.string()).min(2).describe("Ids of the clips to link (at least two)."),
    },
    annotations: {},
  }),
  tool({
    name: "unlink_clips",
    group: "clips",
    title: "Unlink clips",
    description:
      "Break the link between a clip and its linked partners (Clip > Unlink) so video and audio can be edited separately. Pass one clip of each link group to break; the whole group is unlinked. Clips without a link are reported in not_linked. The timeline selection is replaced and the sequence becomes active. Returns the clips that were unlinked.",
    input: {
      ...seqRef,
      clip_ids: z.array(z.string()).min(1).describe("Ids of clips whose link groups should be broken."),
    },
    annotations: {},
  }),
  tool({
    name: "get_linked_clips",
    group: "clips",
    title: "Get linked clips",
    description: "Return the clips linked to a timeline clip (for a video clip, usually its audio): is_linked, linked_count and linked. linked is empty and is_linked false for an unlinked clip.",
    input: { ...seqRef, ...clipRef },
    annotations: { readOnly: true },
  }),

  // ---- queries -------------------------------------------------------------------------------
  tool({
    name: "get_clip_details",
    group: "clips",
    title: "Get clip details",
    description:
      "Read one timeline clip's properties in a single call: position (sequence seconds), source_in/source_out, enabled, selected, speed, reversed, time interpolation, frame blend, Scale to Frame Size, adjustment layer / Motion Graphics Template flags, linked clip ids and the source project item. Use get_clip_source_info when only the source media matters, and get_clip_info for neighbours, gaps and effect names. Briefly activates the sequence to read the QE-only flags, then restores the previously active one.",
    input: { ...seqRef, ...clipRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_clip_source_info",
    group: "clips",
    title: "Get clip source info",
    description:
      "Describe where a timeline clip comes from: the source project item (id, name, bin path, kind), media file path, offline state, the part of the source the clip covers (source_in < source_out, in clip source time: seconds from the media start, speed already applied; a reversed clip plays that range backwards), the source item's own in/out points and duration, the clip's speed and direction, and whether it is an adjustment layer or a Motion Graphics template. source_range_exact is false for reversed clips: their range is derived from the item's out point and is off if the project item has an out mark. Clips without a project item (some graphics) return item null.",
    input: { ...seqRef, ...clipRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "find_clips",
    group: "clips",
    title: "Find clips in a sequence",
    description:
      "Search a sequence for clips. Combine any of: name pattern, track, source project item, media path, disabled, selected, adjustment layer, Motion Graphics template, minimum/maximum duration, time range. All given conditions must hold; with no condition every clip is returned. Results are in timeline order (start time, video before audio, track). Returns total (all matches), returned and clips (up to limit). Does not change the selection. list_clips is the simpler listing in track order; select_clips_by_name / set_clips_enabled / rename_clips take the same filters.",
    input: {
      ...seqRef,
      ...clipFilter,
      limit: z.number().int().min(1).max(5000).optional().describe("Maximum clips returned. Default 500."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "count_clips",
    group: "clips",
    title: "Count clips",
    description:
      "Count the clips of a sequence without listing them: totals for video and audio, per track (clip_count, disabled_count and total_duration in seconds), and per source project item (how many timeline clips use it, most used first). Use it to see which sources are used most or which tracks are empty.",
    input: { ...seqRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_clip_neighbors",
    group: "clips",
    title: "Get clip neighbours",
    description:
      "Return the previous and the next clip on the same track as a clip, with gap_before and gap_after in seconds (0 = the clips touch). previous/next are null at the ends of the track; gap_before is then the distance from the sequence start and gap_after is null. Use find_sequence_gaps for every gap of a sequence.",
    input: { ...seqRef, ...clipRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "select_clip_source_in_project",
    group: "clips",
    title: "Reveal clip source in Project panel",
    description:
      "Select the project item a timeline clip was made from in the Project panel (like Reveal in Project). Replaces the Project panel selection. Fails with NOT_FOUND if the clip has no project item. Returns the item and whether the Project panel selection now contains it.",
    input: { ...seqRef, ...clipRef },
    annotations: { idempotent: true },
  }),
  tool({
    name: "match_frame",
    group: "clips",
    title: "Match frame",
    description:
      "Find the source frame behind a timeline frame. For a timeline time (default: the playhead) and a clip (default: the enabled clip under that time on the highest video track, else the first audio clip there), return the source project item, media path and source_time: the position in the source media, in seconds from the media start, that plays at that timeline time. Clip speed and reverse are taken into account. exact is true for forward clips; for reversed clips it is false: the position is mirrored around the source length read from the project item's out point, so it can be a frame off, and is wrong if the item has an out mark. Computed from clip data: it does not open the Source Monitor or move the playhead (use open_in_source_monitor for that). Fails with NOT_FOUND if no clip is under the time, BAD_ARGS if the time is outside the given clip, UNSUPPORTED for a reversed clip whose media length cannot be read.",
    input: {
      ...seqRef,
      ...clipRef,
      time: z.number().min(0).optional().describe("Sequence time in seconds. Default: the playhead position."),
    },
    annotations: { readOnly: true },
  }),
];
