// Live spec for group "navigation": playhead, edit points, timeline playback, Source Monitor.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default async function (t) {
  // V1: video_a 0-6 s, video_b 6-12 s. A1: the same, then A1's second clip is trimmed to end at
  // 10 s so the audio track has an edit point (10 s) that the video track does not have.
  const seq = await t.sequence("nav");
  const S = { sequence_id: seq.sequence_id };
  const script = async (body) =>
    (
      await t.host("execute_extendscript", {
        script: 'var P = $._pmcp; var seq = P.seq({sequence_id: "' + seq.sequence_id + '"});\n' + body,
        as_function: true,
        enable_qe: true,
      })
    ).result;
  const trimmed = await script("seq.audioTracks[0].clips[1].end = P.t(10); return P.sec(seq.audioTracks[0].clips[1].end);");
  t.near(trimmed, 10, 0.01, "setup: audio clip trimmed to 10 s");
  const position = () => script("return P.ticksToSec(seq.getPlayerPosition().ticks);");

  await t.tool("set_playhead_position", async () => {
    const r = await t.call("set_playhead_position", { ...S, time: 2.5 });
    t.near(r.seconds, 2.5, 0.001, "seconds");
    t.eq(r.frame, 75, "frame at 30 fps");
    t.eq(r.timecode, "00:00:02:15", "timecode");
    t.near(await position(), 2.5, 0.001, "Premiere's playhead really moved");
    const snapped = await t.call("set_playhead_position", { ...S, time: 1.011 });
    t.eq(snapped.frame, 30, "an off-frame time snaps to the nearest frame");
    t.near(await position(), 1.0, 0.0001, "snapped position in Premiere");
    await t.fails("set_playhead_position", { sequence_id: "nope", time: 1 }, "NOT_FOUND");
  });

  await t.tool("get_playhead_position", async () => {
    await script("seq.setPlayerPosition(P.secToTicks(4)); return true;");
    const r = await t.call("get_playhead_position", S);
    t.near(r.seconds, 4, 0.001, "seconds");
    t.eq(r.frame, 120, "frame");
    t.eq(r.timecode, "00:00:04:00", "timecode");
    t.near(r.fps, 30, 0.01, "fps");
    t.near(r.duration, 12, 0.02, "sequence duration");
    t.eq(r.sequence_id, seq.sequence_id, "sequence id");
  });

  await t.tool("set_playhead_timecode", async () => {
    const r = await t.call("set_playhead_timecode", { ...S, timecode: "00:00:04:10" });
    t.eq(r.frame, 130, "frame 4 s + 10 frames");
    t.eq(r.timecode, "00:00:04:10", "timecode read back");
    t.near(await position(), 130 / 30, 0.001, "Premiere's playhead");
    await t.fails("set_playhead_timecode", { ...S, timecode: "four seconds" }, "BAD_ARGS");
    await t.fails("set_playhead_timecode", { ...S, timecode: "00:00:04:45" }, "BAD_ARGS"); // frame 45 does not exist at 30 fps
    t.near(await position(), 130 / 30, 0.001, "a rejected timecode leaves the playhead where it was");
    // With a start timecode of one hour the timeline shows 01:00:00:00 at its first frame.
    try {
      await script("seq.setZeroPoint(P.secToTicks(3600)); return true;");
      const z = await t.call("set_playhead_timecode", { ...S, timecode: "01:00:02:00" });
      t.near(z.seconds, 2, 0.001, "start timecode offset is taken off");
      t.eq(z.timecode, "01:00:02:00", "timecode read back with the offset");
      t.near(await position(), 2, 0.001, "Premiere's playhead is 2 s into the sequence");
      await t.fails("set_playhead_timecode", { ...S, timecode: "00:30:00:00" }, "BAD_ARGS");
    } finally {
      await script('seq.setZeroPoint("0"); return true;');
    }
  });

  await t.tool("move_playhead_by_frames", async () => {
    await script("seq.setPlayerPosition(P.secToTicks(2)); return true;");
    const fwd = await t.call("move_playhead_by_frames", { ...S, frames: 5 });
    t.eq(fwd.frame, 65, "5 frames forward from frame 60");
    t.eq(fwd.frames_moved, 5, "frames_moved");
    const back = await t.call("move_playhead_by_frames", { ...S, frames: -15 });
    t.eq(back.frame, 50, "15 frames back");
    t.near(await position(), 50 / 30, 0.001, "Premiere's playhead");
    const clamp = await t.call("move_playhead_by_frames", { ...S, frames: -500 });
    t.eq(clamp.frame, 0, "stops at the sequence start");
    t.eq(clamp.frames_moved, -50, "reports the real distance");
  });

  await t.tool("go_to_sequence_end", async () => {
    const r = await t.call("go_to_sequence_end", S);
    t.near(r.seconds, 12, 0.02, "end of the last clip");
    t.near(await position(), 12, 0.02, "Premiere's playhead");
  });

  await t.tool("go_to_sequence_start", async () => {
    const r = await t.call("go_to_sequence_start", S);
    t.eq(r.frame, 0, "frame 0");
    t.near(await position(), 0, 0.0001, "Premiere's playhead");
  });

  await t.tool("list_edit_points", async () => {
    const all = await t.call("list_edit_points", S);
    t.eq(all.edit_points.map((p) => Math.round(p.seconds * 100) / 100), [0, 6, 10, 12], "all tracks: 0, 6, 10, 12");
    t.eq(all.edit_points.map((p) => p.frame), [0, 180, 300, 360], "frame numbers");
    t.eq(all.count, 4, "count");
    const six = all.edit_points[1];
    t.eq([six.video_tracks, six.audio_tracks], [[0], [0]], "6 s is a cut on V1 and A1");
    t.eq(six.timecode, "00:00:06:00", "timecode of a point");
    t.eq(all.edit_points[2].video_tracks, [], "10 s is an audio-only edit point");
    const video = await t.call("list_edit_points", { ...S, track_type: "video" });
    t.eq(video.edit_points.map((p) => Math.round(p.seconds)), [0, 6, 12], "video only");
    await script("seq.audioTracks[0].setTargeted(false, true); seq.videoTracks[0].setTargeted(true, true); return true;");
    const targeted = await t.call("list_edit_points", { ...S, targeted_only: true });
    t.eq(targeted.edit_points.map((p) => Math.round(p.seconds)), [0, 6, 12], "targeted only skips the untargeted A1");
    await script("seq.audioTracks[0].setTargeted(true, true); return true;");
  });

  await t.tool("go_to_next_edit_point", async () => {
    await script("seq.setPlayerPosition(P.secToTicks(1)); return true;");
    const a = await t.call("go_to_next_edit_point", S);
    t.ok(a.moved === true, "moved");
    t.near(a.seconds, 6, 0.01, "1 s -> 6 s");
    const b = await t.call("go_to_next_edit_point", S);
    t.near(b.seconds, 10, 0.01, "6 s -> 10 s (audio edit)");
    t.near(await position(), 10, 0.01, "Premiere's playhead");
    await script("seq.setPlayerPosition(P.secToTicks(6)); return true;");
    const v = await t.call("go_to_next_edit_point", { ...S, track_type: "video" });
    t.near(v.seconds, 12, 0.02, "video only: 6 s -> 12 s");
    const none = await t.call("go_to_next_edit_point", S);
    t.ok(none.moved === false && none.edit_point === null, "nothing after the last edit point");
    t.near(await position(), 12, 0.02, "playhead left alone");
  });

  await t.tool("go_to_previous_edit_point", async () => {
    await script("seq.setPlayerPosition(P.secToTicks(11)); return true;");
    const a = await t.call("go_to_previous_edit_point", S);
    t.near(a.seconds, 10, 0.01, "11 s -> 10 s");
    t.near(a.from, 11, 0.01, "reports where it came from");
    const b = await t.call("go_to_previous_edit_point", { ...S, track_type: "video" });
    t.near(b.seconds, 6, 0.01, "video only: 10 s -> 6 s");
    t.near(await position(), 6, 0.01, "Premiere's playhead");
    await t.call("go_to_previous_edit_point", S);
    const none = await t.call("go_to_previous_edit_point", S);
    t.ok(none.moved === false, "nothing before 0");
    t.eq(none.frame, 0, "stays at 0");
  });

  await t.tool("get_clips_at_playhead", async () => {
    await script("seq.setPlayerPosition(P.secToTicks(7)); return true;");
    const r = await t.call("get_clips_at_playhead", S);
    t.eq(r.count, 2, "one video and one audio clip at 7 s");
    t.eq(r.clips[0].clip_id, seq.video[0][1].clip_id, "the video clip is the second one on V1");
    t.eq(r.clips[0].track_type, "video", "video first");
    t.near(r.clips[0].source_time, 1, 0.02, "1 s into the source");
    t.eq(r.clips[1].clip_id, seq.audio[0][1].clip_id, "then the audio clip");
    const late = await t.call("get_clips_at_playhead", { ...S, time: 11 });
    t.eq(late.clips.map((c) => c.track_type), ["video"], "at 11 s the audio track is empty");
    const audio = await t.call("get_clips_at_playhead", { ...S, time: 2, track_type: "audio" });
    t.eq(audio.clips.map((c) => c.clip_id), [seq.audio[0][0].clip_id], "audio only at 2 s");
    const end = await t.call("get_clips_at_playhead", { ...S, time: 12 });
    t.eq(end.count, 0, "nothing at the very end");
  });

  await t.tool("go_to_clip", async () => {
    const second = seq.video[0][1];
    const start = await t.call("go_to_clip", { ...S, clip_id: second.clip_id });
    t.near(start.seconds, 6, 0.01, "start of the second clip");
    t.eq(start.clip.clip_id, second.clip_id, "reports the clip");
    t.near(await position(), 6, 0.01, "Premiere's playhead");
    const last = await t.call("go_to_clip", { ...S, clip_id: second.clip_id, edge: "last_frame" });
    t.eq(last.frame, 359, "last frame of a clip that ends at 12 s");
    const mid = await t.call("go_to_clip", { ...S, track_type: "audio", track_index: 0, clip_index: 0, edge: "middle" });
    t.near(mid.seconds, 3, 0.02, "middle of the first audio clip");
    const end = await t.call("go_to_clip", { ...S, track_type: "audio", track_index: 0, clip_index: 1, edge: "end" });
    t.near(end.seconds, 10, 0.01, "end of the trimmed audio clip");
    t.near(await position(), 10, 0.01, "Premiere's playhead");
    await t.fails("go_to_clip", { ...S, clip_id: "nope" }, "NOT_FOUND");
  });

  await t.tool("play_timeline", async () => {
    try {
      const r = await t.call("play_timeline", { ...S, from: 1 });
      t.ok(r.playing === true, "reports playing");
      t.near(r.seconds, 1, 0.001, "starts from 1 s");
      await sleep(900);
      const now = await position();
      t.ok(now > 1.2 && now < 4, `the playhead advanced during playback (now ${now})`);
    } finally {
      await script("qe.stopPlayback(); return true;");
    }
  });

  await t.tool("stop_playback", async () => {
    try {
      await script("seq.setPlayerPosition(P.secToTicks(2)); qe.startPlayback(); return true;");
      await sleep(600);
      const r = await t.call("stop_playback", S);
      t.ok(r.playing === false, "reports stopped");
      await sleep(300);
      const p1 = await position();
      await sleep(500);
      const p2 = await position();
      t.ok(p1 > 2.1, `it had been playing (now ${p1})`);
      t.near(p2, p1, 0.001, "the playhead no longer moves");
    } finally {
      await script("qe.stopPlayback(); return true;");
    }
  });

  // ---- Source Monitor -----------------------------------------------------------------
  const sourceItem = () =>
    script("var it = app.sourceMonitor.getProjectItem(); return it ? { id: String(it.nodeId), name: it.name, pos: app.sourceMonitor.getPosition().seconds } : null;");

  await t.tool("open_in_source_monitor", async () => {
    await script("app.sourceMonitor.closeAllClips(); return true;");
    const r = await t.call("open_in_source_monitor", { item_id: t.items.video_a });
    t.ok(r.loaded === true, "loaded");
    t.eq(r.item.item_id, t.items.video_a, "item id");
    t.eq((await sourceItem()).name, "video_a.mp4", "Premiere's Source Monitor shows video_a");
    await t.fails("open_in_source_monitor", { item_id: "nope" }, "NOT_FOUND");
  });

  await t.tool("get_source_monitor_state", async () => {
    const r = await t.call("get_source_monitor_state");
    t.ok(r.loaded === true, "loaded");
    t.eq(r.item.name, "video_a.mp4", "name");
    t.ok(/video_a\.mp4$/i.test(r.item.media_path), "media path");
    t.near(r.position, 0, 0.01, "position at the start");
  });

  await t.tool("play_source_monitor", async () => {
    try {
      const r = await t.call("play_source_monitor", { speed: 1 });
      t.ok(r.playing === true && r.speed === 1, "reports playing");
      await sleep(800);
      const moving = (await sourceItem()).pos;
      t.ok(moving > 0.2, `the Source Monitor position advanced (now ${moving})`);
      const stop = await t.call("play_source_monitor", { speed: 0 });
      t.ok(stop.playing === false, "speed 0 stops");
      await sleep(300);
      const p1 = (await sourceItem()).pos;
      await sleep(400);
      t.near((await sourceItem()).pos, p1, 0.001, "position no longer moves");
    } finally {
      await script("app.sourceMonitor.play(0); return true;");
    }
  });

  await t.tool("open_file_in_source_monitor", async () => {
    const before = await script("return app.project.rootItem.children.numItems;");
    const r = await t.call("open_file_in_source_monitor", { path: t.media.video_c });
    t.ok(r.loaded === true, "loaded");
    t.eq(r.item.name, "video_c.mp4", "name");
    t.eq((await sourceItem()).name, "video_c.mp4", "Premiere's Source Monitor shows the file");
    t.eq(await script("return app.project.rootItem.children.numItems;"), before, "nothing was imported into the project");
    await t.fails("open_file_in_source_monitor", { path: t.out("no-such-file.mp4") }, "FILE_NOT_FOUND");
  });

  await t.tool("close_source_monitor_clip", async () => {
    const r = await t.call("close_source_monitor_clip");
    t.eq(r.closed.name, "video_c.mp4", "closed the front clip");
    t.ok(r.loaded === true && r.item.name === "video_a.mp4", "the previously opened clip is in front again");
    t.eq((await sourceItem()).name, "video_a.mp4", "Premiere's Source Monitor");
  });

  await t.tool("close_all_source_monitor_clips", async () => {
    await script('app.sourceMonitor.openProjectItem(P.item({item_id: "' + t.items.video_b + '"})); return true;');
    const r = await t.call("close_all_source_monitor_clips");
    t.ok(r.loaded === false && r.item === null, "empty afterwards");
    t.ok(r.was_loaded === true, "something was open before");
    t.eq(await sourceItem(), null, "Premiere's Source Monitor is empty");
    await t.fails("play_source_monitor", { speed: 1 }, "NOT_FOUND");
    const state = await t.call("get_source_monitor_state");
    t.ok(state.loaded === false && state.position === null, "state reports empty");
  });
}
