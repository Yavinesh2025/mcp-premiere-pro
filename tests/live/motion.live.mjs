// Live spec for group "motion": Motion and Opacity of video clips in friendly units.
export default async function (t) {
  // Sequence from video_a (1280x720) with video_c (1920x1080, 4 s) placed on V2 at 0 s.
  const seq = await t.sequence("motion", ["video_a"]);
  const S = { sequence_id: seq.sequence_id };
  const place = `
var P = $._pmcp;
var seq = P.seq({ sequence_id: ${JSON.stringify(seq.sequence_id)} });
var item = P.item({ item_id: ${JSON.stringify(t.items.video_c)} });
seq.videoTracks[1].overwriteClip(item, 0);
var item2 = P.item({ item_id: ${JSON.stringify(t.items.still)} });
seq.videoTracks[2].overwriteClip(item2, 0);
return { c: String(seq.videoTracks[1].clips[0].nodeId), s: String(seq.videoTracks[2].clips[0].nodeId), a: String(seq.videoTracks[0].clips[0].nodeId), au: String(seq.audioTracks[0].clips[0].nodeId) };
`;
  const ids = (await t.host("execute_extendscript", { script: place, as_function: true })).result;
  const C = { ...S, clip_id: ids.c }; // video_c 1920x1080 on V2
  const A = { ...S, clip_id: ids.a }; // video_a 1280x720 on V1
  const ST = { ...S, clip_id: ids.s }; // still 1920x1080 on V3
  const AUDIO = { ...S, clip_id: ids.au };

  await t.tool("get_clip_transform", async () => {
    const r = await t.call("get_clip_transform", C);
    t.eq(r.sequence_frame, { width: 1280, height: 720 }, "sequence frame");
    t.eq(r.source_frame && [r.source_frame.width, r.source_frame.height], [1920, 1080], "source frame of video_c");
    t.near(r.position.x, 640, 0.5, "default position x (pixels)");
    t.near(r.position.y_norm, 0.5, 0.001, "default position y (normalised)");
    t.near(r.anchor_point.x, 960, 0.5, "default anchor in source pixels");
    t.near(r.scale, 100, 0.01, "scale");
    t.near(r.opacity, 100, 0.01, "opacity");
    t.eq(r.blend_mode, "normal", "blend mode");
    t.eq(r.keyframed.position, false, "position not keyframed");
    t.near(r.bounds.width, 1920, 1, "bounds width at 100%");
    await t.fails("get_clip_transform", AUDIO, "BAD_ARGS");
  });

  await t.tool("set_clip_position", async () => {
    const r = await t.call("set_clip_position", { ...C, x: 100, y: 200 });
    t.near(r.position.x, 100, 0.5, "x pixels");
    t.near(r.position.y, 200, 0.5, "y pixels");
    const n = await t.call("set_clip_position", { ...C, x: 0.25, y: 0.75, units: "normalized" });
    t.near(n.position.x, 320, 0.5, "normalised x -> pixels");
    t.near(n.position.y_norm, 0.75, 0.001, "normalised y");
    const back = await t.call("get_clip_transform", C);
    t.near(back.position.x_norm, 0.25, 0.001, "read back");
    await t.fails("set_clip_position", { ...AUDIO, x: 1, y: 1 }, "BAD_ARGS");
  });

  await t.tool("set_clip_scale", async () => {
    const r = await t.call("set_clip_scale", { ...C, scale: 50 });
    t.near(r.scale, 50, 0.01, "scale");
    t.eq(r.uniform_scale, true, "uniform");
    t.near(r.bounds.width, 960, 1, "bounds width 1920*0.5");
  });

  await t.tool("set_clip_scale_xy", async () => {
    const r = await t.call("set_clip_scale_xy", { ...C, scale_width: 40, scale_height: 80 });
    t.eq(r.uniform_scale, false, "uniform off");
    t.near(r.scale_width, 40, 0.01, "width");
    t.near(r.scale_height, 80, 0.01, "height");
    t.near(r.bounds.width, 768, 1, "bounds width 1920*0.4");
    t.near(r.bounds.height, 864, 1, "bounds height 1080*0.8");
  });

  await t.tool("set_clip_rotation", async () => {
    const r = await t.call("set_clip_rotation", { ...C, rotation: 90 });
    t.near(r.rotation, 90, 0.01, "rotation");
    const g = await t.call("get_clip_transform", C);
    t.near(g.rotation, 90, 0.01, "read back");
    t.near(g.bounds.width, 864, 1, "rotated bounds swap width/height");
  });

  await t.tool("set_clip_anchor_point", async () => {
    await t.call("reset_clip_transform", C).catch(() => null);
    const r = await t.call("set_clip_anchor_point", { ...C, x: 0, y: 0 });
    t.near(r.anchor_point.x_norm, 0, 0.001, "anchor x");
    t.near(r.bounds.left, 640, 1, "top-left corner now at the position");
    const k = await t.call("set_clip_anchor_point", { ...C, x: 0.5, y: 0.5, units: "normalized", keep_in_place: true });
    t.near(k.anchor_point.x, 960, 0.5, "anchor back to centre");
    t.near(k.bounds.left, 640, 1, "picture did not move");
    t.near(k.position.x, 1600, 1, "position compensated");
  });

  await t.tool("set_clip_anti_flicker", async () => {
    const r = await t.call("set_clip_anti_flicker", { ...C, amount: 0.6 });
    t.near(r.anti_flicker, 0.6, 0.001, "anti-flicker");
  });

  await t.tool("crop_clip", async () => {
    const r = await t.call("crop_clip", { ...C, left: 10, right: 20 });
    t.near(r.crop.left, 10, 0.01, "left");
    t.near(r.crop.right, 20, 0.01, "right");
    t.near(r.crop.top, 0, 0.01, "top unchanged");
    const r2 = await t.call("crop_clip", { ...C, top: 5 });
    t.near(r2.crop.left, 10, 0.01, "left kept");
    t.near(r2.crop.top, 5, 0.01, "top");
  });

  await t.tool("set_clip_opacity", async () => {
    const r = await t.call("set_clip_opacity", { ...C, opacity: 40 });
    t.near(r.opacity, 40, 0.01, "opacity");
  });

  await t.tool("set_clip_blend_mode", async () => {
    // Values verified by rendering (see host/52_motion.jsx): alphabetical, then subtract, divide.
    const values = { multiply: 17, screen: 22, "Soft Light": 23, add: 14, difference: 5, color_dodge: 2, divide: 26, normal: 18 };
    for (const [m, v] of Object.entries(values)) {
      const r = await t.call("set_clip_blend_mode", { ...C, mode: m });
      const want = m === "add" ? "linear dodge (add)" : m.toLowerCase().replace("_", " ");
      t.eq(r.blend_mode, want, `blend ${m}`);
      t.eq(r.blend_mode_value, v, `value of ${m}`);
    }
    await t.call("set_clip_blend_mode", { ...C, mode: "overlay" });
    const g = await t.call("get_clip_transform", C);
    t.eq(g.blend_mode, "overlay", "read back");
    await t.fails("set_clip_blend_mode", { ...C, mode: "nope" }, "BAD_ARGS");
  });

  await t.tool("set_clip_transform", async () => {
    const r = await t.call("set_clip_transform", { ...C, position: [0.5, 0.5], units: "normalized", scale: 75, rotation: 10, opacity: 80, blend_mode: "screen", crop_bottom: 15 });
    t.near(r.position.x, 640, 0.5, "position");
    t.near(r.scale, 75, 0.01, "scale");
    t.eq(r.uniform_scale, true, "uniform");
    t.near(r.rotation, 10, 0.01, "rotation");
    t.near(r.opacity, 80, 0.01, "opacity");
    t.eq(r.blend_mode, "screen", "blend");
    t.near(r.crop.bottom, 15, 0.01, "crop bottom");
    await t.fails("set_clip_transform", { ...C, scale: 50, scale_width: 10, scale_height: 10 }, "BAD_ARGS");
  });

  await t.tool("reset_clip_transform", async () => {
    await t.call("animate_clip_transform", { ...C, property: "rotation", from: 0, to: 45 }).catch(() => null);
    const r = await t.call("reset_clip_transform", C);
    t.near(r.position.x_norm, 0.5, 0.001, "position");
    t.near(r.scale, 100, 0.01, "scale");
    t.near(r.rotation, 0, 0.01, "rotation");
    t.near(r.opacity, 100, 0.01, "opacity");
    t.near(r.crop.left, 0, 0.01, "crop");
    t.near(r.anti_flicker, 0, 0.001, "anti-flicker");
    t.eq(r.blend_mode, "normal", "blend");
    t.eq(r.keyframed.rotation, false, "rotation keyframes removed");
    await t.call("set_clip_scale", { ...C, scale: 30 });
    const p = await t.call("reset_clip_transform", { ...C, parts: ["position"] });
    t.near(p.scale, 30, 0.01, "parts limits the reset");
  });

  await t.tool("fit_clip_to_frame", async () => {
    const r = await t.call("fit_clip_to_frame", C);
    t.near(r.scale_applied, 66.6667, 0.01, "1920x1080 into 1280x720");
    const g = await t.call("get_clip_transform", C);
    t.near(g.scale, 66.6667, 0.01, "scale read back");
    t.near(g.bounds.width, 1280, 1, "fills width");
    t.near(g.bounds.left, 0, 1, "centred");
  });

  await t.tool("fill_clip_to_frame", async () => {
    // Make the clip 4:3-ish by cropping? Fill on a 16:9 source into 16:9 equals fit; use a non-matching
    // case: video_a (1280x720) in a 1280x720 sequence -> 100 %.
    const r = await t.call("fill_clip_to_frame", A);
    t.near(r.scale_applied, 100, 0.01, "same size -> 100");
    const c = await t.call("fill_clip_to_frame", C);
    t.near(c.scale_applied, 66.6667, 0.01, "16:9 into 16:9");
    t.ok(c.transform.bounds.width >= 1279 && c.transform.bounds.height >= 719, "covers the frame");
  });

  await t.tool("place_clip_in_corner", async () => {
    const r = await t.call("place_clip_in_corner", { ...C, corner: "bottom_right", size: 25, margin: 20 });
    t.near(r.transform.bounds.width, 320, 1, "25% of 1280");
    t.near(r.transform.bounds.right, 1260, 1, "right margin");
    t.near(r.transform.bounds.bottom, 700, 1, "bottom margin");
    const g = await t.call("get_clip_transform", C);
    t.near(g.scale, (320 / 1920) * 100, 0.01, "scale read back");
    t.near(g.position.x, 1260 - 160, 1, "position read back");
  });

  await t.tool("set_clips_transform", async () => {
    const r = await t.call("set_clips_transform", { ...S, clip_ids: [ids.c, ids.s, ids.au], opacity: 55, rotation: 5 });
    t.eq(r.updated, 2, "two video clips updated");
    t.eq(r.failed, 1, "audio clip refused");
    t.eq(r.results[2].code, "BAD_ARGS", "audio refused with BAD_ARGS");
    const g = await t.call("get_clip_transform", ST);
    t.near(g.opacity, 55, 0.01, "still opacity read back");
    t.near(g.rotation, 5, 0.01, "still rotation read back");
  });

  await t.tool("fade_in_clip", async () => {
    await t.call("reset_clip_transform", C);
    const r = await t.call("fade_in_clip", { ...C, duration: 1 });
    t.eq(r.keyframes.length, 2, "two keyframes");
    t.near(r.keyframes[0].time, 0, 0.02, "first at clip start");
    t.near(r.keyframes[0].value, 0, 0.01, "starts at 0");
    t.near(r.keyframes[1].time, 1, 0.02, "second at 1 s");
    t.near(r.keyframes[1].value, 100, 0.01, "ends at 100");
    const mid = await t.call("get_clip_transform", { ...C, time: 0.5 });
    t.near(mid.opacity, 50, 3, "half way through the fade");
  });

  await t.tool("fade_out_clip", async () => {
    const r = await t.call("fade_out_clip", { ...C, duration: 1 });
    t.eq(r.keyframes.length, 4, "fade-in keys kept, two added");
    t.near(r.keyframes[2].time, 3, 0.02, "fade-out starts 1 s before the end (4 s clip)");
    t.near(r.keyframes[3].time, 4, 0.02, "ends at the clip end");
    t.near(r.keyframes[3].value, 0, 0.01, "ends at 0");
    const mid = await t.call("get_clip_transform", { ...C, time: 3.5 });
    t.near(mid.opacity, 50, 3, "half way through the fade-out");
  });

  await t.tool("animate_clip_transform", async () => {
    await t.call("reset_clip_transform", C);
    const r = await t.call("animate_clip_transform", { ...C, property: "position", from: [0, 360], to: [1280, 360], start: 1, end: 3 });
    t.eq(r.keyframes.length, 2, "two keys");
    t.near(r.keyframes[0].value.x, 0, 0.5, "from x");
    t.near(r.keyframes[1].value.x, 1280, 0.5, "to x");
    const mid = await t.call("get_clip_transform", { ...C, time: 2 });
    t.near(mid.position.x, 640, 5, "linear midpoint");
    const lin = await t.call("get_clip_transform", { ...C, time: 1.5 });
    await t.call("animate_clip_transform", { ...C, property: "scale", from: 50, to: 150, start: 0, end: 4, easing: "ease_in" });
    const s1 = await t.call("get_clip_transform", { ...C, time: 1 });
    t.ok(s1.scale < 75 - 1, `ease_in starts slowly (scale at 25% time = ${s1.scale}, linear would be 75)`);
    await t.call("animate_clip_transform", { ...C, property: "scale", from: 50, to: 150, start: 0, end: 4, easing: "ease_out" });
    const s2 = await t.call("get_clip_transform", { ...C, time: 1 });
    t.ok(s2.scale > 75 + 1, `ease_out starts fast (scale at 25% time = ${s2.scale})`);
    await t.call("animate_clip_transform", { ...C, property: "scale", from: 50, to: 150, start: 0, end: 4, easing: "ease_in_out" });
    const e1 = await t.call("get_clip_transform", { ...C, time: 1 });
    const e3 = await t.call("get_clip_transform", { ...C, time: 3 });
    t.ok(e1.scale < 74 && e3.scale > 126, `ease_in_out slow at both ends (25%: ${e1.scale}, 75%: ${e3.scale})`);
    await t.call("animate_clip_transform", { ...C, property: "rotation", from: 0, to: 90, start: 0, end: 4, easing: "hold" });
    const h = await t.call("get_clip_transform", { ...C, time: 3 });
    t.near(h.rotation, 0, 0.5, "hold keeps the start value");
    t.ok(lin.position.x < 640, "position moving");
    await t.fails("animate_clip_transform", { ...C, property: "scale", from: 1, to: 2, start: 0, end: 10 }, "BAD_ARGS");
  });

  await t.tool("get_transform_keyframes", async () => {
    const r = await t.call("get_transform_keyframes", C);
    t.ok(r.properties.position && r.properties.position.length === 2, "position keys");
    t.ok(r.properties.scale && r.properties.scale.length === 2, "scale keys");
    t.near(r.properties.position[1].time, 3, 0.02, "sequence time");
    t.near(r.properties.position[1].offset, 3, 0.02, "offset");
    t.near(r.properties.position[1].value.x, 1280, 0.5, "value in pixels");
    t.ok(!r.properties.opacity, "opacity not keyframed");
  });

  await t.tool("ken_burns", async () => {
    await t.call("reset_clip_transform", ST);
    const r = await t.call("ken_burns", { ...ST, direction: "zoom_in", amount: 20 });
    t.near(r.fill_scale, 66.6667, 0.01, "fill scale of a 1920x1080 still in 1280x720");
    t.eq(r.keyframes.scale.length, 2, "two scale keys");
    t.near(r.keyframes.scale[1].value, 80, 0.01, "zoomed by 20%");
    const p = await t.call("ken_burns", { ...ST, direction: "pan_left", amount: 20 });
    t.eq(p.keyframes.position.length, 2, "two position keys");
    t.ok(p.keyframes.position[0].value.x > p.keyframes.position[1].value.x, "moves left");
    t.near(p.keyframes.position[0].value.x, 640 + 128, 1, "start offset = half the overhang");
  });

  await t.tool("align_clips", async () => {
    await t.call("reset_clip_transform", C);
    await t.call("reset_clip_transform", ST);
    await t.call("set_clip_scale", { ...C, scale: 20 });
    await t.call("set_clip_scale", { ...ST, scale: 10 });
    const r = await t.call("align_clips", { ...S, clip_ids: [ids.c, ids.s], horizontal: "left", vertical: "top", margin: 10 });
    t.eq(r.aligned, 2, "two clips");
    for (const c of r.clips) {
      t.near(c.bounds.left, 10, 1, `${c.name} left`);
      t.near(c.bounds.top, 10, 1, `${c.name} top`);
    }
    const g = await t.call("get_clip_transform", C);
    t.near(g.position.x, 10 + 192, 1, "position read back");
    const ce = await t.call("align_clips", { ...S, clip_ids: [ids.c], horizontal: "center" });
    t.near(ce.clips[0].bounds.left + ce.clips[0].bounds.width / 2, 640, 1, "centred");
    await t.fails("align_clips", { ...S, clip_ids: [ids.au], horizontal: "left" }, "BAD_ARGS");
  });


}
