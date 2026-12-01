import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { BridgeError } from "../bridge/client.js";
import {
  clampRanges,
  ensureFfmpeg,
  mediaKindOfExtension,
  onsetStrength,
  parseSceneChanges,
  parseSilenceDetect,
  PcmEnvelope,
  pickOnsets,
  requireFile,
  round,
  runFfmpeg,
  shrinkRanges,
  spaceCuts,
  type TimeRange,
} from "../lib/analysis-ffmpeg.js";
import { tool, type ToolContext, type ToolDef } from "../registry.js";
import { seqRef } from "../schemas.js";

/**
 * Group "assembly": composite editing workflows. Each tool does in one call what would otherwise
 * take many tool calls. The server plans and loops; every host call is one small step of another
 * group's host functions (timeline, sequences, transitions, markers), so QE work is never looped
 * inside one ExtendScript call. Every tool that edits has dry_run, which returns the plan only.
 */

const GROUP = "assembly";

function bad(message: string, code = "BAD_ARGS"): never {
  throw new BridgeError(code, message);
}

// ---- shared arguments ---------------------------------------------------------------------------

const itemSelection = {
  item_ids: z.array(z.string()).min(1).max(500).optional().describe("Project item ids to use, in this order. Alternative to a bin."),
  bin_id: z.string().optional().describe("Take the items of this bin (id). Omit bin_* and item_ids to use the project root."),
  bin_path: z.string().optional().describe('Take the items of this bin (path, e.g. "Footage/Day 1").'),
  bin_name: z.string().optional().describe("Take the items of this bin (name; first match)."),
  recursive: z.boolean().optional().describe("With a bin: include the items of its sub-bins too. Default false."),
  name_contains: z.string().optional().describe("With a bin: keep only items whose name contains this text (case-insensitive)."),
  order: z
    .enum(["given", "name", "date", "project"])
    .optional()
    .describe('Clip order: "given" (item_ids order), "name" (natural name order), "date" (media file modification time, oldest first) or "project" (Project-panel order). Default "given" with item_ids, else "project".'),
};

const dryRun = z.boolean().optional().describe("true: return the plan without changing anything. Default false.");
const seqName = (dflt: string) => z.string().min(1).optional().describe(`Name of the new sequence. Default "${dflt}".`);
const transitionArgs = {
  transition: z.string().optional().describe('Video transition to put on every cut, e.g. "Cross Dissolve". Default: none.'),
  transition_duration: z.number().positive().max(10).optional().describe("Transition duration in seconds. Default 1."),
};

// ---- helpers --------------------------------------------------------------------------------------

interface SourceItem {
  item_id: string;
  name: string;
  kind: string;
  path: string | null;
  media_path?: string | null;
  offline?: boolean;
  video_in: number | null;
  video_out: number | null;
  audio_in: number | null;
  audio_out: number | null;
  media_kind: "video" | "audio" | "image" | "sequence" | "other";
}

function mediaKind(it: { kind: string; media_path?: string | null }): SourceItem["media_kind"] {
  if (it.kind === "sequence") return "sequence";
  const ext = path.extname(it.media_path || "").toLowerCase().replace(/^\./, "");
  return (mediaKindOfExtension(ext) as SourceItem["media_kind"] | null) ?? "other";
}

/** Source range of an item (its own in/out, normally the whole media), in seconds. */
function itemRange(it: SourceItem): { in: number; out: number } | null {
  const vi = it.video_in, vo = it.video_out, ai = it.audio_in, ao = it.audio_out;
  if (it.media_kind !== "audio" && vi !== null && vo !== null && vo > vi) return { in: vi, out: vo };
  if (ai !== null && ao !== null && ao > ai) return { in: ai, out: ao };
  if (vi !== null && vo !== null && vo > vi) return { in: vi, out: vo };
  return null;
}

