// Live spec for the "review" group: build sequences with deliberate problems and check that the
// read-only audits find exactly them.
import fs from "node:fs";

export default async function (t) {
  const js = async (script) => (await t.host("execute_extendscript", { script, as_function: true, enable_qe: true })).result;
  const q = (v) => JSON.stringify(v);
  const FR = 1 / 30;

  // ---- an offline item whose file is gone (used by audit, report and media check) -------------
  const copy = t.out("review_offline_copy.png");
  fs.copyFileSync(t.media.still_b, copy);
  const imp = await t.host("import_files", { paths: [copy] });
  const offId = imp.items[0].item_id;
  const unusedCopy = t.out("review_unused_copy.png");
  fs.copyFileSync(t.media.still, unusedCopy);
  const unusedId = (await t.host("import_files", { paths: [unusedCopy] })).items[0].item_id;

  // ---- the problem sequence -------------------------------------------------------------------
  const seq = await t.sequence("audit");
  const sid = seq.sequence_id;
  await t.host("razor_track", { sequence_id: sid, track_type: "video", track_index: 0, time: 1.0 });
  await t.host("razor_track", { sequence_id: sid, track_type: "video", track_index: 0, time: 1.0 + 2 * FR });
  const struct0 = await t.host("get_sequence_structure", { sequence_id: sid });
  if (struct0.video_tracks < 2) await t.host("add_video_tracks", { sequence_id: sid, count: 1 });
  const setup = await js(
    `var P=$._pmcp; var seq=P.seq({sequence_id:${q(sid)}}); var v1=seq.videoTracks[0], a1=seq.audioTracks[0], v2=seq.videoTracks[1]; var i,c,out={};` +
      // move video_b: picture +1 s, sound +1 s + 5 frames (gap + out of sync)
      `for(i=0;i<v1.clips.numItems;i++){c=v1.clips[i]; if(c.name.indexOf("video_b")>=0){c.move(P.t(1)); out.vb=String(c.nodeId);} else if(Math.abs(P.sec(c.start)-${1 + 2 * FR})<0.01){c.disabled=true; out.dis=String(c.nodeId); out.disOk=c.disabled;} else if(Math.abs(P.sec(c.start)-1)<0.01){out.flash=String(c.nodeId);} }` +
      `for(i=0;i<a1.clips.numItems;i++){c=a1.clips[i]; if(c.name.indexOf("video_b")>=0){c.move(P.t(1+5/30)); out.ab=String(c.nodeId);} }` +
      // V2: the offline still 0-1 s, video_c at 14 s stretched 1 s past its 4 s media
      `var st=P.item({item_id:${q(offId)}}); v2.overwriteClip(st, 0); var vc=P.item({item_id:${q(t.items.video_c)}}); v2.overwriteClip(vc, 14);` +
      `for(i=0;i<v2.clips.numItems;i++){c=v2.clips[i]; if(P.sec(c.start)<0.5){c.end=P.t(1); out.still=String(c.nodeId);} else {c.end=P.t(19); out.vc=String(c.nodeId); out.vcEnd=P.sec(c.end);} }` +
      `st.setOffline(); out.offline=st.isOffline();` +
      `var m=seq.markers.createMarker(2); m.name=""; out.m1=String(m.guid); var m2=seq.markers.createMarker(3); m2.name="Named";` +
      `return out;`,
  );
  t.log("setup " + q(setup));
  let unlinked = false;
  try {
    fs.unlinkSync(copy);
    unlinked = !fs.existsSync(copy);
  } catch (e) {
    t.log("could not delete the offline copy: " + e.message);
  }

  await t.tool("audit_sequence", async () => {
    const struct = await t.host("get_sequence_structure", { sequence_id: sid });
    const empty = struct.tracks.filter((x) => x.clip_count === 0).map((x) => `${x.track_type === "video" ? "V" : "A"}${x.track_index + 1}`);
    const r = await t.call("audit_sequence", { sequence_id: sid });
    const got = r.issues.map((i) => `${i.type}@${i.track ?? "-"}${i.type === "gap" ? `:${i.severity}` : ""}`).sort();
    const want = [
      "flash_frame@V1",
      "disabled_clip@V1",
      "gap@V1:warning",
      "gap@A1:info",
      "gap@V2:warning",
      "out_of_sync@V1",
      "offline_media@V2",
      "unnamed_marker@-",
      ...empty.map((e) => `empty_track@${e}`),
    ];
    if (setup.vcEnd > 18 + FR) want.push("past_media_end@V2");
    t.eq(got, want.sort(), "exactly the planted problems");
    const by = (type) => r.issues.find((i) => i.type === type);
    t.eq(by("flash_frame").clip_id, setup.flash, "flash frame clip");
    t.eq(by("flash_frame").details.frames, 2, "flash frame length");
    t.eq(by("disabled_clip").clip_id, setup.dis, "disabled clip");
    t.eq(by("out_of_sync").clip_id, setup.vb, "out-of-sync video clip");
    t.eq(by("out_of_sync").details.offset_frames, 5, "sync offset in frames");
    t.eq(by("out_of_sync").suggested_fix, "move_clip", "suggested fix");
    t.eq(by("offline_media").clip_id, setup.still, "offline clip");
    t.eq(by("unnamed_marker").details.marker_id, setup.m1, "unnamed marker");
    const g = r.issues.find((i) => i.type === "gap" && i.track === "V1");
    t.near(g.time, 6, 0.02, "V1 gap start");
    t.near(g.end, 7, 0.02, "V1 gap end");
    const times = r.issues.filter((i) => i.time !== null).map((i) => i.time);
    t.eq(times, [...times].sort((a, b) => a - b), "sorted by time");
    t.eq(r.summary.total, r.issues.length, "summary total");
    const only = await t.call("audit_sequence", { sequence_id: sid, checks: ["flash_frames"], flash_frame_max_frames: 1 });
    t.eq(only.issues.length, 0, "a 2-frame clip is not a flash frame at max 1 frame");
    const clean = await t.call("audit_sequence", { sequence_id: (await t.sequence("clean")).sequence_id, checks: ["gaps", "overlaps", "flash_frames", "disabled", "offline", "past_media_end", "sync"] });
    t.eq(clean.clean, true, "a clean sequence has no issues: " + q(clean.issues.map((i) => i.type)));
  });

  await t.tool("check_delivery_spec", async () => {
    const r = await t.call("check_delivery_spec", { sequence_id: sid, target: "youtube_1080p" });
    t.eq(r.pass, false, "1280x720 is not youtube_1080p");
    t.eq(r.failed.filter((f) => f === "frame_width" || f === "frame_height").length, 2, "frame size fails: " + q(r.failed));
    t.ok(r.checks.find((c) => c.field === "fps").pass, "30 fps passes");
    t.ok(r.checks.find((c) => c.field === "field_order").pass, "progressive passes");
    const c = await t.call("check_delivery_spec", { sequence_id: sid, custom: { width: 1280, height: 720, fps: 30, pixel_aspect_ratio: 1, max_duration: 60 } });
    t.eq(c.pass, true, "custom spec matching the sequence passes: " + q(c.failed));
    const reel = await t.call("check_delivery_spec", { sequence_id: sid, target: "instagram_reel", custom: { max_duration: 5 } });
    t.ok(reel.failed.includes("max_duration"), "duration limit is checked");
    const list = await t.call("check_delivery_spec", { list_targets: true });
    t.eq(list.targets.cinema_dci_2k.width, 2048, "target table");
    await t.fails("check_delivery_spec", { sequence_id: sid }, "BAD_ARGS");
  });

  await t.tool("get_project_report", async () => {
    const md = t.out("review_report.md");
    const r = await t.call("get_project_report", { file_path: md });
    const s = r.sequences.find((x) => x.sequence_id === sid);
    t.ok(s && s.width === 1280 && s.height === 720, "the sequence is listed with its frame size");
    t.ok(r.offline_items.some((x) => x.item_id === offId), "offline item listed");
    t.ok(r.unused_items.some((x) => x.item_id === unusedId), "unused item listed");
    t.ok(!r.unused_items.some((x) => x.item_id === t.items.video_a), "a used item is not unused");
    t.ok(r.totals.media_duration_seconds >= 6 + 6 + 4, "media duration counts the videos");
    const text = fs.readFileSync(md, "utf8");
    t.ok(text.startsWith("# Project report") && text.includes(seq.name), "markdown written");
    await t.fails("get_project_report", { file_path: md }, "FILE_EXISTS");
    const h = await t.call("get_project_report", { file_path: t.out("review_report.html") });
    t.ok(fs.readFileSync(h.written.file_path, "utf8").includes("<table>"), "html written");
  });

  await t.tool("get_sequence_media_list", async () => {
    const plain = await t.sequence("medialist");
    const csv = t.out("review_media.csv");
    const r = await t.call("get_sequence_media_list", { sequence_id: plain.sequence_id, file_path: csv });
    t.eq(r.count, 4, "two video and two audio events");
    t.eq(r.events[0].track, "V1", "first event is V1");
    t.eq([r.events[0].timeline_in, r.events[0].timeline_out, r.events[0].source_in, r.events[0].source_out], [0, 6, 0, 6], "first event times");
    t.ok(/video_a/.test(r.events[0].source_name), "source name");
    t.eq(r.source_count, 2, "two sources");
    const lines = fs.readFileSync(csv, "utf8").trim().split(/\r?\n/);
    t.eq(lines.length, 5, "csv header + 4 rows");
    t.ok(lines[0].startsWith("event,track,clip_name"), "csv header");
    const v = await t.call("get_sequence_media_list", { sequence_id: plain.sequence_id, track_type: "video" });
    t.eq(v.count, 2, "video only");
  });

  await t.tool("get_edit_statistics", async () => {
    const s3 = await t.sequence("stats", ["video_a", "video_b", "video_c"]);
    const r = await t.call("get_edit_statistics", { sequence_id: s3.sequence_id });
    t.eq(r.shot_count, 3, "three shots");
    t.eq(r.cut_count, 2, "two cuts");
    t.near(r.average_shot_length, 16 / 3, 0.02, "average shot length");
    t.near(r.shortest_shot.duration, 4, 0.02, "shortest");
    t.near(r.longest_shot.duration, 6, 0.02, "longest");
    t.near(r.shots_per_minute, 11.25, 0.05, "shots per minute");
    t.eq(r.most_used_sources.length, 3, "three sources");
    t.eq(r.most_used_sources[2].item_id, t.items.video_c, "least screen time last");
    const v1 = r.tracks.find((x) => x.track === "V1");
    t.eq(v1.clips, 3, "V1 clips");
    t.near(v1.coverage_percent, 100, 0.2, "V1 covers the sequence");
    const a = await t.call("get_edit_statistics", { sequence_id: sid });
    // program: V2 still 0-1, flash 1-1.067, black 1.067-7 (disabled clip + gap), video_b 7-13, black 13-14, video_c 14-19
    t.eq(a.gap_count, 2, "the audit sequence has two black stretches: " + q(a.tracks));
    t.eq(a.shot_count, 4, "four shots in the audit sequence");
  });

  await t.tool("check_project_media", async () => {
    const r = await t.call("check_project_media");
    const va = r.items.find((x) => x.item_id === t.items.video_a);
    t.ok(va && va.exists && va.size_bytes > 0, "video_a exists with a size");
    if (unlinked) {
      t.ok(r.missing.some((x) => x.item_id === offId), "the deleted file is missing");
      t.eq(r.all_present, false, "not all present");
    } else {
      t.ok(r.items.some((x) => x.item_id === offId && x.offline), "offline item reported");
    }
    const p = await t.call("check_project_media", { only_problems: true });
    t.ok(p.items.every((x) => !x.exists || x.offline), "only problems");
    t.ok(p.items.some((x) => x.item_id === offId), "offline copy is a problem");
  });
}
