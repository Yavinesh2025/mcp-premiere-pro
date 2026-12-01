import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  capList,
  clampRanges,
  concatListFile,
  describeBinary,
  ensureFfmpeg,
  estimateTempo,
  fail,
  findEnvelopeOffset,
  hashFile,
  INSTALL_HINT,
  invertRanges,
  levelDb,
  mediaKindOfExtension,
  offsetRanges,
  onsetStrength,
  parseBlackDetect,
  parseColor,
  parseCropDetect,
  parseEbur128Summary,
  parseFreezeDetect,
  parseLoudnormJson,
  parseSceneChanges,
  parseSilenceDetect,
  parseVolumeDetect,
  PcmEnvelope,
  pickOnsets,
  prepareOutput,
  probeFile,
  requireFile,
  requireFolder,
  resamplePeaks,
  resolveBinaries,
  round,
  runFfmpeg,
  shrinkRanges,
  spaceCuts,
  unionCropBoxes,
  withTempDir,
  type CropBox,
  type MediaInfo,
  type MediaKind,
  type OutputTarget,
  type StreamInfo,
} from "../lib/analysis-ffmpeg.js";
import { imageResult, tool, type ToolDef } from "../registry.js";

/**
 * Group "analysis": media-file analysis and preparation done on the server with ffmpeg/ffprobe.
 * Every tool works on FILE PATHS (never on the timeline) and has a custom handler; there is no
 * ExtendScript host file for this group.
 */

// ---- shared description text ------------------------------------------------------------------

/** Appended to every tool that runs ffmpeg/ffprobe. */
const FFMPEG_NOTE = " Works on the file on disk with ffmpeg, not on the timeline; Premiere Pro is not needed. ffmpeg and ffprobe must be installed (see check_ffmpeg), else FFMPEG_NOT_FOUND.";
/** Appended to the tools that only read the file system. */
const FILES_NOTE = " Works on files on disk; needs neither Premiere Pro nor ffmpeg.";
/** How to map a file time onto the timeline. */
const TO_TIMELINE = "(for a clip at 100 % speed: sequence time = clip start + file time - clip in point)";

// ---- shared argument fragments ----------------------------------------------------------------

const pathArg = z.string().min(1).describe("Absolute path of the media file on this computer.");
const rangeArgs = {
  start: z.number().min(0).optional().describe("Analyse from this file time (seconds from the start of the file). Default 0."),
  end: z.number().positive().optional().describe("Analyse up to this file time, in seconds; clamped to the file's length. Must be greater than start. Default: the end of the file."),
};
const audioStreamArg = {
  audio_stream: z.number().int().min(0).optional().describe("Which audio stream to use, 0-based among the file's audio streams (see probe_media_file). Default 0."),
};
const timeoutArg = (defaultSeconds: number) =>
  z.number().min(1).max(14400).optional().describe(`Stop ffmpeg and fail with TIMEOUT after this many seconds. Default ${defaultSeconds}.`);
const overwriteArg = z.boolean().optional().describe("Replace output_path if it already exists. Default false: an existing file makes the tool fail with FILE_EXISTS.");
const maxResultsArg = (what: string, def: number) =>
  z.number().int().min(1).max(20000).optional().describe(`Maximum ${what} to return. When there are more, the result has truncated=true and the total count. Default ${def}.`);

const VIDEO_CONTAINERS = ["mp4", "mov", "m4v", "mkv"];
const IMAGE_OUTPUTS = ["png", "jpg", "jpeg", "tif", "tiff", "bmp", "webp", "tga"];
const X264 = ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p"];

// ---- handler plumbing -------------------------------------------------------------------------

const extOf = (p: string): string => path.extname(p).toLowerCase().replace(/^\./, "");
const ms = (seconds: number | undefined, defaultSeconds: number): number => (seconds ?? defaultSeconds) * 1000;
const firstVideo = (info: MediaInfo): StreamInfo | undefined => info.streams.find((s) => s.type === "video" && !s.is_attached_picture);
const audioStreams = (info: MediaInfo): StreamInfo[] => info.streams.filter((s) => s.type === "audio");

/** Picture size as displayed (rotation applied). */
function displaySize(v: StreamInfo): { width: number; height: number } {
  return { width: v.display_width ?? v.width ?? 0, height: v.display_height ?? v.height ?? 0 };
}

interface Scope {
  file: string;
  info: MediaInfo;
  /** Analysed part of the file, in seconds of file time. */
  start: number;
  end: number;
  span: number;
  /** ffmpeg input options (before -i) that select the analysed part. */
  seek: string[];
  /** -map value of the chosen audio stream. */
  audioMap: string;
}

/** Common start of every analysis tool: ffmpeg present, file exists, has the needed stream, time range valid. */
async function openScope(args: { path: string; start?: number; end?: number; audio_stream?: number }, needs: "audio" | "video"): Promise<Scope> {
  await ensureFfmpeg();
  const file = requireFile(args.path);
  const info = await probeFile(file);
  if (needs === "audio") {
    const count = info.audio_stream_count;
    if (!count) fail(`The file has no audio stream: ${file}`, "NO_AUDIO");
    if ((args.audio_stream ?? 0) >= count) fail(`audio_stream ${args.audio_stream} does not exist; the file has ${count} audio stream(s).`, "BAD_ARGS");
  } else {
    if (!info.video_stream_count) fail(`The file has no video stream: ${file}`, "NO_VIDEO");
    if (info.is_still_image) fail(`The file is a still image, not a video: ${file}`, "NO_VIDEO");
  }
  if (info.duration === null || !(info.duration > 0)) fail(`ffprobe could not determine the duration of ${file}.`, "FFMPEG_FAILED");
  const duration = info.duration as number;
  const start = args.start ?? 0;
  if (start >= duration) fail(`start (${start} s) is at or past the end of the file (${duration} s).`, "BAD_ARGS");
  const end = Math.min(args.end ?? duration, duration);
  if (end <= start) fail(`end (${args.end} s) must be greater than start (${start} s).`, "BAD_ARGS");
  const seek: string[] = [];
  if (start > 0) seek.push("-ss", String(start));
  if (end < duration) seek.push("-t", String(round(end - start, 6)));
  return { file, info, start, end, span: end - start, seek, audioMap: `0:a:${args.audio_stream ?? 0}` };
}

const scopeReport = (sc: Scope) => ({ duration: sc.info.duration, analyzed_start: round(sc.start), analyzed_end: round(sc.end) });

/** Run `work` writing to the target's temporary file; move it into place on success, remove it on failure. */
async function writeOutput<T>(target: OutputTarget, work: (tempPath: string) => Promise<T>): Promise<T> {
  try {
    const result = await work(target.tempPath);
    target.commit();
    return result;
  } catch (err) {
    target.discard();
    throw err;
  }
}

/** Probe a file this server just wrote and describe it compactly. */
async function describeOutput(file: string): Promise<Record<string, unknown>> {
  const info = await probeFile(file);
  const out: Record<string, unknown> = { output_path: file, size_bytes: fs.statSync(file).size };
  if (info.duration !== null) out.duration = info.duration;
  const v = firstVideo(info);
  if (v) out.video = { codec: v.codec, width: v.width, height: v.height, ...(info.is_still_image ? {} : { fps: v.fps }), pixel_format: v.pixel_format };
  const a = audioStreams(info);
  if (a.length) out.audio = { codec: a[0].codec, sample_rate: a[0].sample_rate, channels: a[0].channels, ...(a.length > 1 ? { stream_count: a.length } : {}) };
  return out;
}

/** Decode one audio stream to 16-bit PCM and reduce it to an envelope while it streams. */
async function decodeEnvelope(file: string, opts: { seek?: string[]; map: string; sampleRate: number; channels: number; hopFrames: number; timeoutMs: number; maxSeconds?: number }): Promise<PcmEnvelope> {
  const env = new PcmEnvelope(opts.hopFrames, opts.channels);
  const limit = opts.maxSeconds !== undefined ? ["-t", String(opts.maxSeconds)] : [];
  await runFfmpeg(
    ["-loglevel", "error", ...(opts.seek || []), ...limit, "-i", file, "-map", opts.map, "-ac", String(opts.channels), "-ar", String(opts.sampleRate), "-c:a", "pcm_s16le", "-f", "s16le", "-"],
    { timeoutMs: opts.timeoutMs, onStdout: (chunk) => env.push(chunk) },
  );
  return env.finish();
}

/** JPEG quality 1-100 -> ffmpeg's -q:v scale (2 best, 31 worst). */
const jpegQ = (quality: number | undefined): string => String(Math.min(31, Math.max(2, Math.round(2 + (100 - (quality ?? 90)) * 0.29))));

async function measureLoudness(file: string, seek: string[], map: string, timeoutMs: number) {
  const r = await runFfmpeg([...seek, "-i", file, "-map", map, "-af", "ebur128=peak=true:framelog=verbose", "-f", "null", "-"], { timeoutMs });
  const summary = parseEbur128Summary(r.stderr);
  if (!summary) fail("ffmpeg did not print a loudness summary for this file.", "FFMPEG_FAILED");
  return summary;
}

/** Plain, predictable path order: case-insensitive, character by character. */
const byPath = (a: string, b: string): number => {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
};

interface FoundFile {
  path: string;
  size_bytes: number;
  modified: string;
  kind: MediaKind | null;
  extension: string;
}

/** Walk a folder. Hidden entries (dot files, system folders) and symbolic links are skipped. */
async function findFiles(root: string, recursive: boolean, accept: (ext: string, kind: MediaKind | null) => boolean): Promise<{ files: FoundFile[]; unreadable_folders: number; stopped_early: boolean }> {
  const files: FoundFile[] = [];
  let unreadable = 0;
  let visited = 0;
  let stopped = false;
  const MAX_ENTRIES = 200000;
  const queue: string[] = [root];
  while (queue.length && !stopped) {
    const dir = queue.shift() as string;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      unreadable++;
      continue;
    }
    for (const entry of entries) {
      if (++visited > MAX_ENTRIES) {
        stopped = true;
        break;
      }
      if (entry.name.startsWith(".") || entry.name.startsWith("$") || entry.name === "System Volume Information") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (recursive) queue.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const extension = extOf(entry.name);
      const kind = mediaKindOfExtension(extension);
      if (!accept(extension, kind)) continue;
      try {
        const stat = await fs.promises.stat(full);
        files.push({ path: full, size_bytes: stat.size, modified: stat.mtime.toISOString(), kind, extension });
      } catch {
        // deleted or locked while listing
      }
    }
  }
  files.sort((a, b) => byPath(a.path, b.path));
  return { files, unreadable_folders: unreadable, stopped_early: stopped };
}

