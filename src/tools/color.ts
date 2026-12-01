import { z } from "zod";
import { tool, type ToolDef } from "../registry.js";
import { seqRef, clipRef, itemRef, trackType } from "../schemas.js";

/**
 * Group "color": Lumetri Color grading, looks and LUTs, colour-correction effect conveniences,
 * sequence colour management and media colour-space overrides.
 * Generic effect machinery (any effect, any parameter, keyframes) lives in group "effects";
 * Black & White and Tint conveniences live there too.
 */

const clipItem = z.object({
  clip_id: z.string().optional().describe("Stable clip id. Preferred."),
  track_type: trackType.optional().describe('Used with track_index + clip_index when clip_id is not given. Default "video".'),
  track_index: z.number().int().min(0).optional().describe("0-based track index."),
  clip_index: z.number().int().min(0).optional().describe("0-based position of the clip in its track."),
});
const clipList = z.array(clipItem).min(1);

const lumetriIndex = {
  lumetri_index: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Which Lumetri Color instance when the clip has several: 0 = the first one in the clip's effect list (default)."),
};

const basicFields = {
  exposure: z.number().min(-5).max(5).optional().describe("Exposure in stops, -5 to 5. Default 0."),
  contrast: z.number().min(-100).max(100).optional().describe("Contrast, -100 to 100. Default 0."),
  highlights: z.number().min(-100).max(100).optional().describe("Highlights, -100 to 100. Default 0."),
  shadows: z.number().min(-100).max(100).optional().describe("Shadows, -100 to 100. Default 0."),
  whites: z.number().min(-100).max(100).optional().describe("Whites, -100 to 100. Default 0."),
  blacks: z.number().min(-100).max(100).optional().describe("Blacks, -100 to 100. Default 0."),
  temperature: z.number().min(-100).max(100).optional().describe("White balance temperature, -100 (cooler, blue) to 100 (warmer, yellow). Default 0."),
  tint: z.number().min(-100).max(100).optional().describe("White balance tint, -100 (green) to 100 (magenta). Default 0."),
  saturation: z.number().min(0).max(200).optional().describe("Basic Correction saturation in percent, 0 (greyscale) to 200. Default 100."),
};

const addIfMissing = z
  .boolean()
  .optional()
  .describe("Add a Lumetri Color effect first when the clip has none. Default true; with false a clip without Lumetri fails with NOT_FOUND.");

