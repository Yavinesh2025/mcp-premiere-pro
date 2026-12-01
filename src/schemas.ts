import { z } from "zod";

/**
 * Reusable argument fragments. Spread them into a tool's `input` so every tool addresses
 * sequences, clips, tracks and project items the same way:
 *
 *   input: { ...seqRef, ...clipRef, amount: z.number() }
 */

/** Which sequence to act on. Omit all to use the active sequence. */
export const seqRef = {
  sequence_id: z.string().optional().describe("Stable sequence id (from list_sequences). Omit to use the active sequence."),
  sequence_name: z.string().optional().describe("Sequence name; used only when sequence_id is not given."),
};

export const trackType = z.enum(["video", "audio"]).describe('Track type: "video" or "audio".');

/** A track inside the resolved sequence. */
export const trackRef = {
  track_type: trackType,
  track_index: z.number().int().min(0).describe("0-based track index (0 = V1 or A1)."),
};

/** A clip on the timeline: by stable id, or by position in a track. */
export const clipRef = {
  clip_id: z.string().optional().describe("Stable clip id (from get_sequence_structure / list_clips). Preferred."),
  track_type: trackType.optional().describe('Used with track_index + clip_index when clip_id is not given. Default "video".'),
  track_index: z.number().int().min(0).optional().describe("0-based track index (0 = V1 or A1)."),
  clip_index: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("0-based index of the clip in its track's clip list, as reported by list_clips / get_sequence_structure. Usually time order, but a moved clip can keep its old index, and indices shift after edits: prefer clip_id."),
};

/** A project item (clip, bin, sequence item) in the Project panel. */
export const itemRef = {
  item_id: z.string().optional().describe("Stable project item id (from list_project_items). Preferred."),
  item_path: z.string().optional().describe('Path in the Project panel, e.g. "Footage/Day 1/clip.mp4".'),
  item_name: z.string().optional().describe("Item name; the first match in the project is used."),
};

/** A bin. Omit all to mean the project root. */
export const binRef = {
  bin_id: z.string().optional().describe("Stable id of the bin. Omit all bin_* arguments to use the project root."),
  bin_path: z.string().optional().describe('Bin path, e.g. "Footage/Day 1".'),
  bin_name: z.string().optional().describe("Bin name; the first match is used."),
};

export const seconds = (what: string) => z.number().describe(`${what}, in seconds.`);
export const secondsMin0 = (what: string) => z.number().min(0).describe(`${what}, in seconds.`);
export const filePath = (what: string) => z.string().min(1).describe(`${what}. Absolute path.`);
