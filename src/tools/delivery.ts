import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { imageResult, tool, type ToolContext, type ToolDef } from "../registry.js";
import { seqRef } from "../schemas.js";
import { presetRoots, probeMedia, removeQuietly, scanPresets, waitForStableFile, findFfmpeg, type PresetInfo } from "../lib/export-media.js";
import { buildYoutubeChapters, type MarkerRecord } from "../lib/markers-format.js";
import { buildSrt, parseSrt, segmentsFromMarkers } from "../lib/graphics-captions.js";
import { hashFile, runFfmpeg } from "../lib/analysis-ffmpeg.js";
import {
  DELIVERY_TARGETS,
  aspectMatches,
  checkSequence,
  deliverableName,
  evenTimes,
  findTarget,
  gridFor,
  pickPreset,
  safeFileName,
  type DeliveryTarget,
} from "../lib/delivery-targets.js";

/**
 * Group "delivery": composite workflows that turn a finished edit into hand-over files.
 * Everything here composes finished groups' host functions (export, sequences) through
 * ctx.host; there is no host file of its own. Every encode uses Premiere's synchronous,
 * dialog-free exportAsMediaDirect (no Adobe Media Encoder needed).
 */

const FRAME_TIMEOUT_MS = 30000;
const MAX_THUMBS = 12;

const fail = (message: string, code = "FAILED"): never => {
  throw Object.assign(new Error(message), { code });
};

function pickSeq(a: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (a.sequence_id !== undefined) out.sequence_id = a.sequence_id;
  if (a.sequence_name !== undefined) out.sequence_name = a.sequence_name;
  return out;
}

const targetIds = DELIVERY_TARGETS.map((t) => t.id) as [string, ...string[]];
const targetEnum = z.enum(targetIds);

// ---- presets ------------------------------------------------------------------------------------

type Preset = PresetInfo & { extension: string | null; exporter: string | null };
let presetCache: { at: number; list: Preset[] } | null = null;

async function presets(ctx: ToolContext): Promise<Preset[]> {
  if (presetCache && Date.now() - presetCache.at < 60000) return presetCache.list;
  const env = await ctx.host<{ app_path: string | null; documents: string | null }>("_export_env", {});
  const names = await ctx.host<Record<string, { name: string; ext: string | null }>>("_export_exporter_names", {}).catch(() => ({}) as Record<string, { name: string; ext: string | null }>);
  const list = scanPresets(presetRoots(env.app_path, env.documents)).map((p) => {
    const ex = names[`${p.exporter_class_id}:${p.exporter_file_type}`];
    return { ...p, exporter: ex ? ex.name : null, extension: ex && ex.ext ? String(ex.ext).replace(/^\./, "") : null };
  });
  presetCache = { at: Date.now(), list };
  return list;
}

function resolveTarget(list: Preset[], t: DeliveryTarget) {
  const hit = pickPreset(list, t.presets);
  return hit ? { preset: hit.preset, fallback: hit.candidate_index > 0 } : null;
}

function describeTarget(t: DeliveryTarget, list: Preset[]) {
  const r = resolveTarget(list, t);
  return {
    id: t.id,
    label: t.label,
    kind: t.kind,
    width: t.width,
    height: t.height,
    aspect: t.aspect ? `${t.aspect[0]}:${t.aspect[1]}` : null,
    fps_rule: t.fps_rule,
    max_duration: t.max_duration,
    codec: t.codec,
    audio: t.audio,
    frame_size_from: t.match_source ? "sequence (Match Source preset)" : "preset",
    available: !!r,
    preset_name: r ? r.preset.name : null,
    preset_path: r ? r.preset.path : null,
    preset_is_fallback: r ? r.fallback : null,
    extension: r ? r.preset.extension : null,
    wanted_presets: t.presets.map((c) => c.name),
    notes: t.notes ?? null,
  };
}

// ---- sequence facts / encoding ------------------------------------------------------------------

interface SeqInfo {
  sequence_id: string;
  name: string;
  duration: number;
  fps: number;
  width: number;
  height: number;
  markers: { marker_id: string | null; name: string; comments: string; start: number; end: number; type: string | null }[];
}