export const tools: ToolDef[] = [
  // ---- Lumetri Color -----------------------------------------------------------------------
  tool({
    name: "apply_lumetri",
    group: "color",
    title: "Add Lumetri Color to a clip",
    description:
      "Make sure a video clip has a Lumetri Color effect: adds one with default settings, or returns the existing one (no second instance unless always_add is true). " +
      "Returns lumetri_index, effect_index (position among all of the clip's effects), whether it was added, and the parameter count. Use the set_lumetri_* tools afterwards.",
    input: {
      ...seqRef,
      ...clipRef,
      always_add: z.boolean().optional().describe("Add another Lumetri Color even when the clip already has one. Default false."),
    },
  }),
  tool({
    name: "get_lumetri_settings",
    group: "color",
    title: "Read Lumetri Color settings",
    description:
      "Read a clip's Lumetri Color effect. Returns the named controls (basic, creative, vignette: plain numbers keyed like the set_lumetri_* arguments), the applied look and LUT, " +
      "and, with include_all, every one of its ~130 parameters grouped by panel section (general, basic, creative, curves, color_wheels, hsl_secondary, vignette, other) with param_index, display name and value. " +
      "Many Lumetri parameters have empty or duplicated display names: use param_index with set_lumetri_parameter. Opaque data parameters (curves, wheels, LUT blobs) report value_type \"data\" and no value. Read-only.",
    input: {
      ...seqRef,
      ...clipRef,
      ...lumetriIndex,
      include_all: z.boolean().optional().describe("Also list every parameter grouped by section. Default false."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_lumetri_basic",
    group: "color",
    title: "Set Lumetri Basic Correction",
    description:
      "Set any subset of the Lumetri Color Basic Correction sliders on one clip (exposure, contrast, highlights, shadows, whites, blacks, temperature, tint, saturation). " +
      "Adds Lumetri Color first when the clip has none (add_if_missing). Values are static (fails on a keyframed slider). Returns each slider's previous and new value read back from Premiere.",
    input: { ...seqRef, ...clipRef, ...lumetriIndex, ...basicFields, add_if_missing: addIfMissing },
  }),
  tool({
    name: "set_lumetri_creative",
    group: "color",
    title: "Set Lumetri Creative adjustments",
    description:
      "Set the Lumetri Color Creative section on one clip: look intensity, faded film, sharpen, vibrance, saturation and tint balance (any subset). " +
      "To choose the look itself use apply_lumetri_look. Adds Lumetri Color first when missing. Returns previous and new values read back.",
    input: {
      ...seqRef,
      ...clipRef,
      ...lumetriIndex,
      look_intensity: z.number().min(0).max(200).optional().describe("Strength of the applied creative look in percent, 0-200. Default 100."),
      faded_film: z.number().min(0).max(100).optional().describe("Faded film, 0-100. Default 0."),
      sharpen: z.number().min(-100).max(100).optional().describe("Sharpen, -100 to 100. Default 0."),
      vibrance: z.number().min(-100).max(100).optional().describe("Vibrance, -100 to 100. Default 0."),
      saturation: z.number().min(0).max(200).optional().describe("Creative saturation in percent, 0-200. Default 100."),
      tint_balance: z.number().min(-100).max(100).optional().describe("Balance between the shadow tint and highlight tint, -100 to 100. Default 0."),
      add_if_missing: addIfMissing,
    },
  }),
  tool({
    name: "set_lumetri_vignette",
    group: "color",
    title: "Set Lumetri vignette",
    description:
      "Set the Lumetri Color Vignette section on one clip (any subset). Negative amount darkens the edges, positive lightens them. Adds Lumetri Color first when missing. Returns previous and new values read back.",
    input: {
      ...seqRef,
      ...clipRef,
      ...lumetriIndex,
      amount: z.number().min(-5).max(5).optional().describe("Vignette amount, -5 (dark edges) to 5 (light edges). Default 0 (off)."),
      midpoint: z.number().min(0).max(100).optional().describe("How far the vignette reaches toward the centre, 0-100. Default 50."),
      roundness: z.number().min(-100).max(100).optional().describe("Roundness, -100 (rectangular) to 100 (circular). Default 0."),
      feather: z.number().min(0).max(100).optional().describe("Edge softness, 0-100. Default 50."),
      add_if_missing: addIfMissing,
    },
  }),
  tool({
    name: "set_lumetri_parameter",
    group: "color",
    title: "Set a Lumetri parameter by index",
    description:
      "Set one Lumetri Color parameter by param_index (from get_lumetri_settings with include_all) for anything the named tools do not cover, e.g. HSL Secondary or section on/off switches. " +
      "Numbers and booleans are set with value; colour parameters (e.g. White Balance) with color. Opaque data parameters cannot be set. Returns the previous and new value read back.",
    input: {
      ...seqRef,
      ...clipRef,
      ...lumetriIndex,
      param_index: z.number().int().min(0).describe("0-based Lumetri parameter index."),
      value: z.union([z.number(), z.boolean()]).optional().describe("New number or boolean value."),
      color: z
        .union([z.array(z.number().min(0).max(255)).min(3).max(4), z.string().regex(/^#?[0-9a-fA-F]{6}$/)])
        .optional()
        .describe('New colour for a colour parameter, [r, g, b] 0-255 or "#rrggbb".'),
    },
  }),
  tool({
    name: "reset_lumetri",
    group: "color",
    title: "Reset Lumetri Color",
    description:
      "Put every parameter of a clip's Lumetri Color back to its default (the values of a freshly added Lumetri Color), keeping the effect in place. " +
      "Returns how many parameters changed and any that could not be reset. Use remove_lumetri to delete the effect instead.",
    input: { ...seqRef, ...clipRef, ...lumetriIndex },
    annotations: { destructive: true },
  }),
  tool({
    name: "remove_lumetri",
    group: "color",
    title: "Remove Lumetri Color",
    description:
      "Delete Lumetri Color effects from a clip: one instance (lumetri_index) or all of them (all=true). Other effects and the intrinsic Motion and Opacity are untouched. Returns how many were removed and the clip's remaining effects.",
    input: {
      ...seqRef,
      ...clipRef,
      ...lumetriIndex,
      all: z.boolean().optional().describe("Remove every Lumetri Color instance on the clip. Default false (only lumetri_index, default 0)."),
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "copy_color_grade",
    group: "color",
    title: "Copy a Lumetri grade to other clips",
    description:
      "Copy every Lumetri Color parameter (basic, creative and look, curves, wheels, HSL, vignette) of one source clip to one or more target clips in the same sequence. " +
      "A target without Lumetri Color gets one; a target that has one is overwritten. Keyframed source parameters are copied as their current static value. Returns per target how many parameters were copied and which failed.",
    input: {
      ...seqRef,
      source_clip_id: z.string().optional().describe("Clip id of the graded source clip. Or use source_track_index + source_clip_index."),
      source_track_index: z.number().int().min(0).optional().describe("Source video track index (0 = V1)."),
      source_clip_index: z.number().int().min(0).optional().describe("Source clip position on its track."),
      source_lumetri_index: z.number().int().min(0).optional().describe("Which Lumetri instance of the source. Default 0."),
      targets: clipList.describe("Clips to receive the grade."),
    },
    timeoutMs: 120000,
  }),
  tool({
    name: "grade_clips",
    group: "color",
    title: "Apply one basic correction to many clips",
    description:
      "Apply the same Lumetri Basic Correction values to several video clips in one call: give `clips`, or video track_index to grade every clip on that track. " +
      "Adds Lumetri Color where missing. Returns per clip the values read back, or the error.",
    input: {
      ...seqRef,
      clips: clipList.optional().describe("Clips to grade. Omit to use track_index."),
      track_index: z.number().int().min(0).optional().describe("With no `clips`: grade every clip on this video track."),
      ...basicFields,
    },
    timeoutMs: 120000,
  }),

  // ---- looks and LUTs ----------------------------------------------------------------------
  tool({
    name: "list_lumetri_looks",
    group: "color",
    title: "List Lumetri looks",
    description:
      "List the Lumetri look presets installed in Premiere Pro (about 325: Cinespace, film stocks, Monochrome, SpeedLooks...), optionally filtered by a case-insensitive substring. Returns names that apply_lumetri_look accepts. Read-only.",
    input: {
      filter: z.string().optional().describe('Only names containing this text, case-insensitive, e.g. "kodak".'),
      limit: z.number().int().min(1).max(1000).optional().describe("Maximum names returned. Default 400."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "apply_lumetri_look",
    group: "color",
    title: "Apply a Lumetri look to a clip",
    description:
      "Apply one of Premiere's Lumetri look presets (see list_lumetri_looks) to a video clip, exactly as dropping it from the Effects panel: the preset arrives as a NEW Lumetri Color instance (first among the applied effects) carrying the look's creative LUT, input LUT and settings. " +
      "Set replace_existing to remove the clip's older Lumetri Color instances. Tune the look's strength afterwards with set_lumetri_creative look_intensity. " +
      "Works through Premiere's selection (the clip is selected for the call and the previous selection restored). Returns the new instance's lumetri_index, the look file and input LUT it uses, and its creative values.",
    input: {
      ...seqRef,
      ...clipRef,
      look_name: z.string().min(1).describe('Look name from list_lumetri_looks, matched case-insensitively, e.g. "Cinespace 25".'),
      replace_existing: z.boolean().optional().describe("Remove the clip's other Lumetri Color instances after applying. Default false (they stay, and stack)."),
    },
  }),

  // ---- other colour effects ------------------------------------------------------------------
  tool({
    name: "apply_brightness_contrast",
    group: "color",
    title: "Apply Brightness & Contrast",
    description:
      "Add a Brightness & Contrast effect to a video clip and set it. A quick level fix that is lighter than Lumetri. Returns the new effect's effect_index and the values read back (Premiere clamps brightness and contrast to -100..100).",
    input: {
      ...seqRef,
      ...clipRef,
      brightness: z.number().min(-100).max(100).optional().describe("Brightness, -100 to 100. Default 0."),
      contrast: z.number().min(-100).max(100).optional().describe("Contrast, -100 to 100. Default 0."),
    },
  }),
  tool({
    name: "apply_procamp",
    group: "color",
    title: "Apply ProcAmp",
    description:
      "Add a ProcAmp effect (broadcast-style processing amplifier) to a video clip and set brightness, contrast, hue and saturation in one effect. Returns the new effect's effect_index and the values read back.",
    input: {
      ...seqRef,
      ...clipRef,
      brightness: z.number().min(-100).max(100).optional().describe("Brightness offset, -100 to 100. Default 0."),
      contrast: z.number().min(0).max(200).optional().describe("Contrast in percent, 0-200. Default 100."),
      hue: z.number().min(-180).max(180).optional().describe("Hue rotation in degrees. Default 0."),
      saturation: z.number().min(0).max(200).optional().describe("Saturation in percent, 0 (greyscale) to 200. Default 100."),
    },
  }),

  // ---- colour management ----------------------------------------------------------------------
  tool({
    name: "get_sequence_color_settings",
    group: "color",
    title: "Get sequence colour settings",
    description:
      "Read a sequence's colour management: working colour space, the working colour spaces it accepts, auto tone mapping, auto input gamut compression, composite in linear colour and maximum bit depth. Read-only.",
    input: { ...seqRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_sequence_color_settings",
    group: "color",
    title: "Set sequence colour settings",
    description:
      'Change a sequence\'s colour management (any subset): working colour space (a name from get_sequence_color_settings: "Rec. 709", "Rec. 2100 HLG", "Rec. 2100 PQ", "ACEScct"), auto tone mapping, auto input gamut compression, composite in linear colour, maximum bit depth. ' +
      "Returns the settings read back after the change plus the previous values of what changed.",
    input: {
      ...seqRef,
      working_color_space: z.string().optional().describe("Working colour space name, case-insensitive."),
      auto_tone_map: z.boolean().optional().describe("Auto tone map media whose range exceeds the working colour space."),
      auto_input_gamut_compression: z.boolean().optional().describe("Automatically compress wide-gamut input into the working gamut."),
      composite_linear_color: z.boolean().optional().describe("Composite (blend layers) in linear colour."),
      maximum_bit_depth: z.boolean().optional().describe("Render at maximum bit depth."),
    },
  }),
  tool({
    name: "get_clip_media_color_space",
    group: "color",
    title: "Get media colour space",
    description:
      "Report the colour space of a project item's media, or of the media behind a timeline clip: the effective colour space, the one detected from the file, the override (null when none), whether the media is colour managed, and the names set_clip_media_color_space_override accepts. Read-only.",
    input: {
      ...itemRef,
      ...seqRef,
      ...clipRef,
      include_choices: z.boolean().optional().describe("Also list the override colour spaces this media accepts (about 35). Default true."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_clip_media_color_space_override",
    group: "color",
    title: "Override media colour space",
    description:
      'Override the colour space Premiere assumes for a piece of media (Interpret Footage > Colour Management), e.g. tag log footage as "Sony S-Log3/S-Gamut3.Cine" so it is converted correctly, or remove the override with clear=true. ' +
      "Address the media by project item, or by a timeline clip. It affects every use of the media. Returns the effective colour space read back and the previous one.",
    input: {
      ...itemRef,
      ...seqRef,
      ...clipRef,
      color_space: z.string().optional().describe('Override colour space name from get_clip_media_color_space, case-insensitive. Required unless clear is true.'),
      clear: z.boolean().optional().describe("Remove the override so the colour space detected from the file applies again."),
    },
  }),
  tool({
    name: "get_project_color_settings",
    group: "color",
    title: "Get project colour settings",
    description:
      "Read the project-wide colour settings that scripts can reach: the LUT interpolation method code and the codes this build supports (Project Settings > Color offers Trilinear and Tetrahedral), and the graphics white luminance in nits with its supported values (100, 203, 300). Read-only.",
    input: {},
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_project_color_settings",
    group: "color",
    title: "Set project colour settings",
    description:
      "Change the project's LUT interpolation method (a code from get_project_color_settings) and/or graphics white luminance (nits: 100, 203 or 300, used when mapping graphics and titles into HDR). Returns the settings read back and the previous values.",
    input: {
      lut_interpolation_method: z.number().int().min(0).optional().describe("LUT interpolation method code, one of supported_lut_interpolation_methods."),
      graphics_white_luminance: z.number().int().optional().describe("Graphics white luminance in nits, one of supported_graphics_white_luminances."),
    },
  }),
];
