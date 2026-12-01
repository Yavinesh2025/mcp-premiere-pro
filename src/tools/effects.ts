import { z } from "zod";
import { tool, type ToolDef } from "../registry.js";
import { seqRef, clipRef, trackType } from "../schemas.js";

/**
 * Group "effects": the generic effect machinery (apply, list, remove, copy), effect parameters,
 * keyframes, and one-call conveniences for common effects.
 * Dedicated transform, colour, audio-level and transition tools live in their own groups.
 */

/** Which effect (component) of the clip. */
const effectRef = {
  effect_index: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("0-based index of the effect in the clip's effect list (from list_clip_effects). Use it when the clip has two effects with the same name."),
  effect_name: z
    .string()
    .optional()
    .describe('Effect display name or match name, case-insensitive, e.g. "Gaussian Blur" or "Motion". The first match is used. Ignored when effect_index is given.'),
};

/** Which parameter of the effect. */
const paramRef = {
  param_index: z.number().int().min(0).optional().describe("0-based parameter index (from get_effect_parameters). Required for parameters with an empty display name."),
  param_name: z.string().optional().describe('Parameter display name, case-insensitive, e.g. "Blurriness". The first match is used. Ignored when param_index is given.'),
};

const timeBase = z
  .enum(["sequence", "clip"])
  .optional()
  .describe(
    'How times are measured. "sequence" (default): sequence time, seconds from the start of the timeline. "clip": clip source time, seconds from the start of the source media (the unit Premiere stores keyframes in). Times in the result use the same base. The sequence-to-source conversion ignores clip speed: on a speed-changed or reversed clip use "clip".',
  );

const paramValue = z
  .union([z.number(), z.boolean(), z.string(), z.array(z.number())])
  .describe("New value: a number, a boolean (checkbox), an array of numbers ([x, y] point, normalised 0-1 for Motion/Transform positions) or a string. Use set_effect_color_parameter for colours.");

const interpolation = z
  .enum(["linear", "hold", "bezier", "ease_in", "ease_out", "ease_in_out"])
  .describe(
    'Interpolation of the segment that starts at the keyframe: "linear", "hold" (value stays until the next keyframe), "ease_in" (fast start, slows into the next keyframe), "ease_out" (slow start, then faster), "ease_in_out" (slow at both ends) or "bezier" (marks the keyframe as Bezier; scripts cannot set its handles, so a keyframe that was linear keeps a straight segment: use the ease types for a curve).',
  );

