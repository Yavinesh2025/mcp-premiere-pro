// Unit tests for the pure parsing and signal functions of the "analysis" group, using output
// captured from ffmpeg / ffprobe 8.0.1 as fixtures, plus the process runner and the file guards.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  capList,
  clampRanges,
  concatListFile,
  estimateTempo,
  findEnvelopeOffset,
  findOnPath,
  hashFile,
  INSTALL_HINT,
  invertRanges,
  lastLogLines,
  levelDb,
  mediaKindOfExtension,
  offsetRanges,
  onsetStrength,
  parseBlackDetect,
  parseColor,
  parseCropDetect,
  parseEbur128Summary,
  parseFraction,
  parseFreezeDetect,
  parseLoudnormJson,
  parseNumber,
  parseProbeJson,
  parseSceneChanges,
  parseSilenceDetect,
  parseVersion,
  parseVolumeDetect,
  PcmEnvelope,
  pickOnsets,
  prepareOutput,
  requireFile,
  requireFolder,
  resamplePeaks,
  resolveBinaries,
  runProcess,
  shrinkRanges,
  spaceCuts,
  unionCropBoxes,
} from "../../src/lib/analysis-ffmpeg.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmcp-analysis-unit-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** Run `fn` and return the error it throws (or rejects with). */
async function caught(fn: () => unknown): Promise<any> {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected an error");
}

// ---- captured output --------------------------------------------------------------------------

const SILENCE_LOG = `Input #0, wav, from 'audio_gaps.wav':
  Duration: 00:00:10.00, bitrate: 1536 kb/s
  Stream #0:0: Audio: pcm_s16le ([1][0][0][0] / 0x0001), 48000 Hz, stereo, s16, 1536 kb/s
Output #0, null, to 'pipe:':
  Stream #0:0: Audio: pcm_s16le, 48000 Hz, stereo, s16, 1536 kb/s
[silencedetect @ 0000028a1ca70600] silence_start: 2.005333
[silencedetect @ 0000028a1ca70600] silence_end: 4.010792 | silence_duration: 2.005458
[silencedetect @ 0000028a1ca70600] silence_start: 6.016
[silencedetect @ 0000028a1ca70600] silence_end: 8.000187 | silence_duration: 1.984187
[out#0/null @ 0000028a1ca66700] video:0KiB audio:1875KiB subtitle:0KiB other streams:0KiB global headers:0KiB muxing overhead: unknown
size=N/A time=00:00:10.00 bitrate=N/A speed= 206x elapsed=0:00:00.04
`;

const SCENE_OUT = `frame:0    pts:30720   pts_time:2
lavfi.scene_score=1.000000
frame:1    pts:61440   pts_time:4
lavfi.scene_score=0.884497
`;

const BLACK_LOG = `[blackdetect @ 0000024850f6e8c0] black_start:2 black_end:4 black_duration:2
[blackdetect @ 0000024850f6e8c0] black_start:10.5 black_end:10.9 black_duration:0.4
`;

const FREEZE_LOG = `[freezedetect @ 0000026f951a4a40] lavfi.freezedetect.freeze_start: 2
[freezedetect @ 0000026f951a4a40] lavfi.freezedetect.freeze_duration: 2
[freezedetect @ 0000026f951a4a40] lavfi.freezedetect.freeze_end: 4
[freezedetect @ 0000026f951a4a40] lavfi.freezedetect.freeze_start: 4
`;

const EBUR128_LOG = `      handler_name    : SoundHandler
[Parsed_ebur128_0 @ 00000228e98c6680] Summary:

  Integrated loudness:
    I:         -21.8 LUFS
    Threshold: -31.8 LUFS

  Loudness range:
    LRA:         0.0 LU
    Threshold: -41.8 LUFS
    LRA low:   -21.8 LUFS
    LRA high:  -21.8 LUFS

  True peak:
    Peak:      -20.7 dBFS
[out#0/null @ 00000228e9bb1a00] video:0KiB audio:1128KiB subtitle:0KiB other streams:0KiB global headers:0KiB muxing overhead: unknown
`;

const EBUR128_SILENT_LOG = `[Parsed_ebur128_0 @ 0000] Summary:

  Integrated loudness:
    I:         -70.0 LUFS
    Threshold:   0.0 LUFS

  Loudness range:
    LRA:         0.0 LU
    Threshold:   0.0 LUFS
    LRA low:     0.0 LUFS
    LRA high:    0.0 LUFS

  True peak:
    Peak:       -inf dBFS
`;

const VOLUME_LOG = `[Parsed_volumedetect_0 @ 000001b282ffe4c0] n_samples: 0
[Parsed_volumedetect_0 @ 000001b281116640] n_samples: 577536
[Parsed_volumedetect_0 @ 000001b281116640] mean_volume: -24.1 dB
[Parsed_volumedetect_0 @ 000001b281116640] max_volume: -20.7 dB
[Parsed_volumedetect_0 @ 000001b281116640] histogram_20db: 6078
`;

