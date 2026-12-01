import { z } from "zod";
import { tool, type ToolDef } from "../registry.js";
import { seqRef, clipRef, itemRef, filePath } from "../schemas.js";
import { assertPremiereMediaFile } from "../lib/media-extensions.js";

const editPointScope = {
  targeted_only: z
    .boolean()
    .optional()
    .describe("true = only consider clips on targeted tracks (what Premiere's Up/Down arrow keys do). Default false: every track."),
  track_type: z.enum(["video", "audio", "both"]).optional().describe('Only consider tracks of this type: "video", "audio" or "both". Omit for "both".'),
};

/** Group "navigation": playhead, edit points, timeline playback and the Source Monitor. */
export const tools: ToolDef[] = [
  tool({
    name: "get_playhead_position",
    group: "navigation",
    title: "Get playhead position",
    description:
      "Return where the playhead (current-time indicator) of a sequence is: seconds from the sequence start, frame number (0-based, at the sequence " +
      "frame rate), and the timecode as the timeline ruler shows it (display format plus start timecode), plus the sequence duration in seconds and fps.",
    input: { ...seqRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_playhead_position",
    group: "navigation",
    title: "Set playhead position",
    description:
      "Move the playhead of a sequence to a time in seconds, snapped to the nearest frame. Returns the position read back " +
      "as seconds, frame and timecode. Use set_playhead_timecode for a timecode string, move_playhead_by_frames for relative steps, go_to_clip to park on a clip.",
    input: {
      ...seqRef,
      time: z.number().min(0).describe("Timeline position, in seconds from the sequence start."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_playhead_timecode",
    group: "navigation",
    title: "Set playhead by timecode",
    description:
      "Move the playhead of a sequence to a timecode written the way the timeline ruler shows it: in the sequence's display format and counted from its start timecode. " +
      'For example "00:00:04:10" is hours:minutes:seconds:frames. Fails with BAD_ARGS ' +
      "for a string that is not a valid timecode or lies before the sequence start. Makes the sequence active. Returns the position read back as seconds, frame and timecode. Use set_playhead_position for seconds.",
    input: {
      ...seqRef,
      timecode: z
        .string()
        .min(1)
        .max(24)
        .describe('Timecode as shown on the timeline ruler, e.g. "00:00:04:10" (";" separators for drop-frame sequences), up to 24 characters.'),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "move_playhead_by_frames",
    group: "navigation",
    title: "Step playhead by frames",
    description:
      "Move the playhead of a sequence forward (positive) or backward (negative) by a number of frames, like the Left/Right arrow keys. " +
      "It stops at the sequence start (not at the end). Returns the new position as seconds, frame and timecode, and frames_moved (the steps actually taken).",
    input: {
      ...seqRef,
      frames: z.number().int().describe("Whole frames to move at the sequence frame rate: positive = later, negative = earlier."),
    },
  }),
  tool({
    name: "go_to_sequence_start",
    group: "navigation",
    title: "Go to sequence start",
    description: "Move the playhead to the start of a sequence (time 0, like the Home key). Returns the position read back as seconds, frame and timecode.",
    input: { ...seqRef },
    annotations: { idempotent: true },
  }),
  tool({
    name: "go_to_sequence_end",
    group: "navigation",
    title: "Go to sequence end",
    description:
      "Move the playhead to the end of a sequence, where its last clip ends (like the End key). Returns the position read back as seconds, frame and timecode.",
    input: { ...seqRef },
    annotations: { idempotent: true },
  }),
  tool({
    name: "list_edit_points",
    group: "navigation",
    title: "List edit points",
    description:
      "List every edit point of a sequence: the distinct times where any clip starts or ends (including the start and end of gaps), in time order. Each point " +
      "has seconds, frame, timecode and video_tracks / audio_tracks: the indices of the tracks with a clip boundary there. " +
      "Optionally limited to targeted tracks or one track type. Use list_cuts for butt-joined cuts on one track (transition points).",
    input: { ...seqRef, ...editPointScope },
    annotations: { readOnly: true },
  }),
  tool({
    name: "go_to_next_edit_point",
    group: "navigation",
    title: "Go to next edit point",
    description:
      "Move the playhead to the first edit point (clip start or end) more than half a frame after its current position, like the Down arrow key. " +
      "Returns moved=false and leaves the playhead alone when there is none. Returns the position read back, the previous position (from, seconds) and the edit point.",
    input: { ...seqRef, ...editPointScope },
  }),
  tool({
    name: "go_to_previous_edit_point",
    group: "navigation",
    title: "Go to previous edit point",
    description:
      "Move the playhead to the last edit point (clip start or end) more than half a frame before its current position, like the Up arrow key. " +
      "Returns moved=false and leaves the playhead alone when there is none. Returns the position read back, the previous position (from, seconds) and the edit point.",
    input: { ...seqRef, ...editPointScope },
  }),
  tool({
    name: "get_clips_at_playhead",
    group: "navigation",
    title: "Get clips at playhead",
    description:
      "Return the clips under the playhead (or under `time`) on every track of a sequence, at most one per track, topmost " +
      "video track first, then audio in track order. A clip covers its start but not its end. Each clip has clip_id, track, start/end, offset (seconds into the clip) and source_time (position in the source media, seconds). " +
      "get_clip_at_time does the same for a given time with a track filter.",
    input: {
      ...seqRef,
      time: z.number().min(0).optional().describe("Timeline time to inspect instead of the playhead, in seconds from the sequence start. Omit to use the playhead."),
      track_type: z.enum(["video", "audio", "both"]).optional().describe('Only look at tracks of this type: "video", "audio" or "both". Omit for "both".'),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "go_to_clip",
    group: "navigation",
    title: "Go to clip",
    description:
      "Move the playhead of a sequence to a timeline clip: its start, its end (the first frame after the clip), its " +
      "last frame or its middle (snapped to a frame). Returns the position read back, the edge used and the clip. Use go_to_next_edit_point to step through cuts instead.",
    input: {
      ...seqRef,
      ...clipRef,
      edge: z
        .enum(["start", "end", "last_frame", "middle"])
        .optional()
        .describe('Where on the clip to park the playhead: "start", "end" (one frame past the last frame), "last_frame" or "middle". Default "start".'),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "play_timeline",
    group: "navigation",
    title: "Play timeline",
    description:
      "Start playback of a sequence in the Program Monitor from the playhead (or from `from`). The sequence is made active first. The call returns at once; playback runs in real " +
      "time inside Premiere until stop_playback is called or the sequence ends. Returns the starting position and playing=true.",
    input: {
      ...seqRef,
      from: z.number().min(0).optional().describe("Move the playhead here before playing, in seconds from the sequence start. Omit to play from the current position."),
    },
  }),
  tool({
    name: "stop_playback",
    group: "navigation",
    title: "Stop playback",
    description: "Stop timeline playback started by play_timeline (or by the user). The sequence arguments only choose whose playhead position is returned. Returns that position after stopping and playing=false.",
    input: { ...seqRef },
    annotations: { idempotent: true },
  }),
  tool({
    name: "open_in_source_monitor",
    group: "navigation",
    title: "Open item in Source Monitor",
    description:
      "Open a project item (clip, still, audio file or sequence) in the Source Monitor. A bin fails with BAD_ARGS. Returns the Source Monitor state with the item now loaded. " +
      "Use open_file_in_source_monitor for a file on disk that is not in the project.",
    input: { ...itemRef },
  }),
  tool({
    name: "open_file_in_source_monitor",
    group: "navigation",
    title: "Open file in Source Monitor",
    description:
      "Open a media file from disk in the Source Monitor without importing it into the project. The file must exist (FILE_NOT_FOUND otherwise). Returns the Source Monitor state: the name and media path of what it shows, with item_id=null and in_project=false. Use open_in_source_monitor for a project item, import_files to add the file to the project.",
    input: {
      path: filePath("Media file to open (a video, audio or image type Premiere reads; others fail with UNSUPPORTED_FILE)"),
    },
    // Checked on the server first: a file Premiere cannot read would open a blocking modal dialog.
    handler: async (args, ctx) => {
      assertPremiereMediaFile(args.path);
      return ctx.host("open_file_in_source_monitor", { path: args.path });
    },
  }),
  tool({
    name: "close_source_monitor_clip",
    group: "navigation",
    title: "Close Source Monitor clip",
    description:
      "Close the clip currently shown in the Source Monitor. If other clips are still open there, the next one becomes visible. " +
      "An empty Source Monitor is not an error (closed=null). Returns what was closed and what is loaded afterwards. Use close_all_source_monitor_clips to empty it.",
    input: {},
  }),
  tool({
    name: "close_all_source_monitor_clips",
    group: "navigation",
    title: "Close all Source Monitor clips",
    description: "Close every clip open in the Source Monitor, leaving it empty. Returns was_loaded (whether anything was open) and loaded=false when it is empty afterwards.",
    input: {},
    annotations: { idempotent: true },
  }),
  tool({
    name: "play_source_monitor",
    group: "navigation",
    title: "Play Source Monitor",
    description:
      "Play the clip loaded in the Source Monitor at a speed: 1 = normal, 2 = double, 0.5 = half, negative = reverse, 0 = stop. " +
      "The call returns at once. Fails with NOT_FOUND when the Source Monitor is empty. Returns the Source Monitor state with the position (seconds) at the moment of the call, speed and playing. Use play_timeline for a sequence.",
    input: {
      speed: z.number().min(-8).max(8).optional().describe("Playback speed factor, -8 to 8: 1 = normal, negative = reverse, 0 = stop. Default 1."),
    },
  }),
  tool({
    name: "get_source_monitor_state",
    group: "navigation",
    title: "Get Source Monitor state",
    description:
      "Report what the Source Monitor shows: whether a clip is loaded, its item (item_id, name, media path; item_id is null " +
      "and in_project false for a file opened straight from disk) and the Source Monitor playhead position in seconds (null when empty).",
    input: {},
    annotations: { readOnly: true },
  }),
];
