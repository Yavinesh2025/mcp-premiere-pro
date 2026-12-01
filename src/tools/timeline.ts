import { z } from "zod";
import { tool, type ToolDef } from "../registry.js";
import { seqRef, clipRef, itemRef, trackRef, trackType } from "../schemas.js";

/**
 * Group "timeline": structural editing. Placing, removing, moving, trimming, cutting and
 * re-timing clips, plus the clip queries those edits need. Clip properties (enable, rename,
 * speed, selection) live in "clips"; tracks in "tracks".
 *
 * Shared rules (repeated in the descriptions because a model reads one tool at a time):
 *  - every time is in seconds on the timeline unless the argument says "source";
 *  - times are snapped to the sequence's frame grid and the tool returns the real result;
 *  - clip ids stay valid across edits, clip_index values do not.
 */

const placeTracks = {
  video_track_index: z.number().int().min(0).optional().describe("0-based video track that receives the picture (0 = V1). Default 0."),
  audio_track_index: z.number().int().min(0).optional().describe("0-based audio track that receives the item's audio (0 = A1). Default 0."),
};

const sourceRange = {
  source_in: z.number().min(0).optional().describe("Start of the part of the source to use, in seconds from the media start. Default: the item's current in point (normally 0)."),
  source_out: z.number().min(0).optional().describe("End of the part of the source to use, in seconds from the media start. Default: the item's current out point (normally the media end; the default still duration for a still)."),
};

const includeLinked = (what: string) =>
  z.boolean().optional().describe(`Also ${what} the clips linked to this one (the audio of a video clip, or the video of an audio clip). Default true.`);

const optTrack = {
  track_type: trackType.optional().describe('Restrict to one track type: "video" or "audio". Omit for both.'),
  track_index: z.number().int().min(0).optional().describe("Restrict to one 0-based track index (needs track_type). Omit for every track of that type."),
};

const RIPPLE_REMOVE =
  "everything that starts at or after the removed clip's end, on all tracks, moves left by its length so the sequence stays in sync (a track where that would make clips collide is left alone and listed in tracks_not_rippled)";
const RIPPLE_TRIM =
  "everything that starts at or after the clip's old end, on all tracks, shifts by the change so the sequence stays in sync (a track where that would make clips collide is left alone and listed in tracks_not_rippled)";

/** Cut times handled by one host call of razor_at_times. */
const RAZOR_TIMES_PER_CALL = 4;
/** Items placed by one host call of add_clips_sequentially. */
const ITEMS_PER_CALL = 20;

