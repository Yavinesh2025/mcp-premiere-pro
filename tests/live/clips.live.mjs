// Live spec for group "clips": clip properties, timeline selection, linking, clip queries.
export default async function (t) {
  // V1: video_a (0-6), video_b (6-12), still, video_a again. A1: the audio of the three videos.
  const S = await t.sequence("main", ["video_a", "video_b", "still", "video_a"]);
  const sid = { sequence_id: S.sequence_id };
  const V = S.video[0];
  const A = S.audio[0];
  const [v0, v1, v2, v3] = V.map((c) => c.clip_id);
  const [a0, a1, a2] = A.map((c) => c.clip_id);
  const total = V.length + A.length;
  const idsOf = (list) => list.map((c) => c.clip_id).sort();
  const sameIds = (list, expected, message) => t.eq(idsOf(list), [...expected].sort(), message);
  const selection = async () => (await t.call("get_selected_clips", sid)).clips;
  const norm = (p) => String(p).replace(/\\/g, "/").toLowerCase();
  t.ok(V.length === 4 && A.length === 3, `fixture layout: 4 video + 3 audio clips (got ${V.length} + ${A.length})`);

  // ---- selection ---------------------------------------------------------------------------
  await t.tool("get_selected_clips", async () => {
    await t.call("deselect_all_clips", sid);
    const none = await t.call("get_selected_clips", sid);
    t.eq(none.selected_count, 0, "nothing selected");
    t.eq(none.clips, [], "empty list");
    await t.call("select_clips", { ...sid, clip_ids: [v1, a0] });
    const r = await t.call("get_selected_clips", sid);
    t.eq(r.selected_count, 2, "two selected");
    sameIds(r.clips, [v1, a0], "the selected ids");
    t.ok(r.clips.every((c) => c.selected === true), "clips report selected");
    await t.fails("get_selected_clips", { sequence_id: "nope" }, "NOT_FOUND");
  });

  await t.tool("select_clips", async () => {
    const one = await t.call("select_clips", { ...sid, clip_ids: [v0] });
    t.eq(one.matched_count, 1, "matched one");
    sameIds(one.clips, [v0], "exactly v0 (linked audio is not selected)");
    const two = await t.call("select_clips", { ...sid, clip_ids: [v1], add_to_selection: true });
    sameIds(two.clips, [v0, v1], "added to the selection");
    const repl = await t.call("select_clips", { ...sid, clip_ids: [v2] });
    sameIds(repl.clips, [v2], "replaced the selection");
    const linked = await t.call("select_clips", { ...sid, clip_ids: [v0], include_linked: true });
    sameIds(linked.clips, [v0, a0], "include_linked adds the audio");
    await t.fails("select_clips", { ...sid, clip_ids: [v1, "nope"] }, "NOT_FOUND");
    sameIds(await selection(), [v0, a0], "a failed call leaves the selection alone");
  });

  await t.tool("select_all_clips", async () => {
    const all = await t.call("select_all_clips", sid);
    t.eq(all.selected_count, total, "every clip selected");
    const vid = await t.call("select_all_clips", { ...sid, track_type: "video" });
    sameIds(vid.clips, [v0, v1, v2, v3], "only the video clips");
    sameIds(await selection(), [v0, v1, v2, v3], "read back");
  });

  await t.tool("deselect_all_clips", async () => {
    await t.call("select_all_clips", sid);
    const r = await t.call("deselect_all_clips", sid);
    t.eq(r.deselected_count, total, "reports how many were selected");
    t.eq(r.selected_count, 0, "nothing selected now");
    t.eq((await selection()).length, 0, "read back");
    const again = await t.call("deselect_all_clips", sid);
    t.eq(again.deselected_count, 0, "idempotent");
  });

  await t.tool("select_clips_by_name", async () => {
    const r = await t.call("select_clips_by_name", { ...sid, name_pattern: "VIDEO_A" });
    sameIds(r.clips, [v0, v3, a0, a2], "substring, case-insensitive, video and audio");
    const vid = await t.call("select_clips_by_name", { ...sid, name_pattern: "video_a", track_type: "video" });
    sameIds(vid.clips, [v0, v3], "track_type filter");
    const wild = await t.call("select_clips_by_name", { ...sid, name_pattern: "*.png", match: "wildcard" });
    sameIds(wild.clips, [v2], "wildcard");
    const re = await t.call("select_clips_by_name", { ...sid, name_pattern: "^video_[ab]\\.mp4$", match: "regex" });
    t.eq(re.matched_count, 6, "regex");
    const exact = await t.call("select_clips_by_name", { ...sid, name_pattern: "STILL.PNG", match: "exact" });
    sameIds(exact.clips, [v2], "exact, case-insensitive");
    const cs = await t.call("select_clips_by_name", { ...sid, name_pattern: "STILL.PNG", match: "exact", case_sensitive: true });
    t.eq(cs.matched_count, 0, "case-sensitive miss");
    t.eq(cs.selected_count, 0, "a miss leaves nothing selected");
    await t.call("select_clips", { ...sid, clip_ids: [v1] });
    const add = await t.call("select_clips_by_name", { ...sid, name_pattern: "still", add_to_selection: true });
    sameIds(add.clips, [v1, v2], "add_to_selection");
    await t.fails("select_clips_by_name", { ...sid, name_pattern: "(", match: "regex" }, "BAD_ARGS");
  });

  await t.tool("select_clips_in_range", async () => {
    const over = await t.call("select_clips_in_range", { ...sid, start: 5, end: 7 });
    sameIds(over.clips, [v0, v1, a0, a1], "overlap mode takes both sides of the cut");
    const inside = await t.call("select_clips_in_range", { ...sid, start: 6, end: 12, mode: "inside" });
    sameIds(inside.clips, [v1, a1], "inside mode");
    const touch = await t.call("select_clips_in_range", { ...sid, start: 6, end: 12 });
    sameIds(touch.clips, [v1, a1], "clips that only touch the range edges are not included");
    const track = await t.call("select_clips_in_range", { ...sid, start: 0, end: 1000, track_type: "video", track_index: 0 });
    sameIds(track.clips, [v0, v1, v2, v3], "track filter");
    const aud = await t.call("select_clips_in_range", { ...sid, start: 0, end: 7, track_type: "audio" });
    sameIds(aud.clips, [a0, a1], "track_type filter");
    await t.fails("select_clips_in_range", { ...sid, start: 5, end: 5 }, "BAD_ARGS");
  });

  await t.tool("select_clips_on_track", async () => {
    const r = await t.call("select_clips_on_track", { ...sid, track_type: "audio", track_index: 0 });
    sameIds(r.clips, [a0, a1, a2], "all of A1");
    const add = await t.call("select_clips_on_track", { ...sid, track_type: "video", track_index: 0, add_to_selection: true });
    t.eq(add.selected_count, total, "V1 added");
    const empty = await t.call("select_clips_on_track", { ...sid, track_type: "video", track_index: 1 });
    t.eq(empty.selected_count, 0, "an empty track selects nothing");
    await t.fails("select_clips_on_track", { ...sid, track_type: "video", track_index: 99 }, "NOT_FOUND");
  });

  await t.tool("select_clips_by_item", async () => {
    const r = await t.call("select_clips_by_item", { ...sid, item_id: t.items.video_a });
    sameIds(r.clips, [v0, v3, a0, a2], "every use of video_a");
    t.eq(r.item_id, t.items.video_a, "reports the item");
    const aud = await t.call("select_clips_by_item", { ...sid, item_name: "video_b.mp4", track_type: "audio" });
    sameIds(aud.clips, [a1], "by item name, audio only");
    const unused = await t.call("select_clips_by_item", { ...sid, item_id: t.items.music });
    t.eq(unused.matched_count, 0, "an unused item matches nothing");
    await t.fails("select_clips_by_item", { ...sid, item_id: "nope" }, "NOT_FOUND");
  });

  await t.tool("invert_clip_selection", async () => {
    await t.call("select_clips", { ...sid, clip_ids: [v0] });
    const r = await t.call("invert_clip_selection", sid);
    sameIds(r.clips, [v1, v2, v3, a0, a1, a2], "everything except v0");
    await t.call("select_clips", { ...sid, clip_ids: [v0, a0] });
    const vid = await t.call("invert_clip_selection", { ...sid, track_type: "video" });
    sameIds(vid.clips, [v1, v2, v3, a0], "video inverted, audio untouched");
    sameIds(await selection(), [v1, v2, v3, a0], "read back");
  });

  await t.tool("select_linked_clips", async () => {
    await t.call("select_clips", { ...sid, clip_ids: [v0, v2] });
    const r = await t.call("select_linked_clips", sid);
    t.eq(r.added_count, 1, "one linked clip added (the still has none)");
    sameIds(r.clips, [v0, v2, a0], "selection now includes the audio of v0");
    const again = await t.call("select_linked_clips", sid);
    t.eq(again.added_count, 0, "idempotent");
  });

  // ---- queries (before anything is renamed or disabled) ----------------------------------------
  await t.tool("find_clips", async () => {
    const all = await t.call("find_clips", sid);
    t.eq(all.total, total, "no filter returns everything");
    t.eq(all.clips[0].start, 0, "timeline order");
    t.eq(all.clips[0].track_type, "video", "video before audio at the same time");
    const byName = await t.call("find_clips", { ...sid, name_pattern: "video_b" });
    sameIds(byName.clips, [v1, a1], "name");
    const byItem = await t.call("find_clips", { ...sid, item_id: t.items.video_a, track_type: "video" });
    sameIds(byItem.clips, [v0, v3], "item + track type");
    const byPath = await t.call("find_clips", { ...sid, media_path: "STILL.PNG" });
    sameIds(byPath.clips, [v2], "media path");
    const dur = await t.call("find_clips", { ...sid, max_duration: 5.5 });
    sameIds(dur.clips, [v2], "max duration");
    const dur2 = await t.call("find_clips", { ...sid, min_duration: 5.5, track_type: "audio", track_index: 0 });
    sameIds(dur2.clips, [a0, a1, a2], "min duration + track");
    const range = await t.call("find_clips", { ...sid, range_start: 6, range_end: 12 });
    sameIds(range.clips, [v1, a1], "time range");
    await t.call("select_clips", { ...sid, clip_ids: [v3] });
    const sel = await t.call("find_clips", { ...sid, selected: true });
    sameIds(sel.clips, [v3], "selected");
    t.eq((await t.call("find_clips", { ...sid, disabled: true })).total, 0, "none disabled");
    t.eq((await t.call("find_clips", { ...sid, adjustment_layer: true })).total, 0, "no adjustment layers");
    t.eq((await t.call("find_clips", { ...sid, mogrt: false })).total, total, "no MOGRTs");
    const lim = await t.call("find_clips", { ...sid, limit: 2 });
    t.eq([lim.total, lim.returned, lim.clips.length], [total, 2, 2], "limit");
    sameIds(await selection(), [v3], "find does not change the selection");
    await t.fails("find_clips", { ...sid, track_index: 0 }, "BAD_ARGS");
  });

  await t.tool("count_clips", async () => {
    const r = await t.call("count_clips", sid);
    t.eq([r.total_clips, r.video_clips, r.audio_clips], [total, 4, 3], "totals");
    const v1row = r.tracks.find((x) => x.track_type === "video" && x.track_index === 0);
    const a1row = r.tracks.find((x) => x.track_type === "audio" && x.track_index === 0);
    t.eq([v1row.clip_count, a1row.clip_count], [4, 3], "per track");
    t.near(a1row.total_duration, 18, 0.05, "summed duration of A1");
    t.eq(r.tracks.find((x) => x.track_type === "video" && x.track_index === 1).clip_count, 0, "empty track listed");
    const item = r.items.find((x) => x.item_id === t.items.video_a);
    t.eq([item.clip_count, item.video_clips, item.audio_clips], [4, 2, 2], "per source item");
    t.eq(r.items[0].item_id, t.items.video_a, "most used item first");
    t.eq(r.source_item_count, 3, "three source items");
  });

  await t.tool("get_clip_neighbors", async () => {
    const mid = await t.call("get_clip_neighbors", { ...sid, clip_id: v1 });
    t.eq([mid.previous.clip_id, mid.next.clip_id], [v0, v2], "previous and next");
    t.eq([mid.gap_before, mid.gap_after], [0, 0], "no gaps");
    const first = await t.call("get_clip_neighbors", { ...sid, track_type: "video", track_index: 0, clip_index: 0 });
    t.eq(first.previous, null, "no previous at the track start");
    t.eq(first.gap_before, 0, "starts at 0");
    const last = await t.call("get_clip_neighbors", { ...sid, clip_id: a2 });
    t.eq(last.previous.clip_id, a1, "previous audio clip");
    t.near(last.gap_before, V[2].duration, 0.02, "the gap under the still");
    t.eq([last.next, last.gap_after], [null, null], "nothing after the last clip");
    await t.fails("get_clip_neighbors", { ...sid, clip_id: "nope" }, "NOT_FOUND");
  });

  await t.tool("get_clip_source_info", async () => {
    const r = await t.call("get_clip_source_info", { ...sid, clip_id: v1 });
    t.eq(r.item.item_id, t.items.video_b, "source item");
    t.eq(norm(r.media_path), norm(t.media.video_b), "media path");
    t.eq([r.source_in, r.source_out], [0, 6], "source range used");
    t.near(r.item_duration, 6, 0.05, "source duration");
    t.eq([r.speed, r.reversed, r.is_adjustment_layer, r.is_mogrt, r.offline], [1, false, false, false, false], "flags");
    t.eq(r.clip.clip_id, v1, "the clip");
    const still = await t.call("get_clip_source_info", { ...sid, clip_id: v2 });
    t.eq(still.item.item_id, t.items.still, "still item");
    t.near(still.source_out - still.source_in, V[2].duration, 0.02, "a still covers as much source as its length");
  });

  await t.tool("get_clip_details", async () => {
    const r = await t.call("get_clip_details", { ...sid, clip_id: v0 });
    t.eq([r.clip_id, r.track_type, r.track_index, r.clip_index], [v0, "video", 0, 0], "identity");
    t.eq([r.start, r.end, r.enabled, r.speed, r.speed_percent, r.reversed], [0, 6, true, 1, 100, false], "state");
    t.eq([r.time_interpolation, r.frame_blend, r.scale_to_frame_size], ["frame_sampling", false, false], "QE flags");
    t.eq(r.linked_clip_ids, [a0], "linked audio");
    t.eq(r.item.item_id, t.items.video_a, "source item");
    const still = await t.call("get_clip_details", { ...sid, clip_id: v2 });
    t.eq(still.linked_clip_ids, [], "a still has no linked clips");
  });

  await t.tool("select_clip_source_in_project", async () => {
    const r = await t.call("select_clip_source_in_project", { ...sid, clip_id: v1 });
    t.eq(r.item.item_id, t.items.video_b, "the source item");
    t.eq(r.selected_in_project, true, "Project panel selection contains it");
    const sel = await t.host("execute_extendscript", { script: "var s = app.getCurrentProjectViewSelection(); var o = []; var i; for (i = 0; s && i < s.length; i++) { o.push(String(s[i].nodeId)); } return o;", as_function: true });
    t.eq(sel.result, [t.items.video_b], "read back from the Project panel");
    const other = await t.call("select_clip_source_in_project", { ...sid, clip_id: a0 });
    t.eq(other.item.item_id, t.items.video_a, "works for audio clips");
  });

  await t.tool("match_frame", async () => {
    const r = await t.call("match_frame", { ...sid, time: 7.5 });
    t.eq(r.clip.clip_id, v1, "the video clip under the time");
    t.near(r.source_time, 1.5, 0.001, "source time");
    t.eq(r.source_frame, 45, "source frame");
    t.eq(r.item.item_id, t.items.video_b, "source item");
    t.eq(norm(r.media_path), norm(t.media.video_b), "media path");
    const aud = await t.call("match_frame", { ...sid, clip_id: a2, time: A[2].start + 2 });
    t.near(aud.source_time, 2, 0.001, "explicit audio clip");
    await t.host("execute_extendscript", { script: `var s = $._pmcp.seq({sequence_id: ${JSON.stringify(S.sequence_id)}}); s.setPlayerPosition($._pmcp.secToTicks(3)); return 1;`, as_function: true });
    const ph = await t.call("match_frame", sid);
    t.eq(ph.clip.clip_id, v0, "playhead default");
    t.near(ph.source_time, 3, 0.001, "source time at the playhead");
    await t.fails("match_frame", { ...sid, time: 1000 }, "NOT_FOUND");
    await t.fails("match_frame", { ...sid, clip_id: v0, time: 8 }, "BAD_ARGS");
    // speed-changed clip: timeline second 1 of a 2x clip shows source second 2
    const M = await t.sequence("match", ["video_a", "video_b"]);
    const mid = { sequence_id: M.sequence_id };
    await t.call("set_clip_speed", { ...mid, clip_id: M.video[0][0].clip_id, speed: 2 });
    const fast = await t.call("match_frame", { ...mid, time: 1 });
    t.near(fast.source_time, 2, 0.001, "2x clip");
    t.eq([fast.speed, fast.exact], [2, true], "reports the speed");
    // slowed clip that its neighbour cuts off: 6 s on the timeline show source 0-3
    const slow = await t.call("set_clip_speed", { ...mid, clip_id: M.video[0][1].clip_id, speed: 0.5, include_linked: false });
    const slowAt = await t.call("match_frame", { ...mid, clip_id: slow.clip.clip_id, time: slow.clip.start + 4 });
    t.near(slowAt.source_time, 2, 0.001, "0.5x clip");
    // reversed clip, cut in two: both pieces still map to (media length - offset)
    const R = await t.sequence("matchrev", ["video_a", "video_b"]);
    const rid = { sequence_id: R.sequence_id };
    await t.call("reverse_clip", { ...rid, clip_id: R.video[0][0].clip_id, include_linked: false });
    await t.host("execute_extendscript", { script: `var P = $._pmcp; var s = P.seq({sequence_id: ${JSON.stringify(R.sequence_id)}}); return P.qeTrack(s, "video", 0).razor(P.tc(s, 2));`, as_function: true, enable_qe: true });
    const rev1 = await t.call("match_frame", { ...rid, time: 1 });
    const rev2 = await t.call("match_frame", { ...rid, time: 3 });
    t.eq([rev1.clip.clip_index, rev2.clip.clip_index], [0, 1], "the two pieces");
    t.near(rev1.source_time, 5, 0.001, "reversed clip, first piece");
    t.near(rev2.source_time, 3, 0.001, "reversed clip, second piece");
    t.eq([rev1.reversed, rev1.exact], [true, false], "reversed results are flagged as not exact");
    const info = await t.call("get_clip_source_info", { ...rid, track_type: "video", track_index: 0, clip_index: 0 });
    t.eq([info.source_in, info.source_out, info.source_range_exact], [4, 6, false], "source range of a reversed piece");
  });

  // ---- linking ---------------------------------------------------------------------------------
  const L = await t.sequence("link", ["video_a", "video_b", "still"]);
  const lid = { sequence_id: L.sequence_id };
  const lv = L.video[0].map((c) => c.clip_id);
  const la = L.audio[0].map((c) => c.clip_id);

  await t.tool("get_linked_clips", async () => {
    const r = await t.call("get_linked_clips", { ...lid, clip_id: lv[0] });
    t.eq([r.is_linked, r.linked_count], [true, 1], "linked");
    t.eq(r.linked[0].clip_id, la[0], "its audio");
    t.eq(r.linked[0].track_type, "audio", "linked clip is described with its track");
    const back = await t.call("get_linked_clips", { ...lid, clip_id: la[0] });
    t.eq(back.linked[0].clip_id, lv[0], "symmetric");
    const still = await t.call("get_linked_clips", { ...lid, clip_id: lv[2] });
    t.eq([still.is_linked, still.linked], [false, []], "a still is not linked");
  });

  await t.tool("unlink_clips", async () => {
    const r = await t.call("unlink_clips", { ...lid, clip_ids: [lv[0]] });
    t.eq(r.unlinked_count, 2, "video and audio unlinked");
    sameIds(r.unlinked, [lv[0], la[0]], "the group");
    t.eq((await t.call("get_linked_clips", { ...lid, clip_id: lv[0] })).is_linked, false, "read back: video");
    t.eq((await t.call("get_linked_clips", { ...lid, clip_id: la[0] })).is_linked, false, "read back: audio");
    t.eq((await t.call("get_linked_clips", { ...lid, clip_id: lv[1] })).is_linked, true, "other clips keep their link");
    const again = await t.call("unlink_clips", { ...lid, clip_ids: [lv[0], lv[2]] });
    t.eq(again.unlinked_count, 0, "nothing left to unlink");
    t.eq(again.not_linked.sort(), [lv[0], lv[2]].sort(), "reported as not linked");
    await t.fails("unlink_clips", { ...lid, clip_ids: ["nope"] }, "NOT_FOUND");
  });

  await t.tool("link_clips", async () => {
    const r = await t.call("link_clips", { ...lid, clip_ids: [lv[0], la[0]] });
    t.eq(r.linked_count, 2, "two clips linked");
    const back = await t.call("get_linked_clips", { ...lid, clip_id: lv[0] });
    t.eq(back.linked.map((c) => c.clip_id), [la[0]], "read back");
    await t.fails("link_clips", { ...lid, clip_ids: [lv[0], "nope"] }, "NOT_FOUND");
  });

  // ---- enabled / name ----------------------------------------------------------------------------
  await t.tool("set_clip_enabled", async () => {
    const off = await t.call("set_clip_enabled", { ...sid, clip_id: v0, enabled: false });
    t.eq([off.enabled, off.clip.disabled], [false, true], "disabled");
    t.eq(off.linked_changed.map((c) => c.clip_id), [a0], "linked audio follows");
    sameIds((await t.call("find_clips", { ...sid, disabled: true })).clips, [v0, a0], "read back");
    const on = await t.call("set_clip_enabled", { ...sid, clip_id: v0, enabled: true, include_linked: false });
    t.eq([on.enabled, on.linked_changed.length], [true, 0], "video only");
    sameIds((await t.call("find_clips", { ...sid, disabled: true })).clips, [a0], "audio is still disabled");
    await t.call("set_clip_enabled", { ...sid, track_type: "audio", track_index: 0, clip_index: 0, enabled: true });
    t.eq((await t.call("find_clips", { ...sid, disabled: true })).total, 0, "all enabled again");
  });

  await t.tool("set_clips_enabled", async () => {
    const ids = await t.call("set_clips_enabled", { ...sid, enabled: false, clip_ids: [v1, a1] });
    t.eq([ids.matched_count, ids.changed_count], [2, 2], "by ids");
    const aud = await t.call("set_clips_enabled", { ...sid, enabled: false, track_type: "audio" });
    t.eq([aud.matched_count, aud.changed_count], [3, 2], "by filter; one was already disabled");
    sameIds((await t.call("find_clips", { ...sid, disabled: true })).clips, [v1, a0, a1, a2], "read back");
    const name = await t.call("set_clips_enabled", { ...sid, enabled: true, name_pattern: "video_b" });
    t.eq(name.changed_count, 2, "by name");
    const all = await t.call("set_clips_enabled", { ...sid, enabled: true, all: true });
    t.eq([all.matched_count, all.changed_count], [total, 2], "all=true");
    t.eq((await t.call("find_clips", { ...sid, disabled: true })).total, 0, "everything enabled");
    await t.fails("set_clips_enabled", { ...sid, enabled: false }, "BAD_ARGS");
    await t.fails("set_clips_enabled", { ...sid, enabled: false, clip_ids: ["nope"] }, "NOT_FOUND");
  });

  await t.tool("rename_clip", async () => {
    const r = await t.call("rename_clip", { ...sid, clip_id: v1, name: "Hero shot" });
    t.eq([r.previous_name, r.clip.name], ["video_b.mp4", "Hero shot"], "renamed");
    t.eq(r.linked_renamed.map((c) => c.clip_id), [a1], "linked audio renamed too");
    sameIds((await t.call("find_clips", { ...sid, name_pattern: "Hero shot", match: "exact" })).clips, [v1, a1], "read back");
    const solo = await t.call("rename_clip", { ...sid, clip_id: v1, name: "Hero video", include_linked: false });
    t.eq(solo.linked_renamed.length, 0, "video only");
    t.eq((await t.call("get_clip_details", { ...sid, clip_id: a1 })).name, "Hero shot", "audio keeps its name");
    const item = await t.call("get_clip_source_info", { ...sid, clip_id: v1 });
    t.eq(item.item.name, "video_b.mp4", "the project item is not renamed");
    await t.fails("rename_clip", { ...sid, clip_id: v1, name: "   " }, "BAD_ARGS");
  });

  await t.tool("rename_clips", async () => {
    const r = await t.call("rename_clips", { ...sid, pattern: "Shot {n}", track_type: "video", start_number: 5, padding: 2 });
    t.eq(r.renamed_count, 4, "four video clips");
    t.eq(r.clips.map((c) => c.name), ["Shot 05", "Shot 06", "Shot 07", "Shot 08"], "numbered in timeline order");
    t.eq(r.clips.map((c) => c.clip_id), [v0, v1, v2, v3], "order");
    t.eq(r.clips[1].previous_name, "Hero video", "previous name reported");
    t.eq((await t.call("find_clips", { ...sid, name_pattern: "Shot ??", match: "wildcard" })).total, 4, "read back");
    const byIds = await t.call("rename_clips", { ...sid, pattern: "{track}.{index} {source} #{n}", clip_ids: [a2, a0] });
    t.eq(byIds.clips.map((c) => c.name), ["A1.2 video_a.mp4 #1", "A1.0 video_a.mp4 #2"], "placeholders, ids order");
    const keep = await t.call("rename_clips", { ...sid, pattern: "{name} (alt)", name_pattern: "Shot 07" });
    t.eq(keep.clips.map((c) => c.name), ["Shot 07 (alt)"], "{name} keeps the current name");
    await t.fails("rename_clips", { ...sid, pattern: "X {n}" }, "BAD_ARGS");
  });

  // ---- speed / interpolation -------------------------------------------------------------------
  const SP = await t.sequence("speed", ["video_a", "video_b", "still"]);
  const pid = { sequence_id: SP.sequence_id };
  const pv = SP.video[0].map((c) => c.clip_id);
  const pa = SP.audio[0].map((c) => c.clip_id);

  await t.tool("get_clip_speed", async () => {
    const r = await t.call("get_clip_speed", { ...pid, clip_id: pv[1] });
    t.eq([r.speed, r.speed_percent, r.reversed, r.duration], [1, 100, false, 6], "normal speed");
    t.eq([r.time_interpolation, r.frame_blend], ["frame_sampling", false], "interpolation");
    const a = await t.call("get_clip_speed", { ...pid, track_type: "audio", track_index: 0, clip_index: 0 });
    t.eq(a.speed, 1, "audio clip");
    // Reading a clip of a sequence that is not active must leave the active sequence alone.
    const active = async () => (await t.host("execute_extendscript", { script: "String(app.project.activeSequence.sequenceID)" })).result;
    t.eq(await active(), SP.sequence_id, "the speed sequence is the active one");
    const other = await t.call("get_clip_speed", { ...sid, clip_id: v0 });
    t.eq(other.speed, 1, "clip of another sequence");
    t.eq(await active(), SP.sequence_id, "active sequence unchanged after get_clip_speed");
    await t.call("get_clip_details", { ...sid, clip_id: v0 });
    t.eq(await active(), SP.sequence_id, "active sequence unchanged after get_clip_details");
  });

  await t.tool("set_clip_speed", async () => {
    const r = await t.call("set_clip_speed", { ...pid, clip_id: pv[0], speed: 2 });
    t.eq([r.clip.speed, r.clip.duration, r.clip.start], [2, 3, 0], "twice as fast, half as long");
    t.eq([r.previous.speed, r.previous.duration], [1, 6], "previous state");
    t.eq(r.linked_changed.length, 1, "linked audio changed");
    t.eq([r.linked_changed[0].speed, r.linked_changed[0].duration], [2, 3], "audio matches");
    const back = await t.call("get_clip_speed", { ...pid, track_type: "video", track_index: 0, clip_index: 0 });
    t.eq([back.speed, back.speed_percent, back.duration], [2, 200, 3], "read back");
    const next = await t.call("get_clip_neighbors", { ...pid, track_type: "video", track_index: 0, clip_index: 0 });
    t.near(next.gap_after, 3, 0.02, "a faster clip leaves a gap");
    const solo = await t.call("set_clip_speed", { ...pid, clip_id: pv[1], speed: 1.5, include_linked: false });
    t.eq([solo.clip.speed, solo.clip.duration, solo.linked_changed.length], [1.5, 4, 0], "video only");
    t.eq((await t.call("get_clip_speed", { ...pid, clip_id: pa[1] })).speed, 1, "its audio keeps its speed");
    const rev = await t.call("set_clip_speed", { ...pid, clip_id: pv[1], speed: 1.5, reverse: true, include_linked: false });
    t.eq(rev.clip.reversed, true, "reverse option");
    await t.fails("set_clip_speed", { ...pid, clip_id: "nope", speed: 2 }, "NOT_FOUND");
    await t.fails("set_clip_speed", { ...pid, clip_id: pv[2], speed: 2 }, "UNSUPPORTED"); // a still has no speed

    // A slower clip keeps its timeline duration (it then shows only the start of its source).
    const W = await t.sequence("slow", ["video_a", "video_b"]);
    const wid = { sequence_id: W.sequence_id };
    const slow = await t.call("set_clip_speed", { ...wid, clip_id: W.video[0][1].clip_id, speed: 0.5 });
    t.eq([slow.clip.speed, slow.clip.duration, slow.clip.start], [0.5, 6, 6], "half speed, same length");
    t.eq(slow.linked_changed.map((c) => c.speed), [0.5], "audio slowed too");
    const src = await t.call("get_clip_source_info", { ...wid, clip_id: slow.clip.clip_id });
    t.eq([src.source_in, src.source_out, src.source_range_exact], [0, 3, true], "6 s at half speed cover 3 s of source");

    // On a razored piece Premiere applies another speed than asked: the tool undoes that and fails.
    await t.host("execute_extendscript", { script: `var P = $._pmcp; var s = P.seq({sequence_id: ${JSON.stringify(W.sequence_id)}}); return P.qeTrack(s, "video", 0).razor(P.tc(s, 2));`, as_function: true, enable_qe: true });
    const cut = (await t.call("find_clips", { ...wid, track_type: "video", track_index: 0 })).clips;
    t.eq(cut.map((c) => [c.start, c.end]), [[0, 2], [2, 6], [6, 12]], "razored into two pieces");
    await t.fails("set_clip_speed", { ...wid, clip_id: cut[1].clip_id, speed: 2, include_linked: false }, "UNSUPPORTED");
    const same = (await t.call("find_clips", { ...wid, track_type: "video", track_index: 0 })).clips;
    t.eq(same.map((c) => [c.start, c.end, c.speed, c.in_point, c.out_point]), [[0, 2, 1, 0, 2], [2, 6, 1, 2, 6], [6, 12, 0.5, 0, 6]], "the refused change was undone");
  });

  await t.tool("reverse_clip", async () => {
    const R = await t.sequence("reverse", ["video_a", "video_b"]);
    const rid = { sequence_id: R.sequence_id };
    const r = await t.call("reverse_clip", { ...rid, clip_id: R.video[0][0].clip_id });
    t.eq([r.clip.reversed, r.clip.speed, r.clip.duration], [true, 1, 6], "reversed, same speed and length");
    t.eq(r.linked_changed.map((c) => c.reversed), [true], "audio reversed too");
    t.eq((await t.call("get_clip_speed", { ...rid, track_type: "video", track_index: 0, clip_index: 0 })).reversed, true, "read back");
    const fwd = await t.call("reverse_clip", { ...rid, track_type: "video", track_index: 0, clip_index: 0, reversed: false });
    t.eq(fwd.clip.reversed, false, "forwards again");
    t.eq((await t.call("get_clip_speed", { ...rid, track_type: "audio", track_index: 0, clip_index: 0 })).reversed, false, "audio forwards again");
    // A trimmed clip keeps its part of the source when reversed.
    await t.host("execute_extendscript", { script: `var P = $._pmcp; var s = P.seq({sequence_id: ${JSON.stringify(R.sequence_id)}}); return P.qeTrack(s, "video", 0).razor(P.tc(s, 8));`, as_function: true, enable_qe: true });
    const piece = await t.call("reverse_clip", { ...rid, track_type: "video", track_index: 0, clip_index: 1, include_linked: false });
    t.eq([piece.clip.start, piece.clip.end, piece.clip.reversed, piece.clip.speed], [6, 8, true, 1], "razored piece reversed in place");
    const src = await t.call("get_clip_source_info", { ...rid, clip_id: piece.clip.clip_id });
    t.eq([src.source_in, src.source_out], [0, 2], "still the first two seconds of its source");
    await t.fails("reverse_clip", { ...rid, clip_id: "nope" }, "NOT_FOUND");
  });

  await t.tool("set_clip_frame_blend", async () => {
    const on = await t.call("set_clip_frame_blend", { ...pid, clip_id: pv[1], enabled: true });
    t.eq([on.frame_blend, on.time_interpolation], [true, "frame_blending"], "on");
    t.eq((await t.call("get_clip_speed", { ...pid, clip_id: pv[1] })).frame_blend, true, "read back");
    const off = await t.call("set_clip_frame_blend", { ...pid, clip_id: pv[1], enabled: false });
    t.eq([off.frame_blend, off.time_interpolation], [false, "frame_sampling"], "off");
    await t.fails("set_clip_frame_blend", { ...pid, clip_id: pa[1], enabled: true }, "BAD_ARGS");
  });

  await t.tool("set_clip_time_interpolation", async () => {
    for (const mode of ["optical_flow", "frame_blending", "frame_sampling"]) {
      const r = await t.call("set_clip_time_interpolation", { ...pid, clip_id: pv[1], mode });
      t.eq(r.time_interpolation, mode, mode);
      t.eq(r.frame_blend, mode === "frame_blending", "frame_blend flag follows");
      t.eq((await t.call("get_clip_details", { ...pid, clip_id: pv[1] })).time_interpolation, mode, "read back " + mode);
    }
    await t.fails("set_clip_time_interpolation", { ...pid, clip_id: pa[1], mode: "optical_flow" }, "BAD_ARGS");
  });

  await t.tool("set_clip_scale_to_frame_size", async () => {
    const on = await t.call("set_clip_scale_to_frame_size", { ...pid, clip_id: pv[2], enabled: true });
    t.eq(on.scale_to_frame_size, true, "on");
    t.eq((await t.call("get_clip_details", { ...pid, clip_id: pv[2] })).scale_to_frame_size, true, "read back");
    const off = await t.call("set_clip_scale_to_frame_size", { ...pid, clip_id: pv[2], enabled: false });
    t.eq(off.scale_to_frame_size, false, "off");
    await t.fails("set_clip_scale_to_frame_size", { ...pid, clip_id: pa[0], enabled: true }, "BAD_ARGS");
  });

  // ---- removing ----------------------------------------------------------------------------------
  await t.tool("remove_selected_clips", async () => {
    const R = await t.sequence("remove", ["video_a", "video_b", "video_c"]);
    const rid = { sequence_id: R.sequence_id };
    const rv = R.video[0].map((c) => c.clip_id);
    const ra = R.audio[0].map((c) => c.clip_id);
    await t.call("deselect_all_clips", rid);
    await t.fails("remove_selected_clips", rid, "NOT_FOUND");
    await t.call("select_clips", { ...rid, clip_ids: [rv[0]], include_linked: true });
    const lift = await t.call("remove_selected_clips", rid);
    t.eq([lift.removed_count, lift.ripple, lift.remaining_clip_count], [2, false, 3], "video and its audio removed");
    sameIds(lift.removed, [rv[0], ra[0]], "the removed clips");
    const after = await t.call("find_clips", rid);
    t.eq(after.clips.map((c) => [c.clip_id, c.start]), [[rv[1], 6], [ra[1], 6], [rv[2], 12]], "the others did not move");
    await t.call("select_clips", { ...rid, clip_ids: [rv[1]], include_linked: true });
    const rip = await t.call("remove_selected_clips", { ...rid, ripple: true });
    t.eq([rip.removed_count, rip.ripple, rip.remaining_clip_count], [2, true, 1], "ripple removal");
    const left = await t.call("find_clips", rid);
    t.eq(left.clips.map((c) => c.clip_id), [rv[2]], "only the last clip is left");
    t.eq([left.clips[0].start, left.clips[0].end], [6, 10], "the following clip moved left into the gap");
  });
}
