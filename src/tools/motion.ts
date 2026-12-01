import { z } from "zod";
import { tool, type ToolDef } from "../registry.js";
import { seqRef, clipRef } from "../schemas.js";

/**
 * Group "motion": the intrinsic Motion and Opacity components of video clips, in friendly units
 * (pixels, percent, degrees): transform, crop, opacity, blend mode, fit/fill, picture-in-picture,
 * alignment, fades and simple transform animation.
 * Generic effect/keyframe tools live in "effects"; transitions in "transitions".
 */

const GROUP = "motion";

const units = z
  .enum(["pixels", "normalized"])
  .optional()
  .describe(
    'Unit of x/y. "pixels" (default): sequence-frame pixels for position (0,0 = top-left of the frame), source-frame pixels for the anchor point. "normalized": 0-1 fractions of the same frame (0.5, 0.5 = centre).',
  );

const STATIC_NOTE = " A parameter that is keyframed gets its keyframes removed first, so the new value holds for the whole clip.";

const transformFields = {
  position: z.array(z.number()).length(2).optional().describe("[x, y] where the clip's anchor point is placed, in `units` (default pixels of the sequence frame)."),
  scale: z.number().min(0).max(10000).optional().describe("Uniform scale in percent (100 = source pixels 1:1). Turns Uniform Scale on."),
  scale_width: z.number().min(0).max(10000).optional().describe("Horizontal scale in percent. With scale_height, sets non-uniform scale (turns Uniform Scale off)."),
  scale_height: z.number().min(0).max(10000).optional().describe("Vertical scale in percent. With scale_width, sets non-uniform scale (turns Uniform Scale off)."),
  rotation: z.number().optional().describe("Rotation in degrees, clockwise."),
  anchor_point: z.array(z.number()).length(2).optional().describe("[x, y] anchor point, in `units` (default pixels of the clip's SOURCE frame; centre = half the source size)."),
  anti_flicker: z.number().min(0).max(1).optional().describe("Anti-flicker filter amount, 0-1."),
  crop_left: z.number().min(0).max(100).optional().describe("Crop from the left edge, percent of the source width."),
  crop_top: z.number().min(0).max(100).optional().describe("Crop from the top edge, percent of the source height."),
  crop_right: z.number().min(0).max(100).optional().describe("Crop from the right edge, percent of the source width."),
  crop_bottom: z.number().min(0).max(100).optional().describe("Crop from the bottom edge, percent of the source height."),
  opacity: z.number().min(0).max(100).optional().describe("Opacity in percent."),
  blend_mode: z.string().optional().describe("Blend mode name (see set_clip_blend_mode)."),
  units,
};

const clipIds = z.array(z.string()).min(1).describe("Clip ids (from get_sequence_structure / list_clips). Video clips only.");

const easing = z
  .enum(["linear", "ease_in", "ease_out", "ease_in_out", "hold"])
  .optional()
  .describe(
    'Speed curve of the move. "linear" (default): constant speed. "ease_in": starts slowly and speeds up. "ease_out": starts fast and slows into the end value. "ease_in_out": slow at both ends. "hold": keeps the start value, then jumps to the end value at the end time.',
  );

const timeBase = z
  .enum(["clip", "sequence"])
  .optional()
  .describe('How start/end are measured. "clip" (default): seconds from the clip\'s start on the timeline (0 = first frame of the clip). "sequence": seconds on the timeline.');

