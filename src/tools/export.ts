import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { RawResult, tool, type ContentBlock, type ToolContext, type ToolDef } from "../registry.js";
import { itemRef, seqRef } from "../schemas.js";
import {
  FRAME_FORMATS,
  downscaleImage,
  findFfmpeg,
  formatFromExt,
  imageSize,
  presetRoots,
  readPreset,
  probeMedia,
  removeQuietly,
  scanPresets,
  stripFrameExt,
  tempFrameBase,
  waitForStableFile,
  type FrameFormat,
  type PresetInfo,
} from "../lib/export-media.js";

/** Group "export": see sequence frames, export stills and media, drive Media Encoder. */

const MAX_CAPTURE_FRAMES = 12;
const MAX_MARKER_FRAMES = 30;
const FRAME_TIMEOUT_MS = 30000;

const frameFormat = z.enum(["png", "jpeg", "tiff", "bmp", "targa"]);
const rangeArg = z
  .enum(["entire", "in_to_out", "work_area"])
  .optional()
  .describe('Part of the sequence to encode: "entire" (default), "in_to_out" (sequence In to Out points) or "work_area".');

const fail = (message: string, code = "FAILED"): never => {
  throw Object.assign(new Error(message), { code });
};

interface FrameShot {
  sequence_id: string;
  sequence_name: string;
  time: number;
  timecode: string;
  frame: number;
  width: number;
  height: number;
  format: FrameFormat;
  path: string;
}

/**
 * Export ONE frame with one host call, then wait on the server for the file to be complete.
 * `target` is the final path including extension; QE appends its own extension, so the base
 * name is passed and the file is renamed to `target` if the spelling differs.
 */
async function exportOneFrame(ctx: ToolContext, args: Record<string, unknown>, format: FrameFormat, target: string, overwrite = false): Promise<FrameShot> {
  // Never touch the caller's folder until the frame exists: Premiere renders into a private temp
  // name (so no existing file can be mistaken for the new frame, and nothing of the caller's is
  // deleted), and the result is moved to `target` only if that is free or overwrite was asked for.
  if (fs.existsSync(target) && !overwrite) fail(`File already exists: ${target}. Pass overwrite=true to replace it.`, "FILE_EXISTS");
  const base = tempFrameBase("frame");
  const candidates = FRAME_FORMATS[format].exts.map((e) => base + e);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const started = Date.now();
  const info = await ctx.host<Omit<FrameShot, "path">>("_export_frame", { ...pickSeq(args), time: args.time, format, base_path: base }, { timeoutMs: FRAME_TIMEOUT_MS });
  const got = await waitForStableFile(candidates, FRAME_TIMEOUT_MS, 250, started);
  // BMP/Targa exports also drop a "<file>.xmp" metadata sidecar next to the image.
  for (const c of candidates) removeQuietly(c + ".xmp");
  if (!got) fail(`Premiere did not write the ${format} frame at ${info.time} s.`);
  const produced = got as string;
  if (fs.existsSync(target)) {
    if (!overwrite) {
      removeQuietly(produced);
      fail(`File already exists: ${target}. Pass overwrite=true to replace it.`, "FILE_EXISTS");
    }
    fs.rmSync(target, { force: true });
  }
  try {
    fs.renameSync(produced, target);
  } catch {
    // Temp folder and target on different drives: copy, then remove the temp file.
    fs.copyFileSync(produced, target);
    removeQuietly(produced);
  }
  return { ...info, format, path: target };
}

function pickSeq(a: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (a.sequence_id !== undefined) out.sequence_id = a.sequence_id;
  if (a.sequence_name !== undefined) out.sequence_name = a.sequence_name;
  return out;
}

/** Capture a frame to a temp (or given) file, optionally downscale, and build image + meta. */
async function captureOne(
  ctx: ToolContext,
  a: { sequence_id?: string; sequence_name?: string; time?: number; format?: "png" | "jpeg"; max_width?: number; save_path?: string; overwrite?: boolean },
) {
  const format: FrameFormat = a.format === "png" ? "png" : "jpeg";
  const ext = FRAME_FORMATS[format].exts[0];
  const tempBase = tempFrameBase("capture");
  const target = a.save_path ? (formatFromExt(a.save_path) === format ? a.save_path : stripFrameExt(a.save_path) + ext) : tempBase + ext;
  const shot = await exportOneFrame(ctx, { ...pickSeq(a), time: a.time }, format, target, a.save_path ? !!a.overwrite : true);
  let imagePath = shot.path;
  let scaled: string | null = null;
  const size = imageSize(shot.path);
  const meta: Record<string, unknown> = {
    sequence_id: shot.sequence_id,
    sequence_name: shot.sequence_name,
    time: shot.time,
    timecode: shot.timecode,
    frame: shot.frame,
    width: size ? size.width : shot.width,
    height: size ? size.height : shot.height,
    format,
    path: a.save_path ? shot.path : null,
  };
  if (a.max_width && size && size.width > a.max_width) {
    const ff = await findFfmpeg();
    if (ff) {
      scaled = tempFrameBase("scaled") + ext;
      if (await downscaleImage(ff, shot.path, scaled, a.max_width)) {
        const s2 = imageSize(scaled);
        imagePath = scaled;
        meta.returned_width = s2 ? s2.width : null;
        meta.returned_height = s2 ? s2.height : null;
        meta.downscaled = true;
      } else {
        removeQuietly(scaled);
        scaled = null;
        meta.downscaled = false;
        meta.note = "ffmpeg could not downscale the frame; returned at full size.";
      }
    } else {
      meta.downscaled = false;
      meta.note = "max_width ignored: ffmpeg was not found (set PMCP_FFMPEG or put ffmpeg on PATH); returned at full size.";
    }
  }
  const data = fs.readFileSync(imagePath).toString("base64");
  const mimeType = format === "png" ? "image/png" : "image/jpeg";
  if (!a.save_path) removeQuietly(shot.path);
  removeQuietly(scaled);
  return { block: { type: "image", data, mimeType } as ContentBlock, meta };
}