const LOUDNORM_LOG = `      vendor_id       : [0][0][0][0]
[Parsed_loudnorm_0 @ 000001e5b3036680]
{
	"input_i" : "-21.84",
	"input_tp" : "-20.74",
	"input_lra" : "0.00",
	"input_thresh" : "-31.84",
	"output_i" : "-15.97",
	"output_tp" : "-14.91",
	"output_lra" : "0.00",
	"output_thresh" : "-25.97",
	"normalization_type" : "dynamic",
	"target_offset" : "-0.03"
}
[out#0/null @ 000001e5b4a31440] video:0KiB audio:4512KiB subtitle:0KiB other streams:0KiB global headers:0KiB muxing overhead: unknown
`;

const CROP_LOG = `[Parsed_cropdetect_0 @ 0000021472e26c00] x1:0 x2:1279 y1:0 y2:719 w:1280 h:720 x:0 y:0 pts:1536 t:0.100000 limit:24.000000 crop=1280:720:0:0
[Parsed_cropdetect_0 @ 0000021472e26c00] x1:0 x2:1279 y1:90 y2:629 w:1280 h:540 x:0 y:90 pts:2048 t:0.133333 limit:24.000000 crop=1280:540:0:90
`;

const PROBE_VIDEO = JSON.stringify({
  streams: [
    {
      index: 0, codec_name: "h264", codec_long_name: "H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10", profile: "High", codec_type: "video",
      width: 1280, height: 720, sample_aspect_ratio: "1:1", display_aspect_ratio: "16:9", pix_fmt: "yuv420p", field_order: "progressive",
      r_frame_rate: "30/1", avg_frame_rate: "30/1", start_time: "0.000000", duration: "6.000000", bit_rate: "2980612", bits_per_raw_sample: "8", nb_frames: "180",
      disposition: { default: 1, attached_pic: 0 }, tags: { language: "und", handler_name: "VideoHandler" },
    },
    {
      index: 1, codec_name: "aac", codec_long_name: "AAC (Advanced Audio Coding)", profile: "LC", codec_type: "audio", sample_fmt: "fltp", sample_rate: "48000",
      channels: 2, channel_layout: "stereo", bits_per_sample: 0, r_frame_rate: "0/0", avg_frame_rate: "0/0", duration: "6.000000", bit_rate: "127922", nb_frames: "283",
      disposition: { default: 1, attached_pic: 0 }, tags: { language: "eng", handler_name: "SoundHandler" },
    },
  ],
  format: {
    filename: "video_a.mp4", nb_streams: 2, format_name: "mov,mp4,m4a,3gp,3g2,mj2", format_long_name: "QuickTime / MOV", start_time: "0.000000",
    duration: "6.000000", size: "2343499", bit_rate: "3124665", tags: { major_brand: "isom", encoder: "Lavf62.3.100" },
  },
});

const PROBE_PHONE = JSON.stringify({
  streams: [
    {
      index: 0, codec_name: "hevc", codec_type: "video", width: 3840, height: 2160, pix_fmt: "yuv420p10le", r_frame_rate: "30000/1001", avg_frame_rate: "30000/1001",
      duration: "12.512500", color_space: "bt2020nc", color_transfer: "arib-std-b67", color_primaries: "bt2020", color_range: "tv",
      side_data_list: [{ side_data_type: "Display Matrix", displaymatrix: "...", rotation: -90 }], tags: { creation_time: "2026-05-01T10:00:00.000000Z" },
    },
    { index: 1, codec_name: "pcm_s24le", codec_type: "audio", sample_rate: "48000", channels: 6, channel_layout: "5.1", bits_per_sample: 24 },
    { index: 2, codec_name: "mjpeg", codec_type: "video", width: 320, height: 180, disposition: { attached_pic: 1 } },
    { index: 3, codec_type: "data", codec_tag_string: "tmcd", tags: { timecode: "01:00:00;00" } },
  ],
  format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "12.512500", size: "90000000", bit_rate: "57542000", tags: { creation_time: "2026-05-01T10:00:00.000000Z" } },
});

const PROBE_STILL = JSON.stringify({
  streams: [{ index: 0, codec_name: "png", codec_type: "video", width: 1920, height: 1080, pix_fmt: "rgb24", r_frame_rate: "25/1", avg_frame_rate: "25/1" }],
  format: { format_name: "png_pipe", format_long_name: "piped png sequence", size: "8659" },
});

// ---- parsers ------------------------------------------------------------------------------------