const color = z
  .union([z.array(z.number().min(0).max(255)).min(3).max(4), z.string().regex(/^#?[0-9a-fA-F]{6}$/)])
  .describe('Colour as [r, g, b] (0-255) or "#rrggbb".');

const clipList = z
  .array(
    z.object({
      clip_id: z.string().optional().describe("Stable clip id (from list_clips / find_clips). Preferred."),
      track_type: trackType.optional().describe('Used with track_index + clip_index when clip_id is not given. Default "video".'),
      track_index: z.number().int().min(0).optional().describe("0-based track index (0 = V1 or A1)."),
      clip_index: z.number().int().min(0).optional().describe("0-based position of the clip in its track, in time order."),
    }),
  )
  .min(1);

/** Clips handled per script call by the batch tools (the server loops over calls). */
const BATCH_CLIPS = 8;
const BATCH_TARGETS = 4;

export const tools: ToolDef[] = [
  // ---- catalogue ---------------------------------------------------------------------------
  tool({
    name: "list_video_effects",
    group: "effects",
    title: "List available video effects",
    description:
      "List the video effects installed in this Premiere Pro (about 150), optionally filtered by a case-insensitive substring. Returns total_installed, count and effects: the exact names that apply_video_effect and apply_effect_to_clips accept. Use list_video_transitions for transitions.",
    input: {
      filter: z.string().optional().describe('Only names containing this text, case-insensitive, e.g. "blur". Omit to list all.'),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "list_audio_effects",
    group: "effects",
    title: "List available audio effects",
    description:
      "List the audio effects installed in this Premiere Pro (about 50), optionally filtered by a case-insensitive substring. Returns total_installed, count and effects: the exact names that apply_audio_effect and apply_effect_to_clips accept.",
    input: {
      filter: z.string().optional().describe('Only names containing this text, case-insensitive, e.g. "reverb". Omit to list all.'),
    },
    annotations: { readOnly: true },
  }),

  // ---- apply -------------------------------------------------------------------------------
  tool({
    name: "apply_video_effect",
    group: "effects",
    title: "Apply a video effect to a clip",
    description:
      "Add a video effect with default settings to one video clip by its exact name (see list_video_effects; case-insensitive, no partial match). An audio clip fails with BAD_ARGS. " +
      "Returns the new effect's effect_index, display name, match name and parameter list, ready for set_effect_parameter. " +
      "Premiere lists a new video effect first among the applied effects (right after the intrinsic Opacity and Motion), so the effect_index of effects applied earlier grows by one: address those by effect_name or re-read list_clip_effects. Use apply_effect_to_clips for several clips; apply_gaussian_blur, apply_tint etc. also set values in one call.",
    input: {
      ...seqRef,
      ...clipRef,
      effect_name: z.string().min(1).describe('Exact video effect name, case-insensitive, e.g. "Gaussian Blur".'),
    },
  }),
  tool({
    name: "apply_audio_effect",
    group: "effects",
    title: "Apply an audio effect to a clip",
    description:
      "Add an audio effect with default settings to one audio clip by its exact name (see list_audio_effects; case-insensitive, no partial match). Pass track_type \"audio\" when addressing the clip by position (the default is video, which fails with BAD_ARGS). " +
      "A new audio effect goes last in the clip's effect list. Returns the new effect's effect_index, display name, match name and parameter list. For an effect on a whole audio track use apply_track_audio_effect.",
    input: {
      ...seqRef,
      ...clipRef,
      effect_name: z.string().min(1).describe('Exact audio effect name, case-insensitive, e.g. "Lowpass".'),
    },
  }),
  tool({
    name: "apply_effect_to_clips",
    group: "effects",
    title: "Apply an effect to several clips",
    description:
      "Add the same effect to many clips of one sequence in one call. Give either `clips` (explicit list) or track_type (+ optional track_index) to take every clip on those tracks. " +
      "Video effects go on video clips and audio effects on audio clips; clips of the other type are reported as skipped. Optionally set parameters on each new effect. A clip that fails does not stop the others. " +
      "Returns effect, effect_type, clips (count), applied and one result per clip (ok, effect_index, parameter results or error).",
    input: {
      ...seqRef,
      effect_name: z.string().min(1).describe("Exact effect name, case-insensitive (see list_video_effects / list_audio_effects)."),
      effect_type: trackType.optional().describe('"video" or "audio" effect. Default: "video" unless the name only exists as an audio effect.'),
      clips: clipList.optional().describe("The clips to treat. Omit to use track_type / track_index."),
      track_type: trackType.optional().describe("With no `clips`: take all clips on tracks of this type. Default: the effect type."),
      track_index: z.number().int().min(0).optional().describe("With no `clips`: restrict to this 0-based track. Omit for all tracks of the type."),
      parameters: z
        .array(z.object({ param_index: z.number().int().min(0).optional(), param_name: z.string().optional(), value: paramValue }))
        .optional()
        .describe("Parameter values to set on every new effect, each {param_name or param_index, value} (as set_effect_parameters). Omit to keep the defaults."),
    },
    timeoutMs: 120000,
    // A few clips per script call: a long burst of QE DOM calls in one call can hang Premiere.
    handler: async (args, ctx) => {
      let offset = 0;
      let out: any = null;
      for (let guard = 0; guard < 2000; guard++) {
        const r = await ctx.host("apply_effect_to_clips", { ...args, _offset: offset, _limit: BATCH_CLIPS }, { timeoutMs: 120000 });
        if (!out) {
          out = { ...r, results: [...r.results] };
        } else {
          out.applied += r.applied;
          out.results.push(...r.results);
        }
        if (typeof r._next !== "number") break;
        offset = r._next;
      }
      delete out._next;
      return out;
    },
  }),

  // ---- inspect -----------------------------------------------------------------------------
  tool({
    name: "list_clip_effects",
    group: "effects",
    title: "List the effects on a clip",
    description:
      "List every effect (component) on a clip in the order Premiere reports them: effect_index, display name, match name, parameter_count and intrinsic (built into the clip and not removable: Opacity, Motion, Time Remapping on video; Volume, Channel Volume, Panner on audio). Follow with get_effect_parameters.",
    input: { ...seqRef, ...clipRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_effect_parameters",
    group: "effects",
    title: "Get all parameters of an effect",
    description:
      "Read every parameter of one effect on a clip: param_index, display name, current value, value type (number, boolean, array, string, color), whether it supports keyframes, whether it is time-varying (animated) and its keyframe count. " +
      "Colour parameters also carry `color` as [r, g, b, a] (their raw value is one packed number). A parameter that cannot be read is returned with value null and readable false. Some parameters have an empty name: address them by param_index. " +
      "For an animated parameter `value` is not meaningful: use list_keyframes or get_parameter_value_at_time. Use get_effect_parameter for one parameter.",
    input: { ...seqRef, ...clipRef, ...effectRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_effect_parameter",
    group: "effects",
    title: "Get one effect parameter",
    description:
      "Read one parameter of an effect: current value, value type, keyframe support, time-varying state and keyframe count; for colour parameters also `color` as [r, g, b, a] (0-255). Pass `time` to also get the (interpolated) value at that time as value_at_time.",
    input: {
      ...seqRef,
      ...clipRef,
      ...effectRef,
      ...paramRef,
      time: z.number().optional().describe("Also evaluate the parameter at this time, in seconds (see time_base). Omit for no value_at_time."),
      time_base: timeBase,
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_parameter_value_at_time",
    group: "effects",
    title: "Evaluate a parameter at a time",
    description:
      "Return the value an effect parameter has at a given time, interpolated between keyframes when the parameter is animated. Use it to check an animation without playing it; list_keyframes gives the keyframes themselves. Fails with UNSUPPORTED for a parameter Premiere cannot evaluate at a time.",
    input: {
      ...seqRef,
      ...clipRef,
      ...effectRef,
      ...paramRef,
      time: z.number().describe("Time to evaluate, in seconds (see time_base)."),
      time_base: timeBase,
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "find_clips_with_effect",
    group: "effects",
    title: "Find clips that carry an effect",
    description:
      "Search a sequence for clips that carry a given effect (display name or match name, case-insensitive; substring with partial=true). Returns each clip with the matching effect_index values. Use it before a bulk edit or remove_effect_from_clips.",
    input: {
      ...seqRef,
      effect_name: z.string().min(1).describe('Effect display name or match name, e.g. "Gaussian Blur".'),
      partial: z.boolean().optional().describe("Match names that contain effect_name instead of requiring equality. Default false."),
      track_type: trackType.optional().describe("Only search video or audio tracks. Default: both."),
    },
    annotations: { readOnly: true },
  }),

  // ---- set ---------------------------------------------------------------------------------
  tool({
    name: "set_effect_parameter",
    group: "effects",
    title: "Set an effect parameter",
    description:
      "Set the static value of one effect parameter (number, boolean, [x, y] array or string). Returns previous_value and the value read back from Premiere, which may differ if Premiere clamped it; `applied` is true when the read-back value equals the request. " +
      "A parameter that has keyframes is refused with UNSUPPORTED: change it with add_keyframe or call clear_keyframes first. Works on intrinsic effects too (e.g. effect_name \"Opacity\"); points such as Motion's Position are normalised [x, y] where [0.5, 0.5] is the frame centre. " +
      "Use set_effect_parameters for several parameters of one effect, set_effect_color_parameter for colours, and the motion tools (set_clip_scale, set_clip_position ...) for transforms.",
    input: { ...seqRef, ...clipRef, ...effectRef, ...paramRef, value: paramValue },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_effect_parameters",
    group: "effects",
    title: "Set several parameters of an effect",
    description:
      "Set several static parameters of one effect in a single call. Each entry names a parameter (param_name or param_index) and its value. Returns per entry ok, previous_value, the read-back value and applied; entries that fail (e.g. animated parameters) are reported with ok false and an error without aborting the rest.",
    input: {
      ...seqRef,
      ...clipRef,
      ...effectRef,
      parameters: z
        .array(z.object({ param_index: z.number().int().min(0).optional(), param_name: z.string().optional(), value: paramValue }))
        .min(1)
        .describe("Parameters to set, each {param_name or param_index, value}; value as in set_effect_parameter."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_effect_color_parameter",
    group: "effects",
    title: "Set a colour parameter",
    description:
      "Set a colour parameter of an effect (e.g. Tint's \"Map Black To\", Drop Shadow's \"Shadow Color\") from r, g, b, a components 0-255. A parameter that is not a colour fails with UNSUPPORTED. Returns the colour read back as [r, g, b, a]. Use set_effect_parameter for non-colour values.",
    input: {
      ...seqRef,
      ...clipRef,
      ...effectRef,
      ...paramRef,
      r: z.number().min(0).max(255).describe("Red, 0-255."),
      g: z.number().min(0).max(255).describe("Green, 0-255."),
      b: z.number().min(0).max(255).describe("Blue, 0-255."),
      a: z.number().min(0).max(255).optional().describe("Alpha, 0-255. Default 255."),
    },
    annotations: { idempotent: true },
  }),

  // ---- remove / copy -----------------------------------------------------------------------
  tool({
    name: "remove_effect",
    group: "effects",
    title: "Remove an effect from a clip",
    description:
      "Remove one applied effect from a clip, chosen by effect_index or effect_name. Intrinsic effects (Motion, Opacity, Time Remapping, Volume, Channel Volume, Panner) cannot be removed (UNSUPPORTED). Returns the remaining effects. Use remove_all_effects for every applied effect of the clip, remove_effect_from_clips for one effect across a sequence.",
    input: { ...seqRef, ...clipRef, ...effectRef },
    annotations: { destructive: true },
  }),
  tool({
    name: "remove_all_effects",
    group: "effects",
    title: "Remove all applied effects from a clip",
    description:
      "Remove every applied (non-intrinsic) effect from a video or audio clip. Intrinsic effects stay; their values are kept unless reset_intrinsic is true. Returns how many effects were removed and what remains.",
    input: {
      ...seqRef,
      ...clipRef,
      reset_intrinsic: z.boolean().optional().describe("Also reset the intrinsic effects to their defaults, keyframes included: Motion and Opacity on a video clip, Volume on an audio clip. Default false."),
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "remove_effect_from_clips",
    group: "effects",
    title: "Remove an effect from every clip that has it",
    description:
      "Remove every instance of a named effect from all clips of a sequence (or of one track type). Matches the effect display name or match name exactly, case-insensitively (no partial match, unlike find_clips_with_effect). Returns removed_count, clip_count and the clips touched.",
    input: {
      ...seqRef,
      effect_name: z.string().min(1).describe('Exact effect display name or match name, case-insensitive, e.g. "Gaussian Blur".'),
      track_type: trackType.optional().describe("Only treat video or audio tracks. Default: both."),
    },
    annotations: { destructive: true },
    timeoutMs: 120000,
    handler: async (args, ctx) => {
      let out: any = null;
      for (let guard = 0; guard < 2000; guard++) {
        const r = await ctx.host("remove_effect_from_clips", { ...args, _limit: BATCH_CLIPS }, { timeoutMs: 120000 });
        if (!out) {
          out = { ...r, clips: [...r.clips] };
        } else {
          out.removed_count += r.removed_count;
          out.clip_count += r.clip_count;
          out.clips.push(...r.clips);
        }
        if (!r._more || r.clip_count === 0) break;
      }
      delete out._more;
      return out;
    },
  }),
  tool({
    name: "copy_effects",
    group: "effects",
    title: "Copy effects from one clip to others",
    description:
      "Copy the applied (non-intrinsic) effects of a source clip to one or more target clips of the same sequence and the same type (video to video, audio to audio): each effect is re-applied by name and its parameter values and keyframes are copied. " +
      "The targets end up with the effects in the source's order. Keyframes keep their offset from the clip's in point; copied keyframes use linear interpolation because Premiere cannot report interpolation. Set include_intrinsic to also copy Motion/Opacity (or Volume) values. For Lumetri grades copy_color_grade is the dedicated tool. " +
      "Returns one result per target: the effects copied (with parameter counts), anything that failed, and the target's resulting effect list. A target of the wrong type is reported with ok false, not as a tool error.",
    input: {
      ...seqRef,
      source_clip_id: z.string().optional().describe("Stable id of the clip to copy from. Preferred."),
      source_track_type: trackType.optional().describe('Used with source_track_index + source_clip_index when source_clip_id is not given. Default "video".'),
      source_track_index: z.number().int().min(0).optional().describe("0-based track index of the source clip."),
      source_clip_index: z.number().int().min(0).optional().describe("0-based position of the source clip in its track."),
      targets: clipList.describe("The clips to copy to."),
      replace_existing: z.boolean().optional().describe("Remove the targets' applied effects first. Default false (effects are added after the existing ones)."),
      include_intrinsic: z.boolean().optional().describe("Also copy the values of intrinsic effects (Motion, Opacity, Volume...). Default false."),
    },
    timeoutMs: 120000,
    handler: async (args, ctx) => {
      let out: any = null;
      for (let i = 0; i < args.targets.length; i += BATCH_TARGETS) {
        const r = await ctx.host("copy_effects", { ...args, targets: args.targets.slice(i, i + BATCH_TARGETS) }, { timeoutMs: 120000 });
        if (!out) {
          out = { ...r, results: [...r.results] };
        } else {
          out.targets += r.targets;
          out.succeeded += r.succeeded;
          out.results.push(...r.results);
        }
      }
      return out;
    },
  }),

  // ---- keyframes ---------------------------------------------------------------------------
  tool({
    name: "add_keyframe",
    group: "effects",
    title: "Add a keyframe",
    description:
      "Add a keyframe to an effect parameter at a time, optionally with a value and interpolation; turns animation (the stopwatch) on if needed. If a keyframe already exists at that time its value is updated. " +
      "Without `value` the keyframe takes the value the parameter currently has at that time. Times are sequence seconds by default (see time_base). A parameter that cannot be keyframed fails with UNSUPPORTED. " +
      "Returns time, clip_source_time, value and keyframe_count. Use add_keyframes for several keyframes, and the dedicated tools (animate_clip_transform, fade_in_clip, add_volume_keyframes) for common animations.",
    input: {
      ...seqRef,
      ...clipRef,
      ...effectRef,
      ...paramRef,
      time: z.number().describe("Keyframe time, in seconds (see time_base)."),
      value: paramValue.optional().describe("Value at the keyframe (number, boolean, [x, y] or string). Omit to keep the value the parameter has at that time."),
      interpolation: interpolation.optional(),
      time_base: timeBase,
    },
  }),
  tool({
    name: "add_keyframes",
    group: "effects",
    title: "Add several keyframes",
    description:
      "Add a batch of keyframes (time/value pairs, optional interpolation each) to one effect parameter; turns animation on if needed. A keyframe at an existing keyframe's time updates it. With replace_existing the parameter's current keyframes are removed first. Returns added, removed_existing and the resulting keyframe list (index, time, value).",
    input: {
      ...seqRef,
      ...clipRef,
      ...effectRef,
      ...paramRef,
      keyframes: z
        .array(
          z.object({
            time: z.number().describe("Keyframe time, in seconds (see time_base)."),
            value: paramValue,
            interpolation: interpolation.optional(),
          }),
        )
        .min(1)
        .describe("Keyframes to add, each {time, value, interpolation?}."),
      replace_existing: z.boolean().optional().describe("Remove the parameter's existing keyframes first. Default false."),
      time_base: timeBase,
    },
  }),
  tool({
    name: "list_keyframes",
    group: "effects",
    title: "List keyframes of a parameter",
    description:
      "List the keyframes of one effect parameter in time order: index, time and value, plus supports_keyframes, time_varying and (for a static parameter) its value. Interpolation types cannot be read back from Premiere. For Motion/Opacity keyframes of a clip get_transform_keyframes gives a friendlier view.",
    input: { ...seqRef, ...clipRef, ...effectRef, ...paramRef, time_base: timeBase },
    annotations: { readOnly: true },
  }),
  tool({
    name: "remove_keyframe",
    group: "effects",
    title: "Remove a keyframe",
    description:
      "Remove the keyframe of an effect parameter at a time. The nearest keyframe within `tolerance` seconds is removed; fails with NOT_FOUND when there is none. Returns removed_time and the remaining keyframe_count. Use remove_keyframes_in_range or clear_keyframes for several.",
    input: {
      ...seqRef,
      ...clipRef,
      ...effectRef,
      ...paramRef,
      time: z.number().describe("Time of the keyframe, in seconds (see time_base)."),
      tolerance: z.number().min(0).optional().describe("How far from `time` the keyframe may be, in seconds. Default half a frame of the sequence."),
      time_base: timeBase,
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "remove_keyframes_in_range",
    group: "effects",
    title: "Remove keyframes in a time range",
    description:
      "Remove every keyframe of an effect parameter between start_time and end_time (both inclusive). Animation stays on. Returns removed_count, removed_times and the remaining keyframe_count.",
    input: {
      ...seqRef,
      ...clipRef,
      ...effectRef,
      ...paramRef,
      start_time: z.number().describe("Range start, in seconds (see time_base)."),
      end_time: z.number().describe("Range end, in seconds (see time_base). Must not be before start_time."),
      time_base: timeBase,
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "clear_keyframes",
    group: "effects",
    title: "Remove all keyframes of a parameter",
    description:
      "Remove every keyframe of an effect parameter and turn its animation off (unless keep_time_varying is true). The parameter then holds the static value it had before it was animated, not the value of a keyframe: set it with set_effect_parameter if needed. Returns removed_count, time_varying and the resulting static value.",
    input: {
      ...seqRef,
      ...clipRef,
      ...effectRef,
      ...paramRef,
      keep_time_varying: z.boolean().optional().describe("Leave the stopwatch on after removing the keyframes. Default false."),
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "set_keyframe_interpolation",
    group: "effects",
    title: "Set keyframe interpolation",
    description:
      "Set the interpolation of one keyframe (at `time`) or of all keyframes (all=true) of an effect parameter: linear, hold, bezier, ease_in, ease_out or ease_in_out. The interpolation governs the segment from that keyframe to the next one. " +
      "Premiere cannot report interpolation back; check the effect with get_parameter_value_at_time. Fails with NOT_FOUND when no keyframe matches. Returns changed and the times of the changed keyframes.",
    input: {
      ...seqRef,
      ...clipRef,
      ...effectRef,
      ...paramRef,
      interpolation,
      time: z.number().optional().describe("Time of the keyframe, in seconds (see time_base). Required unless all is true."),
      all: z.boolean().optional().describe("Apply to every keyframe of the parameter; time is then ignored. Default false."),
      tolerance: z.number().min(0).optional().describe("How far from `time` the keyframe may be, in seconds. Default half a frame of the sequence."),
      time_base: timeBase,
    },
  }),
  tool({
    name: "set_parameter_time_varying",
    group: "effects",
    title: "Toggle animation of a parameter",
    description:
      "Turn the animation stopwatch of an effect parameter on or off. Turning it off deletes the parameter's keyframes and leaves the static value it had before it was animated (same as clear_keyframes). Turning it on fails with UNSUPPORTED for a parameter that cannot be keyframed. Returns previous, time_varying, keyframe_count and value.",
    input: {
      ...seqRef,
      ...clipRef,
      ...effectRef,
      ...paramRef,
      time_varying: z.boolean().describe("true = animated (keyframes allowed), false = static."),
    },
    annotations: { idempotent: true },
  }),

  // ---- conveniences ------------------------------------------------------------------------
  tool({
    name: "apply_gaussian_blur",
    group: "effects",
    title: "Apply Gaussian Blur",
    description:
      "Add a Gaussian Blur effect to a video clip and set its blurriness in one call (apply_video_effect + set_effect_parameter). If Premiere rejects a value the new effect is removed again and the call fails. Returns effect_index, legacy and the values read back.",
    input: {
      ...seqRef,
      ...clipRef,
      blurriness: z.number().min(0).describe("Blur amount in the effect's own units: Amount (current Gaussian Blur) or Blurriness (legacy). 0 = none."),
      legacy: z.boolean().optional().describe('Use "Gaussian Blur (Legacy)" instead of the current "Gaussian Blur" effect. Default false; implied by dimensions or repeat_edge_pixels.'),
      dimensions: z.enum(["both", "horizontal", "vertical"]).optional().describe("Blur direction. Only the legacy effect has it, so giving it selects the legacy effect."),
      repeat_edge_pixels: z.boolean().optional().describe("Avoid dark edges by repeating the border pixels. Only the legacy effect has it, so giving it selects the legacy effect."),
    },
  }),
  tool({
    name: "apply_flip",
    group: "effects",
    title: "Flip a clip",
    description:
      "Mirror a video clip by adding the Horizontal Flip and/or Vertical Flip effect. direction \"both\" adds the two effects (a 180 degree turn). Calling it again adds another flip, which cancels the first: remove the effect instead with remove_effect. Returns added (effect names) and the clip's effect list.",
    input: {
      ...seqRef,
      ...clipRef,
      direction: z.enum(["horizontal", "vertical", "both"]).describe('"horizontal" mirrors left-right, "vertical" mirrors top-bottom, "both" does both.'),
    },
  }),
  tool({
    name: "apply_black_and_white",
    group: "effects",
    title: "Apply Black & White",
    description:
      "Make a video clip greyscale by adding the Black & White effect (no settings). Returns the new effect_index. For a graded monochrome look use set_lumetri_basic (saturation 0) or apply_hue_saturation instead.",
    input: { ...seqRef, ...clipRef },
  }),
  tool({
    name: "apply_tint",
    group: "effects",
    title: "Apply Tint",
    description:
      "Add a Tint effect to a video clip and set the colours that black and white are mapped to, plus the tint amount. If Premiere rejects a value the new effect is removed again and the call fails. Returns effect_index and the values read back (colours as [r, g, b, a], 0-255).",
    input: {
      ...seqRef,
      ...clipRef,
      map_black_to: color.optional().describe('Colour that black is mapped to, [r, g, b] or "#rrggbb". Default black.'),
      map_white_to: color.optional().describe('Colour that white is mapped to, [r, g, b] or "#rrggbb". Default white.'),
      amount: z.number().min(0).max(100).optional().describe("Amount to tint, 0-100 percent. Default 100."),
    },
  }),
  tool({
    name: "apply_mosaic",
    group: "effects",
    title: "Apply Mosaic",
    description:
      "Pixelate a whole video clip by adding the \"Mosaic (Legacy)\" effect (the one with block counts) and setting the number of blocks. Fewer blocks = coarser. It covers the full frame; there is no mask option. Returns effect_index and the values read back.",
    input: {
      ...seqRef,
      ...clipRef,
      horizontal_blocks: z.number().int().min(1).describe("Number of blocks across the frame."),
      vertical_blocks: z.number().int().min(1).optional().describe("Number of blocks down the frame. Default: same as horizontal_blocks."),
      sharp_colors: z.boolean().optional().describe("Use the colour of the centre pixel of each block instead of the average. Default false."),
    },
  }),
  tool({
    name: "apply_sharpen",
    group: "effects",
    title: "Apply Sharpen",
    description: "Add a Sharpen effect to a video clip and set its amount in one call. Returns effect_index and the value read back.",
    input: {
      ...seqRef,
      ...clipRef,
      amount: z.number().min(0).describe("Sharpen amount (Premiere's Sharpen Amount value; 10-40 is typical)."),
    },
  }),
  tool({
    name: "apply_transform_effect",
    group: "effects",
    title: "Apply the Transform effect",
    description:
      "Add the Transform effect (a second, effect-level transform that supports motion blur via shutter angle) to a video clip and set any of its values; omitted values keep the effect's defaults. This is not the clip's intrinsic Motion: use set_clip_transform and the other motion tools for that. " +
      "Position and anchor point are normalised [x, y]: [0.5, 0.5] is the frame centre, [0, 0] the top-left corner. If Premiere rejects a value the new effect is removed again and the call fails. Returns effect_index and the values read back.",
    input: {
      ...seqRef,
      ...clipRef,
      position: z.array(z.number()).length(2).optional().describe("Normalised [x, y] (0-1 of the frame). Effect default [0.5, 0.5]."),
      anchor_point: z.array(z.number()).length(2).optional().describe("Normalised [x, y] (0-1 of the frame). Effect default [0.5, 0.5]."),
      scale: z.number().min(0).optional().describe("Uniform scale in percent (100 = unchanged); turns the effect's Uniform Scale on. Effect default 100."),
      rotation: z.number().optional().describe("Rotation in degrees, clockwise. Effect default 0."),
      opacity: z.number().min(0).max(100).optional().describe("Opacity in percent, 0-100. Effect default 100."),
      skew: z.number().optional().describe("Skew amount (the effect's Skew value). Effect default 0."),
      shutter_angle: z.number().min(0).max(360).optional().describe("Shutter angle in degrees (0-360) for motion blur; also turns off \"Use Composition's Shutter Angle\". Omit to leave motion blur as is."),
    },
  }),
  tool({
    name: "apply_drop_shadow",
    group: "effects",
    title: "Apply Drop Shadow",
    description:
      "Add a Drop Shadow effect to a video clip (titles, logos, scaled-down pictures) and set its look; omitted values keep the effect's defaults. If Premiere rejects a value the new effect is removed again and the call fails. Returns effect_index and the values read back (opacity in percent).",
    input: {
      ...seqRef,
      ...clipRef,
      color: color.optional().describe('Shadow colour, [r, g, b] (0-255) or "#rrggbb". Default black.'),
      opacity: z.number().min(0).max(100).optional().describe("Shadow opacity in percent, 0-100 (converted to the effect's 0-255 scale). Default 50."),
      direction: z.number().optional().describe("Direction in degrees (135 = down-right). Default 135."),
      distance: z.number().min(0).optional().describe("Offset from the clip in pixels. Default 5."),
      softness: z.number().min(0).optional().describe("Edge blur in pixels. Default 0."),
      shadow_only: z.boolean().optional().describe("Render only the shadow, not the picture. Default false."),
    },
  }),
  tool({
    name: "apply_warp_stabilizer",
    group: "effects",
    title: "Apply Warp Stabilizer",
    description:
      "Add the Warp Stabilizer effect to a video clip. Premiere analyses the clip in the background: this call returns immediately with analysis_started true and analysis_complete null; a script cannot wait for or read the analysis progress. " +
      "The clip's frame size must match the sequence and the clip must not have speed changes, or Premiere shows a warning banner instead of stabilising. Optionally set smoothness. Returns effect_index and smoothness read back.",
    input: {
      ...seqRef,
      ...clipRef,
      smoothness: z.number().min(0).max(100).optional().describe("Smoothness in percent, 0-100. Default: the effect's 50."),
    },
    timeoutMs: 120000,
  }),
];