// ---- presets ------------------------------------------------------------------------------

type Preset = PresetInfo & { exporter: string | null; extension: string | null };
let presetCache: { at: number; list: Preset[] } | null = null;

async function allPresets(ctx: ToolContext): Promise<Preset[]> {
  if (presetCache && Date.now() - presetCache.at < 60000) return presetCache.list;
  const env = await ctx.host<{ app_path: string | null; documents: string | null }>("_export_env", {});
  const names = await ctx.host<Record<string, { name: string; ext: string | null }>>("_export_exporter_names", {}).catch(() => ({}) as Record<string, { name: string; ext: string | null }>);
  const list = scanPresets(presetRoots(env.app_path, env.documents)).map((p) => {
    const ex = names[`${p.exporter_class_id}:${p.exporter_file_type}`];
    return { ...p, exporter: ex ? ex.name : null, extension: ex && ex.ext ? ex.ext : null };
  });
  presetCache = { at: Date.now(), list };
  return list;
}

function matchPresets(list: Preset[], name?: string, exporter?: string): Preset[] {
  const words = (name || "").toLowerCase().split(/\s+/).filter(Boolean);
  const ex = (exporter || "").toLowerCase().trim();
  // An exporter filter matches the exporter's name (or the 4-letter file type code) exactly;
  // only when no exporter has that name does it fall back to the preset's folder path.
  const byName = ex ? list.some((p) => (p.exporter || "").toLowerCase() === ex || (p.file_type_code || "").toLowerCase() === ex) : false;
  return list.filter((p) => {
    const hay = `${p.name} ${p.folder || ""}`.toLowerCase();
    if (!words.every((w) => hay.includes(w))) return false;
    if (!ex) return true;
    if (byName) return (p.exporter || "").toLowerCase() === ex || (p.file_type_code || "").toLowerCase() === ex;
    return (p.folder || "").toLowerCase().includes(ex) || (p.exporter || "").toLowerCase().includes(ex);
  });
}

const rank = (p: PresetInfo) => (p.source === "user" ? 0 : p.source === "premiere_system" ? 1 : p.source === "media_encoder_system" ? 2 : 3);

/** Resolve preset_path, or preset_name (+ exporter), to one .epr path and the extension it produces. */
async function resolvePreset(ctx: ToolContext, a: { preset_path?: string; preset_name?: string; exporter?: string }, fallback?: { name: string; exporter: string }): Promise<{ path: string; extension: string | null }> {
  const list = await allPresets(ctx);
  if (a.preset_path) {
    if (!fs.existsSync(a.preset_path)) fail(`Preset file not found: ${a.preset_path}`, "FILE_NOT_FOUND");
    const known = list.find((p) => path.resolve(p.path).toLowerCase() === path.resolve(a.preset_path!).toLowerCase());
    let extension = known ? known.extension : null;
    if (!known) {
      const info = readPreset(a.preset_path, "given");
      const any = info && list.find((p) => p.exporter_class_id === info.exporter_class_id && p.exporter_file_type === info.exporter_file_type);
      extension = any ? any.extension : null;
    }
    return { path: a.preset_path, extension };
  }
  const name = a.preset_name ?? fallback?.name;
  const exporter = a.exporter ?? (a.preset_name ? undefined : fallback?.exporter);
  if (!name) fail("Pass preset_path, or preset_name (optionally with exporter).", "BAD_ARGS");
  let hits = matchPresets(list, name, exporter);
  const exact = hits.filter((p) => p.name.toLowerCase() === String(name).toLowerCase());
  if (exact.length) hits = exact;
  hits.sort((x, y) => rank(x) - rank(y));
  if (!hits.length) fail(`No export preset matches name "${name}"${exporter ? ` and exporter "${exporter}"` : ""}. Use find_export_presets.`, "NOT_FOUND");
  return { path: hits[0].path, extension: hits[0].extension };
}

