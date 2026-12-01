/**
 * Delivery targets for check_delivery_spec. Deliberately small and conservative: each entry lists
 * only what the platform or standard actually requires, as accepted values. Sources: YouTube's
 * recommended upload encoding settings, Instagram/TikTok upload guidance (vertical 9:16), EBU/SMPTE
 * HD interlaced broadcast (1080i25 / 1080i29.97, upper field first, 48 kHz) and DCI 2K (2048x1080).
 */

export type FieldOrder = "progressive" | "upper_first" | "lower_first";

export interface DeliverySpec {
  label: string;
  width?: number;
  height?: number;
  /** Accepted frame rates (frames per second). */
  fps?: number[];
  pixel_aspect_ratio?: number;
  field_order?: FieldOrder;
  audio_sample_rate?: number[];
  audio_channels?: number[];
  min_duration?: number;
  max_duration?: number;
}

const WEB_FPS = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60];

export const DELIVERY_SPECS: Record<string, DeliverySpec> = {
  youtube_1080p: { label: "YouTube 1080p", width: 1920, height: 1080, fps: WEB_FPS, pixel_aspect_ratio: 1, field_order: "progressive", audio_sample_rate: [48000, 44100], audio_channels: [1, 2, 6], max_duration: 12 * 3600 },
  youtube_4k: { label: "YouTube 2160p (4K UHD)", width: 3840, height: 2160, fps: WEB_FPS, pixel_aspect_ratio: 1, field_order: "progressive", audio_sample_rate: [48000, 44100], audio_channels: [1, 2, 6], max_duration: 12 * 3600 },
  instagram_reel: { label: "Instagram Reel (9:16)", width: 1080, height: 1920, fps: WEB_FPS, pixel_aspect_ratio: 1, field_order: "progressive", audio_sample_rate: [48000, 44100], audio_channels: [1, 2], min_duration: 3, max_duration: 180 },
  tiktok: { label: "TikTok (9:16)", width: 1080, height: 1920, fps: WEB_FPS, pixel_aspect_ratio: 1, field_order: "progressive", audio_sample_rate: [48000, 44100], audio_channels: [1, 2], min_duration: 1, max_duration: 600 },
  broadcast_hd_25i: { label: "Broadcast HD 1080i25", width: 1920, height: 1080, fps: [25], pixel_aspect_ratio: 1, field_order: "upper_first", audio_sample_rate: [48000], audio_channels: [2, 4, 6, 8, 16] },
  broadcast_hd_2997i: { label: "Broadcast HD 1080i29.97", width: 1920, height: 1080, fps: [29.97], pixel_aspect_ratio: 1, field_order: "upper_first", audio_sample_rate: [48000], audio_channels: [2, 4, 6, 8, 16] },
  cinema_dci_2k: { label: "Cinema DCI 2K (flat container)", width: 2048, height: 1080, fps: [24, 25, 48], pixel_aspect_ratio: 1, field_order: "progressive", audio_sample_rate: [48000, 96000], audio_channels: [6, 8, 16] },
};

export const DELIVERY_TARGETS = Object.keys(DELIVERY_SPECS) as [string, ...string[]];

/** What check_delivery_spec reads from a sequence. */
export interface SequenceFacts {
  frame_width: number;
  frame_height: number;
  fps: number;
  pixel_aspect_ratio: string | number;
  field_type_id: number;
  audio_sample_rate: number;
  audio_channel_count: number;
  duration: number;
}

export interface SpecCheck {
  field: string;
  expected: unknown;
  actual: unknown;
  pass: boolean;
}

const FIELD_NAMES: FieldOrder[] = ["progressive", "upper_first", "lower_first"];

export function fieldOrderName(id: number): string {
  return FIELD_NAMES[id] ?? `unknown_${id}`;
}

/** "1:1", "0.9091", "10:11" or a number -> number. */
export function parsePar(v: string | number): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const m = /^\s*([\d.]+)\s*[:/]\s*([\d.]+)\s*$/.exec(v);
  if (m) {
    const d = Number(m[2]);
    return d ? Number(m[1]) / d : null;
  }
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

const fpsMatch = (actual: number, want: number) => Math.abs(actual - want) < 0.01;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

export function checkSpec(facts: SequenceFacts, spec: DeliverySpec): { pass: boolean; checks: SpecCheck[] } {
  const checks: SpecCheck[] = [];
  const add = (field: string, expected: unknown, actual: unknown, pass: boolean) => checks.push({ field, expected, actual, pass });
  if (spec.width !== undefined) add("frame_width", spec.width, facts.frame_width, facts.frame_width === spec.width);
  if (spec.height !== undefined) add("frame_height", spec.height, facts.frame_height, facts.frame_height === spec.height);
  if (spec.fps?.length) add("fps", spec.fps, r3(facts.fps), spec.fps.some((f) => fpsMatch(facts.fps, f)));
  if (spec.pixel_aspect_ratio !== undefined) {
    const par = parsePar(facts.pixel_aspect_ratio);
    add("pixel_aspect_ratio", spec.pixel_aspect_ratio, facts.pixel_aspect_ratio, par !== null && Math.abs(par - spec.pixel_aspect_ratio) < 0.001);
  }
  if (spec.field_order !== undefined) add("field_order", spec.field_order, fieldOrderName(facts.field_type_id), fieldOrderName(facts.field_type_id) === spec.field_order);
  if (spec.audio_sample_rate?.length) add("audio_sample_rate", spec.audio_sample_rate, facts.audio_sample_rate, spec.audio_sample_rate.includes(facts.audio_sample_rate));
  if (spec.audio_channels?.length) add("audio_channels", spec.audio_channels, facts.audio_channel_count, spec.audio_channels.includes(facts.audio_channel_count));
  if (spec.min_duration !== undefined) add("min_duration", spec.min_duration, r3(facts.duration), facts.duration >= spec.min_duration - 0.001);
  if (spec.max_duration !== undefined) add("max_duration", spec.max_duration, r3(facts.duration), facts.duration <= spec.max_duration + 0.001);
  return { pass: checks.every((c) => c.pass), checks };
}