export const tools: ToolDef[] = [
  tool({
    name: "get_clip_transform",
    group: GROUP,
    title: "Get clip transform",
    description:
      "Read a video clip's Motion and Opacity settings in friendly units: position (sequence pixels and normalised), scale, scale width/height, uniform-scale flag, rotation (degrees), anchor point (source pixels and normalised), anti-flicker, crop left/top/right/bottom (percent), opacity (percent), blend mode name, and for each whether it is keyframed. Also returns the source frame size, the sequence frame size and the clip's on-screen bounding box in sequence pixels. Pass `time` to read the animated values at that moment.",
    input: {
      ...seqRef,
      ...clipRef,
      time: z.number().optional().describe("Optional sequence time in seconds at which to evaluate keyframed values. Default: the static/current values."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_clip_position",
    group: GROUP,
    title: "Set clip position",
    description:
      "Move a video clip by setting its Motion Position: where the clip's anchor point (normally its centre) sits in the sequence frame. Pixels by default (0,0 = top-left, e.g. 960,540 is the centre of a 1920x1080 sequence); pass units=\"normalized\" for 0-1 fractions." +
      STATIC_NOTE +
      " Returns the clip's transform.",
    input: { ...seqRef, ...clipRef, x: z.number().describe("Horizontal position, in `units`."), y: z.number().describe("Vertical position, in `units`."), units },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_clip_scale",
    group: GROUP,
    title: "Set clip scale",
    description: "Set a video clip's uniform Motion Scale in percent (100 = source pixels 1:1) and turn Uniform Scale on." + STATIC_NOTE + " Use fit_clip_to_frame / fill_clip_to_frame to scale to the sequence frame. Returns the clip's transform.",
    input: { ...seqRef, ...clipRef, scale: z.number().min(0).max(10000).describe("Scale in percent.") },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_clip_scale_xy",
    group: GROUP,
    title: "Set non-uniform clip scale",
    description: "Stretch a video clip with separate horizontal and vertical scale in percent. Turns Uniform Scale off (Premiere's Scale becomes the height and Scale Width the width)." + STATIC_NOTE + " Returns the clip's transform.",
    input: {
      ...seqRef,
      ...clipRef,
      scale_width: z.number().min(0).max(10000).describe("Horizontal scale in percent."),
      scale_height: z.number().min(0).max(10000).describe("Vertical scale in percent."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_clip_rotation",
    group: GROUP,
    title: "Set clip rotation",
    description: "Rotate a video clip around its anchor point. Degrees, clockwise; values beyond 360 make extra turns." + STATIC_NOTE + " Returns the clip's transform.",
    input: { ...seqRef, ...clipRef, rotation: z.number().describe("Rotation in degrees, clockwise.") },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_clip_anchor_point",
    group: GROUP,
    title: "Set clip anchor point",
    description:
      "Set a video clip's anchor point: the point of the clip that Position places and that scale and rotation pivot around. Pixels of the clip's SOURCE frame by default (the centre of a 1920x1080 clip is 960,540); units=\"normalized\" for 0-1 fractions. Changing it moves the picture unless position is changed too; pass keep_in_place=true to compensate the position so the picture stays where it is." +
      STATIC_NOTE +
      " Returns the clip's transform.",
    input: {
      ...seqRef,
      ...clipRef,
      x: z.number().describe("Horizontal anchor, in `units`."),
      y: z.number().describe("Vertical anchor, in `units`."),
      units,
      keep_in_place: z.boolean().optional().describe("Adjust Position so the picture does not move. Default false."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_clip_anti_flicker",
    group: GROUP,
    title: "Set clip anti-flicker",
    description: "Set a video clip's Motion Anti-flicker Filter (0-1). Softens thin horizontal lines that flicker on interlaced displays." + STATIC_NOTE + " Returns the clip's transform.",
    input: { ...seqRef, ...clipRef, amount: z.number().min(0).max(1).describe("Anti-flicker amount, 0 (off) to 1.") },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_clip_transform",
    group: GROUP,
    title: "Set clip transform",
    description:
      "Set several Motion/Opacity values of one video clip in one call: position, scale (uniform) or scale_width + scale_height (non-uniform), rotation, anchor point, anti-flicker, crop, opacity and blend mode. Only the fields you pass change." +
      STATIC_NOTE +
      " Use set_clips_transform for the same change on several clips. Returns the clip's transform.",
    input: { ...seqRef, ...clipRef, ...transformFields },
    annotations: { idempotent: true },
  }),
  tool({
    name: "reset_clip_transform",
    group: GROUP,
    title: "Reset clip transform",
    description:
      "Put a video clip's Motion/Opacity parameters back to Premiere's defaults and remove their keyframes: position centre, scale 100 (uniform), rotation 0, anchor centre, anti-flicker 0, crop 0, opacity 100, blend mode normal. Choose which with `parts` (default all). Returns the clip's transform.",
    input: {
      ...seqRef,
      ...clipRef,
      parts: z
        .array(z.enum(["position", "scale", "rotation", "anchor_point", "anti_flicker", "crop", "opacity", "blend_mode"]))
        .optional()
        .describe("Which parameters to reset. Default: all of them."),
    },
    annotations: { destructive: true, idempotent: true },
  }),
  tool({
    name: "crop_clip",
    group: GROUP,
    title: "Crop clip",
    description:
      "Crop a video clip with the Motion component's Crop parameters, in percent of the source frame per edge. Edges you omit keep their value. The cropped area becomes transparent (lower tracks show through)." +
      STATIC_NOTE +
      " Returns the clip's transform.",
    input: {
      ...seqRef,
      ...clipRef,
      left: z.number().min(0).max(100).optional().describe("Percent cropped from the left edge."),
      top: z.number().min(0).max(100).optional().describe("Percent cropped from the top edge."),
      right: z.number().min(0).max(100).optional().describe("Percent cropped from the right edge."),
      bottom: z.number().min(0).max(100).optional().describe("Percent cropped from the bottom edge."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_clip_opacity",
    group: GROUP,
    title: "Set clip opacity",
    description: "Set a video clip's Opacity in percent (0 = invisible, 100 = opaque)." + STATIC_NOTE + " Use fade_in_clip / fade_out_clip for fades. Returns the clip's transform.",
    input: { ...seqRef, ...clipRef, opacity: z.number().min(0).max(100).describe("Opacity in percent.") },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_clip_blend_mode",
    group: GROUP,
    title: "Set clip blend mode",
    description:
      "Set how a video clip blends with the tracks below it (Opacity > Blend Mode). Names (case-insensitive, spaces or underscores): normal, dissolve, darken, multiply, color burn, linear burn, darker color, lighten, screen, color dodge, linear dodge (add) (alias \"add\"), lighter color, overlay, soft light, hard light, vivid light, linear light, pin light, hard mix, difference, exclusion, subtract, divide, hue, saturation, color, luminosity. Removes blend-mode keyframes if any. Returns the blend mode now set and Premiere's numeric value for it.",
    input: { ...seqRef, ...clipRef, mode: z.string().min(1).describe('Blend mode name, e.g. "multiply", "screen", "overlay", "add".') },
    annotations: { idempotent: true },
  }),
  tool({
    name: "fit_clip_to_frame",
    group: GROUP,
    title: "Fit clip to frame",
    description:
      "Scale a video clip uniformly so the whole picture fits inside the sequence frame (letterbox/pillarbox, nothing cut off), and centre it (position and anchor to the centres) unless center=false. The scale is computed from the clip's source frame size and the sequence frame size. Returns the scale used and the clip's transform.",
    input: { ...seqRef, ...clipRef, center: z.boolean().optional().describe("Also centre the clip. Default true.") },
    annotations: { idempotent: true },
  }),
  tool({
    name: "fill_clip_to_frame",
    group: GROUP,
    title: "Fill frame with clip",
    description:
      "Scale a video clip uniformly so it covers the whole sequence frame with no empty borders (edges may be cut off), and centre it unless center=false. Computed from the source and sequence frame sizes. Returns the scale used and the clip's transform.",
    input: { ...seqRef, ...clipRef, center: z.boolean().optional().describe("Also centre the clip. Default true.") },
    annotations: { idempotent: true },
  }),
  tool({
    name: "place_clip_in_corner",
    group: GROUP,
    title: "Place clip in a corner (picture-in-picture)",
    description:
      "Make a picture-in-picture: scale a video clip so its width is `size` percent of the sequence width, and move it into a corner with a margin in pixels. Put the clip on a track above the main picture. Rotation and crop are taken into account. Returns the clip's transform and bounding box.",
    input: {
      ...seqRef,
      ...clipRef,
      corner: z.enum(["top_left", "top_right", "bottom_left", "bottom_right"]).describe("Which corner of the frame."),
      size: z.number().min(1).max(100).optional().describe("Clip width as a percent of the sequence frame width. Default 30."),
      margin: z.number().min(0).optional().describe("Gap between the clip and the frame edges, in sequence pixels. Default 40."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_clips_transform",
    group: GROUP,
    title: "Set transform on several clips",
    description:
      "Apply the same Motion/Opacity values (same fields as set_clip_transform) to several video clips of one sequence. Each clip is processed separately; per-clip errors (unknown id, audio clip) are reported without stopping the others." +
      STATIC_NOTE +
      " Returns one entry per clip.",
    input: { ...seqRef, clip_ids: clipIds, ...transformFields },
    annotations: { idempotent: true },
  }),
  tool({
    name: "fade_in_clip",
    group: GROUP,
    title: "Fade clip in",
    description:
      "Fade a video clip in from transparent: opacity keyframes 0% at the clip's first frame and the clip's current opacity (or `to`) after `duration` seconds. Existing opacity keyframes inside that range are replaced; others (e.g. a fade-out) are kept. For a dissolve between two clips use the transitions tools. Returns the opacity keyframes.",
    input: {
      ...seqRef,
      ...clipRef,
      duration: z.number().positive().describe("Fade length in seconds (clipped to the clip's duration)."),
      to: z.number().min(0).max(100).optional().describe("Opacity reached at the end of the fade, percent. Default: the clip's current static opacity (100 if it is keyframed)."),
    },
  }),
  tool({
    name: "fade_out_clip",
    group: GROUP,
    title: "Fade clip out",
    description:
      "Fade a video clip out to transparent: opacity keyframes at the clip's current opacity (or `from`) `duration` seconds before its end, and 0% at its end. Existing opacity keyframes inside that range are replaced; others (e.g. a fade-in) are kept. Returns the opacity keyframes.",
    input: {
      ...seqRef,
      ...clipRef,
      duration: z.number().positive().describe("Fade length in seconds (clipped to the clip's duration)."),
      from: z.number().min(0).max(100).optional().describe("Opacity at the start of the fade, percent. Default: the clip's current static opacity (100 if it is keyframed)."),
    },
  }),
  tool({
    name: "animate_clip_transform",
    group: GROUP,
    title: "Animate a clip transform property",
    description:
      "Animate one Motion/Opacity property of a video clip from a value to a value between two times, with easing. Properties and units: position [x, y] and anchor_point [x, y] (pixels or normalised per `units`, as in set_clip_position / set_clip_anchor_point), scale (percent), rotation (degrees), opacity (percent). Adds two keyframes; existing keyframes of that property between start and end are replaced, others are kept. Returns the property's keyframes.",
    input: {
      ...seqRef,
      ...clipRef,
      property: z.enum(["position", "scale", "rotation", "opacity", "anchor_point"]).describe("Property to animate."),
      from: z.union([z.number(), z.array(z.number()).length(2)]).describe("Start value: a number, or [x, y] for position / anchor_point."),
      to: z.union([z.number(), z.array(z.number()).length(2)]).describe("End value: a number, or [x, y] for position / anchor_point."),
      start: z.number().optional().describe("Start time in seconds (see time_base). Default 0 = clip start."),
      end: z.number().optional().describe("End time in seconds (see time_base). Default: the clip's end."),
      time_base: timeBase,
      easing,
      units,
    },
  }),
  tool({
    name: "ken_burns",
    group: GROUP,
    title: "Ken Burns effect",
    description:
      "Add a slow zoom/pan across the whole clip (Ken Burns), typically for stills. The clip is first scaled to fill the frame, then animated: zoom_in / zoom_out change scale by `amount` percent around the centre; pan_left / pan_right / pan_up / pan_down zoom in by `amount` and slide across the extra margin so no border ever shows. Replaces the clip's Position and Scale keyframes. Returns the keyframes.",
    input: {
      ...seqRef,
      ...clipRef,
      direction: z.enum(["zoom_in", "zoom_out", "pan_left", "pan_right", "pan_up", "pan_down"]).optional().describe('Move to make. Default "zoom_in". pan_left moves the picture leftwards.'),
      amount: z.number().min(1).max(200).optional().describe("Extra zoom over the fill scale, in percent. Default 15."),
      easing,
    },
  }),
  tool({
    name: "get_transform_keyframes",
    group: GROUP,
    title: "Get transform keyframes",
    description:
      "List the keyframes of a video clip's Motion and Opacity parameters (position, scale, scale width, rotation, anchor point, anti-flicker, crop, opacity). Each keyframe has its sequence time, its offset from the clip start, and its value in friendly units (position/anchor in pixels and normalised). Parameters without keyframes are left out.",
    input: { ...seqRef, ...clipRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "align_clips",
    group: GROUP,
    title: "Align clips to the frame",
    description:
      "Move video clips so their on-screen bounding box (after scale, rotation and crop) lines up with an edge or the centre of the sequence frame, with an optional margin. Only position changes. Pass horizontal and/or vertical. Returns each clip's new bounding box.",
    input: {
      ...seqRef,
      clip_ids: clipIds,
      horizontal: z.enum(["left", "center", "right"]).optional().describe("Horizontal alignment. Omit to keep x."),
      vertical: z.enum(["top", "center", "bottom"]).optional().describe("Vertical alignment. Omit to keep y."),
      margin: z.number().min(0).optional().describe("Distance from the frame edge, in sequence pixels. Default 0. Ignored for center."),
    },
    annotations: { idempotent: true },
  }),
];
