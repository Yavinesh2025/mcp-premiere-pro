// Live spec for group "analysis": media-file analysis and preparation with ffmpeg/ffprobe.
// These tools work on file paths, not on the Premiere project, so the spec only needs the
// fixture files (t.media) and an output folder (t.out).
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function ffmpeg(args) {
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: ["ignore", "ignore", "inherit"] });
}

/** Average colour of an image as [r, g, b], read back with ffmpeg. */
function averageColor(file) {
  const buf = execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", file, "-vf", "scale=1:1", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
  return [buf[0], buf[1], buf[2]];
}

const JPEG_MAGIC = "/9j/";
const PNG_MAGIC = "iVBORw0KGgo";

export default async function (t) {
  const m = t.media;
  const missing = t.out("does not exist.mp4");

  // ---- extra fixtures with known content ------------------------------------------------------
  // 0-2 s moving test chart, 2-4 s black, 4-6 s static colour bars: cuts at 2 s and 4 s.
  const cuts = t.out("fx cuts.mp4");
  ffmpeg([
    "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=2", "-f", "lavfi", "-i", "color=c=black:size=320x180:rate=30:duration=2",
    "-f", "lavfi", "-i", "smptehdbars=size=320x180:rate=30:duration=2", "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]", "-map", "[v]",
    "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-g", "15", cuts,
  ]);
  // A 320x136 picture inside a 320x180 frame: 22 px black bars above and below.
  const letterbox = t.out("fx letterbox.mp4");
  ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=320x136:rate=30:duration=3", "-vf", "pad=320:180:0:22:black", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", letterbox]);
  // Two recordings of the same irregular bursts; the second starts 2.35 s later and is quieter.
  const gate = (shift) => `gt(sin(2*PI*0.37*(t+${shift}))+sin(2*PI*1.13*(t+${shift}))+sin(2*PI*2.9*(t+${shift})),0.4)`;
  const syncRef = t.out("fx sync camera.wav");
  const syncOther = t.out("fx sync recorder.wav");
  ffmpeg(["-f", "lavfi", "-i", `aevalsrc='0.5*sin(2*PI*300*t)*${gate(0)}':s=48000:d=12`, "-c:a", "pcm_s16le", syncRef]);
  ffmpeg(["-f", "lavfi", "-i", `aevalsrc='0.2*sin(2*PI*300*(t+2.35))*${gate(2.35)}':s=48000:d=8`, "-c:a", "pcm_s16le", syncOther]);

  await t.tool("check_ffmpeg", async () => {
    const r = await t.call("check_ffmpeg");
    t.ok(r.available === true, "ffmpeg is available");
    t.ok(r.ffmpeg.found === true && /^\S+$/.test(r.ffmpeg.version), "ffmpeg version reported");
    t.ok(r.ffprobe.found === true && /^\S+$/.test(r.ffprobe.version), "ffprobe version reported");
    t.ok(typeof r.ffmpeg.path === "string" && fs.existsSync(r.ffmpeg.path), "ffmpeg path exists");
    t.ok(r.hint === undefined, "no install hint when available");
  });

  await t.tool("probe_media_file", async () => {
    const a = await t.call("probe_media_file", { path: m.video_a });
    t.near(a.duration, 6, 0.05, "duration");
    t.ok(a.container.includes("mp4") && a.size_bytes === fs.statSync(m.video_a).size && a.bit_rate > 0, "container, size, bit rate");
    t.eq([a.video_stream_count, a.audio_stream_count, a.is_still_image], [1, 1, false], "stream counts");
    const v = a.streams.find((s) => s.type === "video");
    t.eq([v.codec, v.width, v.height, v.fps, v.pixel_format, v.rotation], ["h264", 1280, 720, 30, "yuv420p", 0], "video stream");
    const au = a.streams.find((s) => s.type === "audio");
    t.eq([au.codec, au.sample_rate, au.channels, au.channel_layout], ["aac", 48000, 2, "stereo"], "audio stream");

    const c = await t.call("probe_media_file", { path: m.video_c });
    t.eq([c.streams[0].width, c.streams[0].height, c.audio_stream_count], [1920, 1080, 0], "video_c is 1080p without audio");
    t.near(c.duration, 4, 0.05, "video_c duration");

    const s = await t.call("probe_media_file", { path: m.still });
    t.eq([s.is_still_image, s.duration, s.streams[0].width, s.streams[0].height, s.streams[0].codec], [true, null, 1920, 1080, "png"], "still image");

    const w = await t.call("probe_media_file", { path: m.audio_gaps });
    t.eq([w.video_stream_count, w.streams[0].codec, w.streams[0].sample_rate, w.streams[0].bits_per_sample], [0, "pcm_s16le", 48000, 16], "wav");

    await t.fails("probe_media_file", { path: missing }, "FILE_NOT_FOUND");
    await t.fails("probe_media_file", { path: "video_a.mp4" }, "BAD_ARGS");
    await t.fails("probe_media_file", { path: m.lut }, "FFMPEG_FAILED"); // a text file that is not media
  });

  await t.tool("detect_silence_in_file", async () => {
    const r = await t.call("detect_silence_in_file", { path: m.audio_gaps });
    t.eq([r.silent_count, r.non_silent_count, r.truncated], [2, 3, false], "counts");
    t.near(r.silent[0].start, 2, 0.1, "first silence start");
    t.near(r.silent[0].end, 4, 0.1, "first silence end");
    t.near(r.silent[1].start, 6, 0.1, "second silence start");
    t.near(r.silent[1].end, 8, 0.1, "second silence end");
    t.near(r.silent_seconds, 4, 0.15, "total silence");
    [[0, 2], [4, 6], [8, 10]].forEach(([s, e], i) => {
      t.near(r.non_silent[i].start, s, 0.1, `non-silent ${i} start`);
      t.near(r.non_silent[i].end, e, 0.1, `non-silent ${i} end`);
    });
    t.near(r.silent_seconds + r.non_silent_seconds, 10, 0.01, "the two lists cover the file");

    // A part of the file, with padding: times stay in file time.
    const part = await t.call("detect_silence_in_file", { path: m.audio_gaps, start: 3, end: 9, padding: 0.2 });
    t.eq([part.analyzed_start, part.analyzed_end, part.silent_count], [3, 9, 2], "sub-range");
    t.near(part.silent[0].start, 3, 0.01, "silence touching the range start is not padded");
    t.near(part.silent[0].end, 3.8, 0.1, "padding gives 0.2 s back before the tone");
    t.near(part.silent[1].start, 6.2, 0.1, "padded start");
    t.near(part.silent[1].end, 7.8, 0.1, "padded end");

    // A minimum longer than the gaps finds nothing; a cap truncates.
    const none = await t.call("detect_silence_in_file", { path: m.audio_gaps, min_duration: 3 });
    t.eq([none.silent_count, none.non_silent_count], [0, 1], "no silence of 3 s");
    const capped = await t.call("detect_silence_in_file", { path: m.audio_gaps, max_results: 1 });
    t.eq([capped.silent.length, capped.silent_count, capped.non_silent.length, capped.truncated], [1, 2, 1, true], "capped lists");

    const tone = await t.call("detect_silence_in_file", { path: m.video_a });
    t.eq(tone.silent_count, 0, "a continuous tone has no silence");

    await t.fails("detect_silence_in_file", { path: m.video_c }, "NO_AUDIO");
    await t.fails("detect_silence_in_file", { path: missing }, "FILE_NOT_FOUND");
    await t.fails("detect_silence_in_file", { path: m.audio_gaps, start: 20 }, "BAD_ARGS");
  });

  await t.tool("detect_scene_changes_in_file", async () => {
    const r = await t.call("detect_scene_changes_in_file", { path: cuts });
    t.eq(r.cut_count, 2, "two cuts");
    t.near(r.cuts[0].time, 2, 0.05, "first cut");
    t.near(r.cuts[1].time, 4, 0.05, "second cut");
    t.ok(r.cuts.every((c) => c.score > 0.3 && c.score <= 1), "scores above the threshold");
    const part = await t.call("detect_scene_changes_in_file", { path: cuts, start: 3 });
    t.eq(part.cut_count, 1, "one cut after 3 s");
    t.near(part.cuts[0].time, 4, 0.05, "cut time is in file time");
    const capped = await t.call("detect_scene_changes_in_file", { path: cuts, max_results: 1 });
    t.eq([capped.cuts.length, capped.cut_count, capped.truncated], [1, 2, true], "capped");
    const still = await t.call("detect_scene_changes_in_file", { path: m.video_b });
    t.eq(still.cut_count, 0, "static bars have no cuts");
    await t.fails("detect_scene_changes_in_file", { path: m.audio_gaps }, "NO_VIDEO");
    await t.fails("detect_scene_changes_in_file", { path: m.still }, "NO_VIDEO");
  });

  await t.tool("detect_black_frames_in_file", async () => {
    const r = await t.call("detect_black_frames_in_file", { path: cuts });
    t.eq(r.black_count, 1, "one black stretch");
    t.near(r.black[0].start, 2, 0.05, "black start");
    t.near(r.black[0].end, 4, 0.05, "black end");
    t.near(r.black_seconds, 2, 0.1, "black seconds");
    const none = await t.call("detect_black_frames_in_file", { path: m.video_a });
    t.eq(none.black_count, 0, "the test chart is never black");
    const long = await t.call("detect_black_frames_in_file", { path: cuts, min_duration: 3 });
    t.eq(long.black_count, 0, "no black stretch of 3 s");
    await t.fails("detect_black_frames_in_file", { path: missing }, "FILE_NOT_FOUND");
  });

  await t.tool("detect_freeze_frames_in_file", async () => {
    const r = await t.call("detect_freeze_frames_in_file", { path: m.video_b });
    t.eq(r.frozen_count, 1, "static bars are one long freeze");
    t.near(r.frozen[0].start, 0, 0.1, "freeze start");
    t.near(r.frozen[0].end, 6, 0.1, "freeze runs to the end of the file");
    const mixed = await t.call("detect_freeze_frames_in_file", { path: cuts });
    t.ok(mixed.frozen.length >= 1 && mixed.frozen[0].start >= 1.9, "the moving first 2 s are not frozen");
    t.ok(mixed.frozen.some((f) => f.start <= 4.1 && f.end >= 5.9), "the static bars at 4-6 s are frozen");
    t.near(mixed.frozen_seconds, 4, 0.2, "4 s frozen in total");
    const moving = await t.call("detect_freeze_frames_in_file", { path: m.video_a });
    t.eq(moving.frozen_count, 0, "the moving chart never freezes");
  });

  await t.tool("detect_letterbox_in_file", async () => {
    const r = await t.call("detect_letterbox_in_file", { path: letterbox });
    t.eq([r.source.width, r.source.height, r.has_bars], [320, 180, true], "source and has_bars");
    t.near(r.bars.top, 22, 2, "top bar");
    t.near(r.bars.bottom, 22, 2, "bottom bar");
    t.eq([r.bars.left, r.bars.right, r.picture.width], [0, 0, 320], "no side bars");
    t.near(r.picture.height, 136, 4, "picture height");
    t.near(r.scale_percent_to_fill, (180 / 136) * 100, 4, "scale to fill");
    const full = await t.call("detect_letterbox_in_file", { path: m.video_a });
    t.eq([full.has_bars, full.picture.width, full.picture.height], [false, 1280, 720], "full-frame picture has no bars");
  });

  await t.tool("measure_loudness_of_file", async () => {
    // A 1 kHz sine at -20 dBFS peak in both channels measures -20 LUFS -3.01 (sine RMS) +3.01 (two channels) = -20 LUFS.
    const tone = t.out("loudness tone.wav");
    await t.call("generate_tone_file", { output_path: tone, frequency: 1000, level_db: -20, duration: 5 });
    const r = await t.call("measure_loudness_of_file", { path: tone, target_lufs: -14 });
    t.near(r.integrated_lufs, -20, 0.5, "integrated loudness of the reference tone");
    t.near(r.true_peak_dbtp, -20, 0.5, "true peak");
    t.near(r.loudness_range_lu, 0, 0.5, "a steady tone has no loudness range");
    t.eq(r.silent, false, "not silent");
    t.near(r.gain_to_target_db, -14 - r.integrated_lufs, 0.01, "gain to target");

    const a = await t.call("measure_loudness_of_file", { path: m.video_a });
    t.ok(a.integrated_lufs > -24 && a.integrated_lufs < -19, `video_a loudness ${a.integrated_lufs}`);
    t.ok(a.gain_to_target_db === undefined, "no gain without a target");

    const sil = t.out("loudness silence.wav");
    await t.call("generate_silence_file", { output_path: sil, duration: 2 });
    const s = await t.call("measure_loudness_of_file", { path: sil, target_lufs: -16 });
    t.eq([s.silent, s.true_peak_dbtp, s.gain_to_target_db], [true, null, undefined], "silence is reported as silent");
    await t.fails("measure_loudness_of_file", { path: m.video_c }, "NO_AUDIO");
  });

  await t.tool("measure_volume_of_file", async () => {
    const a = await t.call("measure_volume_of_file", { path: m.audio_gaps });
    // Half of the file is silent, so the mean is about 3 dB below the tone's own RMS (peak - 3 dB).
    t.ok(a.max_volume_db < -18 && a.max_volume_db > -24, `peak ${a.max_volume_db}`);
    t.near(a.mean_volume_db, a.max_volume_db - 5.2, 1.2, "mean level");
    t.near(a.headroom_db, -a.max_volume_db, 0.01, "headroom");
    const part = await t.call("measure_volume_of_file", { path: m.audio_gaps, start: 2.5, end: 3.5 });
    t.ok(part.max_volume_db < -60, `the silent part is silent (${part.max_volume_db} dB)`);
    await t.fails("measure_volume_of_file", { path: m.still }, "NO_AUDIO");
  });

  await t.tool("detect_beats_in_file", async () => {
    const r = await t.call("detect_beats_in_file", { path: m.music });
    t.near(r.tempo_bpm, 120, 5, "tempo");
    t.ok(r.tempo_confidence > 0.5, "confident tempo");
    t.ok(r.beat_count >= 19 && r.beat_count <= 20, `beat count ${r.beat_count}`);
    t.eq(r.beat_times.length, r.beat_count, "all beats returned");
    t.ok(r.beat_times.every((b) => Math.abs(b - Math.round(b * 2) / 2) <= 0.03), `every beat is on a half second: ${r.beat_times.join(",")}`);
    t.near(r.median_beat_interval, 0.5, 0.02, "beat interval");
    t.ok(r.beat_strengths === undefined, "strengths only on request");

    const part = await t.call("detect_beats_in_file", { path: m.music, start: 2.2, end: 6, include_strengths: true });
    t.eq(part.beat_times.map((b) => Math.round(b * 2) / 2), [2.5, 3, 3.5, 4, 4.5, 5, 5.5], "beats of a part, in file time");
    t.eq(part.beat_strengths.length, part.beat_times.length, "one strength per beat");

    const sparse = await t.call("detect_beats_in_file", { path: m.music, min_spacing: 0.9 });
    t.ok(sparse.beat_count >= 9 && sparse.beat_count <= 11, `one beat per second with min_spacing 0.9: ${sparse.beat_count}`);
    const capped = await t.call("detect_beats_in_file", { path: m.music, max_results: 5 });
    t.eq([capped.beat_times.length, capped.truncated, capped.beat_count >= 19], [5, true, true], "capped");

    const steady = await t.call("detect_beats_in_file", { path: m.video_a });
    t.ok(steady.beat_count <= 1, `a steady tone has no beats (${steady.beat_count})`);
    t.eq(steady.tempo_bpm, null, "and no tempo");
    await t.fails("detect_beats_in_file", { path: m.music, min_bpm: 150, max_bpm: 100 }, "BAD_ARGS");
  });

  await t.tool("get_audio_waveform_of_file", async () => {
    const r = await t.call("get_audio_waveform_of_file", { path: m.audio_gaps, points: 100, include_rms: true });
    t.eq([r.points, r.peaks.length, r.rms.length], [100, 100, 100], "100 points");
    t.near(r.seconds_per_point, 0.1, 0.001, "0.1 s per point");
    t.ok(r.peaks.every((p) => p >= 0 && p <= 1), "peaks are 0-1");
    const tone = [5, 15, 45, 55, 85, 95];
    const quiet = [25, 35, 65, 75];
    t.ok(tone.every((i) => r.peaks[i] > 0.05), `tone parts have level: ${tone.map((i) => r.peaks[i])}`);
    t.ok(quiet.every((i) => r.peaks[i] < 0.005), `silent parts are flat: ${quiet.map((i) => r.peaks[i])}`);
    t.ok(tone.every((i) => r.rms[i] > 0.03 && r.rms[i] < r.peaks[i]), "RMS is below the peak");
    t.near(r.max_peak, Math.max(...r.peaks), 0.001, "max_peak");

    const part = await t.call("get_audio_waveform_of_file", { path: m.audio_gaps, points: 10, start: 2.5, end: 3.5 });
    t.ok(part.max_peak < 0.005 && part.rms === undefined, "a silent part is flat");
    const many = await t.call("get_audio_waveform_of_file", { path: m.music, points: 2000 });
    t.eq(many.peaks.length, 2000, "2000 points of a 10 s file");
    t.ok(many.peaks[0] > 0.3 && many.peaks[50] < 0.01 && many.peaks[100] > 0.3, "clicks at 0 s and 0.5 s, quiet between");
    await t.fails("get_audio_waveform_of_file", { path: m.video_c }, "NO_AUDIO");
  });

  await t.tool("find_audio_sync_offset_between_files", async () => {
    const r = await t.call("find_audio_sync_offset_between_files", { reference_path: syncRef, path: syncOther, max_offset: 10 });
    t.near(r.offset_seconds, 2.35, 0.03, "the recorder started 2.35 s after the camera");
    t.ok(r.reliable === true && r.confidence > r.runner_up, `clear winner: ${r.confidence} vs ${r.runner_up}`);
    const back = await t.call("find_audio_sync_offset_between_files", { reference_path: syncOther, path: syncRef, max_offset: 10 });
    t.near(back.offset_seconds, -2.35, 0.03, "swapped files give the negative offset");
    await t.fails("find_audio_sync_offset_between_files", { reference_path: m.video_c, path: syncOther }, "NO_AUDIO");
    await t.fails("find_audio_sync_offset_between_files", { reference_path: syncRef, path: missing }, "FILE_NOT_FOUND");
  });

  await t.tool("extract_frame_from_file", async () => {
    const saved = t.out("frame it's 2.5s.jpg");
    const raw = await t.callRaw("extract_frame_from_file", { path: m.video_a, time: 2.5, max_width: 640, output_path: saved });
    const img = raw.content.find((c) => c.type === "image");
    t.ok(img && img.mimeType === "image/jpeg" && img.data.startsWith(JPEG_MAGIC), "returns a JPEG image block");
    const meta = JSON.parse(raw.content.find((c) => c.type === "text").text);
    t.eq([meta.time, meta.width, meta.height, meta.source_width, meta.source_height, meta.saved_path], [2.5, 640, 360, 1280, 720, saved], "metadata");
    t.ok(fs.existsSync(saved) && fs.readFileSync(saved).toString("base64") === img.data, "the saved file is the returned image");
    const probe = await t.call("probe_media_file", { path: saved });
    t.eq([probe.streams[0].width, probe.streams[0].height, probe.is_still_image], [640, 360, true], "saved file read back");

    await t.fails("extract_frame_from_file", { path: m.video_a, time: 1, output_path: saved }, "FILE_EXISTS");
    const again = await t.callRaw("extract_frame_from_file", { path: m.video_a, time: 1, max_width: 320, output_path: saved, overwrite: true });
    t.eq(JSON.parse(again.content[1].text).width, 320, "overwrite: true replaces the file");

    // Not saved, PNG, default width; then a still image; then a time past the end.
    const png = await t.callRaw("extract_frame_from_file", { path: m.video_c, time: 1, format: "png" });
    t.ok(png.content[0].mimeType === "image/png" && png.content[0].data.startsWith(PNG_MAGIC), "PNG on request");
    const pngMeta = JSON.parse(png.content[1].text);
    t.eq([pngMeta.width, pngMeta.height, pngMeta.saved_path], [1280, 720, null], "scaled to the default 1280 width, not saved");
    const still = await t.callRaw("extract_frame_from_file", { path: m.still, max_width: 480 });
    t.eq([JSON.parse(still.content[1].text).width, JSON.parse(still.content[1].text).height], [480, 270], "works on an image file");
    const last = await t.callRaw("extract_frame_from_file", { path: m.video_a, time: 60, max_width: 320 });
    const lastMeta = JSON.parse(last.content[1].text);
    t.ok(last.content[0].type === "image" && lastMeta.time === null && /last frame/.test(lastMeta.note), "a time past the end returns the last frame and says so");

    // The frame on screen at a time, not the next one: the fixture is a chart until 2 s, black until 4 s, then bars.
    const brightness = async (time) => {
      const file = t.out(`edge ${time}.png`);
      await t.callRaw("extract_frame_from_file", { path: cuts, time, output_path: file });
      const [r, g, b] = averageColor(file);
      return r + g + b;
    };
    t.ok((await brightness(1.99)) > 100, "1.99 s still shows the chart");
    t.ok((await brightness(2)) < 20, "2 s is the first black frame");
    t.ok((await brightness(3.99)) < 20, "3.99 s is the last black frame");
    t.ok((await brightness(4.01)) > 100, "4.01 s shows the bars");
    const nearEnd = await t.callRaw("extract_frame_from_file", { path: m.video_a, time: 5.99, max_width: 320 });
    const nearEndMeta = JSON.parse(nearEnd.content[1].text);
    t.near(nearEndMeta.time, 179 / 30, 0.002, "5.99 s is inside the last frame, which starts at 5.967 s");
    t.ok(nearEndMeta.note === undefined, "no note for a frame that exists");

    await t.fails("extract_frame_from_file", { path: m.audio_gaps }, "NO_VIDEO");
    await t.fails("extract_frame_from_file", { path: m.video_a, output_path: t.out("frame.gif") }, "BAD_ARGS");
    await t.fails("extract_frame_from_file", { path: m.still, output_path: m.still, overwrite: true }, "BAD_ARGS");
  });

  await t.tool("make_contact_sheet_of_file", async () => {
    const saved = t.out("sheet.jpg");
    const raw = await t.callRaw("make_contact_sheet_of_file", { path: m.video_a, frames: 10, columns: 4, tile_width: 160, output_path: saved });
    const img = raw.content.find((c) => c.type === "image");
    t.ok(img && img.mimeType === "image/jpeg" && img.data.startsWith(JPEG_MAGIC), "returns a JPEG image block");
    const meta = JSON.parse(raw.content.find((c) => c.type === "text").text);
    t.eq([meta.frames, meta.columns, meta.rows, meta.tile_width, meta.tile_height, meta.saved_path], [10, 4, 3, 160, 90, saved], "grid");
    t.eq(meta.times.length, 10, "one time per tile");
    t.near(meta.times[0], 0.3, 0.01, "first tile time");
    t.near(meta.times[9], 5.7, 0.01, "last tile time");
    const probe = await t.call("probe_media_file", { path: saved });
    t.eq([probe.streams[0].width, probe.streams[0].height], [meta.width, meta.height], "saved sheet has the reported size");
    t.eq([meta.width, meta.height], [4 + 4 * 164, 4 + 3 * 94], "sheet size = tiles plus gaps");
    // The first tile shows the chart, the unused last cell of the grid is black.
    const crop = (x, y) => {
      const buf = execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", saved, "-vf", `crop=100:60:${x}:${y},scale=1:1`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
      return buf[0] + buf[1] + buf[2];
    };
    t.ok(crop(30, 20) > 150, "first tile has a picture");
    t.ok(crop(4 + 3 * 164 + 30, 4 + 2 * 94 + 15) < 30, "the empty cell is black");

    const part = await t.callRaw("make_contact_sheet_of_file", { path: m.video_c, frames: 4, start: 1, end: 3 });
    const partMeta = JSON.parse(part.content[1].text);
    t.eq([partMeta.columns, partMeta.rows, partMeta.saved_path, partMeta.times], [2, 2, null, [1.25, 1.75, 2.25, 2.75]], "a part of the file, not saved");
    await t.fails("make_contact_sheet_of_file", { path: m.video_a, output_path: saved }, "FILE_EXISTS");
    await t.fails("make_contact_sheet_of_file", { path: m.still }, "NO_VIDEO");
  });

  await t.tool("extract_audio_from_file", async () => {
    const out = t.out("extracted audio.wav");
    const r = await t.call("extract_audio_from_file", { path: m.video_a, output_path: out, start: 1, end: 3, channels: 1, sample_rate: 44100, bit_depth: 16 });
    t.eq([r.output_path, r.audio.codec, r.audio.sample_rate, r.audio.channels], [out, "pcm_s16le", 44100, 1], "format");
    t.near(r.duration, 2, 0.03, "duration of the part");
    const probe = await t.call("probe_media_file", { path: out });
    t.eq([probe.video_stream_count, probe.streams[0].codec, probe.streams[0].sample_rate, probe.streams[0].channels], [0, "pcm_s16le", 44100, 1], "read back");
    t.eq(r.size_bytes, fs.statSync(out).size, "size");
    const before = fs.statSync(out).size;
    await t.fails("extract_audio_from_file", { path: m.video_a, output_path: out }, "FILE_EXISTS");
    t.eq(fs.statSync(out).size, before, "a refused overwrite leaves the file alone");
    const full = await t.call("extract_audio_from_file", { path: m.video_a, output_path: out, overwrite: true });
    t.eq([full.audio.codec, full.audio.sample_rate, full.audio.channels], ["pcm_s24le", 48000, 2], "defaults keep the source format, 24 bit");
    t.near(full.duration, 6, 0.05, "whole file");
    await t.fails("extract_audio_from_file", { path: m.video_c, output_path: t.out("none.wav") }, "NO_AUDIO");
    await t.fails("extract_audio_from_file", { path: m.video_a, output_path: t.out("audio.mp3") }, "BAD_ARGS");
    t.ok(!fs.existsSync(t.out("none.wav")) && !fs.existsSync(t.out("audio.mp3")), "failed calls write nothing");
  });

  await t.tool("trim_media_file", async () => {
    const exact = t.out("trim reencode.mp4");
    const r = await t.call("trim_media_file", { path: m.video_a, output_path: exact, start: 1.2, end: 3.2, mode: "reencode" });
    t.eq([r.mode, r.video.width, r.video.height, r.video.fps, r.audio.codec], ["reencode", 1280, 720, 30, "aac"], "re-encoded streams");
    t.near(r.duration, 2, 0.06, "frame-accurate duration");
    const probe = await t.call("probe_media_file", { path: exact });
    t.near(probe.duration, 2, 0.06, "read back");

    const copy = t.out("trim copy.mp4");
    const c = await t.call("trim_media_file", { path: m.video_a, output_path: copy, start: 2, end: 4 });
    t.eq([c.mode, c.video.codec, c.requested_duration], ["copy", "h264", 2], "stream copy");
    t.ok(c.duration >= 1.9 && c.duration <= 2.7, `copy duration is near the request (keyframes): ${c.duration}`);
    t.ok(c.size_bytes < fs.statSync(m.video_a).size, "the part is smaller than the whole");

    // Audio only, to the end of the file: the silent second half of audio_gaps' first gap is kept.
    const wav = t.out("trim tail.wav");
    const w = await t.call("trim_media_file", { path: m.audio_gaps, output_path: wav, start: 7, mode: "reencode" });
    t.near(w.duration, 3, 0.02, "7 s to the end");
    const sil = await t.call("detect_silence_in_file", { path: wav });
    t.eq(sil.silent_count, 1, "the trimmed file starts with the rest of the silence");
    t.near(sil.silent[0].end, 1, 0.1, "silence ends where the tone starts (8 s in the source)");

    await t.fails("trim_media_file", { path: m.video_a, output_path: copy, start: 0, end: 1 }, "FILE_EXISTS");
    await t.fails("trim_media_file", { path: m.video_a, output_path: t.out("bad.mp4"), start: 4, end: 2 }, "BAD_ARGS");
    await t.fails("trim_media_file", { path: m.video_a, output_path: m.video_a, overwrite: true }, "BAD_ARGS");
    await t.fails("trim_media_file", { path: missing, output_path: t.out("bad.mp4") }, "FILE_NOT_FOUND");
    t.ok(!fs.existsSync(t.out("bad.mp4")), "failed calls write nothing");
  });

  await t.tool("concat_media_files", async () => {
    // A path with a space and an apostrophe goes through the concat list file.
    const quoted = t.out("it's a copy.mp4");
    fs.copyFileSync(m.video_a, quoted);
    const copied = t.out("concat copy.mp4");
    const c = await t.call("concat_media_files", { paths: [quoted, m.video_b], output_path: copied, mode: "copy" });
    t.eq([c.mode, c.file_count, c.video.codec, c.video.width], ["copy", 2, "h264", 1280], "stream copy");
    t.near(c.duration, 12, 0.15, "6 s + 6 s");

    // Different sizes, one without sound: normalised to the first file's format.
    const mixed = t.out("concat reencode.mp4");
    const r = await t.call("concat_media_files", { paths: [m.video_a, m.video_c], output_path: mixed });
    t.eq([r.mode, r.video.width, r.video.height, r.video.fps, r.audio.channels], ["reencode", 1280, 720, 30, 2], "normalised format");
    t.near(r.duration, 10, 0.15, "6 s + 4 s");
    t.near(r.sum_of_source_durations, 10, 0.05, "source durations");
    const sil = await t.call("detect_silence_in_file", { path: mixed });
    t.ok(sil.silent_count === 1 && Math.abs(sil.silent[0].start - 6) < 0.15, "the silent second file got a silent audio track");
    const scene = await t.call("detect_scene_changes_in_file", { path: mixed });
    t.ok(scene.cuts.some((x) => Math.abs(x.time - 6) < 0.07), "the join is a cut at 6 s");

    const audio = t.out("concat audio.wav");
    const a = await t.call("concat_media_files", { paths: [m.music, m.audio_gaps, m.music], output_path: audio });
    t.near(a.duration, 30, 0.05, "three audio files");
    t.ok(a.video === undefined && a.audio.codec === "pcm_s24le", "audio only");

    const sized = t.out("concat sized.mp4");
    const s = await t.call("concat_media_files", { paths: [m.video_c, m.video_a], output_path: sized, width: 640, height: 360, fps: 25 });
    t.eq([s.video.width, s.video.height, s.video.fps], [640, 360, 25], "explicit size and frame rate");

    await t.fails("concat_media_files", { paths: [m.video_a, m.audio_gaps], output_path: t.out("bad concat.mp4") }, "BAD_ARGS");
    await t.fails("concat_media_files", { paths: [m.video_a, missing], output_path: t.out("bad concat.mp4") }, "FILE_NOT_FOUND");
    await t.fails("concat_media_files", { paths: [m.video_a, m.video_b], output_path: copied }, "FILE_EXISTS");
    await t.fails("concat_media_files", { paths: [m.video_a, m.video_b], output_path: m.video_b, overwrite: true }, "BAD_ARGS");
  });

  await t.tool("create_proxy_file", async () => {
    const proxy = path.join(t.dir, "Proxies", "video_c_Proxy.mp4"); // the folder does not exist yet
    const r = await t.call("create_proxy_file", { path: m.video_c, output_path: proxy, height: 360 });
    t.eq([r.output_path, r.video.codec, r.video.width, r.video.height, r.video.fps, r.video.pixel_format], [proxy, "h264", 640, 360, 30, "yuv420p"], "proxy format");
    t.near(r.duration, 4, 0.05, "same duration as the source");
    t.eq([r.source.width, r.source.height, r.audio], [1920, 1080, undefined], "source described, no audio added");
    const probe = await t.call("probe_media_file", { path: proxy });
    t.eq([probe.streams[0].width, probe.streams[0].height, probe.streams[0].frame_count], [640, 360, 120], "read back: 120 frames like the source");

    const withAudio = t.out("video_a_Proxy.mov");
    const a = await t.call("create_proxy_file", { path: m.video_a, output_path: withAudio });
    t.eq([a.video.width, a.video.height, a.audio.codec, a.audio.channels, a.source.audio_stream_count], [960, 540, "aac", 2, 1], "default 540p, audio kept");
    t.near(a.duration, 6, 0.05, "duration");
    const small = t.out("no upscale_Proxy.mp4");
    const n = await t.call("create_proxy_file", { path: cuts, output_path: small, height: 1080 });
    t.eq([n.video.width, n.video.height], [320, 180], "never upscaled");

    await t.fails("create_proxy_file", { path: m.video_c, output_path: proxy }, "FILE_EXISTS");
    await t.fails("create_proxy_file", { path: m.audio_gaps, output_path: t.out("audio_Proxy.mp4") }, "NO_VIDEO");
    await t.fails("create_proxy_file", { path: m.video_c, output_path: t.out("proxy.avi") }, "BAD_ARGS");
  });

  await t.tool("normalize_audio_file", async () => {
    const out = t.out("normalized.wav");
    const r = await t.call("normalize_audio_file", { path: m.video_a, output_path: out, target_lufs: -16 });
    t.ok(r.before.integrated_lufs < -19, `quieter than the target before (${r.before.integrated_lufs})`);
    t.near(r.after.integrated_lufs, -16, 1, "at the target after");
    t.near(r.gain_db, r.after.integrated_lufs - r.before.integrated_lufs, 0.02, "gain");
    t.eq([r.audio.codec, r.audio.sample_rate, r.audio.channels], ["pcm_s24le", 48000, 2], "24-bit WAV at the source rate");
    const check = await t.call("measure_loudness_of_file", { path: out });
    t.near(check.integrated_lufs, -16, 1, "independent measurement of the new file");
    t.ok(check.true_peak_dbtp <= -1.4, "true peak under the limit");
    const src = await t.call("measure_loudness_of_file", { path: m.video_a });
    t.near(src.integrated_lufs, r.before.integrated_lufs, 0.3, "the source is unchanged");

    // A video container keeps the picture.
    const video = t.out("normalized.mp4");
    const v = await t.call("normalize_audio_file", { path: m.video_a, output_path: video, target_lufs: -23, true_peak_db: -2 });
    t.near(v.after.integrated_lufs, -23, 1, "EBU target");
    t.eq([v.video.codec, v.video.width, v.audio.codec], ["h264", 1280, "aac"], "video copied, audio AAC");
    t.near(v.duration, 6, 0.1, "duration kept");

    await t.fails("normalize_audio_file", { path: m.video_a, output_path: out }, "FILE_EXISTS");
    await t.fails("normalize_audio_file", { path: m.video_c, output_path: t.out("silent normalized.wav") }, "NO_AUDIO");
  });

  await t.tool("convert_image_file", async () => {
    const jpg = t.out("still small.jpg");
    const r = await t.call("convert_image_file", { path: m.still, output_path: jpg, width: 640 });
    t.eq([r.output_path, r.format, r.width, r.height, r.source.width, r.source.height], [jpg, "jpeg", 640, 360, 1920, 1080], "resized JPEG");
    const probe = await t.call("probe_media_file", { path: jpg });
    t.eq([probe.streams[0].codec, probe.streams[0].width, probe.streams[0].height], ["mjpeg", 640, 360], "read back");
    const [red, green, blue] = averageColor(jpg);
    t.ok(Math.abs(red - 0x2a) < 12 && Math.abs(green - 0x9d) < 12 && Math.abs(blue - 0x8f) < 12, `the teal colour survives: ${[red, green, blue]}`);

    const cover = await t.call("convert_image_file", { path: m.still, output_path: t.out("still cover.png"), width: 300, height: 300, fit: "cover" });
    t.eq([cover.format, cover.width, cover.height], ["png", 300, 300], "cover crops to the box");
    const contain = await t.call("convert_image_file", { path: m.still, output_path: t.out("still contain.webp"), width: 300, height: 300 });
    t.eq([contain.format, contain.width, contain.height], ["webp", 300, 169], "contain keeps the aspect ratio inside the box");
    const stretch = await t.call("convert_image_file", { path: m.still, output_path: t.out("still stretch.bmp"), width: 200, height: 300, fit: "stretch" });
    t.eq([stretch.width, stretch.height], [200, 300], "stretch ignores the aspect ratio");
    const same = await t.call("convert_image_file", { path: m.still, output_path: t.out("still same size.tif") });
    t.eq([same.format, same.width, same.height], ["tiff", 1920, 1080], "format change only");

    await t.fails("convert_image_file", { path: m.still, output_path: jpg, width: 100 }, "FILE_EXISTS");
    await t.fails("convert_image_file", { path: m.still, output_path: t.out("still.xyz") }, "BAD_ARGS");
    await t.fails("convert_image_file", { path: m.audio_gaps, output_path: t.out("audio.png") }, "NO_VIDEO");
  });

  await t.tool("generate_color_matte_file", async () => {
    const png = t.out("matte orange.png");
    const r = await t.call("generate_color_matte_file", { output_path: png, color: "#ff8800", width: 640, height: 360 });
    t.eq([r.kind, r.color, r.video.width, r.video.height, r.duration], ["image", "#ff8800", 640, 360, undefined], "still matte");
    const [pr, pg, pb] = averageColor(png);
    t.ok(Math.abs(pr - 255) <= 2 && Math.abs(pg - 136) <= 2 && Math.abs(pb) <= 2, `the image has the requested colour: ${[pr, pg, pb]}`);

    const mp4 = t.out("matte blue.mp4");
    const v = await t.call("generate_color_matte_file", { output_path: mp4, color: [0, 0, 255], width: 640, height: 360, duration: 2, fps: 25 });
    t.eq([v.kind, v.color, v.video.codec, v.video.width, v.video.height, v.video.fps], ["video", "#0000ff", "h264", 640, 360, 25], "video matte");
    t.near(v.duration, 2, 0.05, "duration");
    const [red, green, blue] = averageColor(mp4);
    t.ok(red < 25 && green < 25 && blue > 225, `the video is blue: ${[red, green, blue]}`);
    const frozen = await t.call("detect_freeze_frames_in_file", { path: mp4 });
    t.near(frozen.frozen_seconds, 2, 0.1, "a matte never changes");

    const black = await t.call("generate_color_matte_file", { output_path: t.out("matte default.jpg") });
    t.eq([black.color, black.video.width, black.video.height], ["#000000", 1920, 1080], "defaults: black 1920x1080");
    await t.fails("generate_color_matte_file", { output_path: png }, "FILE_EXISTS");
    await t.fails("generate_color_matte_file", { output_path: t.out("matte bad.png"), color: "not a colour" }, "BAD_ARGS");
    await t.fails("generate_color_matte_file", { output_path: t.out("matte odd.mp4"), width: 641, height: 360 }, "BAD_ARGS");
    await t.fails("generate_color_matte_file", { output_path: "matte.png" }, "BAD_ARGS");
  });

  await t.tool("generate_test_pattern_file", async () => {
    const bars = t.out("bars and tone.mp4");
    const r = await t.call("generate_test_pattern_file", { output_path: bars, duration: 3, width: 640, height: 360, tone_level_db: -20 });
    t.eq([r.pattern, r.video.codec, r.video.width, r.video.height, r.video.fps, r.audio.codec, r.audio.channels, r.audio.sample_rate], ["bars", "h264", 640, 360, 30, "aac", 2, 48000], "bars with stereo tone");
    t.near(r.duration, 3, 0.06, "duration");
    const vol = await t.call("measure_volume_of_file", { path: bars });
    t.near(vol.max_volume_db, -20, 1, "tone at the requested level");
    const frozen = await t.call("detect_freeze_frames_in_file", { path: bars });
    t.near(frozen.frozen_seconds, 3, 0.2, "bars are static");

    const moving = t.out("testsrc2 silent.mov");
    const s = await t.call("generate_test_pattern_file", { output_path: moving, pattern: "testsrc2", duration: 2, width: 320, height: 180, fps: 24, tone: false });
    t.eq([s.pattern, s.tone, s.audio, s.video.fps, s.video.width], ["testsrc2", null, undefined, 24, 320], "moving chart without audio");
    const live = await t.call("detect_freeze_frames_in_file", { path: moving });
    t.eq(live.frozen_count, 0, "testsrc2 moves");

    await t.fails("generate_test_pattern_file", { output_path: bars }, "FILE_EXISTS");
    await t.fails("generate_test_pattern_file", { output_path: t.out("bars.wav") }, "BAD_ARGS");
  });

  await t.tool("generate_tone_file", async () => {
    const tone = t.out("tone 440.wav");
    const r = await t.call("generate_tone_file", { output_path: tone, frequency: 440, duration: 2, level_db: -12 });
    t.eq([r.frequency, r.level_db, r.audio.codec, r.audio.sample_rate, r.audio.channels], [440, -12, "pcm_s24le", 48000, 2], "format");
    t.near(r.duration, 2, 0.01, "duration");
    const vol = await t.call("measure_volume_of_file", { path: tone });
    t.near(vol.max_volume_db, -12, 0.3, "peak at the requested level");
    t.near(vol.mean_volume_db, -15, 0.3, "a sine's RMS is 3 dB under its peak");
    // 440 Hz = 880 zero crossings per second.
    const pcm = execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", tone, "-ac", "1", "-f", "s16le", "-c:a", "pcm_s16le", "-"]);
    let crossings = 0;
    for (let i = 2; i < pcm.length; i += 2) if (pcm.readInt16LE(i - 2) < 0 !== pcm.readInt16LE(i) < 0) crossings++;
    t.near(crossings / 2 / 2, 440, 3, "frequency measured from zero crossings");

    const mono = await t.call("generate_tone_file", { output_path: t.out("tone mono.wav"), channels: 1, sample_rate: 44100, duration: 1 });
    t.eq([mono.audio.channels, mono.audio.sample_rate, mono.frequency, mono.level_db], [1, 44100, 1000, -18], "mono with defaults");
    const monoVol = await t.call("measure_volume_of_file", { path: t.out("tone mono.wav") });
    t.near(monoVol.max_volume_db, -18, 0.3, "default level -18 dBFS");
    await t.fails("generate_tone_file", { output_path: tone }, "FILE_EXISTS");
  });

  await t.tool("generate_silence_file", async () => {
    const sil = t.out("silence.wav");
    const r = await t.call("generate_silence_file", { output_path: sil, duration: 1.5, channels: 1 });
    t.eq([r.output_path, r.audio.codec, r.audio.sample_rate, r.audio.channels], [sil, "pcm_s16le", 48000, 1], "format");
    t.near(r.duration, 1.5, 0.01, "duration");
    const pcm = fs.readFileSync(sil).subarray(-48000 * 2);
    t.ok(pcm.every((b) => b === 0), "every sample is zero");
    const found = await t.call("detect_silence_in_file", { path: sil });
    t.near(found.silent_seconds, 1.5, 0.05, "all of it is silent");
    await t.fails("generate_silence_file", { output_path: sil }, "FILE_EXISTS");
    const stereo = await t.call("generate_silence_file", { output_path: sil, duration: 0.5, overwrite: true });
    t.eq(stereo.audio.channels, 2, "overwrite: true replaces it (stereo by default)");
    t.near(stereo.duration, 0.5, 0.01, "new duration");
  });

  await t.tool("compute_file_checksum", async () => {
    const bytes = fs.readFileSync(m.still);
    const sha = await t.call("compute_file_checksum", { path: m.still });
    t.eq([sha.algorithm, sha.checksum, sha.size_bytes], ["sha256", crypto.createHash("sha256").update(bytes).digest("hex"), bytes.length], "sha256 by default");
    const md5 = await t.call("compute_file_checksum", { path: m.still, algorithm: "md5" });
    t.eq(md5.checksum, crypto.createHash("md5").update(bytes).digest("hex"), "md5");
    const other = await t.call("compute_file_checksum", { path: m.still_b, algorithm: "md5" });
    t.ok(other.checksum !== md5.checksum, "different files, different checksums");
    await t.fails("compute_file_checksum", { path: missing }, "FILE_NOT_FOUND");
    await t.fails("compute_file_checksum", { path: m.dir }, "FILE_NOT_FOUND");
  });

  await t.tool("list_media_files_in_folder", async () => {
    const flat = await t.call("list_media_files_in_folder", { folder: m.dir });
    const names = flat.files.map((f) => f.name);
    t.eq(names, ["audio_gaps.wav", "music.wav", "still.png", "still_b.png", "video_a.mp4", "video_b.mp4", "video_c.mp4"], "media files of the folder, sorted by path; captions/LUT/CSV left out");
    t.ok(flat.files.every((f) => path.dirname(f.path) === m.dir), "no files from subfolders");
    t.eq([flat.file_count, flat.truncated, flat.by_kind.video.count, flat.by_kind.audio.count, flat.by_kind.image.count], [7, false, 3, 2, 2], "counts per kind");
    const a = flat.files.find((f) => f.name === "video_a.mp4");
    t.eq([a.path, a.kind, a.size_bytes], [m.video_a, "video", fs.statSync(m.video_a).size], "path, kind and size");
    t.eq(flat.total_size_bytes, flat.files.reduce((s, f) => s + f.size_bytes, 0), "total size");

    const deep = await t.call("list_media_files_in_folder", { folder: m.dir, recursive: true });
    t.eq([deep.file_count, deep.by_kind.image.count], [19, 14], "recursive adds the 12 frames of the image sequence");
    t.ok(deep.files.some((f) => f.path === m.image_sequence_first), "finds the first frame of the sequence");
    const wavs = await t.call("list_media_files_in_folder", { folder: m.dir, recursive: true, extensions: ["WAV"] });
    t.eq(wavs.files.map((f) => f.name), ["audio_gaps.wav", "music.wav"], "extension filter (case-insensitive)");
    const videos = await t.call("list_media_files_in_folder", { folder: m.dir, kinds: ["video"] });
    t.eq(videos.file_count, 3, "kind filter");
    const srt = await t.call("list_media_files_in_folder", { folder: m.dir, extensions: ["srt"] });
    t.eq([srt.files.length, srt.files[0].kind], [1, "other"], "an explicit extension finds non-media files too");
    const capped = await t.call("list_media_files_in_folder", { folder: m.dir, recursive: true, max_results: 3 });
    t.eq([capped.files.length, capped.file_count, capped.truncated], [3, 19, true], "capped");
    await t.fails("list_media_files_in_folder", { folder: t.out("no such folder") }, "FILE_NOT_FOUND");
    await t.fails("list_media_files_in_folder", { folder: m.video_a }, "FILE_NOT_FOUND");
  });

  await t.tool("find_duplicate_media_files", async () => {
    const dir = t.out("dups");
    fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
    fs.copyFileSync(m.still, path.join(dir, "a.png"));
    fs.copyFileSync(m.still, path.join(dir, "renamed copy.png"));
    fs.copyFileSync(m.still, path.join(dir, "sub", "deep copy.png"));
    fs.copyFileSync(m.still_b, path.join(dir, "different.png"));
    fs.copyFileSync(m.video_c, path.join(dir, "clip.mp4"));
    fs.copyFileSync(m.video_c, path.join(dir, "sub", "clip again.mp4"));
    // Same size as clip.mp4 but different content.
    const altered = fs.readFileSync(m.video_c);
    altered[altered.length - 1] ^= 0xff;
    fs.writeFileSync(path.join(dir, "clip altered.mp4"), altered);

    const r = await t.call("find_duplicate_media_files", { folder: dir });
    t.eq([r.files_scanned, r.duplicate_group_count, r.duplicate_file_count, r.truncated], [7, 2, 3, false], "two groups, three extra copies");
    const video = r.groups.find((g) => g.files.some((f) => f.endsWith("clip.mp4")));
    t.eq(video.files.map((f) => path.basename(f)).sort(), ["clip again.mp4", "clip.mp4"], "the altered file of the same size is not a duplicate");
    const image = r.groups.find((g) => g.files.some((f) => f.endsWith("a.png")));
    t.eq(image.files.map((f) => path.basename(f)).sort(), ["a.png", "deep copy.png", "renamed copy.png"], "three identical images");
    t.eq(image.md5, crypto.createHash("md5").update(fs.readFileSync(m.still)).digest("hex"), "group checksum");
    const stillSize = fs.statSync(m.still).size;
    const clipSize = fs.statSync(m.video_c).size;
    t.eq(r.wasted_bytes, 2 * stillSize + clipSize, "bytes the extra copies take");
    t.eq(r.groups[0], video, "largest waste first");

    const flat = await t.call("find_duplicate_media_files", { folder: dir, recursive: false });
    t.eq([flat.duplicate_group_count, flat.duplicate_file_count], [1, 1], "without subfolders only the two images at the top match");
    const videosOnly = await t.call("find_duplicate_media_files", { folder: dir, kinds: ["video"] });
    t.eq(videosOnly.duplicate_group_count, 1, "kind filter");
    const none = await t.call("find_duplicate_media_files", { folder: m.image_sequence_dir });
    t.eq([none.duplicate_group_count, none.wasted_bytes], [0, 0], "no duplicates among different frames");
    await t.fails("find_duplicate_media_files", { folder: t.out("no such folder") }, "FILE_NOT_FOUND");
  });

  // No ffmpeg temporary file may be left behind next to the outputs.
  const leftovers = fs.readdirSync(t.dir).filter((name) => name.startsWith(".pmcp-"));
  if (leftovers.length) throw new Error(`temporary files left in the output folder: ${leftovers.join(", ")}`);
}