/** Build the extension/kind filter shared by the two folder tools. */
function fileFilter(extensions: string[] | undefined, kinds: MediaKind[] | undefined): (ext: string, kind: MediaKind | null) => boolean {
  const wanted = extensions?.length ? new Set(extensions.map((e) => e.toLowerCase().replace(/^\./, ""))) : null;
  const kindSet = kinds?.length ? new Set<MediaKind>(kinds) : null;
  return (ext, kind) => {
    if (wanted) return wanted.has(ext) && (!kindSet || (kind !== null && kindSet.has(kind)));
    if (kind === null) return false;
    return !kindSet || kindSet.has(kind);
  };
}

const folderFilterArgs = {
  extensions: z
    .array(z.string().min(1))
    .optional()
    .describe('Only files with these extensions, without the dot, e.g. ["mp4", "mov"]. Default: every known video, audio and image extension.'),
  kinds: z.array(z.enum(["video", "audio", "image"])).optional().describe('Only files of these kinds (decided by extension), e.g. ["video"]. Default: all three.'),
};

// ---- tools ------------------------------------------------------------------------------------

export const tools: ToolDef[] = [
  tool({
    name: "check_ffmpeg",
    group: "analysis",
    title: "Check ffmpeg availability",
    description:
      "Report whether ffmpeg and ffprobe can be run by this server, with their versions and locations. Every analysis tool that decodes, probes or writes media needs both (the checksum and folder tools do not). Premiere Pro is not needed. " +
      "Never fails: when a program is missing it returns available=false and a hint that says how to install it. " +
      "The programs are taken from the environment variables PMCP_FFMPEG / PMCP_FFPROBE when set, otherwise from PATH.",
    input: {},
    annotations: { readOnly: true },
    handler: async () => {
      const bins = resolveBinaries();
      const [ffmpeg, ffprobe] = await Promise.all([describeBinary(bins.ffmpeg), describeBinary(bins.ffprobe)]);
      const available = ffmpeg.found && ffprobe.found;
      return {
        available,
        ffmpeg: { ...ffmpeg, from: process.env.PMCP_FFMPEG ? "PMCP_FFMPEG" : "PATH" },
        ffprobe: { ...ffprobe, from: process.env.PMCP_FFPROBE ? "PMCP_FFPROBE" : ffprobe.command === "ffprobe" ? "PATH" : "next to PMCP_FFMPEG" },
        ...(available ? {} : { hint: INSTALL_HINT }),
      };
    },
  }),

  tool({
    name: "probe_media_file",
    group: "analysis",
    title: "Probe a media file",
    description:
      "Read the technical properties of a video, audio or image file with ffprobe, without importing it. " +
      "Returns the container, duration in seconds, size in bytes, overall bit rate, start timecode, and for every stream: type, codec, " +
      "width/height, fps, pixel format, bit depth, rotation (clockwise degrees), field order, colour space, sample rate, channels, channel layout, duration and timecode. " +
      "Use it to choose sequence settings or to check a file before importing. For an item already in the project, get_item_media_info reports what Premiere sees." +
      FFMPEG_NOTE,
    input: { path: pathArg },
    annotations: { readOnly: true },
    handler: async (args) => {
      await ensureFfmpeg();
      const file = requireFile(args.path);
      return { path: file, ...(await probeFile(file)) };
    },
  }),

  tool({
    name: "detect_silence_in_file",
    group: "analysis",
    title: "Detect silence in a file",
    description:
      "Find the silent parts of a media file's audio (ffmpeg silencedetect). Returns `silent` ranges and the complementary `non_silent` ranges, each as {start, end, duration} in file time (seconds from the start of the file), plus counts and total seconds. " +
      `Typical use: analyse the source file of a clip, then cut the silent ranges out of the timeline with extract_range or razor_at_times ${TO_TIMELINE}. ` +
      "A part counts as silent when every channel stays below noise_db for at least min_duration. Use padding to keep a little room around speech. Fails with NO_AUDIO for a file without sound." +
      FFMPEG_NOTE,
    input: {
      path: pathArg,
      noise_db: z.number().min(-120).max(0).optional().describe("Level below which audio counts as silence, in dBFS. Default -30. Use about -40 for clean studio recordings, -25 for noisy rooms."),
      min_duration: z.number().min(0.01).max(3600).optional().describe("Shortest silence to report, in seconds. Default 0.5."),
      padding: z.number().min(0).max(60).optional().describe("Seconds of each silence to give back to the surrounding sound on both sides, so cuts do not clip the start or end of words. Default 0."),
      min_non_silent_duration: z.number().min(0).max(3600).optional().describe("Drop non-silent ranges shorter than this many seconds (clicks, pops). Default 0."),
      ...audioStreamArg,
      ...rangeArgs,
      max_results: maxResultsArg("ranges per list", 500),
      timeout_seconds: timeoutArg(300),
    },
    annotations: { readOnly: true },
    handler: async (args) => {
      const sc = await openScope(args, "audio");
      const noise = args.noise_db ?? -30;
      const minDuration = args.min_duration ?? 0.5;
      const r = await runFfmpeg([...sc.seek, "-i", sc.file, "-map", sc.audioMap, "-af", `silencedetect=noise=${noise}dB:d=${minDuration}`, "-f", "null", "-"], { timeoutMs: ms(args.timeout_seconds, 300) });
      const raw = offsetRanges(clampRanges(parseSilenceDetect(r.stderr, sc.span), 0, sc.span), sc.start);
      const silent = shrinkRanges(raw, args.padding ?? 0, { from: sc.start, to: sc.end });
      const nonSilent = invertRanges(silent, sc.start, sc.end, args.min_non_silent_duration ?? 0);
      const max = args.max_results ?? 500;
      const a = capList(silent, max);
      const b = capList(nonSilent, max);
      return {
        ...scopeReport(sc),
        noise_db: noise,
        min_duration: minDuration,
        silent_count: a.total,
        silent_seconds: round(silent.reduce((s, x) => s + x.duration, 0)),
        non_silent_count: b.total,
        non_silent_seconds: round(nonSilent.reduce((s, x) => s + x.duration, 0)),
        truncated: a.truncated || b.truncated,
        silent: a.items,
        non_silent: b.items,
      };
    },
  }),

  tool({
    name: "detect_scene_changes_in_file",
    group: "analysis",
    title: "Detect scene changes in a file",
    description:
      "Find the cuts in a video file: the times where the picture changes abruptly (ffmpeg scene score). Returns `cuts` as {time, score}: time in file time (seconds from the start of the file) of the first frame of the new shot, score 0-1. " +
      `Use it to split a flattened export back into shots (razor_at_times ${TO_TIMELINE}) or to place markers at every cut (add_markers). Dissolves and fades are usually not detected. detect_scene_edits does the same inside Premiere on timeline clips.` +
      FFMPEG_NOTE,
    input: {
      path: pathArg,
      threshold: z.number().min(0.01).max(1).optional().describe("Scene score (0-1) a frame must exceed to count as a cut. Default 0.3. Lower finds more cuts (0.1-0.2 for subtle ones), higher fewer."),
      min_spacing: z.number().min(0).max(600).optional().describe("Ignore a cut closer than this many seconds to the previous one (flashes, strobes). Default 0.25."),
      ...rangeArgs,
      max_results: maxResultsArg("cuts", 1000),
      timeout_seconds: timeoutArg(600),
    },
    annotations: { readOnly: true },
    handler: async (args) => {
      const sc = await openScope(args, "video");
      const threshold = args.threshold ?? 0.3;
      const r = await runFfmpeg(
        ["-loglevel", "error", ...sc.seek, "-i", sc.file, "-map", "0:V:0", "-vf", `scale='min(480,iw)':-2,select='gt(scene,${threshold})',metadata=print:file=-`, "-f", "null", "-"],
        { timeoutMs: ms(args.timeout_seconds, 600) },
      );
      const cuts = spaceCuts(parseSceneChanges(r.stdout), args.min_spacing ?? 0.25).map((c) => ({ time: round(c.time + sc.start), score: c.score }));
      const capped = capList(cuts, args.max_results ?? 1000);
      return { ...scopeReport(sc), threshold, cut_count: capped.total, truncated: capped.truncated, cuts: capped.items };
    },
  }),

  tool({
    name: "detect_black_frames_in_file",
    group: "analysis",
    title: "Detect black frames in a file",
    description:
      "Find the parts of a video file where the picture is black (ffmpeg blackdetect): fades to black, slugs, missing media in an export. " +
      "Returns `black` ranges as {start, end, duration} in file time (seconds from the start of the file), black_count and black_seconds. Use it for quality control of an export or to find act breaks. detect_letterbox_in_file finds black bars instead." +
      FFMPEG_NOTE,
    input: {
      path: pathArg,
      min_duration: z.number().min(0.01).max(3600).optional().describe("Shortest black stretch to report, in seconds. Default 0.1."),
      picture_black_ratio: z.number().min(0.01).max(1).optional().describe("Fraction of the pixels (0-1) that must be black for a frame to count as black. Default 0.98."),
      pixel_black_threshold: z.number().min(0).max(1).optional().describe("Luminance (0-1) below which a pixel counts as black. Default 0.1."),
      ...rangeArgs,
      max_results: maxResultsArg("ranges", 500),
      timeout_seconds: timeoutArg(600),
    },
    annotations: { readOnly: true },
    handler: async (args) => {
      const sc = await openScope(args, "video");
      const filter = `blackdetect=d=${args.min_duration ?? 0.1}:pic_th=${args.picture_black_ratio ?? 0.98}:pix_th=${args.pixel_black_threshold ?? 0.1}`;
      const r = await runFfmpeg([...sc.seek, "-i", sc.file, "-map", "0:V:0", "-vf", filter, "-f", "null", "-"], { timeoutMs: ms(args.timeout_seconds, 600) });
      const black = offsetRanges(clampRanges(parseBlackDetect(r.stderr), 0, sc.span), sc.start);
      const capped = capList(black, args.max_results ?? 500);
      return { ...scopeReport(sc), black_count: capped.total, black_seconds: round(black.reduce((s, x) => s + x.duration, 0)), truncated: capped.truncated, black: capped.items };
    },
  }),

  tool({
    name: "detect_freeze_frames_in_file",
    group: "analysis",
    title: "Detect freeze frames in a file",
    description:
      "Find the parts of a video file where the picture does not change (ffmpeg freezedetect): frozen frames, held stills, stuck encoders. " +
      "Returns `frozen` ranges as {start, end, duration} in file time (seconds from the start of the file), frozen_count and frozen_seconds. A black or otherwise static stretch also counts as frozen; use detect_black_frames_in_file to tell them apart." +
      FFMPEG_NOTE,
    input: {
      path: pathArg,
      min_duration: z.number().min(0.05).max(3600).optional().describe("Shortest freeze to report, in seconds. Default 0.5."),
      noise_db: z.number().min(-120).max(0).optional().describe("Difference between frames (dB) still treated as no change. Default -60. Raise towards -40 for noisy or heavily compressed footage."),
      ...rangeArgs,
      max_results: maxResultsArg("ranges", 500),
      timeout_seconds: timeoutArg(600),
    },
    annotations: { readOnly: true },
    handler: async (args) => {
      const sc = await openScope(args, "video");
      const filter = `freezedetect=n=${args.noise_db ?? -60}dB:d=${args.min_duration ?? 0.5}`;
      const r = await runFfmpeg([...sc.seek, "-i", sc.file, "-map", "0:V:0", "-vf", filter, "-f", "null", "-"], { timeoutMs: ms(args.timeout_seconds, 600) });
      const frozen = offsetRanges(clampRanges(parseFreezeDetect(r.stderr, sc.span), 0, sc.span), sc.start);
      const capped = capList(frozen, args.max_results ?? 500);
      return { ...scopeReport(sc), frozen_count: capped.total, frozen_seconds: round(frozen.reduce((s, x) => s + x.duration, 0)), truncated: capped.truncated, frozen: capped.items };
    },
  }),

  tool({
    name: "detect_letterbox_in_file",
    group: "analysis",
    title: "Detect black bars in a file",
    description:
      "Find black bars (letterbox or pillarbox) baked into a video file by sampling frames spread over the whole file (ffmpeg cropdetect). " +
      "Returns `source` size, `picture` (the area without bars {width, height, x, y} in pixels), `bars` (bar size in pixels on each side), has_bars, picture_aspect_ratio and scale_percent_to_fill: the clip scale that makes the picture fill the frame. " +
      "Use it to decide the scale (set_clip_scale) or crop (crop_clip) needed to remove the bars. Fails with FFMPEG_FAILED when every sampled frame is completely black." +
      FFMPEG_NOTE,
    input: {
      path: pathArg,
      black_threshold: z.number().int().min(0).max(255).optional().describe("Luminance (0-255) up to which a pixel counts as part of a black bar. Default 24."),
      samples: z.number().int().min(1).max(20).optional().describe("How many points spread over the file to sample (6 frames each), 1-20. Default 5. More is safer for footage with dark scenes."),
      timeout_seconds: timeoutArg(120),
    },
    annotations: { readOnly: true },
    handler: async (args) => {
      const sc = await openScope({ path: args.path }, "video");
      const samples = args.samples ?? 5;
      const timeoutMs = ms(args.timeout_seconds, 120);
      const boxes: CropBox[] = [];
      for (let i = 0; i < samples; i++) {
        const t = round((sc.span * (i + 0.5)) / samples, 3);
        const r = await runFfmpeg(["-ss", String(t), "-i", sc.file, "-map", "0:V:0", "-frames:v", "6", "-vf", `cropdetect=limit=${args.black_threshold ?? 24}:round=2:reset=0`, "-f", "null", "-"], { timeoutMs });
        const box = parseCropDetect(r.stderr);
        if (box) boxes.push(box);
      }
      const source = displaySize(firstVideo(sc.info) as StreamInfo);
      const picture = unionCropBoxes(boxes);
      if (!picture) fail("No frame could be analysed (the sampled frames may be completely black).", "FFMPEG_FAILED");
      const bars = { top: picture.y, bottom: Math.max(0, source.height - picture.y - picture.height), left: picture.x, right: Math.max(0, source.width - picture.x - picture.width) };
      return {
        source,
        picture,
        bars,
        has_bars: bars.top + bars.bottom + bars.left + bars.right > 0,
        picture_aspect_ratio: round(picture.width / picture.height, 4),
        scale_percent_to_fill: round(Math.max(source.width / picture.width, source.height / picture.height) * 100, 1),
        samples_analyzed: boxes.length,
      };
    },
  }),

  tool({
    name: "measure_loudness_of_file",
    group: "analysis",
    title: "Measure loudness (EBU R128)",
    description:
      "Measure the programme loudness of a file's audio the EBU R128 / ITU-R BS.1770 way: integrated loudness in LUFS, loudness range in LU and true peak in dBTP. " +
      "Use it to check a mix or an export against a delivery target (-14 LUFS for streaming music, -16 for podcasts, -23 for EBU broadcast, -24 for ATSC). " +
      "With target_lufs it also returns gain_to_target_db and the true peak after that gain (apply the gain with adjust_clip_volume, or use normalize_audio_file to write a corrected file). silent=true when the audio is too quiet to measure. " +
      "For plain peak and average level use measure_volume_of_file." +
      FFMPEG_NOTE,
    input: {
      path: pathArg,
      target_lufs: z.number().min(-70).max(0).optional().describe("Loudness target in LUFS, -70 to 0. When given, the result includes gain_to_target_db. Omit for the measurement only."),
      ...audioStreamArg,
      ...rangeArgs,
      timeout_seconds: timeoutArg(600),
    },
    annotations: { readOnly: true },
    handler: async (args) => {
      const sc = await openScope(args, "audio");
      const s = await measureLoudness(sc.file, sc.seek, sc.audioMap, ms(args.timeout_seconds, 600));
      const silent = s.integrated_lufs === null || s.integrated_lufs <= -70;
      return {
        ...scopeReport(sc),
        integrated_lufs: s.integrated_lufs,
        loudness_range_lu: s.loudness_range_lu,
        true_peak_dbtp: s.true_peak_dbtp,
        lra_low_lufs: s.lra_low_lufs,
        lra_high_lufs: s.lra_high_lufs,
        silent,
        ...(args.target_lufs !== undefined && !silent
          ? { target_lufs: args.target_lufs, gain_to_target_db: round(args.target_lufs - (s.integrated_lufs as number), 2), true_peak_after_gain_dbtp: s.true_peak_dbtp === null ? null : round(s.true_peak_dbtp + args.target_lufs - (s.integrated_lufs as number), 2) }
          : {}),
      };
    },
  }),

  tool({
    name: "measure_volume_of_file",
    group: "analysis",
    title: "Measure peak and average level",
    description:
      "Measure the plain sample level of a file's audio (ffmpeg volumedetect): max_volume_db is the highest sample peak in dBFS (0 = full scale, clipping risk), mean_volume_db the RMS level in dBFS. " +
      "Also returns headroom_db, the gain that would bring the peak to 0 dBFS. Faster than measure_loudness_of_file, which is the tool for LUFS delivery targets." +
      FFMPEG_NOTE,
    input: { path: pathArg, ...audioStreamArg, ...rangeArgs, timeout_seconds: timeoutArg(600) },
    annotations: { readOnly: true },
    handler: async (args) => {
      const sc = await openScope(args, "audio");
      const r = await runFfmpeg([...sc.seek, "-i", sc.file, "-map", sc.audioMap, "-af", "volumedetect", "-f", "null", "-"], { timeoutMs: ms(args.timeout_seconds, 600) });
      const v = parseVolumeDetect(r.stderr);
      if (!v) fail("ffmpeg did not print volume statistics for this file.", "FFMPEG_FAILED");
      return { ...scopeReport(sc), max_volume_db: v.max_volume_db, mean_volume_db: v.mean_volume_db, headroom_db: v.max_volume_db === null ? null : round(-v.max_volume_db, 2), samples: v.samples };
    },
  }),

  tool({
    name: "detect_beats_in_file",
    group: "analysis",
    title: "Detect beats in a file",
    description:
      "Find rhythmic onsets (beats, hits, transients) in a file's audio by decoding it and picking energy peaks, and estimate the tempo. " +
      "Returns beat_times in file time (seconds from the start of the file), beat_count, median_beat_interval, tempo_bpm and tempo_confidence (0-1). " +
      `Use it to cut to music: place markers (add_markers) or cuts (razor_at_times) at the returned times ${TO_TIMELINE}. tempo_bpm is null when no steady pulse is found. ` +
      "Works best on music with clear percussion; for speech use detect_silence_in_file instead." +
      FFMPEG_NOTE,
    input: {
      path: pathArg,
      min_spacing: z.number().min(0.03).max(10).optional().describe("Smallest time between two reported beats, in seconds; of two closer onsets the stronger wins. Default 0.25 (at most 4 per second). Use 0.4-0.5 to get only main beats."),
      sensitivity: z.number().min(0).max(1).optional().describe("0-1. Higher reports weaker onsets too, lower only the strongest hits. Default 0.5."),
      min_bpm: z.number().min(20).max(400).optional().describe("Lowest tempo considered for the tempo estimate, in beats per minute. Default 60."),
      max_bpm: z.number().min(20).max(400).optional().describe("Highest tempo considered for the tempo estimate, in beats per minute; must be above min_bpm. Default 200."),
      include_strengths: z.boolean().optional().describe("Also return beat_strengths: the relative strength (0-1) of each beat, in the same order as beat_times. Default false."),
      ...audioStreamArg,
      ...rangeArgs,
      max_results: maxResultsArg("beats", 2000),
      timeout_seconds: timeoutArg(600),
    },
    annotations: { readOnly: true },
    handler: async (args) => {
      const sc = await openScope(args, "audio");
      const minBpm = args.min_bpm ?? 60;
      const maxBpm = args.max_bpm ?? 200;
      if (maxBpm <= minBpm) fail("max_bpm must be greater than min_bpm.", "BAD_ARGS");
      const SAMPLE_RATE = 16000;
      const HOP = 160; // 10 ms
      const hopSeconds = HOP / SAMPLE_RATE;
      const env = await decodeEnvelope(sc.file, { seek: sc.seek, map: sc.audioMap, sampleRate: SAMPLE_RATE, channels: 1, hopFrames: HOP, timeoutMs: ms(args.timeout_seconds, 600) });
      const strength = onsetStrength(env.rms, sc.start === 0);
      const onsets = pickOnsets(strength, hopSeconds, { minSpacing: args.min_spacing ?? 0.25, sensitivity: args.sensitivity ?? 0.5 });
      const estimate = estimateTempo(strength, hopSeconds, { minBpm, maxBpm });
      // A tempo needs a repeating pulse: a handful of onsets and a clear autocorrelation peak.
      const tempo = estimate && estimate.confidence >= 0.1 && onsets.length >= 4 ? estimate : null;
      const capped = capList(onsets, args.max_results ?? 2000);
      const gaps = onsets.slice(1).map((o, i) => o.time - onsets[i].time).sort((a, b) => a - b);
      return {
        ...scopeReport(sc),
        tempo_bpm: tempo ? tempo.bpm : null,
        tempo_confidence: estimate ? estimate.confidence : 0,
        beat_count: capped.total,
        median_beat_interval: gaps.length ? round(gaps[Math.floor(gaps.length / 2)]) : null,
        truncated: capped.truncated,
        beat_times: capped.items.map((o) => round(o.time + sc.start)),
        ...(args.include_strengths ? { beat_strengths: capped.items.map((o) => o.strength) } : {}),
      };
    },
  }),

  tool({
    name: "get_audio_waveform_of_file",
    group: "analysis",
    title: "Get the audio waveform of a file",
    description:
      "Reduce a file's audio to a fixed number of peak values (0-1, where 1 is full scale) spread evenly over the analysed time, for drawing a waveform or reasoning about where the loud and quiet parts are. " +
      "Point i covers the file time from analyzed_start + i * seconds_per_point. Each peak is the highest absolute sample of any channel (up to 8) in that slice. Also returns max_peak and max_peak_db. " +
      "For exact silent ranges use detect_silence_in_file; for beats use detect_beats_in_file." +
      FFMPEG_NOTE,
    input: {
      path: pathArg,
      points: z.number().int().min(2).max(4000).optional().describe("How many values to return, 2-4000. Default 200."),
      include_rms: z.boolean().optional().describe("Also return `rms`: the average (RMS) level 0-1 of each slice, which follows perceived loudness better than peaks. Default false."),
      ...audioStreamArg,
      ...rangeArgs,
      timeout_seconds: timeoutArg(600),
    },
    annotations: { readOnly: true },
    handler: async (args) => {
      const sc = await openScope(args, "audio");
      const points = args.points ?? 200;
      const SAMPLE_RATE = 16000;
      const channels = Math.min(8, Math.max(1, audioStreams(sc.info)[args.audio_stream ?? 0]?.channels ?? 2));
      const hop = Math.min(160, Math.max(1, Math.floor((sc.span * SAMPLE_RATE) / (points * 4))));
      const env = await decodeEnvelope(sc.file, { seek: sc.seek, map: sc.audioMap, sampleRate: SAMPLE_RATE, channels, hopFrames: hop, timeoutMs: ms(args.timeout_seconds, 600) });
      if (!env.peaks.length) fail("No audio could be decoded from this file.", "FFMPEG_FAILED");
      const peaks = resamplePeaks(env.peaks, points);
      const maxPeak = peaks.reduce((m, v) => Math.max(m, v), 0);
      const result: Record<string, unknown> = {
        ...scopeReport(sc),
        points,
        seconds_per_point: round(sc.span / points, 5),
        channels_analyzed: channels,
        max_peak: round(maxPeak, 3),
        max_peak_db: maxPeak > 0 ? round(20 * Math.log10(maxPeak), 1) : null,
        peaks: peaks.map((v) => round(v, 3)),
      };
      if (args.include_rms) {
        // Mean square per bucket, from the per-hop RMS values.
        const n = env.rms.length;
        const rms: number[] = [];
        for (let p = 0; p < points; p++) {
          const from = Math.floor((p * n) / points);
          const to = Math.min(n, Math.max(from + 1, Math.floor(((p + 1) * n) / points)));
          let sum = 0;
          for (let i = from; i < to; i++) sum += env.rms[i] * env.rms[i];
          rms.push(round(Math.sqrt(sum / Math.max(1, to - from)), 3));
        }
        result.rms = rms;
      }
      return result;
    },
  }),

  tool({
    name: "find_audio_sync_offset_between_files",
    group: "analysis",
    title: "Find the sync offset between two recordings",
    description:
      "Find how far apart two recordings of the same event are in time by comparing their audio (cross-correlation of the loudness envelopes): camera sound against an external recorder, or two cameras. " +
      "Returns offset_seconds: the time in the reference file at which the other file starts. Positive: the other recording started later, so place its clip offset_seconds after the start of the reference clip; negative: it started earlier. " +
      "confidence (0-1) is the correlation at that offset and runner_up the best score more than 0.5 s away; reliable is true when confidence >= 0.3 and beats runner_up by at least 0.05. Precision is about 0.01 s. " +
      "Fails with FFMPEG_FAILED when either file has no level changes to compare (silence, constant tone)." +
      FFMPEG_NOTE,
    input: {
      reference_path: z.string().min(1).describe("Absolute path of the reference recording (for example the camera file)."),
      path: z.string().min(1).describe("Absolute path of the other recording to align to the reference (for example the external audio)."),
      max_offset: z.number().min(0.1).max(3600).optional().describe("Largest offset to consider in either direction, in seconds. Default 60."),
      analyze_seconds: z.number().min(1).max(7200).optional().describe("How much of each file to compare, from its start, in seconds. Must be longer than the expected offset. Default 600."),
      reference_audio_stream: z.number().int().min(0).optional().describe("Audio stream of the reference file to use, 0-based among its audio streams. Default 0."),
      ...audioStreamArg,
      timeout_seconds: timeoutArg(600),
    },
    annotations: { readOnly: true },
    handler: async (args) => {
      const ref = await openScope({ path: args.reference_path, audio_stream: args.reference_audio_stream }, "audio");
      const other = await openScope({ path: args.path, audio_stream: args.audio_stream }, "audio");
      const SAMPLE_RATE = 8000;
      const HOP = 80; // 10 ms
      const hopSeconds = HOP / SAMPLE_RATE;
      const maxSeconds = args.analyze_seconds ?? 600;
      const timeoutMs = ms(args.timeout_seconds, 600);
      const [a, b] = await Promise.all([
        decodeEnvelope(ref.file, { map: ref.audioMap, sampleRate: SAMPLE_RATE, channels: 1, hopFrames: HOP, timeoutMs, maxSeconds }),
        decodeEnvelope(other.file, { map: other.audioMap, sampleRate: SAMPLE_RATE, channels: 1, hopFrames: HOP, timeoutMs, maxSeconds }),
      ]);
      const match = findEnvelopeOffset(levelDb(a.rms), levelDb(b.rms), hopSeconds, args.max_offset ?? 60);
      if (!match) fail("The two files cannot be aligned: at least one of them has no level changes to compare (silence or a constant tone).", "FFMPEG_FAILED");
      return {
        offset_seconds: match.offset,
        confidence: Math.max(0, match.score),
        runner_up: Math.max(0, match.runner_up_score),
        reliable: match.score >= 0.3 && match.score - match.runner_up_score >= 0.05,
        reference_duration: ref.info.duration,
        duration: other.info.duration,
        compared_seconds: round(Math.min(a.rms.length, b.rms.length) * hopSeconds, 2),
      };
    },
  }),

  tool({
    name: "extract_frame_from_file",
    group: "analysis",
    title: "Extract a frame from a file",
    description:
      "Decode one frame of a video file (or load an image file) and return it as an image so you can look at it, followed by its time, size and saved_path. Optionally saves it as JPEG or PNG. " +
      "To see a frame of a sequence with its effects use capture_frame instead; for many frames of a file at once use make_contact_sheet_of_file. " +
      "You get the frame that is on screen at `time` (the result reports its exact start time); a time at or past the end returns the last frame with a note." +
      FFMPEG_NOTE,
    input: {
      path: pathArg,
      time: z.number().min(0).optional().describe("Position of the frame in file time (seconds from the start of the file). Default 0. Ignored for still images."),
      max_width: z.number().int().min(16).max(7680).optional().describe("Scale the frame down to at most this width in pixels, keeping the aspect ratio; never scaled up. Default 1280. Pass the source width for full resolution."),
      format: z.enum(["jpeg", "png"]).optional().describe("Image format when output_path is not given. Default jpeg. With output_path the extension decides."),
      quality: z.number().int().min(1).max(100).optional().describe("JPEG quality 1-100. Default 90."),
      output_path: z.string().min(1).optional().describe("Absolute path (.jpg, .jpeg or .png) to also save the frame to; missing folders are created. Omit to only look at it."),
      overwrite: overwriteArg,
      timeout_seconds: timeoutArg(120),
    },
    annotations: { readOnly: false },
    handler: async (args) => {
      await ensureFfmpeg();
      const file = requireFile(args.path);
      const info = await probeFile(file);
      const video = firstVideo(info);
      if (!video) fail(`The file has no video stream: ${file}`, "NO_VIDEO");
      const still = info.is_still_image;
      const time = still ? 0 : (args.time ?? 0);
      const target = args.output_path ? prepareOutput(args.output_path, { overwrite: args.overwrite, inputs: [file], extensions: ["jpg", "jpeg", "png"] }) : null;
      const png = target ? extOf(target.finalPath) === "png" : args.format === "png";
      const timeoutMs = ms(args.timeout_seconds, 120);
      const tail = ["-map", "0:V:0", "-vf", `scale='min(${args.max_width ?? 1280},iw)':-2`, ...(png ? [] : ["-q:v", jpegQ(args.quality)]), "-update", "1", "-y"];
      const produced = (p: string): boolean => {
        try {
          return fs.statSync(p).size > 0;
        } catch {
          return false;
        }
      };
      // ffmpeg seeks to the first frame at or after the given time. To get the frame that is on
      // screen at `time`, aim a quarter of a frame before the start of that frame.
      const fps = video.fps && video.fps > 0 ? video.fps : null;
      const frameIndex = fps ? Math.floor(time * fps + 1e-4) : null;
      const frameTime = fps && frameIndex !== null ? frameIndex / fps : time;
      const seekTime = fps && frameIndex !== null ? Math.max(0, (frameIndex - 0.25) / fps) : time;
      let pastEnd = false;
      const grab = async (outFile: string) => {
        const pastDuration = !still && info.duration !== null && time >= info.duration;
        const nearEnd = !still && info.duration !== null && time >= info.duration - 1;
        if (!pastDuration) {
          try {
            await runFfmpeg([...(seekTime > 0 ? ["-ss", String(round(seekTime, 6))] : []), "-i", file, "-frames:v", "1", ...tail, outFile], { timeoutMs });
          } catch (err) {
            // Seeking past the last frame makes ffmpeg fail with nothing to encode; the fallback below handles it.
            if (!nearEnd || (err as { code?: string })?.code !== "FFMPEG_FAILED") throw err;
          }
        }
        if (!produced(outFile)) {
          if (still || !nearEnd) fail(`No frame could be decoded at ${time} s.`, "FFMPEG_FAILED");
          // Past the last frame: keep overwriting the output with the frames of the last second, which leaves the last one.
          pastEnd = true;
          await runFfmpeg(["-sseof", "-1", "-i", file, ...tail, outFile], { timeoutMs });
          if (!produced(outFile)) fail(`No frame could be decoded at ${time} s.`, "FFMPEG_FAILED");
        }
      };
      const finish = async (outFile: string, saved: string | null) => {
        const out = firstVideo(await probeFile(outFile));
        return imageResult(outFile, {
          time: pastEnd ? null : round(frameTime),
          ...(pastEnd ? { note: `No frame starts at or after ${time} s (duration ${info.duration} s); this is the last frame of the file.` } : {}),
          width: out?.width,
          height: out?.height,
          source_width: displaySize(video).width,
          source_height: displaySize(video).height,
          saved_path: saved,
        });
      };
      if (target) {
        await writeOutput(target, grab);
        return finish(target.finalPath, target.finalPath);
      }
      return withTempDir(async (dir) => {
        const outFile = path.join(dir, png ? "frame.png" : "frame.jpg");
        await grab(outFile);
        return finish(outFile, null);
      });
    },
  }),

  tool({
    name: "make_contact_sheet_of_file",
    group: "analysis",
    title: "Make a contact sheet of a file",
    description:
      "Build one image with a grid of frames taken at even intervals from a video file, and return it as an image so you can see the whole clip at a glance, followed by the time of every tile. " +
      "Tiles run left to right, top to bottom; `times` lists their file times in seconds in that order (each tile is taken from the middle of an equal slice of the range). Saved to output_path when given. " +
      "Use it to find a moment or to review a long clip; use extract_frame_from_file for one frame at full quality." +
      FFMPEG_NOTE,
    input: {
      path: pathArg,
      frames: z.number().int().min(2).max(48).optional().describe("Number of tiles, 2-48. Default 12."),
      columns: z.number().int().min(1).max(12).optional().describe("Tiles per row, 1-12. Default: the square root of frames, rounded up (4 for 12 frames)."),
      tile_width: z.number().int().min(64).max(960).optional().describe("Width of each tile in pixels, 64-960 (rounded to even). Default 320. The height follows the aspect ratio."),
      ...rangeArgs,
      output_path: z.string().min(1).optional().describe("Absolute path (.jpg, .jpeg or .png) to save the sheet to. Omit to only look at it (returned as JPEG)."),
      overwrite: overwriteArg,
      timeout_seconds: timeoutArg(300),
    },
    annotations: { readOnly: false },
    handler: async (args) => {
      const sc = await openScope(args, "video");
      const video = firstVideo(sc.info) as StreamInfo;
      const size = displaySize(video);
      if (!size.width || !size.height) fail("ffprobe did not report the picture size of this file.", "FFMPEG_FAILED");
      const count = args.frames ?? 12;
      const columns = Math.min(count, args.columns ?? Math.ceil(Math.sqrt(count)));
      const rows = Math.ceil(count / columns);
      const tileW = Math.round((args.tile_width ?? 320) / 2) * 2;
      const tileH = Math.max(2, Math.round((tileW * size.height) / size.width / 2) * 2);
      const gap = 4;
      const times: number[] = [];
      for (let i = 0; i < count; i++) times.push(round(sc.start + (sc.span * (i + 0.5)) / count, 3));

      const inputs: string[] = [];
      const chains: string[] = [];
      const layout: string[] = [];
      times.forEach((t, i) => {
        inputs.push("-ss", String(t), "-i", sc.file);
        chains.push(`[${i}:V:0]scale=${tileW}:${tileH},setsar=1[t${i}]`);
        layout.push(`${gap + (i % columns) * (tileW + gap)}_${gap + Math.floor(i / columns) * (tileH + gap)}`);
      });
      const sheetW = gap + columns * (tileW + gap);
      const sheetH = gap + rows * (tileH + gap);
      const graph = `${chains.join(";")};${times.map((_, i) => `[t${i}]`).join("")}xstack=inputs=${count}:layout=${layout.join("|")}:fill=black,pad=${sheetW}:${sheetH}:0:0:black[sheet]`;
      const target = args.output_path ? prepareOutput(args.output_path, { overwrite: args.overwrite, inputs: [sc.file], extensions: ["jpg", "jpeg", "png"] }) : null;
      const png = target ? extOf(target.finalPath) === "png" : false;
      const make = (outFile: string) =>
        runFfmpeg([...inputs, "-filter_complex", graph, "-map", "[sheet]", "-frames:v", "1", ...(png ? [] : ["-q:v", "4"]), "-update", "1", "-y", outFile], { timeoutMs: ms(args.timeout_seconds, 300) });
      const meta = (saved: string | null) => ({ frames: count, columns, rows, tile_width: tileW, tile_height: tileH, width: sheetW, height: sheetH, times, saved_path: saved });
      if (target) {
        await writeOutput(target, make);
        return imageResult(target.finalPath, meta(target.finalPath));
      }
      return withTempDir(async (dir) => {
        const outFile = path.join(dir, "sheet.jpg");
        await make(outFile);
        return imageResult(outFile, meta(null));
      });
    },
  }),

  tool({
    name: "extract_audio_from_file",
    group: "analysis",
    title: "Extract audio to WAV",
    description:
      "Write one audio stream of a media file to an uncompressed WAV file, optionally only a time range, with a chosen sample rate, channel count and bit depth. " +
      "Use it to get the sound of a video as a separate file to import, to send to another program, or to analyse. The source is not changed. Returns the new file's output_path, duration, sample rate, channels and size, plus source_start/source_end." +
      FFMPEG_NOTE,
    input: {
      path: pathArg,
      output_path: z.string().min(1).describe("Absolute path of the WAV file to write (.wav only); missing folders are created."),
      ...audioStreamArg,
      sample_rate: z.number().int().min(8000).max(192000).optional().describe("Sample rate of the WAV in Hz, 8000-192000. Default: the source's rate."),
      channels: z.number().int().min(1).max(8).optional().describe("Channel count of the WAV, 1-8 (1 = mono mix, 2 = stereo). Default: the source's channels."),
      bit_depth: z.union([z.literal(16), z.literal(24), z.literal(32)]).optional().describe("Bits per sample: 16, 24 or 32 (integer PCM). Default 24."),
      start: z.number().min(0).optional().describe("Start of the part to extract, in file time (seconds). Default 0."),
      end: z.number().positive().optional().describe("End of the part to extract, in file time (seconds); clamped to the file's length. Default: the end of the file."),
      overwrite: overwriteArg,
      timeout_seconds: timeoutArg(900),
    },
    annotations: { readOnly: false },
    handler: async (args) => {
      const sc = await openScope(args, "audio");
      const target = prepareOutput(args.output_path, { overwrite: args.overwrite, inputs: [sc.file], extensions: ["wav"] });
      const codec = `pcm_s${args.bit_depth ?? 24}le`;
      await writeOutput(target, (temp) =>
        runFfmpeg(
          ["-loglevel", "error", ...sc.seek, "-i", sc.file, "-map", sc.audioMap, "-vn", "-c:a", codec, ...(args.sample_rate ? ["-ar", String(args.sample_rate)] : []), ...(args.channels ? ["-ac", String(args.channels)] : []), "-y", temp],
          { timeoutMs: ms(args.timeout_seconds, 900) },
        ),
      );
      return { ...(await describeOutput(target.finalPath)), source_start: round(sc.start), source_end: round(sc.end) };
    },
  }),

  tool({
    name: "trim_media_file",
    group: "analysis",
    title: "Trim a media file",
    description:
      "Write the part of a media file between start and end to a new file. mode \"copy\" (default) copies the streams without re-encoding: instant and lossless, but video can only start on a keyframe, so the result may begin slightly before `start`. " +
      "mode \"reencode\" is frame accurate and re-encodes (H.264 + AAC for .mp4/.mov/.mkv, the container's default codecs otherwise). " +
      "Returns the new file's actual duration and streams, and a note when a copy-mode duration differs from the request. This makes a new file on disk and leaves the source unchanged; to trim a clip in a sequence use trim_clip_start / trim_clip_end. Still images cannot be trimmed (BAD_ARGS)." +
      FFMPEG_NOTE,
    input: {
      path: pathArg,
      output_path: z.string().min(1).describe("Absolute path of the file to write; must differ from path. The extension chooses the container; with mode \"copy\" keep the source's extension."),
      start: z.number().min(0).optional().describe("Start of the part to keep, in file time (seconds). Default 0."),
      end: z.number().positive().optional().describe("End of the part to keep, in file time (seconds); clamped to the file's length. Default: the end of the file."),
      mode: z.enum(["copy", "reencode"]).optional().describe('"copy" = no re-encoding, cuts on keyframes (default). "reencode" = frame-accurate, slower.'),
      overwrite: overwriteArg,
      timeout_seconds: timeoutArg(1800),
    },
    annotations: { readOnly: false },
    handler: async (args) => {
      await ensureFfmpeg();
      const file = requireFile(args.path);
      const info = await probeFile(file);
      if (info.is_still_image || info.duration === null) fail("The file has no duration to trim (still image or unknown length).", "BAD_ARGS");
      const duration = info.duration as number;
      const start = args.start ?? 0;
      const end = Math.min(args.end ?? duration, duration);
      if (start >= duration) fail(`start (${start} s) is at or past the end of the file (${duration} s).`, "BAD_ARGS");
      if (end <= start) fail(`end (${args.end} s) must be greater than start (${start} s).`, "BAD_ARGS");
      const mode = args.mode ?? "copy";
      const target = prepareOutput(args.output_path, { overwrite: args.overwrite, inputs: [file] });
      const span = String(round(end - start, 6));
      const hasVideo = !!firstVideo(info);
      const codecs =
        mode === "copy"
          ? ["-map", "0:v?", "-map", "0:a?", "-c", "copy", "-avoid_negative_ts", "make_zero"]
          : VIDEO_CONTAINERS.includes(extOf(target.finalPath))
            ? ["-map", "0:V:0?", "-map", "0:a?", ...(hasVideo ? [...X264, "-crf", "18"] : []), "-c:a", "aac", "-b:a", "192k"]
            : ["-map", "0:V:0?", "-map", "0:a?"];
      await writeOutput(target, (temp) => runFfmpeg(["-loglevel", "error", "-ss", String(start), "-i", file, "-t", span, ...codecs, "-y", temp], { timeoutMs: ms(args.timeout_seconds, 1800) }));
      const out = await describeOutput(target.finalPath);
      const requested = round(end - start);
      const actual = typeof out.duration === "number" ? out.duration : null;
      return {
        ...out,
        mode,
        source_start: round(start),
        source_end: round(end),
        requested_duration: requested,
        ...(mode === "copy" && actual !== null && Math.abs(actual - requested) > 0.1 ? { note: "Stream copy cuts on keyframes, so the duration differs from the request. Use mode \"reencode\" for a frame-accurate trim." } : {}),
      };
    },
  }),

  tool({
    name: "concat_media_files",
    group: "analysis",
    title: "Join media files end to end",
    description:
      "Join two or more media files into one new file, in the order given. mode \"reencode\" (default) works for any mix of sizes, frame rates and codecs: every file is scaled and padded to one frame size and frame rate (default: those of the first file), only the first audio stream of each file is used (stereo 48 kHz), files without sound get silence, still images last 5 s each, and the result is H.264 + AAC (.mp4/.mov/.mkv) or, for audio-only inputs, the container's default codec (24-bit PCM for .wav). " +
      "mode \"copy\" joins without re-encoding and only works when all files have identical codecs, size, frame rate and audio format (for example segments from one camera). Mixing video files with audio-only files fails with BAD_ARGS. " +
      "Returns the new file's duration and streams, file_count and sum_of_source_durations. To put clips one after another in a sequence use add_clips_sequentially instead." +
      FFMPEG_NOTE,
    input: {
      paths: z.array(z.string().min(1)).min(2).max(50).describe("Absolute paths of the 2-50 files to join, in order. Either all with video or all audio-only."),
      output_path: z.string().min(1).describe("Absolute path of the file to write; must not be one of the inputs. The extension chooses the container."),
      mode: z.enum(["reencode", "copy"]).optional().describe('"reencode" = normalise and encode (default; handles mixed formats). "copy" = no re-encoding, identical formats only.'),
      width: z.number().int().min(16).max(8192).optional().describe("Frame width of the result in pixels, rounded to even (reencode mode only). Default: the first file's width."),
      height: z.number().int().min(16).max(8192).optional().describe("Frame height of the result in pixels, rounded to even (reencode mode only). Default: the first file's height."),
      fps: z.number().min(1).max(240).optional().describe("Frame rate of the result in frames per second (reencode mode only). Default: the first file's frame rate (30 when it is a still)."),
      overwrite: overwriteArg,
      timeout_seconds: timeoutArg(3600),
    },
    annotations: { readOnly: false },
    handler: async (args) => {
      await ensureFfmpeg();
      const files = args.paths.map((p, i) => requireFile(p, `paths[${i}]`));
      const infos = await Promise.all(files.map((f) => probeFile(f)));
      const target = prepareOutput(args.output_path, { overwrite: args.overwrite, inputs: files });
      const timeoutMs = ms(args.timeout_seconds, 3600);
      const mode = args.mode ?? "reencode";
      const withVideo = infos.filter((info) => !!firstVideo(info)).length;
      if (withVideo !== 0 && withVideo !== files.length) fail("Some files have video and some do not. Join either video files or audio-only files.", "BAD_ARGS");

      if (mode === "copy") {
        await withTempDir(async (dir) => {
          const list = path.join(dir, "list.txt");
          fs.writeFileSync(list, concatListFile(files), "utf8");
          await writeOutput(target, (temp) => runFfmpeg(["-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list, "-map", "0:v?", "-map", "0:a?", "-c", "copy", "-y", temp], { timeoutMs }));
        });
      } else {
        const inputs = files.flatMap((f, i) => (infos[i].is_still_image ? ["-loop", "1", "-t", "5", "-i", f] : ["-i", f]));
        const chains: string[] = [];
        const pads: string[] = [];
        const anyAudio = infos.some((info) => info.audio_stream_count > 0);
        const container = extOf(target.finalPath);
        let codecs: string[];
        if (withVideo) {
          const first = firstVideo(infos[0]) as StreamInfo;
          const base = displaySize(first);
          const width = Math.round((args.width ?? base.width) / 2) * 2;
          const height = Math.round((args.height ?? base.height) / 2) * 2;
          const fps = args.fps !== undefined ? String(args.fps) : first.frame_rate && !infos[0].is_still_image ? first.frame_rate : "30";
          infos.forEach((info, i) => {
            chains.push(`[${i}:V:0]scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p[v${i}]`);
            pads.push(`[v${i}]`);
            if (anyAudio) {
              if (info.audio_stream_count > 0) chains.push(`[${i}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`);
              else chains.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${info.is_still_image ? 5 : (info.duration ?? 1)}[a${i}]`);
              pads.push(`[a${i}]`);
            }
          });
          chains.push(`${pads.join("")}concat=n=${files.length}:v=1:a=${anyAudio ? 1 : 0}[v]${anyAudio ? "[a]" : ""}`);
          codecs = ["-map", "[v]", ...(anyAudio ? ["-map", "[a]"] : []), ...(VIDEO_CONTAINERS.includes(container) ? [...X264, "-crf", "18", ...(anyAudio ? ["-c:a", "aac", "-b:a", "192k"] : [])] : [])];
        } else {
          infos.forEach((info, i) => {
            if (!info.audio_stream_count) fail(`${files[i]} has neither video nor audio.`, "BAD_ARGS");
            chains.push(`[${i}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`);
            pads.push(`[a${i}]`);
          });
          chains.push(`${pads.join("")}concat=n=${files.length}:v=0:a=1[a]`);
          codecs = ["-map", "[a]", ...(container === "wav" ? ["-c:a", "pcm_s24le"] : [])];
        }
        await writeOutput(target, (temp) => runFfmpeg(["-loglevel", "error", ...inputs, "-filter_complex", chains.join(";"), ...codecs, "-y", temp], { timeoutMs }));
      }
      const sourceDuration = infos.reduce((s, info) => s + (info.is_still_image ? 5 : (info.duration ?? 0)), 0);
      return { ...(await describeOutput(target.finalPath)), mode, file_count: files.length, sum_of_source_durations: round(sourceDuration) };
    },
  }),

  tool({
    name: "create_proxy_file",
    group: "analysis",
    title: "Create a proxy file",
    description:
      "Encode a small H.264 + AAC copy of a video file for smooth editing of heavy footage (4K, long-GOP, RAW transcodes): same duration, frame rate, audio streams and start timecode, lower resolution. Never upscales. " +
      "Attach the result to the project item with attach_proxy. Returns the proxy's size, frame size and duration, the source's, and size_percent_of_source." +
      FFMPEG_NOTE,
    input: {
      path: pathArg,
      output_path: z.string().min(1).describe("Absolute path of the proxy to write (.mp4 or .mov); missing folders are created. A common convention is a Proxies folder next to the source and a _Proxy suffix."),
      height: z.number().int().min(120).max(2160).optional().describe("Proxy frame height in pixels, 120-2160; the width follows the aspect ratio. Default 540. Sources that are already smaller keep their size."),
      quality: z.number().int().min(0).max(51).optional().describe("x264 CRF, 0-51: lower is better and bigger, 18 near-lossless, 28 small. Default 23."),
      overwrite: overwriteArg,
      timeout_seconds: timeoutArg(3600),
    },
    annotations: { readOnly: false },
    handler: async (args) => {
      const sc = await openScope({ path: args.path }, "video");
      const video = firstVideo(sc.info) as StreamInfo;
      const size = displaySize(video);
      if (!size.width || !size.height) fail("ffprobe did not report the picture size of this file.", "FFMPEG_FAILED");
      const target = prepareOutput(args.output_path, { overwrite: args.overwrite, inputs: [sc.file], extensions: ["mp4", "mov"] });
      const height = Math.max(2, Math.floor(Math.min(args.height ?? 540, size.height) / 2) * 2);
      const width = Math.max(2, Math.round((size.width * height) / size.height / 2) * 2);
      const gop = String(Math.max(1, Math.round((video.fps ?? 30) / 2)));
      await writeOutput(target, (temp) =>
        runFfmpeg(
          [
            "-loglevel", "error", "-i", sc.file, "-map", "0:V:0", "-map", "0:a?", "-map_metadata", "0",
            "-vf", `scale=${width}:${height},setsar=1`, ...X264, "-crf", String(args.quality ?? 23), "-g", gop,
            "-c:a", "aac", "-b:a", "128k", ...(sc.info.timecode ? ["-timecode", sc.info.timecode] : []), "-movflags", "+faststart", "-y", temp,
          ],
          { timeoutMs: ms(args.timeout_seconds, 3600) },
        ),
      );
      const out = await describeOutput(target.finalPath);
      return {
        ...out,
        source: { path: sc.file, width: size.width, height: size.height, fps: video.fps, duration: sc.info.duration, size_bytes: sc.info.size_bytes, audio_stream_count: sc.info.audio_stream_count },
        size_percent_of_source: sc.info.size_bytes ? round(((out.size_bytes as number) / sc.info.size_bytes) * 100, 1) : null,
      };
    },
  }),

  tool({
    name: "normalize_audio_file",
    group: "analysis",
    title: "Normalize loudness to a new file",
    description:
      "Write a copy of a file's audio with its loudness brought to a target in LUFS (EBU R128, ffmpeg loudnorm, two passes: measure, then correct with a true-peak limit). " +
      "The whole file is processed (no time range) and only the chosen audio stream is written. The source is not changed. Output .wav (24-bit PCM) or another audio extension; with a .mp4/.mov/.mkv output the video stream is copied and the audio is AAC. " +
      "Returns before and after loudness (after is measured on the new file), gain_db and method (linear, or dynamic when loudnorm had to compress). To change loudness without a new file, measure with measure_loudness_of_file and use adjust_clip_volume." +
      FFMPEG_NOTE,
    input: {
      path: pathArg,
      output_path: z.string().min(1).describe("Absolute path of the file to write, e.g. .wav; must differ from path. The extension chooses the format."),
      target_lufs: z.number().min(-70).max(-5).optional().describe("Integrated loudness target in LUFS, -70 to -5. Default -16 (podcasts, online video). -14 streaming music, -23 EBU broadcast."),
      true_peak_db: z.number().min(-9).max(0).optional().describe("Highest true peak allowed, in dBTP, -9 to 0. Default -1.5."),
      loudness_range: z.number().min(1).max(50).optional().describe("Loudness range target in LU, 1-50 (how much dynamics to keep when compression is needed). Default 11."),
      ...audioStreamArg,
      overwrite: overwriteArg,
      timeout_seconds: timeoutArg(1800),
    },
    annotations: { readOnly: false },
    handler: async (args) => {
      const sc = await openScope({ path: args.path, audio_stream: args.audio_stream }, "audio");
      const target = prepareOutput(args.output_path, { overwrite: args.overwrite, inputs: [sc.file] });
      const timeoutMs = ms(args.timeout_seconds, 1800);
      const goal = `I=${args.target_lufs ?? -16}:TP=${args.true_peak_db ?? -1.5}:LRA=${args.loudness_range ?? 11}`;
      const first = await runFfmpeg(["-i", sc.file, "-map", sc.audioMap, "-af", `loudnorm=${goal}:print_format=json`, "-f", "null", "-"], { timeoutMs });
      const measured = parseLoudnormJson(first.stderr);
      if (!measured || measured.input_i === null || measured.input_tp === null || measured.input_lra === null || measured.input_thresh === null) {
        fail("The audio could not be measured (it may be silent), so it cannot be normalized.", "FFMPEG_FAILED");
      }
      const filter = `loudnorm=${goal}:measured_I=${measured.input_i}:measured_TP=${measured.input_tp}:measured_LRA=${measured.input_lra}:measured_thresh=${measured.input_thresh}:offset=${measured.target_offset ?? 0}:linear=true:print_format=json`;
      const source = audioStreams(sc.info)[args.audio_stream ?? 0];
      const rate = String(source?.sample_rate && source.sample_rate >= 8000 ? source.sample_rate : 48000);
      const container = extOf(target.finalPath);
      const keepVideo = VIDEO_CONTAINERS.includes(container) && !!firstVideo(sc.info) && !sc.info.is_still_image;
      const codecs = keepVideo ? ["-map", "0:V:0", "-map", sc.audioMap, "-c:v", "copy", "-c:a", "aac", "-b:a", "256k"] : ["-map", sc.audioMap, "-vn", ...(container === "wav" ? ["-c:a", "pcm_s24le"] : [])];
      let second = "";
      await writeOutput(target, async (temp) => {
        second = (await runFfmpeg(["-i", sc.file, ...codecs, "-af", filter, "-ar", rate, "-y", temp], { timeoutMs })).stderr;
      });
      const applied = parseLoudnormJson(second);
      const after = await measureLoudness(target.finalPath, [], "0:a:0", timeoutMs);
      return {
        ...(await describeOutput(target.finalPath)),
        target_lufs: args.target_lufs ?? -16,
        before: { integrated_lufs: measured.input_i, true_peak_dbtp: measured.input_tp, loudness_range_lu: measured.input_lra },
        after: { integrated_lufs: after.integrated_lufs, true_peak_dbtp: after.true_peak_dbtp, loudness_range_lu: after.loudness_range_lu },
        gain_db: after.integrated_lufs !== null ? round(after.integrated_lufs - measured.input_i, 2) : null,
        method: applied?.normalization_type ?? null,
      };
    },
  }),

  tool({
    name: "convert_image_file",
    group: "analysis",
    title: "Convert or resize an image file",
    description:
      "Write an image file in another format and/or size: PNG, JPEG, TIFF, BMP, WebP or TGA, chosen by the extension of output_path. " +
      "Give width or height to resize keeping the aspect ratio, or both together with `fit`. Use it to make an oversized still lighter before importing, or to convert a format Premiere does not read. " +
      "Returns the new file's format, width, height and size, and the source's size. Given a video file it converts the first frame (extract_frame_from_file picks any frame)." +
      FFMPEG_NOTE,
    input: {
      path: z.string().min(1).describe("Absolute path of the source image."),
      output_path: z.string().min(1).describe("Absolute path of the image to write (must differ from path): .png, .jpg, .jpeg, .tif, .tiff, .bmp, .webp or .tga."),
      width: z.number().int().min(1).max(16384).optional().describe("Target width in pixels. Alone: the height follows the aspect ratio. Omit both width and height to keep the size."),
      height: z.number().int().min(1).max(16384).optional().describe("Target height in pixels. Alone: the width follows the aspect ratio. Omit both width and height to keep the size."),
      fit: z
        .enum(["contain", "cover", "stretch"])
        .optional()
        .describe('Only when both width and height are given. "contain" (default): fit inside the box, aspect kept, result may be smaller in one direction. "cover": fill the box and crop the excess. "stretch": exactly width x height, aspect ignored.'),
      quality: z.number().int().min(1).max(100).optional().describe("Quality 1-100 for JPEG and WebP. Default 90."),
      overwrite: overwriteArg,
      timeout_seconds: timeoutArg(120),
    },
    annotations: { readOnly: false },
    handler: async (args) => {
      await ensureFfmpeg();
      const file = requireFile(args.path);
      const info = await probeFile(file);
      const video = firstVideo(info);
      if (!video) fail(`The file has no picture: ${file}`, "NO_VIDEO");
      const target = prepareOutput(args.output_path, { overwrite: args.overwrite, inputs: [file], extensions: IMAGE_OUTPUTS });
      const ext = extOf(target.finalPath);
      const { width: w, height: h } = args;
      const fit = args.fit ?? "contain";
      let filter = "";
      if (w && h) filter = fit === "stretch" ? `scale=${w}:${h}` : fit === "cover" ? `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}` : `scale=${w}:${h}:force_original_aspect_ratio=decrease`;
      else if (w) filter = `scale=${w}:-1`;
      else if (h) filter = `scale=-1:${h}`;
      const quality = ext === "jpg" || ext === "jpeg" ? ["-q:v", jpegQ(args.quality)] : ext === "webp" ? ["-quality", String(args.quality ?? 90)] : [];
      await writeOutput(target, (temp) =>
        runFfmpeg(["-loglevel", "error", "-i", file, "-map", "0:V:0", "-frames:v", "1", ...(filter ? ["-vf", `${filter},setsar=1`] : []), ...quality, "-update", "1", "-y", temp], { timeoutMs: ms(args.timeout_seconds, 120) }),
      );
      const out = firstVideo(await probeFile(target.finalPath));
      return {
        output_path: target.finalPath,
        format: ext === "jpg" ? "jpeg" : ext === "tif" ? "tiff" : ext,
        width: out?.width,
        height: out?.height,
        size_bytes: fs.statSync(target.finalPath).size,
        source: { width: displaySize(video).width, height: displaySize(video).height, size_bytes: info.size_bytes },
      };
    },
  }),

  tool({
    name: "generate_color_matte_file",
    group: "analysis",
    title: "Generate a colour matte file",
    description:
      "Create a solid-colour media file to import: a still image (.png, .jpg, .tif) or a video of a given length (.mp4, .mov), chosen by the extension of output_path. " +
      "Use it for backgrounds, slugs and placeholders when a file is needed. The video has no audio stream. Returns the new file's size, frame size, color and, for video, duration and fps." +
      FFMPEG_NOTE,
    input: {
      output_path: z.string().min(1).describe("Absolute path of the file to write: .png, .jpg, .jpeg, .tif, .tiff or .bmp for a still; .mp4 or .mov for a video."),
      color: z
        .union([z.string(), z.array(z.number().min(0).max(255)).length(3)])
        .optional()
        .describe('Colour as "#rrggbb" (also "#rgb") or [r, g, b] with 0-255 each. Default "#000000" (black).'),
      width: z.number().int().min(2).max(8192).optional().describe("Frame width in pixels (even for video). Default 1920."),
      height: z.number().int().min(2).max(8192).optional().describe("Frame height in pixels (even for video). Default 1080."),
      duration: z.number().min(0.1).max(3600).optional().describe("Length of the video in seconds (video outputs only). Default 5."),
      fps: z.number().min(1).max(120).optional().describe("Frame rate of the video in frames per second (video outputs only). Default 30."),
      overwrite: overwriteArg,
      timeout_seconds: timeoutArg(300),
    },
    annotations: { readOnly: false },
    handler: async (args) => {
      await ensureFfmpeg();
      const color = parseColor(args.color ?? "#000000");
      if (!color) fail('color must be "#rrggbb" or [r, g, b] with values 0-255.', "BAD_ARGS");
      const target = prepareOutput(args.output_path, { overwrite: args.overwrite, extensions: ["png", "jpg", "jpeg", "tif", "tiff", "bmp", "mp4", "mov"] });
      const isVideo = ["mp4", "mov"].includes(extOf(target.finalPath));
      const width = args.width ?? 1920;
      const height = args.height ?? 1080;
      if (isVideo && (width % 2 || height % 2)) fail("width and height must be even numbers for a video matte.", "BAD_ARGS");
      const timeoutMs = ms(args.timeout_seconds, 300);
      await writeOutput(target, (temp) =>
        isVideo
          ? runFfmpeg(["-loglevel", "error", "-f", "lavfi", "-i", `color=c=${color}:s=${width}x${height}:r=${args.fps ?? 30}:d=${args.duration ?? 5}`, ...X264, "-crf", "18", "-y", temp], { timeoutMs })
          : runFfmpeg(["-loglevel", "error", "-f", "lavfi", "-i", `color=c=${color}:s=${width}x${height}`, "-frames:v", "1", "-update", "1", "-y", temp], { timeoutMs }),
      );
      return { ...(await describeOutput(target.finalPath)), color: "#" + color.slice(2).toLowerCase(), kind: isVideo ? "video" : "image" };
    },
  }),

  tool({
    name: "generate_test_pattern_file",
    group: "analysis",
    title: "Generate a test pattern file",
    description:
      "Create a video file with a test pattern and, unless turned off, a reference tone: SMPTE HD colour bars, or ffmpeg's test charts with moving elements and a counter. " +
      "Use it for leader bars and tone, for calibration, or as placeholder media with visible motion. Output is H.264 (+ AAC stereo tone) in .mp4 or .mov. Returns the new file's duration, frame size, fps, pattern and tone. Use generate_tone_file for tone alone." +
      FFMPEG_NOTE,
    input: {
      output_path: z.string().min(1).describe("Absolute path of the video to write (.mp4 or .mov)."),
      pattern: z
        .enum(["bars", "testsrc", "testsrc2"])
        .optional()
        .describe('"bars" = static SMPTE HD colour bars (default). "testsrc" = classic test chart with a seconds counter. "testsrc2" = chart with moving elements and a frame counter.'),
      duration: z.number().min(0.1).max(3600).optional().describe("Length in seconds. Default 10."),
      width: z.number().int().min(16).max(8192).optional().describe("Frame width in pixels (even). Default 1920."),
      height: z.number().int().min(16).max(8192).optional().describe("Frame height in pixels (even). Default 1080."),
      fps: z.number().min(1).max(120).optional().describe("Frame rate in frames per second. Default 30."),
      tone: z.boolean().optional().describe("Include a sine tone on a stereo audio track. Default true. false writes a video without an audio stream."),
      tone_frequency: z.number().min(20).max(20000).optional().describe("Tone frequency in Hz. Default 1000."),
      tone_level_db: z.number().min(-60).max(0).optional().describe("Tone peak level in dBFS. Default -18 (EBU reference; SMPTE uses -20)."),
      overwrite: overwriteArg,
      timeout_seconds: timeoutArg(600),
    },
    annotations: { readOnly: false },
    handler: async (args) => {
      await ensureFfmpeg();
      const target = prepareOutput(args.output_path, { overwrite: args.overwrite, extensions: ["mp4", "mov"] });
      const width = args.width ?? 1920;
      const height = args.height ?? 1080;
      if (width % 2 || height % 2) fail("width and height must be even numbers.", "BAD_ARGS");
      const duration = args.duration ?? 10;
      const pattern = args.pattern ?? "bars";
      const source = `${pattern === "bars" ? "smptehdbars" : pattern}=size=${width}x${height}:rate=${args.fps ?? 30}:duration=${duration}`;
      const withTone = args.tone !== false;
      const level = args.tone_level_db ?? -18;
      // The sine source peaks at 1/8 of full scale (-18.06 dBFS).
      const gain = round(level + 20 * Math.log10(8), 3);
      const audio = withTone ? ["-f", "lavfi", "-i", `sine=frequency=${args.tone_frequency ?? 1000}:sample_rate=48000:duration=${duration}`] : [];
      // pan copies the mono tone to both channels at full level (-ac 2 would lower it by 3 dB).
      const audioOut = withTone ? ["-af", `volume=${gain}dB,pan=stereo|c0=c0|c1=c0`, "-c:a", "aac", "-b:a", "192k", "-shortest"] : ["-an"];
      await writeOutput(target, (temp) => runFfmpeg(["-loglevel", "error", "-f", "lavfi", "-i", source, ...audio, ...X264, "-crf", "18", ...audioOut, "-y", temp], { timeoutMs: ms(args.timeout_seconds, 600) }));
      return { ...(await describeOutput(target.finalPath)), pattern, tone: withTone ? { frequency: args.tone_frequency ?? 1000, level_db: level } : null };
    },
  }),

  tool({
    name: "generate_tone_file",
    group: "analysis",
    title: "Generate a tone file",
    description:
      "Create a 24-bit WAV file with a sine tone of a given frequency, length and peak level: reference tone for leaders, a bleep to cover a word, or test audio. " +
      "Returns the new file's duration, sample rate, channels, frequency and level_db." +
      FFMPEG_NOTE,
    input: {
      output_path: z.string().min(1).describe("Absolute path of the WAV file to write (.wav only)."),
      frequency: z.number().min(20).max(20000).optional().describe("Tone frequency in Hz. Default 1000."),
      duration: z.number().min(0.01).max(3600).optional().describe("Length in seconds. Default 5."),
      level_db: z.number().min(-90).max(0).optional().describe("Peak level in dBFS. Default -18."),
      sample_rate: z.number().int().min(8000).max(192000).optional().describe("Sample rate in Hz. Default 48000."),
      channels: z.union([z.literal(1), z.literal(2)]).optional().describe("1 = mono, 2 = stereo (same tone on both). Default 2."),
      overwrite: overwriteArg,
      timeout_seconds: timeoutArg(300),
    },
    annotations: { readOnly: false },
    handler: async (args) => {
      await ensureFfmpeg();
      const target = prepareOutput(args.output_path, { overwrite: args.overwrite, extensions: ["wav"] });
      const level = args.level_db ?? -18;
      const gain = round(level + 20 * Math.log10(8), 3);
      const frequency = args.frequency ?? 1000;
      const source = `sine=frequency=${frequency}:sample_rate=${args.sample_rate ?? 48000}:duration=${args.duration ?? 5}`;
      // pan copies the mono tone to both channels at full level (-ac 2 would lower it by 3 dB).
      const filter = `volume=${gain}dB${(args.channels ?? 2) === 2 ? ",pan=stereo|c0=c0|c1=c0" : ""}`;
      await writeOutput(target, (temp) => runFfmpeg(["-loglevel", "error", "-f", "lavfi", "-i", source, "-af", filter, "-c:a", "pcm_s24le", "-y", temp], { timeoutMs: ms(args.timeout_seconds, 300) }));
      return { ...(await describeOutput(target.finalPath)), frequency, level_db: level };
    },
  }),

  tool({
    name: "generate_silence_file",
    group: "analysis",
    title: "Generate a silence file",
    description:
      "Create a 16-bit WAV file of digital silence of a given length: room for a gap, a spacer between audio clips, or a placeholder track. Returns the new file's duration, sample rate and channels. To leave a gap in a sequence use insert_gap instead." +
      FFMPEG_NOTE,
    input: {
      output_path: z.string().min(1).describe("Absolute path of the WAV file to write (.wav only)."),
      duration: z.number().min(0.01).max(36000).optional().describe("Length in seconds. Default 5."),
      sample_rate: z.number().int().min(8000).max(192000).optional().describe("Sample rate in Hz. Default 48000."),
      channels: z.union([z.literal(1), z.literal(2)]).optional().describe("1 = mono, 2 = stereo. Default 2."),
      overwrite: overwriteArg,
      timeout_seconds: timeoutArg(300),
    },
    annotations: { readOnly: false },
    handler: async (args) => {
      await ensureFfmpeg();
      const target = prepareOutput(args.output_path, { overwrite: args.overwrite, extensions: ["wav"] });
      const source = `anullsrc=r=${args.sample_rate ?? 48000}:cl=${(args.channels ?? 2) === 1 ? "mono" : "stereo"}`;
      await writeOutput(target, (temp) => runFfmpeg(["-loglevel", "error", "-f", "lavfi", "-i", source, "-t", String(args.duration ?? 5), "-c:a", "pcm_s16le", "-y", temp], { timeoutMs: ms(args.timeout_seconds, 300) }));
      return describeOutput(target.finalPath);
    },
  }),

  tool({
    name: "compute_file_checksum",
    group: "analysis",
    title: "Compute a file checksum",
    description:
      "Compute the MD5 or SHA-256 checksum of a file's bytes, with its size. Two files with the same checksum have identical content whatever their names, so use it to confirm a copy or to compare two candidates. " +
      "Returns path, algorithm, checksum (hex), size_bytes and elapsed_ms. To search a whole folder for duplicates use find_duplicate_media_files." +
      FILES_NOTE,
    input: {
      path: z.string().min(1).describe("Absolute path of the file."),
      algorithm: z.enum(["sha256", "md5"]).optional().describe('"sha256" (default) or "md5" (faster, fine for spotting duplicates).'),
    },
    annotations: { readOnly: true },
    handler: async (args) => {
      const file = requireFile(args.path);
      const algorithm = args.algorithm ?? "sha256";
      const started = Date.now();
      const checksum = await hashFile(file, algorithm);
      return { path: file, algorithm, checksum, size_bytes: fs.statSync(file).size, elapsed_ms: Date.now() - started };
    },
  }),

  tool({
    name: "list_media_files_in_folder",
    group: "analysis",
    title: "List media files in a folder",
    description:
      "List the video, audio and image files in a folder on disk with their sizes in bytes, kind and modification time, optionally including subfolders. " +
      "Use it to see what is available to import (import_files), or to pick files for the other *_file tools. Kind is decided by extension. Hidden files and folders and symbolic links are skipped; a scan stops after 200000 entries (truncated=true). Returns counts and total size per kind and the files sorted by path." +
      FILES_NOTE,
    input: {
      folder: z.string().min(1).describe("Absolute path of the folder."),
      recursive: z.boolean().optional().describe("Also list files in subfolders. Default false."),
      ...folderFilterArgs,
      max_results: maxResultsArg("files", 500),
    },
    annotations: { readOnly: true },
    handler: async (args) => {
      const folder = requireFolder(args.folder);
      const found = await findFiles(folder, !!args.recursive, fileFilter(args.extensions, args.kinds));
      const byKind: Record<string, { count: number; size_bytes: number }> = {};
      let total = 0;
      for (const f of found.files) {
        const k = f.kind ?? "other";
        byKind[k] = byKind[k] || { count: 0, size_bytes: 0 };
        byKind[k].count++;
        byKind[k].size_bytes += f.size_bytes;
        total += f.size_bytes;
      }
      const capped = capList(found.files, args.max_results ?? 500);
      return {
        folder,
        recursive: !!args.recursive,
        file_count: capped.total,
        total_size_bytes: total,
        by_kind: byKind,
        truncated: capped.truncated || found.stopped_early,
        ...(found.unreadable_folders ? { unreadable_folders: found.unreadable_folders } : {}),
        files: capped.items.map((f) => ({ path: f.path, name: path.basename(f.path), kind: f.kind ?? "other", size_bytes: f.size_bytes, modified: f.modified })),
      };
    },
  }),

  tool({
    name: "find_duplicate_media_files",
    group: "analysis",
    title: "Find duplicate media files",
    description:
      "Find files with identical content in a folder (and, by default, its subfolders), whatever their names: files of equal size are compared by MD5 checksum. " +
      "Returns groups of identical files (largest waste first) with the size of one copy and wasted_bytes, the bytes that deleting the extra copies would free. It only reports; nothing is deleted. Reading large folders can take a while." +
      FILES_NOTE,
    input: {
      folder: z.string().min(1).describe("Absolute path of the folder to search."),
      recursive: z.boolean().optional().describe("Also search subfolders. Default true."),
      ...folderFilterArgs,
      min_size_bytes: z.number().int().min(0).optional().describe("Ignore files smaller than this many bytes. Default 1."),
      max_results: maxResultsArg("duplicate groups", 200),
    },
    annotations: { readOnly: true },
    handler: async (args) => {
      const folder = requireFolder(args.folder);
      const found = await findFiles(folder, args.recursive !== false, fileFilter(args.extensions, args.kinds));
      const minSize = args.min_size_bytes ?? 1;
      const bySize = new Map<number, string[]>();
      for (const f of found.files) {
        if (f.size_bytes < minSize) continue;
        bySize.set(f.size_bytes, [...(bySize.get(f.size_bytes) || []), f.path]);
      }
      const groups: Array<{ size_bytes: number; md5: string; files: string[] }> = [];
      let hashed = 0;
      for (const [size, candidates] of bySize) {
        if (candidates.length < 2) continue;
        // A cheap signature of the first megabyte rules out most same-size files before a full read.
        const byHead = new Map<string, string[]>();
        for (const p of candidates) {
          try {
            const head = await hashFile(p, "md5", 1024 * 1024);
            byHead.set(head, [...(byHead.get(head) || []), p]);
          } catch {
            // unreadable file: leave it out
          }
        }
        for (const [head, sameHead] of byHead) {
          if (sameHead.length < 2) continue;
          const byHash = new Map<string, string[]>();
          for (const p of sameHead) {
            try {
              const sum = size <= 1024 * 1024 ? head : await hashFile(p, "md5");
              hashed++;
              byHash.set(sum, [...(byHash.get(sum) || []), p]);
            } catch {
              // unreadable file: leave it out
            }
          }
          for (const [md5, same] of byHash) {
            if (same.length > 1) groups.push({ size_bytes: size, md5, files: same.sort(byPath) });
          }
        }
      }
      groups.sort((a, b) => b.size_bytes * (b.files.length - 1) - a.size_bytes * (a.files.length - 1) || byPath(a.files[0], b.files[0]));
      const capped = capList(groups, args.max_results ?? 200);
      return {
        folder,
        files_scanned: found.files.length,
        files_hashed: hashed,
        duplicate_group_count: capped.total,
        duplicate_file_count: groups.reduce((s, g) => s + g.files.length - 1, 0),
        wasted_bytes: groups.reduce((s, g) => s + g.size_bytes * (g.files.length - 1), 0),
        truncated: capped.truncated || found.stopped_early,
        groups: capped.items,
      };
    },
  }),
];
