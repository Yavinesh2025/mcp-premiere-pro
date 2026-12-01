/**
 * Pure helpers for the "delivery" tool group: the built-in platform targets, matching them to
 * .epr presets found on this machine, checking a sequence against a target and file naming.
 */
import type { PresetInfo } from "./export-media.js";

export interface PresetCandidate {
  /** Exact preset name (case-insensitive). */
  name: string;
  /** Four-letter exporter file type code from the .epr header, e.g. "H264", "MooV", "MP3". */
  file_type_code?: string;
}

export interface DeliveryTarget {
  id: string;
  label: string;
  kind: "video" | "audio";
  /** Expected output frame size; null for audio or "match the sequence". */
  width: number | null;
  height: number | null;
  /** Aspect ratio the platform wants, as [numerator, denominator]; null for audio / any. */
  aspect: [number, number] | null;
  fps_rule: string;
  max_fps: number | null;
  /** Longest upload the platform accepts, in seconds (null = no practical limit). */
  max_duration: number | null;
  codec: string;
  audio: string;
  /** Presets to try, in order. The first one present on this machine is used. */
  presets: PresetCandidate[];
  /** True when the preset follows the sequence frame size (so the size comes from the sequence / reframe). */
  match_source: boolean;
  notes?: string;
}

const H264 = "H264";
const matchSourceHigh: PresetCandidate[] = [
  { name: "Match Source - Adaptive High Bitrate", file_type_code: H264 },
  { name: "Match Source - High bitrate", file_type_code: H264 },
];

export const DELIVERY_TARGETS: DeliveryTarget[] = [
  {
    id: "youtube_1080p", label: "YouTube 1080p", kind: "video", width: 1920, height: 1080, aspect: [16, 9],
    fps_rule: "same as the sequence (24-60)", max_fps: 60, max_duration: 43200, codec: "H.264 MP4", audio: "AAC 48 kHz stereo",
    presets: [{ name: "YouTube 1080p Full HD", file_type_code: H264 }], match_source: false,
  },
  {
    id: "youtube_4k", label: "YouTube 2160p 4K", kind: "video", width: 3840, height: 2160, aspect: [16, 9],
    fps_rule: "same as the sequence (24-60)", max_fps: 60, max_duration: 43200, codec: "H.264 MP4", audio: "AAC 48 kHz stereo",
    presets: [{ name: "YouTube 2160p 4K Ultra HD", file_type_code: H264 }], match_source: false,
  },
  {
    id: "vimeo_1080p", label: "Vimeo 1080p", kind: "video", width: 1920, height: 1080, aspect: [16, 9],
    fps_rule: "same as the sequence", max_fps: 60, max_duration: null, codec: "H.264 MP4", audio: "AAC 48 kHz stereo",
    presets: [{ name: "Vimeo 1080p Full HD", file_type_code: H264 }], match_source: false,
  },
  {
    id: "instagram_reel_9x16", label: "Instagram Reel 9:16", kind: "video", width: 1080, height: 1920, aspect: [9, 16],
    fps_rule: "same as the sequence (23-60)", max_fps: 60, max_duration: 180, codec: "H.264 MP4", audio: "AAC 48 kHz stereo",
    presets: matchSourceHigh, match_source: true,
    notes: "No vertical preset ships with Premiere: a 9:16 sequence (or an auto-reframed copy) is encoded with a Match Source H.264 preset.",
  },
  {
    id: "instagram_feed_4x5", label: "Instagram feed 4:5", kind: "video", width: 1080, height: 1350, aspect: [4, 5],
    fps_rule: "same as the sequence (23-60)", max_fps: 60, max_duration: 60, codec: "H.264 MP4", audio: "AAC 48 kHz stereo",
    presets: matchSourceHigh, match_source: true,
  },
  {
    id: "tiktok_9x16", label: "TikTok 9:16", kind: "video", width: 1080, height: 1920, aspect: [9, 16],
    fps_rule: "same as the sequence (23-60)", max_fps: 60, max_duration: 600, codec: "H.264 MP4", audio: "AAC 48 kHz stereo",
    presets: matchSourceHigh, match_source: true,
  },
  {
    id: "x_1080p", label: "X (Twitter) 1080p", kind: "video", width: 1920, height: 1080, aspect: [16, 9],
    fps_rule: "same as the sequence (max 60)", max_fps: 60, max_duration: 140, codec: "H.264 MP4", audio: "AAC 48 kHz stereo",
    presets: [{ name: "Twitter 1080p Full HD", file_type_code: H264 }], match_source: false,
    notes: "140 s is the limit for standard accounts.",
  },
  {
    id: "linkedin_1080p", label: "LinkedIn 1080p", kind: "video", width: 1920, height: 1080, aspect: [16, 9],
    fps_rule: "same as the sequence (10-60)", max_fps: 60, max_duration: 900, codec: "H.264 MP4", audio: "AAC 48 kHz stereo",
    presets: [{ name: "High Quality 1080p HD", file_type_code: H264 }], match_source: false,
  },
  {
    id: "facebook_1080p", label: "Facebook 1080p", kind: "video", width: 1920, height: 1080, aspect: [16, 9],
    fps_rule: "same as the sequence (max 60)", max_fps: 60, max_duration: 14400, codec: "H.264 MP4", audio: "AAC 48 kHz stereo",
    presets: [{ name: "Facebook 1080p Full HD", file_type_code: H264 }], match_source: false,
  },
  {
    id: "podcast_audio_mp3", label: "Podcast audio (MP3)", kind: "audio", width: null, height: null, aspect: null,
    fps_rule: "n/a", max_fps: null, max_duration: null, codec: "MP3", audio: "MP3 256 kbps (192 kbps fallback)",
    presets: [
      { name: "MP3 256 kbps High Quality", file_type_code: "MP3" },
      { name: "MP3 192 kbps High Quality", file_type_code: "MP3" },
    ],
    match_source: true,
  },
  {
    id: "master_prores_or_high_bitrate", label: "Master (ProRes 422 HQ, else high-bitrate H.264)", kind: "video", width: null, height: null, aspect: null,
    fps_rule: "same as the sequence", max_fps: null, max_duration: null, codec: "Apple ProRes 422 HQ .mov (fallback H.264 high bitrate)", audio: "PCM / AAC, as the preset",
    presets: [{ name: "Apple ProRes 422 HQ", file_type_code: "MooV" }, ...matchSourceHigh], match_source: true,
  },
  {
    id: "review_proxy", label: "Review copy (small H.264)", kind: "video", width: null, height: null, aspect: null,
    fps_rule: "same as the sequence", max_fps: null, max_duration: null, codec: "H.264 MP4, low bitrate", audio: "AAC",
    presets: [{ name: "Match Source - Adaptive Low Bitrate", file_type_code: H264 }, { name: "Match Source - Medium bitrate", file_type_code: H264 }], match_source: true,
  },
];

