import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isPremiereProjectXml, readProjectXml, sequencesInProjectXml } from "../lib/project-file.js";
import { tool, type ToolDef } from "../registry.js";
import { binRef, filePath } from "../schemas.js";

/**
 * Extensions import_folder picks up when no filter is given (lower case, no dot). Keep in step with
 * IMPORT_EXT in host/20_project.jsx: the host refuses anything else, because a file Premiere
 * cannot read opens a modal error dialog.
 */
const MEDIA_EXTENSIONS = [
  ...["mp4", "mov", "m4v", "mxf", "avi", "mpg", "mpeg", "m2v", "m2ts", "mts", "wmv", "r3d", "3gp"],
  ...["wav", "mp3", "aif", "aiff", "m4a", "aac", "bwf"],
  ...["png", "jpg", "jpeg", "tif", "tiff", "bmp", "gif", "tga", "exr", "dpx"],
];

class ToolError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Premiere reports some paths with the Windows long-path prefix; Node does not need it. */
function cleanPath(p: string): string {
  return String(p).replace(/^\\\\\?\\/, "");
}

function listFiles(dir: string, recursive: boolean, exts: Set<string>, out: string[], skipped: string[], cap: number): void {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (recursive) listFiles(full, recursive, exts, out, skipped, cap);
      continue;
    }
    if (!e.isFile() || e.name.startsWith(".")) continue;
    const ext = path.extname(e.name).slice(1).toLowerCase();
    if (!exts.has(ext) || fs.statSync(full).size === 0) {
      skipped.push(full);
      continue;
    }
    if (out.length < cap) out.push(full);
  }
}

const scratchDiskType = z
  .enum(["video_capture", "video_preview", "audio_preview", "auto_save", "cc_libraries", "motion_graphics_templates"])
  .describe(
    "Which scratch disk: video_capture (captured video), video_preview / audio_preview (render previews), auto_save (project auto-saves), cc_libraries (CC Libraries downloads), motion_graphics_templates (Motion Graphics template media). The captured-audio location cannot be changed by script in Premiere Pro 26.",
  );

