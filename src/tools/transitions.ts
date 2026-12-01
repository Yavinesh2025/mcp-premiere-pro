import { z } from "zod";
import { tool, type ToolDef } from "../registry.js";
import { seqRef, clipRef, trackType } from "../schemas.js";

/**
 * Group "transitions": transition objects on the timeline (Cross Dissolve, Dip to Black,
 * Constant Power ...). Opacity/volume fades by keyframes and effects belong to other groups.
 *
 * Premiere centres a transition on a cut even when the clips have no media handles (unused
 * frames beyond their in/out points); it then fills the missing part with repeated frames,
 * exactly as in the UI. Every add tool reads the track back and reports where the transition landed.
 */

const GROUP = "transitions";

const durationArg = z.number().positive().max(60).optional().describe("Transition duration in seconds, up to 60. Default 1. Snapped to whole frames.");

const alignmentArg = z
  .enum(["center", "start_at_cut", "end_at_cut"])
  .optional()
  .describe(
    'Where the transition sits on a cut: "center" (default; half before, half after the cut), "start_at_cut" (begins at the cut and plays over the incoming clip) or "end_at_cut" (ends at the cut and plays over the outgoing clip). At a clip edge with no adjacent clip the transition is single-sided and lies inside the clip whatever the alignment.',
  );

const replaceArg = z
  .boolean()
  .optional()
  .describe("If a transition already sits on that edge or cut: true (default) replaces it, false leaves it and reports the edge as skipped.");

const trackArgs = {
  track_type: trackType,
  track_index: z.number().int().min(0).describe("0-based track index (0 = V1 or A1)."),
};

const pickArgs = {
  ...trackArgs,
  transition_index: z.number().int().min(0).optional().describe("0-based index of the transition on the track, in time order (from list_track_transitions)."),
  time: z.number().min(0).optional().describe("Used when transition_index is not given: a sequence time in seconds inside the transition."),
};

const SHAPE =
  "Each transition is {track_type, track_index, transition_index, transition_id, name, match_name, start, end, duration, cut_time, alignment, edge, from_clip, to_clip}: times in seconds of sequence time; edge is \"cut\" (between two adjacent clips), \"clip_start\" or \"clip_end\" (single-sided); alignment is center / start_at_cut / end_at_cut / offset for cuts; from_clip / to_clip are {clip_id, name, clip_index, start, end} of the outgoing / incoming clip (null on the missing side).";

function addClipTool(type: "video" | "audio") {
  const dflt = type === "video" ? "Cross Dissolve" : "Constant Power";
  return tool({
    name: `add_${type}_transition`,
    group: GROUP,
    title: `Add ${type} transition to a clip`,
    description:
      `Add a ${type} transition at the start, end or both edges of one ${type} clip. If the edge touches an adjacent clip the transition joins the two clips (aligned per alignment); otherwise it is single-sided inside the clip (a fade from/to nothing). ` +
      `A clip on a ${type === "video" ? "audio" : "video"} track fails with BAD_ARGS${type === "audio" ? ' (pass track_type "audio" when addressing the clip by position)' : ""}; a clip too short for the duration fails with FAILED. ` +
      `Use add_transition_at_cut to target a cut by time, add_transitions_to_all_cuts for a whole track. Names come from list_${type}_transitions. ` +
      `Returns {clip, added: [transition...], skipped: [...]}. ${SHAPE}`,
    input: {
      ...seqRef,
      ...clipRef,
      name: z.string().optional().describe(`Exact transition name, case-insensitive, e.g. "${dflt}"${type === "video" ? ', "Dip to Black", "Film Dissolve"' : ', "Constant Gain", "Exponential Fade"'}. Default "${dflt}".`),
      position: z.enum(["start", "end", "both"]).optional().describe('Which edge of the clip: "start" (in edge), "end" (out edge, default) or "both".'),
      duration: durationArg,
      alignment: alignmentArg,
      replace_existing: replaceArg,
    },
    annotations: { readOnly: false },
  });
}

