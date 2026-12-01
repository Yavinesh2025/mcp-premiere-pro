// Live spec for group "color": Lumetri Color, looks, input LUTs, colour effects, colour management.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { hasFfmpeg } from "./media.mjs";


export default async function (t) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const pixels = hasFfmpeg();
  let frameNo = 0;

  /** Mean [r, g, b] of one rendered sequence frame (one QE export per host call), or null without ffmpeg. */
  async function meanRgb(seqId, sec) {
    if (!pixels) return null;
    frameNo++;
    const base = t.out(`color_frame_${frameNo}`).replace(/\\/g, "/");
    await t.host("execute_extendscript", {
      script: `var P=$._pmcp; var seq=P.seq({sequence_id:${JSON.stringify(seqId)}}); P.qeSeq(seq).exportFramePNG(P.tc(seq, ${sec}), P.nativePath(${JSON.stringify(base)})); return true;`,
      as_function: true,
      enable_qe: true,
    });
    const f = `${base}.png`;
    for (let i = 0; i < 80; i++) {
      if (fs.existsSync(f) && fs.statSync(f).size > 0) {
        await sleep(400);
        const b = execFileSync("ffmpeg", ["-v", "error", "-i", f, "-vf", "scale=64:36", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
        const s = [0, 0, 0];
        for (let k = 0; k < b.length; k += 3) {
          s[0] += b[k];
          s[1] += b[k + 1];
          s[2] += b[k + 2];
        }
        return s.map((v) => v / (b.length / 3));
      }
      await sleep(250);
    }
    throw new Error(`frame ${f} was not written`);
  }
  const diff = (a, b) => (a && b ? Math.max(...a.map((v, i) => Math.abs(v - b[i]))) : null);
  const grey = (m) => (m ? Math.max(Math.abs(m[0] - m[1]), Math.abs(m[1] - m[2]), Math.abs(m[0] - m[2])) : null);
  const at = (seq, ci, ti = 0) => ({ sequence_id: seq.sequence_id, clip_id: seq.video[ti][ci].clip_id });

  // c0 video_a 0-6, c1 video_b 6-12, c2 video_c 12-16
  const seq = await t.sequence("grade", ["video_a", "video_b", "video_c"]);
  const c0 = at(seq, 0);
  const c1 = at(seq, 1);
  const c2 = at(seq, 2);

  await t.tool("apply_lumetri", async () => {
    const a = await t.call("apply_lumetri", c0);
    t.ok(a.lumetri_added === true, "first call adds Lumetri");
    t.ok(a.parameter_count > 100, "Lumetri has its ~130 parameters");
    const b = await t.call("apply_lumetri", c0);
    t.ok(b.lumetri_added === false, "second call returns the existing one");
    t.eq(b.effect_index, a.effect_index, "same effect");
    t.eq(b.lumetri_count, 1, "still one instance");
    await t.fails("apply_lumetri", { sequence_id: seq.sequence_id, track_type: "audio", track_index: 0, clip_index: 0 }, "BAD_ARGS");
  });

  let all;
  await t.tool("get_lumetri_settings", async () => {
    all = await t.call("get_lumetri_settings", { ...c0, include_all: true });
    t.eq(all.basic.exposure, 0, "default exposure");
    t.eq(all.basic.saturation, 100, "default saturation");
    t.eq(all.vignette.midpoint, 50, "default vignette midpoint");
    t.ok(all.sections.basic.some((p) => p.name === "Exposure"), "Exposure listed under basic");
    t.ok(all.sections.vignette.some((p) => p.name === "Amount"), "Amount listed under vignette");
    t.ok(all.sections.curves.length > 5 && all.sections.hsl_secondary.length > 5, "curves and HSL sections present");
    t.ok(all.sections.general.some((p) => p.value_type === "data"), "opaque data reported as data");
    await t.fails("get_lumetri_settings", c1, "NOT_FOUND");
  });

  await t.tool("set_lumetri_basic", async () => {
    const before = await meanRgb(seq.sequence_id, 1);
    const r = await t.call("set_lumetri_basic", { ...c0, exposure: 1.5, contrast: 20, temperature: -30, saturation: 120 });
    t.eq(r.changes.length, 4, "four sliders changed");
    t.ok(r.changes.every((c) => c.applied), "all applied");
    const g = await t.call("get_lumetri_settings", c0);
    t.near(g.basic.exposure, 1.5, 0.001, "exposure read back");
    t.near(g.basic.contrast, 20, 0.001, "contrast read back");
    t.near(g.basic.temperature, -30, 0.001, "temperature read back");
    t.near(g.basic.saturation, 120, 0.001, "saturation read back");
    const after = await meanRgb(seq.sequence_id, 1);
    if (before) t.ok(after[1] > before[1] + 3, `exposure brightens the frame (${before[1].toFixed(1)} -> ${after[1].toFixed(1)})`);
    await t.fails("set_lumetri_basic", { ...c0 }, "BAD_ARGS");
  });

  await t.tool("set_lumetri_creative", async () => {
    const r = await t.call("set_lumetri_creative", { ...c0, faded_film: 30, vibrance: 25, sharpen: 10, tint_balance: -20, look_intensity: 80 });
    t.ok(r.changes.every((c) => c.applied), "all applied");
    const g = await t.call("get_lumetri_settings", c0);
    t.near(g.creative.faded_film, 30, 0.001, "faded film");
    t.near(g.creative.vibrance, 25, 0.001, "vibrance");
    t.near(g.creative.sharpen, 10, 0.001, "sharpen");
    t.near(g.creative.tint_balance, -20, 0.001, "tint balance");
    t.near(g.creative.look_intensity, 80, 0.001, "look intensity");
    t.near(g.creative.saturation, 100, 0.001, "creative saturation untouched");
  });

  await t.tool("set_lumetri_vignette", async () => {
    const r = await t.call("set_lumetri_vignette", { ...c0, amount: -2, midpoint: 40, roundness: 10, feather: 60 });
    t.eq(r.changes.length, 4, "four controls");
    const g = await t.call("get_lumetri_settings", c0);
    t.near(g.vignette.amount, -2, 0.001, "amount");
    t.near(g.vignette.midpoint, 40, 0.001, "midpoint");
    t.near(g.vignette.roundness, 10, 0.001, "roundness");
    t.near(g.vignette.feather, 60, 0.001, "feather");
  });

  await t.tool("set_lumetri_parameter", async () => {
    const denoise = all.sections.hsl_secondary.find((p) => p.name === "Denoise");
    t.ok(denoise, "HSL Denoise exists");
    const r = await t.call("set_lumetri_parameter", { ...c0, param_index: denoise.param_index, value: 20 });
    t.near(r.change.value, 20, 0.001, "denoise set");
    const wb = all.sections.basic.find((p) => p.value_type === "color");
    t.ok(wb, "basic section has a colour parameter (White Balance)");
    const c = await t.call("set_lumetri_parameter", { ...c0, param_index: wb.param_index, color: [200, 150, 100] });
    t.eq(c.change.value.slice(0, 3), [200, 150, 100], "colour set");
    const g = await t.call("get_lumetri_settings", { ...c0, include_all: true });
    const back = g.sections.hsl_secondary.find((p) => p.param_index === denoise.param_index);
    t.near(back.value, 20, 0.001, "denoise read back");
    t.eq(g.sections.basic.find((p) => p.param_index === wb.param_index).value.slice(0, 3), [200, 150, 100], "colour read back");
    await t.fails("set_lumetri_parameter", { ...c0, param_index: 0, value: 1 }, "UNSUPPORTED");
    await t.fails("set_lumetri_parameter", { ...c0, param_index: 9999, value: 1 }, "NOT_FOUND");
  });

  await t.tool("reset_lumetri", async () => {
    const r = await t.call("reset_lumetri", c0);
    t.ok(r.parameters_reset >= 10, `reset ${r.parameters_reset} parameters`);
    t.eq(r.failed.length, 0, "no parameter failed");
    const g = await t.call("get_lumetri_settings", { ...c0, include_all: true });
    t.eq(g.basic.exposure, 0, "exposure back to 0");
    t.eq(g.basic.saturation, 100, "saturation back to 100");
    t.eq(g.creative.faded_film, 0, "faded film back to 0");
    t.eq(g.vignette.amount, 0, "vignette back to 0");
    t.eq(g.vignette.midpoint, 50, "midpoint back to 50");
    const wb = g.sections.basic.find((p) => p.value_type === "color");
    t.eq(wb.value, all.sections.basic.find((p) => p.param_index === wb.param_index).value, "white balance colour back to default");
    await t.fails("get_lumetri_settings", { ...c0, lumetri_index: 1 }, "NOT_FOUND");
  });

  await t.tool("list_lumetri_looks", async () => {
    const r = await t.call("list_lumetri_looks");
    t.ok(r.total_installed >= 300, `about 325 looks (${r.total_installed})`);
    t.ok(r.looks.includes("Cinespace 25"), "Cinespace 25 listed");
    const f = await t.call("list_lumetri_looks", { filter: "MONOCHROME", limit: 3 });
    t.ok(f.count >= 3 && f.returned === 3, "filter + limit");
    t.ok(f.looks.every((n) => n.toLowerCase().includes("monochrome")), "all match the filter");
  });

  await t.tool("apply_lumetri_look", async () => {
    const before = await meanRgb(seq.sequence_id, 7);
    const r = await t.call("apply_lumetri_look", { ...c1, look_name: "monochrome punch" });
    t.eq(r.look, "Monochrome Punch", "canonical look name");
    t.eq(r.lumetri_count, 1, "one Lumetri on the clip");
    const mono = await meanRgb(seq.sequence_id, 7);
    if (before) t.ok(grey(before) > 1 && grey(mono) < 0.5, `look turns the frame monochrome (channel spread ${grey(before).toFixed(2)} -> ${grey(mono).toFixed(2)})`);
    const r2 = await t.call("apply_lumetri_look", { ...c1, look_name: "Cinespace 25", replace_existing: true });
    t.eq(r2.replaced_count, 1, "old instance replaced");
    t.eq(r2.lumetri_count, 1, "still one Lumetri");
    t.ok(/cinespace/i.test(r2.look_file || ""), `look file read back (${r2.look_file})`);
    const g = await t.call("get_lumetri_settings", c1);
    t.ok(/cinespace/i.test(g.look_file || ""), "get_lumetri_settings sees the look file");
    t.near(g.creative.look_intensity, 25, 0.001, "preset look intensity");
    const cine = await meanRgb(seq.sequence_id, 7);
    if (before) t.ok(diff(cine, before) > 1 && grey(cine) > 0.5, "Cinespace look renders and is in colour");
    // Look strength 0 brings the original picture back: the look itself is what changed it.
    await t.call("set_lumetri_creative", { ...c1, look_intensity: 0 });
    const off = await meanRgb(seq.sequence_id, 7);
    if (before) t.ok(diff(off, before) < 0.6, "intensity 0 restores the original frame");
    await t.fails("apply_lumetri_look", { ...c1, look_name: "no such look zz" }, "NOT_FOUND");
  });

  await t.tool("copy_color_grade", async () => {
    await t.call("set_lumetri_basic", { ...c0, exposure: 0.8, saturation: 50, whites: 15 });
    await t.call("set_lumetri_vignette", { ...c0, amount: -1.5 });
    const r = await t.call("copy_color_grade", { sequence_id: seq.sequence_id, source_clip_id: c0.clip_id, targets: [{ clip_id: c2.clip_id }, { clip_id: c0.clip_id }] });
    t.eq(r.succeeded, 1, "one target copied, the source itself refused");
    t.ok(r.results[0].lumetri_added === true, "target got a Lumetri");
    t.eq(r.results[0].failed.length, 0, "every parameter copied");
    const g = await t.call("get_lumetri_settings", c2);
    t.near(g.basic.exposure, 0.8, 0.001, "exposure copied");
    t.near(g.basic.saturation, 50, 0.001, "saturation copied");
    t.near(g.basic.whites, 15, 0.001, "whites copied");
    t.near(g.vignette.amount, -1.5, 0.001, "vignette copied");
  });

  await t.tool("remove_lumetri", async () => {
    const add = await t.call("apply_lumetri", { ...c2, always_add: true });
    t.eq(add.lumetri_count, 2, "two instances before removal");
    t.ok(add.lumetri_added === true, "always_add adds a second one");
    const r = await t.call("remove_lumetri", { ...c2, lumetri_index: add.lumetri_index });
    t.eq(r.removed_count, 1, "one removed");
    t.eq(r.lumetri_remaining, 1, "one left");
    const g = await t.call("get_lumetri_settings", c2);
    t.near(g.basic.exposure, 0.8, 0.001, "the graded instance was kept");
    await t.call("apply_lumetri", { ...c2, always_add: true });
    const all2 = await t.call("remove_lumetri", { ...c2, all: true });
    t.eq(all2.removed_count, 2, "all removed");
    t.eq(all2.lumetri_remaining, 0, "none left");
    t.ok(all2.effects.some((e) => e.name === "Motion") && all2.effects.some((e) => e.name === "Opacity"), "Motion and Opacity kept");
    await t.fails("remove_lumetri", c2, "NOT_FOUND");
  });

  await t.tool("grade_clips", async () => {
    const s2 = await t.sequence("batch", ["video_a", "video_b", "video_c"]);
    const r = await t.call("grade_clips", { sequence_id: s2.sequence_id, track_index: 0, exposure: -1, shadows: 25 });
    t.eq(r.clip_count, 3, "three clips");
    t.eq(r.succeeded, 3, "all graded");
    for (const ci of [0, 1, 2]) {
      const g = await t.call("get_lumetri_settings", at(s2, ci));
      t.near(g.basic.exposure, -1, 0.001, `clip ${ci} exposure`);
      t.near(g.basic.shadows, 25, 0.001, `clip ${ci} shadows`);
    }
    const r2 = await t.call("grade_clips", { sequence_id: s2.sequence_id, clips: [{ clip_id: s2.video[0][1].clip_id }], tint: 12 });
    t.eq(r2.succeeded, 1, "explicit clip list");
    t.ok(r2.results[0].lumetri_added === false, "existing Lumetri reused");
    const g1 = await t.call("get_lumetri_settings", at(s2, 1));
    t.near(g1.basic.tint, 12, 0.001, "tint set");
    t.near(g1.basic.exposure, -1, 0.001, "earlier exposure kept");
    await t.fails("grade_clips", { sequence_id: s2.sequence_id, track_index: 0 }, "BAD_ARGS");
  });

  // ---- other colour effects: one clip each on a fresh sequence --------------------------------
  // still 0-5, still_b 5-10, video_c 10-14, video_a 14-20
  const fx = await t.sequence("fx", ["still", "still_b", "video_c", "video_a"]);

  await t.tool("apply_brightness_contrast", async () => {
    const before = await meanRgb(fx.sequence_id, 1);
    const r = await t.call("apply_brightness_contrast", { ...at(fx, 0), brightness: 40, contrast: -20 });
    t.eq(r.effect, "Brightness & Contrast", "effect added");
    t.near(r.values.brightness, 40, 0.001, "brightness");
    t.near(r.values.contrast, -20, 0.001, "contrast");
    const after = await meanRgb(fx.sequence_id, 1);
    if (before) t.ok(after[0] + after[1] + after[2] > before[0] + before[1] + before[2] + 15, "frame is brighter");
  });

  await t.tool("apply_procamp", async () => {
    const before = await meanRgb(fx.sequence_id, 15);
    const r = await t.call("apply_procamp", { ...at(fx, 3), saturation: 0, contrast: 110, brightness: 5, hue: 0 });
    t.eq(r.effect, "ProcAmp", "effect added");
    t.near(r.values.saturation, 0, 0.001, "saturation");
    t.near(r.values.contrast, 110, 0.001, "contrast");
    t.near(r.values.brightness, 5, 0.001, "brightness");
    const after = await meanRgb(fx.sequence_id, 15);
    if (before) t.ok(grey(before) > 1 && grey(after) < 0.6, "saturation 0 gives greyscale");
  });

  // ---- colour management --------------------------------------------------------------------
  const cm = await t.sequence("cm", ["video_a"]);

  await t.tool("get_sequence_color_settings", async () => {
    const r = await t.call("get_sequence_color_settings", { sequence_id: cm.sequence_id });
    t.eq(r.working_color_space, "Rec. 709", "default working space");
    t.ok(r.available_working_color_spaces.includes("ACEScct") && r.available_working_color_spaces.includes("Rec. 2100 PQ"), "choices listed");
    t.ok(typeof r.auto_tone_map === "boolean" && typeof r.maximum_bit_depth === "boolean", "flags are booleans");
  });

  await t.tool("set_sequence_color_settings", async () => {
    const orig = await t.call("get_sequence_color_settings", { sequence_id: cm.sequence_id });
    try {
      const r = await t.call("set_sequence_color_settings", {
        sequence_id: cm.sequence_id,
        working_color_space: "rec. 2100 pq",
        auto_tone_map: !orig.auto_tone_map,
        maximum_bit_depth: !orig.maximum_bit_depth,
        composite_linear_color: !orig.composite_linear_color,
        auto_input_gamut_compression: !orig.auto_input_gamut_compression,
      });
      t.eq(r.previous.working_color_space, orig.working_color_space, "previous reported");
      const g = await t.call("get_sequence_color_settings", { sequence_id: cm.sequence_id });
      t.eq(g.working_color_space, "Rec. 2100 PQ", "working space read back");
      t.eq(g.auto_tone_map, !orig.auto_tone_map, "tone map read back");
      t.eq(g.maximum_bit_depth, !orig.maximum_bit_depth, "bit depth read back");
      t.eq(g.composite_linear_color, !orig.composite_linear_color, "linear read back");
      t.eq(g.auto_input_gamut_compression, !orig.auto_input_gamut_compression, "gamut compression read back");
      await t.fails("set_sequence_color_settings", { sequence_id: cm.sequence_id, working_color_space: "Nope 709" }, "BAD_ARGS");
    } finally {
      await t.call("set_sequence_color_settings", {
        sequence_id: cm.sequence_id,
        working_color_space: orig.working_color_space,
        auto_tone_map: orig.auto_tone_map,
        maximum_bit_depth: orig.maximum_bit_depth,
        composite_linear_color: orig.composite_linear_color,
        auto_input_gamut_compression: orig.auto_input_gamut_compression,
      });
    }
    const back = await t.call("get_sequence_color_settings", { sequence_id: cm.sequence_id });
    t.eq(back.working_color_space, orig.working_color_space, "restored");
    t.eq(back.auto_tone_map, orig.auto_tone_map, "tone map restored");
  });

  await t.tool("get_clip_media_color_space", async () => {
    const r = await t.call("get_clip_media_color_space", { item_id: t.items.video_a });
    t.eq(r.color_space, "Rec. 709", "detected Rec. 709");
    t.eq(r.override_color_space, null, "no override");
    t.ok(r.override_choices.includes("Sony S-Log3/S-Gamut3.Cine"), "choices listed");
    const c = await t.call("get_clip_media_color_space", { ...at(cm, 0), include_choices: false });
    t.eq(c.item_id, t.items.video_a, "resolved through the clip");
    t.ok(c.override_choices === undefined, "choices omitted");
    await t.fails("get_clip_media_color_space", {}, "BAD_ARGS");
  });

  await t.tool("set_clip_media_color_space_override", async () => {
    const id = t.items.video_c;
    try {
      const r = await t.call("set_clip_media_color_space_override", { item_id: id, color_space: "sony s-log3/s-gamut3.cine" });
      t.eq(r.color_space, "Sony S-Log3/S-Gamut3.Cine", "override applied");
      const g = await t.call("get_clip_media_color_space", { item_id: id, include_choices: false });
      t.eq(g.override_color_space, "Sony S-Log3/S-Gamut3.Cine", "override read back");
      t.eq(g.original_color_space, "Rec. 709", "detected space unchanged");
      await t.fails("set_clip_media_color_space_override", { item_id: id, color_space: "Not A Space" }, "BAD_ARGS");
    } finally {
      await t.call("set_clip_media_color_space_override", { item_id: id, clear: true });
    }
    const g2 = await t.call("get_clip_media_color_space", { item_id: id, include_choices: false });
    t.eq(g2.override_color_space, null, "override cleared");
    t.eq(g2.color_space, "Rec. 709", "back to the detected space");
  });

  await t.tool("get_project_color_settings", async () => {
    const r = await t.call("get_project_color_settings");
    t.ok(r.supported_lut_interpolation_methods.includes(r.lut_interpolation_method), "current LUT method is supported");
    t.ok(r.supported_graphics_white_luminances.includes(r.graphics_white_luminance), "current white luminance is supported");
  });

  await t.tool("set_project_color_settings", async () => {
    const orig = await t.call("get_project_color_settings");
    const lut = orig.supported_lut_interpolation_methods.find((m) => m !== orig.lut_interpolation_method);
    const wl = orig.supported_graphics_white_luminances.find((v) => v !== orig.graphics_white_luminance);
    try {
      const r = await t.call("set_project_color_settings", { lut_interpolation_method: lut, graphics_white_luminance: wl });
      t.eq(r.previous.lut_interpolation_method, orig.lut_interpolation_method, "previous reported");
      const g = await t.call("get_project_color_settings");
      t.eq(g.lut_interpolation_method, lut, "LUT method read back");
      t.eq(g.graphics_white_luminance, wl, "white luminance read back");
      await t.fails("set_project_color_settings", { graphics_white_luminance: 12345 }, "BAD_ARGS");
    } finally {
      await t.call("set_project_color_settings", { lut_interpolation_method: orig.lut_interpolation_method, graphics_white_luminance: orig.graphics_white_luminance });
    }
    const back = await t.call("get_project_color_settings");
    t.eq(back.lut_interpolation_method, orig.lut_interpolation_method, "LUT method restored");
    t.eq(back.graphics_white_luminance, orig.graphics_white_luminance, "white luminance restored");
  });
}