/** Group "project": the project file itself, importing into it, project-level settings, undo history and background media processing. */
export const tools: ToolDef[] = [
  tool({
    name: "get_project_overview",
    group: "project",
    title: "Get project overview",
    description:
      "Describe the active project in one call; start here. Returns the project's name and path, counts of bins, clips, sequences and offline items, every sequence (id, name, duration in seconds, fps, frame size, track counts), the active sequence, and the Project panel tree two levels deep (root items, and the contents of each top-level bin). Use list_project_items or get_bin_tree for deeper bins and get_project_info for project settings.",
    input: {
      max_tree_items: z.number().int().min(0).max(2000).optional().describe("Maximum tree entries returned (root items plus the children of top-level bins), 0-2000. Default 200. tree_truncated=true when more exist; counts are always complete."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_project_info",
    group: "project",
    title: "Get project info and settings",
    description:
      "Return the active project's settings and state: name, path, document id, whether it is a cloud project, the .prproj file size and Premiere's size-on-disk figure (bytes), the renderer in use, item / bin / clip / sequence / offline counts, the active sequence id, graphics white luminance (nits), LUT interpolation method, scratch disk locations and background media processing status. Use get_project_overview for the contents of the project.",
    input: {},
    annotations: { readOnly: true },
  }),
  tool({
    name: "list_open_projects",
    group: "project",
    title: "List open projects",
    description:
      "List every project open in Premiere Pro with its name, path, document id, number of sequences and root items, and is_active. All other tools act on the active project. Premiere's scripting API cannot switch between open projects: to work in another one, close the projects in front of it with close_project.",
    input: {},
    annotations: { readOnly: true },
  }),
  tool({
    name: "create_project",
    group: "project",
    title: "Create a new project",
    description:
      "Create a new, empty Premiere Pro project file and make it the active project. Projects that are already open stay open. The folder must exist (FILE_NOT_FOUND otherwise); fails with BAD_ARGS if a file already exists at that path (use open_project for it). Returns the new project's name and path and the number of open projects.",
    input: {
      path: filePath('Where to create the project file. ".prproj" is added if missing'),
    },
    annotations: { readOnly: false },
    timeoutMs: 120000,
  }),
  tool({
    name: "open_project",
    group: "project",
    title: "Open a project file",
    description:
      "Open a .prproj file and make it the active project. Conversion, missing-media and warning dialogs are suppressed, so offline media stays offline instead of prompting. Other open projects stay open. If the project is already open and active nothing happens (already_open=true); if it is open behind another project the call fails with UNSUPPORTED, because scripts cannot switch between open projects. Returns the project's name, path, document id and sequence count.",
    input: {
      path: filePath("The .prproj file to open"),
      add_to_recent: z.boolean().optional().describe("Add the project to Premiere's recent-projects list. Default true."),
    },
    annotations: { idempotent: true },
    timeoutMs: 300000,
  }),
  tool({
    name: "close_project",
    group: "project",
    title: "Close a project",
    description:
      "Close an open project without any prompt. With save=true the project is saved first; with save=false unsaved changes are lost. Closes the active project unless project_path names another open one. Returns what was closed and which project is active afterwards (null when none is left).",
    input: {
      save: z.boolean().describe("Required. true = save the project before closing; false = close and discard unsaved changes."),
      project_path: z.string().optional().describe("Absolute path of the open project to close (from list_open_projects). Omit to close the active project."),
    },
    annotations: { destructive: true },
    timeoutMs: 120000,
  }),
  tool({
    name: "save_project",
    group: "project",
    title: "Save the project",
    description: "Save the active project to its current file. Returns the path, the file size in bytes and the file's modification time (ISO 8601, UTC). Use save_project_as to save under a new path, create_project_backup to keep a dated copy.",
    input: {},
    annotations: { idempotent: true },
    timeoutMs: 120000,
  }),
  tool({
    name: "save_project_as",
    group: "project",
    title: "Save the project under a new path",
    description:
      "Save the active project to a new file and keep working in that new file (like File > Save As): the open project's path changes. To write a copy without switching to it, use create_project_backup. The folder must exist; the current path and the path of another open project are refused. Returns the new and the previous path and the file size in bytes.",
    input: {
      path: filePath('Destination project file. ".prproj" is added if missing'),
      overwrite: z.boolean().optional().describe("Replace an existing file at that path. Default false (fail with BAD_ARGS if it exists)."),
    },
    annotations: { readOnly: false },
    timeoutMs: 120000,
  }),
  tool({
    name: "create_project_backup",
    group: "project",
    title: "Back up the project file",
    description:
      'Save the active project, then copy its .prproj file to "<name>_YYYYMMDD-HHMMSS[_label].prproj" (local time) in a backup folder. The open project keeps its own path; use save_project_as to switch to a new file instead. Do this before risky bulk edits. Media files are not copied. Returns the backup path, the source path and the size in bytes.',
    input: {
      folder: z.string().optional().describe('Absolute path of the folder for the backup; created if missing. Default: a "Project Backups" folder next to the project file.'),
      save_first: z.boolean().optional().describe("Save the project before copying. Default true. With false the copy holds the last saved state, and a never-saved project fails with FILE_NOT_FOUND."),
      label: z
        .string()
        .regex(/^[A-Za-z0-9 _-]{1,40}$/)
        .optional()
        .describe('Short text appended to the file name, e.g. "before-relink". 1-40 letters, digits, spaces, _ or -; spaces become "-". Omit for no label.'),
    },
    annotations: { readOnly: false },
    timeoutMs: 120000,
    handler: async (args, ctx) => {
      const saveFirst = args.save_first !== false;
      let source: string;
      if (saveFirst) {
        source = cleanPath((await ctx.host("save_project", {}, { timeoutMs: 120000 })).path);
      } else {
        const open = await ctx.host("list_open_projects", {});
        const active = (open.projects || []).find((p: any) => p.is_active);
        if (!active) throw new ToolError("NO_PROJECT", "No project is open in Premiere Pro.");
        source = cleanPath(active.path);
      }
      if (!fs.existsSync(source)) throw new ToolError("FILE_NOT_FOUND", `The project file does not exist on disk yet: ${source}`);
      const folder = args.folder ? path.resolve(args.folder) : path.join(path.dirname(source), "Project Backups");
      fs.mkdirSync(folder, { recursive: true });
      const base = path.basename(source, path.extname(source));
      const label = args.label ? `_${args.label.trim().replace(/\s+/g, "-")}` : "";
      let target = path.join(folder, `${base}_${stamp()}${label}.prproj`);
      for (let n = 2; fs.existsSync(target); n++) target = path.join(folder, `${base}_${stamp()}${label}_${n}.prproj`);
      fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      return { backup_path: target, source_path: source, size_bytes: fs.statSync(target).size, saved_first: saveFirst };
    },
  }),
  tool({
    name: "import_files",
    group: "project",
    title: "Import files",
    description:
      "Import video, audio and still-image files into the active project, into a bin or the project root, without an import dialog. Every path must exist, be a non-empty file and have an extension on the supported list (mp4, mov, m4v, mxf, avi, mpg, mts, wmv, r3d, wav, mp3, aif, m4a, aac, png, jpg, tif, bmp, gif, tga, exr, dpx and similar); otherwise nothing is imported and the call fails (FILE_NOT_FOUND, or UNSUPPORTED with the list), because Premiere would stop on a modal error dialog. A file with a valid extension but unreadable content still opens that dialog. Returns the created project items (item_id, name, kind, path, media_path), the target bin and any import failures. Use import_image_sequence for a numbered still sequence, import_folder for a whole folder.",
    input: {
      paths: z.array(z.string().min(1)).min(1).max(500).describe("Absolute paths of the files to import, 1-500. Folders are refused (use import_folder)."),
      ...binRef,
      numbered_stills: z.boolean().optional().describe("Treat each file as the first frame of a numbered still sequence and import each sequence as one clip. Default false."),
    },
    annotations: { readOnly: false },
    timeoutMs: 600000,
  }),
  tool({
    name: "import_folder",
    group: "project",
    title: "Import a folder of media",
    description:
      "Import every media file in a folder on disk into a bin or the project root. The server lists the folder, keeps non-empty, non-hidden files whose extension is in the filter (default: the formats import_files accepts) and imports them in natural name order. Sub-folders are included only with recursive=true; the folder structure is not recreated as bins. An empty result (found=0) is not an error. Returns the number found and imported, the created project items, truncated, and how many files the filter skipped with up to 20 examples.",
    input: {
      folder: filePath("Folder to import from"),
      extensions: z.array(z.string().min(1)).optional().describe('File extensions to import, case-insensitive, with or without the dot, e.g. ["mp4", "wav"]. Default: every extension import_files accepts; an extension outside that set makes the import fail with UNSUPPORTED.'),
      recursive: z.boolean().optional().describe("Also import from sub-folders. Default false."),
      max_files: z.number().int().min(1).max(500).optional().describe("Maximum files imported, 1-500. Default 200. Further files are left out and truncated=true."),
      ...binRef,
    },
    annotations: { readOnly: false },
    timeoutMs: 600000,
    handler: async (args, ctx) => {
      const folder = path.resolve(args.folder);
      if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new ToolError("FILE_NOT_FOUND", `Folder not found: ${folder}`);
      const exts = new Set((args.extensions && args.extensions.length ? args.extensions : MEDIA_EXTENSIONS).map((e) => e.replace(/^\./, "").toLowerCase()));
      const cap = args.max_files ?? 200;
      const files: string[] = [];
      const skipped: string[] = [];
      listFiles(folder, !!args.recursive, exts, files, skipped, cap + 1);
      const truncated = files.length > cap;
      if (truncated) files.length = cap;
      if (files.length === 0) {
        return { folder, found: 0, imported: 0, items: [], skipped_by_filter: skipped.length, truncated: false };
      }
      const res = await ctx.host("import_files", { paths: files, bin_id: args.bin_id, bin_path: args.bin_path, bin_name: args.bin_name }, { timeoutMs: 600000 });
      return { folder, found: files.length, truncated, imported: res.imported, target_bin: res.target_bin, items: res.items, skipped_by_filter: skipped.length, skipped_examples: skipped.slice(0, 20) };
    },
  }),
  tool({
    name: "import_image_sequence",
    group: "project",
    title: "Import a numbered image sequence",
    description:
      "Import a numbered still sequence (frame_0001.png, frame_0002.png, ...) as a single video clip. Pass the first frame; Premiere picks up the following numbers in the same folder. Only still-image extensions are accepted (png, jpg, tif, exr, dpx and similar). The clip is named after the first frame. Returns the created project item (item) and the target bin. Use import_files for separate stills.",
    input: {
      path: filePath("The first frame of the sequence (an image file)"),
      ...binRef,
    },
    annotations: { readOnly: false },
    timeoutMs: 300000,
  }),
  tool({
    name: "import_sequences_from_project",
    group: "project",
    title: "Import sequences from another project",
    description:
      "Copy sequences, with the media items they use, from another .prproj file into the active project. The other project is not opened as a document. Premiere reads the whole other project, so this can take 10-30 s. Imported sequences get new ids here. Fails with NOT_FOUND when no sequence was imported (wrong ids). Returns the sequences and project items that were added.",
    input: {
      project_path: filePath("The .prproj file to import from"),
      sequence_ids: z.array(z.string().min(1)).min(1).max(200).describe("1-200 ids of sequences inside the other project, from list_sequences_in_project_file (not ids from list_sequences)."),
    },
    annotations: { readOnly: false },
    timeoutMs: 600000,
  }),
  tool({
    name: "list_sequences_in_project_file",
    group: "project",
    title: "List the sequences inside a project file",
    description:
      "List the sequences inside a .prproj file on disk (ids and names) without opening it in Premiere Pro. Use the ids with import_sequences_from_project. Works while Premiere is closed; it reads the saved file, so unsaved changes of an open project are not included. Returns the path, file size in bytes, count and sequences.",
    input: {
      project_path: filePath("The .prproj file to read"),
    },
    annotations: { readOnly: true },
    handler: async (args) => {
      const file = path.resolve(args.project_path);
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new ToolError("FILE_NOT_FOUND", `File not found: ${file}`);
      let xml: string;
      try {
        xml = readProjectXml(file);
      } catch (err) {
        throw new ToolError("BAD_ARGS", `Not a readable Premiere Pro project file: ${file} (${(err as Error).message})`);
      }
      if (!isPremiereProjectXml(xml)) throw new ToolError("BAD_ARGS", `Not a Premiere Pro project file: ${file}`);
      const sequences = sequencesInProjectXml(xml);
      return { project_path: file, size_bytes: fs.statSync(file).size, count: sequences.length, sequences };
    },
  }),
  tool({
    name: "import_fcp_xml",
    group: "project",
    title: "Import a Final Cut Pro XML",
    description:
      "Import a Final Cut Pro 7 XML file (.xml with an <xmeml> root, the interchange format Premiere, Resolve and others export) into the active project. Premiere creates the sequences and clips it describes. Other XML files fail with BAD_ARGS; use import_sequences_from_project for a .prproj. Returns the project items and sequences that were added.",
    input: {
      path: filePath("The .xml file to import"),
      ...binRef,
    },
    annotations: { readOnly: false },
    timeoutMs: 300000,
  }),
  tool({
    name: "export_project_fcp_xml",
    group: "project",
    title: "Export the project as Final Cut Pro XML",
    description:
      "Export the whole active project (bins, clips and sequences) as one Final Cut Pro 7 XML file for exchange with other editing or grading applications. No dialog is shown. Use export_sequence_fcp_xml for a single sequence. Returns the output path, size in bytes and the number of sequences in the project.",
    input: {
      output_path: filePath('Destination file. ".xml" is added if missing'),
      overwrite: z.boolean().optional().describe("Replace an existing file. Default false (fail with BAD_ARGS if it exists)."),
    },
    annotations: { readOnly: false },
    timeoutMs: 300000,
  }),
  tool({
    name: "consolidate_duplicates",
    group: "project",
    title: "Consolidate duplicate project items",
    description:
      "Merge project items that point at the same media file with the same interpretation into one item (Edit > Consolidate Duplicates). Timeline clips are re-pointed at the surviving item. Run find_duplicate_items first to see what would merge. Returns the number of project items before and after and how many were removed.",
    input: {},
    annotations: { destructive: true },
    timeoutMs: 120000,
  }),
  tool({
    name: "get_insertion_bin",
    group: "project",
    title: "Get the insertion bin",
    description:
      "Return the bin that Premiere puts new items into: the bin selected or open in the Project panel, or the project root. Returns item_id, name, path (\"\" for the root), is_root and the number of children. Tools that take bin_* arguments ignore it.",
    input: {},
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_graphics_white_luminance",
    group: "project",
    title: "Get graphics white luminance",
    description:
      "Read the active project's graphics white luminance in nits: the brightness that white in titles, graphics and sRGB stills maps to in HDR sequences. Returns nits and the supported values.",
    input: {},
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_graphics_white_luminance",
    group: "project",
    title: "Set graphics white luminance",
    description:
      "Set the active project's graphics white luminance in nits (how bright graphics white is in HDR sequences). Only values Premiere supports are accepted (100, 203 or 300 in current builds; others fail with BAD_ARGS listing them). Returns the new value, the previous value and the supported values.",
    input: {
      nits: z.number().int().describe("Luminance in nits; one of the supported values (see get_graphics_white_luminance), e.g. 100, 203 or 300."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "get_lut_interpolation_method",
    group: "project",
    title: "Get LUT interpolation method",
    description: "Read how the active project interpolates 3D LUTs: method 0 (trilinear) or 1 (tetrahedral, smoother gradients). Returns method, name and the supported methods.",
    input: {},
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_lut_interpolation_method",
    group: "project",
    title: "Set LUT interpolation method",
    description:
      "Set how the active project interpolates 3D LUTs: 0 = trilinear, 1 = tetrahedral (smoother gradients). Returns the new method, the previous one and the supported methods.",
    input: {
      method: z.union([z.number().int().min(0), z.enum(["trilinear", "tetrahedral"])]).describe('0 or "trilinear", 1 or "tetrahedral".'),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "undo",
    group: "project",
    title: "Undo",
    description:
      "Send Edit > Undo to the active project, once or `count` times. It reverts timeline edits such as razor cuts, trims, moves and deletions, whether made by tools or by hand. Some scripted changes (for example creating a bin or a marker) are not recorded in Premiere's undo history and are not reverted. Premiere accepts the command even when nothing is left to undo, so read the state back afterwards. Returns steps (undo commands Premiere accepted) and requested. Use redo to reapply.",
    input: {
      count: z.number().int().min(1).max(20).optional().describe("How many steps to undo, 1-20. Default 1."),
    },
    annotations: { destructive: true },
  }),
  tool({
    name: "redo",
    group: "project",
    title: "Redo",
    description:
      "Send Edit > Redo to the active project, once or `count` times, restoring edits that undo just reverted. Premiere accepts the command even when nothing is left to redo, so read the state back afterwards. Returns steps (redo commands Premiere accepted) and requested.",
    input: {
      count: z.number().int().min(1).max(20).optional().describe("How many steps to redo, 1-20. Default 1."),
    },
    annotations: { readOnly: false },
  }),
  tool({
    name: "list_renderers",
    group: "project",
    title: "List video renderers",
    description: "List the video renderers available on this machine (Mercury Playback Engine GPU Acceleration variants and Software Only) and the one the active project uses (current). Use set_renderer to switch.",
    input: {},
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_renderer",
    group: "project",
    title: "Set the video renderer",
    description:
      "Switch the active project's video renderer (Project Settings > General > Renderer), for example between GPU acceleration and Software Only. Fails with NOT_FOUND for an unknown name and BAD_ARGS when a partial name matches several renderers. Returns the renderer now in use, the previous one and the available names.",
    input: {
      name: z.string().min(1).describe('Renderer name from list_renderers, or a unique part of it, case-insensitive, e.g. "Software Only" or "software".'),
    },
    annotations: { idempotent: true },
    timeoutMs: 120000,
  }),
  tool({
    name: "flush_project_cache",
    group: "project",
    title: "Flush the project's cache",
    description:
      "Ask Premiere Pro to flush the cached media data it holds in memory for the active project, so frames are read from disk again. Use it after media files were changed on disk by another program. It does not delete preview files (see delete_sequence_previews) or the media cache database. Returns flushed=true.",
    input: {},
    annotations: { idempotent: true },
    timeoutMs: 120000,
  }),
  tool({
    name: "get_media_processing_status",
    group: "project",
    title: "Get background media processing status",
    description:
      "Report whether Premiere Pro is still processing media in the background after an import: indexing, audio conforming, audio peak file generation, the number of active progress items, file counters and any import failures. idle=true means all of that has finished. Use wait_for_media_ready to wait until it is idle.",
    input: {},
    annotations: { readOnly: true },
  }),
  tool({
    name: "wait_for_media_ready",
    group: "project",
    title: "Wait until media processing has finished",
    description:
      "Wait until Premiere Pro has finished indexing, conforming audio and generating peak files (see get_media_processing_status), polling twice a second. Call it after importing media and before analysing or exporting. Returns ready=true once the app has been idle for two polls in a row, or ready=false with the last status when the timeout is reached (not an error), plus waited_seconds and polls.",
    input: {
      timeout_seconds: z.number().min(1).max(1800).optional().describe("Maximum time to wait, in seconds, 1-1800. Default 60."),
    },
    annotations: { readOnly: true },
    timeoutMs: 1900000,
    handler: async (args, ctx) => {
      const limitMs = (args.timeout_seconds ?? 60) * 1000;
      const started = Date.now();
      let polls = 0;
      let idleRuns = 0;
      let status: any;
      for (;;) {
        status = await ctx.host("get_media_processing_status", {});
        polls++;
        idleRuns = status.idle ? idleRuns + 1 : 0;
        if (idleRuns >= 2) break;
        if (Date.now() - started >= limitMs) break;
        await sleep(500);
      }
      return { ready: idleRuns >= 2, waited_seconds: Math.round((Date.now() - started) / 100) / 10, polls, status };
    },
  }),
  tool({
    name: "get_scratch_disk_paths",
    group: "project",
    title: "Get scratch disk locations",
    description:
      'Read the active project\'s scratch disk locations (Project Settings > Scratch Disks): captured video and audio, video and audio previews, auto-saves, CC Libraries downloads and Motion Graphics template media. A value of "SameAsProject" means the folder of the project file; null means unset. Use set_scratch_disk_path to change one.',
    input: {},
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_scratch_disk_path",
    group: "project",
    title: "Set a scratch disk location",
    description:
      "Set one of the active project's scratch disk locations (Project Settings > Scratch Disks) to a folder, or back to the project's own folder. The folder must exist (FILE_NOT_FOUND otherwise). Existing preview or auto-save files are not moved. Returns the location read back and the previous one.",
    input: {
      type: scratchDiskType,
      path: z.string().optional().describe("Absolute path of an existing folder. Required unless same_as_project is true; ignored when it is."),
      same_as_project: z.boolean().optional().describe("true = use the folder of the project file (Premiere's default) instead of path. Default false."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "set_transcode_on_ingest",
    group: "project",
    title: "Turn ingest on or off",
    description:
      "Turn the active project's Ingest setting on or off (Project Settings > Ingest Settings). When on, media imported through the Media Browser is copied, transcoded or given proxies according to the ingest preset chosen in Premiere; this tool does not change the preset. Returns enabled as Premiere reports it after the change.",
    input: {
      enabled: z.boolean().describe("true = ingest on, false = ingest off."),
    },
    annotations: { idempotent: true },
  }),
];