const seqInfo = (ctx: ToolContext, a: Record<string, unknown>) => ctx.host<SeqInfo>("_export_seq_info", pickSeq(a));

async function extensionFor(ctx: ToolContext, seqId: string, p: Preset): Promise<string> {
  if (p.extension) return p.extension;
  const r = await ctx.host<{ extension: string }>("get_export_file_extension", { sequence_id: seqId, preset_path: p.path });
  return r.extension;
}

async function encode(ctx: ToolContext, seqId: string, presetPath: string, output: string, end: number | undefined, timeoutSec: number) {
  removeQuietly(output);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const started = Date.now();
  const args: Record<string, unknown> = { sequence_id: seqId, output_path: output, preset_path: presetPath };
  if (end !== undefined) {
    args.start = 0;
    args.end = end;
  }
  const r = await ctx.host<any>("_export_sequence_direct", args, { timeoutMs: timeoutSec * 1000 });
  const got = await waitForStableFile([output], Math.max(5000, timeoutSec * 1000 - (Date.now() - started)), 1000, started);
  if (!got) fail(`Premiere reported "${r.result}" but no output file appeared at ${output}.`);
  return { elapsed_ms: Date.now() - started, premiere_result: r.result };
}

async function verifyOutput(file: string, t: DeliveryTarget, expectedDuration: number, fps: number) {
  const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
  const checks: { check: string; ok: boolean | null; detail: string }[] = [{ check: "file", ok: size > 0, detail: `${size} bytes` }];
  const probe = await probeMedia(file);
  if (!probe) {
    checks.push({ check: "probe", ok: null, detail: "ffprobe not available: duration and frame size not verified" });
    return { size_bytes: size, probe: null, checks };
  }
  const tol = Math.max(0.2, 2 / (fps || 30));
  if (probe.duration !== null) checks.push({ check: "duration", ok: Math.abs(probe.duration - expectedDuration) <= tol, detail: `${probe.duration} s (expected ${expectedDuration} s)` });
  if (t.kind === "audio") {
    checks.push({ check: "audio_stream", ok: !!probe.audio, detail: probe.audio ? `${probe.audio.codec} ${probe.audio.sample_rate} Hz ${probe.audio.channels} ch` : "no audio stream" });
  } else {
    const v = probe.video;
    checks.push({ check: "video_stream", ok: !!v, detail: v ? `${v.codec} ${v.width}x${v.height} ${v.fps ?? "?"} fps` : "no video stream" });
    if (v && !t.match_source && t.width && t.height) checks.push({ check: "frame_size", ok: v.width === t.width && v.height === t.height, detail: `${v.width}x${v.height} (target ${t.width}x${t.height})` });
    if (v && t.aspect) checks.push({ check: "output_aspect", ok: aspectMatches(v.width, v.height, t.aspect), detail: `${v.width}x${v.height} vs ${t.aspect[0]}:${t.aspect[1]}` });
  }
  return { size_bytes: size, probe, checks };
}

interface PlatformArgs {
  sequence_id?: string;
  sequence_name?: string;
  target: string;
  output_folder?: string;
  output_path?: string;
  reframe?: "auto" | "never";
  delete_reframed_sequence?: boolean;
  trim_to_max_duration?: boolean;
  overwrite?: boolean;
  timeout_seconds?: number;
}

