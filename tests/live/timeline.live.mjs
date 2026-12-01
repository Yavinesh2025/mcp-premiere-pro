// Live spec for group "timeline": structural editing of sequences.
// Every block builds its own sequence(s) and asserts on the structure read back from Premiere.
export default async function (t) {
  const TOL = 0.02;

  const list = async (seq, extra = {}) => (await t.call("list_clips", { sequence_id: seq.sequence_id, ...extra })).clips;
  const video = (seq, index = 0) => list(seq, { track_type: "video", track_index: index });
  const audio = (seq, index = 0) => list(seq, { track_type: "audio", track_index: index });
  /** "0-6 6-12" for a list of clips: the shape of a track at a glance. */
  const shape = (clips) => clips.map((c) => `${+c.start.toFixed(2)}-${+c.end.toFixed(2)}`).join(" ");
  const id = (seq) => ({ sequence_id: seq.sequence_id });

  // ---- queries -----------------------------------------------------------------------------
  const q = await t.sequence("queries");

  await t.tool("list_clips", async () => {
    const all = await t.call("list_clips", id(q));
    t.eq(all.total, 4, "two video and two audio clips");
    t.eq(shape(all.clips.filter((c) => c.track_type === "video")), "0-6 6-12", "video layout");
    const v = await t.call("list_clips", { ...id(q), track_type: "video" });
    t.eq(v.total, 2, "track_type filter");
    const b = await t.call("list_clips", { ...id(q), name_contains: "VIDEO_B" });
    t.eq(b.total, 2, "name_contains is case-insensitive");
    t.ok(b.clips.every((c) => c.name === "video_b.mp4"), "only video_b clips");
    const rx = await t.call("list_clips", { ...id(q), name_regex: "^video_a\\.", track_type: "audio", track_index: 0 });
    t.eq(rx.total, 1, "regex + one track");
    const byItem = await t.call("list_clips", { ...id(q), item_id: t.items.video_a });
    t.eq(byItem.total, 2, "item_id filter");
    const dis = await t.call("list_clips", { ...id(q), disabled_only: true });
    t.eq(dis.total, 0, "no disabled clips");
    const lim = await t.call("list_clips", { ...id(q), limit: 1 });
    t.ok(lim.returned === 1 && lim.truncated === true && lim.total === 4, "limit reports truncation");
    await t.fails("list_clips", { sequence_id: "nope" }, "NOT_FOUND");
  });

  await t.tool("get_clip_info", async () => {
    const r = await t.call("get_clip_info", { ...id(q), clip_id: q.video[0][0].clip_id });
    t.eq(r.name, "video_a.mp4", "name");
    t.near(r.start, 0, TOL, "start");
    t.near(r.end, 6, TOL, "end");
    t.eq(r.duration_frames, 180, "frames");
    t.eq(r.source.item_id, t.items.video_a, "source item");
    t.eq(r.linked_clips.length, 1, "one linked audio clip");
    t.eq(r.linked_clips[0].track_type, "audio", "linked clip is audio");
    t.ok(r.previous_clip === null && r.next_clip.name === "video_b.mp4", "neighbours");
    t.near(r.gap_after, 0, TOL, "no gap after");
    t.ok(r.components.length >= 2, "components listed");
    const byPos = await t.call("get_clip_info", { ...id(q), track_type: "audio", track_index: 0, clip_index: 1 });
    t.eq(byPos.name, "video_b.mp4", "addressed by position");
    await t.fails("get_clip_info", { ...id(q), clip_id: "nope" }, "NOT_FOUND");
  });

  await t.tool("get_clip_at_time", async () => {
    const r = await t.call("get_clip_at_time", { ...id(q), time: 7 });
    t.eq(r.count, 2, "video and audio under 7 s");
    t.eq(r.clips[0].track_type, "video", "video first");
    t.eq(r.clips[0].name, "video_b.mp4", "video_b");
    t.near(r.clips[0].offset_in_clip, 1, TOL, "offset into the clip");
    const edge = await t.call("get_clip_at_time", { ...id(q), time: 6, track_type: "video" });
    t.eq(edge.clips.map((c) => c.name), ["video_b.mp4"], "a clip covers its start, not its end");
    const none = await t.call("get_clip_at_time", { ...id(q), time: 30 });
    t.eq(none.count, 0, "nothing after the end");
  });

  await t.tool("get_clips_in_range", async () => {
    const r = await t.call("get_clips_in_range", { ...id(q), start: 5, end: 7 });
    t.eq(r.count, 4, "both clips on both tracks overlap 5-7");
    t.near(r.clips[0].seconds_in_range, 1, TOL, "overlap amount");
    const inside = await t.call("get_clips_in_range", { ...id(q), start: 5, end: 7, fully_inside: true });
    t.eq(inside.count, 0, "nothing lies fully inside");
    const first = await t.call("get_clips_in_range", { ...id(q), start: 0, end: 6, fully_inside: true, track_type: "video" });
    t.eq(first.clips.map((c) => c.name), ["video_a.mp4"], "video_a fully inside 0-6");
    await t.fails("get_clips_in_range", { ...id(q), start: 5, end: 5 }, "BAD_ARGS");
  });

  // ---- cutting -----------------------------------------------------------------------------
  await t.tool("razor_track", async () => {
    const s = await t.sequence("razor_track");
    const r = await t.call("razor_track", { ...id(s), track_type: "video", track_index: 0, time: 2 });
    t.ok(r.cut === true, "cut made");
    t.near(r.left.end, 2, TOL, "left half ends at the cut");
    t.near(r.right.start, 2, TOL, "right half starts at the cut");
    t.near(r.right.in_point, 2, TOL, "right half continues the source");
    t.eq(shape(await video(s)), "0-2 2-6 6-12", "video track cut");
    t.eq(shape(await audio(s)), "0-6 6-12", "audio track untouched");
    const onEdit = await t.call("razor_track", { ...id(s), track_type: "video", track_index: 0, time: 6 });
    t.ok(onEdit.cut === false, "no cut on an existing edit");
    await t.fails("razor_track", { ...id(s), track_type: "video", track_index: 9, time: 1 }, "NOT_FOUND");
  });

  await t.tool("razor_all_tracks", async () => {
    const s = await t.sequence("razor_all");
    const r = await t.call("razor_all_tracks", { ...id(s), time: 3 });
    t.eq(r.cuts, 2, "V1 and A1 cut");
    t.eq(r.clips_starting_at_time.length, 2, "two right halves");
    t.eq(shape(await video(s)), "0-3 3-6 6-12", "video");
    t.eq(shape(await audio(s)), "0-3 3-6 6-12", "audio");
    const before = (await list(s)).length;
    const tg = await t.call("razor_all_tracks", { ...id(s), time: 9, targeted_only: true });
    t.eq((await list(s)).length, before + tg.cuts, "targeted cut count matches the clips that appeared");
    t.ok(tg.cuts <= tg.tracks_considered, "only targeted tracks were cut");
  });

  await t.tool("razor_at_times", async () => {
    const s = await t.sequence("razor_times");
    const r = await t.call("razor_at_times", { ...id(s), times: [8, 1, 2.5, 1, 4, 5, 10] });
    t.eq(r.cuts, 12, "six distinct times on two tracks");
    t.eq(shape(await video(s)), "0-1 1-2.5 2.5-4 4-5 5-6 6-8 8-10 10-12", "video cut at every time");
    t.eq(r.total_clips, 16, "clip count");
    const one = await t.call("razor_at_times", { ...id(s), times: [11, 6], track_type: "audio", track_index: 0 });
    t.eq(one.cuts, 1, "only the audio track, and 6 s is already an edit");
    t.eq((await video(s)).length, 8, "video unchanged by the audio-only cut");
  });

  await t.tool("split_clip", async () => {
    const s = await t.sequence("split");
    const r = await t.call("split_clip", { ...id(s), clip_id: s.video[0][0].clip_id, time: 2 });
    t.near(r.left.end, 2, TOL, "left ends at 2");
    t.near(r.right.start, 2, TOL, "right starts at 2");
    t.near(r.right.end, 6, TOL, "right ends at 6");
    t.eq(r.linked.length, 1, "linked audio was cut too");
    t.eq(r.linked[0].right.track_type, "audio", "audio halves reported");
    t.eq(shape(await audio(s)), "0-2 2-6 6-12", "audio cut");
    const rightInfo = await t.call("get_clip_info", { ...id(s), clip_id: r.right.clip_id });
    t.eq(rightInfo.linked_clips.map((c) => c.clip_id), [r.linked[0].right.clip_id], "the right halves are linked to each other");
    const leftInfo = await t.call("get_clip_info", { ...id(s), clip_id: r.left.clip_id });
    t.eq(leftInfo.linked_clips.map((c) => c.clip_id), [r.linked[0].left.clip_id], "the left halves are linked to each other");
    const solo = await t.call("split_clip", { ...id(s), clip_id: r.right.clip_id, time: 4, include_linked: false });
    t.eq(solo.linked.length, 0, "no linked cut");
    t.eq(shape(await video(s)), "0-2 2-4 4-6 6-12", "video cut again");
    t.eq(shape(await audio(s)), "0-2 2-6 6-12", "audio left alone");
    await t.fails("split_clip", { ...id(s), clip_id: solo.right.clip_id, time: 6 }, "BAD_ARGS");
  });

  // ---- trimming ----------------------------------------------------------------------------
  await t.tool("trim_clip_end", async () => {
    const s = await t.sequence("trim_end");
    const a = s.video[0][0].clip_id;
    const r = await t.call("trim_clip_end", { ...id(s), clip_id: a, time: 4 });
    t.near(r.clip.end, 4, TOL, "end moved");
    t.near(r.clip.start, 0, TOL, "start kept");
    t.near(r.clip.out_point, 4, TOL, "source out follows");
    t.eq(r.linked.length, 1, "linked audio reported");
    t.near(r.linked[0].end, 4, TOL, "linked audio trimmed");
    t.eq(shape(await video(s)), "0-4 6-12", "neighbour did not move");
    const back = await t.call("trim_clip_end", { ...id(s), clip_id: a, delta: 1 });
    t.near(back.clip.end, 5, TOL, "extended by delta");
    const rip = await t.call("trim_clip_end", { ...id(s), clip_id: a, delta: -2, ripple: true });
    t.near(rip.clip.end, 3, TOL, "trimmed with ripple");
    t.eq(shape(await video(s)), "0-3 4-10", "later clip followed by the same amount");
    t.eq(shape(await audio(s)), "0-3 4-10", "audio stayed in sync");
    const clamp = await t.call("trim_clip_end", { ...id(s), clip_id: a, time: 5.5 });
    t.near(clamp.clip.end, 4, TOL, "without ripple a clip never grows into its neighbour");
    await t.fails("trim_clip_end", { ...id(s), clip_id: a }, "BAD_ARGS");
  });

  await t.tool("trim_clip_start", async () => {
    const s = await t.sequence("trim_start");
    const b = s.video[0][1].clip_id;
    const r = await t.call("trim_clip_start", { ...id(s), clip_id: b, time: 8 });
    t.near(r.clip.start, 8, TOL, "start moved");
    t.near(r.clip.end, 12, TOL, "end kept");
    t.near(r.clip.in_point, 2, TOL, "source in moved with the edge");
    t.near(r.clip.out_point, 6, TOL, "source out kept");
    t.near(r.linked[0].start, 8, TOL, "linked audio trimmed");
    t.near(r.linked[0].in_point, 2, TOL, "linked audio source in");
    t.eq(shape(await video(s)), "0-6 8-12", "layout");
    const ext = await t.call("trim_clip_start", { ...id(s), clip_id: b, delta: -1 });
    t.near(ext.clip.start, 7, TOL, "extended back by 1 s");
    t.near(ext.clip.in_point, 1, TOL, "source in followed");
    const clamp = await t.call("trim_clip_start", { ...id(s), clip_id: b, time: 3 });
    t.near(clamp.clip.start, 6, TOL, "stops at the previous clip");
    t.near(clamp.clip.in_point, 0, TOL, "back to the first source frame");
    await t.fails("trim_clip_start", { ...id(s), clip_id: b, time: 12 }, "BAD_ARGS");
  });

  await t.tool("set_clip_bounds", async () => {
    const s = await t.sequence("bounds");
    const b = s.video[0][1].clip_id;
    const r = await t.call("set_clip_bounds", { ...id(s), clip_id: b, start: 7, end: 10 });
    t.near(r.clip.start, 7, TOL, "start");
    t.near(r.clip.end, 10, TOL, "end");
    t.near(r.clip.in_point, 1, TOL, "source in");
    t.near(r.clip.out_point, 4, TOL, "source out");
    t.near(r.linked[0].start, 7, TOL, "linked start");
    t.near(r.linked[0].end, 10, TOL, "linked end");
    t.eq(shape(await video(s)), "0-6 7-10", "layout");
    await t.fails("set_clip_bounds", { ...id(s), clip_id: b, start: 9, end: 8 }, "BAD_ARGS");
  });

  await t.tool("set_clip_in_out", async () => {
    const s = await t.sequence("in_out");
    const b = s.video[0][1].clip_id;
    const r = await t.call("set_clip_in_out", { ...id(s), clip_id: b, source_in: 1, source_out: 3 });
    t.near(r.clip.in_point, 1, TOL, "source in");
    t.near(r.clip.out_point, 3, TOL, "source out");
    t.near(r.clip.start, 6, TOL, "start kept");
    t.near(r.clip.duration, 2, TOL, "duration follows the source range");
    const a = (await audio(s))[1];
    t.near(a.end, 12, TOL, "linked audio is not changed");
    const o = await t.call("set_clip_in_out", { ...id(s), clip_id: b, source_out: 5 });
    t.near(o.clip.in_point, 1, TOL, "in kept");
    t.near(o.clip.end, 10, TOL, "end follows the new out point");
    await t.fails("set_clip_in_out", { ...id(s), clip_id: b, source_in: 4, source_out: 2 }, "BAD_ARGS");
  });

  await t.tool("set_clip_duration", async () => {
    const s = await t.sequence("duration");
    const a = s.video[0][0].clip_id;
    const r = await t.call("set_clip_duration", { ...id(s), clip_id: a, duration: 3, ripple: true });
    t.near(r.clip.duration, 3, TOL, "duration");
    t.near(r.linked[0].duration, 3, TOL, "linked audio duration");
    t.eq(shape(await video(s)), "0-3 3-9", "later clip rippled");
    t.eq(shape(await audio(s)), "0-3 3-9", "audio rippled");
    t.near(r.sequence_duration, 9, TOL, "sequence got shorter");
    const g = await t.call("set_clip_duration", { ...id(s), clip_id: a, duration: 5, ripple: true });
    t.near(g.clip.duration, 5, TOL, "grown again");
    t.eq(shape(await video(s)), "0-5 5-11", "later clip pushed right");
    const n = await t.call("set_clip_duration", { ...id(s), clip_id: a, duration: 2 });
    t.near(n.clip.duration, 2, TOL, "no ripple");
    t.eq(shape(await video(s)), "0-2 5-11", "gap left without ripple");
    const max = await t.call("set_clip_duration", { ...id(s), clip_id: a, duration: 9, ripple: true });
    t.near(max.clip.duration, 6, TOL, "a clip cannot grow past its 6 s of source media");
    t.eq(shape(await video(s)), "0-6 9-15", "later clip followed the real change");
  });

  await t.tool("set_clips_duration", async () => {
    const s = await t.sequence("stills", ["still", "still_b", "still"]);
    const L = s.video[0][0].duration; // the default still duration is a Premiere preference
    t.eq(shape(await video(s)), `0-${L} ${L}-${2 * L} ${2 * L}-${3 * L}`, "setup: three stills back to back");
    const r = await t.call("set_clips_duration", { ...id(s), duration: 2, track_type: "video", track_index: 0 });
    t.eq(r.changed, 3, "three clips changed");
    t.eq(shape(await video(s)), "0-2 2-4 4-6", "2 s each, contiguous");
    t.near(r.sequence_duration, 6, TOL, "sequence duration");
    const g = await t.call("set_clips_duration", { ...id(s), duration: 7, clip_ids: r.clips.map((c) => c.clip_id) });
    t.eq(shape(await video(s)), "0-7 7-14 14-21", "stills grow and stay contiguous");
    t.eq(g.not_found.length, 0, "all found");
    const m = await t.sequence("mixed", ["video_a", "still", "video_b"]);
    const mr = await t.call("set_clips_duration", { ...id(m), duration: 2, stills_only: true });
    t.eq(mr.changed, 1, "only the still changed");
    t.eq(shape(await video(m)), "0-6 6-8 8-14", "video after the still followed");
    t.eq(shape(await audio(m)), "0-6 8-14", "the audio of the later clip followed too, so sync is kept");
    const nr = await t.call("set_clips_duration", { ...id(m), duration: 1, stills_only: true, ripple: false });
    t.eq(shape(await video(m)), "0-6 6-7 8-14", "without ripple a gap stays");
    t.eq(nr.ripple, false, "ripple flag reported");
  });

  // ---- removing ----------------------------------------------------------------------------
  await t.tool("remove_clip", async () => {
    const s = await t.sequence("remove", ["video_a", "video_b", "video_a"]);
    const r = await t.call("remove_clip", { ...id(s), clip_id: s.video[0][1].clip_id });
    t.eq(r.removed_count, 2, "video and its linked audio");
    t.eq(shape(await video(s)), "0-6 12-18", "gap left");
    t.eq(shape(await audio(s)), "0-6 12-18", "audio gap left");
    const rip = await t.call("remove_clip", { ...id(s), clip_id: s.video[0][0].clip_id, ripple: true });
    t.eq(rip.removed_count, 2, "two more removed");
    t.eq(shape(await video(s)), "6-12", "later clip moved left by the removed length");
    t.eq(shape(await audio(s)), "6-12", "audio moved with it");
    const solo = await t.call("remove_clip", { ...id(s), track_type: "audio", track_index: 0, clip_index: 0, include_linked: false });
    t.eq(solo.removed_count, 1, "only the audio clip");
    t.eq((await video(s)).length, 1, "video clip kept");
    await t.fails("remove_clip", { ...id(s), clip_id: "nope" }, "NOT_FOUND");
    const k = await t.sequence("remove_blocked");
    const blocked = await t.call("remove_clip", { ...id(k), clip_id: k.video[0][0].clip_id, ripple: true, include_linked: false });
    t.eq(shape(await video(k)), "0-6", "video closed up");
    t.eq(shape(await audio(k)), "0-6 6-12", "the audio track could not follow: its clip is still in the way");
    t.eq(blocked.tracks_not_rippled, [{ track_type: "audio", track_index: 0 }], "the track that stayed is reported");
  });

  await t.tool("remove_clips", async () => {
    const s = await t.sequence("remove_many", ["video_a", "video_b", "video_a", "video_b"]);
    const r = await t.call("remove_clips", { ...id(s), clip_ids: [s.video[0][0].clip_id, s.video[0][2].clip_id, "bogus"], ripple: true });
    t.eq(r.removed_count, 4, "two video clips and their audio");
    t.eq(r.not_found, ["bogus"], "unknown id reported");
    t.eq(shape(await video(s)), "0-6 6-12", "remaining clips closed up");
    t.eq(shape(await audio(s)), "0-6 6-12", "audio closed up");
    t.ok((await video(s)).every((c) => c.name === "video_b.mp4"), "the video_b clips remain");
    const n = await t.call("remove_clips", { ...id(s), clip_ids: [(await video(s))[0].clip_id], include_linked: false });
    t.eq(n.removed_count, 1, "one clip, no ripple, no linked");
    t.eq(shape(await video(s)), "6-12", "gap left on video");
    t.eq(shape(await audio(s)), "0-6 6-12", "audio untouched");
  });

  // ---- moving ------------------------------------------------------------------------------
  await t.tool("move_clip", async () => {
    const s = await t.sequence("move");
    const b = s.video[0][1].clip_id;
    const r = await t.call("move_clip", { ...id(s), clip_id: b, delta: 2 });
    t.near(r.clip.start, 8, TOL, "moved 2 s later");
    t.near(r.clip.duration, 6, TOL, "duration kept");
    t.near(r.linked[0].start, 8, TOL, "linked audio moved");
    const abs = await t.call("move_clip", { ...id(s), clip_id: b, start: 20, include_linked: false });
    t.near(abs.clip.start, 20, TOL, "absolute start");
    t.eq(shape(await audio(s)), "0-6 8-14", "audio stayed when include_linked is false");
    const backw = await t.call("move_clip", { ...id(s), clip_id: b, delta: -12, include_linked: false });
    t.near(backw.clip.start, 8, TOL, "negative delta; picture and sound are in sync again");
    await t.fails("move_clip", { ...id(s), clip_id: b, delta: -9 }, "BAD_ARGS");
    const onto = await t.call("move_clip", { ...id(s), clip_id: b, start: 4 });
    t.near(onto.clip.start, 4, TOL, "moved onto the tail of the first clip");
    t.eq(shape(await video(s)), "0-4 4-10", "the covered part of the first clip was overwritten");
    t.near((await video(s))[0].out_point, 4, TOL, "the overwritten clip was trimmed, not slipped");
    t.eq(shape(await audio(s)), "0-4 4-10", "same on the audio track");
    await t.fails("move_clip", { ...id(s), clip_id: b, delta: 1, start: 3 }, "BAD_ARGS");
    await t.fails("move_clip", { ...id(s), clip_id: s.video[0][0].clip_id, delta: -3 }, "BAD_ARGS");
  });

  // ---- ranges and gaps ---------------------------------------------------------------------
  await t.tool("lift_range", async () => {
    const s = await t.sequence("lift");
    const r = await t.call("lift_range", { ...id(s), start: 2, end: 8 });
    t.eq(r.removed_count, 4, "two pieces per track");
    t.eq(shape(await video(s)), "0-2 8-12", "hole on video");
    t.eq(shape(await audio(s)), "0-2 8-12", "hole on audio");
    t.near(r.sequence_duration, 12, TOL, "duration unchanged");
    const v = await t.call("lift_range", { ...id(s), start: 9, end: 10, track_type: "video" });
    t.eq(v.removed_count, 1, "video only");
    t.eq(shape(await video(s)), "0-2 8-9 10-12", "video");
    t.eq(shape(await audio(s)), "0-2 8-12", "audio untouched");
  });

  await t.tool("extract_range", async () => {
    const s = await t.sequence("extract");
    const r = await t.call("extract_range", { ...id(s), start: 2, end: 8 });
    t.eq(r.removed_count, 4, "two pieces per track");
    t.eq(shape(await video(s)), "0-2 2-6", "gap closed on video");
    t.eq(shape(await audio(s)), "0-2 2-6", "gap closed on audio");
    t.near(r.sequence_duration, 6, TOL, "sequence is 6 s shorter");
    const v = await video(s);
    t.near(v[1].in_point, 2, TOL, "the tail of video_b remains");
  });

  await t.tool("insert_gap", async () => {
    const s = await t.sequence("gap");
    const r = await t.call("insert_gap", { ...id(s), time: 3, duration: 2 });
    t.eq(r.cuts, 2, "the clip under 3 s was cut on both tracks");
    t.eq(shape(await video(s)), "0-3 5-8 8-14", "video opened up");
    t.eq(shape(await audio(s)), "0-3 5-8 8-14", "audio opened up");
    t.near(r.sequence_duration, 14, TOL, "2 s longer");
    const e = await t.call("insert_gap", { ...id(s), time: 8, duration: 1 });
    t.eq(e.cuts, 0, "no cut on an existing edit");
    t.eq(shape(await video(s)), "0-3 5-8 9-15", "only later clips moved");
  });

  await t.tool("close_gap_at", async () => {
    const s = await t.sequence("close_gap");
    await t.call("insert_gap", { ...id(s), time: 6, duration: 3 });
    t.eq(shape(await video(s)), "0-6 9-15", "setup: gap 6-9");
    const r = await t.call("close_gap_at", { ...id(s), track_type: "video", track_index: 0, time: 7 });
    t.near(r.gap_start, 6, TOL, "gap start");
    t.near(r.gap_duration, 3, TOL, "gap length");
    t.eq(r.clips_moved, 1, "one clip moved");
    t.eq(shape(await video(s)), "0-6 6-12", "video closed");
    t.eq(shape(await audio(s)), "0-6 9-15", "audio not moved by default");
    const l = await t.call("close_gap_at", { ...id(s), track_type: "audio", track_index: 0, time: 6.5, include_linked: true });
    t.eq(shape(await audio(s)), "0-6 6-12", "audio closed");
    t.eq(shape(await video(s)), "0-6 6-12", "the linked picture had no room to move and stayed");
    t.eq(l.linked_not_moved.length, 1, "and that is reported");
    await t.call("insert_gap", { ...id(s), time: 6, duration: 2 });
    const both = await t.call("close_gap_at", { ...id(s), track_type: "video", track_index: 0, time: 6, include_linked: true });
    t.eq(both.clips_moved, 2, "picture and linked sound moved together");
    t.eq(shape(await audio(s)), "0-6 6-12", "audio followed");
    await t.fails("close_gap_at", { ...id(s), track_type: "video", track_index: 0, time: 3 }, "NOT_FOUND");
    await t.fails("close_gap_at", { ...id(s), track_type: "video", track_index: 0, time: 40 }, "NOT_FOUND");
  });

  await t.tool("close_all_gaps", async () => {
    const s = await t.sequence("close_all", ["video_a", "video_b", "video_a"]);
    await t.call("insert_gap", { ...id(s), time: 6, duration: 2 });
    await t.call("insert_gap", { ...id(s), time: 14, duration: 1 });
    await t.call("lift_range", { ...id(s), start: 0, end: 1, track_type: "audio" });
    t.eq(shape(await video(s)), "0-6 8-14 15-21", "setup video");
    t.eq(shape(await audio(s)), "1-6 8-14 15-21", "setup audio");
    const tg = await t.call("close_all_gaps", { ...id(s), mode: "together" });
    t.eq(tg.gaps_closed, 2, "two gaps common to all tracks");
    t.near(tg.seconds_removed, 3, TOL, "3 s removed");
    t.eq(shape(await video(s)), "0-6 6-12 12-18", "video packed");
    t.eq(shape(await audio(s)), "1-6 6-12 12-18", "audio kept its own gap and its sync");
    const pt = await t.call("close_all_gaps", { ...id(s), track_type: "audio", track_index: 0, include_leading: false });
    t.eq(pt.gaps_closed, 0, "the leading gap is kept on request");
    const all = await t.call("close_all_gaps", { ...id(s) });
    t.eq(all.gaps_closed, 1, "leading audio gap closed");
    t.eq(shape(await audio(s)), "0-5 5-11 11-17", "audio packed per track");
    t.near(all.sequence_duration, 18, TOL, "video still ends at 18");
  });

  // ---- placing -----------------------------------------------------------------------------
  await t.tool("insert_clip", async () => {
    const s = await t.sequence("insert");
    const r = await t.call("insert_clip", { ...id(s), item_id: t.items.video_c, time: 3 });
    t.eq(r.count, 1, "video_c is silent: one clip");
    t.near(r.clips[0].start, 3, TOL, "starts at the insert time");
    t.near(r.clips[0].duration, 4, TOL, "4 s long");
    t.eq(shape(await video(s)), "0-3 3-7 7-10 10-16", "video pushed right, the clip under 3 s was cut");
    t.eq(shape(await audio(s)), "0-3 7-10 10-16", "audio pushed by the same amount although it received nothing");
    t.near(r.sequence_duration, 16, TOL, "4 s longer");
    const part = await t.call("insert_clip", { ...id(s), item_id: t.items.video_b, time: 0, source_in: 1, source_out: 3 });
    t.eq(part.count, 2, "video and linked audio");
    t.near(part.clips[0].in_point, 1, TOL, "source in");
    t.near(part.clips[0].duration, 2, TOL, "2 s of source");
    t.eq(shape(await video(s)), "0-2 2-5 5-9 9-12 12-18", "everything moved by 2 s");
    const own = await t.call("insert_clip", { ...id(s), item_id: t.items.video_c, time: 0, video_track_index: 1, ripple_all_tracks: false });
    t.eq(own.clips[0].track_index, 1, "on V2");
    t.eq(shape(await video(s)), "0-2 2-5 5-9 9-12 12-18", "V1 untouched with ripple_all_tracks=false");
    await t.fails("insert_clip", { ...id(s), item_id: "nope", time: 0 }, "NOT_FOUND");
    await t.fails("insert_clip", { ...id(s), item_id: t.items.still, time: 0, video_track_index: 9 }, "NOT_FOUND");
  });

  await t.tool("overwrite_clip", async () => {
    const s = await t.sequence("overwrite");
    const r = await t.call("overwrite_clip", { ...id(s), item_id: t.items.video_b, time: 2, source_in: 1, source_out: 3 });
    t.eq(r.count, 2, "video and linked audio");
    t.near(r.start, 2, TOL, "start");
    t.near(r.end, 4, TOL, "end");
    t.near(r.clips[0].in_point, 1, TOL, "source in");
    t.near(r.clips[0].out_point, 3, TOL, "source out");
    t.eq(shape(await video(s)), "0-2 2-4 4-6 6-12", "replaced a span, nothing moved");
    t.eq(shape(await audio(s)), "0-2 2-4 4-6 6-12", "same on audio");
    const full = await t.call("overwrite_clip", { ...id(s), item_id: t.items.video_b, time: 14, video_track_index: 1, audio_track_index: 2 });
    t.near(full.clips[0].duration, 6, TOL, "the item's own in/out were restored: whole clip again");
    t.eq(shape(await video(s, 1)), "14-20", "picture on V2");
    t.eq(shape(await audio(s, 2)), "14-20", "sound on A3");
    await t.fails("overwrite_clip", { ...id(s), item_id: t.items.video_b, time: 0, source_in: 3, source_out: 1 }, "BAD_ARGS");
  });

  await t.tool("append_clip", async () => {
    const s = await t.sequence("append");
    const st = await t.call("append_clip", { ...id(s), item_id: t.items.still, video_track_index: 1 });
    t.eq(st.count, 1, "a still is one clip");
    t.near(st.start, 0, TOL, "V2 is empty and a still has no audio: starts at 0");
    const av = await t.call("append_clip", { ...id(s), item_id: t.items.video_a });
    t.eq(av.count, 2, "video and audio");
    t.near(av.start, 12, TOL, "after the last clip of V1/A1");
    t.eq(shape(await video(s)), "0-6 6-12 12-18", "V1");
    t.eq(shape(await audio(s)), "0-6 6-12 12-18", "A1");
    const mu = await t.call("append_clip", { ...id(s), item_id: t.items.music, audio_track_index: 1, source_out: 2 });
    t.near(mu.start, 0, TOL, "sound only: looks at A2 alone");
    t.near(mu.end, 2, TOL, "2 s of music");
    const end = await t.call("append_clip", { ...id(s), item_id: t.items.still_b, video_track_index: 2, after_sequence_end: true });
    t.near(end.start, 18, TOL, "after the end of the whole sequence");
  });

  await t.tool("add_clips_sequentially", async () => {
    const s = await t.sequence("sequential", ["video_a"]);
    const r = await t.call("add_clips_sequentially", { ...id(s), item_ids: [t.items.still, t.items.video_b, t.items.still_b], still_duration: 2 });
    t.near(r.start_time, 6, TOL, "starts after the existing clip");
    t.near(r.next_time, 16, TOL, "2 + 6 + 2 s later");
    t.eq(r.clips.map((c) => c.order), [0, 1, 1, 2], "clips carry the index of their item");
    t.eq(shape(await video(s)), "0-6 6-8 8-14 14-16", "back to back on V1");
    t.eq(shape(await audio(s)), "0-6 8-14", "audio of video_b under its picture");
    const ins = await t.call("add_clips_sequentially", { ...id(s), item_ids: [t.items.still], start_time: 0, mode: "insert", still_duration: 1 });
    t.eq(ins.mode, "insert", "insert mode");
    t.eq(shape(await video(s)), "0-1 1-7 7-9 9-15 15-17", "video pushed");
    t.eq(shape(await audio(s)), "1-7 9-15", "audio pushed with it");
    const many = await t.call("add_clips_sequentially", { ...id(s), item_ids: Array(22).fill(t.items.still_b), start_time: 0, video_track_index: 1, still_duration: 0.5 });
    t.eq(many.clips.length, 22, "22 clips over two host calls");
    t.eq(many.clips[21].order, 21, "order continues across batches");
    const v2 = await video(s, 1);
    t.eq(v2.length, 22, "22 clips on V2");
    t.ok(v2.every((c, i) => Math.abs(c.start - i * 0.5) < TOL && Math.abs(c.duration - 0.5) < TOL), "contiguous half-second stills");
    t.near(many.next_time, 11, TOL, "next time");
    const odd = await t.call("add_clips_sequentially", { ...id(s), item_ids: [t.items.still, t.items.still_b], start_time: 0, video_track_index: 2, mode: "insert", still_duration: 0.5 });
    t.eq(shape(odd.clips), "0-0.5 0.5-1", "exact still length in insert mode too");
    t.eq(shape(await video(s)), "1-2 2-8 8-10 10-16 16-18", "everything was pushed by exactly 1 s");
    t.eq(shape(await audio(s)), "2-8 10-16", "audio too");
  });

  await t.tool("place_clip_on_track", async () => {
    const s = await t.sequence("place");
    const r = await t.call("place_clip_on_track", { ...id(s), item_id: t.items.video_b, track_type: "video", track_index: 1, time: 2 });
    t.eq(r.count, 1, "one clip only");
    t.eq([r.clips[0].track_type, r.clips[0].track_index], ["video", 1], "on V2");
    t.near(r.clips[0].start, 2, TOL, "start");
    t.near(r.clips[0].duration, 6, TOL, "whole clip");
    t.eq((await list(s, { track_type: "audio" })).length, 2, "no audio was added anywhere");
    t.near(r.sequence_duration, 12, TOL, "nothing left behind past the end");
    const ow = await t.call("place_clip_on_track", { ...id(s), item_id: t.items.still, track_type: "video", track_index: 0, time: 2, source_in: 0, source_out: 3 });
    t.near(ow.clips[0].duration, 3, TOL, "3 s still");
    t.eq(shape(await video(s)), "0-2 2-5 5-6 6-12", "overwrote the middle of the first clip");
    t.near((await video(s))[2].in_point, 5, TOL, "the piece after the still continues the source");
    t.eq(shape(await audio(s)), "0-6 6-12", "audio untouched");
    const au = await t.call("place_clip_on_track", { ...id(s), item_id: t.items.video_a, track_type: "audio", track_index: 1, time: 0 });
    t.eq([au.clips[0].track_type, au.clips[0].track_index], ["audio", 1], "sound only on A2");
    t.eq((await list(s, { track_type: "video" })).length, 5, "no picture was added");
    const ins = await t.call("place_clip_on_track", { ...id(s), item_id: t.items.video_c, track_type: "video", track_index: 0, time: 6, mode: "insert" });
    t.near(ins.clips[0].start, 6, TOL, "inserted at 6");
    t.eq(shape(await video(s)), "0-2 2-5 5-6 6-10 10-16", "later clips of that track pushed");
    t.eq(shape(await audio(s)), "0-6 6-12", "other tracks not pushed");
    const lk = await t.call("place_clip_on_track", { ...id(s), item_id: t.items.video_a, track_type: "video", track_index: 2, time: 0, linked: true });
    t.eq(lk.count, 2, "linked: picture and sound");
    t.eq(lk.clips.map((c) => c.track_type + c.track_index).sort(), ["audio2", "video2"], "same-numbered tracks");
    const n = (await list(s)).length;
    await t.fails("place_clip_on_track", { ...id(s), item_id: t.items.music, track_type: "video", track_index: 1, time: 20 }, "BAD_ARGS");
    t.eq((await list(s)).length, n, "a refused placement leaves nothing behind");
  });

  await t.tool("duplicate_clip", async () => {
    const s = await t.sequence("duplicate");
    const cut = await t.call("razor_track", { ...id(s), track_type: "video", track_index: 0, time: 8 });
    const r = await t.call("duplicate_clip", { ...id(s), clip_id: cut.right.clip_id });
    t.near(r.clip.start, 12, TOL, "right after the original");
    t.near(r.clip.duration, 4, TOL, "same length");
    t.near(r.clip.in_point, 2, TOL, "same source in");
    t.near(r.clip.out_point, 6, TOL, "same source out");
    t.eq(r.clip.item_id, t.items.video_b, "same source item");
    t.ok(r.clip.clip_id !== cut.right.clip_id, "a new clip");
    t.ok(r.effects_copied === true, "copied as a clip, effects included");
    t.near(r.original.start, 8, TOL, "the original stays");
    t.eq(shape(await video(s)), "0-6 6-8 8-12 12-16", "video");
    t.eq(shape(await audio(s)), "0-6 6-12", "no audio duplicated");
    const up = await t.call("duplicate_clip", { ...id(s), clip_id: cut.right.clip_id, target_track_index: 1, time: 1 });
    t.eq(up.clip.track_index, 1, "on V2");
    t.near(up.clip.start, 1, TOL, "at 1 s");
    const ins = await t.call("duplicate_clip", { ...id(s), clip_id: s.video[0][0].clip_id, time: 0, mode: "insert" });
    t.near(ins.clip.start, 0, TOL, "inserted at 0");
    t.eq(shape(await video(s)), "0-6 6-12 12-14 14-18 18-22", "track pushed by the copy");
    const aud = await t.call("duplicate_clip", { ...id(s), clip_id: s.audio[0][1].clip_id, time: 20 });
    t.eq(aud.clip.track_type, "audio", "audio clips can be duplicated too");
    t.near(aud.clip.duration, 6, TOL, "6 s");
  });

  await t.tool("replace_clip_media", async () => {
    const s = await t.sequence("replace");
    const a = s.video[0][0].clip_id;
    const r = await t.call("replace_clip_media", { ...id(s), clip_id: a, new_item_id: t.items.video_b });
    t.eq(r.clip.item_id, t.items.video_b, "new source");
    t.eq(r.clip.clip_id, a, "same clip");
    t.near(r.clip.start, 0, TOL, "start kept");
    t.near(r.clip.end, 6, TOL, "end kept");
    t.eq((await audio(s))[0].item_id, t.items.video_a, "linked audio keeps its source");
    await t.fails("replace_clip_media", { ...id(s), clip_id: a, new_item_id: t.items.video_c }, "BAD_ARGS");
    await t.call("trim_clip_end", { ...id(s), clip_id: a, time: 2, include_linked: false });
    const c = await t.call("replace_clip_media", { ...id(s), clip_id: a, new_item_name: "video_c.mp4", source_in: 1.5 });
    t.eq(c.clip.item_id, t.items.video_c, "found by name");
    t.near(c.clip.in_point, 1.5, TOL, "source in");
    t.near(c.clip.out_point, 3.5, TOL, "source out follows the duration");
    t.near(c.clip.end, 2, TOL, "timeline position kept");
    const st = await t.call("replace_clip_media", { ...id(s), clip_id: a, new_item_id: t.items.still });
    t.eq(st.clip.item_id, t.items.still, "a still works as a source");
    t.near(st.clip.duration, 2, TOL, "duration kept");
  });

  // ---- slip / slide / roll -----------------------------------------------------------------
  const three = async (label) => {
    const s = await t.sequence(label);
    await t.call("razor_at_times", { ...id(s), times: [2, 4] });
    const v = await video(s);
    t.eq(shape(v), "0-2 2-4 4-6 6-12", "setup: three pieces of video_a");
    return { s, v, a: await audio(s) };
  };

  await t.tool("slip_clip", async () => {
    const { s, v } = await three("slip");
    const r = await t.call("slip_clip", { ...id(s), clip_id: v[1].clip_id, offset: 0.5 });
    t.near(r.clip.in_point, 2.5, TOL, "source in moved later");
    t.near(r.clip.out_point, 4.5, TOL, "source out moved later");
    t.near(r.clip.start, 2, TOL, "timeline start kept");
    t.near(r.clip.end, 4, TOL, "timeline end kept");
    t.near(r.applied_offset, 0.5, TOL, "applied offset");
    t.near(r.linked[0].in_point, 2.5, TOL, "linked audio slipped");
    const lim = await t.call("slip_clip", { ...id(s), clip_id: v[1].clip_id, offset: 5 });
    t.near(lim.clip.out_point, 6, TOL, "stops at the end of the media");
    t.near(lim.applied_offset, 1.5, TOL, "only 1.5 s were available");
    t.ok(lim.limited_by_source === true, "limit reported");
    const back = await t.call("slip_clip", { ...id(s), clip_id: v[1].clip_id, offset: -10, include_linked: false });
    t.near(back.clip.in_point, 0, TOL, "back to the first frame");
    t.near((await audio(s))[1].in_point, 4, TOL, "linked audio left alone");
    t.eq(shape(await video(s)), "0-2 2-4 4-6 6-12", "layout unchanged by slipping");
  });

  await t.tool("slide_clip", async () => {
    const { s, v } = await three("slide");
    const r = await t.call("slide_clip", { ...id(s), clip_id: v[1].clip_id, offset: 0.5 });
    t.near(r.clip.start, 2.5, TOL, "clip moved later");
    t.near(r.clip.end, 4.5, TOL, "duration kept");
    t.near(r.clip.in_point, 2, TOL, "content kept");
    t.near(r.previous_clip.end, 2.5, TOL, "previous clip got longer");
    t.near(r.next_clip.start, 4.5, TOL, "next clip got shorter");
    t.near(r.applied_offset, 0.5, TOL, "applied offset");
    t.eq(shape(await video(s)), "0-2.5 2.5-4.5 4.5-6 6-12", "video");
    t.eq(shape(await audio(s)), "0-2.5 2.5-4.5 4.5-6 6-12", "linked audio slid too");
    const neg = await t.call("slide_clip", { ...id(s), clip_id: v[1].clip_id, offset: -1, include_linked: false });
    t.near(neg.clip.start, 1.5, TOL, "negative offset moves earlier");
    await t.fails("slide_clip", { ...id(s), clip_id: v[0].clip_id, offset: 0.5 }, "BAD_ARGS");
  });

  await t.tool("roll_edit", async () => {
    const { s, v } = await three("roll");
    const r = await t.call("roll_edit", { ...id(s), clip_id: v[1].clip_id, offset: 0.5 });
    t.eq(r.edge, "end", "default edge");
    t.near(r.clip.end, 4.5, TOL, "the clip's end moved");
    t.near(r.neighbour.start, 4.5, TOL, "the next clip starts later");
    t.near(r.neighbour.in_point, 4.5, TOL, "and lost its first half second");
    t.near(r.edit_point, 4.5, TOL, "edit point reported");
    t.eq(shape(await video(s)), "0-2 2-4.5 4.5-6 6-12", "video");
    t.eq(shape(await audio(s)), "0-2 2-4.5 4.5-6 6-12", "linked audio rolled too");
    const st = await t.call("roll_edit", { ...id(s), clip_id: v[1].clip_id, offset: -0.5, edge: "start", include_linked: false });
    t.near(st.clip.start, 1.5, TOL, "start edge rolled earlier");
    t.near(st.clip.in_point, 1.5, TOL, "source in followed");
    t.near(st.neighbour.end, 1.5, TOL, "previous clip got shorter");
    t.eq(shape(await video(s)), "0-1.5 1.5-4.5 4.5-6 6-12", "video after the second roll");
    const last = (await video(s))[3];
    await t.fails("roll_edit", { ...id(s), clip_id: last.clip_id, offset: 0.5 }, "BAD_ARGS");
  });

  await t.tool("move_clips", async () => {
    const s = await t.sequence("move_many", ["video_a", "video_b", "video_a"]);
    const r = await t.call("move_clips", { ...id(s), clip_ids: [s.video[0][1].clip_id, s.video[0][2].clip_id, "bogus"], delta: 2 });
    t.eq(r.clips_moved, 4, "two video clips and their linked audio");
    t.eq(r.not_found, ["bogus"], "unknown id reported");
    t.eq(shape(await video(s)), "0-6 8-14 14-20", "both moved, still touching each other");
    t.eq(shape(await audio(s)), "0-6 8-14 14-20", "audio moved with them");
    const back = await t.call("move_clips", { ...id(s), clip_ids: [s.video[0][2].clip_id], delta: -1, include_linked: false });
    t.eq(back.clips_moved, 1, "one clip");
    t.eq(shape(await video(s)), "0-6 8-13 13-19", "the tail of the clip in the way was overwritten");
    t.eq(shape(await audio(s)), "0-6 8-14 14-20", "audio untouched");
    await t.fails("move_clips", { ...id(s), clip_ids: [s.video[0][0].clip_id], delta: -1 }, "BAD_ARGS");
    await t.fails("move_clips", { ...id(s), clip_ids: ["bogus"], delta: 1 }, "NOT_FOUND");
  });

  await t.tool("move_clip_to_track", async () => {
    const s = await t.sequence("to_track");
    const b = s.video[0][1].clip_id;
    const r = await t.call("move_clip_to_track", { ...id(s), clip_id: b, target_track_index: 1 });
    t.eq(r.clip.track_index, 1, "now on V2");
    t.near(r.clip.start, 6, TOL, "same time");
    t.near(r.clip.duration, 6, TOL, "same length");
    t.eq(shape(await video(s)), "0-6", "gone from V1");
    t.eq(shape(await video(s, 1)), "6-12", "on V2");
    t.eq(shape(await audio(s)), "0-6 6-12", "linked audio stays");
    const back = await t.call("move_clip_to_track", { ...id(s), clip_id: r.clip.clip_id, target_track_index: 2, start: 1 });
    t.eq(back.clip.track_index, 2, "on V3");
    t.near(back.clip.start, 1, TOL, "new start");
    t.eq(back.clip.clip_id, b, "still the same clip (effects and id are kept)");
    const info = await t.call("get_clip_info", { ...id(s), clip_id: b });
    t.eq(info.linked_clips.length, 1, "still linked to its audio");
    await t.call("place_clip_on_track", { ...id(s), item_id: t.items.still, track_type: "video", track_index: 0, time: 6, source_in: 0, source_out: 4 });
    const down = await t.call("move_clip_to_track", { ...id(s), clip_id: b, target_track_index: 0, start: 4 });
    t.eq(down.clip.track_index, 0, "back on V1");
    t.eq(shape(await video(s)), "0-4 4-10", "what was at the destination was overwritten");
    await t.fails("move_clip_to_track", { ...id(s), clip_id: b, target_track_index: 0 }, "BAD_ARGS");
  });
}