export function findTarget(id: string): DeliveryTarget | undefined {
  return DELIVERY_TARGETS.find((t) => t.id === id);
}

const SOURCE_RANK: Record<string, number> = { premiere_system: 0, media_encoder_system: 1, user: 2, premiere_settings: 3 };

/** The first candidate preset that exists in `list`, or null. */
export function pickPreset<T extends PresetInfo>(list: T[], candidates: PresetCandidate[]): { preset: T; candidate_index: number } | null {
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const hits = list
      .filter((p) => p.name.trim().toLowerCase() === c.name.trim().toLowerCase())
      .filter((p) => !c.file_type_code || (p.file_type_code || "").toLowerCase() === c.file_type_code.toLowerCase())
      .sort((a, b) => (SOURCE_RANK[a.source] ?? 9) - (SOURCE_RANK[b.source] ?? 9));
    if (hits.length) return { preset: hits[0], candidate_index: i };
  }
  return null;
}

export interface SeqFacts {
  width: number;
  height: number;
  duration: number;
  fps: number | null;
}

export interface TargetCheck {
  check: string;
  ok: boolean;
  detail: string;
}

export function aspectMatches(width: number, height: number, aspect: [number, number], tolerance = 0.02): boolean {
  if (!width || !height) return false;
  const want = aspect[0] / aspect[1];
  return Math.abs(width / height - want) / want <= tolerance;
}

/** Compare a sequence with a target before encoding. */
export function checkSequence(seq: SeqFacts, target: DeliveryTarget): TargetCheck[] {
  const out: TargetCheck[] = [];
  if (target.kind === "audio") {
    out.push({ check: "duration", ok: seq.duration > 0, detail: `${seq.duration} s` });
    return out;
  }
  if (target.aspect) {
    const ok = aspectMatches(seq.width, seq.height, target.aspect);
    out.push({ check: "aspect", ok, detail: `sequence ${seq.width}x${seq.height}, target ${target.aspect[0]}:${target.aspect[1]}` });
  }
  if (target.width && target.height) {
    const ok = seq.width >= target.width && seq.height >= target.height;
    out.push({ check: "resolution", ok, detail: ok ? `sequence ${seq.width}x${seq.height} >= ${target.width}x${target.height}` : `sequence ${seq.width}x${seq.height} is smaller than ${target.width}x${target.height}: the export is upscaled` });
  }
  if (target.max_duration) {
    out.push({ check: "duration", ok: seq.duration > 0 && seq.duration <= target.max_duration, detail: `${seq.duration} s (max ${target.max_duration} s)` });
  } else out.push({ check: "duration", ok: seq.duration > 0, detail: `${seq.duration} s` });
  if (target.max_fps && seq.fps) {
    out.push({ check: "fps", ok: seq.fps <= target.max_fps + 0.01, detail: `${seq.fps} fps (max ${target.max_fps})` });
  }
  return out;
}

/** A file-name-safe version of a name (Windows-forbidden characters replaced, trimmed). */
export function safeFileName(name: string, fallback = "untitled"): string {
  const s = String(name || "")
    // eslint-disable-next-line no-control-regex -- strips control characters from a file name on purpose
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^[\s.]+|[\s.]+$/g, "")
    .slice(0, 120);
  return s || fallback;
}

/** "<sequence> - <target>.<ext>" */
export function deliverableName(sequenceName: string, targetId: string, ext: string): string {
  return `${safeFileName(sequenceName)} - ${safeFileName(targetId)}.${ext.replace(/^\./, "")}`;
}

/** n evenly spaced times inside [0, duration - one frame], avoiding the very first and last frame. */
export function evenTimes(duration: number, count: number, fps = 30): number[] {
  const last = Math.max(0, duration - 1 / (fps || 30));
  if (count <= 1) return [Math.round((last / 2) * 1000) / 1000];
  const step = last / (count + 1);
  return Array.from({ length: count }, (_, i) => Math.round(step * (i + 1) * 1000) / 1000);
}

/** Columns x rows for a contact sheet of n images. */
export function gridFor(n: number): { cols: number; rows: number } {
  const cols = Math.min(4, Math.max(1, Math.ceil(Math.sqrt(n))));
  return { cols, rows: Math.max(1, Math.ceil(n / cols)) };
}