describe("small parsers", () => {
  it("reads the version from the first line of -version", () => {
    expect(parseVersion("ffmpeg version 8.0.1-full_build-www.gyan.dev Copyright (c) 2000-2025 the FFmpeg developers\nbuilt with gcc")).toBe("8.0.1-full_build-www.gyan.dev");
    expect(parseVersion("ffprobe version n6.1 Copyright")).toBe("n6.1");
    expect(parseVersion("command not found")).toBeNull();
    expect(parseVersion("")).toBeNull();
  });

  it("parses frame-rate fractions", () => {
    expect(parseFraction("30/1")).toBe(30);
    expect(parseFraction("30000/1001")).toBeCloseTo(29.97, 2);
    expect(parseFraction("25")).toBe(25);
    expect(parseFraction("0/0")).toBeNull();
    expect(parseFraction("abc")).toBeNull();
    expect(parseFraction(undefined)).toBeNull();
  });

  it("parses numbers and rejects ffmpeg's non-numbers", () => {
    expect(parseNumber("-21.8")).toBe(-21.8);
    expect(parseNumber(" 1e-3 ")).toBe(0.001);
    expect(parseNumber("-inf")).toBeNull();
    expect(parseNumber("nan")).toBeNull();
    expect(parseNumber("N/A")).toBeNull();
    expect(parseNumber("")).toBeNull();
  });

  it("parses colours", () => {
    expect(parseColor("#ff8800")).toBe("0xFF8800");
    expect(parseColor("FF8800")).toBe("0xFF8800");
    expect(parseColor("#f80")).toBe("0xFF8800");
    expect(parseColor([0, 128, 255])).toBe("0x0080FF");
    expect(parseColor("red; rm -rf")).toBeNull();
    expect(parseColor([0, 0, 256])).toBeNull();
    expect(parseColor([0, 0])).toBeNull();
    expect(parseColor(12)).toBeNull();
  });

  it("classifies files by extension", () => {
    expect(mediaKindOfExtension(".MP4")).toBe("video");
    expect(mediaKindOfExtension("mxf")).toBe("video");
    expect(mediaKindOfExtension("wav")).toBe("audio");
    expect(mediaKindOfExtension(".png")).toBe("image");
    expect(mediaKindOfExtension("prproj")).toBeNull();
    expect(mediaKindOfExtension("")).toBeNull();
  });

  it("writes a concat list that survives quotes and backslashes in paths", () => {
    expect(concatListFile(["C:\\My Clips\\it's a take.mp4", "/media/b.mp4"])).toBe("file 'C:/My Clips/it'\\''s a take.mp4'\nfile '/media/b.mp4'\n");
  });

  it("caps long lists and says so", () => {
    expect(capList([1, 2, 3], 5)).toEqual({ items: [1, 2, 3], total: 3, truncated: false });
    expect(capList([1, 2, 3], 2)).toEqual({ items: [1, 2], total: 3, truncated: true });
  });

  it("keeps the last meaningful log lines for error messages", () => {
    const log = "Input #0\n[in#0 @ 0x1] Error opening input: Invalid data found when processing input\nError opening input file bad.mp4.\nsize=N/A time=00:00:00.00\n";
    expect(lastLogLines(log, 2)).toBe("[in#0 @ 0x1] Error opening input: Invalid data found when processing input | Error opening input file bad.mp4.");
    expect(lastLogLines("")).toBe("");
  });
});

describe("parseProbeJson", () => {
  it("describes a video file with audio", () => {
    const info = parseProbeJson(PROBE_VIDEO);
    expect(info).toMatchObject({ container: "mov,mp4,m4a,3gp,3g2,mj2", duration: 6, size_bytes: 2343499, bit_rate: 3124665, is_still_image: false, stream_count: 2, video_stream_count: 1, audio_stream_count: 1, timecode: null });
    expect(info.streams[0]).toMatchObject({ type: "video", codec: "h264", profile: "High", width: 1280, height: 720, fps: 30, frame_rate: "30/1", frame_count: 180, pixel_format: "yuv420p", bit_depth: 8, rotation: 0, field_order: "progressive", is_default: true });
    expect(info.streams[0].language).toBeUndefined();
    expect(info.streams[1]).toMatchObject({ type: "audio", codec: "aac", sample_rate: 48000, channels: 2, channel_layout: "stereo", sample_format: "fltp", language: "eng", duration: 6 });
  });

  it("reads rotation, bit depth, HDR colour, timecode and ignores cover art", () => {
    const info = parseProbeJson(PROBE_PHONE);
    const v = info.streams[0];
    expect(v).toMatchObject({ codec: "hevc", width: 3840, height: 2160, rotation: 90, display_width: 2160, display_height: 3840, bit_depth: 10, color_transfer: "arib-std-b67", color_primaries: "bt2020" });
    expect(v.fps).toBeCloseTo(29.97, 2);
    expect(info.video_stream_count).toBe(1);
    expect(info.streams[2].is_attached_picture).toBe(true);
    expect(info.streams[1]).toMatchObject({ channels: 6, channel_layout: "5.1", bits_per_sample: 24 });
    expect(info.timecode).toBe("01:00:00;00");
    expect(info.creation_time).toBe("2026-05-01T10:00:00.000000Z");
    expect(info.duration).toBe(12.513);
  });

  it("recognises a still image and gives it no duration", () => {
    const info = parseProbeJson(PROBE_STILL);
    expect(info).toMatchObject({ is_still_image: true, duration: null, video_stream_count: 1, audio_stream_count: 0, container: "png_pipe" });
    expect(info.streams[0]).toMatchObject({ width: 1920, height: 1080, codec: "png" });
  });

  it("fails with FFMPEG_FAILED on output that is not JSON", async () => {
    const err = await caught(() => parseProbeJson("not json"));
    expect(err.code).toBe("FFMPEG_FAILED");
  });

  it("copes with an empty probe", () => {
    expect(parseProbeJson("{}")).toMatchObject({ container: null, duration: null, stream_count: 0, streams: [] });
  });
});

