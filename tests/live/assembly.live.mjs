import { execFileSync } from "node:child_process";
import fs from "node:fs";

/** Live spec for group "assembly" (composite workflows). */
export default async function (t) {
  const I = t.items;
  const seqCount = async () => (await t.call("list_sequences", {})).sequences?.length ?? (await t.call("list_sequences", {})).count;
  const track = (sid, type, index) => t.host("_assembly_clips", { sequence_id: sid, track_type: type, track_index: index });

  await t.tool("create_rough_cut", async () => {
    const before = await seqCount();
    const dry = await t.call("create_rough_cut", { item_ids: [I.video_a, I.video_b, I.still], max_clip_seconds: 2, trim_from: "middle", dry_run: true });
    t.eq(dry.clip_count, 3, "dry run plans 3 clips");
    t.near(dry.planned_duration, 6, 0.01, "planned duration");
    t.near(dry.clips[0].source_in, 2, 0.01, "middle of a 6 s clip starts at 2 s");
    t.eq(await seqCount(), before, "dry run creates no sequence");

    const r = await t.call("create_rough_cut", { name: "RC test", item_ids: [I.video_a, I.video_b, I.still], max_clip_seconds: 2, trim_from: "middle", transition: "Cross Dissolve", transition_duration: 0.5 });
    t.eq(r.clip_count, 3, "3 clips on V1");
    t.near(r.clips[0].start, 0, 0.04, "first starts at 0");
    t.near(r.clips[0].in_point, 2, 0.04, "first clip uses the middle");
    t.near(r.clips[1].start, 2, 0.04, "second starts at 2");
    t.near(r.clips[2].end, 6, 0.04, "ends at 6");
    t.eq(r.transitions.added, 2, "a transition on both cuts");
    const a1 = await track(r.sequence.sequence_id, "audio", 0);
    t.eq(a1.clips.length, 2, "the two videos' audio on A1");

    const gap = await t.call("create_rough_cut", { name: "RC gap", item_ids: [I.video_b, I.video_a], order: "name", gap_seconds: 1, max_clip_seconds: 1 });
    t.eq(gap.clips[0].name, "video_a.mp4", "name order");
    t.near(gap.clips[1].start, 2, 0.04, "1 s gap");
  });

  await t.tool("remove_silences", async () => {
    const seq = await t.sequence("gaps", ["audio_gaps"]);
    const clip = seq.audio[0][0];
    const dry = await t.call("remove_silences", { sequence_id: seq.sequence_id, clip_id: clip.clip_id, padding_seconds: 0, dry_run: true });
    t.eq(dry.range_count, 2, "two silences found");
    t.near(dry.ranges[0].start, 2, 0.05, "first silence at 2 s");
    t.near(dry.ranges[1].end, 8, 0.05, "second silence ends at 8 s");
    const still = await track(seq.sequence_id, "audio", 0);
    t.eq(still.clips.length, 1, "dry run changed nothing");

    const r = await t.call("remove_silences", { sequence_id: seq.sequence_id, track_type: "audio", track_index: 0, padding_seconds: 0 });
    t.near(r.seconds_saved, 4, 0.1, "about 4 s saved");
    t.near(r.sequence_duration, 6, 0.1, "sequence is 6 s");
    const after = await track(seq.sequence_id, "audio", 0);
    t.eq(after.clips.length, 3, "three tone parts left");
    const ins = after.clips.map((c) => c.in_point);
    t.near(ins[0], 0, 0.05, "part 1 from 0");
    t.near(ins[1], 4, 0.05, "part 2 from 4");
    t.near(ins[2], 8, 0.05, "part 3 from 8");
    t.near(after.clips[2].end, 6, 0.05, "contiguous");
    const again = await t.call("remove_silences", { sequence_id: seq.sequence_id, track_type: "audio", track_index: 0, padding_seconds: 0, dry_run: true });
    t.eq(again.range_count, 0, "no silence left");
  });

  await t.tool("create_slideshow", async () => {
    const dry = await t.call("create_slideshow", { item_ids: [I.still, I.still_b, I.still], seconds_per_still: 2, music_item_id: I.music, dry_run: true });
    t.near(dry.planned_duration, 6, 0.001, "planned 6 s");
    t.near(dry.music.length, 10, 0.05, "music is 10 s");
    const r = await t.call("create_slideshow", { name: "SS test", item_ids: [I.still, I.still_b, I.still], seconds_per_still: 2, transition: "Cross Dissolve", transition_duration: 0.5, music_item_id: I.music });
    t.eq(r.clip_count, 3, "3 stills");
    t.near(r.clips[1].start, 2, 0.04, "2 s each");
    t.near(r.picture_duration, 6, 0.04, "6 s of pictures");
    t.eq(r.transitions.added, 2, "dissolves on both cuts");
    t.eq(r.music_clips.length, 1, "music once");
    t.near(r.music_clips[0].end, 6, 0.04, "music trimmed to the pictures");

    const loop = await t.call("create_slideshow", { name: "SS loop", item_ids: [I.still, I.still_b, I.still, I.still_b, I.still, I.still_b, I.still], seconds_per_still: 2, music_item_id: I.music, music_mode: "loop" });
    t.near(loop.picture_duration, 14, 0.04, "14 s of pictures");
    t.eq(loop.music_clips.length, 2, "music looped twice");
    t.near(loop.music_clips[1].start, 10, 0.04, "second pass at 10 s");
    t.near(loop.music_clips[1].end, 14, 0.04, "second pass trimmed");
  });

  await t.tool("create_social_versions", async () => {
    const seq = await t.sequence("social", ["video_c"]);
    const dry = await t.call("create_social_versions", { sequence_id: seq.sequence_id, formats: ["9x16", "1x1"], dry_run: true });
    t.eq(dry.versions.map((v) => v.name), [`${seq.name} 9x16`, `${seq.name} 1x1`], "planned names");
    const r = await t.call("create_social_versions", { sequence_id: seq.sequence_id, formats: ["9x16", "1x1"] });
    t.eq(r.count, 2, "two versions");
    const v = r.versions[0];
    t.eq(v.name, `${seq.name} 9x16`, "named");
    t.ok(v.height > v.width, `9x16 is vertical (${v.width}x${v.height})`);
    t.eq(r.versions[1].width, r.versions[1].height, "1x1 is square");
  });

  await t.tool("add_scene_markers", async () => {
    const file = t.out("assembly_scenes.mp4");
    if (!fs.existsSync(file)) {
      execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=640x360:r=30:d=2", "-f", "lavfi", "-i", "color=c=blue:s=640x360:r=30:d=2", "-f", "lavfi", "-i", "testsrc=s=640x360:r=30:d=2",
        "-filter_complex", "[0][1][2]concat=n=3:v=1:a=0", "-c:v", "libx264", "-pix_fmt", "yuv420p", file]);
    }
    const imp = await t.call("import_files", { paths: [file] });
    const itemId = (imp.items || imp.imported || [])[0]?.item_id;
    t.ok(itemId, "scene file imported");
    const seq = await t.sequence("scenes", [I.video_a, itemId]);
    const clip = seq.video[0][1];
    const dry = await t.call("add_scene_markers", { sequence_id: seq.sequence_id, clip_id: clip.clip_id, dry_run: true });
    t.eq(dry.change_count, 2, "two scene changes");
    const r = await t.call("add_scene_markers", { sequence_id: seq.sequence_id, clip_id: clip.clip_id, color: 1 });
    t.eq(r.added, 2, "two markers added");
    const list = await t.call("list_markers", { sequence_id: seq.sequence_id });
    t.eq(list.total, 2, "two markers on the sequence");
    t.near(list.markers[0].time, 8, 0.05, "first change at 6 + 2 s");
    t.near(list.markers[1].time, 10, 0.05, "second change at 6 + 4 s");
  });

  await t.tool("cut_to_beats", async () => {
    const dry = await t.call("cut_to_beats", { music_item_id: I.music, item_ids: [I.video_a, I.video_b, I.still], every_n_beats: 4, dry_run: true });
    t.ok(dry.beat_count >= 18, `beats found (${dry.beat_count})`);
    t.eq(dry.segments.length, 5, "five 2 s segments");
    const r = await t.call("cut_to_beats", { name: "Beats test", music_item_id: I.music, item_ids: [I.video_a, I.video_b, I.still], every_n_beats: 4 });
    t.eq(r.clip_count, 5, "five clips on V1");
    r.clips.forEach((c, i) => t.near(c.start, i * 2, 0.05, `clip ${i} starts on a beat`));
    t.near(r.clips[4].end, 10, 0.05, "ends with the music");
    t.eq(r.music_clips.length, 1, "music on A1");
    t.near(r.music_clips[0].end, 10, 0.05, "music full length");
  });
}