async function exportForPlatform(ctx: ToolContext, a: PlatformArgs) {
  const t = findTarget(a.target) ?? fail(`Unknown target "${a.target}". Use list_delivery_targets.`, "BAD_ARGS");
  const r = resolveTarget(await presets(ctx), t);
  if (!r) fail(`Target ${t.id} is unavailable on this machine: none of its presets (${t.presets.map((c) => c.name).join(", ")}) was found.`, "NOT_FOUND");
  const preset = r!.preset;
  const src = await seqInfo(ctx, a as unknown as Record<string, unknown>);
  if (!(src.duration > 0)) fail(`Sequence "${src.name}" is empty.`, "FAILED");
  const pre = checkSequence(src, t);
  const notes: string[] = [];
  let encodeSeq = src;
  let reframed: Record<string, unknown> | null = null;
  const aspectBad = pre.some((c) => c.check === "aspect" && !c.ok);
  if (aspectBad && t.aspect && (a.reframe ?? "auto") === "auto") {
    const rf = await ctx.host<any>("auto_reframe_sequence", { sequence_id: src.sequence_id, numerator: t.aspect[0], denominator: t.aspect[1], new_name: `${src.name} - ${t.id}` }, { timeoutMs: 180000 });
    const newId = String(rf.new_sequence.sequence_id);
    // Auto Reframe analyses in the background; wait for it (bounded) so the motion keyframes are in the encode.
    let done = !!rf.analysis_done;
    const until = Date.now() + 60000;
    while (!done && Date.now() < until) {
      await new Promise((res) => setTimeout(res, 2000));
      const st = await ctx.host<any>("get_sequence_render_status", { sequence_id: newId }).catch(() => null);
      done = !!(st && st.analysis_done);
    }
    encodeSeq = await seqInfo(ctx, { sequence_id: newId });
    reframed = { sequence_id: newId, name: encodeSeq.name, width: encodeSeq.width, height: encodeSeq.height, analysis_done: done };
    if (!done) notes.push("Auto Reframe analysis had not finished after 60 s; the encode may lack some reframe keyframes.");
  } else if (aspectBad) {
    notes.push("Aspect ratio differs from the target and reframe=never: exported as is.");
  }
  let end: number | undefined;
  if (t.max_duration && encodeSeq.duration > t.max_duration) {
    if (a.trim_to_max_duration) {
      end = t.max_duration;
      notes.push(`Trimmed to the platform maximum of ${t.max_duration} s.`);
    } else notes.push(`Sequence is longer than the platform maximum (${t.max_duration} s); pass trim_to_max_duration to cut it.`);
  }
  const ext = await extensionFor(ctx, encodeSeq.sequence_id, preset);
  let output: string;
  if (a.output_path) output = /\.[A-Za-z0-9]{2,5}$/.test(a.output_path) ? a.output_path.replace(/\.[A-Za-z0-9]{2,5}$/, `.${ext}`) : `${a.output_path}.${ext}`;
  else if (a.output_folder) output = path.join(a.output_folder, deliverableName(src.name, t.id, ext));
  else output = fail("Pass output_folder (or output_path).", "BAD_ARGS");
  if (fs.existsSync(output) && !a.overwrite) fail(`Output file already exists: ${output}. Pass overwrite=true to replace it.`, "BAD_ARGS");
  const enc = await encode(ctx, encodeSeq.sequence_id, preset.path, output, end, a.timeout_seconds ?? 600);
  const expected = end ?? encodeSeq.duration;
  const ver = await verifyOutput(output, t, expected, encodeSeq.fps);
  if (reframed && a.delete_reframed_sequence) {
    await ctx.host("delete_sequence", { sequence_id: reframed.sequence_id }).catch((e) => notes.push(`Could not delete the reframed sequence: ${(e as Error).message}`));
    reframed.deleted = true;
  }
  const v = ver.probe ? ver.probe.video : null;
  if (v && t.match_source && t.width && t.height && (v.width < t.width || v.height < t.height)) {
    notes.push(`Output is ${v.width}x${v.height}, below the platform's recommended ${t.width}x${t.height}: the frame size follows the sequence${reframed ? " (Auto Reframe keeps the source height)" : ""}. Use a larger source sequence for full resolution.`);
  }
  const failed = ver.checks.filter((c) => c.ok === false).map((c) => c.check);
  return {
    target: t.id,
    output_path: output,
    size_bytes: ver.size_bytes,
    duration: ver.probe ? ver.probe.duration : null,
    video: ver.probe ? ver.probe.video : null,
    audio: ver.probe ? ver.probe.audio : null,
    preset_name: preset.name,
    preset_path: preset.path,
    preset_is_fallback: r!.fallback,
    sequence_id: src.sequence_id,
    sequence_name: src.name,
    encoded_sequence_id: encodeSeq.sequence_id,
    reframed_sequence: reframed,
    pre_checks: pre,
    output_checks: ver.checks,
    passed: failed.length === 0,
    failed_checks: failed,
    notes,
    elapsed_ms: enc.elapsed_ms,
  };
}

