import { z } from "zod";
import { tool, type ToolDef } from "../registry.js";
import { seqRef, trackRef } from "../schemas.js";

const trackScope = z
  .enum(["video", "audio", "both"])
  .optional()
  .describe('Which tracks to act on: "video", "audio" or "both". Omit for "both".');

/** Group "tracks": add, delete, rename, lock, mute, target and read the tracks of a sequence. */
export const tools: ToolDef[] = [
  tool({
    name: "list_tracks",
    group: "tracks",
    title: "List tracks",
    description:
      "List the video and audio tracks of a sequence with their state. For each track: track_type, track_index (0 = V1/A1), label (V1, A2...), name, track_id, " +
      "clip_count, transition_count, empty, locked, muted (for a video track: its output eye is off), targeted, sync_locked and " +
      "end (seconds where its last clip ends). Reading sync lock makes the sequence the active one. " +
      "Use get_track_info for one track with its gaps, list_track_clips for its clips, get_sequence_structure for all clips.",
    input: {
      ...seqRef,
      track_type: trackScope,
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_track_info",
    group: "tracks",
    title: "Get track info",
    description:
      "Describe one track of a sequence: the same fields as list_tracks (name, track_id, clip and transition counts, locked, muted, targeted, sync_locked, end in seconds) " +
      "plus its gaps (empty stretches before and between clips, at least half a frame long, in seconds), gap_count, gaps_duration and clips_duration. Makes the sequence active (to read sync lock).",
    input: { ...seqRef, ...trackRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "add_video_tracks",
    group: "tracks",
    title: "Add video tracks",
    description:
      "Add one or more empty video tracks to a sequence. By default they go on top (above the highest video track). " +
      "insert_at places the first new track at that 0-based index and shifts the tracks from there upward, so existing track indices change. " +
      "Returns the new tracks (track_index, label, name, track_id) and the new track counts. Use add_audio_tracks for audio.",
    input: {
      ...seqRef,
      count: z.number().int().min(1).max(20).optional().describe("How many tracks to add, 1-20. Default 1."),
      insert_at: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("0-based index the first new track gets, from 0 (becomes V1, existing tracks move up) to the current video track count. Default: the current count (on top)."),
    },
  }),
  tool({
    name: "add_audio_tracks",
    group: "tracks",
    title: "Add audio tracks",
    description:
      "Add one or more empty audio tracks of one channel type to a sequence. By default they go below the last audio track. " +
      "insert_at places the first new track at that 0-based index and shifts the later tracks down, so existing track indices change. " +
      "Returns the new tracks (track_index, label, name, track_id), the channel type and the new track counts. Use add_video_tracks for video.",
    input: {
      ...seqRef,
      count: z.number().int().min(1).max(20).optional().describe("How many tracks to add, 1-20. Default 1."),
      channel_type: z
        .enum(["standard", "mono", "5.1", "adaptive"])
        .optional()
        .describe('Track format: "standard" (stereo, takes mono and stereo clips), "mono", "5.1" or "adaptive". Default "standard".'),
      insert_at: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("0-based index the first new track gets, from 0 (becomes A1, existing tracks move down) to the current audio track count. Default: the current count (after the last track)."),
    },
  }),
  tool({
    name: "delete_track",
    group: "tracks",
    title: "Delete track",
    description:
      "Delete one track from a sequence together with every clip on it. Higher tracks of that type shift down by one index. " +
      "The last track of a type cannot be deleted (UNSUPPORTED), and a locked track is refused with FAILED (unlock it with set_track_lock first). " +
      "Returns the deleted track (with its clip_count) and the new track counts. " +
      "Use remove_empty_tracks to drop all empty tracks, clear_track to keep the track but remove its clips.",
    input: { ...seqRef, ...trackRef },
    annotations: { destructive: true },
  }),
  tool({
    name: "remove_empty_tracks",
    group: "tracks",
    title: "Remove empty tracks",
    description:
      "Delete every track of a sequence that has no clips (Premiere's Delete Tracks > All Empty Tracks), optionally only video or audio. Premiere always keeps at least one " +
      "track of each type. Returns removed_video, removed_audio and the remaining track counts. Use delete_track for one specific track.",
    input: {
      ...seqRef,
      track_type: trackScope,
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "rename_track",
    group: "tracks",
    title: "Rename track",
    description: "Set the name shown in the header of one track. Makes the sequence active. Returns the track state with the new name and old_name.",
    input: {
      ...seqRef,
      ...trackRef,
      name: z.string().min(1).max(120).describe("New track name, 1-120 characters, not blank."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_track_mute",
    group: "tracks",
    title: "Mute or unmute track",
    description:
      'Mute or unmute one track. For an audio track this is the M button; for a video track it is the "toggle track output" eye ' +
      "(muted = the track is hidden from the program output). Returns the track state read back. " +
      "Use solo_audio_track to hear only one audio track, set_all_tracks_mute for every track.",
    input: {
      ...seqRef,
      ...trackRef,
      muted: z.boolean().describe("true = mute (hide a video track), false = unmute."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_track_lock",
    group: "tracks",
    title: "Lock or unlock track",
    description:
      "Lock or unlock one track. Clips on a locked track cannot be edited, moved or deleted, by the user or by other tools. " +
      "Returns the track state read back. Use set_all_tracks_lock for every track.",
    input: {
      ...seqRef,
      ...trackRef,
      locked: z.boolean().describe("true = lock, false = unlock."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_track_sync_lock",
    group: "tracks",
    title: "Set track sync lock",
    description:
      "Turn sync lock on or off for one track. A sync-locked track shifts together with the others when an insert or ripple " +
      "edit happens on another track; with sync lock off it stays where it is. Makes the sequence active. Returns the track state read back. Use set_all_tracks_sync_lock for every track.",
    input: {
      ...seqRef,
      ...trackRef,
      sync_locked: z.boolean().describe("true = enable sync lock (Premiere's default), false = disable it."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_track_target",
    group: "tracks",
    title: "Target or untarget track",
    description:
      "Turn track targeting on or off for one track (the highlighted V1/A1 header button). Targeted tracks are the ones that " +
      "Premiere's razor-at-playhead, paste, Up/Down edit-point keys and match frame act on, and that tools with a targeted-only option use. Returns the track state read back. Use set_all_tracks_target for every track.",
    input: {
      ...seqRef,
      ...trackRef,
      targeted: z.boolean().describe("true = target the track, false = untarget it."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "get_targeted_tracks",
    group: "tracks",
    title: "Get targeted tracks",
    description: "Return which video and audio tracks of a sequence are targeted: track_index, label and name of each, per type (empty lists when none). Use set_track_target to change one.",
    input: { ...seqRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_all_tracks_target",
    group: "tracks",
    title: "Target or untarget all tracks",
    description:
      "Turn track targeting on or off for every video and/or audio track of a sequence in one call. " +
      "Returns how many tracks changed and the targeted track indices per type afterwards.",
    input: {
      ...seqRef,
      targeted: z.boolean().describe("true = target every track in scope, false = untarget them."),
      track_type: trackScope,
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_all_tracks_lock",
    group: "tracks",
    title: "Lock or unlock all tracks",
    description:
      "Lock or unlock every video and/or audio track of a sequence in one call. Returns how many tracks changed and the locked track indices per type afterwards.",
    input: {
      ...seqRef,
      locked: z.boolean().describe("true = lock every track in scope, false = unlock them."),
      track_type: trackScope,
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_all_tracks_mute",
    group: "tracks",
    title: "Mute or unmute all tracks",
    description:
      "Mute or unmute every video and/or audio track of a sequence in one call (muting a video track hides it from the output). " +
      "Returns how many tracks changed and the muted track indices per type afterwards. muted=false with track_type=\"audio\" undoes solo_audio_track.",
    input: {
      ...seqRef,
      muted: z.boolean().describe("true = mute every track in scope, false = unmute them."),
      track_type: trackScope,
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_all_tracks_sync_lock",
    group: "tracks",
    title: "Set sync lock on all tracks",
    description:
      "Turn sync lock on or off for every video and/or audio track of a sequence in one call. Turn it off before an insert or " +
      "ripple edit that must not shift the other tracks. Makes the sequence active. Returns how many tracks changed and the sync-locked track indices per type afterwards.",
    input: {
      ...seqRef,
      sync_locked: z.boolean().describe("true = enable sync lock on every track in scope (Premiere's default), false = disable it."),
      track_type: trackScope,
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "solo_audio_track",
    group: "tracks",
    title: "Solo audio track",
    description:
      "Make only one audio track audible: unmutes that track and mutes every other audio track of the sequence. It changes the mute " +
      "buttons, not Premiere's S button, which scripting cannot reach, so earlier mute states are not restored. Pass solo=false to end it: every audio track is unmuted. " +
      "Returns the muted and audible audio track indices afterwards.",
    input: {
      ...seqRef,
      track_index: z.number().int().min(0).describe("0-based audio track index to solo (0 = A1)."),
      solo: z.boolean().optional().describe("true = solo the track; false = unmute all audio tracks again. Default true."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "list_track_clips",
    group: "tracks",
    title: "List clips of a track",
    description:
      "List the clips of one track in order with clip_id, clip_index, name, start, end, duration, source in/out points (all in seconds), speed, " +
      "disabled and selected flags and the source item_id, optionally only those that overlap a time range. Returns total_clips on the track and count returned. " +
      "Use get_sequence_structure or list_clips for clips of all tracks.",
    input: {
      ...seqRef,
      ...trackRef,
      from: z.number().min(0).optional().describe("Only clips that end after this timeline time, in seconds from the sequence start. Omit for no lower bound."),
      to: z.number().min(0).optional().describe("Only clips that start before this timeline time, in seconds from the sequence start. Omit for no upper bound."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_track_gaps",
    group: "tracks",
    title: "Get gaps of a track",
    description:
      "Find the empty stretches of one track: before the first clip and between clips; time after the last clip is not a gap. Returns each gap's start, end and " +
      "duration in seconds and the index of the clip after it, plus count and total_duration. Read-only: use close_gap_at or close_all_gaps to remove gaps, find_sequence_gaps for every track.",
    input: {
      ...seqRef,
      ...trackRef,
      min_duration: z.number().min(0).optional().describe("Ignore gaps shorter than this, in seconds. Default 0; gaps shorter than half a frame are never reported."),
      include_leading: z.boolean().optional().describe("Also report the gap between the sequence start and the first clip. Default true."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "clear_track",
    group: "tracks",
    title: "Clear track",
    description:
      "Remove every clip from one track and keep the track itself. Other tracks are not shifted (no ripple), and linked clips " +
      "on other tracks stay. Fails with FAILED on a locked track. Returns the track state and removed (number of clips). Use delete_track to remove the track too.",
    input: { ...seqRef, ...trackRef },
    annotations: { destructive: true },
  }),
];