describe("silence ranges", () => {
  it("parses silencedetect output", () => {
    expect(parseSilenceDetect(SILENCE_LOG, 10)).toEqual([
      { start: 2.005, end: 4.011, duration: 2.006 },
      { start: 6.016, end: 8, duration: 1.984 },
    ]);
  });

  it("closes a silence that runs to the end of the file", () => {
    const log = "[silencedetect @ 0x1] silence_start: 7.5\n";
    expect(parseSilenceDetect(log, 10)).toEqual([{ start: 7.5, end: 10, duration: 2.5 }]);
    expect(parseSilenceDetect(log)).toEqual([]);
  });

  it("clamps a slightly negative start and handles an end without a start", () => {
    expect(parseSilenceDetect("silence_start: -0.000021\nsilence_end: 1.5 | silence_duration: 1.500021\n")).toEqual([{ start: 0, end: 1.5, duration: 1.5 }]);
    expect(parseSilenceDetect("silence_end: 3 | silence_duration: 1\n")).toEqual([{ start: 2, end: 3, duration: 1 }]);
    expect(parseSilenceDetect("")).toEqual([]);
  });

  it("inverts ranges into the non-silent parts", () => {
    const silent = parseSilenceDetect(SILENCE_LOG, 10);
    expect(invertRanges(silent, 0, 10)).toEqual([
      { start: 0, end: 2.005, duration: 2.005 },
      { start: 4.011, end: 6.016, duration: 2.005 },
      { start: 8, end: 10, duration: 2 },
    ]);
    expect(invertRanges([], 0, 5)).toEqual([{ start: 0, end: 5, duration: 5 }]);
    expect(invertRanges([{ start: 0, end: 5, duration: 5 }], 0, 5)).toEqual([]);
    expect(invertRanges([{ start: 0, end: 1, duration: 1 }, { start: 1.2, end: 3, duration: 1.8 }], 0, 4, 0.5)).toEqual([{ start: 3, end: 4, duration: 1 }]);
  });

  it("shrinks ranges by a padding, except at the edges of the analysed part", () => {
    const ranges = [{ start: 0, end: 2, duration: 2 }, { start: 4, end: 4.3, duration: 0.3 }, { start: 6, end: 10, duration: 4 }];
    expect(shrinkRanges(ranges, 0.2, { from: 0, to: 10 })).toEqual([{ start: 0, end: 1.8, duration: 1.8 }, { start: 6.2, end: 10, duration: 3.8 }]);
    expect(shrinkRanges(ranges, 0.1)).toEqual([{ start: 0.1, end: 1.9, duration: 1.8 }, { start: 4.1, end: 4.2, duration: 0.1 }, { start: 6.1, end: 9.9, duration: 3.8 }]);
    expect(shrinkRanges(ranges, 0)).toBe(ranges);
  });

  it("offsets and clamps ranges", () => {
    expect(offsetRanges([{ start: 1, end: 2, duration: 1 }], 3)).toEqual([{ start: 4, end: 5, duration: 1 }]);
    expect(clampRanges([{ start: -1, end: 2, duration: 3 }, { start: 5, end: 9, duration: 4 }, { start: 12, end: 13, duration: 1 }], 0, 6)).toEqual([{ start: 0, end: 2, duration: 2 }, { start: 5, end: 6, duration: 1 }]);
  });
});

describe("video detectors", () => {
  it("parses scene changes with their scores", () => {
    expect(parseSceneChanges(SCENE_OUT)).toEqual([{ time: 2, score: 1 }, { time: 4, score: 0.8845 }]);
    expect(parseSceneChanges("")).toEqual([]);
    expect(parseSceneChanges("frame:0 pts:1 pts_time:1.5\n")).toEqual([{ time: 1.5, score: null }]);
  });

  it("drops cuts that follow too closely", () => {
    const cuts = [{ time: 1, score: 0.5 }, { time: 1.1, score: 0.9 }, { time: 2, score: 0.4 }];
    expect(spaceCuts(cuts, 0.25)).toEqual([{ time: 1, score: 0.5 }, { time: 2, score: 0.4 }]);
    expect(spaceCuts(cuts, 0)).toBe(cuts);
  });

  it("parses blackdetect output", () => {
    expect(parseBlackDetect(BLACK_LOG)).toEqual([{ start: 2, end: 4, duration: 2 }, { start: 10.5, end: 10.9, duration: 0.4 }]);
    expect(parseBlackDetect("nothing here")).toEqual([]);
  });

  it("parses freezedetect output and closes a freeze that runs to the end", () => {
    expect(parseFreezeDetect(FREEZE_LOG, 6)).toEqual([{ start: 2, end: 4, duration: 2 }, { start: 4, end: 6, duration: 2 }]);
    expect(parseFreezeDetect(FREEZE_LOG)).toEqual([{ start: 2, end: 4, duration: 2 }]);
  });

  it("parses cropdetect output and unions boxes", () => {
    expect(parseCropDetect(CROP_LOG)).toEqual({ width: 1280, height: 540, x: 0, y: 90 });
    expect(parseCropDetect("")).toBeNull();
    expect(unionCropBoxes([{ width: 1280, height: 540, x: 0, y: 90 }, { width: 1000, height: 560, x: 140, y: 80 }])).toEqual({ width: 1280, height: 560, x: 0, y: 80 });
    expect(unionCropBoxes([])).toBeNull();
  });
});

