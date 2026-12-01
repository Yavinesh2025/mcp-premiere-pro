import { z } from "zod";
import { tool, type ToolDef } from "../registry.js";
import { itemRef, filePath } from "../schemas.js";
import { checkLutFile, checkProxyFile } from "../lib/footage-files.js";

/**
 * Group "footage": media properties of ONE project item (interpretation, in/out, label, proxy,
 * offline state, metadata, XMP, colour, source-clip markers). The Project-panel tree lives in
 * group "items"; sequence markers live in group "markers".
 */

const mediaType = z
  .enum(["all", "video", "audio"])
  .describe('Which side of the clip: "all" (video and audio together), "video" or "audio".');

const fieldType = z
  .enum(["default", "progressive", "upper_first", "lower_first"])
  .describe('Field order: "default" (use what the file says), "progressive", "upper_first" or "lower_first".');

const alphaUsage = z
  .enum(["none", "straight", "premultiplied", "ignore"])
  .describe('How the alpha channel is read: "none", "straight", "premultiplied" or "ignore".');

const labelIndex = z.number().int().min(0).max(15).describe("Colour label index 0-15 (see list_color_labels for the names).");

const markerType = z
  .enum(["comment", "chapter", "segmentation", "weblink"])
  .describe('Marker type: "comment" (default), "chapter", "segmentation" or "weblink" (needs url).');

const markerColor = z.number().int().min(0).max(7).describe("Marker colour index 0-7 (0 green, 1 red, 2 purple, 3 orange, 4 yellow, 5 white, 6 blue, 7 cyan).");