const presetArgs = {
  preset_path: z.string().optional().describe("Absolute path of an .epr export preset (from find_export_presets). Preferred."),
  preset_name: z.string().optional().describe('Preset name to look up when preset_path is not given, e.g. "Match Source - High bitrate". Words must all match; an exact name wins.'),
  exporter: z.string().optional().describe('Narrow preset_name to one exporter, by its exact name from list_exporters, e.g. "H.264", "QuickTime", "Waveform Audio", "MP3".'),
};

// ---- encode helpers -------------------------------------------------------------------------

/** The output path with the extension the preset really produces (Premiere/Media Encoder would change it anyway). */
async function outputFor(ctx: ToolContext, a: Record<string, unknown>, out: string, preset: { path: string; extension: string | null }): Promise<string> {
  let ext = preset.extension;
  if (!ext && (a.sequence_id || a.sequence_name || a.use_sequence_ext)) {
    const r = await ctx.host<{ extension: string }>("get_export_file_extension", { ...pickSeq(a), preset_path: preset.path }).catch(() => null);
    ext = r && r.extension ? r.extension : null;
  }
  if (!ext) return out;
  const cur = path.extname(out);
  if (cur.toLowerCase() === `.${ext.toLowerCase()}`) return out;
  // Keep the base name; replace a media-looking extension, otherwise append.
  return (/^\.[A-Za-z0-9]{2,5}$/.test(cur) ? out.slice(0, -cur.length) : out) + `.${ext}`;
}

function prepareOutput(output: string, overwrite?: boolean) {
  if (fs.existsSync(output)) {
    if (!overwrite) fail(`Output file already exists: ${output}. Pass overwrite=true to replace it.`, "BAD_ARGS");
    removeQuietly(output);
  }
}

async function describeOutput(p: string) {
  const st = fs.statSync(p);
  const probe = await probeMedia(p);
  return {
    output_path: p,
    size_bytes: st.size,
    duration: probe ? probe.duration : null,
    video: probe ? probe.video : null,
    audio: probe ? probe.audio : null,
  };
}

async function encodeSequenceDirect(ctx: ToolContext, a: any, preset: { path: string; extension: string | null }) {
  const output = await outputFor(ctx, a, String(a.output_path), preset);
  prepareOutput(output, a.overwrite);
  const started = Date.now();
  const timeoutMs = Math.min(Math.max(Number(a.timeout_seconds ?? 600), 10), 3600) * 1000;
  const r = await ctx.host<any>(
    "_export_sequence_direct",
    { ...pickSeq(a), output_path: output, preset_path: preset.path, range: a.range, start: a.start, end: a.end },
    { timeoutMs },
  );
  const got = await waitForStableFile([output], Math.max(5000, timeoutMs - (Date.now() - started)), 1000, started);
  if (!got) fail(`Premiere reported "${r.result}" but no output file appeared at ${output}.`);
  return {
    ...(await describeOutput(got as string)),
    preset_path: preset.path,
    sequence_id: r.sequence_id,
    sequence_name: r.sequence_name,
    range: a.start !== undefined || a.end !== undefined ? { start: a.start ?? 0, end: a.end ?? r.sequence_duration } : a.range || "entire",
    premiere_result: r.result,
    elapsed_ms: Date.now() - started,
  };
}

/** After queueing a Media Encoder job: optionally wait for its output file. */
async function maybeWaitForAme(job: Record<string, unknown>, output: string, started: number, a: { wait?: boolean; timeout_seconds?: number }) {
  if (!a.wait) return { ...job, output_path: output, completed: false, note: "Queued in Adobe Media Encoder; the file appears when its batch runs (start_media_encoder_batch)." };
  const timeoutMs = Math.min(Math.max(Number(a.timeout_seconds ?? 600), 10), 3600) * 1000;
  const got = await waitForStableFile([output], timeoutMs, 2000, started);
  if (!got) fail(`Media Encoder job ${job.job_id} did not produce ${output} within ${Math.round(timeoutMs / 1000)} s. Is the Media Encoder queue running?`, "TIMEOUT");
  return { ...job, ...(await describeOutput(got as string)), completed: true, elapsed_ms: Date.now() - started };
}

const ameWaitArgs = {
  wait: z.boolean().optional().describe("Wait until Media Encoder has written the file (needs the queue to run). Default false: return the job id at once."),
  timeout_seconds: z.number().min(10).max(3600).optional().describe("With wait: how long to wait for the file. Default 600."),
  remove_on_completion: z.boolean().optional().describe("Remove the job from the Media Encoder queue when it finishes. Default false."),
  overwrite: z.boolean().optional().describe("Replace an existing output file. Default false."),
};
// ---- tools ----------------------------------------------------------------------------------