describe("audio level parsers", () => {
  it("parses the EBU R128 summary", () => {
    expect(parseEbur128Summary(EBUR128_LOG)).toEqual({ integrated_lufs: -21.8, integrated_threshold_lufs: -31.8, loudness_range_lu: 0, lra_low_lufs: -21.8, lra_high_lufs: -21.8, true_peak_dbtp: -20.7 });
  });

  it("reports a silent file as -70 LUFS with no peak", () => {
    expect(parseEbur128Summary(EBUR128_SILENT_LOG)).toMatchObject({ integrated_lufs: -70, true_peak_dbtp: null });
  });

  it("returns null without a summary", () => {
    expect(parseEbur128Summary("Error opening input")).toBeNull();
  });

  it("parses volumedetect and skips the empty first block", () => {
    expect(parseVolumeDetect(VOLUME_LOG)).toEqual({ mean_volume_db: -24.1, max_volume_db: -20.7, samples: 577536 });
    expect(parseVolumeDetect("[Parsed_volumedetect_0 @ 0x1] n_samples: 0\n")).toBeNull();
  });

  it("parses the loudnorm JSON block", () => {
    expect(parseLoudnormJson(LOUDNORM_LOG)).toEqual({
      input_i: -21.84, input_tp: -20.74, input_lra: 0, input_thresh: -31.84, output_i: -15.97, output_tp: -14.91, output_lra: 0, output_thresh: -25.97, normalization_type: "dynamic", target_offset: -0.03,
    });
    expect(parseLoudnormJson('{\n"input_i" : "-inf",\n"input_tp" : "-inf"\n}')).toMatchObject({ input_i: null, input_tp: null });
    expect(parseLoudnormJson("no json")).toBeNull();
  });
});

// ---- signal maths -------------------------------------------------------------------------------

/** 16-bit PCM buffer from sample values in -1..1. */
function pcm(samples: number[]): Buffer {
  const buf = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32768))), i * 2));
  return buf;
}

/** Per-hop RMS of a click track: a short burst at every multiple of `period` seconds. */
function clickTrack(seconds: number, period: number, hopSeconds = 0.01): number[] {
  const n = Math.round(seconds / hopSeconds);
  const every = Math.round(period / hopSeconds);
  const out: number[] = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const phase = i % every;
    if (phase < 6) out[i] = 0.5 * Math.exp(-phase / 3);
  }
  return out;
}

/** Deterministic pseudo-random numbers 0-1. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

describe("PcmEnvelope", () => {
  it("reports peak and RMS per hop", () => {
    const env = new PcmEnvelope(4);
    env.push(pcm([0.5, -0.5, 0.5, -0.5, 0, 0, 0, 0, 0.25]));
    env.finish();
    expect(env.peaks.length).toBe(3);
    expect(env.peaks[0]).toBeCloseTo(0.5, 3);
    expect(env.rms[0]).toBeCloseTo(0.5, 3);
    expect(env.peaks[1]).toBe(0);
    expect(env.peaks[2]).toBeCloseTo(0.25, 3);
    expect(env.frames).toBe(9);
  });

  it("gives the same result however the stream is chunked, including split samples", () => {
    const rand = rng(7);
    const samples = Array.from({ length: 1001 }, () => rand() * 2 - 1);
    const whole = new PcmEnvelope(50);
    whole.push(pcm(samples));
    whole.finish();
    const buf = pcm(samples);
    const pieces = new PcmEnvelope(50);
    for (let at = 0; at < buf.length; ) {
      const size = 1 + Math.floor(rand() * 37); // odd sizes split samples in half
      pieces.push(buf.subarray(at, at + size));
      at += size;
    }
    pieces.finish();
    expect(pieces.peaks).toEqual(whole.peaks);
    expect(pieces.rms).toEqual(whole.rms);
    expect(whole.peaks.length).toBe(21);
  });

  it("takes the peak over all channels of interleaved audio", () => {
    const env = new PcmEnvelope(2, 2);
    env.push(pcm([0.1, 0.9, 0.1, 0, /* next hop */ 0, 0, 0.2, 0]));
    env.finish();
    expect(env.peaks.map((v) => Math.round(v * 10) / 10)).toEqual([0.9, 0.2]);
    expect(env.frames).toBe(4);
  });

  it("clamps full-scale negative samples to 1", () => {
    const env = new PcmEnvelope(1);
    env.push(pcm([-1]));
    expect(env.finish().peaks).toEqual([1]);
  });
});

