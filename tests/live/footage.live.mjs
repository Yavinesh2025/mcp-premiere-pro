// Live spec for group "footage": media properties of ONE project item.
//
// XMP edits reach the media file on disk, and interpretation / proxy / offline changes stick to
// the project item, so this spec works on its own copies of the test media (in the run's output
// folder, imported into its own bin) and never alters the shared fixtures.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DISMISS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "dismiss-dialog.ps1");

export default async function (t) {
  const J = JSON.stringify;
  const fwd = (p) => p.replace(/\\/g, "/");
  const same = (a, b) => fwd(String(a || "")).toLowerCase() === fwd(String(b || "")).toLowerCase();
  const NS_DM = "http://ns.adobe.com/xmp/1.0/DynamicMedia/";
  const NS_CUSTOM = "http://example.com/pmcp-live/1.0/";

  // ---- private fixtures ------------------------------------------------------------------
  const clipPath = t.out("footage_clip.mp4"); // 1280x720, 30 fps, 6 s, with audio
  const proxyPath = t.out("footage_proxy.mp4");
  const stillPath = t.out("footage_still.png");
  fs.copyFileSync(t.media.video_a, clipPath);
  fs.copyFileSync(t.media.video_b, proxyPath);
  fs.copyFileSync(t.media.still_b, stillPath);

  const run = async (script) => (await t.host("execute_extendscript", { script, as_function: true, enable_qe: true })).result;
  const ids = await run(
    `var P = $._pmcp; var root = app.project.rootItem; var bin = root.createBin("footage_spec"); var o = {}; var i, c;
     if (!bin) { bin = P.item({ item_name: "footage_spec" }); }
     app.project.importFiles([${J(fwd(clipPath))}, ${J(fwd(stillPath))}], true, bin, false);
     o.bin = String(bin.nodeId);
     for (i = 0; i < bin.children.numItems; i++) { c = bin.children[i];
       if (c.name === "footage_clip.mp4") { o.clip = String(c.nodeId); }
       if (c.name === "footage_still.png") { o.still = String(c.nodeId); } }
     return o;`,
  );
  t.ok(ids && ids.clip && ids.still, "private fixtures imported");
  const clip = { item_id: ids.clip };
  const still = { item_id: ids.still };

  // Files Premiere cannot use. They must be refused without Premiere opening a modal dialog.
  const notMedia = t.out("footage_not_media.txt"); // wrong extension: stopped by the server
  const brokenMp4 = t.out("footage_broken.mp4"); // right signature, garbage body: rejected by Premiere, silently
  const brokenCube = t.out("footage_broken.cube");
  fs.writeFileSync(notMedia, "not media");
  fs.writeFileSync(brokenMp4, Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(4000, 0x5a)]));
  fs.writeFileSync(brokenCube, "this is not a LUT");

  // Safety net for the blocks that hand files to Premiere: if a modal dialog appears anyway, close
  // it (a modal dialog blocks every script call on the shared Premiere) and fail the block.
  const guarded = async (fn) => {
    const seen = [];
    const pending = [];
    const poll = () => {
      const p = new Promise((resolve) => {
        execFile("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", DISMISS, "-Close", "-Json"], { encoding: "utf8" }, (err, out) => {
          try {
            for (const d of JSON.parse(String(out || "[]").trim() || "[]")) seen.push(d.title || "dialog");
          } catch {}
          resolve();
        });
      });
      pending.push(p);
      return p;
    };
    const timer = process.platform === "win32" ? setInterval(poll, 3000) : null;
    try {
      await fn();
    } finally {
      if (timer) clearInterval(timer);
    }
    if (timer) {
      await Promise.all(pending); // a poll that closed a dialog may still be reporting
      await poll(); // and nothing may be left open
    }
    t.ok(seen.length === 0, "a modal dialog opened in Premiere: " + seen.join(", "));
  };

  // ---- overview --------------------------------------------------------------------------
  await t.tool("get_item_media_info", async () => {
    const r = await t.call("get_item_media_info", clip);
    t.eq(r.kind, "clip", "kind");
    t.ok(same(r.media_path, clipPath), "media path");
    t.near(r.fps, 30, 0.01, "fps");
    t.near(r.source_fps, 30, 0.01, "source fps");
    t.near(r.duration, 6, 0.05, "duration");
    t.near(r.video_out_point, 6, 0.05, "video out");
    t.ok(/1280 x 720/.test(r.video_info), "video info");
    t.eq([r.is_sequence, r.is_multicam, r.is_merged, r.is_adjustment_layer, r.is_offline, r.has_proxy], [false, false, false, false, false, false], "flags");
    t.ok(r.can_proxy === true && r.can_relink === true, "capabilities");
    t.ok(r.label >= 0 && r.label <= 15 && typeof r.label_name === "string", "label");
    const byPath = await t.call("get_item_media_info", { item_path: "footage_spec/footage_clip.mp4" });
    t.eq(byPath.item_id, ids.clip, "resolved by path");
    const seq = await t.sequence("info", [ids.clip]);
    const s = await t.call("get_item_media_info", { item_id: seq.item_id });
    t.ok(s.is_sequence === true && s.kind === "sequence" && s.can_proxy === false, "sequence item flagged");
    const b = await t.call("get_item_media_info", { item_id: ids.bin });
    t.ok(b.is_bin === true && b.children === 2, "bin reported as a bin");
    await t.fails("get_item_media_info", { item_id: "nope" }, "NOT_FOUND");
  });

  // ---- in / out (before the interpretation tests: frame-rate changes rescale the points) -----
  await t.tool("get_item_in_out", async () => {
    const r = await t.call("get_item_in_out", clip);
    t.near(r.video.in_point, 0, 0.01, "video in");
    t.near(r.video.out_point, 6, 0.05, "video out");
    t.near(r.audio.out_point, 6, 0.05, "audio out");
    t.near(r.video.duration, 6, 0.05, "duration");
    await t.fails("get_item_in_out", { item_id: ids.bin }, "BAD_ARGS");
  });

  await t.tool("set_item_in_out", async () => {
    const r = await t.call("set_item_in_out", { ...clip, in_point: 1, out_point: 4 });
    t.near(r.video.in_point, 1, 0.02, "video in");
    t.near(r.video.out_point, 4, 0.02, "video out");
    t.near(r.audio.in_point, 1, 0.02, "audio in");
    t.near(r.audio.out_point, 4, 0.02, "audio out");
    const v = await t.call("set_item_in_out", { ...clip, in_point: 2, media_type: "video" });
    t.near(v.video.in_point, 2, 0.02, "video in only");
    t.near(v.audio.in_point, 1, 0.02, "audio in untouched");
    const au = await t.call("set_item_in_out", { ...clip, out_point: 3.5, media_type: "audio" });
    t.near(au.audio.out_point, 3.5, 0.02, "audio out only");
    t.near(au.video.out_point, 4, 0.02, "video out untouched");
    const g = await t.call("get_item_in_out", clip);
    t.eq([g.video.in_point, g.video.out_point, g.audio.in_point, g.audio.out_point], [2, 4, 1, 3.5], "read back");
    await t.fails("set_item_in_out", { ...clip, in_point: 3, out_point: 2 }, "BAD_ARGS");
    await t.fails("set_item_in_out", clip, "BAD_ARGS");
  });

  await t.tool("clear_item_in_out", async () => {
    const part = await t.call("clear_item_in_out", { ...clip, clear_out: false, media_type: "video" });
    t.near(part.video.in_point, 0, 0.01, "video in cleared");
    t.near(part.video.out_point, 4, 0.02, "video out kept");
    t.near(part.audio.in_point, 1, 0.02, "audio in kept");
    const r = await t.call("clear_item_in_out", clip);
    t.eq([r.cleared_in, r.cleared_out], [true, true], "both cleared");
    const g = await t.call("get_item_in_out", clip);
    t.near(g.video.in_point, 0, 0.01, "in cleared");
    t.near(g.video.out_point, 6, 0.05, "out cleared");
    t.near(g.audio.in_point, 0, 0.01, "audio in cleared");
    t.near(g.audio.out_point, 6, 0.05, "audio out cleared");
  });

  // ---- interpretation --------------------------------------------------------------------
  await t.tool("get_footage_interpretation", async () => {
    const r = await t.call("get_footage_interpretation", clip);
    t.near(r.frame_rate, 30, 0.01, "frame rate");
    t.near(r.pixel_aspect_ratio, 1, 0.001, "par");
    t.eq([r.field_type, r.field_type_code, r.alpha_usage, r.invert_alpha, r.remove_pulldown, r.has_input_lut], ["default", -1, "none", false, false, false], "defaults");
    const s = await t.call("get_footage_interpretation", still);
    t.ok(s.ignore_alpha === false, "a PNG keeps its alpha channel");
    await t.fails("get_footage_interpretation", { item_id: ids.bin }, "BAD_ARGS");
  });

  await t.tool("set_footage_interpretation", async () => {
    const r = await t.call("set_footage_interpretation", { ...clip, frame_rate: 24, field_type: "upper_first", alpha_usage: "straight", invert_alpha: true });
    t.near(r.interpretation.frame_rate, 24, 0.01, "returned frame rate");
    const g = await t.call("get_footage_interpretation", clip);
    t.near(g.frame_rate, 24, 0.01, "frame rate");
    t.eq([g.field_type, g.field_type_code, g.alpha_usage, g.alpha_usage_code, g.invert_alpha], ["upper_first", 1, "straight", 1, true], "read back");
    t.near((await t.call("get_item_media_info", clip)).duration, 7.5, 0.05, "6 s at 30 fps lasts 7.5 s at 24 fps");
    const back = await t.call("set_footage_interpretation", { ...clip, frame_rate: 30, field_type: "default", alpha_usage: "none", invert_alpha: false });
    t.eq([back.interpretation.frame_rate, back.interpretation.field_type, back.interpretation.alpha_usage, back.interpretation.invert_alpha], [30, "default", "none", false], "restored");
    t.near((await t.call("get_item_in_out", clip)).audio.out_point, 6, 0.05, "audio length is back too");
    // On the still (no audio): pixel aspect ratio, pulldown and alpha flags.
    const s = await t.call("set_footage_interpretation", { ...still, pixel_aspect_ratio: 2, ignore_alpha: true, remove_pulldown: true, field_type: "lower_first", alpha_usage: "premultiplied" });
    const sg = await t.call("get_footage_interpretation", still);
    t.near(sg.pixel_aspect_ratio, 2, 0.01, "still par");
    t.eq([sg.ignore_alpha, sg.remove_pulldown, sg.field_type, sg.alpha_usage], [true, true, "lower_first", "premultiplied"], "still flags");
    t.eq(s.interpretation.pixel_aspect_ratio, sg.pixel_aspect_ratio, "returned state equals the state read back");
    await t.call("set_footage_interpretation", { ...still, pixel_aspect_ratio: 1, ignore_alpha: false, remove_pulldown: false, field_type: "default", alpha_usage: "none" });
    await t.fails("set_footage_interpretation", clip, "BAD_ARGS");
  });

  await t.tool("set_item_frame_rate_override", async () => {
    const r = await t.call("set_item_frame_rate_override", { ...clip, frame_rate: 25 });
    t.eq([r.frame_rate_before, r.frame_rate], [30, 25], "fps before/after");
    t.near(r.video_out_point, 7.2, 0.05, "duration follows the rate");
    t.near((await t.call("get_footage_interpretation", clip)).frame_rate, 25, 0.01, "read back");
    t.near((await t.call("get_item_media_info", clip)).fps, 25, 0.01, "media info agrees");
    const back = await t.call("set_item_frame_rate_override", { ...clip, frame_rate: r.source_fps });
    t.near(back.frame_rate, 30, 0.01, "restored from source_fps");
    t.near(back.video_out_point, 6, 0.05, "duration restored");
  });

  await t.tool("set_item_pixel_aspect_ratio", async () => {
    const r = await t.call("set_item_pixel_aspect_ratio", { ...clip, numerator: 4, denominator: 3 });
    t.near(r.pixel_aspect_ratio_before, 1, 0.001, "par before");
    t.near(r.pixel_aspect_ratio, 1.3333, 0.01, "par");
    t.near((await t.call("get_footage_interpretation", clip)).pixel_aspect_ratio, 1.3333, 0.01, "read back");
    await t.call("set_item_pixel_aspect_ratio", { ...clip, numerator: 1, denominator: 1 });
    t.near((await t.call("get_footage_interpretation", clip)).pixel_aspect_ratio, 1, 0.001, "restored");
  });

  // ---- colour labels -----------------------------------------------------------------------
  await t.tool("list_color_labels", async () => {
    const r = await t.call("list_color_labels");
    t.eq(r.count, 16, "16 labels");
    t.eq([r.labels[0].label, r.labels[0].default_name, r.labels[15].label, r.labels[15].default_name], [0, "Violet", 15, "Yellow"], "first and last");
    t.ok(r.labels.every((l) => typeof l.name === "string" && l.name.length > 0), "every label has a name");
  });

  let labels = [];
  await t.tool("get_item_color_label", async () => {
    labels = (await t.call("list_color_labels")).labels;
    const r = await t.call("get_item_color_label", clip);
    t.ok(r.label >= 0 && r.label <= 15, "label index");
    t.eq((await t.call("get_item_metadata", clip)).fields.Label, labels[r.label].name, "matches the Project panel's Label column");
  });

  await t.tool("set_item_color_label", async () => {
    const r = await t.call("set_item_color_label", { ...clip, label: 5 });
    t.eq([r.label, r.label_name], [5, "Forest"], "label set");
    t.eq((await t.call("get_item_color_label", clip)).label, 5, "read back");
    t.eq((await t.call("get_item_metadata", clip)).fields.Label, labels[5].name, "Project panel shows it");
    const b = await t.call("set_item_color_label", { item_id: ids.bin, label: 9 });
    t.eq(b.label, 9, "bins take labels too");
  });

  await t.tool("set_items_color_label", async () => {
    const r = await t.call("set_items_color_label", { item_ids: [ids.clip, ids.still, "bogus"], label: 7 });
    t.eq([r.label, r.label_name, r.changed.length, r.failed.length], [7, "Mango", 2, 1], "two changed, one failed");
    t.eq(r.failed[0].item_id, "bogus", "the unknown id is reported");
    t.eq((await t.call("get_item_color_label", clip)).label, 7, "clip read back");
    t.eq((await t.call("get_item_color_label", still)).label, 7, "still read back");
  });

  // ---- start time / scale ------------------------------------------------------------------
  await t.tool("get_item_start_time", async () => {
    const r = await t.call("get_item_start_time", clip);
    t.near(r.start_time, 0, 0.001, "start");
    t.eq(r.start_ticks, "0", "ticks");
  });

  await t.tool("set_item_start_time", async () => {
    const r = await t.call("set_item_start_time", { ...clip, start_time: 3600 });
    t.near(r.start_time_before, 0, 0.001, "before");
    t.near(r.start_time, 3600, 0.01, "start set");
    const g = await t.call("get_item_start_time", clip);
    t.near(g.start_time, 3600, 0.01, "read back");
    t.eq(g.start_ticks, String(3600 * 254016000000), "ticks");
    await t.call("set_item_start_time", { ...clip, start_time: 0 });
    t.near((await t.call("get_item_media_info", clip)).start_time, 0, 0.01, "restored");
  });

  await t.tool("set_item_scale_to_frame_size", async () => {
    // The project item has no readable flag; the instances placed on a timeline do (QE DOM).
    const flags = async (label) => {
      const seq = await t.sequence(label, ["video_c", ids.clip]); // 1920x1080 sequence, then the 1280x720 clip
      return run(
        `var P = $._pmcp; var qs = P.qeSeq(P.seq({ sequence_id: ${J(seq.sequence_id)} })); var tr = qs.getVideoTrackAt(0); var o = {}; var i, it;
         for (i = 0; i < tr.numItems; i++) { it = tr.getItemAt(i); if (String(it.type) !== "Empty") { o[String(it.name)] = !!it.scaleToFrameSize; } }
         return o;`,
      );
    };
    const before = await flags("scale_before");
    t.eq(before["footage_clip.mp4"], false, "not scaled before");
    const r = await t.call("set_item_scale_to_frame_size", clip);
    t.ok(r.scale_to_frame_size === true, "reported on");
    const after = await flags("scale_after");
    t.eq(after["footage_clip.mp4"], true, "new timeline instances are scaled to frame size");
    t.eq(after["video_c.mp4"], false, "other items are untouched");
  });

  // ---- proxies ---------------------------------------------------------------------------
  await t.tool("get_proxy_info", async () => {
    const r = await t.call("get_proxy_info", clip);
    t.eq([r.can_proxy, r.has_proxy, r.proxy_path], [true, false, null], "no proxy yet");
    t.ok(same(r.media_path, clipPath) && typeof r.proxies_enabled === "boolean", "media path and app switch");
    t.ok((await t.call("get_proxy_info", still)).can_proxy === false, "a still cannot take a proxy");
  });

  await t.tool("attach_proxy", () =>
    guarded(async () => {
      await t.fails("attach_proxy", { ...clip, proxy_path: t.out("missing_proxy.mp4") }, "FILE_NOT_FOUND");
      await t.fails("attach_proxy", { ...clip, proxy_path: notMedia }, "BAD_ARGS");
      await t.fails("attach_proxy", { ...clip, proxy_path: brokenMp4 }, "FAILED");
      t.eq((await t.call("get_proxy_info", clip)).has_proxy, false, "refused files attach nothing");
      const r = await t.call("attach_proxy", { ...clip, proxy_path: proxyPath });
      t.ok(r.attached === true && r.has_proxy === true && same(r.proxy_path, proxyPath), "attached");
      const g = await t.call("get_proxy_info", clip);
      t.ok(g.has_proxy === true && same(g.proxy_path, proxyPath) && same(g.media_path, clipPath), "read back");
      t.ok((await t.call("get_item_media_info", clip)).has_proxy === true, "media info agrees");
      await t.fails("attach_proxy", { ...still, proxy_path: proxyPath }, "UNSUPPORTED");
      await t.fails("attach_proxy", { ...clip, proxy_path: stillPath }, "BAD_ARGS"); // stills are not proxies
    }),
  );

  await t.tool("detach_proxy", async () => {
    const r = await t.call("detach_proxy", clip);
    t.ok(r.detached === true && r.has_proxy === false && same(r.proxy_path_before, proxyPath), "detached");
    t.eq((await t.call("get_proxy_info", clip)).has_proxy, false, "read back");
    t.ok(fs.existsSync(proxyPath), "the proxy file is still on disk");
    await t.fails("detach_proxy", clip, "FAILED");
  });

  // ---- offline state (on the private still; the group has no relink tool, see the host file) ----
  await t.tool("set_item_offline", async () => {
    const r = await t.call("set_item_offline", still);
    t.eq([r.offline, r.was_offline], [true, false], "offline");
    t.ok((await t.call("get_item_media_info", still)).is_offline === true, "read back");
    t.ok(fs.existsSync(stillPath), "the media file is still on disk");
    t.ok(/^Offline/.test((await t.call("get_item_metadata", still)).fields.Status), "Project panel shows Offline");
    const again = await t.call("set_item_offline", still);
    t.eq([again.offline, again.was_offline], [true, true], "calling it twice is harmless");
  });

  // ---- project-panel metadata ------------------------------------------------------------------
  await t.tool("get_item_metadata", async () => {
    const r = await t.call("get_item_metadata", clip);
    t.eq(r.fields.Name, "footage_clip.mp4", "Name column");
    t.eq(r.field_ids.Name, "Column.Intrinsic.Name", "column id");
    t.near(Number(r.fields["Media Duration"]) / 254016000000, 6, 0.05, "Media Duration is in ticks");
    t.ok(r.fields.Description === undefined, "empty columns are left out");
    const all = await t.call("get_item_metadata", { ...clip, include_empty: true });
    t.ok(all.field_count > r.field_count && all.fields.Description === "", "include_empty adds the empty ones");
  });

  await t.tool("set_item_metadata_field", async () => {
    const r = await t.call("set_item_metadata_field", { ...clip, field: "Description", value: "pmcp description" });
    t.eq([r.field_id, r.value], ["Column.PropertyText.Description", "pmcp description"], "by column name");
    const byId = await t.call("set_item_metadata_field", { ...clip, field: "Column.PropertyText.Scene", value: "sc 7" });
    t.eq(byId.value, "sc 7", "by column id");
    const g = await t.call("get_item_metadata", clip);
    t.eq([g.fields.Description, g.fields.Scene], ["pmcp description", "sc 7"], "Project panel shows both");
    await t.call("set_item_metadata_field", { ...clip, field: "Scene", value: "" });
    t.ok((await t.call("get_item_metadata", clip)).fields.Scene === undefined, "an empty value clears the field");
    await t.fails("set_item_metadata_field", { ...clip, field: "No Such Column", value: "x" }, "NOT_FOUND");
  });

  await t.tool("set_item_logging_fields", async () => {
    const want = { description: "d1", scene: "s1", shot: "sh1", log_note: "n1", tape_name: "t1" };
    const r = await t.call("set_item_logging_fields", { ...clip, ...want });
    t.eq(r.fields, want, "values read back");
    const g = (await t.call("get_item_metadata", clip)).fields;
    t.eq([g.Description, g.Scene, g.Shot, g["Log Note"], g["Tape Name"]], ["d1", "s1", "sh1", "n1", "t1"], "Project panel shows them");
    const one = await t.call("set_item_logging_fields", { ...clip, shot: "sh2" });
    t.eq(one.fields, { shot: "sh2" }, "only the passed field is returned");
    t.eq((await t.call("get_item_metadata", clip)).fields.Scene, "s1", "other fields are untouched");
    await t.fails("set_item_logging_fields", clip, "BAD_ARGS");
  });

  // ---- XMP -----------------------------------------------------------------------------------
  await t.tool("get_item_xmp", async () => {
    const r = await t.call("get_item_xmp", clip);
    t.ok(r.length > 200 && r.xmp.length === r.length && r.truncated === false, "whole packet");
    t.ok(r.xmp.indexOf("x:xmpmeta") >= 0 && r.xmp.indexOf("xmpDM") >= 0, "is XMP");
    const c = await t.call("get_item_xmp", { ...clip, max_length: 200 });
    t.ok(c.truncated === true && c.xmp.length === 200 && c.length === r.length, "cut at max_length");
  });

  await t.tool("set_item_xmp_property", async () => {
    const r = await t.call("set_item_xmp_property", { ...clip, namespace: NS_DM, name: "album", value: "pmcp album" });
    t.eq([r.prefix, r.name, r.value], ["xmpDM", "album", "pmcp album"], "standard namespace");
    const c = await t.call("set_item_xmp_property", { ...clip, namespace: NS_CUSTOM, prefix: "pmcplive", name: "note", value: "hello" });
    t.eq(c.value, "hello", "custom namespace");
    const x = (await t.call("get_item_xmp", { ...clip, max_length: 2000000 })).xmp;
    t.ok(x.indexOf("pmcp album") > 0 && x.indexOf(NS_CUSTOM) > 0, "both are in the raw packet");
  });

  await t.tool("get_item_xmp_property", async () => {
    const r = await t.call("get_item_xmp_property", { ...clip, namespace: NS_DM, name: "album" });
    t.eq([r.exists, r.value], [true, "pmcp album"], "reads the value set before");
    const c = await t.call("get_item_xmp_property", { ...clip, namespace: NS_CUSTOM, name: "note" });
    t.eq([c.exists, c.value], [true, "hello"], "custom namespace");
    const n = await t.call("get_item_xmp_property", { ...clip, namespace: NS_DM, name: "noSuchProperty" });
    t.eq([n.exists, n.value], [false, null], "missing property");
    const u = await t.call("get_item_xmp_property", { ...clip, namespace: "http://example.com/never-registered/", name: "x" });
    t.eq(u.exists, false, "unknown namespace");
  });

  await t.tool("set_item_xmp", async () => {
    const full = await t.call("get_item_xmp", { ...clip, max_length: 2000000 });
    t.ok(full.truncated === false && full.xmp.indexOf("pmcp album") > 0, "packet holds the property");
    const r = await t.call("set_item_xmp", { ...clip, xmp: full.xmp.replace("pmcp album", "pmcp album two") });
    t.ok(r.length >= r.length_before, "packet stored");
    t.eq((await t.call("get_item_xmp_property", { ...clip, namespace: NS_DM, name: "album" })).value, "pmcp album two", "read back");
    await t.fails("set_item_xmp", { ...clip, xmp: "this is definitely not an XMP packet" }, "BAD_ARGS");
    t.eq((await t.call("get_item_xmp_property", { ...clip, namespace: NS_DM, name: "album" })).value, "pmcp album two", "a rejected packet changes nothing");
  });

  // ---- colour --------------------------------------------------------------------------------
  await t.tool("get_item_color_space", async () => {
    const r = await t.call("get_item_color_space", clip);
    t.ok(r.is_color_managed === true && r.color_space.name === "Rec. 709" && r.original_color_space.name === "Rec. 709", "colour space");
    t.eq([r.override_color_space, r.has_input_lut, r.has_embedded_lut], [null, false, false], "no override, no LUTs");
    t.ok(r.override_color_spaces.length > 10 && r.override_color_spaces.indexOf("sRGB") >= 0, "override list");
    const lean = await t.call("get_item_color_space", { ...clip, include_override_list: false });
    t.ok(lean.override_color_spaces === undefined, "list can be left out");
  });

  await t.tool("set_item_color_space_override", async () => {
    const r = await t.call("set_item_color_space_override", { ...clip, color_space: "srgb" });
    t.eq([r.color_space.name, r.override_color_space.name, r.color_space_before.name, r.original_color_space.name], ["sRGB", "sRGB", "Rec. 709", "Rec. 709"], "override applied");
    t.eq((await t.call("get_item_color_space", { ...clip, include_override_list: false })).color_space.name, "sRGB", "read back");
    t.eq((await t.call("get_footage_interpretation", clip)).color_space_override, "sRGB", "interpretation agrees");
    const back = await t.call("set_item_color_space_override", { ...clip, color_space: r.original_color_space.name });
    t.eq(back.color_space.name, "Rec. 709", "restored");
    await t.fails("set_item_color_space_override", { ...clip, color_space: "No Such Space" }, "NOT_FOUND");
  });

  await t.tool("set_item_input_lut", () => guarded(async () => {
    await t.fails("set_item_input_lut", { ...clip, lut_path: brokenCube }, "FAILED");
    t.eq((await t.call("get_item_color_space", { ...clip, include_override_list: false })).has_input_lut, false, "a rejected LUT changes nothing");
    const r = await t.call("set_item_input_lut", { ...clip, lut_path: t.media.lut });
    t.ok(r.has_input_lut === true && /^[0-9a-f-]{36}$/.test(r.input_lut_id) && r.input_lut_id !== r.input_lut_id_before, "LUT id assigned");
    const g = await t.call("get_item_color_space", { ...clip, include_override_list: false });
    t.eq([g.has_input_lut, g.input_lut_id], [true, r.input_lut_id], "read back");
    t.eq((await t.call("get_footage_interpretation", clip)).input_lut_id, r.input_lut_id, "interpretation agrees");
    await t.fails("set_item_input_lut", { ...clip, lut_path: t.out("missing.cube") }, "FILE_NOT_FOUND");
    await t.fails("set_item_input_lut", { ...clip, lut_path: notMedia }, "BAD_ARGS");
  }));

  await t.tool("clear_item_input_lut", async () => {
    const r = await t.call("clear_item_input_lut", clip);
    t.eq([r.had_input_lut, r.has_input_lut], [true, false], "removed");
    t.eq((await t.call("get_item_color_space", { ...clip, include_override_list: false })).has_input_lut, false, "read back");
    t.eq((await t.call("clear_item_input_lut", clip)).had_input_lut, false, "clearing twice is harmless");
  });

  // ---- source-clip markers ---------------------------------------------------------------------
  await t.tool("add_item_marker", async () => {
    const r = await t.call("add_item_marker", { ...clip, time: 1.5, name: "M1", comment: "c1", duration: 1, color_index: 3, type: "chapter" });
    t.ok(/^[0-9a-f-]{36}$/.test(r.marker_id), "id");
    t.near(r.start, 1.5, 0.02, "start");
    t.near(r.end, 2.5, 0.02, "end");
    t.eq([r.name, r.comment, r.type, r.color_index, r.marker_count], ["M1", "c1", "chapter", 3, 1], "fields");
    const w = await t.call("add_item_marker", { ...clip, time: 4, type: "weblink", url: "https://example.com/x" });
    t.eq([w.type, w.url, w.duration, w.marker_count], ["weblink", "https://example.com/x", 0, 2], "weblink marker");
    await t.fails("add_item_marker", { ...clip, time: 1, type: "weblink" }, "BAD_ARGS");
    await t.fails("add_item_marker", { item_id: ids.bin, time: 1 }, "BAD_ARGS");
  });

  let markers = [];
  await t.tool("list_item_markers", async () => {
    const r = await t.call("list_item_markers", clip);
    t.eq(r.count, 2, "two markers");
    t.eq(r.markers.map((m) => [m.name, m.start, m.type]), [["M1", 1.5, "chapter"], ["", 4, "weblink"]], "in time order");
    markers = r.markers;
    t.eq((await t.call("list_item_markers", still)).count, 0, "another item has none");
  });

  await t.tool("update_item_marker", async () => {
    const id = markers[0].marker_id;
    const r = await t.call("update_item_marker", { ...clip, marker_id: id, time: 4.5, name: "M1b", comment: "c2", color_index: 6, type: "comment" });
    t.near(r.start, 4.5, 0.02, "moved");
    t.near(r.duration, 1, 0.02, "duration kept");
    t.eq([r.marker_id, r.name, r.comment, r.type, r.color_index], [id, "M1b", "c2", "comment", 6], "fields");
    const b = await t.call("update_item_marker", { ...clip, marker_id: id, time: 0.5, duration: 2 });
    t.near(b.start, 0.5, 0.02, "moved back");
    t.near(b.end, 2.5, 0.02, "new duration");
    const d = await t.call("update_item_marker", { ...clip, marker_id: id, duration: 0 });
    t.eq([d.start, d.duration], [0.5, 0], "duration only");
    const l = await t.call("list_item_markers", clip);
    t.eq(l.markers.map((m) => [m.marker_id, m.name, m.start]), [[id, "M1b", 0.5], [markers[1].marker_id, "", 4]], "read back");
    await t.fails("update_item_marker", { ...clip, marker_id: "nope", name: "x" }, "NOT_FOUND");
  });

  await t.tool("delete_item_marker", async () => {
    const r = await t.call("delete_item_marker", { ...clip, marker_id: markers[1].marker_id });
    t.eq([r.deleted, r.marker_count], [true, 1], "one left");
    const l = await t.call("list_item_markers", clip);
    t.eq(l.markers.map((m) => m.marker_id), [markers[0].marker_id], "the other marker survives");
    await t.fails("delete_item_marker", { ...clip, marker_id: markers[1].marker_id }, "NOT_FOUND");
  });

  await t.tool("clear_item_markers", async () => {
    await t.call("add_item_marker", { ...clip, time: 2 });
    await t.call("add_item_marker", { ...clip, time: 3 });
    const r = await t.call("clear_item_markers", clip);
    t.eq([r.deleted, r.marker_count], [3, 0], "three deleted");
    t.eq((await t.call("list_item_markers", clip)).count, 0, "none left");
    t.eq((await t.call("clear_item_markers", clip)).deleted, 0, "clearing an empty clip is harmless");
  });
}