// ---- frames ---------------------------------------------------------------------------------------

/** Export one JPEG frame (one host call), wait for the file, and move it to `target` (.jpg). */
async function exportJpeg(ctx: ToolContext, seqId: string, time: number, target: string) {
  const base = target.replace(/\.(jpe?g)$/i, "");
  const cands = [base + ".jpg", base + ".jpeg"];
  removeQuietly(...cands);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const started = Date.now();
  const info = await ctx.host<any>("_export_frame", { sequence_id: seqId, time, format: "jpeg", base_path: base }, { timeoutMs: FRAME_TIMEOUT_MS });
  const got = await waitForStableFile(cands, FRAME_TIMEOUT_MS, 250, started);
  if (!got) fail(`Premiere did not write the frame at ${time} s (${base}.jpg).`);
  const final = base + ".jpg";
  if (path.resolve(got as string).toLowerCase() !== path.resolve(final).toLowerCase()) fs.renameSync(got as string, final);
  return { path: final, time: info.time as number, timecode: info.timecode as string, size_bytes: fs.statSync(final).size };
}

function markerRecords(info: SeqInfo): MarkerRecord[] {
  return info.markers.map((m) => ({ marker_id: m.marker_id ?? undefined, name: m.name, comment: m.comments, time: m.start, end: m.end, duration: Math.max(0, m.end - m.start), type: m.type ?? "comment" }));
}