describe("resamplePeaks", () => {
  it("keeps the maximum of each bucket", () => {
    expect(resamplePeaks([0, 1, 0, 0, 0.5, 0.2, 0, 0], 4)).toEqual([1, 0, 0.5, 0]);
  });
  it("stretches short input and handles empty input", () => {
    expect(resamplePeaks([0.3, 0.6], 4)).toEqual([0.3, 0.3, 0.6, 0.6]);
    expect(resamplePeaks([], 3)).toEqual([0, 0, 0]);
    expect(resamplePeaks([1, 2], 0)).toEqual([]);
  });
});

describe("beat detection", () => {
  it("finds every click of a 120 BPM click track and its tempo", () => {
    const strength = onsetStrength(clickTrack(10, 0.5));
    const onsets = pickOnsets(strength, 0.01);
    expect(onsets.map((o) => o.time)).toEqual(Array.from({ length: 20 }, (_, i) => i * 0.5));
    expect(onsets.every((o) => o.strength > 0.9)).toBe(true);
    expect(estimateTempo(strength, 0.01)).toMatchObject({ bpm: 120 });
    expect(estimateTempo(strength, 0.01)!.confidence).toBeGreaterThan(0.9);
  });

  it("estimates other tempi", () => {
    expect(estimateTempo(onsetStrength(clickTrack(20, 0.6)), 0.01)!.bpm).toBeCloseTo(100, 0);
    expect(estimateTempo(onsetStrength(clickTrack(20, 0.4)), 0.01)!.bpm).toBeCloseTo(150, 0);
  });

  it("does not report an onset at the start when the audio does not start from silence", () => {
    const rms = clickTrack(4, 0.5);
    expect(pickOnsets(onsetStrength(rms, false), 0.01).map((o) => o.time)).toEqual([0.5, 1, 1.5, 2, 2.5, 3, 3.5]);
  });

  it("honours the minimum spacing, keeping the stronger onset", () => {
    const rms = clickTrack(4, 0.5);
    // A weaker extra hit 0.1 s after every click.
    for (let i = 10; i < rms.length; i += 50) rms[i] = 0.2;
    const strength = onsetStrength(rms);
    expect(pickOnsets(strength, 0.01, { minSpacing: 0.25, sensitivity: 1 }).map((o) => o.time)).toEqual([0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5]);
    expect(pickOnsets(strength, 0.01, { minSpacing: 0.05, sensitivity: 1 }).length).toBe(16);
    expect(pickOnsets(strength, 0.01, { minSpacing: 0.9 }).map((o) => o.time)).toEqual([0, 1, 2, 3]);
  });

  it("returns nothing for silence or a steady tone", () => {
    expect(pickOnsets(onsetStrength(new Array(500).fill(0)), 0.01)).toEqual([]);
    expect(estimateTempo(onsetStrength(new Array(500).fill(0)), 0.01)).toBeNull();
    expect(pickOnsets(onsetStrength(new Array(500).fill(0.3), false), 0.01)).toEqual([]);
    expect(estimateTempo([], 0.01)).toBeNull();
  });
});

describe("findEnvelopeOffset", () => {
  const envelope = (n: number, seed: number): number[] => {
    const rand = rng(seed);
    const out: number[] = [];
    let level = 0;
    for (let i = 0; i < n; i++) {
      if (i % 12 === 0) level = rand() < 0.4 ? 0.0001 : 0.02 + rand() * 0.5;
      out.push(level);
    }
    return out;
  };

  it("finds a positive offset (the other recording started later)", () => {
    const ref = envelope(2000, 3);
    const other = ref.slice(237, 1500).map((v) => v * 0.3); // quieter copy, starts 2.37 s in
    const m = findEnvelopeOffset(levelDb(ref), levelDb(other), 0.01, 10)!;
    expect(m.offset).toBeCloseTo(2.37, 2);
    expect(m.score).toBeGreaterThan(0.5);
    expect(m.score).toBeGreaterThan(m.runner_up_score);
  });

  it("finds a negative offset (the other recording started earlier)", () => {
    const other = envelope(2000, 5);
    const ref = other.slice(150);
    expect(findEnvelopeOffset(levelDb(ref), levelDb(other), 0.01, 10)!.offset).toBeCloseTo(-1.5, 2);
  });

  it("does not look beyond the maximum offset", () => {
    const ref = envelope(3000, 9);
    const other = ref.slice(1000);
    const m = findEnvelopeOffset(levelDb(ref), levelDb(other), 0.01, 2)!;
    expect(Math.abs(m.offset)).toBeLessThanOrEqual(2.01);
  });

  it("uses the coarse search on long inputs and still lands on the exact offset", () => {
    const ref = envelope(40000, 11);
    const other = ref.slice(4321, 34321);
    const m = findEnvelopeOffset(levelDb(ref), levelDb(other), 0.01, 60)!;
    expect(m.offset).toBeCloseTo(43.21, 2);
  });

  it("returns null when there is nothing to compare", () => {
    expect(findEnvelopeOffset(new Array(100).fill(-20), levelDb(envelope(100, 1)), 0.01, 1)).toBeNull();
    expect(findEnvelopeOffset([], [], 0.01, 1)).toBeNull();
  });
});