export const tools: ToolDef[] = [
  tool({
    name: "capture_frame",
    group: "export",
    title: "Capture a sequence frame (see it)",
    description:
      "Render one frame of a sequence and return it as an image so you can look at the edit, plus JSON metadata {time, timecode, frame, width, height, path}. " +
      "Defaults to the frame at the playhead, as JPEG (small). The frame is rendered at the sequence's frame size; pass max_width to downscale (needs ffmpeg, else the full size is returned and the metadata says so). " +
      "The image goes to a temp file that is deleted afterwards unless save_path is given. Use capture_frames for several frames, export_frame to only write a file.",
    input: {
      ...seqRef,
      time: z.number().min(0).optional().describe("Sequence time in seconds. Omit for the playhead position. Snapped to the frame grid."),
      format: z.enum(["jpeg", "png"]).optional().describe('Image format: "jpeg" (default, smaller) or "png" (lossless).'),
      max_width: z.number().int().min(16).max(8192).optional().describe("Downscale the returned image to at most this width in pixels (keeps aspect)."),
      save_path: z.string().optional().describe("Also keep the full-size frame at this absolute path (extension follows format). An existing file is never replaced unless overwrite is true."),
      overwrite: z.boolean().optional().describe("Replace an existing file at save_path. Default false (the call fails with FILE_EXISTS)."),
    },
    annotations: { readOnly: true },
    timeoutMs: 90000,
    handler: async (a, ctx) => {
      const { block, meta } = await captureOne(ctx, a);
      return new RawResult([block, { type: "text", text: JSON.stringify(meta, null, 1) }]);
    },
  }),
  tool({
    name: "capture_frames",
    group: "export",
    title: "Capture several sequence frames",
    description:
      `Render several frames of a sequence and return them as images (one image block per frame, in time order) followed by JSON metadata for each. ` +
      `Give explicit times, or count for N evenly spaced frames between start and end (default: the whole sequence). At most ${MAX_CAPTURE_FRAMES} frames. ` +
      "Frames are JPEG downscaled to max_width (default 640 px; needs ffmpeg). Use it to review a cut or compare moments; use capture_frame for one frame.",
    input: {
      ...seqRef,
      times: z.array(z.number().min(0)).max(MAX_CAPTURE_FRAMES).optional().describe("Sequence times in seconds."),
      count: z.number().int().min(1).max(MAX_CAPTURE_FRAMES).optional().describe("Number of evenly spaced frames when times is not given. Default 4."),
      start: z.number().min(0).optional().describe("Start of the span for count, in seconds. Default 0."),
      end: z.number().min(0).optional().describe("End of the span for count, in seconds. Default the sequence end."),
      format: z.enum(["jpeg", "png"]).optional().describe('"jpeg" (default) or "png".'),
      max_width: z.number().int().min(16).max(8192).optional().describe("Downscale each image to at most this width in pixels. Default 640; 0 is not allowed (use 8192 for full size)."),
    },
    annotations: { readOnly: true },
    timeoutMs: 300000,
    handler: async (a, ctx) => {
      let times = a.times;
      if (!times || !times.length) {
        const info = await ctx.host<any>("_export_seq_info", pickSeq(a));
        const fps = info.fps || 30;
        const lastFrame = Math.max(0, info.duration - 1 / fps);
        const s = Math.min(a.start ?? 0, lastFrame);
        const e = Math.min(a.end ?? lastFrame, lastFrame);
        if (e < s) fail("end must be after start.", "BAD_ARGS");
        const n = a.count ?? 4;
        times = n === 1 ? [s] : Array.from({ length: n }, (_, i) => s + ((e - s) * i) / (n - 1));
      }
      times = [...times].sort((x, y) => x - y);
      const blocks: ContentBlock[] = [];
      const metas: unknown[] = [];
      for (const time of times) {
        const { block, meta } = await captureOne(ctx, { ...pickSeq(a), time, format: a.format, max_width: a.max_width ?? 640 });
        blocks.push(block);
        metas.push(meta);
      }
      blocks.push({ type: "text", text: JSON.stringify({ count: metas.length, frames: metas }, null, 1) });
      return new RawResult(blocks);
    },
  }),
  tool({
    name: "export_frame",
    group: "export",
    title: "Export a frame to a file",
    description:
      "Write one sequence frame to an image file at the sequence's frame size: png, jpeg, tiff, bmp or targa. Waits until the file is complete. " +
      "Returns {path, time, timecode, frame, width, height, size_bytes}. Use capture_frame instead when you want to see the frame.",
    input: {
      ...seqRef,
      output_path: z.string().min(1).describe("Absolute output path. The extension is set from the format (e.g. .png, .jpg, .tif, .tga)."),
      time: z.number().min(0).optional().describe("Sequence time in seconds. Omit for the playhead. Snapped to the frame grid."),
      format: frameFormat.optional().describe("Image format. Default: from the output_path extension, else png."),
      overwrite: z.boolean().optional().describe("Replace an existing file. Default false."),
    },
    annotations: { readOnly: false },
    timeoutMs: 90000,
    handler: async (a, ctx) => {
      const format: FrameFormat = a.format || formatFromExt(a.output_path) || "png";
      const target = formatFromExt(a.output_path) === format ? a.output_path : stripFrameExt(a.output_path) + FRAME_FORMATS[format].exts[0];
      if (fs.existsSync(target) && !a.overwrite) fail(`File already exists: ${target}. Pass overwrite=true to replace it.`, "BAD_ARGS");
      const shot = await exportOneFrame(ctx, a, format, target, !!a.overwrite);
      const size = imageSize(shot.path);
      return {
        path: shot.path,
        format,
        time: shot.time,
        timecode: shot.timecode,
        frame: shot.frame,
        width: size ? size.width : shot.width,
        height: size ? size.height : shot.height,
        size_bytes: fs.statSync(shot.path).size,
        sequence_id: shot.sequence_id,
      };
    },
  }),
  tool({
    name: "export_frames_at_markers",
    group: "export",
    title: "Export a frame at every sequence marker",
    description:
      `Write one image per sequence marker (at the marker's start) into a folder. Files are named <index>_<marker name>_<timecode>.<ext>. ` +
      `At most ${MAX_MARKER_FRAMES} markers per call (use first_index to continue). Optional name_filter keeps markers whose name contains the text. ` +
      "Returns the files written with each marker's name, time and timecode.",
    input: {
      ...seqRef,
      output_folder: z.string().min(1).describe("Absolute folder for the images (created if missing)."),
      overwrite: z.boolean().optional().describe("Replace images that already exist with the same name. Default false: those markers are reported as skipped."),
      format: frameFormat.optional().describe("Image format. Default png."),
      name_filter: z.string().optional().describe("Only markers whose name contains this text (case-insensitive)."),
      first_index: z.number().int().min(0).optional().describe("Skip markers before this 0-based index (after filtering). Default 0."),
      max_frames: z.number().int().min(1).max(MAX_MARKER_FRAMES).optional().describe(`Cap on frames written. Default and maximum ${MAX_MARKER_FRAMES}.`),
    },
    annotations: { readOnly: false },
    timeoutMs: 600000,
    handler: async (a, ctx) => {
      const info = await ctx.host<any>("_export_seq_info", pickSeq(a));
      let markers: any[] = info.markers;
      if (a.name_filter) markers = markers.filter((m) => String(m.name).toLowerCase().includes(a.name_filter!.toLowerCase()));
      const total = markers.length;
      const first = a.first_index ?? 0;
      const cap = a.max_frames ?? MAX_MARKER_FRAMES;
      const todo = markers.slice(first, first + cap);
      const format: FrameFormat = a.format || "png";
      fs.mkdirSync(a.output_folder, { recursive: true });
      const files: unknown[] = [];
      for (let i = 0; i < todo.length; i++) {
        const m = todo[i];
        const idx = first + i;
        const safeName = String(m.name || "marker").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "marker";
        const timeSafe = Math.min(m.start, Math.max(0, info.duration - 1 / (info.fps || 30)));
        const tcSafe = String(idx).padStart(3, "0");
        // Render to a private temp file first; the final name needs the frame's timecode.
        const tmpTarget = tempFrameBase("marker") + FRAME_FORMATS[format].exts[0];
        const shot = await exportOneFrame(ctx, { ...pickSeq(a), time: timeSafe }, format, tmpTarget, true);
        const finalPath = path.join(a.output_folder, `${tcSafe}_${safeName}_${shot.timecode.replace(/[:;]/g, "-")}${FRAME_FORMATS[format].exts[0]}`);
        if (fs.existsSync(finalPath) && !(a as { overwrite?: boolean }).overwrite) {
          removeQuietly(shot.path);
          files.push({ index: idx, marker_id: m.marker_id, name: m.name, path: finalPath, skipped: "file exists (pass overwrite=true to replace)" });
          continue;
        }
        fs.rmSync(finalPath, { force: true });
        try {
          fs.renameSync(shot.path, finalPath);
        } catch {
          fs.copyFileSync(shot.path, finalPath);
          removeQuietly(shot.path);
        }
        files.push({ index: idx, marker_id: m.marker_id, name: m.name, marker_time: m.start, time: shot.time, timecode: shot.timecode, path: finalPath, size_bytes: fs.statSync(finalPath).size });
      }
      return { sequence_id: info.sequence_id, markers_total: total, written: files.length, next_index: first + todo.length < total ? first + todo.length : null, files };
    },
  }),
  tool({
    name: "list_exporters",
    group: "export",
    title: "List export formats",
    description:
      "List the export formats (exporters) Premiere Pro offers: name, class_id, file_type, file_extension and preset count; with include_presets, each exporter's built-in preset names and ids. " +
      "Use find_export_presets to get preset FILE paths for export_sequence.",
    input: {
      name_filter: z.string().optional().describe('Only exporters whose name contains this text, e.g. "H.264".'),
      include_presets: z.boolean().optional().describe("Also list each exporter's presets (name, preset_id). Default false."),
    },
    annotations: { readOnly: true },
    timeoutMs: 60000,
  }),
  tool({
    name: "find_export_presets",
    group: "export",
    title: "Find export preset files",
    description:
      "Search the .epr export preset files on this machine: Premiere Pro's and Media Encoder's system presets and the user's custom Media Encoder presets. " +
      "Returns name, path (pass it as preset_path), exporter, extension, file_type_code, folder, does_video/does_audio and source (user | premiere_system | premiere_settings | media_encoder_system). Media Encoder copies of presets Premiere already ships are listed once.",
    input: {
      name_filter: z.string().optional().describe('Words that must all appear in the preset name or folder, e.g. "match source high".'),
      exporter: z.string().optional().describe('Only presets of this exporter/format, e.g. "H.264", "QuickTime", "MP3", "Waveform Audio".'),
      source: z.enum(["user", "premiere_system", "premiere_settings", "media_encoder_system"]).optional().describe("Only presets from this location."),
      audio_only: z.boolean().optional().describe("Only presets that export audio without video."),
      limit: z.number().int().min(1).max(1000).optional().describe("Maximum results. Default 50."),
    },
    annotations: { readOnly: true },
    timeoutMs: 120000,
    handler: async (a, ctx) => {
      let hits = matchPresets(await allPresets(ctx), a.name_filter, a.exporter);
      if (a.source) hits = hits.filter((p) => p.source === a.source);
      if (a.audio_only) hits = hits.filter((p) => p.does_audio === true && p.does_video === false);
      hits.sort((x, y) => rank(x) - rank(y) || x.name.localeCompare(y.name));
      const limit = a.limit ?? 50;
      const roots = [...new Set(hits.map((p) => p.source))];
      return { total: hits.length, returned: Math.min(limit, hits.length), sources: roots, presets: hits.slice(0, limit) };
    },
  }),
  tool({
    name: "get_export_file_extension",
    group: "export",
    title: "Get a preset's file extension",
    description: 'Return the file extension (without dot, e.g. "mp4", "mov", "wav") that an export preset produces for a sequence.',
    input: {
      ...seqRef,
      preset_path: z.string().min(1).describe("Absolute path of an .epr preset (from find_export_presets)."),
    },
    annotations: { readOnly: true },
  }),
  tool({
    name: "get_last_export_folder",
    group: "export",
    title: "Get the last export folder",
    description: "Return the folder Premiere Pro last exported media to (as remembered by its Export settings), or null if there is none yet.",
    input: {},
    annotations: { readOnly: true },
  }),
  tool({
    name: "export_sequence",
    group: "export",
    title: "Export a sequence to a media file",
    description:
      "Encode a sequence with an export preset inside Premiere Pro (no Media Encoder, no dialog) and wait until the file is complete. " +
      'Pick the preset by preset_path, or by preset_name (+ exporter); default "Match Source - High bitrate" H.264. ' +
      "Range: entire, in_to_out, work_area, or start/end seconds (sets In/Out temporarily and restores them). " +
      "Returns output_path, size_bytes and, when ffprobe is available, duration plus video/audio stream info. Premiere is busy while it encodes.",
    input: {
      ...seqRef,
      output_path: z.string().min(1).describe("Absolute output file path. Its extension is set to the one the preset produces (e.g. .mp4, .mov)."),
      ...presetArgs,
      range: rangeArg,
      start: z.number().min(0).optional().describe("Encode from this sequence time, in seconds (overrides range)."),
      end: z.number().min(0).optional().describe("Encode up to this sequence time, in seconds (overrides range)."),
      overwrite: z.boolean().optional().describe("Replace an existing output file. Default false."),
      timeout_seconds: z.number().min(10).max(3600).optional().describe("How long to wait for the encode. Default 600."),
    },
    annotations: { readOnly: false },
    timeoutMs: 3700000,
    handler: async (a, ctx) => {
      if (a.start !== undefined && a.end !== undefined && a.end <= a.start) fail("end must be after start.", "BAD_ARGS");
      const preset = await resolvePreset(ctx, a, { name: "Match Source - High bitrate", exporter: "H.264" });
      return encodeSequenceDirect(ctx, a, preset);
    },
  }),
  tool({
    name: "export_audio_only",
    group: "export",
    title: "Export a sequence's audio",
    description:
      "Mix down a sequence's audio to a WAV (48 kHz 16-bit) or MP3 (320 kbps) file inside Premiere Pro and wait for it. Same ranges as export_sequence. " +
      "Returns output_path, size_bytes and, with ffprobe, duration and audio stream info.",
    input: {
      ...seqRef,
      output_path: z.string().min(1).describe("Absolute output path. The extension is set from the format."),
      format: z.enum(["wav", "mp3"]).optional().describe('"wav" (default) or "mp3".'),
      range: rangeArg,
      start: z.number().min(0).optional().describe("From this sequence time, in seconds."),
      end: z.number().min(0).optional().describe("Up to this sequence time, in seconds."),
      overwrite: z.boolean().optional().describe("Replace an existing file. Default false."),
    },
    annotations: { readOnly: false },
    timeoutMs: 700000,
    handler: async (a, ctx) => {
      const fmt = a.format || "wav";
      const list = await allPresets(ctx);
      const code = fmt === "wav" ? "WAVE" : "MP3";
      const cands = list.filter((p) => p.file_type_code === code && p.does_video === false && p.source !== "premiere_settings");
      const pref = fmt === "wav" ? /48\s*kHz.*16/i : /320/;
      const pick = cands.find((p) => pref.test(p.name)) || cands[0];
      if (!pick) fail(`No ${fmt.toUpperCase()} export preset was found on this machine.`, "NOT_FOUND");
      const out = a.output_path.replace(/\.(wav|mp3)$/i, "") + "." + fmt;
      return { ...(await encodeSequenceDirect(ctx, { ...a, output_path: out }, { path: pick!.path, extension: fmt })), preset_name: pick!.name };
    },
  }),
tool({
    name: "queue_sequence_in_media_encoder",
    group: "export",
    title: "Queue a sequence in Media Encoder",
    description:
      "Send a sequence to the Adobe Media Encoder queue with an export preset (Media Encoder is launched if needed) and return its job_id at once; Premiere stays free while Media Encoder encodes. " +
      "start_immediately starts the queue; otherwise call start_media_encoder_batch. Pass wait=true to block until the file is written. " +
      "Use export_sequence instead to encode inside Premiere and get the file directly.",
    input: {
      ...seqRef,
      output_path: z.string().min(1).describe("Absolute output file path. Its extension is set to the one the preset produces."),
      ...presetArgs,
      range: rangeArg,
      start_immediately: z.boolean().optional().describe("Start the Media Encoder queue right away. Default false."),
      ...ameWaitArgs,
    },
    annotations: { readOnly: false },
    timeoutMs: 3700000,
    handler: async (a, ctx) => {
      const preset = await resolvePreset(ctx, a, { name: "Match Source - High bitrate", exporter: "H.264" });
      const output = await outputFor(ctx, a, a.output_path, preset);
      prepareOutput(output, a.overwrite);
      const started = Date.now();
      const job = await ctx.host<Record<string, unknown>>(
        "_export_ame_sequence",
        { ...pickSeq(a), output_path: output, preset_path: preset.path, range: a.range, start_immediately: a.start_immediately || a.wait, remove_on_completion: a.remove_on_completion },
        { timeoutMs: 300000 },
      );
      return maybeWaitForAme({ ...job, preset_path: preset.path, started: !!(a.start_immediately || a.wait) }, output, started, a);
    },
  }),
  tool({
    name: "export_project_item",
    group: "export",
    title: "Encode a project item with Media Encoder",
    description:
      "Encode a source clip from the Project panel with an export preset through Adobe Media Encoder (queued and started at once). Returns job_id; with wait=true (default) waits for the file and returns its size and, with ffprobe, duration and streams. " +
      'range "in_to_out" uses the clip\'s source In/Out marks.',
    input: {
      ...itemRef,
      output_path: z.string().min(1).describe("Absolute output file path. Its extension is set to the one the preset produces."),
      ...presetArgs,
      range: z.enum(["entire", "in_to_out"]).optional().describe('"entire" (default) or "in_to_out" (the clip\'s In/Out marks).'),
      ...ameWaitArgs,
      wait: z.boolean().optional().describe("Wait until Media Encoder has written the file. Default true."),
    },
    annotations: { readOnly: false },
    timeoutMs: 3700000,
    handler: async (a, ctx) => {
      const preset = await resolvePreset(ctx, a, { name: "Match Source - High bitrate", exporter: "H.264" });
      const output = await outputFor(ctx, {}, a.output_path, preset);
      prepareOutput(output, a.overwrite);
      const started = Date.now();
      const job = await ctx.host<Record<string, unknown>>(
        "_export_ame_item",
        { item_id: a.item_id, item_path: a.item_path, item_name: a.item_name, output_path: output, preset_path: preset.path, range: a.range, start_immediately: true, remove_on_completion: a.remove_on_completion },
        { timeoutMs: 300000 },
      );
      return maybeWaitForAme({ ...job, preset_path: preset.path }, output, started, { ...a, wait: a.wait !== false });
    },
  }),
  tool({
    name: "encode_file",
    group: "export",
    title: "Encode a media file with Media Encoder",
    description:
      "Transcode a media file on disk (it does not need to be in the project) with an export preset through Adobe Media Encoder. Queues the job and starts the queue; with wait=true (default) waits for the output and returns its size and, with ffprobe, duration and streams.",
    input: {
      input_path: z.string().min(1).describe("Absolute path of the source media file."),
      output_path: z.string().min(1).describe("Absolute output file path. Its extension is set to the one the preset produces."),
      ...presetArgs,
      ...ameWaitArgs,
      wait: z.boolean().optional().describe("Wait until Media Encoder has written the file. Default true."),
    },
    annotations: { readOnly: false },
    timeoutMs: 3700000,
    handler: async (a, ctx) => {
      if (!fs.existsSync(a.input_path)) fail(`File not found: ${a.input_path}`, "FILE_NOT_FOUND");
      const preset = await resolvePreset(ctx, a, { name: "Match Source - High bitrate", exporter: "H.264" });
      const output = await outputFor(ctx, {}, a.output_path, preset);
      prepareOutput(output, a.overwrite);
      const started = Date.now();
      const job = await ctx.host<Record<string, unknown>>(
        "_export_ame_file",
        { input_path: a.input_path, output_path: output, preset_path: preset.path, remove_on_completion: a.remove_on_completion },
        { timeoutMs: 300000 },
      );
      await ctx.host("start_media_encoder_batch", {}, { timeoutMs: 120000 });
      return maybeWaitForAme({ ...job, preset_path: preset.path }, output, started, { ...a, wait: a.wait !== false });
    },
  }),
  tool({
    name: "start_media_encoder_batch",
    group: "export",
    title: "Start the Media Encoder queue",
    description: "Start encoding the jobs waiting in the Adobe Media Encoder queue (e.g. after queue_sequence_in_media_encoder without start_immediately). Returns at once; poll the output files to know when they are done.",
    input: {},
    annotations: { readOnly: false },
    timeoutMs: 120000,
  }),
  tool({
    name: "launch_media_encoder",
    group: "export",
    title: "Launch Media Encoder",
    description: "Start Adobe Media Encoder (no-op if it is already running) so later queue calls are fast. Returns launched=true when Premiere accepted the request.",
    input: {},
    annotations: { readOnly: false, idempotent: true },
    timeoutMs: 180000,
  }),
  tool({
    name: "consolidate_project",
    group: "export",
    title: "Collect the project and its media (Project Manager)",
    description:
      "Run Premiere's Project Manager in Collect Files and Copy mode on the open project: writes a copy of the project plus copies of the media it uses into destination_folder/Copied_<project name>/. No dialog. " +
      "Returns project_path (the copied .prproj), the list of files written with sizes, and any errors Project Manager reported. Can take long for big projects.",
    input: {
      destination_folder: z.string().min(1).describe("Absolute folder to collect into (created if missing)."),
      exclude_unused: z.boolean().optional().describe("Leave out project items no sequence uses. Default false."),
      include_previews: z.boolean().optional().describe("Also copy rendered preview files. Default false."),
      include_conformed_audio: z.boolean().optional().describe("Also copy conformed audio files. Default false."),
      timeout_seconds: z.number().min(10).max(7200).optional().describe("How long to wait. Default 1800."),
    },
    annotations: { readOnly: false },
    timeoutMs: 7300000,
    handler: async (a, ctx) => {
      fs.mkdirSync(a.destination_folder, { recursive: true });
      const listAll = (d: string): string[] => {
        let out: string[] = [];
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          out = e.isDirectory() ? out.concat(listAll(p)) : out.concat([p]);
        }
        return out;
      };
      const before = new Map(listAll(a.destination_folder).map((p) => [p, fs.statSync(p).mtimeMs]));
      const started = Date.now();
      const r = await ctx.host<any>(
        "_export_consolidate",
        { destination_folder: a.destination_folder, exclude_unused: a.exclude_unused, include_previews: a.include_previews, include_conformed_audio: a.include_conformed_audio },
        { timeoutMs: (a.timeout_seconds ?? 1800) * 1000 },
      );
      const changed = () => listAll(a.destination_folder).filter((p) => !before.has(p) || fs.statSync(p).mtimeMs > (before.get(p) || 0));
      let files = changed();
      const proj = files.find((p) => p.toLowerCase().endsWith(".prproj"));
      if (proj) await waitForStableFile([proj], 60000, 1000, started);
      files = changed();
      const project = files.find((p) => p.toLowerCase().endsWith(".prproj")) || null;
      if (!project) fail(`Project Manager reported "${r.result}" but wrote no project file under ${a.destination_folder}. Errors: ${(r.errors || []).join("; ") || "none"}`);
      return {
        project_path: project,
        folder: path.dirname(project as string),
        files: files.map((p) => ({ path: p, size_bytes: fs.statSync(p).size })),
        errors: r.errors || [],
        premiere_result: r.result,
        elapsed_ms: Date.now() - started,
      };
    },
  }),
];