// Live spec for group "audio": clip volume (dB), pan, volume envelopes, ducking, track effects.
export default async function (t) {
  const es = async (script) => (await t.host("execute_extendscript", { script, as_function: true, enable_qe: true })).result;
  const P = (seqId) => `var P=$._pmcp; var seq=P.seq({sequence_id:"${seqId}"});`;
  /** Effect Controls dB text of a clip's Volume > Level, read independently through QE. */
  const qeDb = async (seqId, trackIndex = 0, clipIndex = 0) =>
    Number(
      await es(
        P(seqId) +
          `var ref=P.clipRef(seq,{track_type:"audio",track_index:${trackIndex},clip_index:${clipIndex}}); var qi=P.qeClip(seq,ref);
           for (var i=0;i<qi.numComponents;i++){ var c=qi.getComponentAt(i); if (c.name==="Volume") { return c.getParamControlValue("Level"); } } return null;`,
      ),
    );
  const keyAt = (list, time, tol = 0.021) => list.find((k) => Math.abs(k.time - time) <= tol);

  // Level sequence: audio_gaps (0-10 s) on A1.
  const lv = await t.sequence("level", ["audio_gaps"]);
  const lvClip = lv.audio[0][0].clip_id;
  const vs = await t.sequence("video", ["video_a"]);
  const videoClip = vs.video[0][0].clip_id;
  const videoAudio = vs.audio[0][0].clip_id;

  await t.tool("get_clip_volume", async () => {
    const r = await t.call("get_clip_volume", { sequence_id: lv.sequence_id, clip_id: lvClip });
    t.near(r.level_db, 0, 0.01, "default level is 0 dB");
    t.near(r.stored_value, 0.177828, 0.00001, "stored 0 dB = 10^(-15/20)");
    t.eq(r.keyframed, false, "not keyframed");
    t.eq(r.channel_layout, "stereo", "stereo clip");
    t.eq(r.bypassed, false, "not bypassed");
    const byPos = await t.call("get_clip_volume", { sequence_id: lv.sequence_id, track_index: 0, clip_index: 0 });
    t.eq(byPos.clip_id, lvClip, "position defaults to audio track");
    await t.fails("get_clip_volume", { sequence_id: vs.sequence_id, clip_id: videoClip }, "BAD_ARGS");
    const va = await t.call("get_clip_volume", { sequence_id: vs.sequence_id, clip_id: videoAudio });
    t.near(va.level_db, 0, 0.01, "linked audio of a video clip readable");
  });

  await t.tool("set_clip_volume", async () => {
    const r = await t.call("set_clip_volume", { sequence_id: lv.sequence_id, clip_id: lvClip, level_db: -10 });
    t.near(r.level_db, -10, 0.01, "read back -10 dB");
    t.near(await qeDb(lv.sequence_id), -10, 0.01, "Effect Controls shows -10 dB");
    const up = await t.call("set_clip_volume", { sequence_id: lv.sequence_id, clip_id: lvClip, level_db: 5 });
    t.near(up.level_db, 5, 0.01, "read back +5 dB");
    t.near(await qeDb(lv.sequence_id), 5, 0.01, "Effect Controls shows +5 dB");
    const mute = await t.call("set_clip_volume", { sequence_id: lv.sequence_id, clip_id: lvClip, level_db: -200 });
    t.eq(mute.level_db, null, "silence reads as null dB");
    t.eq(mute.silent, true, "silent");
    t.ok((await qeDb(lv.sequence_id)) <= -900, "Effect Controls shows -infinity");
    await t.fails("set_clip_volume", { sequence_id: vs.sequence_id, clip_id: videoClip, level_db: -3 }, "BAD_ARGS");
  });

  await t.tool("set_clips_volume", async () => {
    const r = await t.call("set_clips_volume", { sequence_id: lv.sequence_id, track_indices: [0], level_db: -6 });
    t.eq(r.targets, 1, "one clip on A1");
    t.eq(r.succeeded, 1, "succeeded");
    t.near(r.results[0].level_db, -6, 0.01, "result -6 dB");
    t.near(await qeDb(lv.sequence_id), -6, 0.01, "Effect Controls shows -6 dB");
    const r2 = await t.call("set_clips_volume", { sequence_id: vs.sequence_id, clip_ids: [videoAudio], level_db: -2 });
    t.near(r2.results[0].level_db, -2, 0.01, "by clip id");
  });

  await t.tool("adjust_clip_volume", async () => {
    const r = await t.call("adjust_clip_volume", { sequence_id: lv.sequence_id, clip_id: lvClip, delta_db: 3.5 });
    t.near(r.previous_level_db, -6, 0.01, "previous -6");
    t.near(r.level_db, -2.5, 0.01, "-6 + 3.5 = -2.5");
    t.near(await qeDb(lv.sequence_id), -2.5, 0.01, "Effect Controls shows -2.5 dB");
  });

  await t.tool("add_volume_keyframes", async () => {
    const r = await t.call("add_volume_keyframes", {
      sequence_id: lv.sequence_id,
      clip_id: lvClip,
      keyframes: [
        { time: 1, level_db: -6 },
        { time: 5, level_db: 3 },
      ],
    });
    t.eq(r.keyframe_count, 2, "two keyframes");
    t.near(keyAt(r.keyframes, 1).level_db, -6, 0.01, "key 1 s");
    t.near(keyAt(r.keyframes, 5).level_db, 3, 0.01, "key 5 s");
    await t.fails("add_volume_keyframes", { sequence_id: lv.sequence_id, clip_id: lvClip, keyframes: [{ time: 30, level_db: 0 }] }, "BAD_ARGS");
    // keyframed level cannot be set statically without clearing
    await t.fails("set_clip_volume", { sequence_id: lv.sequence_id, clip_id: lvClip, level_db: 0 }, "UNSUPPORTED");
  });

  await t.tool("get_volume_keyframes", async () => {
    const r = await t.call("get_volume_keyframes", { sequence_id: lv.sequence_id, clip_id: lvClip });
    t.eq(r.keyframe_count, 2, "two keyframes");
    t.near(r.keyframes[0].time, 1, 0.021, "first at 1 s");
    t.near(r.keyframes[0].clip_time, 1, 0.021, "clip time = sequence time here");
    t.near(r.keyframes[1].level_db, 3, 0.01, "second +3 dB");
    const qk = await es(
      P(lv.sequence_id) +
        `var ref=P.clipRef(seq,{clip_id:"${lvClip}"}); var qi=P.qeClip(seq,ref); for (var i=0;i<qi.numComponents;i++){ var c=qi.getComponentAt(i); if (c.name==="Volume") { return P.plain(c.getParamKeyframes("Level")); } } return null;`,
    );
    t.eq(qk.length, 2, "QE sees the same two keyframes");
  });

  await t.tool("clear_volume_keyframes", async () => {
    const part = await t.call("clear_volume_keyframes", { sequence_id: lv.sequence_id, clip_id: lvClip, start_time: 0, end_time: 2 });
    t.eq(part.removed_count, 1, "removed the 1 s key only");
    t.eq(part.keyframe_count, 1, "one left");
    const all = await t.call("clear_volume_keyframes", { sequence_id: lv.sequence_id, clip_id: lvClip, level_db: -4 });
    t.eq(all.removed_count, 1, "removed the rest");
    t.eq(all.keyframed, false, "no longer keyframed");
    t.near(all.level_db, -4, 0.01, "static level set");
    t.near(await qeDb(lv.sequence_id), -4, 0.01, "Effect Controls shows -4 dB");
  });

  await t.tool("get_clip_pan", async () => {
    const r = await t.call("get_clip_pan", { sequence_id: lv.sequence_id, clip_id: lvClip });
    t.near(r.pan, 0, 0.01, "centred by default");
    t.eq(r.position, "center", "center");
    await t.fails("get_clip_pan", { sequence_id: vs.sequence_id, clip_id: videoClip }, "BAD_ARGS");
  });

  await t.tool("set_clip_pan", async () => {
    const r = await t.call("set_clip_pan", { sequence_id: lv.sequence_id, clip_id: lvClip, pan: -40 });
    t.near(r.pan, -40, 0.01, "read back -40");
    t.eq(r.position, "left", "left");
    const back = await t.call("get_clip_pan", { sequence_id: lv.sequence_id, clip_id: lvClip });
    t.near(back.pan, -40, 0.01, "persisted");
    const right = await t.call("set_clip_pan", { sequence_id: lv.sequence_id, clip_id: lvClip, pan: 100 });
    t.near(right.pan, 100, 0.01, "full right");
  });

  // Fades on a fresh clip (25 fps sequence, clip 0-10 s).
  const fd = await t.sequence("fade", ["audio_gaps"]);
  const fdClip = fd.audio[0][0].clip_id;

  await t.tool("fade_in_audio", async () => {
    const r = await t.call("fade_in_audio", { sequence_id: fd.sequence_id, clip_id: fdClip, duration: 1.5 });
    t.eq(r.keyframe_count, 2, "two keys");
    t.eq(keyAt(r.keyframes, 0).level_db, null, "silent at clip start");
    t.near(keyAt(r.keyframes, 1.5).level_db, 0, 0.01, "0 dB after 1.5 s");
    const g = await t.call("get_volume_keyframes", { sequence_id: fd.sequence_id, clip_id: fdClip });
    t.eq(g.keyframe_count, 2, "read back");
  });

  await t.tool("fade_out_audio", async () => {
    const r = await t.call("fade_out_audio", { sequence_id: fd.sequence_id, clip_id: fdClip, duration: 2, floor_db: -30 });
    t.eq(r.keyframe_count, 4, "fade-in keys kept, two added");
    t.near(r.end, 9.96, 0.001, "ends on the last frame");
    t.near(keyAt(r.keyframes, 7.96).level_db, 0, 0.01, "full level at fade start");
    t.near(keyAt(r.keyframes, 9.96).level_db, -30, 0.01, "floor at the end");
    await t.fails("fade_out_audio", { sequence_id: vs.sequence_id, clip_id: videoClip, duration: 1 }, "BAD_ARGS");
  });

  // Ducking: music (clicks) on A1 0-10 s, voice clips on A2 at 2-4 s and 7-8.5 s.
  const dk = await t.sequence("duck", ["music"]);
  const musicClip = dk.audio[0][0].clip_id;
  const voice = await es(
    P(dk.sequence_id) +
      `var item=P.item({item_id:"${t.items.audio_gaps}"}); var tr=P.track(seq,"audio",1);
       tr.overwriteClip(item, 2); tr.overwriteClip(item, 7);
       var ids=[]; for (var i=0;i<tr.clips.numItems;i++){ var c=tr.clips[i]; var s=P.sec(c.start); c.end=P.t(s<5?4:8.5); }
       for (var j=0;j<tr.clips.numItems;j++){ ids.push({id:String(tr.clips[j].nodeId), start:P.sec(tr.clips[j].start), end:P.sec(tr.clips[j].end)}); }
       return ids;`,
  );
  t.log("voice clips: " + JSON.stringify(voice));

  await t.tool("duck_audio", async () => {
    const r = await t.call("duck_audio", { sequence_id: dk.sequence_id, voice_track_indices: [1], music_clip_ids: [musicClip], duck_db: -12 });
    t.eq(r.voice_ranges.length, 2, "two voice ranges");
    t.near(r.voice_ranges[0].start, 2, 0.02, "range 1 start");
    t.near(r.voice_ranges[1].end, 8.5, 0.02, "range 2 end");
    t.eq(r.music_clips_ducked, 1, "music ducked");
    const g = await t.call("get_volume_keyframes", { sequence_id: dk.sequence_id, clip_id: musicClip });
    t.eq(g.keyframe_count, 8, "4 keys per range");
    t.near(keyAt(g.keyframes, 1.75).level_db, 0, 0.01, "attack start at full level");
    t.near(keyAt(g.keyframes, 2).level_db, -12, 0.01, "ducked at voice start");
    t.near(keyAt(g.keyframes, 4).level_db, -12, 0.01, "ducked at voice end");
    t.near(keyAt(g.keyframes, 4.5).level_db, 0, 0.01, "released");
    t.near(keyAt(g.keyframes, 7).level_db, -12, 0.01, "second range ducked");
    t.near(keyAt(g.keyframes, 9).level_db, 0, 0.01, "second release");
    const voiceLevel = await t.call("get_clip_volume", { sequence_id: dk.sequence_id, clip_id: voice[0].id });
    t.eq(voiceLevel.keyframed, false, "voice untouched");
  });

  await t.tool("get_track_audio_info", async () => {
    const r = await t.call("get_track_audio_info", { sequence_id: dk.sequence_id, track_index: 1 });
    t.eq(r.clip_count, 2, "two voice clips on A2");
    t.near(r.total_clip_duration, 3.5, 0.05, "2 s + 1.5 s");
    t.near(r.clips[0].level_db, 0, 0.01, "voice at 0 dB");
    const a1 = await t.call("get_track_audio_info", { sequence_id: dk.sequence_id, track_index: 0 });
    t.eq(a1.clips[0].keyframed, true, "music is keyframed after ducking");
    t.eq(a1.clips[0].keyframe_count, 8, "8 keys");
    await t.fails("get_track_audio_info", { sequence_id: dk.sequence_id, track_index: 40 }, "NOT_FOUND");
  });

  // Bleep a word: voice clip on A2 at 7-8.5 s (clip source starts at 0, so source time != sequence time).
  await t.tool("mute_audio_range", async () => {
    const r = await t.call("mute_audio_range", { sequence_id: dk.sequence_id, clip_id: voice[1].id, start_time: 7.5, end_time: 7.8, ramp: 0.05 });
    t.eq(r.clips_changed, 1, "one clip");
    const g = await t.call("get_volume_keyframes", { sequence_id: dk.sequence_id, clip_id: voice[1].id });
    t.eq(g.keyframe_count, 4, "four keys");
    t.near(keyAt(g.keyframes, 7.45).level_db, 0, 0.01, "full before");
    t.eq(keyAt(g.keyframes, 7.5).level_db, null, "silent at start");
    t.eq(keyAt(g.keyframes, 7.8).level_db, null, "silent at end");
    t.near(keyAt(g.keyframes, 7.5).clip_time, 0.5, 0.021, "stored in clip source time");
    t.near(keyAt(g.keyframes, 7.85).level_db, 0, 0.01, "full after");
    await t.fails("mute_audio_range", { sequence_id: dk.sequence_id, track_indices: [1], start_time: 20, end_time: 21 }, "NOT_FOUND");
  });

  // Track rack effects on A1 of a fresh sequence.
  const tx = await t.sequence("trackfx", ["audio_gaps"]);

  await t.tool("list_track_audio_effects", async () => {
    const r = await t.call("list_track_audio_effects", { sequence_id: tx.sequence_id, track_index: 0 });
    t.eq(r.count, 0, "empty rack");
  });

  await t.tool("apply_track_audio_effect", async () => {
    const a = await t.call("apply_track_audio_effect", { sequence_id: tx.sequence_id, track_index: 0, effect_name: "deesser" });
    t.eq(a.slot, 1, "first free slot");
    t.eq(a.effect, "DeEsser", "canonical name");
    const b = await t.call("apply_track_audio_effect", { sequence_id: tx.sequence_id, track_index: 0, effect_name: "Parametric Equalizer" });
    t.eq(b.slot, 2, "next slot");
    await t.fails("apply_track_audio_effect", { sequence_id: tx.sequence_id, track_index: 0, effect_name: "Bass", slot: 1 }, "BAD_ARGS");
    const l = await t.call("list_track_audio_effects", { sequence_id: tx.sequence_id, track_index: 0 });
    t.eq(l.effects.map((e) => e.name), ["DeEsser", "Parametric Equalizer"], "rack read back");
    const clipComps = await es(P(tx.sequence_id) + `return seq.audioTracks[0].clips[0].components.numItems;`);
    t.eq(clipComps, 2, "the clip itself got no effect");
    await t.fails("apply_track_audio_effect", { sequence_id: tx.sequence_id, track_index: 0, effect_name: "No Such Effect" }, "NOT_FOUND");
    const rep = await t.call("apply_track_audio_effect", { sequence_id: tx.sequence_id, track_index: 0, effect_name: "Bass", slot: 2, replace: true });
    t.eq(rep.replaced, "Parametric Equalizer", "reports the replaced effect");
    t.eq(rep.effects.map((e) => e.name), ["DeEsser", "Bass"], "slot 2 now holds Bass");
  });

  await t.tool("set_track_audio_effect_bypass", async () => {
    const r = await t.call("set_track_audio_effect_bypass", { sequence_id: tx.sequence_id, track_index: 0, slot: 1, bypassed: true });
    t.eq(r.bypassed, true, "bypassed");
    const l = await t.call("list_track_audio_effects", { sequence_id: tx.sequence_id, track_index: 0 });
    t.eq(l.effects[0].bypassed, true, "list shows bypass");
    const on = await t.call("set_track_audio_effect_bypass", { sequence_id: tx.sequence_id, track_index: 0, effect_name: "DeEsser", bypassed: false });
    t.eq(on.bypassed, false, "active again");
  });
}
