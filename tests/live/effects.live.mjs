// Live spec for group "effects": effects, their parameters, keyframes.
export default async function (t) {
  const seq = await t.sequence("fx"); // V1: video_a 0-6 s, video_b 6-12 s; A1: their audio
  const S = { sequence_id: seq.sequence_id };
  const V0 = { ...S, clip_id: seq.video[0][0].clip_id };
  const V1 = { ...S, clip_id: seq.video[0][1].clip_id };
  const A0 = { ...S, clip_id: seq.audio[0][0].clip_id };
  const names = async (clip) => (await t.call("list_clip_effects", clip)).effects.map((e) => e.name);
  const param = async (clip, effect_name, param_name, extra = {}) => t.call("get_effect_parameter", { ...clip, effect_name, param_name, ...extra });

  await t.tool("list_video_effects", async () => {
    const all = await t.call("list_video_effects");
    t.ok(all.count >= 100 && all.count === all.effects.length, "at least 100 video effects");
    t.ok(all.effects.includes("Gaussian Blur") && all.effects.includes("Tint"), "lists Gaussian Blur and Tint");
    const blur = await t.call("list_video_effects", { filter: "BLUR" });
    t.ok(blur.count > 0 && blur.count < all.count, "filter narrows the list");
    t.ok(blur.effects.every((n) => /blur/i.test(n)), "every filtered name contains the filter");
    t.eq((await t.call("list_video_effects", { filter: "zz-no-such-effect" })).count, 0, "no match");
  });

  await t.tool("list_audio_effects", async () => {
    const all = await t.call("list_audio_effects");
    t.ok(all.count >= 30 && all.effects.includes("Lowpass"), "lists Lowpass");
    const pass = await t.call("list_audio_effects", { filter: "pass" });
    t.ok(pass.effects.includes("Highpass") && pass.effects.every((n) => /pass/i.test(n)), "filter works");
  });

  await t.tool("apply_video_effect", async () => {
    const r = await t.call("apply_video_effect", { ...V0, effect_name: "gaussian blur" });
    t.eq(r.name, "Gaussian Blur", "canonical name");
    t.ok(r.match_name && r.parameters.length > 0 && r.intrinsic === false, "match name and parameters returned");
    const m = await t.call("apply_video_effect", { ...V0, effect_name: "Mosaic" });
    const list = await t.call("list_clip_effects", V0);
    t.eq(list.effects[m.effect_index].name, "Mosaic", "effect_index points at the new effect");
    t.eq(list.count, 4, "two intrinsic + two applied");
    await t.fails("apply_video_effect", { ...V0, effect_name: "No Such Effect" }, "NOT_FOUND");
    await t.fails("apply_video_effect", { ...A0, effect_name: "Gaussian Blur" }, "BAD_ARGS");
  });

  await t.tool("apply_audio_effect", async () => {
    const r = await t.call("apply_audio_effect", { ...A0, effect_name: "lowpass" });
    t.eq(r.name, "Lowpass", "canonical name");
    const list = await t.call("list_clip_effects", A0);
    t.eq(list.effects[r.effect_index].name, "Lowpass", "effect_index points at the new effect");
    t.ok(list.effects[r.effect_index].intrinsic === false, "applied effect is not intrinsic");
    await t.fails("apply_audio_effect", { ...V0, effect_name: "Lowpass" }, "BAD_ARGS");
    await t.fails("apply_audio_effect", { ...A0, effect_name: "Gaussian Blur" }, "NOT_FOUND");
  });

  await t.tool("list_clip_effects", async () => {
    const v = await t.call("list_clip_effects", V0);
    t.eq(v.effects.filter((e) => e.intrinsic).map((e) => e.name).sort(), ["Motion", "Opacity"], "video intrinsics");
    t.eq(v.applied_count, 2, "two applied effects");
    t.ok(v.effects.every((e, i) => e.effect_index === i && e.match_name && e.parameter_count > 0), "index, match name, parameter count");
    const a = await t.call("list_clip_effects", { ...S, track_type: "audio", track_index: 0, clip_index: 0 });
    t.ok(a.effects[0].name === "Volume" && a.effects[0].intrinsic === true, "audio Volume is intrinsic");
    t.eq(a.applied_count, 1, "one applied audio effect");
  });

  await t.tool("get_effect_parameters", async () => {
    const r = await t.call("get_effect_parameters", { ...V0, effect_name: "Gaussian Blur" });
    const amount = r.parameters.find((p) => p.name === "Amount");
    t.ok(amount && amount.value_type === "number" && amount.supports_keyframes === true && amount.time_varying === false, "Amount parameter described");
    t.ok(r.parameters.every((p, i) => p.param_index === i), "every parameter has its index");
    const o = await t.call("get_effect_parameters", { ...V0, effect_index: 0 });
    t.eq(o.effect_name, "Opacity", "by index");
    t.eq(o.parameters[0].value, 100, "opacity value");
    await t.fails("get_effect_parameters", { ...V0, effect_name: "Nope" }, "NOT_FOUND");
    await t.fails("get_effect_parameters", { ...V0 }, "BAD_ARGS");
  });

  await t.tool("get_effect_parameter", async () => {
    const r = await param(V0, "Opacity", "opacity");
    t.eq(r.value, 100, "opacity is 100");
    t.ok(r.param_index === 0 && r.value_type === "number" && r.keyframe_count === 0, "described");
    const at = await param(V0, "Opacity", "Opacity", { time: 2 });
    t.eq(at.value_at_time, 100, "value at a time");
    await t.fails("get_effect_parameter", { ...V0, effect_name: "Opacity", param_name: "Nope" }, "NOT_FOUND");
    await t.fails("get_effect_parameter", { ...V0, effect_name: "Opacity", param_index: 99 }, "NOT_FOUND");
  });

  await t.tool("set_effect_parameter", async () => {
    const r = await t.call("set_effect_parameter", { ...V0, effect_name: "Gaussian Blur", param_name: "Amount", value: 35 });
    t.ok(r.applied === true && r.value === 35 && typeof r.previous_value === "number", "number set");
    t.eq((await param(V0, "Gaussian Blur", "Amount")).value, 35, "read back");
    const pos = await t.call("set_effect_parameter", { ...V0, effect_name: "Motion", param_name: "Position", value: [0.25, 0.75] });
    t.ok(pos.applied === true, "array set");
    t.eq((await param(V0, "Motion", "Position")).value, [0.25, 0.75], "array read back");
    const b = await t.call("set_effect_parameter", { ...V0, effect_name: "Motion", param_name: "Uniform Scale", value: false });
    t.ok(b.applied === true, "boolean set");
    t.eq((await param(V0, "Motion", "Uniform Scale")).value, false, "boolean read back");
    await t.call("set_effect_parameter", { ...V0, effect_name: "Motion", param_name: "Uniform Scale", value: true });
    await t.call("set_effect_parameter", { ...V0, effect_name: "Motion", param_name: "Position", value: [0.5, 0.5] });
  });

  await t.tool("set_effect_parameters", async () => {
    const r = await t.call("set_effect_parameters", {
      ...V0,
      effect_name: "Gaussian Blur",
      parameters: [
        { param_name: "Amount", value: 12 },
        { param_name: "Angle", value: 30 },
        { param_name: "Nope", value: 1 },
      ],
    });
    t.eq([r.set, r.failed], [2, 1], "two set, one failed");
    t.ok(r.results[2].ok === false && r.results[2].error, "failure is reported per entry");
    t.eq((await param(V0, "Gaussian Blur", "Amount")).value, 12, "Amount read back");
    t.eq((await param(V0, "Gaussian Blur", "Angle")).value, 30, "Angle read back");
  });

  await t.tool("set_effect_color_parameter", async () => {
    await t.call("apply_video_effect", { ...V1, effect_name: "Tint" });
    const r = await t.call("set_effect_color_parameter", { ...V1, effect_name: "Tint", param_name: "Map Black To", r: 10, g: 20, b: 30 });
    t.eq(r.color, [10, 20, 30, 255], "colour returned");
    const back = await param(V1, "Tint", "Map Black To");
    t.eq(back.color, [10, 20, 30, 255], "colour read back");
    t.eq(back.value_type, "color", "typed as colour");
    await t.fails("set_effect_color_parameter", { ...V1, effect_name: "Tint", param_name: "Amount to Tint", r: 1, g: 2, b: 3 }, "UNSUPPORTED");
  });

  // Keyframes on video_b (timeline 6-12 s, source 0-6 s): sequence time = source time + 6.
  const K = { ...V1, effect_name: "Tint", param_name: "Amount to Tint" };

  await t.tool("add_keyframe", async () => {
    const r = await t.call("add_keyframe", { ...K, time: 7, value: 20 });
    t.near(r.time, 7, 0.001, "sequence time reported");
    t.near(r.clip_source_time, 1, 0.001, "converted to clip source time");
    t.eq([r.value, r.keyframe_count], [20, 1], "value and count");
    const c = await t.call("add_keyframe", { ...K, time: 3, value: 60, time_base: "clip" });
    t.near(c.time, 3, 0.001, "clip time reported in the same base");
    t.eq(c.keyframe_count, 2, "two keyframes");
    const upd = await t.call("add_keyframe", { ...K, time: 7, value: 25 });
    t.eq([upd.value, upd.keyframe_count], [25, 2], "same time updates the keyframe");
    await t.call("add_keyframe", { ...K, time: 7, value: 20 });
    t.ok((await param(V1, "Tint", "Amount to Tint")).time_varying === true, "parameter is now animated");
    await t.fails("set_effect_parameter", { ...K, value: 5 }, "UNSUPPORTED");
    // Without a value the keyframe takes what the parameter evaluates to at that time.
    const T = { ...V0, effect_name: "Gaussian Blur", param_name: "Thickness" };
    const stat = (await param(V0, "Gaussian Blur", "Thickness")).value;
    t.eq((await t.call("add_keyframe", { ...T, time: 2 })).value, stat, "first keyframe keeps the static value");
    await t.call("add_keyframe", { ...T, time: 4, value: stat + 20 });
    t.near((await t.call("add_keyframe", { ...T, time: 3 })).value, stat + 10, 0.6, "a keyframe between two takes the interpolated value");
    await t.fails("add_keyframe", { ...K, time: 7, value: 20, time_base: "frames" });
  });

  await t.tool("get_parameter_value_at_time", async () => {
    const r = await t.call("get_parameter_value_at_time", { ...K, time: 8 });
    t.near(r.value, 40, 0.01, "linear midpoint between 20 @7 s and 60 @9 s");
    t.near(r.clip_source_time, 2, 0.001, "source time");
    const c = await t.call("get_parameter_value_at_time", { ...K, time: 2.5, time_base: "clip" });
    t.near(c.value, 50, 0.01, "clip time base");
  });

  await t.tool("add_keyframes", async () => {
    const r = await t.call("add_keyframes", { ...K, keyframes: [{ time: 10, value: 80 }, { time: 11, value: 100, interpolation: "hold" }] });
    t.eq(r.keyframe_count, 4, "four keyframes");
    t.eq(r.keyframes.map((k) => k.value), [20, 60, 80, 100], "values in time order");
    const o = await t.call("add_keyframes", { ...S, clip_id: V1.clip_id, effect_name: "Opacity", param_index: 0, keyframes: [{ time: 6, value: 0 }, { time: 7, value: 100 }], replace_existing: true });
    t.eq(o.keyframes.map((k) => [k.time, k.value]), [[6, 0], [7, 100]], "fade-in keyframes on Opacity");
  });

  await t.tool("list_keyframes", async () => {
    const r = await t.call("list_keyframes", K);
    t.eq(r.keyframes.map((k) => k.time), [7, 9, 10, 11], "sequence times");
    t.eq(r.keyframes.map((k) => k.value), [20, 60, 80, 100], "values");
    t.ok(r.time_varying === true && r.keyframe_count === 4, "animated, 4 keys");
    const c = await t.call("list_keyframes", { ...K, time_base: "clip" });
    t.eq(c.keyframes.map((k) => k.time), [1, 3, 4, 5], "clip source times");
    const none = await t.call("list_keyframes", { ...V0, effect_name: "Opacity", param_index: 0 });
    t.eq([none.keyframe_count, none.time_varying, none.value], [0, false, 100], "static parameter");
  });

  await t.tool("set_keyframe_interpolation", async () => {
    const at8 = async () => (await t.call("get_parameter_value_at_time", { ...K, time: 8 })).value;
    const h = await t.call("set_keyframe_interpolation", { ...K, time: 7, interpolation: "hold" });
    t.eq(h.changed, 1, "one keyframe changed");
    t.near(await at8(), 20, 0.01, "hold keeps the value until the next keyframe");
    const l = await t.call("set_keyframe_interpolation", { ...K, all: true, interpolation: "linear" });
    t.eq(l.changed, 4, "all keyframes changed");
    t.near(await at8(), 40, 0.01, "linear again");
    await t.fails("set_keyframe_interpolation", { ...K, time: 8.5, interpolation: "hold" }, "NOT_FOUND");
    // Curved types on a parameter with exactly two keyframes: 10 @1 s and 50 @3 s.
    const G = { ...V0, effect_name: "Gaussian Blur", param_name: "Angle" };
    await t.call("add_keyframes", { ...G, keyframes: [{ time: 1, value: 10 }, { time: 3, value: 50 }] });
    const at = async (time) => (await t.call("get_parameter_value_at_time", { ...G, time })).value;
    t.near(await at(2), 30, 0.01, "linear by default");
    await t.call("set_keyframe_interpolation", { ...G, time: 1, interpolation: "ease_in_out" });
    t.near(await at(2), 30, 1, "ease in/out is symmetric at the midpoint");
    const slow = await at(1.5);
    t.ok(slow < 19.5, "ease in/out starts slowly: " + slow);
    await t.call("set_keyframe_interpolation", { ...G, time: 1, interpolation: "ease_in" });
    t.ok((await at(2)) > 30.5, "ease in runs ahead of linear");
    await t.call("set_keyframe_interpolation", { ...G, time: 1, interpolation: "ease_out" });
    t.ok((await at(2)) < 29.5, "ease out lags behind linear");
    await t.call("set_keyframe_interpolation", { ...G, time: 1, interpolation: "hold" });
    t.near(await at(2), 10, 0.01, "hold");
    // Scripts cannot set bezier handles, so only "no longer held" can be observed.
    await t.call("set_keyframe_interpolation", { ...G, time: 1, interpolation: "bezier" });
    const bez = await at(2);
    t.ok(bez > 10.5 && bez < 49.5, "bezier interpolates again: " + bez);
  });

  await t.tool("remove_keyframe", async () => {
    const r = await t.call("remove_keyframe", { ...K, time: 10 });
    t.eq(r.keyframe_count, 3, "three left");
    t.near(r.removed_time, 10, 0.001, "removed time");
    t.eq((await t.call("list_keyframes", K)).keyframes.map((k) => k.time), [7, 9, 11], "read back");
    await t.fails("remove_keyframe", { ...K, time: 10 }, "NOT_FOUND");
  });

  await t.tool("remove_keyframes_in_range", async () => {
    const r = await t.call("remove_keyframes_in_range", { ...K, start_time: 8.5, end_time: 11 });
    t.eq(r.removed_count, 2, "two removed (range is inclusive)");
    t.eq(r.removed_times, [9, 11], "removed times");
    t.eq((await t.call("list_keyframes", K)).keyframes.map((k) => k.time), [7], "one left");
    const none = await t.call("remove_keyframes_in_range", { ...K, start_time: 0, end_time: 1 });
    t.eq(none.removed_count, 0, "nothing in an empty range");
  });

  await t.tool("clear_keyframes", async () => {
    await t.call("add_keyframes", { ...K, keyframes: [{ time: 8, value: 30 }, { time: 9, value: 40 }] });
    const r = await t.call("clear_keyframes", K);
    t.eq([r.removed_count, r.keyframe_count, r.time_varying], [3, 0, false], "cleared and static");
    const back = await param(V1, "Tint", "Amount to Tint");
    t.eq([back.keyframe_count, back.time_varying], [0, false], "read back");
  });

  await t.tool("set_parameter_time_varying", async () => {
    const M = { ...V0, effect_name: "Motion", param_name: "Rotation" };
    const on = await t.call("set_parameter_time_varying", { ...M, time_varying: true });
    t.eq([on.previous, on.time_varying], [false, true], "turned on");
    t.ok((await param(V0, "Motion", "Rotation")).time_varying === true, "read back on");
    const off = await t.call("set_parameter_time_varying", { ...M, time_varying: false });
    t.eq([off.time_varying, off.keyframe_count], [false, 0], "turned off");
    t.ok((await param(V0, "Motion", "Rotation")).time_varying === false, "read back off");
  });

  await t.tool("find_clips_with_effect", async () => {
    const r = await t.call("find_clips_with_effect", { ...S, effect_name: "gaussian blur" });
    t.eq(r.clips.map((c) => c.clip_id), [V0.clip_id], "only the first clip has it");
    t.eq(r.clips[0].effects[0].name, "Gaussian Blur", "matching effect listed");
    const p = await t.call("find_clips_with_effect", { ...S, effect_name: "pass", partial: true, track_type: "audio" });
    t.eq(p.clip_count, 1, "partial match on audio");
    t.eq((await t.call("find_clips_with_effect", { ...S, effect_name: "Lumetri Color" })).clip_count, 0, "none");
  });

  await t.tool("remove_effect", async () => {
    const r = await t.call("remove_effect", { ...V0, effect_name: "Mosaic" });
    t.eq(r.removed.name, "Mosaic", "removed Mosaic");
    t.ok(!(await names(V0)).includes("Mosaic"), "gone from the clip");
    t.ok((await names(V0)).includes("Gaussian Blur"), "the other effect stays");
    await t.fails("remove_effect", { ...V0, effect_name: "Opacity" }, "UNSUPPORTED");
    await t.fails("remove_effect", { ...V0, effect_index: 99 }, "NOT_FOUND");
  });

  await t.tool("remove_all_effects", async () => {
    await t.call("apply_video_effect", { ...V0, effect_name: "Sharpen" });
    await t.call("set_effect_parameter", { ...V0, effect_name: "Opacity", param_index: 0, value: 50 });
    const keep = await t.call("remove_all_effects", V0);
    t.eq([keep.removed_count, keep.count, keep.intrinsic_reset], [2, 2, false], "applied effects removed");
    t.eq((await param(V0, "Opacity", "Opacity")).value, 50, "intrinsic values kept by default");
    const reset = await t.call("remove_all_effects", { ...V0, reset_intrinsic: true });
    t.eq(reset.removed_count, 0, "nothing left to remove");
    t.eq((await param(V0, "Opacity", "Opacity")).value, 100, "opacity reset");
    const a = await t.call("remove_all_effects", A0);
    t.eq([a.removed_count, a.count], [1, 2], "audio effect removed, intrinsics stay");
  });

  const seq2 = await t.sequence("batch");
  const S2 = { sequence_id: seq2.sequence_id };
  const B0 = { ...S2, clip_id: seq2.video[0][0].clip_id };
  const B1 = { ...S2, clip_id: seq2.video[0][1].clip_id };

  await t.tool("apply_effect_to_clips", async () => {
    const r = await t.call("apply_effect_to_clips", { ...S2, effect_name: "Gaussian Blur", track_type: "video", parameters: [{ param_name: "Amount", value: 7 }] });
    t.eq([r.clips, r.applied], [2, 2], "both video clips");
    t.eq((await param(B0, "Gaussian Blur", "Amount")).value, 7, "parameter set on clip 1");
    t.eq((await param(B1, "Gaussian Blur", "Amount")).value, 7, "parameter set on clip 2");
    const a = await t.call("apply_effect_to_clips", {
      ...S2,
      effect_name: "Highpass",
      clips: [{ clip_id: seq2.audio[0][0].clip_id }, { track_type: "audio", track_index: 0, clip_index: 1 }, { clip_id: B0.clip_id }],
    });
    t.eq([a.effect_type, a.applied], ["audio", 2], "audio effect detected by name, two applied");
    t.ok(a.results[2].skipped === true, "the video clip is skipped");
    // The server feeds the host a few clips per script call; check one slice directly.
    const slice = await t.host("apply_effect_to_clips", { ...S2, effect_name: "Posterize", track_type: "video", _offset: 1, _limit: 1 });
    t.eq([slice.clips, slice.results.length, slice._next], [2, 1, null], "host handles one slice");
    t.eq((await t.call("find_clips_with_effect", { ...S2, effect_name: "Posterize" })).clips.map((c) => c.clip_id), [B1.clip_id], "only the sliced clip got it");
    await t.call("remove_effect", { ...B1, effect_name: "Posterize" });
    await t.fails("apply_effect_to_clips", { ...S2, effect_name: "No Such Effect" }, "NOT_FOUND");
  });

  await t.tool("remove_effect_from_clips", async () => {
    const r = await t.call("remove_effect_from_clips", { ...S2, effect_name: "Gaussian Blur" });
    t.eq([r.removed_count, r.clip_count], [2, 2], "removed from both clips");
    t.ok(r._more === undefined, "internal paging flag is not exposed");
    const part = await t.host("remove_effect_from_clips", { ...S2, effect_name: "Highpass", track_type: "audio", _limit: 1 });
    t.eq([part.removed_count, part._more], [1, true], "host stops after its clip budget and says more remain");
    await t.call("apply_audio_effect", { ...S2, clip_id: seq2.audio[0][0].clip_id, effect_name: "Highpass" });
    t.eq((await t.call("find_clips_with_effect", { ...S2, effect_name: "Gaussian Blur" })).clip_count, 0, "none left");
    t.eq((await t.call("find_clips_with_effect", { ...S2, effect_name: "Highpass" })).clip_count, 2, "other effects untouched");
  });

  await t.tool("copy_effects", async () => {
    await t.call("apply_video_effect", { ...B0, effect_name: "Gaussian Blur" });
    await t.call("set_effect_parameter", { ...B0, effect_name: "Gaussian Blur", param_name: "Amount", value: 33 });
    await t.call("apply_video_effect", { ...B0, effect_name: "Tint" });
    await t.call("set_effect_color_parameter", { ...B0, effect_name: "Tint", param_name: "Map White To", r: 200, g: 150, b: 100 });
    await t.call("add_keyframes", { ...B0, effect_name: "Tint", param_name: "Amount to Tint", keyframes: [{ time: 1, value: 20 }, { time: 3, value: 60 }] });
    const r = await t.call("copy_effects", { ...S2, source_clip_id: B0.clip_id, targets: [{ clip_id: B1.clip_id }, { clip_id: seq2.audio[0][0].clip_id }] });
    t.eq([r.targets, r.succeeded], [2, 1], "video target ok, audio target refused");
    t.ok(r.results[1].ok === false && r.results[1].error, "type mismatch reported");
    t.eq(r.results[0].effects_copied.length, 2, "two effects copied");
    t.eq((await names(B1)).slice(2), (await names(B0)).slice(2), "same effects in the same order");
    t.eq((await param(B1, "Gaussian Blur", "Amount")).value, 33, "static value copied");
    t.eq((await param(B1, "Tint", "Map White To")).color.slice(0, 3), [200, 150, 100], "colour copied");
    const keys = await t.call("list_keyframes", { ...B1, effect_name: "Tint", param_name: "Amount to Tint" });
    t.eq(keys.keyframes.map((k) => [k.time, k.value]), [[7, 20], [9, 60]], "keyframes copied relative to the clip start");
    const again = await t.call("copy_effects", { ...S2, source_track_type: "video", source_track_index: 0, source_clip_index: 0, targets: [{ clip_id: B1.clip_id }], replace_existing: true, include_intrinsic: true });
    t.eq(again.results[0].removed_existing, 2, "existing effects replaced");
    t.eq((await t.call("list_clip_effects", B1)).applied_count, 2, "still two applied effects");
  });

  // ---- conveniences: each on a clean clip of a third sequence -------------------------------
  const seq3 = await t.sequence("conv");
  const S3 = { sequence_id: seq3.sequence_id };
  const C0 = { ...S3, clip_id: seq3.video[0][0].clip_id };
  const C1 = { ...S3, clip_id: seq3.video[0][1].clip_id };
  /** Read one parameter of the effect a convenience tool just added. */
  const val = async (clip, r, param_name) => t.call("get_effect_parameter", { ...clip, effect_index: r.effect_index, param_name });
  const clean = (clip) => t.call("remove_all_effects", clip);

  await t.tool("apply_gaussian_blur", async () => {
    const r = await t.call("apply_gaussian_blur", { ...C0, blurriness: 42 });
    t.eq([r.name, r.values.blurriness], ["Gaussian Blur", 42], "effect and value");
    t.eq((await val(C0, r, "Amount")).value, 42, "read back");
    const l = await t.call("apply_gaussian_blur", { ...C0, blurriness: 15, dimensions: "horizontal", repeat_edge_pixels: true });
    t.eq([l.name, l.legacy], ["Gaussian Blur (Legacy)", true], "legacy effect for direction options");
    t.eq((await val(C0, l, "Blurriness")).value, 15, "legacy blurriness read back");
    t.eq(l.values.dimensions, "horizontal", "dimensions");
    t.eq((await val(C0, l, "Blur Dimensions")).value, 1, "Blur Dimensions 1 = horizontal");
    t.eq((await val(C0, l, "Repeat Edge Pixels")).value, true, "repeat edge pixels read back");
    await clean(C0);
  });

  await t.tool("apply_flip", async () => {
    const r = await t.call("apply_flip", { ...C0, direction: "horizontal" });
    t.eq(r.added, ["Horizontal Flip"], "one effect");
    const b = await t.call("apply_flip", { ...C1, direction: "both" });
    t.eq(b.added, ["Horizontal Flip", "Vertical Flip"], "two effects");
    const n = await names(C1);
    t.ok(n.includes("Horizontal Flip") && n.includes("Vertical Flip"), "both on the clip");
    t.eq((await names(C0)).filter((x) => /Flip/.test(x)), ["Horizontal Flip"], "only horizontal on the first clip");
    await clean(C0);
    await clean(C1);
  });

  await t.tool("apply_black_and_white", async () => {
    const r = await t.call("apply_black_and_white", C0);
    t.eq(r.name, "Black & White", "effect name");
    t.eq((await t.call("list_clip_effects", C0)).effects[r.effect_index].name, "Black & White", "on the clip at effect_index");
    await clean(C0);
  });

  await t.tool("apply_tint", async () => {
    const r = await t.call("apply_tint", { ...C0, map_black_to: "#102030", map_white_to: [250, 240, 230], amount: 80 });
    t.eq(r.values.map_black_to.slice(0, 3), [16, 32, 48], "black mapping");
    t.eq(r.values.map_white_to.slice(0, 3), [250, 240, 230], "white mapping");
    t.eq((await val(C0, r, "Map Black To")).color.slice(0, 3), [16, 32, 48], "black read back");
    t.eq((await val(C0, r, "Map White To")).color.slice(0, 3), [250, 240, 230], "white read back");
    t.eq((await val(C0, r, "Amount to Tint")).value, 80, "amount read back");
    await clean(C0);
  });

  await t.tool("apply_mosaic", async () => {
    const r = await t.call("apply_mosaic", { ...C0, horizontal_blocks: 24, vertical_blocks: 12, sharp_colors: true });
    t.eq([r.values.horizontal_blocks, r.values.vertical_blocks], [24, 12], "blocks");
    t.eq((await val(C0, r, "Horizontal Blocks")).value, 24, "horizontal read back");
    t.eq((await val(C0, r, "Vertical Blocks")).value, 12, "vertical read back");
    t.eq((await val(C0, r, "Sharp Colors")).value, true, "sharp colours read back");
    const sq = await t.call("apply_mosaic", { ...C0, horizontal_blocks: 8 });
    t.eq(sq.values.vertical_blocks, 8, "vertical defaults to horizontal");
    await clean(C0);
  });

  await t.tool("apply_sharpen", async () => {
    const r = await t.call("apply_sharpen", { ...C0, amount: 25 });
    t.eq([r.name, r.values.amount], ["Sharpen", 25], "effect and amount");
    t.eq((await val(C0, r, "Sharpen Amount")).value, 25, "read back");
    await clean(C0);
  });

  await t.tool("apply_transform_effect", async () => {
    const r = await t.call("apply_transform_effect", { ...C0, position: [0.25, 0.75], scale: 80, rotation: 15, opacity: 90, shutter_angle: 180 });
    t.eq(r.name, "Transform", "effect name");
    t.eq([r.values.position, r.values.scale, r.values.rotation, r.values.opacity, r.values.shutter_angle], [[0.25, 0.75], 80, 15, 90, 180], "values");
    t.eq((await val(C0, r, "Position")).value, [0.25, 0.75], "position read back");
    t.eq([(await val(C0, r, "Scale Height")).value, (await val(C0, r, "Scale Width")).value], [80, 80], "uniform scale read back");
    t.eq((await val(C0, r, "Rotation")).value, 15, "rotation read back");
    t.eq((await val(C0, r, "Shutter Angle")).value, 180, "shutter angle read back");
    t.eq((await val(C0, r, "Use Composition's Shutter Angle")).value, false, "own shutter angle in use");
    t.eq((await t.call("get_effect_parameter", { ...C0, effect_name: "Motion", param_name: "Rotation" })).value, 0, "intrinsic Motion untouched");
    await clean(C0);
  });

  await t.tool("apply_drop_shadow", async () => {
    const r = await t.call("apply_drop_shadow", { ...C0, color: "#ff0000", opacity: 70, direction: 90, distance: 12, softness: 8, shadow_only: true });
    t.eq(r.values.color.slice(0, 3), [255, 0, 0], "colour");
    t.eq([r.values.opacity, r.values.direction, r.values.distance, r.values.softness, r.values.shadow_only], [70, 90, 12, 8, true], "values");
    t.eq((await val(C0, r, "Shadow Color")).color.slice(0, 3), [255, 0, 0], "colour read back");
    t.eq((await val(C0, r, "Distance")).value, 12, "distance read back");
    t.near((await val(C0, r, "Opacity")).value, 178.5, 0.01, "70 % stored on the effect's 0-255 scale");
    await clean(C0);
  });

  await t.tool("apply_warp_stabilizer", async () => {
    const r = await t.call("apply_warp_stabilizer", { ...C1, smoothness: 30 });
    t.eq([r.name, r.analysis_started, r.values.smoothness], ["Warp Stabilizer", true, 30], "added, analysis started");
    t.eq((await val(C1, r, "Smoothness")).value, 30, "smoothness read back");
    t.ok((await names(C1)).includes("Warp Stabilizer"), "on the clip");
    await clean(C1);
    t.ok(!(await names(C1)).includes("Warp Stabilizer"), "removed again");
  });
}