async function contactSheet(frames: string[], out: string, tileWidth: number): Promise<string | null> {
  if (!(await findFfmpeg())) return null;
  const { cols, rows } = gridFor(frames.length);
  const tmp = fs.mkdtempSync(path.join(path.dirname(out), ".sheet-"));
  try {
    frames.forEach((f, i) => fs.copyFileSync(f, path.join(tmp, `f_${String(i).padStart(3, "0")}.jpg`)));
    removeQuietly(out);
    await runFfmpeg(["-loglevel", "error", "-y", "-start_number", "0", "-i", path.join(tmp, "f_%03d.jpg"), "-vf", `scale=${tileWidth}:-2,tile=${cols}x${rows}:padding=4:margin=4`, "-frames:v", "1", "-q:v", "3", out], { timeoutMs: 60000 });
    return fs.existsSync(out) && fs.statSync(out).size > 0 ? out : null;
  } catch {
    return null;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---- tools ----------------------------------------------------------------------------------------

const platformInput = {
  ...seqRef,
  reframe: z.enum(["auto", "never"]).optional().describe('"auto" (default): when the sequence aspect differs from the target (e.g. 16:9 for a 9:16 Reel), make an Auto Reframe copy of the sequence and export that; the source is not changed. "never": export as is.'),
  delete_reframed_sequence: z.boolean().optional().describe("Delete the auto-reframed copy after exporting. Default false (kept so it can be adjusted)."),
  trim_to_max_duration: z.boolean().optional().describe("When the sequence is longer than the platform allows, export only the first max_duration seconds. Default false (exported whole, with a note)."),
  overwrite: z.boolean().optional().describe("Replace existing output files. Default false."),
  timeout_seconds: z.number().min(10).max(3600).optional().describe("How long to wait for each encode. Default 600."),
};

export const tools: ToolDef[] = [
  tool({
    name: "list_delivery_targets",
    group: "delivery",
    title: "List delivery platform targets",
    description:
      "List the built-in delivery targets (youtube_1080p, youtube_4k, vimeo_1080p, instagram_reel_9x16, instagram_feed_4x5, tiktok_9x16, x_1080p, linkedin_1080p, facebook_1080p, podcast_audio_mp3, master_prores_or_high_bitrate, review_proxy) " +
      "with frame size, aspect, fps rule, max duration, codec and audio spec, and the real .epr preset each maps to on THIS machine (preset_name, preset_path, extension). " +
      "A target whose presets are not installed is reported available=false. Use the ids with export_for_platform / export_deliverables.",
    input: {
      available_only: z.boolean().optional().describe("Only targets whose preset was found. Default false."),
    },
    annotations: { readOnly: true },
    timeoutMs: 120000,
    handler: async (a, ctx) => {
      const list = await presets(ctx);
      let targets = DELIVERY_TARGETS.map((t) => describeTarget(t, list));
      if (a.available_only) targets = targets.filter((t) => t.available);
      return { count: targets.length, available: targets.filter((t) => t.available).length, targets };
    },
  }),
  tool({
    name: "export_for_platform",
    group: "delivery",
    title: "Export a sequence for one platform",
    description:
      "One-call platform export: checks the sequence against the target (aspect, resolution, duration, fps), auto-reframes a copy when the aspect differs (reframe=\"auto\"), encodes inside Premiere with the target's preset (no Media Encoder), then verifies the file " +
      "(exists, size, and with ffprobe its duration, frame size and aspect). Output: output_path, or output_folder/\"<sequence> - <target>.<ext>\". " +
      "Returns output_path, size_bytes, duration, video/audio stream info, pre_checks, output_checks, passed, failed_checks, the preset used and the reframed sequence (if any). Use export_deliverables for several targets at once.",
    input: {
      ...platformInput,
      target: targetEnum.describe("Target id from list_delivery_targets."),
      output_folder: z.string().min(1).optional().describe("Absolute folder; the file is named \"<sequence> - <target>.<ext>\"."),
      output_path: z.string().min(1).optional().describe("Absolute output file path instead of output_folder; its extension is set to the preset's."),
    },
    annotations: { readOnly: false },
    timeoutMs: 3700000,
    handler: async (a, ctx) => exportForPlatform(ctx, a),
  }),
  tool({
    name: "export_deliverables",
    group: "delivery",
    title: "Export a full set of deliverables",
    description:
      "Export one sequence for several targets into one folder (\"<sequence> - <target>.<ext>\"), plus optional extras: a JPEG thumbnail (at thumbnail_time, default the middle), YouTube chapters text from the sequence markers, " +
      "an SRT from the markers or from a given .srt file, and manifest.json listing every file with size and sha256. Each target is exported as export_for_platform does (with reframe and verification); " +
      "a target that fails is reported in errors and the rest continue. Returns files, per-target results, errors and the manifest path.",
    input: {
      ...platformInput,
      targets: z.array(targetEnum).min(1).max(12).describe("Target ids from list_delivery_targets."),
      output_folder: z.string().min(1).describe("Absolute folder for every file (created if missing)."),
      thumbnail: z.boolean().optional().describe("Also write \"<sequence> - thumbnail.jpg\". Default false."),
      thumbnail_time: z.number().min(0).optional().describe("Thumbnail time in seconds. Default the middle of the sequence."),
      chapters: z.boolean().optional().describe("Also write \"<sequence> - chapters.txt\" (YouTube chapter lines from the markers). Default false."),
      srt: z.enum(["none", "markers", "file"]).optional().describe('"markers": captions from the sequence markers (name, else comment); "file": copy captions_path after validating it; "none" (default).'),
      captions_path: z.string().optional().describe('Absolute path of an .srt file, with srt="file".'),
      manifest: z.boolean().optional().describe("Write manifest.json (files, sizes, sha256). Default true."),
    },
    annotations: { readOnly: false },
    timeoutMs: 7200000,
    handler: async (a, ctx) => {
      if (a.srt === "file") {
        if (!a.captions_path || !/\.srt$/i.test(a.captions_path) || !fs.existsSync(a.captions_path)) fail("srt=\"file\" needs captions_path pointing at an existing .srt file.", "FILE_NOT_FOUND");
      }
      fs.mkdirSync(a.output_folder, { recursive: true });
      const info = await seqInfo(ctx, a);
      const base = safeFileName(info.name);
      const files: { path: string; kind: string; target?: string }[] = [];
      const results: unknown[] = [];
      const errors: { item: string; error: string }[] = [];
      const extras: Record<string, unknown> = {};
      for (const target of [...new Set(a.targets)]) {
        try {
          const r = await exportForPlatform(ctx, { ...pickSeq(a), sequence_id: info.sequence_id, target, output_folder: a.output_folder, reframe: a.reframe, delete_reframed_sequence: a.delete_reframed_sequence, trim_to_max_duration: a.trim_to_max_duration, overwrite: a.overwrite, timeout_seconds: a.timeout_seconds });
          results.push(r);
          files.push({ path: r.output_path, kind: findTarget(target)!.kind, target });
        } catch (e) {
          errors.push({ item: target, error: (e as Error).message });
        }
      }
      if (a.thumbnail) {
        try {
          const time = a.thumbnail_time ?? info.duration / 2;
          const shot = await exportJpeg(ctx, info.sequence_id, Math.min(time, Math.max(0, info.duration - 1 / (info.fps || 30))), path.join(a.output_folder, `${base} - thumbnail.jpg`));
          files.push({ path: shot.path, kind: "thumbnail" });
          extras.thumbnail = shot;
        } catch (e) {
          errors.push({ item: "thumbnail", error: (e as Error).message });
        }
      }
      if (a.chapters) {
        const ch = buildYoutubeChapters(markerRecords(info));
        if (ch.chapters.length) {
          const p = path.join(a.output_folder, `${base} - chapters.txt`);
          fs.writeFileSync(p, ch.text + "\n", "utf8");
          files.push({ path: p, kind: "chapters" });
          extras.chapters = { path: p, count: ch.chapters.length, warnings: ch.warnings };
        } else errors.push({ item: "chapters", error: "The sequence has no markers to turn into chapters." });
      }
      if (a.srt && a.srt !== "none") {
        const p = path.join(a.output_folder, `${base}.srt`);
        if (a.srt === "file") {
          const parsed = parseSrt(fs.readFileSync(a.captions_path!, "utf8"));
          if (!parsed.segments.length) errors.push({ item: "srt", error: `No captions could be read from ${a.captions_path}.` });
          else {
            fs.writeFileSync(p, buildSrt(parsed.segments), "utf8");
            files.push({ path: p, kind: "captions" });
            extras.srt = { path: p, source: a.captions_path, segments: parsed.segments.length, skipped: parsed.skipped.length };
          }
        } else {
          const seg = segmentsFromMarkers(markerRecords(info), { sequenceEnd: info.duration });
          if (!seg.segments.length) errors.push({ item: "srt", error: "No marker has text to use as a caption." });
          else {
            fs.writeFileSync(p, buildSrt(seg.segments), "utf8");
            files.push({ path: p, kind: "captions" });
            extras.srt = { path: p, source: "markers", segments: seg.segments.length, skipped: seg.skipped.length };
          }
        }
      }
      let manifestPath: string | null = null;
      const listed = [];
      for (const f of files) {
        listed.push({ file: path.basename(f.path), kind: f.kind, target: f.target ?? null, size_bytes: fs.statSync(f.path).size, sha256: await hashFile(f.path, "sha256") });
      }
      if (a.manifest !== false) {
        manifestPath = path.join(a.output_folder, "manifest.json");
        const manifest = { generated_at: new Date().toISOString(), sequence: { sequence_id: info.sequence_id, name: info.name, duration: info.duration, width: info.width, height: info.height, fps: info.fps }, files: listed, errors };
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
      }
      return { output_folder: a.output_folder, sequence_id: info.sequence_id, files: listed, manifest_path: manifestPath, results, extras, errors, all_passed: errors.length === 0 && results.every((r: any) => r.passed) };
    },
  }),
  tool({
    name: "export_thumbnail_candidates",
    group: "delivery",
    title: "Export thumbnail candidates + contact sheet",
    description:
      `Write N evenly spaced frames (or one per sequence marker) of a sequence as JPEGs into a folder ("<sequence> - thumb NN.jpg"), then build a contact sheet with ffmpeg and return it as an image so you can pick one. At most ${MAX_THUMBS} frames; one host call per frame. ` +
      "Returns the image plus JSON with every frame's index, time, timecode and path, and the contact sheet path (null when ffmpeg is missing; then the first frame is returned as the image).",
    input: {
      ...seqRef,
      output_folder: z.string().min(1).describe("Absolute folder for the JPEGs and contact_sheet.jpg (created if missing)."),
      count: z.number().int().min(1).max(MAX_THUMBS).optional().describe("Number of evenly spaced frames. Default 6. Ignored with at_markers."),
      at_markers: z.boolean().optional().describe(`Take one frame at each sequence marker instead (first ${MAX_THUMBS}). Default false.`),
      tile_width: z.number().int().min(80).max(960).optional().describe("Width of each tile in the contact sheet, in pixels. Default 320."),
    },
    annotations: { readOnly: false },
    timeoutMs: 600000,
    handler: async (a, ctx) => {
      const info = await seqInfo(ctx, a);
      if (!(info.duration > 0)) fail(`Sequence "${info.name}" is empty.`, "FAILED");
      const lastFrame = Math.max(0, info.duration - 1 / (info.fps || 30));
      let times: number[];
      if (a.at_markers) {
        times = info.markers.map((m) => Math.min(m.start, lastFrame)).slice(0, MAX_THUMBS);
        if (!times.length) fail("The sequence has no markers; omit at_markers to use evenly spaced frames.", "NOT_FOUND");
      } else times = evenTimes(info.duration, a.count ?? 6, info.fps);
      fs.mkdirSync(a.output_folder, { recursive: true });
      const base = safeFileName(info.name);
      const frames = [];
      for (let i = 0; i < times.length; i++) {
        const shot = await exportJpeg(ctx, info.sequence_id, times[i], path.join(a.output_folder, `${base} - thumb ${String(i + 1).padStart(2, "0")}.jpg`));
        frames.push({ index: i + 1, ...shot });
      }
      const sheet = await contactSheet(frames.map((f) => f.path), path.join(a.output_folder, "contact_sheet.jpg"), a.tile_width ?? 320);
      const meta = { sequence_id: info.sequence_id, count: frames.length, frames, contact_sheet: sheet, grid: gridFor(frames.length), note: sheet ? undefined : "ffmpeg not found: no contact sheet; the first frame is shown instead." };
      return imageResult(sheet ?? frames[0].path, meta);
    },
  }),
  tool({
    name: "export_review_copy",
    group: "delivery",
    title: "Export a small review copy",
    description:
      "Export a small, fast H.264 review copy of a sequence (Match Source - Adaptive Low Bitrate preset, inside Premiere, no Media Encoder) to output_folder/\"<sequence> - review.mp4\" or output_path. " +
      "No timecode is burnt in (burnt_in_timecode is always false: no shipped preset does it and adding an effect would change the edit). Returns output_path, size_bytes, duration, video info and checks.",
    input: {
      ...seqRef,
      output_folder: z.string().min(1).optional().describe("Absolute folder; the file is named \"<sequence> - review.<ext>\"."),
      output_path: z.string().min(1).optional().describe("Absolute output path instead of output_folder."),
      overwrite: z.boolean().optional().describe("Replace an existing file. Default false."),
      timeout_seconds: z.number().min(10).max(3600).optional().describe("How long to wait for the encode. Default 600."),
    },
    annotations: { readOnly: false },
    timeoutMs: 3700000,
    handler: async (a, ctx) => {
      let outPath = a.output_path;
      if (!outPath && a.output_folder) {
        const info = await seqInfo(ctx, a);
        outPath = path.join(a.output_folder, `${safeFileName(info.name)} - review`);
      }
      if (!outPath) fail("Pass output_folder or output_path.", "BAD_ARGS");
      const r = await exportForPlatform(ctx, { ...pickSeq(a), target: "review_proxy", output_path: outPath, reframe: "never", overwrite: a.overwrite, timeout_seconds: a.timeout_seconds });
      return { ...r, burnt_in_timecode: false };
    },
  }),
];