export const tools: ToolDef[] = [
  tool({
    name: "list_video_transitions",
    group: GROUP,
    title: "List video transitions",
    description:
      'List the names of the video transitions installed in Premiere Pro (about 157 in 26.5, legacy ones included), optionally filtered by a substring. Use a name with add_video_transition, add_transition_at_cut, add_transitions_to_all_cuts or replace_transition. Returns {total, count, names}. Use list_video_effects for effects.',
    input: {
      filter: z.string().optional().describe('Only names containing this text, case-insensitive, e.g. "dissolve" or "wipe". Omit to list all.'),
      include_legacy: z.boolean().optional().describe('Include names marked "(Legacy)" or "(Obsolete)". Default true.'),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "list_audio_transitions",
    group: GROUP,
    title: "List audio transitions",
    description:
      "List the audio transition (crossfade) names installed in Premiere Pro: Constant Power, Constant Gain and Exponential Fade in 26.5. Use a name with add_audio_transition or add_transition_at_cut on an audio track. Returns {count, names}.",
    input: {},
    annotations: { readOnly: true },
  }),
  addClipTool("video"),
  addClipTool("audio"),
  tool({
    name: "add_transition_at_cut",
    group: GROUP,
    title: "Add transition at a cut",
    description:
      "Find the cut (one clip ending exactly where the next starts) nearest to a time on a track, within tolerance, and put a transition there (centred by default). Fails with NOT_FOUND when no cut is within tolerance. " +
      "Use list_cuts to see the cuts, add_video_transition / add_audio_transition for a clip edge without a neighbour. Returns {cut_time, skipped, transition, replaced}. " + SHAPE,
    input: {
      ...seqRef,
      ...trackArgs,
      time: z.number().min(0).describe("Sequence time near the cut, in seconds."),
      tolerance: z.number().min(0).optional().describe("How far from time the cut may be, in seconds. Default 1."),
      name: z.string().optional().describe('Exact transition name, case-insensitive, of the track\'s type. Default "Cross Dissolve" on a video track, "Constant Power" on an audio track.'),
      duration: durationArg,
      alignment: alignmentArg,
      replace_existing: replaceArg,
    },
    annotations: { readOnly: false },
  }),
  tool({
    name: "add_transitions_to_all_cuts",
    group: GROUP,
    title: "Add transitions to every cut",
    description:
      "Put the same transition on every cut of one track, or of every track of a type (default: all video tracks). With include_audio, also adds an audio crossfade on the linked audio tracks where they are cut at the same time. " +
      "Unlike the single-cut tools, existing transitions are kept (reported in skipped_cuts) unless replace_existing is true. Gaps are not cuts. A cut that fails is reported in errors and the rest continue; an unknown transition name fails the whole call. " +
      "Returns {cuts, added, skipped, failed, transitions, skipped_cuts, errors}. " + SHAPE,
    input: {
      ...seqRef,
      track_type: trackType.optional().describe('Which kind of track to scan. Default "video".'),
      track_index: z.number().int().min(0).optional().describe("Only this 0-based track. Omit to scan every track of track_type."),
      name: z.string().optional().describe('Exact transition name, case-insensitive, for the scanned tracks. Default "Cross Dissolve" (video) / "Constant Power" (audio).'),
      duration: durationArg,
      alignment: alignmentArg,
      include_audio: z.boolean().optional().describe("Video scans only: also crossfade the linked audio at each video cut. Default false."),
      audio_name: z.string().optional().describe('Audio transition used with include_audio. Default "Constant Power".'),
      audio_duration: z.number().positive().max(60).optional().describe("Audio crossfade duration in seconds, up to 60. Default: same as duration."),
      replace_existing: z.boolean().optional().describe("Replace transitions already on a cut. Default false (they are skipped)."),
    },
    annotations: { readOnly: false },
    timeoutMs: 300000,
    handler: async (args, ctx) => {
      const scanType = args.track_type ?? "video";
      const plan = await ctx.host<{ targets: { track_type: "video" | "audio"; track_index: number; time: number; from_clip: string; to_clip: string }[] }>(
        "_transitions_plan_cuts",
        { sequence_id: args.sequence_id, sequence_name: args.sequence_name, track_type: scanType, track_index: args.track_index, include_audio: args.include_audio },
      );
      const out = { cuts: plan.targets.length, added: 0, skipped: 0, failed: 0, transitions: [] as unknown[], skipped_cuts: [] as unknown[], errors: [] as unknown[] };
      // One host call per cut: QE calls are never looped inside a single host call.
      for (const tg of plan.targets) {
        const isAudioExtra = tg.track_type !== scanType;
        try {
          const r = await ctx.host<{ skipped: boolean; transition: unknown }>("add_transition_at_cut", {
            sequence_id: args.sequence_id,
            sequence_name: args.sequence_name,
            track_type: tg.track_type,
            track_index: tg.track_index,
            time: tg.time,
            tolerance: 0,
            name: isAudioExtra ? args.audio_name : args.name,
            duration: isAudioExtra ? args.audio_duration ?? args.duration : args.duration,
            alignment: args.alignment,
            replace_existing: args.replace_existing ?? false,
          });
          if (r.skipped) {
            out.skipped++;
            out.skipped_cuts.push({ track_type: tg.track_type, track_index: tg.track_index, time: tg.time, existing: r.transition });
          } else {
            out.added++;
            out.transitions.push(r.transition);
          }
        } catch (err) {
          const e = err as { code?: string; message?: string };
          // A bad name fails every cut the same way: stop at once.
          if (e.code === "NOT_FOUND" && /transition named/.test(e.message || "")) throw err;
          out.failed++;
          out.errors.push({ track_type: tg.track_type, track_index: tg.track_index, time: tg.time, code: e.code, message: e.message });
        }
      }
      return out;
    },
  }),
  tool({
    name: "list_cuts",
    group: GROUP,
    title: "List cuts on a track",
    description:
      "List the cuts on one track: every place where a clip ends exactly where the next one starts (gaps are not cuts), with the two clips and the transition already on the cut (or null). Use it before add_transition_at_cut. Returns {clip_count, count, cuts: [{time, from_clip, to_clip, transition}]}.",
    input: { ...seqRef, ...trackArgs },
    annotations: { readOnly: true },
  }),
  tool({
    name: "list_track_transitions",
    group: GROUP,
    title: "List transitions on a track",
    description:
      "List the transitions on one track in time order, with the clips each one joins. transition_index in the result is what remove_transition, set_transition_duration and replace_transition take. Returns {count, transitions}. " +
      SHAPE,
    input: { ...seqRef, ...trackArgs },
    annotations: { readOnly: true },
  }),
  tool({
    name: "list_sequence_transitions",
    group: GROUP,
    title: "List all transitions in a sequence",
    description: "List the transitions on every track of a sequence (or every track of one type). Use list_track_transitions for one track. Returns {count, transitions}. " + SHAPE,
    input: { ...seqRef, track_type: trackType.optional().describe('Only "video" or only "audio" tracks. Default: both.') },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_clip_transitions",
    group: GROUP,
    title: "Get a clip's transitions",
    description: "Return the transitions touching one clip: at_start (on its in edge, or null), at_end (on its out edge, or null), and the full list. " + SHAPE,
    input: { ...seqRef, ...clipRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "remove_transition",
    group: GROUP,
    title: "Remove a transition",
    description:
      "Delete one transition from a track, chosen by transition_index (from list_track_transitions) or by a time inside it. The clips are not changed. Fails with NOT_FOUND when nothing matches. Use remove_all_transitions for a whole track or sequence. Returns {removed, remaining}.",
    input: { ...seqRef, ...pickArgs },
    annotations: { destructive: true },
  }),
  tool({
    name: "remove_all_transitions",
    group: GROUP,
    title: "Remove all transitions",
    description:
      "Delete every transition on one track (track_type + track_index), on every track of one type (track_type only), or in the whole sequence (neither). The clips are not changed. Returns {removed, remaining, tracks_visited}.",
    input: {
      ...seqRef,
      track_type: trackType.optional().describe('Limit to "video" or "audio" tracks. Required with track_index. Omit both for the whole sequence.'),
      track_index: z.number().int().min(0).optional().describe("Only this 0-based track (0 = V1 or A1). Needs track_type."),
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "set_transition_duration",
    group: GROUP,
    title: "Change a transition's duration",
    description:
      "Change the duration of an existing transition, chosen by transition_index or time. It stays on the same cut or clip edge and keeps its alignment (or takes the alignment given); its Effect Controls settings are kept. The new start/end are written directly; if Premiere refuses them, the transition is removed and re-added with the same name (method is then \"removed and re-added\" and custom settings are lost). Returns {before, after, method}.",
    input: {
      ...seqRef,
      ...pickArgs,
      duration: z.number().positive().max(60).describe("New duration in seconds, up to 60. Snapped to whole frames."),
      alignment: alignmentArg,
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "replace_transition",
    group: GROUP,
    title: "Replace a transition with another",
    description:
      'Swap an existing transition for a different one (e.g. Cross Dissolve -> Dip to Black) on the same clip edge, chosen by transition_index or time. Keeps its alignment (an "offset" alignment becomes "center") and, unless duration is given, its duration. The old transition\'s Effect Controls settings are not carried over. If adding the new one fails, the original is put back. Returns {before, after}.',
    input: {
      ...seqRef,
      ...pickArgs,
      name: z.string().describe("Exact name of the new transition, case-insensitive, of the track's type (see list_video_transitions / list_audio_transitions)."),
      duration: z.number().positive().max(60).optional().describe("New duration in seconds, up to 60. Default: keep the current one."),
    },
    annotations: { destructive: true },
  }),
];