export const tools: ToolDef[] = [
  // ---- placing ---------------------------------------------------------------------------
  tool({
    name: "insert_clip",
    group: "timeline",
    title: "Insert clip (ripple)",
    description:
      "Insert a project item into a sequence at a time and push everything from that time onwards later by the item's length, on ALL tracks (clips that span the time are cut there), so the whole sequence stays in sync. " +
      "With ripple_all_tracks=false only the tracks that receive material are pushed (what Premiere's scripting insert does natively). " +
      "Picture goes to video_track_index and the item's audio, linked to it, to audio_track_index. Optionally use only part of the source (source_in / source_out, seconds of source time). " +
      "Use overwrite_clip to replace what is there without shifting, place_clip_on_track to touch exactly one track, append_clip to add at the end. " +
      "Returns the clips that were created (video and linked audio) and the sequence duration before and after.",
    input: {
      ...seqRef,
      ...itemRef,
      time: z.number().min(0).describe("Timeline position of the insert, in seconds. Snapped to a frame."),
      ...placeTracks,
      ripple_all_tracks: z.boolean().optional().describe("Push the later clips of every track (default true). false pushes only the tracks that receive material."),
      ...sourceRange,
    },
  }),
  tool({
    name: "overwrite_clip",
    group: "timeline",
    title: "Overwrite clip",
    description:
      "Place a project item in a sequence at a time, replacing whatever occupies that span on the tracks that receive material; nothing else moves. " +
      "Picture goes to video_track_index and the item's audio, linked to it, to audio_track_index. Optionally use only part of the source (source_in / source_out, seconds of source time). " +
      "Use insert_clip to push later material right instead, place_clip_on_track for a single track. Returns the created clips and the sequence duration.",
    input: {
      ...seqRef,
      ...itemRef,
      time: z.number().min(0).describe("Timeline position where the clip starts, in seconds. Snapped to a frame."),
      ...placeTracks,
      ...sourceRange,
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "append_clip",
    group: "timeline",
    title: "Append clip at the end",
    description:
      "Place a project item right after the last clip of the tracks it lands on: the picture goes to video_track_index, the audio (linked) to audio_track_index, and the clip starts at the later of the ends of the tracks that really receive material " +
      "(a still or a silent video only looks at the video track, a sound file only at the audio track). With after_sequence_end=true it starts after the last clip of the whole sequence instead. " +
      "Nothing is overwritten or shifted. Returns the start time used, the created clips and the sequence duration.",
    input: {
      ...seqRef,
      ...itemRef,
      ...placeTracks,
      after_sequence_end: z.boolean().optional().describe("Start after the last clip of ANY track instead of the tracks the item lands on. Default false."),
      ...sourceRange,
    },
  }),
  tool({
    name: "add_clips_sequentially",
    group: "timeline",
    title: "Add several clips back to back",
    description:
      "Place several project items one after another starting at a time (default: the later of the ends of the two target tracks), each clip starting where the previous one ended. " +
      "Picture goes to video_track_index, audio (linked to its picture) to audio_track_index. " +
      'mode "overwrite" (default) replaces what is in the way on the target tracks; mode "insert" pushes later material right on all tracks. ' +
      "Use it to assemble a rough cut or a slideshow in one call. Returns the created clips in order (each with the index of its item as order), the time where the next clip would start and the sequence duration.",
    input: {
      ...seqRef,
      item_ids: z.array(z.string()).min(1).max(500).describe("Project item ids in playback order. An id may repeat."),
      start_time: z.number().min(0).optional().describe("Timeline start of the first clip, in seconds. Default: the later of the ends of the two target tracks."),
      ...placeTracks,
      mode: z.enum(["overwrite", "insert"]).optional().describe('"overwrite" (default) or "insert".'),
      still_duration: z.number().positive().optional().describe("Length given to each still image, in seconds. Default: Premiere's default still duration. Ignored for video and audio items."),
    },
    // Placed in short batches so one host call never keeps Premiere's script engine busy for long.
    handler: async (args, ctx) => {
      const clips: unknown[] = [];
      let startTime: number | undefined = args.start_time;
      let first: number | null = null;
      let last: any = null;
      for (let i = 0; i < args.item_ids.length; i += ITEMS_PER_CALL) {
        last = await ctx.host("add_clips_sequentially", { ...args, item_ids: args.item_ids.slice(i, i + ITEMS_PER_CALL), start_time: startTime }, { timeoutMs: 120000 });
        for (const c of last.clips) clips.push({ ...c, order: c.order + i });
        if (first === null) first = last.start_time;
        startTime = last.next_time;
      }
      return { start_time: first, next_time: last.next_time, items_placed: args.item_ids.length, mode: last.mode, clips, sequence_duration: last.sequence_duration };
    },
  }),
  tool({
    name: "place_clip_on_track",
    group: "timeline",
    title: "Place clip on one track",
    description:
      "Put a project item on exactly one track at a time, replacing what occupies that span on that track (mode \"insert\" pushes that track's later clips right instead). " +
      "On a video track only the picture is placed and on an audio track only the sound, and no other track is touched (linked=false, the default). " +
      "With linked=true the item's other half is placed too, linked, on the track with the same number of the other type (V2 with A2), overwriting what is there. " +
      "Use it for B-roll, overlays, music beds. Fails with BAD_ARGS when the item has no media of the track's type. Returns the created clips.",
    input: {
      ...seqRef,
      ...itemRef,
      ...trackRef,
      time: z.number().min(0).describe("Timeline position where the clip starts, in seconds. Snapped to a frame."),
      mode: z.enum(["overwrite", "insert"]).optional().describe('"overwrite" (default) or "insert".'),
      linked: z.boolean().optional().describe("Also place the item's linked audio (or video) on the same-numbered track of the other type. Default false: only the requested track receives a clip."),
      ...sourceRange,
    },
    annotations: { destructive: true },
  }),

  // ---- removing --------------------------------------------------------------------------
  tool({
    name: "remove_clip",
    group: "timeline",
    title: "Remove clip",
    description:
      "Remove one clip from the timeline. ripple=false (default) leaves a gap. ripple=true closes it: " + RIPPLE_REMOVE + ". " +
      "ripple=true is the tool for a ripple delete. include_linked (default true) removes the linked audio/video clips too. Use remove_clips for several clips, lift_range / extract_range for a time span. " +
      "Returns what was removed and the sequence duration before and after.",
    input: {
      ...seqRef,
      ...clipRef,
      ripple: z.boolean().optional().describe("Close the gap the clip leaves. Default false."),
      include_linked: includeLinked("remove"),
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "remove_clips",
    group: "timeline",
    title: "Remove several clips",
    description:
      "Remove several clips in one call, by clip id. ripple=false (default) leaves gaps. ripple=true closes each gap: " + RIPPLE_REMOVE + ". include_linked (default true) also removes their linked audio/video clips. " +
      "Ids that no longer exist are reported in not_found instead of failing the call. Returns the removed clips and the sequence duration.",
    input: {
      ...seqRef,
      clip_ids: z.array(z.string()).min(1).max(2000).describe("Clip ids to remove (from list_clips)."),
      ripple: z.boolean().optional().describe("Close the gaps the clips leave. Default false."),
      include_linked: includeLinked("remove"),
    },
    annotations: { destructive: true },
  }),
  // ---- moving ----------------------------------------------------------------------------
  tool({
    name: "move_clip",
    group: "timeline",
    title: "Move clip in time",
    description:
      "Move a clip along its track: by a relative amount (delta, seconds; negative = earlier) or to an absolute timeline start (start, seconds). Pass exactly one of them. " +
      "The clip keeps its duration, source range and effects; material already at the destination on that track is overwritten (covered clips are trimmed or removed). " +
      "include_linked (default true) moves the linked audio/video clips by the same amount. Use move_clips for several clips, move_clip_to_track to change track. Returns the clip at its new position.",
    input: {
      ...seqRef,
      ...clipRef,
      delta: z.number().optional().describe("Shift in seconds; negative moves earlier."),
      start: z.number().min(0).optional().describe("New timeline start of the clip, in seconds."),
      include_linked: includeLinked("move"),
    },
  }),
  tool({
    name: "move_clips",
    group: "timeline",
    title: "Move several clips in time",
    description:
      "Shift several clips by the same amount (delta, seconds; negative = earlier) in one call, keeping their distances to each other. " +
      "Material already at the destinations is overwritten (covered clips are trimmed or removed), except clips that are part of the move. " +
      "include_linked (default true) moves the linked audio/video clips too. Ids that do not exist are listed in not_found. " +
      "To shift everything after a point use insert_gap or extract_range. Returns the moved clips at their new positions.",
    input: {
      ...seqRef,
      clip_ids: z.array(z.string()).min(1).max(2000).describe("Clip ids to move (from list_clips)."),
      delta: z.number().describe("Shift in seconds; negative moves earlier. Snapped to a frame."),
      include_linked: includeLinked("move"),
    },
    timeoutMs: 120000,
  }),
  tool({
    name: "move_clip_to_track",
    group: "timeline",
    title: "Move clip to another track",
    description:
      "Move a clip to another track of the same type (video to video, audio to audio), optionally to a new start time as well. " +
      "The clip keeps its source range, effects and duration; material at the destination is overwritten (covered clips are trimmed or removed). " +
      "Linked clips on other tracks stay where they are and stay linked. Use move_clip to move along the same track. Returns the clip on its new track.",
    input: {
      ...seqRef,
      ...clipRef,
      target_track_index: z.number().int().min(0).describe("0-based index of the destination track, same type as the clip's track."),
      start: z.number().min(0).optional().describe("New timeline start in seconds. Default: keep the current start."),
    },
  }),

  // ---- trimming --------------------------------------------------------------------------
  tool({
    name: "trim_clip_start",
    group: "timeline",
    title: "Trim clip start",
    description:
      "Move the head (left edge) of a clip while its end stays where it is: the clip gets shorter or longer and its source in point changes by the same amount, so the picture does not shift in time. " +
      "Pass time (new timeline start, seconds) or delta (seconds; positive trims material off, negative extends). Neighbouring clips do not move: extending stops at the previous clip and at the first frame of the source. " +
      "include_linked (default true) trims the linked audio/video clips the same way. Returns the trimmed clip with its real new start.",
    input: {
      ...seqRef,
      ...clipRef,
      time: z.number().min(0).optional().describe("New timeline start of the clip, in seconds."),
      delta: z.number().optional().describe("Change of the start in seconds; positive makes the clip shorter."),
      include_linked: includeLinked("trim"),
    },
  }),
  tool({
    name: "trim_clip_end",
    group: "timeline",
    title: "Trim clip end",
    description:
      "Move the tail (right edge) of a clip while its start stays where it is; the source out point changes with it. " +
      "Pass time (new timeline end, seconds) or delta (seconds; negative trims material off, positive extends). Without ripple neighbouring clips do not move and the clip stops growing at the next clip. " +
      "With ripple=true " + RIPPLE_TRIM + ". Extending always stops at the end of the source media. " +
      "include_linked (default true) trims the linked audio/video clips the same way. Returns the trimmed clip with its real new end.",
    input: {
      ...seqRef,
      ...clipRef,
      time: z.number().min(0).optional().describe("New timeline end of the clip, in seconds."),
      delta: z.number().optional().describe("Change of the end in seconds; negative makes the clip shorter."),
      ripple: z.boolean().optional().describe("Shift all later clips on every track by the change so no gap or overlap appears. Default false."),
      include_linked: includeLinked("trim"),
    },
  }),
  tool({
    name: "set_clip_in_out",
    group: "timeline",
    title: "Set clip source in/out",
    description:
      "Choose which part of the source a timeline clip plays: source_in and/or source_out in seconds from the media start. The clip's timeline start stays put and its duration becomes source_out - source_in, " +
      "so the end moves (later clips are not shifted). To keep the duration and only change the content use slip_clip. Linked clips are not changed. Returns the clip.",
    input: {
      ...seqRef,
      ...clipRef,
      source_in: z.number().min(0).optional().describe("New source in point, seconds from the media start."),
      source_out: z.number().min(0).optional().describe("New source out point, seconds from the media start."),
    },
  }),
  tool({
    name: "set_clip_duration",
    group: "timeline",
    title: "Set clip duration",
    description:
      "Make a clip exactly duration seconds long by moving its end (the start and source in point stay; speed does not change). " +
      "ripple=false (default) leaves a gap when shortening and stops at the next clip when lengthening. With ripple=true " + RIPPLE_TRIM + ". " +
      "Video and audio cannot grow past the end of their source media (stills can): the result reports the real duration. " +
      "include_linked (default true) applies the same to the linked audio/video clips. For many clips use set_clips_duration. Returns the clip.",
    input: {
      ...seqRef,
      ...clipRef,
      duration: z.number().positive().describe("New length of the clip on the timeline, in seconds. Snapped to a frame."),
      ripple: z.boolean().optional().describe("Shift all later clips on every track by the change. Default false."),
      include_linked: includeLinked("resize"),
    },
  }),
  tool({
    name: "set_clip_bounds",
    group: "timeline",
    title: "Set clip start and end",
    description:
      "Set both timeline edges of a clip: start and end in seconds. Each edge is trimmed (the picture does not shift in time: the source in/out follow the edges), neighbours do not move. " +
      "An edge stops at the neighbouring clip and at the limits of the source media, so check the returned start and end. " +
      "To move a clip without trimming use move_clip. include_linked (default true) applies the same edges to the linked audio/video clips. Returns the clip.",
    input: {
      ...seqRef,
      ...clipRef,
      start: z.number().min(0).describe("New timeline start, in seconds."),
      end: z.number().positive().describe("New timeline end, in seconds. Must be after start."),
      include_linked: includeLinked("trim"),
    },
  }),
  tool({
    name: "set_clips_duration",
    group: "timeline",
    title: "Set duration of many clips",
    description:
      "Give many clips the same length in one call, e.g. make every still 3 s. Choose the clips with clip_ids, or with a track (track_type + track_index), optionally only stills (stills_only=true). " +
      "ripple=true (default) keeps the timeline contiguous and in sync: after each changed clip, all later clips on every track shift by that clip's change " +
      "(a track where that would make clips collide is left alone and listed in tracks_not_rippled). ripple=false only moves each clip's end (a clip stops growing at the next clip). " +
      "Linked audio/video clips get the same duration when include_linked is true (default). Video and audio clips cannot grow beyond their source media. Returns every changed clip.",
    input: {
      ...seqRef,
      duration: z.number().positive().describe("New length of each clip, in seconds. Snapped to a frame."),
      clip_ids: z.array(z.string()).min(1).max(2000).optional().describe("Clips to change. Omit to select by track."),
      track_type: trackType.optional().describe('Track type when selecting by track. Default "video".'),
      track_index: z.number().int().min(0).optional().describe("0-based track index when selecting by track. Omit for every track of track_type."),
      stills_only: z.boolean().optional().describe("Only change clips whose source is a still image. Default false."),
      ripple: z.boolean().optional().describe("Shift all later clips on every track after each changed clip. Default true."),
      include_linked: includeLinked("resize"),
    },
    timeoutMs: 180000,
  }),

  // ---- cutting ---------------------------------------------------------------------------
  tool({
    name: "split_clip",
    group: "timeline",
    title: "Split clip at a time",
    description:
      "Cut one clip in two at a timeline time (seconds, must fall inside the clip, not on an edge). include_linked (default true) cuts the linked audio/video clips at the same time so both halves stay in sync. " +
      "The left halves stay linked to each other and so do the right halves. Other clips are untouched. Use razor_track / razor_all_tracks to cut whole tracks. Returns both halves (left, right) and the halves of the linked clips.",
    input: {
      ...seqRef,
      ...clipRef,
      time: z.number().min(0).describe("Timeline time of the cut, in seconds. Snapped to a frame."),
      include_linked: includeLinked("cut"),
    },
  }),
  tool({
    name: "razor_track",
    group: "timeline",
    title: "Razor one track",
    description:
      "Cut one track at a timeline time (seconds): the clip under that time on that track is split in two. Nothing happens when the time falls in a gap or on an existing edit. " +
      "Returns whether a cut was made and the clips on both sides of it.",
    input: {
      ...seqRef,
      ...trackRef,
      time: z.number().min(0).describe("Timeline time of the cut, in seconds. Snapped to a frame."),
    },
  }),
  tool({
    name: "razor_all_tracks",
    group: "timeline",
    title: "Razor all tracks",
    description:
      "Cut every video and audio track at a timeline time (seconds), like Add Edit to All Tracks; linked audio and video stay linked half by half. With targeted_only=true only the tracks whose target toggle is on are cut (Add Edit). " +
      "Returns the number of cuts made and the clips that now start at that time.",
    input: {
      ...seqRef,
      time: z.number().min(0).describe("Timeline time of the cut, in seconds. Snapped to a frame."),
      targeted_only: z.boolean().optional().describe("Cut only targeted tracks. Default false (all tracks)."),
    },
  }),
  tool({
    name: "razor_at_times",
    group: "timeline",
    title: "Razor at several times",
    description:
      "Make cuts at several timeline times (seconds) in one call, on every track or on one track (track_type + track_index). Use it to chop a sequence on beats, markers or scene changes. " +
      "Times in gaps or on existing edits make no cut. Returns the number of cuts made per time and the clip count afterwards.",
    input: {
      ...seqRef,
      times: z.array(z.number().min(0)).min(1).max(500).describe("Timeline times of the cuts, in seconds. Each is snapped to a frame."),
      ...optTrack,
    },
    // The razor is a QE call: keep each host call short (a long QE loop can hang Premiere's script engine).
    handler: async (args, ctx) => {
      const times = [...new Set(args.times)].sort((x, y) => x - y);
      const results: unknown[] = [];
      let cuts = 0;
      let totalClips = 0;
      for (let i = 0; i < times.length; i += RAZOR_TIMES_PER_CALL) {
        const part = await ctx.host("razor_at_times", { ...args, times: times.slice(i, i + RAZOR_TIMES_PER_CALL) }, { timeoutMs: 60000 });
        cuts += part.cuts;
        totalClips = part.total_clips;
        results.push(...part.results);
      }
      return { cuts, results, total_clips: totalClips };
    },
  }),

  // ---- duplicate / replace ----------------------------------------------------------------
  tool({
    name: "duplicate_clip",
    group: "timeline",
    title: "Duplicate clip",
    description:
      "Copy a timeline clip to another time and/or another track of the same type, with its source range, effects, keyframes and speed (like Alt-dragging it). Default time: right after the original; default track: the original's. " +
      'mode "overwrite" (default) replaces what is at the destination, "insert" pushes that track\'s later clips right. Only the addressed clip is copied: duplicate its linked audio/video with a second call. ' +
      "Returns the new clip, the original and effects_copied (false only if Premiere could not copy and the source was placed again without effects).",
    input: {
      ...seqRef,
      ...clipRef,
      time: z.number().min(0).optional().describe("Timeline start of the copy, in seconds. Default: the end of the original clip."),
      target_track_index: z.number().int().min(0).optional().describe("0-based track for the copy (same type as the original). Default: the original's track."),
      mode: z.enum(["overwrite", "insert"]).optional().describe('"overwrite" (default) or "insert".'),
    },
  }),
  tool({
    name: "replace_clip_media",
    group: "timeline",
    title: "Replace clip source",
    description:
      "Swap the source of a timeline clip for another project item while keeping its track, timeline start and duration. The new source is used from source_in (default: the same source in point as before). " +
      "Fails when the new item is too short to fill the clip. Linked clips are not changed. Returns the clip with its new source.",
    input: {
      ...seqRef,
      ...clipRef,
      new_item_id: z.string().optional().describe("Id of the project item to use as the new source. Preferred."),
      new_item_path: z.string().optional().describe('Project panel path of the new source, e.g. "Footage/take2.mp4".'),
      new_item_name: z.string().optional().describe("Name of the new source item; the first match is used."),
      source_in: z.number().min(0).optional().describe("Source time of the new item at the clip's first frame, in seconds. Default: the clip's current source in point."),
    },
    annotations: { destructive: true },
  }),

  // ---- slip / slide / roll ---------------------------------------------------------------
  tool({
    name: "slip_clip",
    group: "timeline",
    title: "Slip clip",
    description:
      "Slip a clip: change which part of the source it shows without moving or resizing it on the timeline. offset is in seconds: positive shows later source material (source in and out both increase). " +
      "Needs unused source media (handles) in that direction. include_linked (default true) slips the linked audio/video clips too. Returns the clip with its new source in/out and the offset actually applied.",
    input: {
      ...seqRef,
      ...clipRef,
      offset: z.number().describe("Seconds to shift the source range; positive = later source material. Snapped to a frame."),
      include_linked: includeLinked("slip"),
    },
  }),
  tool({
    name: "slide_clip",
    group: "timeline",
    title: "Slide clip",
    description:
      "Slide a clip between its neighbours: the clip moves by offset seconds (positive = later) keeping its content and duration, while the previous clip's end and the next clip's start are trimmed to follow, so the total length does not change. " +
      "Needs clips touching it on both sides with enough source media (BAD_ARGS otherwise). include_linked (default true) slides the linked audio/video clips too. Returns the clip, its two neighbours and the offset actually applied.",
    input: {
      ...seqRef,
      ...clipRef,
      offset: z.number().describe("Seconds to move the clip; positive = later. Snapped to a frame."),
      include_linked: includeLinked("slide"),
    },
  }),
  tool({
    name: "roll_edit",
    group: "timeline",
    title: "Roll an edit point",
    description:
      "Roll the edit point at one edge of a clip: the cut between this clip and its neighbour moves by offset seconds (positive = later) - one clip gets longer, the other shorter, nothing else moves. " +
      'edge "start" rolls the cut with the previous clip, "end" (default) the cut with the next clip. Needs source media on the clip that grows. include_linked (default true) rolls the same cut on the linked clips. ' +
      "Returns both clips around the edit.",
    input: {
      ...seqRef,
      ...clipRef,
      offset: z.number().describe("Seconds to move the edit point; positive = later. Snapped to a frame."),
      edge: z.enum(["start", "end"]).optional().describe('Which edge of the clip to roll. Default "end".'),
      include_linked: includeLinked("roll"),
    },
  }),

  // ---- ranges and gaps -------------------------------------------------------------------
  tool({
    name: "lift_range",
    group: "timeline",
    title: "Lift a time range",
    description:
      "Remove everything between two timeline times (seconds) and leave the gap: clips crossing a boundary are cut there, the part inside the range is deleted, nothing shifts. " +
      "Works on every track, or on one track type / one track. Use extract_range to close the gap as well. Returns the removed clip count and the sequence duration.",
    input: {
      ...seqRef,
      start: z.number().min(0).describe("Start of the range, in seconds."),
      end: z.number().positive().describe("End of the range, in seconds."),
      ...optTrack,
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "extract_range",
    group: "timeline",
    title: "Extract a time range",
    description:
      "Remove everything between two timeline times (seconds) on ALL tracks and close the gap: clips crossing a boundary are cut there, the inside is deleted and all later material moves left by the range length. " +
      "Use lift_range to keep the gap. Returns the removed clip count, the shift applied and the sequence duration before and after.",
    input: {
      ...seqRef,
      start: z.number().min(0).describe("Start of the range, in seconds."),
      end: z.number().positive().describe("End of the range, in seconds."),
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "insert_gap",
    group: "timeline",
    title: "Insert a gap",
    description:
      "Open empty space on all tracks: everything at or after time moves later by duration seconds, and a clip that spans the time is cut there (its second part moves). " +
      "Use it to make room before inserting material by hand. Returns the number of clips moved and the sequence duration.",
    input: {
      ...seqRef,
      time: z.number().min(0).describe("Timeline time where the gap starts, in seconds."),
      duration: z.number().positive().describe("Length of the gap, in seconds."),
    },
  }),
  tool({
    name: "close_gap_at",
    group: "timeline",
    title: "Close the gap at a time",
    description:
      "Close the empty space that contains a timeline time on one track: the clips after it on that track move left until they touch the previous clip (or time 0). " +
      "Only that track moves; with include_linked=true the linked audio/video clips of the moved clips move by the same amount when they have room (those that do not are listed in linked_not_moved). " +
      "Fails with NOT_FOUND when a clip occupies that time or nothing follows it. Returns the gap that was closed and the number of clips moved.",
    input: {
      ...seqRef,
      ...trackRef,
      time: z.number().min(0).describe("Any timeline time inside the gap, in seconds."),
      include_linked: z.boolean().optional().describe("Move the linked clips on other tracks by the same amount to keep sync. Default false."),
    },
  }),
  tool({
    name: "close_all_gaps",
    group: "timeline",
    title: "Close all gaps",
    description:
      'Remove empty space between clips. mode "per_track" (default) packs each selected track on its own: every clip moves left until it touches the previous one (linked audio and video can lose sync if their tracks have different gaps). ' +
      'mode "together" removes only the time ranges that are empty on every track and shifts all tracks by the same amount, so sync is kept. ' +
      "Select one track with track_type + track_index, one type with track_type, or everything by default. Returns the gaps closed and the sequence duration before and after.",
    input: {
      ...seqRef,
      ...optTrack,
      mode: z.enum(["per_track", "together"]).optional().describe('"per_track" (default) or "together".'),
      include_leading: z.boolean().optional().describe("Also close the empty space before the first clip. Default true."),
    },
  }),

  // ---- queries ---------------------------------------------------------------------------
  tool({
    name: "get_clip_info",
    group: "timeline",
    title: "Get clip info",
    description:
      "Everything about one timeline clip: id, name, track, timeline start/end/duration (seconds and frames), source in/out, speed, disabled, selected, its source project item (name, path, media file), " +
      "the linked clips, the neighbouring clips and gaps on its track, and the names of its effect components.",
    input: { ...seqRef, ...clipRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "list_clips",
    group: "timeline",
    title: "List clips",
    description:
      "List the clips of a sequence in track and time order, with optional filters: track_type, track_index, name_contains (case-insensitive) or name_regex, item_id (clips made from one project item), disabled_only. " +
      "Each clip has its id, track, start/end/duration and source in/out in seconds. Address clips by clip_id: clip_index is Premiere's internal position, which is not always the time order after clips were moved. " +
      "Use get_clips_in_range or get_clip_at_time to query by time.",
    input: {
      ...seqRef,
      ...optTrack,
      name_contains: z.string().optional().describe("Keep clips whose name contains this text (case-insensitive)."),
      name_regex: z.string().optional().describe("Keep clips whose name matches this regular expression (case-insensitive)."),
      item_id: z.string().optional().describe("Keep clips whose source is this project item id."),
      disabled_only: z.boolean().optional().describe("Keep only disabled clips. Default false."),
      limit: z.number().int().min(1).max(5000).optional().describe("Maximum clips returned. Default 1000."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_clip_at_time",
    group: "timeline",
    title: "Get clips at a time",
    description:
      "Find the clips under a timeline time (seconds): one per track that has a clip there, optionally limited to a track type or one track. A clip covers its start but not its end. " +
      "Returns the clips with video tracks from top to bottom first (the first video clip is the one visible when nothing above is transparent), and the offset into each clip.",
    input: {
      ...seqRef,
      time: z.number().min(0).describe("Timeline time, in seconds."),
      ...optTrack,
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_clips_in_range",
    group: "timeline",
    title: "Get clips in a time range",
    description:
      "List the clips that overlap a timeline range (start to end, seconds), optionally limited to a track type or one track. With fully_inside=true only clips that lie completely inside the range are returned. " +
      "Each clip reports how many seconds of it fall inside the range.",
    input: {
      ...seqRef,
      start: z.number().min(0).describe("Start of the range, in seconds."),
      end: z.number().positive().describe("End of the range, in seconds."),
      ...optTrack,
      fully_inside: z.boolean().optional().describe("Only clips that start and end inside the range. Default false."),
    },
    annotations: { readOnly: true },
  }),
];
