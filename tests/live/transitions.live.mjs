// Live spec for group "transitions": transition objects on the timeline.
// Trim the two clips of a fresh "basic" sequence so both have 2 s handles: A 0-4 (source 0-4), B 4-8 (source 2-6).
const TRIM = `
var seq = $._pmcp.seq({ sequence_id: SEQ }); var P = $._pmcp;
var v = seq.videoTracks[0], a = seq.audioTracks[0];
v.clips[0].end = P.t(4); a.clips[0].end = P.t(4);
v.clips[1].start = P.t(8); a.clips[1].start = P.t(8);
v.clips[1].move(P.t(-4)); a.clips[1].move(P.t(-4));
return [P.sec(v.clips[0].end), P.sec(v.clips[1].start), P.sec(v.clips[1].end), P.sec(a.clips[1].start)];
`;

async function trimmedSequence(t, label) {
  const s = await t.sequence(label);
  const r = await t.host("execute_extendscript", { script: TRIM.replace("SEQ", JSON.stringify(s.sequence_id)), as_function: true });
  t.eq(r.result, [4, 4, 8, 4], "test setup: clips trimmed to 0-4 / 4-8");
  return s;
}

async function tests(t) {
  const listed = async (seq, type, index) => (await t.host("list_track_transitions", { sequence_id: seq.sequence_id, track_type: type, track_index: index })).transitions;

  await t.tool("list_video_transitions", async () => {
    const r = await t.call("list_video_transitions");
    t.ok(r.total > 100 && r.count === r.total, `many video transitions (${r.total})`);
    t.ok(r.names.includes("Cross Dissolve") && r.names.includes("Dip to Black"), "standard names present");
    const f = await t.call("list_video_transitions", { filter: "DISSOLVE", include_legacy: false });
    t.ok(f.count > 2 && f.names.every((n) => /dissolve/i.test(n) && !/legacy/i.test(n)), "filter + include_legacy=false");
  });

  await t.tool("list_audio_transitions", async () => {
    const r = await t.call("list_audio_transitions");
    t.ok(["Constant Power", "Constant Gain", "Exponential Fade"].every((n) => r.names.includes(n)), "three audio crossfades");
  });

  const H = await trimmedSequence(t, "handles");
  await t.tool("add_video_transition", async () => {
    const r = await t.call("add_video_transition", { sequence_id: H.sequence_id, track_type: "video", track_index: 0, clip_index: 0, duration: 1 });
    t.eq(r.added.length, 1, "one added");
    const x = r.added[0];
    t.eq([x.name, x.edge, x.alignment], ["Cross Dissolve", "cut", "center"], "centred cross dissolve on the cut");
    t.near(x.start, 3.5, 0.02, "start");
    t.near(x.end, 4.5, 0.02, "end");
    t.eq([x.from_clip.clip_index, x.to_clip.clip_index], [0, 1], "joins clip 0 and 1");
    // start of the first clip: single-sided, inside the clip
    const s = await t.call("add_video_transition", { sequence_id: H.sequence_id, track_type: "video", track_index: 0, clip_index: 0, position: "start", name: "dip to black", duration: 0.5 });
    t.eq([s.added[0].name, s.added[0].edge], ["Dip to Black", "clip_start"], "single-sided at clip start");
    t.near(s.added[0].end, 0.5, 0.02, "0-0.5");
    // both edges of clip 1 without replacing: the cut is skipped, the free end gets one
    const b = await t.call("add_video_transition", { sequence_id: H.sequence_id, track_type: "video", track_index: 0, clip_index: 1, position: "both", alignment: "end_at_cut", replace_existing: false });
    t.eq([b.added.length, b.skipped.length], [1, 1], "one added, one skipped");
    t.eq(b.added[0].edge, "clip_end", "added at the free end");
    t.near(b.added[0].end, 8, 0.02, "ends at clip end");
    const all = await listed(H, "video", 0);
    t.eq(all.map((d) => d.name), ["Dip to Black", "Cross Dissolve", "Cross Dissolve"], "track read back");
    // end_at_cut on the cut (replace)
    const e = await t.call("add_video_transition", { sequence_id: H.sequence_id, track_type: "video", track_index: 0, clip_index: 0, alignment: "end_at_cut", name: "Film Dissolve" });
    t.near(e.added[0].start, 3, 0.02, "end_at_cut starts 1 s before the cut");
    t.near(e.added[0].end, 4, 0.02, "end_at_cut ends at the cut");
    t.ok(e.added[0].replaced && e.added[0].replaced.name === "Cross Dissolve", "replaced the old one");
    t.eq((await listed(H, "video", 0)).length, 3, "still three transitions");
    await t.fails("add_video_transition", { sequence_id: H.sequence_id, track_type: "video", track_index: 0, clip_index: 0, name: "No Such Wipe" }, "NOT_FOUND");
    await t.fails("add_video_transition", { sequence_id: H.sequence_id, track_type: "audio", track_index: 0, clip_index: 0 }, "BAD_ARGS");
  });

  await t.tool("add_audio_transition", async () => {
    const r = await t.call("add_audio_transition", { sequence_id: H.sequence_id, track_type: "audio", track_index: 0, clip_index: 0 });
    const x = r.added[0];
    t.eq([x.name, x.edge, x.track_type], ["Constant Power", "cut", "audio"], "constant power on the audio cut");
    t.eq(x.alignment, "center", "centred (moved by the start/end setters: audio addTransition cannot centre)");
    t.near(x.start, 3.5, 0.02, "start");
    t.near(x.end, 4.5, 0.02, "end");
    const e = await t.call("add_audio_transition", { sequence_id: H.sequence_id, track_type: "audio", track_index: 0, clip_index: 1, position: "start", alignment: "end_at_cut", name: "Constant Gain" });
    t.eq([e.added[0].name, e.added[0].alignment, e.added[0].end], ["Constant Gain", "end_at_cut", 4], "end_at_cut replaces the centred one");
    const st = await t.call("add_audio_transition", { sequence_id: H.sequence_id, track_type: "audio", track_index: 0, clip_index: 0, alignment: "start_at_cut" });
    t.eq([st.added[0].alignment, st.added[0].start, st.added[0].end], ["start_at_cut", 4, 5], "start_at_cut");
    const s = await t.call("add_audio_transition", { sequence_id: H.sequence_id, track_type: "audio", track_index: 0, clip_index: 1, position: "end", name: "Exponential Fade", duration: 2 });
    t.eq([s.added[0].name, s.added[0].edge], ["Exponential Fade", "clip_end"], "fade-out at the last clip end");
    t.near(s.added[0].start, 6, 0.02, "6-8");
    t.eq((await listed(H, "audio", 0)).length, 2, "two audio transitions");
  });

  // No handles: clips placed whole (0-6, 6-12).
  const N = await t.sequence("nohandles");
  await t.tool("add_transition_at_cut", async () => {
    const r = await t.call("add_transition_at_cut", { sequence_id: N.sequence_id, track_type: "video", track_index: 0, time: 5.6 });
    t.eq(r.cut_time, 6, "found the cut at 6 s");
    t.near(r.transition.start, 5.5, 0.02, "centred even without handles (start)");
    t.near(r.transition.end, 6.5, 0.02, "centred even without handles (end)");
    t.eq((await listed(N, "video", 0)).length, 1, "read back");
    await t.fails("add_transition_at_cut", { sequence_id: N.sequence_id, track_type: "video", track_index: 0, time: 2, tolerance: 0.5 }, "NOT_FOUND");
  });

  await t.tool("list_cuts", async () => {
    const r = await t.call("list_cuts", { sequence_id: N.sequence_id, track_type: "video", track_index: 0 });
    t.eq([r.clip_count, r.count], [2, 1], "two clips, one cut");
    t.eq(r.cuts[0].time, 6, "cut time");
    t.ok(r.cuts[0].transition && r.cuts[0].transition.name === "Cross Dissolve", "transition on the cut");
  });

  await t.tool("set_transition_duration", async () => {
    const r = await t.call("set_transition_duration", { sequence_id: N.sequence_id, track_type: "video", track_index: 0, transition_index: 0, duration: 2 });
    t.near(r.after.duration, 2, 0.02, "2 s");
    t.near(r.after.start, 5, 0.02, "still centred");
    const back = await listed(N, "video", 0);
    t.eq(back.length, 1, "still one transition");
    t.near(back[0].duration, 2, 0.02, "read back 2 s");
    t.eq(r.method, "set start/end", "changed in place");
    const s2 = await t.call("set_transition_duration", { sequence_id: N.sequence_id, track_type: "video", track_index: 0, time: 6, duration: 1.5, alignment: "start_at_cut" });
    t.eq([s2.after.alignment, s2.after.start], ["start_at_cut", 6], "re-aligned to start at the cut");
    t.near(s2.after.end, 7.5, 0.02, "1.5 s");
    t.near((await listed(N, "video", 0))[0].end, 7.5, 0.02, "read back");
  });

  await t.tool("replace_transition", async () => {
    const r = await t.call("replace_transition", { sequence_id: N.sequence_id, track_type: "video", track_index: 0, time: 6, name: "Dip to White" });
    t.eq(r.after.name, "Dip to White", "new name");
    t.near(r.after.duration, 1.5, 0.02, "kept duration");
    const back = await listed(N, "video", 0);
    t.eq(back.map((d) => d.name), ["Dip to White"], "read back");
  });

  await t.tool("remove_transition", async () => {
    const r = await t.call("remove_transition", { sequence_id: N.sequence_id, track_type: "video", track_index: 0, time: 6 });
    t.eq([r.removed.name, r.remaining], ["Dip to White", 0], "removed");
    t.eq((await listed(N, "video", 0)).length, 0, "read back empty");
    t.eq((await t.host("list_cuts", { sequence_id: N.sequence_id, track_type: "video", track_index: 0 })).cuts[0].transition, null, "cut is bare");
    await t.fails("remove_transition", { sequence_id: N.sequence_id, track_type: "video", track_index: 0, transition_index: 0 }, "NOT_FOUND");
  });

  // Three clips back to back: two video cuts and two audio cuts.
  const M = await t.sequence("allcuts", ["video_a", "video_b", "video_a"]);
  await t.tool("add_transitions_to_all_cuts", async () => {
    const r = await t.call("add_transitions_to_all_cuts", { sequence_id: M.sequence_id, include_audio: true, duration: 0.5 });
    t.eq([r.cuts, r.added, r.skipped, r.failed], [4, 4, 0, 0], "2 video + 2 audio cuts");
    const v = await listed(M, "video", 0);
    const a = await listed(M, "audio", 0);
    t.eq(v.map((d) => [d.name, d.cut_time]), [["Cross Dissolve", 6], ["Cross Dissolve", 12]], "video read back");
    t.eq(a.map((d) => [d.name, d.cut_time]), [["Constant Power", 6], ["Constant Power", 12]], "audio read back");
    const again = await t.call("add_transitions_to_all_cuts", { sequence_id: M.sequence_id, track_type: "video", track_index: 0, name: "Dip to Black" });
    t.eq([again.added, again.skipped], [0, 2], "existing transitions skipped");
    const rep = await t.call("add_transitions_to_all_cuts", { sequence_id: M.sequence_id, name: "Dip to Black", replace_existing: true });
    t.eq(rep.added, 2, "replaced");
    t.eq((await listed(M, "video", 0)).map((d) => d.name), ["Dip to Black", "Dip to Black"], "video replaced");
    await t.fails("add_transitions_to_all_cuts", { sequence_id: M.sequence_id, name: "Nope Wipe" }, "NOT_FOUND");
  });

  await t.tool("list_track_transitions", async () => {
    const r = await t.call("list_track_transitions", { sequence_id: M.sequence_id, track_type: "video", track_index: 0 });
    t.eq(r.count, 2, "two");
    t.eq(r.transitions.map((d) => [d.transition_index, d.from_clip.clip_index, d.to_clip.clip_index]), [[0, 0, 1], [1, 1, 2]], "joins");
    t.near(r.transitions[0].duration, 1, 0.02, "default 1 s after replace");
  });

  await t.tool("list_sequence_transitions", async () => {
    const r = await t.call("list_sequence_transitions", { sequence_id: M.sequence_id });
    t.eq(r.count, 4, "four in the sequence");
    const a = await t.call("list_sequence_transitions", { sequence_id: M.sequence_id, track_type: "audio" });
    t.ok(a.count === 2 && a.transitions.every((d) => d.track_type === "audio"), "audio only");
  });

  await t.tool("get_clip_transitions", async () => {
    const r = await t.call("get_clip_transitions", { sequence_id: M.sequence_id, track_type: "video", track_index: 0, clip_index: 1 });
    t.ok(r.at_start && r.at_end, "middle clip has both");
    t.eq([r.at_start.cut_time, r.at_end.cut_time, r.transitions.length], [6, 12, 2], "cut times");
    const f = await t.call("get_clip_transitions", { sequence_id: M.sequence_id, track_type: "video", track_index: 0, clip_index: 0 });
    t.eq([f.at_start, f.transitions.length], [null, 1], "first clip only at its end");
  });

  await t.tool("remove_all_transitions", async () => {
    const r = await t.call("remove_all_transitions", { sequence_id: M.sequence_id, track_type: "video", track_index: 0 });
    t.eq([r.removed, r.remaining], [2, 2], "video track cleared, audio kept");
    const all = await t.call("remove_all_transitions", { sequence_id: M.sequence_id });
    t.eq([all.removed, all.remaining], [2, 0], "sequence cleared");
    t.eq((await t.host("list_sequence_transitions", { sequence_id: M.sequence_id })).count, 0, "read back");
  });
}

export default async function (t) {
  await tests(t);
}
