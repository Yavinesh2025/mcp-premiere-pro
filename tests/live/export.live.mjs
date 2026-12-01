// Live spec for group "export": seeing frames, exporting stills and media.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Width/height from a PNG, JPEG or BMP header (null if unknown). */
function imageSize(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { type: "png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i++;
        continue;
      }
      const m = buf[i + 1];
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
        i += 2;
        continue;
      }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { type: "jpeg", height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      i += 2 + buf.readUInt16BE(i + 2);
    }
    return { type: "jpeg", width: null, height: null };
  }
  if (buf.length > 26 && buf[0] === 0x42 && buf[1] === 0x4d) return { type: "bmp", width: buf.readInt32LE(18), height: Math.abs(buf.readInt32LE(22)) };
  if (buf.length > 18 && buf.readUInt16LE(0) === 0x4949 && buf.readUInt16LE(2) === 42) return { type: "tiff", width: null, height: null };
  return null;
}
const fileSize = (p) => (fs.existsSync(p) ? fs.statSync(p).size : 0);

function ffprobe(p) {
  try {
    const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", p], { encoding: "utf8" });
    const j = JSON.parse(out);
    return { duration: Number(j.format.duration), video: j.streams.find((s) => s.codec_type === "video") || null, audio: j.streams.find((s) => s.codec_type === "audio") || null };
  } catch {
    return null;
  }
}

function imageBlocks(res) {
  return (res.content || []).filter((c) => c.type === "image");
}
function textMeta(res) {
  const txt = (res.content || []).filter((c) => c.type === "text").pop();
  return txt ? JSON.parse(txt.text) : null;
}

