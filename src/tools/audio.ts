import { z } from "zod";
import { tool, type ToolDef } from "../registry.js";
import { seqRef, clipRef, trackType } from "../schemas.js";

/**
 * Group "audio": clip volume (dB), pan, volume envelopes (fades, keyframes, ducking, muting a
 * range) and track-level audio effects. Generic clip effects/parameters live in "effects",
 * track mute/solo/lock in "tracks", crossfades in "transitions", loudness analysis in "analysis".
 */

const LEVEL_NOTE =
  "Levels are in dB as shown in Premiere's Effect Controls (0 dB = unchanged, maximum +15 dB). A level of -100 dB or lower means silence (-infinity).";

const audioClipNote = "The clip must be on an audio track; a video clip is rejected with BAD_ARGS (pass its linked audio clip instead; the error names it).";

const levelDb = (what: string) => z.number().max(15).describe(`${what}, in dB. -100 or lower = silence.`);

/** clipRef, but a clip given by position defaults to an AUDIO track in this group. */
const audioClipRef = {
  ...clipRef,
  track_type: trackType
    .optional()
    .describe('Used with track_index + clip_index when clip_id is not given. Default "audio" in this toolset; "video" is rejected.'),
};

/** Several audio clips: explicit ids and/or whole audio tracks. */
const clipSet = (what: string) => ({
  clip_ids: z.array(z.string()).optional().describe(`${what}: stable ids of audio clips.`),
  track_indices: z.array(z.number().int().min(0)).optional().describe(`${what}: 0-based audio track indices; every clip on these tracks is included.`),
});

const slotNumber = z.number().int().min(1).max(5);
const slotRef = {
  slot: slotNumber.optional().describe("Rack slot 1-5 (from list_track_audio_effects). Preferred."),
  effect_name: z.string().optional().describe("Effect name in the rack, case-insensitive; used when slot is not given."),
};

const audioTrackIndex = z.number().int().min(0).describe("0-based audio track index (0 = A1).");

