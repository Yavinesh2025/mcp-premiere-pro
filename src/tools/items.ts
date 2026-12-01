import { z } from "zod";
import { tool, type ToolDef } from "../registry.js";
import { binRef, itemRef } from "../schemas.js";

const kind = z
  .enum(["bin", "clip", "sequence", "file"])
  .describe('Item kind: "bin", "clip" (imported media, subclips, generated items), "sequence", or "file" (rare non-media file items).');

const itemIds = (what: string) => z.array(z.string()).min(1).max(2000).describe(`${what} 1-2000 stable project item ids (item_id from list_project_items).`);

/** Group "items": the Project panel as a tree of bins and project items. */
export const tools: ToolDef[] = [
  tool({
    name: "list_project_items",
    group: "items",
    title: "List project items",
    description:
      "List the items in a Project panel bin as a flat list: its direct children (default: the project root), or the whole subtree with recursive=true. " +
      "Each entry has item_id, name, kind (bin / clip / sequence / file), path, depth, and media_path + offline for non-bins; search bins are marked smart_bin=true and are not entered. " +
      "Use get_bin_tree for a nested view, find_project_items to filter by name or media path.",
    input: {
      ...binRef,
      recursive: z.boolean().optional().describe("Also list the contents of sub-bins, depth first. Default false (direct children only)."),
      kind: kind.optional().describe("Return only items of this kind. Omit for all kinds."),
      limit: z.number().int().min(1).max(5000).optional().describe("Maximum entries returned, 1-5000. Default 500. `total` still counts every match and truncated=true when entries were left out."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_project_item",
    group: "items",
    title: "Get one project item",
    description:
      "Describe one project item: id, name, kind, path, depth, parent bin, media path, file extension, media category (video / audio / image / sequence / generated / other), " +
      "offline state, whether it is a subclip (with its start/end in seconds), a sequence (with sequence_id), multicam, merged clip or adjustment layer, and usage_count (timeline clips that use it). " +
      "For a bin it returns the direct children instead (for a search bin: the matching items, with the paths where they really live). For interpretation, proxies, metadata and colour labels use the footage tools (e.g. get_item_media_info).",
    input: { ...itemRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "find_project_items",
    group: "items",
    title: "Search project items",
    description:
      "Search the Project panel by name, kind, media path or offline state. Pass at least one filter (BAD_ARGS otherwise); all given filters must match. " +
      "Searches the whole project, including sub-bins, unless a bin is given. Returns total, truncated and entries shaped like list_project_items. " +
      "Use find_items_by_media_path for one exact file path, list_offline_items for all offline media.",
    input: {
      name_contains: z.string().optional().describe("Substring the item name must contain."),
      name_regex: z.string().optional().describe('Regular expression (JavaScript syntax, without slashes) the item name must match, e.g. "^A\\\\d{3}_". Case-insensitive unless case_sensitive=true.'),
      case_sensitive: z.boolean().optional().describe("Match names and paths case-sensitively. Default false."),
      kind: kind.optional().describe("Return only items of this kind. Omit for all kinds."),
      media_path_contains: z.string().optional().describe("Substring of the media file path (slashes in either direction match). Bins never match."),
      offline_only: z.boolean().optional().describe("Return only items whose media is offline. Default false."),
      ...binRef,
      limit: z.number().int().min(1).max(5000).optional().describe("Maximum entries returned, 1-5000. Default 200."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_bin_tree",
    group: "items",
    title: "Get the bin tree",
    description:
      "Return the Project panel as a nested tree starting at a bin (default: the project root). Every bin node has item_id, name, path, the counts `bins` and `items`, and a `contents` array holding its sub-bins and items; the result also has total_bins and total_items. " +
      "Set include_items=false for a bins-only outline. Bins deeper than max_depth are returned without `contents` and marked truncated=true. Search bins are leaves marked smart_bin=true. Use list_project_items for a flat list.",
    input: {
      ...binRef,
      max_depth: z.number().int().min(0).max(50).optional().describe("How many levels of sub-bins to expand below the start bin, 0-50. 0 = only its direct children (sub-bins not expanded). Default 10."),
      include_items: z.boolean().optional().describe("Include clips and sequences, not only bins. Default true."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_item_path",
    group: "items",
    title: "Get an item's Project-panel path",
    description:
      'Return where a project item sits in the Project panel: its path such as "Footage/Day 1/clip.mp4", depth (0 = in the root), in_root, the parent bin and the chain of ancestor bins from the root down. Use get_project_item for the item\'s other details.',
    input: { ...itemRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "count_project_items",
    group: "items",
    title: "Count project items",
    description:
      "Count the items of the whole project or of one bin including its sub-bins: total, by kind (bin, clip, sequence, file), by media category (video, audio, image, generated, other), by file extension, plus offline, subclip and search-bin counts. Use list_project_items or find_project_items for the items themselves.",
    input: { ...binRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "create_bin",
    group: "items",
    title: "Create a bin",
    description:
      "Create a bin in the Project panel, or a nested chain of bins from a path. " +
      'name may be a path such as "Footage/Day 1/Cam A": every missing level is created and the deepest bin is returned. ' +
      "The bin_* arguments choose the parent (default: the project root; a search bin is refused). Levels that already exist are reused, so the call is safe to repeat; set reuse_existing=false to force a new bin with a duplicate name at the last level. " +
      "Returns the bin, created (whether anything new was made) and created_paths. Use create_smart_bin for a search bin.",
    input: {
      name: z.string().min(1).describe('Bin name, or a "/"-separated path of bin names relative to the parent.'),
      ...binRef,
      reuse_existing: z.boolean().optional().describe("true = return an existing bin of that name at the last level instead of creating a second one. Default true."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "create_smart_bin",
    group: "items",
    title: "Create a search bin",
    description:
      "Create a search bin (smart bin) at the project root: a bin that always shows every project item matching a search query, like typing the query into the Project panel's search box. It cannot be placed in another bin and cannot hold items itself. Returns the new bin with its query and the number of current matches. Use create_bin for a normal bin.",
    input: {
      name: z.string().min(1).describe("Name of the search bin."),
      query: z.string().min(1).describe('Search text, e.g. "interview" or ".wav".'),
    },
  }),
  tool({
    name: "rename_project_item",
    group: "items",
    title: "Rename a project item",
    description:
      "Rename a bin, clip, subclip or sequence in the Project panel. Renaming a sequence's item renames the sequence (rename_sequence does the same by sequence_id). The media file on disk is not touched. Returns the item with old_name and renamed (false when the name was already the same).",
    input: {
      ...itemRef,
      new_name: z.string().min(1).describe("The new name; must not be blank."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "move_project_items",
    group: "items",
    title: "Move project items to a bin",
    description:
      "Move one or more project items (clips, sequences, bins) into a bin. The bin_* arguments choose the target (default: the project root; a search bin is refused). " +
      "Nothing moves if any id is unknown (NOT_FOUND) or a bin would go into itself or one of its own sub-bins (BAD_ARGS). Items already in the target are left alone. Returns each item's old and new path.",
    input: {
      item_ids: itemIds("Items to move."),
      ...binRef,
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "delete_project_item",
    group: "items",
    title: "Delete a project item",
    description:
      "Delete one item from the project: a clip, subclip, generated item, sequence or bin. The media file on disk is never deleted. " +
      "Refuses (BAD_ARGS) a bin that still has contents unless delete_contents=true, and an item used on a timeline (for a bin: anything inside it) unless allow_used=true, in which case those timeline clips are removed too. " +
      "Deleting a search bin removes only the search bin, never the items it shows. Returns the deleted item with deleted=true and usage_count. Use delete_project_items for several at once.",
    input: {
      ...itemRef,
      delete_contents: z.boolean().optional().describe("Allow deleting a bin together with everything inside it. Default false."),
      allow_used: z.boolean().optional().describe("Allow deleting an item that timeline clips use; those clips are removed from their sequences. Default false."),
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "delete_project_items",
    group: "items",
    title: "Delete several project items",
    description:
      "Delete several project items in one call (clips, subclips, generated items, sequences, bins). Media files on disk are never deleted. " +
      "Everything is checked first: nothing is deleted if any item id is unknown (NOT_FOUND), any bin still has contents (unless delete_contents=true) or any item is used on a timeline (unless allow_used=true). Returns the number deleted and each item with deleted and usage_count. Use delete_project_item for one item by name or path.",
    input: {
      item_ids: itemIds("Items to delete."),
      delete_contents: z.boolean().optional().describe("Allow deleting bins together with everything inside them. Default false."),
      allow_used: z.boolean().optional().describe("Allow deleting items that timeline clips use; those clips are removed from their sequences. Default false."),
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "delete_empty_bins",
    group: "items",
    title: "Delete empty bins",
    description:
      "Delete every empty bin below a bin (default: the whole project). A bin that only contains empty bins counts as empty; the start bin itself and search bins are never removed. Use dry_run=true to see which bins would go. Returns deleted (count) and empty_bins (item_id, name, path of each).",
    input: {
      ...binRef,
      dry_run: z.boolean().optional().describe("true = only report the empty bins and delete nothing. Default false."),
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "select_project_items",
    group: "items",
    title: "Select items in the Project panel",
    description:
      "Set the Project panel selection to exactly the given items, replacing the current selection. Pass an empty item_ids array to clear it. Needs an open Project panel (FAILED otherwise); unknown ids fail with NOT_FOUND. Returns requested, selected and the selection read back from Premiere. Use select_clips for clips on a timeline.",
    input: {
      item_ids: z.array(z.string()).max(2000).describe("0-2000 project item ids (item_id from list_project_items) to select. An empty array clears the selection."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "get_selected_project_items",
    group: "items",
    title: "Get the Project panel selection",
    description: "Return the items currently selected in the Project panel: selected (count) and items shaped like list_project_items entries. Empty when nothing is selected. Use get_selected_clips for the timeline selection.",
    input: {},
    annotations: { readOnly: true },
  }),
  tool({
    name: "find_items_by_media_path",
    group: "items",
    title: "Find items by media file path",
    description:
      "Find the project items whose media is one exact file on disk (whole path, case-insensitive, slashes in either direction). " +
      "Subclips of the file are left out unless include_subclips=true. Returns total and the items (with is_subclip when subclips are included). Use find_project_items with media_path_contains for partial path matches.",
    input: {
      media_path: z.string().min(1).describe("Absolute path of the media file."),
      include_subclips: z.boolean().optional().describe("Also return subclips made from that file. Default false."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "create_subclip",
    group: "items",
    title: "Create a subclip",
    description:
      "Create a subclip: a new project item that uses only the part of a clip between start and end (seconds from the beginning of the source media). " +
      "The item_* arguments name the source clip; a bin or a sequence fails with BAD_ARGS. The subclip is put in the bin given by bin_*, or next to its source when no bin is given; the media file is not copied. " +
      "An end beyond the media fails with BAD_ARGS. Returns the new item with its start, end and duration in seconds and the source item id.",
    input: {
      ...itemRef,
      name: z.string().min(1).describe("Name of the subclip."),
      start: z.number().min(0).describe("Start of the subclip in the source media, in seconds from the media start."),
      end: z.number().min(0).describe("End of the subclip in the source media, in seconds from the media start. Must be greater than start and within the media."),
      hard_boundaries: z.boolean().optional().describe("true = the subclip cannot be trimmed beyond start/end on a timeline. Default false."),
      take_video: z.boolean().optional().describe("Include the video of the source. Default true. take_video and take_audio cannot both be false."),
      take_audio: z.boolean().optional().describe("Include the audio of the source. Default true."),
      bin_id: z.string().optional().describe("Stable id of the bin to put the subclip in. Omit all bin_* arguments to put it next to its source."),
      bin_path: z.string().optional().describe('Bin path, e.g. "Selects/Day 1".'),
      bin_name: z.string().optional().describe("Bin name; the first match is used."),
    },
  }),
  tool({
    name: "get_item_usage",
    group: "items",
    title: "Find where an item is used",
    description:
      "List every timeline clip, in every sequence, that uses a project item, grouped by sequence; each clip has clip_id, track, start/end in seconds and source in/out. For a sequence item this lists where it is nested in other sequences. usage_count is 0 for an unused item. Use list_unused_items to find all unused items at once.",
    input: { ...itemRef },
    annotations: { readOnly: true },
  }),
  tool({
    name: "list_unused_items",
    group: "items",
    title: "List unused items",
    description:
      "List the project items (media, subclips, generated items) that no sequence uses. Sequences are left out unless include_sequences=true, which adds sequences that are not nested in any other sequence. Searches the whole project, including sub-bins, unless a bin is given. Returns total, truncated and the items. Use get_item_usage for where one item is used.",
    input: {
      ...binRef,
      include_sequences: z.boolean().optional().describe("Also report sequences that are not nested in another sequence. Default false."),
      limit: z.number().int().min(1).max(5000).optional().describe("Maximum entries returned, 1-5000. Default 500."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "list_offline_items",
    group: "items",
    title: "List offline items",
    description: "List the project items whose media is offline (file missing or unlinked), with the media path Premiere last knew. Searches the whole project, including sub-bins, unless a bin is given. Returns total, truncated and the items.",
    input: {
      ...binRef,
      limit: z.number().int().min(1).max(5000).optional().describe("Maximum entries returned, 1-5000. Default 500."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "find_duplicate_items",
    group: "items",
    title: "Find duplicate items",
    description:
      "Find media files that were imported more than once: groups of project items in the whole project that share the same media path (case-insensitive). Subclips are not counted as duplicates of their source unless include_subclips=true. Returns one group per duplicated file and redundant_items. Use consolidate_duplicates to merge them.",
    input: {
      include_subclips: z.boolean().optional().describe("Count subclips as duplicates of their source clip. Default false."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "organize_items_by_type",
    group: "items",
    title: "Sort loose items into bins by type",
    description:
      "Move the loose items of a bin (default: the project root) into type bins inside it: Video, Audio, Images and Sequences. Media type is decided by file extension; existing bins with those names are reused, missing ones are created. " +
      "Items inside sub-bins are not touched; generated items and unknown file types stay where they are and are reported as skipped. " +
      "dry_run=true returns the plan without changing anything. Returns the moves (from_path, to_path), counts per type, created_bins and skipped.",
    input: {
      ...binRef,
      dry_run: z.boolean().optional().describe("true = only report what would move where. Default false."),
      video_bin: z.string().min(1).optional().describe('Name of the bin for video files. Default "Video".'),
      audio_bin: z.string().min(1).optional().describe('Name of the bin for audio files. Default "Audio".'),
      image_bin: z.string().min(1).optional().describe('Name of the bin for still images. Default "Images".'),
      sequence_bin: z.string().min(1).optional().describe('Name of the bin for sequences. Default "Sequences".'),
      include_sequences: z.boolean().optional().describe("Also move sequences. Default true."),
    },
  }),
  tool({
    name: "create_bars_and_tone",
    group: "items",
    title: "Create bars and tone",
    description:
      "Create a Bars and Tone project item (colour bars with a tone), ready to be placed on a timeline. " +
      "Premiere decides the format: in Premiere Pro 26.5 the item is always 1920x1080 at 29.97 fps, so there are no size arguments. " +
      "The bin_* arguments choose where it goes (default: the project root). Returns the new project item with the width, height, pixel aspect ratio, fps, duration (seconds) and audio format Premiere reports.",
    input: {
      name: z.string().min(1).optional().describe('Name for the new project item. Default "Bars and Tone".'),
      ...binRef,
    },
  }),
];