export default async function (t) {
  const seq = await t.sequence("frames"); // video_a (0-6 s) + video_b (6-12 s), 1280x720
  const sid = seq.sequence_id;
  const outDir = t.out("export");
  fs.mkdirSync(outDir, { recursive: true });

  await t.tool("capture_frame", async () => {
    const res = await t.callRaw("capture_frame", { sequence_id: sid, time: 2.5 });
    const imgs = imageBlocks(res);
    t.eq(imgs.length, 1, "one image block");
    t.eq(imgs[0].mimeType, "image/jpeg", "JPEG by default");
    const buf = Buffer.from(imgs[0].data, "base64");
    const sz = imageSize(buf);
    t.ok(sz && sz.type === "jpeg", "decoded data is a real JPEG");
    t.eq([sz.width, sz.height], [1280, 720], "frame at sequence size");
    const meta = textMeta(res);
    t.near(meta.time, 2.5, 0.04, "time");
    t.ok(/^\d\d[:;]\d\d[:;]\d\d[:;]\d\d$/.test(meta.timecode), "timecode");
    t.eq(meta.path, null, "temp file not kept");

    // Downscaled PNG, kept on disk.
    const keep = path.join(outDir, "cap_keep.png");
    const res2 = await t.callRaw("capture_frame", { sequence_id: sid, time: 8, format: "png", max_width: 320, save_path: keep });
    const img2 = imageBlocks(res2)[0];
    t.eq(img2.mimeType, "image/png", "png mime");
    const sz2 = imageSize(Buffer.from(img2.data, "base64"));
    t.ok(sz2 && sz2.type === "png", "decoded data is a real PNG");
    t.eq([sz2.width, sz2.height], [320, 180], "downscaled to max_width");
    const meta2 = textMeta(res2);
    t.eq(meta2.path, keep, "save_path reported");
    t.eq(imageSize(fs.readFileSync(keep)).width, 1280, "saved file is full size");
    t.eq(meta2.downscaled, true, "metadata says downscaled");
    // Different moments are different pictures.
    t.ok(img2.data !== imgs[0].data, "frames differ");
    await t.fails("capture_frame", { sequence_id: sid, time: 500 }, "BAD_ARGS");
    await t.fails("capture_frame", { sequence_id: "nope" }, "NOT_FOUND");
  });

  await t.tool("capture_frames", async () => {
    const res = await t.callRaw("capture_frames", { sequence_id: sid, count: 3, max_width: 256 });
    const imgs = imageBlocks(res);
    t.eq(imgs.length, 3, "three images");
    for (const im of imgs) {
      const sz = imageSize(Buffer.from(im.data, "base64"));
      t.ok(sz && sz.type === "jpeg" && sz.width === 256, "each is a 256 px JPEG");
    }
    const meta = textMeta(res);
    t.eq(meta.count, 3, "count");
    t.near(meta.frames[0].time, 0, 0.04, "first at 0");
    t.ok(meta.frames[2].time > 11.8, "last near the end");
    const res2 = await t.callRaw("capture_frames", { sequence_id: sid, times: [1, 7] });
    t.eq(imageBlocks(res2).length, 2, "explicit times");
    t.near(textMeta(res2).frames[1].time, 7, 0.04, "second time");
  });

  await t.tool("export_frame", async () => {
    const expect = { png: ".png", jpeg: ".jpg", tiff: ".tif", bmp: ".bmp", targa: ".tga" };
    for (const [fmt, ext] of Object.entries(expect)) {
      const r = await t.call("export_frame", { sequence_id: sid, time: 7, format: fmt, output_path: path.join(outDir, `still_${fmt}`) });
      t.eq(path.extname(r.path), ext, `${fmt} extension`);
      t.ok(fileSize(r.path) > 1000, `${fmt} file written`);
      t.ok(!fs.existsSync(r.path + ".xmp"), `${fmt} has no sidecar left`);
      t.near(r.time, 7, 0.04, `${fmt} time`);
      const buf = fs.readFileSync(r.path);
      const sz = fmt === "targa" ? { width: buf.readUInt16LE(12), height: buf.readUInt16LE(14) } : imageSize(buf);
      t.ok(sz, `${fmt} header recognised`);
      if (sz.width) t.eq([sz.width, sz.height], [1280, 720], `${fmt} dimensions`);
    }
    // Extension in the path picks the format.
    const r2 = await t.call("export_frame", { sequence_id: sid, time: 1, output_path: path.join(outDir, "by_ext.jpg") });
    t.eq(r2.format, "jpeg", "format from extension");
    t.eq(imageSize(fs.readFileSync(r2.path)).type, "jpeg", "really a JPEG");
    await t.fails("export_frame", { sequence_id: sid, time: 1, output_path: r2.path }, "BAD_ARGS");
    const r3 = await t.call("export_frame", { sequence_id: sid, time: 2, output_path: r2.path, overwrite: true });
    t.near(r3.time, 2, 0.04, "overwrite works");
  });

  await t.tool("export_frames_at_markers", async () => {
    const mseq = await t.sequence("markers");
    await t.host("execute_extendscript", {
      script: `var s=$._pmcp.seq({sequence_id:${JSON.stringify(mseq.sequence_id)}}); var a=s.markers.createMarker(1); a.name="Intro"; var b=s.markers.createMarker(6.5); b.name="Cut B"; var c=s.markers.createMarker(10); c.name="Outro"; return s.markers.numMarkers;`,
      as_function: true,
    });
    const folder = path.join(outDir, "markers");
    const r = await t.call("export_frames_at_markers", { sequence_id: mseq.sequence_id, output_folder: folder, format: "jpeg" });
    t.eq(r.markers_total, 3, "three markers");
    t.eq(r.written, 3, "three frames");
    t.eq(r.files.map((f) => f.name), ["Intro", "Cut B", "Outro"], "marker order");
    t.near(r.files[1].time, 6.5, 0.04, "frame at the marker");
    for (const f of r.files) {
      t.ok(fs.existsSync(f.path) && imageSize(fs.readFileSync(f.path)).type === "jpeg", "file is a JPEG");
    }
    t.eq(fs.readdirSync(folder).length, 3, "exactly three files in the folder");
    const r2 = await t.call("export_frames_at_markers", { sequence_id: mseq.sequence_id, output_folder: path.join(outDir, "markers2"), name_filter: "out", max_frames: 1 });
    t.eq(r2.written, 1, "filtered");
    t.eq(r2.files[0].name, "Outro", "filter matched Outro");
  });

  await t.tool("list_exporters", async () => {
    const r = await t.call("list_exporters", {});
    t.ok(r.count > 10, "many exporters");
    const h = r.exporters.find((e) => e.name === "H.264");
    t.ok(h && h.file_extension === "mp4" && h.preset_count > 0, "H.264 listed with presets");
    const r2 = await t.call("list_exporters", { name_filter: "waveform", include_presets: true });
    t.eq(r2.count, 1, "filter");
    t.ok(r2.exporters[0].presets.length > 0 && r2.exporters[0].presets[0].name, "presets listed");
  });

  let h264Preset = null;
  await t.tool("find_export_presets", async () => {
    const r = await t.call("find_export_presets", { name_filter: "Match Source - High bitrate", exporter: "H.264" });
    t.ok(r.total >= 1, "found the H.264 Match Source preset");
    h264Preset = r.presets[0].path;
    t.ok(fs.existsSync(h264Preset) && h264Preset.endsWith(".epr"), "path exists");
    t.eq(r.presets[0].exporter, "H.264", "exporter name");
    const a = await t.call("find_export_presets", { audio_only: true, exporter: "Waveform Audio" });
    t.ok(a.total >= 1 && a.presets.every((p) => p.does_video === false), "audio-only filter");
    const none = await t.call("find_export_presets", { name_filter: "zzz-no-such-preset" });
    t.eq(none.total, 0, "nonsense finds nothing");
  });

  await t.tool("get_export_file_extension", async () => {
    const r = await t.call("get_export_file_extension", { sequence_id: sid, preset_path: h264Preset });
    t.eq(r.extension, "mp4", "H.264 -> mp4");
    await t.fails("get_export_file_extension", { sequence_id: sid, preset_path: path.join(outDir, "missing.epr") }, "FILE_NOT_FOUND");
  });

  const eseq = await t.sequence("encode", ["video_a"]); // 6 s
  await t.tool("export_sequence", async () => {
    const out = path.join(outDir, "seq_full");
    const r = await t.call("export_sequence", { sequence_id: eseq.sequence_id, output_path: out + ".mov", preset_path: h264Preset });
    t.eq(r.output_path, out + ".mp4", "extension follows the preset");
    t.ok(fileSize(r.output_path) > 10000, "file written");
    const p = ffprobe(r.output_path);
    if (p) {
      t.near(p.duration, 6, 0.15, "duration 6 s");
      t.eq([p.video.width, p.video.height], [1280, 720], "dimensions");
      t.ok(p.audio, "has audio");
    }
    const r2 = await t.call("export_sequence", { sequence_id: eseq.sequence_id, output_path: path.join(outDir, "seq_part.mp4"), preset_name: "Match Source - High bitrate", exporter: "H.264", start: 1, end: 3 });
    const p2 = ffprobe(r2.output_path);
    if (p2) t.near(p2.duration, 2, 0.15, "start/end range is 2 s");
    t.near(r2.duration ?? p2.duration, 2, 0.15, "reported duration");
    const io = await t.host("execute_extendscript", { script: `var s=$._pmcp.seq({sequence_id:${JSON.stringify(eseq.sequence_id)}}); return [Number(s.getInPoint()), Number(s.getOutPoint())];`, as_function: true });
    t.ok(!(Math.abs(io.result[0] - 1) < 0.01 && Math.abs(io.result[1] - 3) < 0.01), "In/Out restored");
    await t.fails("export_sequence", { sequence_id: eseq.sequence_id, output_path: r.output_path, preset_path: h264Preset }, "BAD_ARGS");
    await t.fails("export_sequence", { sequence_id: eseq.sequence_id, output_path: path.join(outDir, "x.mp4"), preset_name: "zzz-no-such-preset" }, "NOT_FOUND");
  });

  await t.tool("export_audio_only", async () => {
    const r = await t.call("export_audio_only", { sequence_id: eseq.sequence_id, output_path: path.join(outDir, "mix") });
    t.eq(path.extname(r.output_path), ".wav", "wav");
    t.ok(fileSize(r.output_path) > 100000, "file written");
    const p = ffprobe(r.output_path);
    if (p) {
      t.ok(p.audio && !p.video, "audio only");
      t.near(p.duration, 6, 0.1, "duration");
    }
    const m = await t.call("export_audio_only", { sequence_id: eseq.sequence_id, output_path: path.join(outDir, "mix.mp3"), format: "mp3", start: 0, end: 2 });
    const pm = ffprobe(m.output_path);
    if (pm) {
      t.ok(pm.audio && !pm.video, "mp3 audio only");
      t.near(pm.duration, 2, 0.15, "mp3 duration");
    }
  });

  await t.tool("get_last_export_folder", async () => {
    const r = await t.call("get_last_export_folder", {});
    t.ok(r.folder === null || typeof r.folder === "string", "folder is a string or null");
  });

  // ---- Adobe Media Encoder ----------------------------------------------------------------
  const waitFile = async (p, ms) => {
    const end = Date.now() + ms;
    let last = -1;
    while (Date.now() < end) {
      const s = fileSize(p);
      if (s > 0 && s === last) return true;
      last = s;
      await new Promise((r) => setTimeout(r, 2000));
    }
    return false;
  };
  const ameRunning = () => {
    try {
      return /Adobe Media Encoder\.exe/i.test(execFileSync("tasklist", ["/FI", "IMAGENAME eq Adobe Media Encoder.exe", "/NH"], { encoding: "utf8" }));
    } catch {
      return false;
    }
  };

  await t.tool("launch_media_encoder", async () => {
    const r = await t.call("launch_media_encoder", {});
    t.eq(r.launched, true, "launch accepted");
    let up = false;
    for (let i = 0; i < 60 && !(up = ameRunning()); i++) await new Promise((res) => setTimeout(res, 2000));
    t.ok(up, "Adobe Media Encoder process is running");
  });

  let queued = null;
  await t.tool("queue_sequence_in_media_encoder", async () => {
    queued = await t.call("queue_sequence_in_media_encoder", { sequence_id: eseq.sequence_id, output_path: path.join(outDir, "ame_seq.mp4"), preset_path: h264Preset, remove_on_completion: true });
    t.ok(/^[0-9a-f-]{8,}$/i.test(queued.job_id), "job id returned");
    t.eq(queued.completed, false, "did not wait");
    t.eq(path.extname(queued.output_path), ".mp4", "output path uses the preset extension");
  });

  await t.tool("start_media_encoder_batch", async () => {
    const r = await t.call("start_media_encoder_batch", {});
    t.eq(r.started, true, "batch started");
    t.ok(queued, "a job was queued before");
    t.ok(await waitFile(queued.output_path, 300000), "the queued sequence was encoded");
    const p = ffprobe(queued.output_path);
    if (p) t.near(p.duration, 6, 0.15, "AME output is 6 s");
  });

  await t.tool("export_project_item", async () => {
    const r = await t.call("export_project_item", { item_id: t.items.video_c, output_path: path.join(outDir, "ame_item"), preset_path: h264Preset, remove_on_completion: true, timeout_seconds: 300 });
    t.eq(r.completed, true, "waited for the file");
    t.ok(r.size_bytes > 10000 && fileSize(r.output_path) === r.size_bytes, "file written");
    const p = ffprobe(r.output_path);
    if (p) {
      t.near(p.duration, 4, 0.15, "video_c is 4 s");
      t.eq([p.video.width, p.video.height], [1920, 1080], "source size");
    }
    await t.fails("export_project_item", { item_id: "nope", output_path: path.join(outDir, "x.mp4"), preset_path: h264Preset }, "NOT_FOUND");
  });

  await t.tool("encode_file", async () => {
    const r = await t.call("encode_file", { input_path: t.media.video_b, output_path: path.join(outDir, "ame_file.mp4"), preset_path: h264Preset, remove_on_completion: true, timeout_seconds: 300 });
    t.eq(r.completed, true, "waited for the file");
    const p = ffprobe(r.output_path);
    t.ok(fileSize(r.output_path) > 10000, "file written");
    if (p) t.near(p.duration, 6, 0.15, "video_b is 6 s");
    await t.fails("encode_file", { input_path: path.join(outDir, "missing.mp4"), output_path: path.join(outDir, "y.mp4"), preset_path: h264Preset }, "FILE_NOT_FOUND");
  });

  await t.tool("consolidate_project", async () => {
    const dest = t.out("collected");
    const r = await t.call("consolidate_project", { destination_folder: dest });
    t.ok(r.project_path && fs.existsSync(r.project_path) && r.project_path.endsWith(".prproj"), "a copy of the project was written");
    t.ok(fileSize(r.project_path) > 1000, "project copy is not empty");
    const copiedA = r.files.find((f) => path.basename(f.path) === path.basename(t.media.video_a));
    t.ok(copiedA, "video_a was collected");
    t.eq(fileSize(copiedA.path), fileSize(t.media.video_a), "media copied byte for byte");
    t.ok(r.files.every((f) => f.path.startsWith(dest)), "everything lands under the destination");
  });
}