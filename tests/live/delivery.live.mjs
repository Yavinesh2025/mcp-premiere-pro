// Live spec for group "delivery": platform exports, deliverable sets, thumbnails, review copies.
// Every encode runs inside Premiere (exportAsMediaDirect); no Adobe Media Encoder is needed.
import fs from "node:fs";
import path from "node:path";

const size = (p) => (fs.existsSync(p) ? fs.statSync(p).size : 0);

export default async function (t) {
  const seq = await t.sequence("delivery", ["video_a"]); // 6 s, 1280x720, with audio
  const sid = seq.sequence_id;
  for (const [time, name] of [[0, "Intro"], [2, "Middle part"], [4, "Ending"]]) {
    await t.host("add_marker", { sequence_id: sid, time, name });
  }

  await t.tool("list_delivery_targets", async () => {
    const r = await t.call("list_delivery_targets", {});
    t.ok(r.count >= 11, `lists the built-in targets (${r.count})`);
    const yt = r.targets.find((x) => x.id === "youtube_1080p");
    t.ok(yt && yt.available, "youtube_1080p maps to a preset on this machine");
    t.ok(fs.existsSync(yt.preset_path), "its preset file exists");
    t.eq(yt.extension, "mp4", "H.264 preset makes .mp4");
    const reel = r.targets.find((x) => x.id === "instagram_reel_9x16");
    t.eq(reel.aspect, "9:16", "reel aspect");
    for (const x of r.targets) if (x.available) t.ok(fs.existsSync(x.preset_path), `${x.id}: preset exists`);
    t.log(`available ${r.available}/${r.count}: ${r.targets.filter((x) => !x.available).map((x) => x.id).join(", ") || "all"}`);
    const only = await t.call("list_delivery_targets", { available_only: true });
    t.eq(only.count, r.available, "available_only filter");
  });

  await t.tool("export_for_platform", async () => {
    const dir = t.out("delivery_platform");
    const r = await t.call("export_for_platform", { sequence_id: sid, target: "instagram_reel_9x16", output_folder: dir });
    t.log(JSON.stringify({ out: r.output_path, video: r.video, reframed: r.reframed_sequence, checks: r.output_checks, notes: r.notes }));
    t.ok(size(r.output_path) > 0, "file written");
    t.eq(path.basename(r.output_path), `${seq.name} - instagram_reel_9x16.mp4`, "predictable name");
    t.ok(r.reframed_sequence && r.reframed_sequence.sequence_id !== sid, "a reframed copy was made (16:9 source)");
    t.ok(r.pre_checks.some((c) => c.check === "aspect" && !c.ok), "pre-check flagged the aspect");
    if (r.video) {
      t.ok(r.video.height > r.video.width, `vertical output ${r.video.width}x${r.video.height}`);
      t.near(r.duration, 6, 0.3, "duration");
    }
    t.ok(r.passed, `all output checks pass (${r.failed_checks.join(", ")})`);
    await t.fails("export_for_platform", { sequence_id: sid, target: "instagram_reel_9x16", output_folder: dir }, "BAD_ARGS");
  });

  await t.tool("export_deliverables", async () => {
    const dir = t.out("delivery_set");
    const r = await t.call("export_deliverables", {
      sequence_id: sid,
      targets: ["youtube_1080p", "podcast_audio_mp3"],
      output_folder: dir,
      thumbnail: true,
      chapters: true,
      srt: "markers",
    });
    t.log(JSON.stringify({ files: r.files, errors: r.errors, results: r.results.map((x) => ({ t: x.target, v: x.video, a: x.audio, d: x.duration, f: x.failed_checks })) }));
    t.eq(r.errors.length, 0, "no errors");
    const names = r.files.map((f) => f.file);
    t.ok(names.includes(`${seq.name} - youtube_1080p.mp4`), "youtube file");
    t.ok(names.some((n) => n.startsWith(`${seq.name} - podcast_audio_mp3.`)), "podcast file");
    t.ok(names.includes(`${seq.name} - thumbnail.jpg`), "thumbnail");
    const yt = r.results.find((x) => x.target === "youtube_1080p");
    if (yt.video) t.eq([yt.video.width, yt.video.height], [1920, 1080], "youtube 1080p frame size");
    const pod = r.results.find((x) => x.target === "podcast_audio_mp3");
    if (pod.audio) t.ok(!pod.video || pod.video.codec === "mjpeg", "podcast is audio only");
    const chapters = fs.readFileSync(path.join(dir, `${seq.name} - chapters.txt`), "utf8");
    t.ok(/^0:00 Intro/m.test(chapters) && /0:04 Ending/.test(chapters), "chapters from markers");
    const srt = fs.readFileSync(path.join(dir, `${seq.name}.srt`), "utf8");
    t.ok(/Middle part/.test(srt) && /00:00:02,000 -->/.test(srt), "srt from markers");
    const manifest = JSON.parse(fs.readFileSync(r.manifest_path, "utf8"));
    t.eq(manifest.files.length, r.files.length, "manifest lists every file");
    for (const f of manifest.files) {
      t.eq(f.size_bytes, size(path.join(dir, f.file)), `${f.file} size in manifest`);
      t.ok(/^[0-9a-f]{64}$/.test(f.sha256), `${f.file} sha256`);
    }
    await t.fails("export_deliverables", { sequence_id: sid, targets: ["youtube_1080p"], output_folder: dir, srt: "file", captions_path: path.join(dir, "missing.srt") }, "FILE_NOT_FOUND");
  });

  await t.tool("export_thumbnail_candidates", async () => {
    const dir = t.out("delivery_thumbs");
    const res = await t.callRaw("export_thumbnail_candidates", { sequence_id: sid, output_folder: dir, count: 4, tile_width: 200 });
    const img = res.content.find((c) => c.type === "image");
    t.ok(img && img.data.length > 100, "returns an image");
    const meta = JSON.parse(res.content.find((c) => c.type === "text").text);
    t.eq(meta.count, 4, "4 frames");
    for (const f of meta.frames) t.ok(size(f.path) > 0, `frame ${f.index} at ${f.time} s`);
    t.ok(meta.frames[0].time > 0 && meta.frames[3].time < 6, "inside the sequence");
    t.ok(meta.contact_sheet && size(meta.contact_sheet) > 0, "contact sheet written");
    const r2 = JSON.parse((await t.callRaw("export_thumbnail_candidates", { sequence_id: sid, output_folder: t.out("delivery_thumbs_m"), at_markers: true })).content.find((c) => c.type === "text").text);
    t.eq(r2.frames.map((f) => Math.round(f.time)), [0, 2, 4], "one frame per marker");
  });

  await t.tool("export_review_copy", async () => {
    const r = await t.call("export_review_copy", { sequence_id: sid, output_folder: t.out("delivery_review") });
    t.log(JSON.stringify({ out: r.output_path, size: r.size_bytes, video: r.video, checks: r.output_checks }));
    t.ok(size(r.output_path) > 0, "file written");
    t.eq(r.burnt_in_timecode, false, "says no burnt-in timecode");
    if (r.video) t.eq([r.video.width, r.video.height], [1280, 720], "matches the sequence size");
    if (r.duration !== null) t.near(r.duration, 6, 0.3, "duration");
  });
}