export const tools: ToolDef[] = [
  // ---- overview --------------------------------------------------------------------------
  tool({
    name: "get_item_media_info",
    group: "footage",
    title: "Get media info of a project item",
    description:
      "Describe one project item's media: kind, media file path, frame rate (interpreted and from the file), media duration and start time in seconds, " +
      "video/audio in and out points, video and audio format text, colour label, and flags (is_sequence, is_multicam, is_merged, is_adjustment_layer, " +
      "is_offline, has_proxy, can_proxy, can_relink). Use it before changing interpretation, in/out, proxy or offline state. For the Project-panel tree use list_project_items.",
    input: { ...itemRef },
    annotations: { readOnly: true },
  }),

  // ---- interpretation --------------------------------------------------------------------
  tool({
    name: "get_footage_interpretation",
    group: "footage",
    title: "Get footage interpretation",
    description:
      "Read how Premiere interprets a clip's media (Modify > Interpret Footage): frame_rate in fps, pixel_aspect_ratio, field_type, alpha_usage, ignore_alpha, " +
      "invert_alpha, remove_pulldown, input_lut_id and color_space_override (null when the file's own colour space is used). Enum values are returned as names plus their numeric codes.",
    input: { ...itemRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_footage_interpretation",
    group: "footage",
    title: "Set footage interpretation",
    description:
      "Change how Premiere interprets a clip's media. Only the arguments you pass are changed. Changing frame_rate changes the clip's duration " +
      "(a 6 s 30 fps clip read at 24 fps lasts 7.5 s). Premiere snaps pixel_aspect_ratio to the nearest ratio it supports and keeps ignore_alpha on for " +
      "media without an alpha channel, so read the returned interpretation: it is the state after the change. Returns {changed, requested, interpretation}.",
    input: {
      ...itemRef,
      frame_rate: z.number().gt(0).max(1000).optional().describe("Frame rate to assume, in frames per second (e.g. 23.976, 25, 30)."),
      pixel_aspect_ratio: z.number().gt(0).max(10).optional().describe("Pixel aspect ratio as width/height of one pixel (1 = square, 1.3333 = anamorphic HD)."),
      field_type: fieldType.optional(),
      alpha_usage: alphaUsage.optional(),
      ignore_alpha: z.boolean().optional().describe("Ignore the alpha channel."),
      invert_alpha: z.boolean().optional().describe("Invert the alpha channel."),
      remove_pulldown: z.boolean().optional().describe("Remove 24p pulldown."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_item_frame_rate_override",
    group: "footage",
    title: "Override a clip's frame rate",
    description:
      "Make Premiere read a clip at a different frame rate (same as Interpret Footage > Assume this frame rate). The clip's duration changes in proportion. " +
      "To undo, call it again with the file's own rate (source_fps from get_item_media_info). Returns the frame rate and duration before and after.",
    input: {
      ...itemRef,
      frame_rate: z.number().gt(0).max(1000).describe("Frame rate to assume, in frames per second."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_item_pixel_aspect_ratio",
    group: "footage",
    title: "Override a clip's pixel aspect ratio",
    description:
      "Override a clip's pixel aspect ratio as a fraction numerator/denominator (1/1 = square pixels, 4/3 = anamorphic HD 1.333, 10/11 = NTSC DV 0.9091). " +
      "Returns the pixel aspect ratio before and after as a decimal.",
    input: {
      ...itemRef,
      numerator: z.number().int().min(1).max(10000).describe("Numerator of the pixel aspect ratio."),
      denominator: z.number().int().min(1).max(10000).describe("Denominator of the pixel aspect ratio."),
    },
    annotations: { idempotent: true },
  }),

  // ---- in / out --------------------------------------------------------------------------
  tool({
    name: "get_item_in_out",
    group: "footage",
    title: "Get a clip's source in/out points",
    description:
      "Read the source in and out points of a project item (the range used when the clip is inserted into a sequence), in seconds from the media start, " +
      "separately for video and audio, with the marked duration of each.",
    input: { ...itemRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_item_in_out",
    group: "footage",
    title: "Set a clip's source in/out points",
    description:
      "Set the source in point and/or out point of a project item, in seconds from the media start. Pass at least one of in_point and out_point. " +
      'media_type "all" (default) sets video and audio together. This marks the source range for later edits; it does not trim clips already on a timeline. ' +
      "Returns the resulting video and audio in/out points.",
    input: {
      ...itemRef,
      in_point: z.number().min(0).optional().describe("New in point, in seconds from the media start."),
      out_point: z.number().min(0).optional().describe("New out point, in seconds from the media start."),
      media_type: mediaType.optional(),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "clear_item_in_out",
    group: "footage",
    title: "Clear a clip's source in/out points",
    description:
      "Remove the source in point and/or out point of a project item so the whole media is used again. By default clears both, for video and audio. " +
      "Returns the resulting in/out points.",
    input: {
      ...itemRef,
      clear_in: z.boolean().optional().describe("Clear the in point. Default true."),
      clear_out: z.boolean().optional().describe("Clear the out point. Default true."),
      media_type: mediaType.optional(),
    },
    annotations: { idempotent: true },
  }),

  // ---- colour labels -----------------------------------------------------------------------
  tool({
    name: "get_item_color_label",
    group: "footage",
    title: "Get a project item's colour label",
    description: "Read the colour label of a project item: label index 0-15 and the label's name.",
    input: { ...itemRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_item_color_label",
    group: "footage",
    title: "Set a project item's colour label",
    description:
      "Set the colour label of one project item (clip, bin or sequence item) by index 0-15. Use list_color_labels to see which index is which colour, " +
      "and set_items_color_label to label many items in one call. Returns the label before and after.",
    input: { ...itemRef, label: labelIndex },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_items_color_label",
    group: "footage",
    title: "Set the colour label of many items",
    description:
      "Set the same colour label on several project items in one call. Items that cannot be found are reported in `failed` and do not stop the others. " +
      "Returns {label, label_name, changed: [...], failed: [...]}.",
    input: {
      item_ids: z.array(z.string()).min(1).max(2000).describe("Project item ids (from list_project_items)."),
      label: labelIndex,
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "list_color_labels",
    group: "footage",
    title: "List colour labels",
    description:
      "List the 16 colour labels: index 0-15 and name. Names come from Premiere's default label set (Violet, Iris, Caribbean, ...); when the user renamed " +
      "labels in Preferences > Labels the current name is returned as well.",
    input: {},
    annotations: { readOnly: true },
  }),

  // ---- start time / scale ------------------------------------------------------------------
  tool({
    name: "get_item_start_time",
    group: "footage",
    title: "Get a clip's media start time",
    description: "Read the media start time (the timecode of the clip's first frame) of a project item, in seconds and ticks.",
    input: { ...itemRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_item_start_time",
    group: "footage",
    title: "Set a clip's media start time",
    description:
      "Set the media start time (starting timecode) of a project item, in seconds. 3600 makes the clip start at 01:00:00:00. " +
      "This changes the source timecode only; clips on timelines do not move. Returns the start time before and after.",
    input: {
      ...itemRef,
      start_time: z.number().min(0).describe("New media start time, in seconds."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_item_scale_to_frame_size",
    group: "footage",
    title: "Scale a clip to frame size by default",
    description:
      "Turn on Scale to Frame Size for a project item: every instance placed on a timeline afterwards is scaled to fit the sequence frame. " +
      "Clips already on a timeline are not changed, and the scripting API offers no way to turn it off again for the project item.",
    input: { ...itemRef },
    annotations: { idempotent: true },
  }),

  // ---- proxies ---------------------------------------------------------------------------
  tool({
    name: "get_proxy_info",
    group: "footage",
    title: "Get a clip's proxy state",
    description:
      "Report whether a project item can take a proxy, whether one is attached, the proxy file path, the full-resolution media path, " +
      "and whether proxy playback is enabled in Premiere.",
    input: { ...itemRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "attach_proxy",
    group: "footage",
    title: "Attach a proxy file to a clip",
    description:
      "Attach an existing media file as the proxy of a project item. The proxy should match the original's frame rate, duration and audio channel layout. " +
      "The file is checked first: it must exist, have a video or audio extension (mp4, mov, mxf, avi, wav ...) and start with the matching file signature " +
      "(FILE_NOT_FOUND or BAD_ARGS otherwise). Fails with FAILED when Premiere rejects the file. " +
      "Returns the proxy state after the change.",
    input: {
      ...itemRef,
      proxy_path: filePath("Proxy media file to attach"),
    },
    timeoutMs: 120000,
    // The file is checked here (exists, media extension, matching file signature) before Premiere sees it.
    handler: async (args, ctx) => {
      checkProxyFile(args.proxy_path, "proxy_path");
      return ctx.host("attach_proxy", args, { timeoutMs: 120000 });
    },
  }),
  tool({
    name: "detach_proxy",
    group: "footage",
    title: "Detach a clip's proxy",
    description: "Remove the proxy attachment from a project item. The proxy file itself is not deleted. Fails with FAILED when the item has no proxy.",
    input: { ...itemRef },
  }),

  // ---- offline state ------------------------------------------------------------------------
  tool({
    name: "set_item_offline",
    group: "footage",
    title: "Make a clip offline",
    description:
      "Unlink a project item from its media file (Make Offline; the media file stays on disk). Clips on timelines show Media Offline until the item is " +
      "relinked. This server has no relink tool (Premiere answers a failed relink with a dialog that blocks scripting): relink in Premiere with " +
      "right-click > Link Media. Returns the item's offline state.",
    input: { ...itemRef },
    annotations: { destructive: true },
  }),

  // ---- project-panel metadata ------------------------------------------------------------------
  tool({
    name: "get_item_metadata",
    group: "footage",
    title: "Get a clip's Project-panel metadata",
    description:
      "Read the Project-panel metadata of one item as name -> value pairs (Name, Frame Rate, Media Duration, Video Info, Audio Info, Tape Name, Description, " +
      "Log Note, Scene, Shot, Good ...). `fields` is keyed by column name, `field_ids` maps each name to the column id that set_item_metadata_field accepts. " +
      "Time columns are raw values as Premiere stores them (ticks; 254016000000 per second). Empty values are left out unless include_empty is true.",
    input: {
      ...itemRef,
      include_empty: z.boolean().optional().describe("Also return columns whose value is empty. Default false."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_item_metadata_field",
    group: "footage",
    title: "Set one Project-panel metadata field",
    description:
      'Set one Project-panel metadata field of an item. `field` is a column name ("Description", "Scene", "Tape Name", "Log Note", "Shot", "Comment") or a ' +
      'column id ("Column.PropertyText.Description"). Read-only columns (durations, video info ...) are ignored by Premiere: the tool fails with FAILED ' +
      "when the value does not read back. For the usual logging fields set_item_logging_fields is shorter. Needs Adobe's XMP script library (UNSUPPORTED if missing).",
    input: {
      ...itemRef,
      field: z.string().min(1).describe('Column name or column id, e.g. "Description" or "Column.PropertyText.Description".'),
      value: z.string().describe("New value. An empty string clears the field."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_item_logging_fields",
    group: "footage",
    title: "Set a clip's logging fields",
    description:
      "Set the common logging fields of a project item in one call: description, scene, shot, log_note, tape_name. Only the fields you pass are changed; " +
      "an empty string clears a field. Returns the values read back. Needs Adobe's XMP script library (UNSUPPORTED if missing).",
    input: {
      ...itemRef,
      description: z.string().optional().describe("Description column."),
      scene: z.string().optional().describe("Scene column."),
      shot: z.string().optional().describe("Shot column."),
      log_note: z.string().optional().describe("Log Note column."),
      tape_name: z.string().optional().describe("Tape Name column."),
    },
    annotations: { idempotent: true },
  }),

  // ---- XMP -----------------------------------------------------------------------------------
  tool({
    name: "get_item_xmp",
    group: "footage",
    title: "Get a clip's raw XMP",
    description:
      "Return the raw XMP packet (XML text) of a project item's media, with its total length. Long packets are cut at max_length characters (truncated=true). " +
      "To read one value use get_item_xmp_property instead.",
    input: {
      ...itemRef,
      max_length: z.number().int().min(100).max(2000000).optional().describe("Maximum number of characters of XMP to return. Default 20000."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_item_xmp",
    group: "footage",
    title: "Replace a clip's XMP",
    description:
      "Replace the whole XMP packet of a project item with the XML you pass (start from get_item_xmp with a large max_length). The packet is parsed first and " +
      "rejected with BAD_ARGS when it is not an XMP packet. Premiere writes XMP back into the media file on disk for formats that support it. " +
      "To change one value use set_item_xmp_property.",
    input: {
      ...itemRef,
      xmp: z.string().min(20).describe("Complete XMP packet as XML text."),
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "get_item_xmp_property",
    group: "footage",
    title: "Get one XMP property of a clip",
    description:
      "Read one simple XMP property of a project item's media by namespace URI and property name, e.g. namespace http://ns.adobe.com/xmp/1.0/DynamicMedia/ " +
      "name scene. Returns {exists, value}. Struct and array properties can be addressed with an XMP path as the name (e.g. duration/xmpDM:value).",
    input: {
      ...itemRef,
      namespace: z.string().min(1).describe("Namespace URI, e.g. http://ns.adobe.com/xmp/1.0/DynamicMedia/ or http://purl.org/dc/elements/1.1/."),
      name: z.string().min(1).describe("Property name or XMP path inside the namespace, without prefix (e.g. scene, shotName, logComment)."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_item_xmp_property",
    group: "footage",
    title: "Set one XMP property of a clip",
    description:
      "Set one simple (text) XMP property of a project item's media by namespace URI and property name, leaving the rest of the XMP untouched. " +
      "For a namespace that is not a standard one, pass prefix so it can be registered. Premiere writes XMP back into the media file on disk for formats " +
      "that support it, so this modifies the original media file. Returns the value read back.",
    input: {
      ...itemRef,
      namespace: z.string().min(1).describe("Namespace URI, e.g. http://ns.adobe.com/xmp/1.0/DynamicMedia/."),
      name: z.string().min(1).describe("Property name inside the namespace, without prefix (e.g. scene)."),
      value: z.string().describe("New value as text."),
      prefix: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/).optional().describe("Preferred prefix when the namespace is not registered yet (e.g. myco)."),
    },
    // Writes into the source media file, which undo in Premiere does not revert.
    annotations: { destructive: true, idempotent: true },
  }),

  // ---- colour --------------------------------------------------------------------------------
  tool({
    name: "get_item_color_space",
    group: "footage",
    title: "Get a clip's colour management state",
    description:
      "Report the colour management of a project item: whether the media is colour managed, the effective colour space, the original (file) colour space, " +
      "the override colour space if one is set, embedded and input LUT ids, and (with include_override_list) the names of every colour space that can be used as override.",
    input: {
      ...itemRef,
      include_override_list: z.boolean().optional().describe("Also list the available override colour space names. Default true."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_item_color_space_override",
    group: "footage",
    title: "Override a clip's colour space",
    description:
      'Override the colour space Premiere assumes for a project item\'s media (Interpret Footage > Color Space Override), by name, e.g. "Rec. 709", "sRGB", ' +
      '"Rec. 2100 HLG". Names come from get_item_color_space (override_color_spaces). To undo, set it to the name of original_color_space. ' +
      "Returns the colour management state after the change plus color_space_before.",
    input: {
      ...itemRef,
      color_space: z.string().min(1).describe('Colour space name exactly as listed by get_item_color_space, e.g. "Rec. 2100 PQ". Case is ignored.'),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_item_input_lut",
    group: "footage",
    title: "Set a clip's input LUT",
    description:
      "Apply a LUT file (.cube, .look ...) as the input LUT of a project item (Interpret Footage > Input LUT). Returns the input LUT id before and after. " +
      "Fails with FAILED when Premiere does not accept the file. Remove it again with clear_item_input_lut.",
    input: {
      ...itemRef,
      lut_path: filePath("LUT file (.cube etc.)"),
    },
    handler: async (args, ctx) => {
      checkLutFile(args.lut_path, "lut_path");
      return ctx.host("set_item_input_lut", args);
    },
  }),
  tool({
    name: "clear_item_input_lut",
    group: "footage",
    title: "Remove a clip's input LUT",
    description:
      "Remove the input LUT of a project item (set with set_item_input_lut or in Interpret Footage). Returns had_input_lut and the LUT id that was removed.",
    input: { ...itemRef },
    annotations: { idempotent: true },
  }),

  // ---- source-clip markers ---------------------------------------------------------------------
  tool({
    name: "add_item_marker",
    group: "footage",
    title: "Add a marker to a source clip",
    description:
      "Add a marker to a project item (a clip marker stored on the source clip, visible in the Source Monitor and on every timeline instance). " +
      "time is in seconds from the media start. For markers on a sequence's timeline use add_marker. Returns the new marker with its marker_id.",
    input: {
      ...itemRef,
      time: z.number().min(0).describe("Marker position, in seconds from the media start."),
      name: z.string().optional().describe("Marker name."),
      comment: z.string().optional().describe("Marker comment."),
      duration: z.number().min(0).optional().describe("Marker duration, in seconds. Default 0 (a point marker)."),
      color_index: markerColor.optional(),
      type: markerType.optional(),
      url: z.string().optional().describe('Link target; only for type "weblink".'),
      frame_target: z.string().optional().describe('Frame target of the link; only for type "weblink".'),
    },
  }),
  tool({
    name: "list_item_markers",
    group: "footage",
    title: "List a source clip's markers",
    description:
      "List the markers stored on a project item (clip markers), in time order: marker_id, name, comment, start, end and duration in seconds, type and colour index.",
    input: { ...itemRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "update_item_marker",
    group: "footage",
    title: "Update a source clip marker",
    description:
      "Change a marker on a project item, addressed by marker_id (from list_item_markers). Only the arguments you pass are changed: " +
      "name, comment, time (seconds; the marker keeps its duration), duration (seconds), colour and type. Returns the marker after the change.",
    input: {
      ...itemRef,
      marker_id: z.string().min(1).describe("Marker id from list_item_markers / add_item_marker."),
      name: z.string().optional().describe("New marker name."),
      comment: z.string().optional().describe("New marker comment."),
      time: z.number().min(0).optional().describe("New position, in seconds from the media start. The duration is kept."),
      duration: z.number().min(0).optional().describe("New duration, in seconds."),
      color_index: markerColor.optional(),
      type: markerType.optional(),
      url: z.string().optional().describe('Link target; only for type "weblink".'),
      frame_target: z.string().optional().describe('Frame target of the link; only for type "weblink".'),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "delete_item_marker",
    group: "footage",
    title: "Delete a source clip marker",
    description: "Delete one marker from a project item, addressed by marker_id (from list_item_markers). Returns the number of markers left.",
    input: {
      ...itemRef,
      marker_id: z.string().min(1).describe("Marker id from list_item_markers / add_item_marker."),
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "clear_item_markers",
    group: "footage",
    title: "Delete all markers of a source clip",
    description: "Delete every marker stored on a project item. Returns how many were deleted. Sequence markers are not touched.",
    input: { ...itemRef },
    annotations: { destructive: true },
  }),
];
