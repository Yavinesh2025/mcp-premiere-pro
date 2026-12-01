// Live spec for group "tracks": add, delete, rename, lock, mute, target and read tracks.
import fs from "node:fs";
import zlib from "node:zlib";

export default async function (t) {
  // V1: video_a 0-6 s, video_b 6-12 s; A1: their audio. V2 gets a still at 3-5 s and one at
  // 7-9 s, so it has a leading gap (0-3 s) and an inner gap (5-7 s). V3, A2, A3 stay empty.
  const seq = await t.sequence("tracks");
  const S = { sequence_id: seq.sequence_id };
  const script = async (body) =>
    (
      await t.host("execute_extendscript", {
        script: 'var P = $._pmcp; var seq = P.seq({sequence_id: "' + seq.sequence_id + '"});\n' + body,
        as_function: true,
        enable_qe: true,
      })
    ).result;
  /** The track state straight from Premiere's DOM + QE DOM, independent of the tools under test. */
  const snapshot = () =>
    script(`var qs = P.qeSeq(seq); var out = { video: [], audio: [] }; var i, tr, qt;
      for (i = 0; i < seq.videoTracks.numTracks; i++) { tr = seq.videoTracks[i]; qt = qs.getVideoTrackAt(i);
        out.video.push({ name: tr.name, id: tr.id, clips: tr.clips.numItems, locked: !!tr.isLocked(), muted: !!tr.isMuted(), targeted: !!tr.isTargeted(), sync: !!qt.isSyncLocked() }); }
      for (i = 0; i < seq.audioTracks.numTracks; i++) { tr = seq.audioTracks[i]; qt = qs.getAudioTrackAt(i);
        out.audio.push({ name: tr.name, id: tr.id, clips: tr.clips.numItems, locked: !!tr.isLocked(), muted: !!tr.isMuted(), targeted: !!tr.isTargeted(), sync: !!qt.isSyncLocked() }); }
      return out;`);
  const flags = (list, key) => list.map((x, i) => (x[key] ? i : -1)).filter((i) => i >= 0);

  // The stills are trimmed to 2 s: the default still length is a user preference.
  const setup = await script(
    `var still = P.item({item_id: "${t.items.still}"}); var tr = seq.videoTracks[1];
     tr.overwriteClip(still, 3); tr.clips[0].end = P.t(5); tr.overwriteClip(still, 7); tr.clips[1].end = P.t(9);
     var c = tr.clips; return [seq.videoTracks.numTracks, seq.audioTracks.numTracks, c.numItems, P.sec(c[0].start), P.sec(c[0].end), P.sec(c[1].start), P.sec(c[1].end)];`,
  );
  t.eq(setup.slice(0, 3), [3, 3, 2], "setup: 3 video + 3 audio tracks, two stills on V2");
  t.eq(setup.slice(3).map((x) => Math.round(x * 100) / 100), [3, 5, 7, 9], "setup: stills at 3-5 s and 7-9 s");

  // ---- reads --------------------------------------------------------------------------
  await t.tool("list_tracks", async () => {
    const r = await t.call("list_tracks", S);
    const snap = await snapshot();
    t.eq([r.video.length, r.audio.length], [3, 3], "3 video and 3 audio tracks");
    t.eq(r.video.map((x) => x.name), snap.video.map((x) => x.name), "video track names match Premiere");
    t.eq(r.video.map((x) => x.track_id), snap.video.map((x) => x.id), "video track ids match Premiere");
    const v1 = r.video[0];
    t.eq([v1.track_type, v1.track_index, v1.label, v1.clip_count, v1.transition_count, v1.empty], ["video", 0, "V1", 2, 0, false], "V1 basics");
    t.eq([v1.locked, v1.muted, v1.targeted, v1.sync_locked], [false, false, snap.video[0].targeted, true], "V1 flags");
    t.near(v1.end, 12, 0.02, "V1 ends at 12 s");
    t.near(r.video[1].end, 9, 0.02, "V2 ends at 9 s");
    t.eq([r.video[2].empty, r.video[2].clip_count, r.video[2].end], [true, 0, 0], "V3 is empty");
    t.eq(r.audio.map((x) => x.clip_count), [2, 0, 0], "audio clip counts");
    const onlyAudio = await t.call("list_tracks", { ...S, track_type: "audio" });
    t.ok(onlyAudio.video === undefined && onlyAudio.audio.length === 3, "track_type filter");
    await t.fails("list_tracks", { sequence_id: "nope" }, "NOT_FOUND");
  });

  await t.tool("get_track_info", async () => {
    const r = await t.call("get_track_info", { ...S, track_type: "video", track_index: 1 });
    t.eq([r.name, r.clip_count, r.gap_count], ["Video 2", 2, 2], "V2: two clips, two gaps");
    t.near(r.gaps[0].start, 0, 0.001, "leading gap starts at 0");
    t.near(r.gaps[0].end, 3, 0.01, "leading gap ends at 3 s");
    t.near(r.gaps[1].start, 5, 0.01, "inner gap starts at 5 s");
    t.near(r.gaps[1].duration, 2, 0.01, "inner gap lasts 2 s");
    t.near(r.gaps_duration, 5, 0.02, "5 s of gaps");
    t.near(r.clips_duration, 4, 0.02, "4 s of clips");
    t.near(r.end, 9, 0.02, "end");
    await t.fails("get_track_info", { ...S, track_type: "video", track_index: 99 }, "NOT_FOUND");
  });

  await t.tool("get_track_gaps", async () => {
    const all = await t.call("get_track_gaps", { ...S, track_type: "video", track_index: 1 });
    t.eq(all.count, 2, "two gaps on V2");
    t.near(all.total_duration, 5, 0.02, "total");
    const inner = await t.call("get_track_gaps", { ...S, track_type: "video", track_index: 1, include_leading: false });
    t.eq(inner.count, 1, "without the leading gap");
    t.near(inner.gaps[0].start, 5, 0.01, "the inner gap");
    t.eq(inner.gaps[0].before_clip_index, 1, "it sits before clip 1");
    const long = await t.call("get_track_gaps", { ...S, track_type: "video", track_index: 1, min_duration: 2.5 });
    t.eq(long.count, 1, "min_duration filters the 2 s gap");
    t.near(long.gaps[0].duration, 3, 0.01, "the 3 s gap stays");
    const none = await t.call("get_track_gaps", { ...S, track_type: "video", track_index: 0 });
    t.eq(none.count, 0, "V1 has no gaps");
  });

  await t.tool("list_track_clips", async () => {
    const r = await t.call("list_track_clips", { ...S, track_type: "video", track_index: 0 });
    t.eq(r.clips.map((c) => c.clip_id), seq.video[0].map((c) => c.clip_id), "V1 clips in order, same ids as the fixture");
    t.eq([r.count, r.total_clips, r.track_name], [2, 2, "Video 1"], "counts and name");
    t.near(r.clips[1].start, 6, 0.01, "second clip starts at 6 s");
    const late = await t.call("list_track_clips", { ...S, track_type: "video", track_index: 0, from: 7 });
    t.eq(late.clips.map((c) => c.clip_index), [1], "from=7 keeps only the second clip");
    const early = await t.call("list_track_clips", { ...S, track_type: "video", track_index: 1, to: 5 });
    t.eq(early.count, 1, "to=5 keeps only the first still on V2");
    const a = await t.call("list_track_clips", { ...S, track_type: "audio", track_index: 0 });
    t.eq(a.clips.map((c) => c.clip_id), seq.audio[0].map((c) => c.clip_id), "A1 clips");
    const empty = await t.call("list_track_clips", { ...S, track_type: "audio", track_index: 2 });
    t.eq(empty.count, 0, "A3 is empty");
  });

  // ---- single-track state -------------------------------------------------------------
  await t.tool("rename_track", async () => {
    const r = await t.call("rename_track", { ...S, track_type: "video", track_index: 1, name: "B-roll" });
    t.eq([r.old_name, r.name], ["Video 2", "B-roll"], "old and new name");
    const a = await t.call("rename_track", { ...S, track_type: "audio", track_index: 2, name: "Music & FX" });
    t.eq(a.name, "Music & FX", "audio track renamed");
    const snap = await snapshot();
    t.eq([snap.video[1].name, snap.audio[2].name, snap.video[0].name], ["B-roll", "Music & FX", "Video 1"], "Premiere shows the new names");
    await t.fails("rename_track", { ...S, track_type: "video", track_index: 42, name: "x" }, "NOT_FOUND");
  });

  await t.tool("set_track_mute", async () => {
    const v = await t.call("set_track_mute", { ...S, track_type: "video", track_index: 1, muted: true });
    t.ok(v.muted === true, "video track reports muted (eye off)");
    const a = await t.call("set_track_mute", { ...S, track_type: "audio", track_index: 0, muted: true });
    t.ok(a.muted === true, "audio track reports muted");
    let snap = await snapshot();
    t.eq([flags(snap.video, "muted"), flags(snap.audio, "muted")], [[1], [0]], "Premiere: only V2 and A1 are muted");
    await t.call("set_track_mute", { ...S, track_type: "video", track_index: 1, muted: false });
    await t.call("set_track_mute", { ...S, track_type: "audio", track_index: 0, muted: false });
    snap = await snapshot();
    t.eq([flags(snap.video, "muted"), flags(snap.audio, "muted")], [[], []], "Premiere: nothing muted afterwards");
  });

  await t.tool("set_track_lock", async () => {
    const r = await t.call("set_track_lock", { ...S, track_type: "audio", track_index: 1, locked: true });
    t.ok(r.locked === true, "reports locked");
    await t.call("set_track_lock", { ...S, track_type: "video", track_index: 2, locked: true });
    let snap = await snapshot();
    t.eq([flags(snap.video, "locked"), flags(snap.audio, "locked")], [[2], [1]], "Premiere: V3 and A2 are locked");
    const u = await t.call("set_track_lock", { ...S, track_type: "audio", track_index: 1, locked: false });
    t.ok(u.locked === false, "reports unlocked");
    await t.call("set_track_lock", { ...S, track_type: "video", track_index: 2, locked: false });
    snap = await snapshot();
    t.eq([flags(snap.video, "locked"), flags(snap.audio, "locked")], [[], []], "Premiere: nothing locked afterwards");
  });

  await t.tool("set_track_sync_lock", async () => {
    const r = await t.call("set_track_sync_lock", { ...S, track_type: "video", track_index: 0, sync_locked: false });
    t.ok(r.sync_locked === false, "reports sync lock off");
    await t.call("set_track_sync_lock", { ...S, track_type: "audio", track_index: 1, sync_locked: false });
    let snap = await snapshot();
    t.eq([flags(snap.video, "sync"), flags(snap.audio, "sync")], [[1, 2], [0, 2]], "Premiere: V1 and A2 lost sync lock");
    const on = await t.call("set_track_sync_lock", { ...S, track_type: "video", track_index: 0, sync_locked: true });
    t.ok(on.sync_locked === true, "reports sync lock on");
    await t.call("set_track_sync_lock", { ...S, track_type: "audio", track_index: 1, sync_locked: true });
    snap = await snapshot();
    t.eq([flags(snap.video, "sync"), flags(snap.audio, "sync")], [[0, 1, 2], [0, 1, 2]], "Premiere: all sync locked again");
  });

  await t.tool("set_track_target", async () => {
    await script("var i; for (i = 0; i < 3; i++) { seq.videoTracks[i].setTargeted(false, true); seq.audioTracks[i].setTargeted(false, true); } return true;");
    const r = await t.call("set_track_target", { ...S, track_type: "video", track_index: 2, targeted: true });
    t.ok(r.targeted === true, "reports targeted");
    await t.call("set_track_target", { ...S, track_type: "audio", track_index: 1, targeted: true });
    let snap = await snapshot();
    t.eq([flags(snap.video, "targeted"), flags(snap.audio, "targeted")], [[2], [1]], "Premiere: V3 and A2 targeted");
    const off = await t.call("set_track_target", { ...S, track_type: "video", track_index: 2, targeted: false });
    t.ok(off.targeted === false, "reports untargeted");
    snap = await snapshot();
    t.eq(flags(snap.video, "targeted"), [], "Premiere: no video track targeted");
  });

  await t.tool("get_targeted_tracks", async () => {
    await script(
      "var i; for (i = 0; i < 3; i++) { seq.videoTracks[i].setTargeted(i === 0, true); seq.audioTracks[i].setTargeted(i !== 2, true); } return true;",
    );
    const r = await t.call("get_targeted_tracks", S);
    t.eq(r.video.map((x) => x.track_index), [0], "V1 targeted");
    t.eq(r.audio.map((x) => x.track_index), [0, 1], "A1 and A2 targeted");
    t.eq([r.video[0].label, r.video[0].name, r.audio[1].label], ["V1", "Video 1", "A2"], "labels and names");
  });

  // ---- all-track state ----------------------------------------------------------------
  await t.tool("set_all_tracks_target", async () => {
    const off = await t.call("set_all_tracks_target", { ...S, targeted: false });
    t.eq([off.video, off.audio], [[], []], "nothing targeted");
    let snap = await snapshot();
    t.eq([flags(snap.video, "targeted"), flags(snap.audio, "targeted")], [[], []], "Premiere agrees");
    const v = await t.call("set_all_tracks_target", { ...S, targeted: true, track_type: "video" });
    t.eq([v.video, v.audio, v.changed], [[0, 1, 2], [], 3], "video only");
    const all = await t.call("set_all_tracks_target", { ...S, targeted: true });
    t.eq(all.changed, 3, "only the audio tracks still had to change");
    snap = await snapshot();
    t.eq([flags(snap.video, "targeted"), flags(snap.audio, "targeted")], [[0, 1, 2], [0, 1, 2]], "Premiere: everything targeted");
  });

  await t.tool("set_all_tracks_lock", async () => {
    const a = await t.call("set_all_tracks_lock", { ...S, locked: true, track_type: "audio" });
    t.eq([a.video, a.audio], [[], [0, 1, 2]], "audio locked, video untouched");
    let snap = await snapshot();
    t.eq([flags(snap.video, "locked"), flags(snap.audio, "locked")], [[], [0, 1, 2]], "Premiere agrees");
    await t.call("set_all_tracks_lock", { ...S, locked: true });
    const off = await t.call("set_all_tracks_lock", { ...S, locked: false });
    t.eq([off.video, off.audio, off.changed], [[], [], 6], "all six unlocked");
    snap = await snapshot();
    t.eq([flags(snap.video, "locked"), flags(snap.audio, "locked")], [[], []], "Premiere: nothing locked");
  });

  await t.tool("set_all_tracks_mute", async () => {
    const on = await t.call("set_all_tracks_mute", { ...S, muted: true });
    t.eq([on.video, on.audio], [[0, 1, 2], [0, 1, 2]], "everything muted");
    let snap = await snapshot();
    t.eq([flags(snap.video, "muted"), flags(snap.audio, "muted")], [[0, 1, 2], [0, 1, 2]], "Premiere agrees");
    const v = await t.call("set_all_tracks_mute", { ...S, muted: false, track_type: "video" });
    t.eq([v.video, v.audio], [[], [0, 1, 2]], "video unmuted, audio still muted");
    await t.call("set_all_tracks_mute", { ...S, muted: false });
    snap = await snapshot();
    t.eq([flags(snap.video, "muted"), flags(snap.audio, "muted")], [[], []], "Premiere: nothing muted");
  });

  await t.tool("set_all_tracks_sync_lock", async () => {
    const off = await t.call("set_all_tracks_sync_lock", { ...S, sync_locked: false, track_type: "video" });
    t.eq([off.video, off.audio, off.changed], [[], [0, 1, 2], 3], "video sync lock off, audio untouched");
    let snap = await snapshot();
    t.eq([flags(snap.video, "sync"), flags(snap.audio, "sync")], [[], [0, 1, 2]], "Premiere agrees");
    await t.call("set_all_tracks_sync_lock", { ...S, sync_locked: false });
    snap = await snapshot();
    t.eq([flags(snap.video, "sync"), flags(snap.audio, "sync")], [[], []], "Premiere: no track is sync locked");
    const on = await t.call("set_all_tracks_sync_lock", { ...S, sync_locked: true });
    t.eq([on.video, on.audio, on.changed], [[0, 1, 2], [0, 1, 2], 6], "all six sync locked again");
    snap = await snapshot();
    t.eq([flags(snap.video, "sync"), flags(snap.audio, "sync")], [[0, 1, 2], [0, 1, 2]], "Premiere agrees");
  });

  await t.tool("solo_audio_track", async () => {
    const r = await t.call("solo_audio_track", { ...S, track_index: 1 });
    t.eq([r.muted, r.audible, r.solo], [[0, 2], [1], true], "A2 is the only audible track");
    let snap = await snapshot();
    t.eq([flags(snap.audio, "muted"), flags(snap.video, "muted")], [[0, 2], []], "Premiere: A1 and A3 muted, video untouched");
    const other = await t.call("solo_audio_track", { ...S, track_index: 0 });
    t.eq(other.muted, [1, 2], "soloing another track switches over");
    const off = await t.call("solo_audio_track", { ...S, track_index: 0, solo: false });
    t.eq([off.muted, off.solo], [[], false], "solo=false unmutes everything");
    snap = await snapshot();
    t.eq(flags(snap.audio, "muted"), [], "Premiere: nothing muted");
    await t.fails("solo_audio_track", { ...S, track_index: 9 }, "NOT_FOUND");
  });

  // ---- add / delete -------------------------------------------------------------------
  await t.tool("add_video_tracks", async () => {
    const before = await snapshot();
    const top = await t.call("add_video_tracks", { ...S, count: 2 });
    t.eq([top.video_tracks, top.added.map((x) => x.track_index)], [5, [3, 4]], "two new tracks on top");
    const low = await t.call("add_video_tracks", { ...S, insert_at: 0 });
    t.eq([low.video_tracks, low.added.map((x) => x.track_index)], [6, [0]], "one new track below V1");
    const snap = await snapshot();
    t.eq(snap.video.length, 6, "Premiere has 6 video tracks");
    t.eq(snap.video.map((x) => x.id).slice(1, 4), before.video.map((x) => x.id), "the old tracks moved up by one");
    t.eq(snap.video.map((x) => x.clips), [0, 2, 2, 0, 0, 0], "clips stayed on their tracks");
    t.eq(snap.video[2].name, "B-roll", "a custom track name travels with its track");
    await t.fails("add_video_tracks", { ...S, insert_at: 99 }, "BAD_ARGS");
  });

  await t.tool("add_audio_tracks", async () => {
    const before = await snapshot();
    const end = await t.call("add_audio_tracks", { ...S });
    t.eq([end.audio_tracks, end.added.map((x) => x.track_index), end.channel_type], [4, [3], "standard"], "one standard track at the end");
    const mono = await t.call("add_audio_tracks", { ...S, count: 2, channel_type: "mono", insert_at: 1 });
    t.eq([mono.audio_tracks, mono.added.map((x) => x.track_index)], [6, [1, 2]], "two mono tracks after A1");
    await t.call("add_audio_tracks", { ...S, channel_type: "5.1" });
    await t.call("add_audio_tracks", { ...S, channel_type: "adaptive" });
    const snap = await snapshot();
    t.eq(snap.audio.length, 8, "Premiere has 8 audio tracks");
    t.eq([snap.audio[0].id, snap.audio[3].id, snap.audio[4].id], before.audio.map((x) => x.id), "the old tracks kept their order around the inserted ones");
    t.eq(snap.audio[0].clips, 2, "A1 kept its clips");
    // The channel layout of a track is not exposed to scripts. Export the sequence as a project and read
    // <ChannelType> of every audio track from it: 0 mono, 1 stereo (the default, tag omitted), 2 5.1, 3 adaptive.
    const prproj = t.out("tracks-channel-types.prproj");
    await script("seq.exportAsProject(" + JSON.stringify(prproj.split("\\").join("/")) + "); return true;");
    const raw = fs.readFileSync(prproj);
    const xml = (raw[0] === 0x1f ? zlib.gunzipSync(raw) : raw).toString("utf8");
    const types = xml
      .split("<AudioClipTrack ")
      .slice(1)
      .map((block) => block.split("</AudioClipTrack>")[0])
      .map((block) => ({
        index: Number((block.match(/<Index>([0-9]+)<[/]Index>/) || [])[1]),
        type: Number((block.match(/<ChannelType>([0-9]+)<[/]ChannelType>/) || [0, 1])[1]),
      }))
      .sort((x, y) => x.index - y.index)
      .map((x) => x.type);
    t.eq(types, [1, 0, 0, 1, 1, 1, 2, 3], "channel type of every audio track: stereo, mono, mono, 3x stereo, 5.1, adaptive");
    await t.fails("add_audio_tracks", { ...S, insert_at: 99 }, "BAD_ARGS");
  });

  await t.tool("delete_track", async () => {
    let snap = await snapshot();
    const emptyId = snap.video[0].id;
    const r = await t.call("delete_track", { ...S, track_type: "video", track_index: 0 });
    t.eq([r.video_tracks, r.deleted.track_id, r.deleted.clip_count], [5, emptyId, 0], "the empty bottom track is gone");
    const a = await t.call("delete_track", { ...S, track_type: "audio", track_index: 1 });
    t.eq(a.audio_tracks, 7, "one audio track fewer");
    // a track with clips: V2 ("B-roll") carries the two stills
    const b = await t.call("delete_track", { ...S, track_type: "video", track_index: 1 });
    t.eq([b.deleted.name, b.deleted.clip_count, b.video_tracks], ["B-roll", 2, 4], "deleted the track with its clips");
    snap = await snapshot();
    t.eq(snap.video.map((x) => x.clips), [2, 0, 0, 0], "Premiere: V1 keeps its clips, the stills are gone");
    t.ok(!snap.video.some((x) => x.id === emptyId || x.name === "B-roll"), "the deleted tracks no longer exist");
    t.eq(snap.audio.length, 7, "Premiere has 7 audio tracks");
    await script("seq.videoTracks[3].setLocked(1); return true;");
    await t.fails("delete_track", { ...S, track_type: "video", track_index: 3 }, "FAILED");
    await script("seq.videoTracks[3].setLocked(0); return true;");
    await t.fails("delete_track", { ...S, track_type: "video", track_index: 77 }, "NOT_FOUND");
  });

  await t.tool("remove_empty_tracks", async () => {
    const v = await t.call("remove_empty_tracks", { ...S, track_type: "video" });
    t.eq([v.removed_video, v.removed_audio, v.video_tracks, v.audio_tracks], [3, 0, 1, 7], "video only: three empty video tracks removed");
    const all = await t.call("remove_empty_tracks", S);
    t.eq([all.removed_video, all.removed_audio, all.audio_tracks], [0, 6, 1], "then the six empty audio tracks");
    const snap = await snapshot();
    t.eq([snap.video.map((x) => x.clips), snap.audio.map((x) => x.clips)], [[2], [2]], "Premiere: only the tracks with clips are left");
  });

  await t.tool("clear_track", async () => {
    await t.call("add_video_tracks", S);
    await script(`seq.videoTracks[1].overwriteClip(P.item({item_id: "${t.items.still}"}), 1); return true;`);
    await script("seq.audioTracks[0].setLocked(1); return true;");
    await t.fails("clear_track", { ...S, track_type: "audio", track_index: 0 }, "FAILED");
    await script("seq.audioTracks[0].setLocked(0); return true;");
    const r = await t.call("clear_track", { ...S, track_type: "audio", track_index: 0 });
    t.eq([r.removed, r.clip_count, r.empty], [2, 0, true], "both audio clips removed");
    const snap = await snapshot();
    t.eq([snap.audio.map((x) => x.clips), snap.video.map((x) => x.clips)], [[0], [2, 1]], "Premiere: A1 is empty, the video tracks are untouched");
    const again = await t.call("clear_track", { ...S, track_type: "audio", track_index: 0 });
    t.eq(again.removed, 0, "clearing an empty track removes nothing");
  });
}