async function collectItems(ctx: ToolContext, args: any, kinds: SourceItem["media_kind"][]): Promise<SourceItem[]> {
  const sel: Record<string, unknown> = args.item_ids
    ? { item_ids: args.item_ids }
    : { bin_id: args.bin_id, bin_path: args.bin_path, bin_name: args.bin_name, recursive: args.recursive, name_contains: args.name_contains };
  const r = await ctx.host<{ items: Omit<SourceItem, "media_kind">[] }>("_assembly_items", sel);
  let items: SourceItem[] = r.items.map((it) => ({ ...it, media_kind: mediaKind(it) }));
  items = items.filter((it) => kinds.includes(it.media_kind) && !it.offline);
  const order = args.order ?? (args.item_ids ? "given" : "project");
  if (order === "name") items.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  if (order === "date") {
    const mtime = (it: SourceItem) => {
      try {
        return it.media_path ? fs.statSync(it.media_path).mtimeMs : Infinity;
      } catch {
        return Infinity;
      }
    };
    items = items.map((it) => ({ it, t: mtime(it) })).sort((a, b) => a.t - b.t).map((x) => x.it);
  }
  if (!items.length) bad(`No usable items found (wanted: ${kinds.join(", ")}).`, "NOT_FOUND");
  return items;
}

async function newSequence(ctx: ToolContext, name: string, itemId: string) {
  return ctx.host<{ sequence_id: string; name: string; fps: number; width: number; height: number }>("_assembly_new_sequence", { name, item_id: itemId }, { timeoutMs: 120000 });
}

/** Put a transition on every cut of V1, one host call per cut. */
async function transitionsOnCuts(ctx: ToolContext, sequenceId: string, name: string, duration: number | undefined) {
  const plan = await ctx.host<{ targets: { track_type: string; track_index: number; time: number }[] }>("_transitions_plan_cuts", { sequence_id: sequenceId, track_type: "video", track_index: 0 });
  let added = 0;
  const errors: unknown[] = [];
  for (const tg of plan.targets) {
    try {
      const r = await ctx.host<{ skipped: boolean }>("add_transition_at_cut", { sequence_id: sequenceId, track_type: tg.track_type, track_index: tg.track_index, time: tg.time, tolerance: 0, name, duration });
      if (!r.skipped) added++;
    } catch (err) {
      const e = err as { code?: string; message?: string };
      if (e.code === "NOT_FOUND" && /transition named/.test(e.message || "")) throw err;
      errors.push({ time: tg.time, code: e.code, message: e.message });
    }
  }
  return { cuts: plan.targets.length, added, errors };
}

async function readTrack(ctx: ToolContext, sequenceId: string, type: "video" | "audio", index: number) {
  return ctx.host<{ sequence: any; clips: any[] }>("_assembly_clips", { sequence_id: sequenceId, track_type: type, track_index: index });
}

const snapTo = (t: number, fps: number) => Math.round(t * fps) / fps;

function mergeRanges(list: TimeRange[]): TimeRange[] {
  const s = [...list].sort((a, b) => a.start - b.start);
  const out: TimeRange[] = [];
  for (const r of s) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out.map((r) => ({ start: r.start, end: r.end, duration: r.end - r.start }));
}

/** Decode a file's audio to an RMS envelope (10 ms hops) and pick onsets. Times relative to `from`. */
async function detectBeats(file: string, from: number, span: number, minSpacing: number, sensitivity: number) {
  const SR = 16000;
  const HOP = 160;
  const env = new PcmEnvelope(HOP, 1);
  const seek = [...(from > 0 ? ["-ss", String(from)] : []), "-t", String(span)];
  await runFfmpeg(["-loglevel", "error", ...seek, "-i", file, "-map", "0:a:0", "-ac", "1", "-ar", String(SR), "-c:a", "pcm_s16le", "-f", "s16le", "-"], {
    timeoutMs: 600000,
    onStdout: (c) => env.push(c),
  });
  env.finish();
  return pickOnsets(onsetStrength(env.rms, from === 0), HOP / SR, { minSpacing, sensitivity }).map((o) => o.time);
}

// ---- tools ----------------------------------------------------------------------------------------