export const tools: ToolDef[] = [
  // ---- level ---------------------------------------------------------------------------------
  tool({
    name: "get_clip_volume",
    group: "audio",
    title: "Get clip volume",
    description:
      "Read an audio clip's Volume > Level in dB, whether it is keyframed (with the keyframes in sequence time and dB), whether Volume is bypassed, and the raw stored value. " +
      LEVEL_NOTE + " " + audioClipNote,
    input: {
      ...seqRef,
      ...audioClipRef,
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_clip_volume",
    group: "audio",
    title: "Set clip volume",
    description:
      "Set an audio clip's Volume > Level to a fixed dB value (the same knob as Effect Controls > Volume > Level; not clip gain). If the level is keyframed the call fails with UNSUPPORTED unless clear_keyframes=true, which removes the keyframes first. Returns the level read back in dB. " +
      LEVEL_NOTE + " Use set_clips_volume for many clips, adjust_clip_volume for a relative change. " + audioClipNote,
    input: {
      ...seqRef,
      ...audioClipRef,
      level_db: levelDb("New level"),
      clear_keyframes: z.boolean().optional().describe("Remove existing volume keyframes first. Default false."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_clips_volume",
    group: "audio",
    title: "Set volume of many clips",
    description:
      "Set Volume > Level (dB) on many audio clips at once: by clip ids and/or every clip on given audio tracks. Keyframed clips are skipped (reported with an error) unless clear_keyframes=true. Returns per-clip results with the level read back. " +
      LEVEL_NOTE,
    input: {
      ...seqRef,
      ...clipSet("Clips to change"),
      level_db: levelDb("New level"),
      clear_keyframes: z.boolean().optional().describe("Remove existing volume keyframes first. Default false."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "adjust_clip_volume",
    group: "audio",
    title: "Adjust clip volume",
    description:
      "Raise or lower an audio clip's Volume > Level by a number of dB (e.g. -3 or +2). If the level is keyframed, every keyframe is shifted by the same amount so the envelope keeps its shape. Silent points (-infinity) stay silent. Results are clamped to +15 dB. Returns the level (or keyframes) before and after. " +
      audioClipNote,
    input: {
      ...seqRef,
      ...audioClipRef,
      delta_db: z.number().min(-100).max(100).describe("Change in dB; negative = quieter."),
    },
  }),

  // ---- pan / gain ------------------------------------------------------------------------------
  tool({
    name: "get_clip_pan",
    group: "audio",
    title: "Get clip pan",
    description:
      "Read an audio clip's Panner > Balance as -100 (full left) .. 0 (centre) .. +100 (full right), plus the raw value and the number of pan keyframes. Clips without a panner give NOT_FOUND. " +
      audioClipNote,
    input: {
      ...seqRef,
      ...audioClipRef,
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_clip_pan",
    group: "audio",
    title: "Set clip pan",
    description:
      "Set an audio clip's Panner > Balance (static): -100 = full left, 0 = centre, +100 = full right. Fails with UNSUPPORTED when the balance is keyframed. Returns the pan read back. " +
      audioClipNote,
    input: {
      ...seqRef,
      ...audioClipRef,
      pan: z.number().min(-100).max(100).describe("Balance from -100 (left) to +100 (right)."),
    },
    annotations: { idempotent: true },
  }),

  // ---- envelopes -------------------------------------------------------------------------------
  tool({
    name: "fade_in_audio",
    group: "audio",
    title: "Fade audio in",
    description:
      "Fade an audio clip in by writing two Volume > Level keyframes: floor_db at the clip's first frame and level_db at clip start + duration. Existing volume keyframes inside the fade are replaced; others are kept. level_db defaults to the clip's current level at that point. For a crossfade between two clips use the transitions tools. Returns the keyframes now on the clip (sequence time, dB). " +
      audioClipNote,
    input: {
      ...seqRef,
      ...audioClipRef,
      duration: z.number().positive().describe("Fade length in seconds (capped at the clip length)."),
      floor_db: z.number().max(15).optional().describe("Level at the start of the fade, in dB. Default silence (-infinity); -100 or lower = silence."),
      level_db: z.number().max(15).optional().describe("Level at the end of the fade, in dB. Default: the clip's current level there."),
    },
  }),
  tool({
    name: "fade_out_audio",
    group: "audio",
    title: "Fade audio out",
    description:
      "Fade an audio clip out by writing two Volume > Level keyframes: level_db at clip end - duration and floor_db at the clip's last frame. Existing volume keyframes inside the fade are replaced; others are kept. level_db defaults to the clip's current level there. Returns the keyframes now on the clip (sequence time, dB). " +
      audioClipNote,
    input: {
      ...seqRef,
      ...audioClipRef,
      duration: z.number().positive().describe("Fade length in seconds (capped at the clip length)."),
      floor_db: z.number().max(15).optional().describe("Level at the end of the fade, in dB. Default silence; -100 or lower = silence."),
      level_db: z.number().max(15).optional().describe("Level where the fade starts, in dB. Default: the clip's current level there."),
    },
  }),
  tool({
    name: "add_volume_keyframes",
    group: "audio",
    title: "Add volume keyframes",
    description:
      "Write Volume > Level keyframes on an audio clip from a list of {time, level_db} pairs. Times are sequence seconds and must fall inside the clip; a keyframe already at a time is updated. replace_existing=true removes all volume keyframes first. Returns the keyframes now on the clip (sequence time, dB). For any other parameter use the effects group's add_keyframes. " +
      LEVEL_NOTE + " " + audioClipNote,
    input: {
      ...seqRef,
      ...audioClipRef,
      keyframes: z
        .array(
          z.object({
            time: z.number().min(0).describe("Sequence time in seconds."),
            level_db: z.number().max(15).describe("Level in dB; -100 or lower = silence."),
          }),
        )
        .min(1)
        .describe("Keyframes to write."),
      replace_existing: z.boolean().optional().describe("Remove all existing volume keyframes first. Default false."),
    },
  }),
  tool({
    name: "get_volume_keyframes",
    group: "audio",
    title: "Get volume keyframes",
    description:
      "List the Volume > Level keyframes of an audio clip as {time (sequence seconds), clip_time (clip source seconds), level_db}. level_db is null for silence (-infinity). Also returns the static level when the clip has no keyframes. " +
      audioClipNote,
    input: {
      ...seqRef,
      ...audioClipRef,
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "clear_volume_keyframes",
    group: "audio",
    title: "Clear volume keyframes",
    description:
      "Remove all Volume > Level keyframes of an audio clip (or only those between start_time and end_time, sequence seconds) and, when all are removed, turn animation off. Optionally set a fixed level_db afterwards. Returns how many were removed and the resulting level. " +
      audioClipNote,
    input: {
      ...seqRef,
      ...audioClipRef,
      start_time: z.number().min(0).optional().describe("Only remove keyframes at or after this sequence time (seconds)."),
      end_time: z.number().min(0).optional().describe("Only remove keyframes at or before this sequence time (seconds)."),
      level_db: z.number().max(15).optional().describe("Fixed level to set after clearing all keyframes, in dB."),
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "duck_audio",
    group: "audio",
    title: "Duck music under voice",
    description:
      "Automatic ducking: lower the \"music\" clips by duck_db wherever a \"voice\" clip plays, with an attack ramp before and a release ramp after each voice range. Voice ranges come from the voice clips' timeline positions (start..end), merged when closer than merge_gap. Writes Volume > Level keyframes on each overlapping music clip (existing keyframes inside the ducked spans are replaced) relative to the music's current level. Returns the voice ranges and, per music clip, the keyframes written (sequence time, dB). Voice and music may be given as clip ids and/or audio track indices.",
    input: {
      ...seqRef,
      voice_clip_ids: z.array(z.string()).optional().describe("Ids of the voice (foreground) audio clips."),
      voice_track_indices: z.array(z.number().int().min(0)).optional().describe("0-based audio tracks whose clips are all voice."),
      music_clip_ids: z.array(z.string()).optional().describe("Ids of the music (background) audio clips to lower."),
      music_track_indices: z.array(z.number().int().min(0)).optional().describe("0-based audio tracks whose clips are all music."),
      duck_db: z.number().min(-60).max(-0.5).optional().describe("How much to lower the music, in dB (negative). Default -12."),
      attack: z.number().min(0).max(10).optional().describe("Ramp-down time before each voice range, in seconds. Default 0.25."),
      release: z.number().min(0).max(10).optional().describe("Ramp-up time after each voice range, in seconds. Default 0.5."),
      merge_gap: z
        .number()
        .min(0)
        .max(30)
        .optional()
        .describe("Voice ranges closer than this (seconds) are merged so the music does not pump. Default 1; never less than attack + release."),
    },
  }),
  tool({
    name: "mute_audio_range",
    group: "audio",
    title: "Silence a time range",
    description:
      "Silence audio between start_time and end_time (sequence seconds), e.g. to bleep a word, by writing Volume > Level keyframes: the current level at start_time - ramp, silence from start_time to end_time, back to the current level at end_time + ramp. Acts on one clip (clip_id or track_index + clip_index) or on every clip of the given audio tracks that overlaps the range. Returns the keyframes written per clip.",
    input: {
      ...seqRef,
      clip_id: z.string().optional().describe("One audio clip to act on."),
      track_index: z.number().int().min(0).optional().describe("With clip_index: one clip by position on this audio track."),
      clip_index: z.number().int().min(0).optional().describe("0-based position of the clip in its audio track."),
      track_indices: z.array(z.number().int().min(0)).optional().describe("Instead of one clip: every clip on these audio tracks that overlaps the range."),
      start_time: z.number().min(0).describe("Start of the silence, sequence seconds."),
      end_time: z.number().min(0).describe("End of the silence, sequence seconds."),
      ramp: z.number().min(0).max(2).optional().describe("Ramp length on each side, in seconds. Default 0.03."),
    },
  }),

  // ---- tracks ------------------------------------------------------------------------------------
  tool({
    name: "get_track_audio_info",
    group: "audio",
    title: "Get audio track info",
    description:
      "Summarise one audio track: name, mute and lock state, the channel layouts of its clips (stereo/mono/5.1, from each clip's Volume component), the number of clips and their total duration, each clip's start/end and Volume level (dB, or keyframe count when animated), and the effects in the track's rack. Read-only.",
    input: {
      ...seqRef,
      track_index: audioTrackIndex,
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "list_track_audio_effects",
    group: "audio",
    title: "List track audio effects",
    description:
      "List the effects in an audio TRACK's effect rack (the Audio Track Mixer's 5 slots): slot number (1-5), effect name and whether it is bypassed. Track effects process every clip on the track; for clip effects use list_clip_effects.",
    input: {
      ...seqRef,
      track_index: audioTrackIndex,
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "apply_track_audio_effect",
    group: "audio",
    title: "Apply track audio effect",
    description:
      'Put an audio effect into an audio TRACK\'s effect rack (not on a clip), e.g. "Multiband Compressor" or "Parametric Equalizer", so it processes the whole track. Goes into the first empty slot (1-5) unless slot is given; an occupied slot is only overwritten with replace=true. Effect names are those of list_audio_effects. Returns the slot used and the rack read back; fails if the effect did not land there. Premiere\'s scripting cannot delete a track effect: switch it off with set_track_audio_effect_bypass or overwrite its slot.',
    input: {
      ...seqRef,
      track_index: audioTrackIndex,
      effect_name: z.string().min(1).describe('Audio effect name, case-insensitive, e.g. "DeEsser".'),
      slot: slotNumber.optional().describe("Rack slot 1-5. Default: the first empty slot."),
      replace: z.boolean().optional().describe("Allow overwriting the effect already in `slot`. Default false."),
    },
  }),
  tool({
    name: "set_track_audio_effect_bypass",
    group: "audio",
    title: "Bypass track audio effect",
    description:
      "Switch a track-rack audio effect off (bypassed=true) or back on (false). Address it by slot (1-5) or effect_name. This is also the way to disable a track effect, since Premiere's scripting cannot delete one. Returns the bypass state read back.",
    input: {
      ...seqRef,
      track_index: audioTrackIndex,
      ...slotRef,
      bypassed: z.boolean().describe("true = bypass (off), false = active."),
    },
    annotations: { idempotent: true },
  }),
];