// ---- binaries and the process runner ------------------------------------------------------------

describe("resolveBinaries", () => {
  it("defaults to the names on PATH", () => {
    expect(resolveBinaries({})).toEqual({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
  });

  it("honours PMCP_FFMPEG and PMCP_FFPROBE", () => {
    expect(resolveBinaries({ PMCP_FFMPEG: " /opt/ff/ffmpeg ", PMCP_FFPROBE: "/opt/ff/ffprobe" })).toEqual({ ffmpeg: "/opt/ff/ffmpeg", ffprobe: "/opt/ff/ffprobe" });
  });

  it("uses the ffprobe next to PMCP_FFMPEG when only that is set", () => {
    const ext = process.platform === "win32" ? ".exe" : "";
    const dir = fs.mkdtempSync(path.join(tmp, "bin-"));
    fs.writeFileSync(path.join(dir, "ffmpeg" + ext), "");
    expect(resolveBinaries({ PMCP_FFMPEG: path.join(dir, "ffmpeg" + ext) }).ffprobe).toBe("ffprobe");
    fs.writeFileSync(path.join(dir, "ffprobe" + ext), "");
    expect(resolveBinaries({ PMCP_FFMPEG: path.join(dir, "ffmpeg" + ext) }).ffprobe).toBe(path.join(dir, "ffprobe" + ext));
  });

  it("finds a program by full path or on PATH", () => {
    expect(findOnPath(process.execPath)).toBe(path.resolve(process.execPath));
    const name = path.basename(process.execPath).replace(/\.exe$/i, "");
    expect(findOnPath(name, { PATH: path.dirname(process.execPath), PATHEXT: ".EXE" })?.toLowerCase()).toBe(process.execPath.toLowerCase());
    expect(findOnPath("pmcp-no-such-program-xyz")).toBeNull();
    expect(findOnPath(name, { PATH: "" })).toBeNull();
  });
});

describe("runProcess", () => {
  const node = process.execPath;

  it("fails with FFMPEG_NOT_FOUND and an install hint when the program does not exist", async () => {
    const err = await caught(() => runProcess(path.join(tmp, "no-such-ffmpeg"), ["-version"]));
    expect(err.code).toBe("FFMPEG_NOT_FOUND");
    expect(err.hint).toBe(INSTALL_HINT);
    expect(err.hint).toMatch(/install/i);
    const bare = await caught(() => runProcess("pmcp-no-such-program-xyz", []));
    expect(bare.code).toBe("FFMPEG_NOT_FOUND");
  });

  it("passes arguments verbatim, without a shell", async () => {
    const tricky = ["C:\\My Clips\\it's \"take\" 1.mp4", "a b", "$HOME %PATH% & | ; > `x`", ""];
    const r = await runProcess(node, ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", ...tricky]);
    expect(JSON.parse(r.stdout)).toEqual(tricky);
  });

  it("collects stdout and stderr separately", async () => {
    const r = await runProcess(node, ["-e", "process.stdout.write('out'); process.stderr.write('err')"]);
    expect(r.stdout).toBe("out");
    expect(r.stderr).toBe("err");
  });

  it("kills the process on timeout and fails with TIMEOUT", async () => {
    const started = Date.now();
    const err = await caught(() => runProcess(node, ["-e", "setTimeout(() => {}, 30000)"], { timeoutMs: 400 }));
    expect(err.code).toBe("TIMEOUT");
    expect(Date.now() - started).toBeLessThan(10000);
  });

  // ffmpeg from scoop/chocolatey is a launcher that starts the real program as a child process.
  it.runIf(process.platform === "win32")("also kills the processes the program started (Windows launchers)", async () => {
    const parent = "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit' }); process.stdout.write(String(c.pid)); setTimeout(() => {}, 30000);";
    let pid = 0;
    const started = Date.now();
    const err = await caught(() => runProcess(node, ["-e", parent], { timeoutMs: 1500, onStdout: (chunk) => (pid = Number(chunk.toString())) }));
    expect(err.code).toBe("TIMEOUT");
    expect(Date.now() - started).toBeLessThan(6000); // did not have to fall back to the 5 s grace period
    expect(pid).toBeGreaterThan(0);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 20 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
    expect(alive()).toBe(false);
  });

  it("fails with FFMPEG_FAILED and the last error lines on a non-zero exit", async () => {
    const err = await caught(() => runProcess(node, ["-e", "console.error('Invalid data found when processing input'); process.exit(3)"]));
    expect(err.code).toBe("FFMPEG_FAILED");
    expect(err.message).toContain("exit code 3");
    expect(err.message).toContain("Invalid data found");
  });

  it("streams stdout to a callback", async () => {
    let bytes = 0;
    const r = await runProcess(node, ["-e", "process.stdout.write(Buffer.alloc(300000, 1))"], { onStdout: (chunk) => (bytes += chunk.length) });
    expect(bytes).toBe(300000);
    expect(r.stdout).toBe("");
  });

  it("caps collected output", async () => {
    const r = await runProcess(node, ["-e", "process.stdout.write(Buffer.alloc(2000000, 97))"], { maxBytes: 100000 });
    expect(r.stdout.length).toBeLessThan(2000000);
    expect(r.stdout.length).toBeGreaterThanOrEqual(100000);
  });
});

// ---- file guards --------------------------------------------------------------------------------

describe("file guards", () => {
  const existing = path.join(tmp, "in put's.wav");
  fs.writeFileSync(existing, "abc");

  it("requires an existing absolute file", async () => {
    expect(requireFile(existing)).toBe(existing);
    expect((await caught(() => requireFile(path.join(tmp, "missing.wav")))).code).toBe("FILE_NOT_FOUND");
    expect((await caught(() => requireFile(tmp))).code).toBe("FILE_NOT_FOUND");
    expect((await caught(() => requireFile("relative.wav"))).code).toBe("BAD_ARGS");
    expect((await caught(() => requireFile(""))).code).toBe("BAD_ARGS");
    expect((await caught(() => requireFile(undefined))).code).toBe("BAD_ARGS");
  });

  it("requires an existing absolute folder", async () => {
    expect(requireFolder(tmp)).toBe(tmp);
    expect((await caught(() => requireFolder(existing))).code).toBe("FILE_NOT_FOUND");
    expect((await caught(() => requireFolder(path.join(tmp, "nope")))).code).toBe("FILE_NOT_FOUND");
    expect((await caught(() => requireFolder("nope"))).code).toBe("BAD_ARGS");
  });

  it("refuses to overwrite an existing output unless asked", async () => {
    const err = await caught(() => prepareOutput(existing));
    expect(err.code).toBe("FILE_EXISTS");
    expect(err.hint).toMatch(/overwrite/);
    expect(fs.readFileSync(existing, "utf8")).toBe("abc");
  });

  it("never lets the output be an input, validates the extension and the path", async () => {
    expect((await caught(() => prepareOutput(existing, { overwrite: true, inputs: [existing] }))).code).toBe("BAD_ARGS");
    if (process.platform === "win32") expect((await caught(() => prepareOutput(existing.toUpperCase(), { overwrite: true, inputs: [existing] }))).code).toBe("BAD_ARGS");
    expect((await caught(() => prepareOutput(path.join(tmp, "x.mp3"), { extensions: ["wav"] }))).code).toBe("BAD_ARGS");
    expect((await caught(() => prepareOutput(path.join(tmp, "noext")))).code).toBe("BAD_ARGS");
    expect((await caught(() => prepareOutput("relative.wav"))).code).toBe("BAD_ARGS");
    const folder = path.join(tmp, "folder.wav");
    fs.mkdirSync(folder);
    expect((await caught(() => prepareOutput(folder, { overwrite: true }))).code).toBe("BAD_ARGS");
  });

  it("writes through a temporary sibling and moves it into place on commit", () => {
    const final = path.join(tmp, "new folder", "out.wav");
    const target = prepareOutput(final);
    expect(path.dirname(target.tempPath)).toBe(path.dirname(final));
    expect(path.extname(target.tempPath)).toBe(".wav");
    expect(target.tempPath).not.toBe(final);
    expect(fs.existsSync(final)).toBe(false);
    fs.writeFileSync(target.tempPath, "data");
    target.commit();
    expect(fs.readFileSync(final, "utf8")).toBe("data");
    expect(fs.existsSync(target.tempPath)).toBe(false);
  });

  it("replaces an existing file only on commit, and keeps it when the run fails", async () => {
    const final = path.join(tmp, "replace.wav");
    fs.writeFileSync(final, "old");
    const failed = prepareOutput(final, { overwrite: true });
    fs.writeFileSync(failed.tempPath, "partial");
    failed.discard();
    expect(fs.readFileSync(final, "utf8")).toBe("old");
    expect(fs.existsSync(failed.tempPath)).toBe(false);

    const empty = prepareOutput(final, { overwrite: true });
    expect((await caught(() => empty.commit())).code).toBe("FFMPEG_FAILED");
    expect(fs.readFileSync(final, "utf8")).toBe("old");

    const ok = prepareOutput(final, { overwrite: true });
    fs.writeFileSync(ok.tempPath, "new");
    ok.commit();
    expect(fs.readFileSync(final, "utf8")).toBe("new");
  });

  it("hashes files", async () => {
    expect(await hashFile(existing, "md5")).toBe("900150983cd24fb0d6963f7d28e17f72");
    expect(await hashFile(existing, "sha256")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(await hashFile(existing, "md5", 1)).toBe("0cc175b9c0f1b6a831c399e269772661");
  });
});