export const tools: ToolDef[] = [
  tool({
    name: "create_rough_cut",
    group: GROUP,
    title: "Create a rough cut sequence",
    description:
      "Build a new sequence from many project items in one call: picks the items (item_ids, or a bin with optional name filter), orders them (given / name / file date / Project-panel order), " +
      "optionally shortens each to max_clip_seconds taken from its start or its middle, places them one after another on V1 (picture) and A1 (their audio) with an optional gap, and optionally puts a transition on every cut (only when gap_seconds is 0). " +
      "The sequence settings match the first item. Stills get still_seconds each. Audio-only items and sequences are skipped. " +
      "Returns the new sequence, the placed V1 clips with their start/end, and the transitions added. dry_run returns the plan (items, source ranges, planned starts) without creating anything.",
    input: {
      name: seqName("Rough Cut"),
      ...itemSelection,
      max_clip_seconds: z.number().positive().optional().describe("Use at most this many seconds of each clip. Default: the whole clip."),
      trim_from: z.enum(["start", "middle"]).optional().describe('Where the shortened part is taken: "start" (default) or "middle" of the clip.'),
      still_seconds: z.number().positive().optional().describe("Length of each still image, in seconds. Default 3 (or max_clip_seconds if smaller)."),
      gap_seconds: z.number().min(0).optional().describe("Empty space between clips, in seconds. Default 0."),
      ...transitionArgs,
      dry_run: dryRun,
    },
    timeoutMs: 600000,
    handler: async (args, ctx) => {
      const items = await collectItems(ctx, args, ["video", "image"]);
      const gap = args.gap_seconds ?? 0;
      const stillSec = Math.min(args.still_seconds ?? 3, args.max_clip_seconds ?? Infinity);
      const plan = items.map((it) => {
        const rg = itemRange(it);
        let srcIn: number | undefined;
        let srcOut: number | undefined;
        let length: number | null = rg ? rg.out - rg.in : null;
        if (it.media_kind === "image") {
          srcIn = rg ? rg.in : 0;
          srcOut = srcIn + stillSec;
          length = stillSec;
        } else if (rg && args.max_clip_seconds && rg.out - rg.in > args.max_clip_seconds) {
          const len = args.max_clip_seconds;
          srcIn = args.trim_from === "middle" ? rg.in + (rg.out - rg.in - len) / 2 : rg.in;
          srcOut = srcIn + len;
          length = len;
        }
        return { item_id: it.item_id, name: it.name, media_kind: it.media_kind, source_in: srcIn === undefined ? null : round(srcIn, 4), source_out: srcOut === undefined ? null : round(srcOut, 4), length: length === null ? null : round(length, 4) };
      });
      const name = args.name ?? "Rough Cut";
      if (args.dry_run) {
        let t = 0;
        const planned = plan.map((p) => {
          const s = t;
          t += (p.length ?? 0) + gap;
          return { ...p, planned_start: round(s, 4) };
        });
        return { dry_run: true, sequence_name: name, clip_count: planned.length, planned_duration: round(Math.max(0, t - gap), 4), clips: planned };
      }
      const seq = await newSequence(ctx, name, items[0].item_id);
      let cursor = 0;
      const placed: unknown[] = [];
      for (const p of plan) {
        const r = await ctx.host<{ start: number; end: number }>(
          "overwrite_clip",
          { sequence_id: seq.sequence_id, item_id: p.item_id, time: cursor, ...(p.source_in !== null ? { source_in: p.source_in, source_out: p.source_out } : {}) },
          { timeoutMs: 120000 },
        );
        placed.push({ item_id: p.item_id, name: p.name, start: r.start, end: r.end });
        cursor = r.end + gap;
      }
      const transitions = args.transition && gap === 0 && plan.length > 1 ? await transitionsOnCuts(ctx, seq.sequence_id, args.transition, args.transition_duration) : null;
      const v1 = await readTrack(ctx, seq.sequence_id, "video", 0);
      return {
        sequence: v1.sequence,
        clip_count: v1.clips.length,
        placed,
        clips: v1.clips.map((c) => ({ clip_id: c.clip_id, name: c.name, start: c.start, end: c.end, in_point: c.in_point, out_point: c.out_point })),
        transitions,
      };
    },
  }),

  tool({
    name: "create_slideshow",
    group: GROUP,
    title: "Create a slideshow sequence",
    description:
      "Build a new sequence from still images (item_ids, or a bin with optional name filter): each still is seconds_per_still long, back to back on V1, optionally with a transition (e.g. Cross Dissolve) on every cut, " +
      "and optionally a music item (music_item_id, already in the project) on A1 under the pictures, trimmed to the picture length or looped until it is filled (music_mode). The sequence settings match the first still. " +
      "Returns the new sequence, the V1 clips, the music clips and the picture length. dry_run returns the plan only.",
    input: {
      name: seqName("Slideshow"),
      ...itemSelection,
      seconds_per_still: z.number().positive().max(3600).optional().describe("Length of each still, in seconds. Default 3."),
      ...transitionArgs,
      music_item_id: z.string().optional().describe("Project item id of a music/audio item to put on A1 under the pictures. Default: none."),
      music_mode: z.enum(["trim", "loop"]).optional().describe('"trim" (default): play the music once, cut at the picture end. "loop": repeat it until the pictures end.'),
      dry_run: dryRun,
    },
    timeoutMs: 600000,
    handler: async (args, ctx) => {
      const stills = await collectItems(ctx, args, ["image"]);
      const per = args.seconds_per_still ?? 3;
      let music: SourceItem | null = null;
      let musicRange: { in: number; out: number } | null = null;
      if (args.music_item_id) {
        const m = await ctx.host<{ items: Omit<SourceItem, "media_kind">[] }>("_assembly_items", { item_ids: [args.music_item_id] });
        if (!m.items.length) bad("music_item_id is a bin, not an audio item.");
        music = { ...m.items[0], media_kind: mediaKind(m.items[0]) };
        musicRange = itemRange(music);
        if (!musicRange || (music.audio_in === null && music.media_kind !== "audio" && music.media_kind !== "video")) bad(`"${music.name}" has no usable audio range.`);
      }
      const name = args.name ?? "Slideshow";
      const total = per * stills.length;
      if (args.dry_run) {
        return {
          dry_run: true,
          sequence_name: name,
          stills: stills.map((s, i) => ({ item_id: s.item_id, name: s.name, planned_start: round(i * per, 4), planned_end: round((i + 1) * per, 4) })),
          planned_duration: round(total, 4),
          music: music ? { item_id: music.item_id, name: music.name, length: round(musicRange!.out - musicRange!.in, 4), mode: args.music_mode ?? "trim" } : null,
        };
      }
      const seq = await newSequence(ctx, name, stills[0].item_id);
      let next = 0;
      const ids = stills.map((s) => s.item_id);
      for (let i = 0; i < ids.length; i += 20) {
        const r = await ctx.host<{ next_time: number }>(
          "add_clips_sequentially",
          { sequence_id: seq.sequence_id, item_ids: ids.slice(i, i + 20), start_time: next, still_duration: per, video_track_index: 0, audio_track_index: 0 },
          { timeoutMs: 120000 },
        );
        next = r.next_time;
      }
      const transitions = args.transition && stills.length > 1 ? await transitionsOnCuts(ctx, seq.sequence_id, args.transition, args.transition_duration) : null;
      const musicClips: unknown[] = [];
      if (music && musicRange) {
        const len = musicRange.out - musicRange.in;
        let at = 0;
        const frame = 1 / (seq.fps || 30);
        while (at < next - frame / 2) {
          const use = Math.min(len, next - at);
          const r = await ctx.host<{ start: number; end: number; clips: any[] }>(
            "place_clip_on_track",
            { sequence_id: seq.sequence_id, item_id: music.item_id, track_type: "audio", track_index: 0, time: at, source_in: musicRange.in, source_out: musicRange.in + use },
            { timeoutMs: 120000 },
          );
          musicClips.push({ start: r.start, end: r.end });
          if (args.music_mode !== "loop" || !(r.end > at)) break;
          at = r.end;
        }
      }
      const v1 = await readTrack(ctx, seq.sequence_id, "video", 0);
      const a1 = music ? await readTrack(ctx, seq.sequence_id, "audio", 0) : null;
      return {
        sequence: v1.sequence,
        picture_duration: next,
        clip_count: v1.clips.length,
        clips: v1.clips.map((c) => ({ clip_id: c.clip_id, name: c.name, start: c.start, end: c.end })),
        transitions,
        music_clips: a1 ? a1.clips.map((c) => ({ clip_id: c.clip_id, name: c.name, start: c.start, end: c.end, in_point: c.in_point, out_point: c.out_point })) : [],
      };
    },
  }),

  tool({
    name: "remove_silences",
    group: GROUP,
    title: "Remove silences from a clip or track",
    description:
      "Find the silent parts of a clip's source media with ffmpeg (or of every clip on one audio track), map them to timeline time (clip start + source time - clip in point), and ripple-delete those ranges. " +
      "Each range is extracted on ALL tracks (like a sync-locked ripple delete), so linked video/audio and everything else stays in sync; material of other clips inside a removed range is removed too. " +
      "Clips with a speed other than 100 % or reversed are refused. Pass clip_id (or track_type + track_index + clip_index), or track_type + track_index alone for every clip of that track. " +
      "Returns the removed ranges (timeline times before the edit), seconds_saved and the sequence duration before and after. dry_run returns the ranges only. Needs ffmpeg.",
    input: {
      ...seqRef,
      clip_id: z.string().optional().describe("The clip to clean up (from list_clips)."),
      track_type: z.enum(["video", "audio"]).optional().describe('With track_index (and no clip_index): every clip of that track. Default "audio".'),
      track_index: z.number().int().min(0).optional().describe("0-based track index."),
      clip_index: z.number().int().min(0).optional().describe("With track_type + track_index: one clip by position."),
      noise_db: z.number().min(-120).max(0).optional().describe("Level below which audio counts as silence, in dBFS. Default -30."),
      min_silence_seconds: z.number().min(0.05).max(3600).optional().describe("Shortest silence that is removed, in seconds. Default 0.5."),
      padding_seconds: z.number().min(0).max(10).optional().describe("Seconds of sound kept on each side of a removed silence so words are not clipped. Default 0.1."),
      dry_run: dryRun,
    },
    annotations: { destructive: true },
    timeoutMs: 1800000,
    handler: async (args, ctx) => {
      const sel: Record<string, unknown> = { sequence_id: args.sequence_id, sequence_name: args.sequence_name };
      if (args.clip_id) sel.clip_id = args.clip_id;
      else if (args.track_index !== undefined) {
        sel.track_type = args.track_type ?? "audio";
        sel.track_index = args.track_index;
        if (args.clip_index !== undefined) sel.clip_index = args.clip_index;
      } else bad("Pass clip_id, or track_type + track_index (+ clip_index).");
      const got = await ctx.host<{ sequence: any; clips: any[] }>("_assembly_clips", sel);
      if (!got.clips.length) bad("No clips found there.", "NOT_FOUND");
      await ensureFfmpeg();
      const fps = got.sequence.fps || 30;
      const noise = args.noise_db ?? -30;
      const minDur = args.min_silence_seconds ?? 0.5;
      const pad = args.padding_seconds ?? 0.1;
      const ranges: TimeRange[] = [];
      for (const c of got.clips) {
        if (Math.abs((c.speed ?? 1) - 1) > 1e-6 || c.reversed) bad(`Clip "${c.name}" plays at ${Math.round((c.speed ?? 1) * 100)} %${c.reversed ? " reversed" : ""}; remove_silences only handles clips at 100 % speed.`, "UNSUPPORTED");
        if (!c.media_path) bad(`Clip "${c.name}" has no media file.`, "UNSUPPORTED");
        const file = requireFile(c.media_path);
        const span = c.out_point - c.in_point;
        if (!(span > 0)) continue;
        const r = await runFfmpeg([...(c.in_point > 0 ? ["-ss", String(c.in_point)] : []), "-t", String(span), "-i", file, "-map", "0:a:0", "-af", `silencedetect=noise=${noise}dB:d=${minDur}`, "-f", "null", "-"], { timeoutMs: 600000 });
        const silent = shrinkRanges(clampRanges(parseSilenceDetect(r.stderr, span), 0, span), pad, { from: 0, to: span });
        for (const s of silent) ranges.push({ start: c.start + s.start, end: c.start + s.end, duration: s.duration });
      }
      const frame = 1 / fps;
      const cuts = mergeRanges(ranges)
        .map((r) => ({ start: round(snapTo(r.start, fps), 6), end: round(snapTo(r.end, fps), 6) }))
        .filter((r) => r.end - r.start >= frame - 1e-6)
        .map((r) => ({ ...r, duration: round(r.end - r.start, 6) }));
      const saved = round(cuts.reduce((s, r) => s + r.duration, 0), 6);
      const before = got.sequence.duration;
      if (args.dry_run || !cuts.length) return { dry_run: !!args.dry_run, clips_analysed: got.clips.length, ranges: cuts, range_count: cuts.length, seconds_saved: args.dry_run ? saved : 0, sequence_duration: before };
      let after = before;
      for (const r of [...cuts].reverse()) {
        const x = await ctx.host<{ sequence_duration: number }>("extract_range", { sequence_id: got.sequence.sequence_id, start: r.start, end: r.end }, { timeoutMs: 120000 });
        after = x.sequence_duration;
      }
      return { clips_analysed: got.clips.length, ranges: cuts, range_count: cuts.length, seconds_saved: saved, sequence_duration_before: before, sequence_duration: after };
    },
  }),

  tool({
    name: "create_social_versions",
    group: GROUP,
    title: "Create social-media aspect versions",
    description:
      "Make reframed copies of a sequence for social platforms with Auto Reframe: one new sequence per format (9x16 vertical, 1x1 square, 4x5 portrait, 16x9), named \"<sequence name> 9x16\" etc. The source sequence is not changed. " +
      "Auto Reframe keeps analysing in the background after the call returns (see get_sequence_render_status). Returns each new sequence with its frame size. dry_run returns the planned names only.",
    input: {
      ...seqRef,
      formats: z.array(z.enum(["9x16", "1x1", "4x5", "16x9"])).min(1).max(4).optional().describe('Formats to create. Default ["9x16", "1x1", "4x5"].'),
      motion_preset: z.enum(["slower", "default", "faster"]).optional().describe('How quickly the reframing follows motion. Default "default".'),
      dry_run: dryRun,
    },
    timeoutMs: 900000,
    handler: async (args, ctx) => {
      const formats = [...new Set(args.formats ?? ["9x16", "1x1", "4x5"])];
      const src = await ctx.host<{ sequence: any }>("_assembly_clips", { sequence_id: args.sequence_id, sequence_name: args.sequence_name, track_type: "video", track_index: 0 });
      const base = src.sequence.name;
      const plan = formats.map((f) => ({ format: f, name: `${base} ${f}`, numerator: Number(f.split("x")[0]), denominator: Number(f.split("x")[1]) }));
      if (args.dry_run) return { dry_run: true, source_sequence_id: src.sequence.sequence_id, versions: plan };
      const versions: unknown[] = [];
      for (const p of plan) {
        const r = await ctx.host<{ new_sequence: any; analysis_done: boolean | null }>(
          "auto_reframe_sequence",
          { sequence_id: src.sequence.sequence_id, numerator: p.numerator, denominator: p.denominator, motion_preset: args.motion_preset, new_name: p.name },
          { timeoutMs: 180000 },
        );
        versions.push({ format: p.format, sequence_id: r.new_sequence.sequence_id, name: r.new_sequence.name, width: r.new_sequence.width, height: r.new_sequence.height, analysis_done: r.analysis_done });
      }
      return { source_sequence_id: src.sequence.sequence_id, count: versions.length, versions };
    },
  }),

  tool({
    name: "add_scene_markers",
    group: GROUP,
    title: "Add markers at scene changes of a clip",
    description:
      "Detect the shot changes inside one timeline clip's source video with ffmpeg (scene score) and add a sequence marker at each change, mapped to timeline time (clip start + source time - clip in point). " +
      "Only the part of the media the clip uses is analysed. Pass clip_id (or track_type + track_index + clip_index). Returns the markers added (time, name). dry_run returns the times only. Needs ffmpeg.",
    input: {
      ...seqRef,
      clip_id: z.string().optional().describe("The clip to analyse (a video clip)."),
      track_type: z.enum(["video", "audio"]).optional().describe('With track_index + clip_index when clip_id is not given. Default "video".'),
      track_index: z.number().int().min(0).optional().describe("0-based track index."),
      clip_index: z.number().int().min(0).optional().describe("0-based position of the clip in its track."),
      threshold: z.number().min(0.01).max(1).optional().describe("Scene score (0-1) a frame must exceed to count as a change. Default 0.3; lower finds more."),
      min_spacing_seconds: z.number().min(0).max(600).optional().describe("Ignore a change closer than this to the previous one, in seconds. Default 0.5."),
      name_prefix: z.string().optional().describe('Marker names are "<prefix> <n>". Default "Scene".'),
      color: z.number().int().min(0).max(7).optional().describe("Marker colour index: 0 green, 1 red, 2 purple, 3 orange, 4 yellow, 5 white, 6 blue, 7 cyan. Default: Premiere's default."),
      dry_run: dryRun,
    },
    timeoutMs: 1800000,
    handler: async (args, ctx) => {
      const sel: Record<string, unknown> = { sequence_id: args.sequence_id, sequence_name: args.sequence_name };
      if (args.clip_id) sel.clip_id = args.clip_id;
      else if (args.clip_index !== undefined) Object.assign(sel, { track_type: args.track_type ?? "video", track_index: args.track_index ?? 0, clip_index: args.clip_index });
      else bad("Pass clip_id, or track_type + track_index + clip_index.");
      const got = await ctx.host<{ sequence: any; clips: any[] }>("_assembly_clips", sel);
      const c = got.clips[0];
      if (Math.abs((c.speed ?? 1) - 1) > 1e-6 || c.reversed) bad(`Clip "${c.name}" is speed-changed or reversed; source times cannot be mapped.`, "UNSUPPORTED");
      if (!c.media_path) bad(`Clip "${c.name}" has no media file.`, "UNSUPPORTED");
      await ensureFfmpeg();
      const file = requireFile(c.media_path);
      const span = c.out_point - c.in_point;
      const threshold = args.threshold ?? 0.3;
      const r = await runFfmpeg(
        ["-loglevel", "error", ...(c.in_point > 0 ? ["-ss", String(c.in_point)] : []), "-t", String(span), "-i", file, "-map", "0:V:0", "-vf", `scale='min(480,iw)':-2,select='gt(scene,${threshold})',metadata=print:file=-`, "-f", "null", "-"],
        { timeoutMs: 1200000 },
      );
      const fps = got.sequence.fps || 30;
      const frame = 1 / fps;
      const times = spaceCuts(parseSceneChanges(r.stdout), args.min_spacing_seconds ?? 0.5)
        .map((x) => round(snapTo(c.start + x.time, fps), 6))
        .filter((t) => t > c.start + frame / 2 && t < c.end - frame / 2);
      const prefix = args.name_prefix ?? "Scene";
      const markers = times.map((t, i) => ({ time: t, name: `${prefix} ${i + 2}`, ...(args.color !== undefined ? { color: args.color } : {}) }));
      if (args.dry_run || !markers.length) return { dry_run: !!args.dry_run, clip_id: c.clip_id, change_count: markers.length, markers: args.dry_run ? markers : [], added: 0 };
      let added = 0;
      for (let i = 0; i < markers.length; i += 500) {
        const x = await ctx.host<{ added: number }>("add_markers", { sequence_id: got.sequence.sequence_id, markers: markers.slice(i, i + 500) }, { timeoutMs: 120000 });
        added += x.added;
      }
      return { clip_id: c.clip_id, change_count: markers.length, added, markers };
    },
  }),

  tool({
    name: "cut_to_beats",
    group: GROUP,
    title: "Cut pictures to the beat of music",
    description:
      "Build a new sequence cut to music: detects the beats of a music item's media with ffmpeg, then places the pictures (item_ids or a bin; videos and stills, picture only) on V1 so that every cut lands on a beat (one cut every every_n_beats beats), " +
      "with the music on A1 from its in point. Items are used in order and repeated when there are more segments than items; a video shorter than its segment is skipped for that segment. " +
      "The cut ends with the music (or at max_seconds). Returns the new sequence, the cut times and the V1 clips. dry_run returns the beat and cut plan only. Needs ffmpeg.",
    input: {
      name: seqName("Beat Cut"),
      music_item_id: z.string().describe("Project item id of the music (an audio or video file with sound)."),
      ...itemSelection,
      every_n_beats: z.number().int().min(1).max(64).optional().describe("Cut every N detected beats. Default 2."),
      sensitivity: z.number().min(0).max(1).optional().describe("Beat detection sensitivity 0-1; higher finds weaker beats. Default 0.5."),
      min_beat_spacing: z.number().min(0.05).max(10).optional().describe("Smallest time between two beats, in seconds. Default 0.25."),
      max_seconds: z.number().positive().optional().describe("Stop the cut after this many seconds. Default: the music length."),
      dry_run: dryRun,
    },
    timeoutMs: 1800000,
    handler: async (args, ctx) => {
      const m = await ctx.host<{ items: Omit<SourceItem, "media_kind">[] }>("_assembly_items", { item_ids: [args.music_item_id] });
      if (!m.items.length) bad("music_item_id is a bin.");
      const music: SourceItem = { ...m.items[0], media_kind: mediaKind(m.items[0]) };
      if (music.media_kind !== "audio" && music.media_kind !== "video") bad(`"${music.name}" is not an audio or video file.`);
      const mr = itemRange(music);
      if (!mr || !music.media_path) bad(`Cannot read the length of "${music.name}".`);
      const pics = (await collectItems(ctx, args, ["video", "image"])).filter((it) => it.item_id !== music.item_id);
      if (!pics.length) bad("No picture items found.", "NOT_FOUND");
      await ensureFfmpeg();
      const musicLen = mr.out - mr.in;
      const end = Math.min(musicLen, args.max_seconds ?? Infinity);
      const beats = await detectBeats(requireFile(music.media_path), mr.in, musicLen, args.min_beat_spacing ?? 0.25, args.sensitivity ?? 0.5);
      const n = args.every_n_beats ?? 2;
      // fps is not known before the sequence exists: assume 30 for planning, re-snap after creation.
      const plan = (fps: number) => {
        const frame = 1 / fps;
        const bounds = [0];
        for (let k = n; k < beats.length; k += n) {
          const t = snapTo(beats[k], fps);
          if (t > bounds[bounds.length - 1] + frame / 2 && t < end - frame / 2) bounds.push(t);
        }
        bounds.push(snapTo(end, fps));
        const segs: { start: number; end: number; item_id: string; name: string; source_in: number; source_out: number }[] = [];
        let next = 0;
        for (let i = 0; i + 1 < bounds.length; i++) {
          const len = bounds[i + 1] - bounds[i];
          let chosen: SourceItem | null = null;
          for (let tries = 0; tries < pics.length; tries++) {
            const it = pics[(next + tries) % pics.length];
            const rg = itemRange(it);
            if (it.media_kind === "image" || (rg && rg.out - rg.in >= len - 1e-6)) {
              chosen = it;
              next = (next + tries + 1) % pics.length;
              break;
            }
          }
          if (!chosen) break;
          const rg = itemRange(chosen);
          const sin = rg ? rg.in : 0;
          const extra = chosen.media_kind === "image" && i + 2 < bounds.length ? frame : 0;
          segs.push({ start: round(bounds[i], 6), end: round(bounds[i + 1], 6), item_id: chosen.item_id, name: chosen.name, source_in: round(sin, 6), source_out: round(sin + len + extra, 6) });
        }
        return segs;
      };
      const name = args.name ?? "Beat Cut";
      if (args.dry_run) {
        const segs = plan(30);
        return { dry_run: true, sequence_name: name, beat_count: beats.length, beats: beats.map((b) => round(b, 3)), cut_times: segs.slice(1).map((s) => s.start), segments: segs };
      }
      const seq = await newSequence(ctx, name, pics[0].item_id);
      const segs = plan(seq.fps || 30);
      if (!segs.length) bad("No segment could be filled (all videos are shorter than the beat segments).");
      for (const s of segs) {
        await ctx.host("place_clip_on_track", { sequence_id: seq.sequence_id, item_id: s.item_id, track_type: "video", track_index: 0, time: s.start, source_in: s.source_in, source_out: s.source_out }, { timeoutMs: 120000 });
      }
      const picEnd = segs[segs.length - 1].end;
      await ctx.host("place_clip_on_track", { sequence_id: seq.sequence_id, item_id: music.item_id, track_type: "audio", track_index: 0, time: 0, source_in: mr.in, source_out: mr.in + picEnd }, { timeoutMs: 120000 });
      const v1 = await readTrack(ctx, seq.sequence_id, "video", 0);
      const a1 = await readTrack(ctx, seq.sequence_id, "audio", 0);
      return {
        sequence: v1.sequence,
        beat_count: beats.length,
        cut_times: segs.slice(1).map((s) => s.start),
        clip_count: v1.clips.length,
        clips: v1.clips.map((c) => ({ clip_id: c.clip_id, name: c.name, start: c.start, end: c.end })),
        music_clips: a1.clips.map((c) => ({ clip_id: c.clip_id, name: c.name, start: c.start, end: c.end })),
      };
    },
  }),
];
