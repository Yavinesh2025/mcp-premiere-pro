// Live spec for group "graphics": Motion Graphics Templates, text through templates, captions, SRT files.
import fs from "node:fs";

export default async function (t) {
  // ---- template files ---------------------------------------------------------------------------
  let basicTitle = null;
  let aeOverlay = null;

  await t.tool("find_mogrt_files", async () => {
    const r = await t.call("find_mogrt_files", { query: "basic title" });
    const searched = r.folders_searched.map((f) => `${f.path} (${f.exists ? "exists" : "missing"})`).join("; ");
    t.ok(r.folders_searched.length >= 2, "searches the bundled and the user folders");
    const hit = r.files.find((f) => f.name === "Basic Title" && /Premiere Pro/i.test(f.file_path));
    t.ok(hit, `finds Premiere's bundled Basic Title.mogrt (searched ${searched})`);
    t.ok(fs.existsSync(hit.file_path), "returned path exists");
    basicTitle = hit.file_path;
    const ae = await t.call("find_mogrt_files", { query: "sports graphic overlay", details: true });
    const overlay = ae.files.find((f) => /Premiere Pro/i.test(f.file_path) && f.author_app === "aefx");
    t.ok(overlay && overlay.controls.some((c) => c.type === "text" && c.name === "Title"), `finds the bundled [AE] Sports Graphic Overlay with details (searched ${searched})`);
    aeOverlay = overlay.file_path;
    const none = await t.call("find_mogrt_files", { folders: [t.dir] });
    t.eq(none.total, 0, "an empty folder has no templates");
  });

  await t.tool("inspect_mogrt_file", async () => {
    t.ok(basicTitle, "needs a template from find_mogrt_files");
    const r = await t.call("inspect_mogrt_file", { file_path: basicTitle });
    t.eq(r.name, "Basic Title", "template title");
    t.eq(r.author_app, "ppro", "made in Premiere");
    t.ok(r.duration > 4 && r.duration < 6, `duration ${r.duration}`);
    t.eq([r.width, r.height], [1920, 1080], "frame size");
    t.ok(r.controls.some((c) => c.type === "text" && c.default_value === "Your Title Here"), "lists the text control with its default");
    await t.fails("inspect_mogrt_file", { file_path: t.media.captions }, "BAD_ARGS");
  });

  // ---- templates on the timeline ----------------------------------------------------------------
  const seq = await t.sequence("mogrt");
  const S = { sequence_id: seq.sequence_id };
  let aeClip = null;
  let ppClip = null;

  await t.tool("import_mogrt", async () => {
    t.ok(aeOverlay && basicTitle, "needs templates");
    const r = await t.call("import_mogrt", { ...S, file_path: aeOverlay, time: 1, video_track_index: 1, duration: 3 });
    t.ok(r.is_mogrt === true && r.kind === "after_effects" && r.editable === true, "After Effects template, editable");
    t.eq(r.clip.track_index, 1, "on V2");
    t.near(r.clip.start, 1, 0.05, "start");
    t.near(r.clip.duration, 3, 0.05, "duration");
    t.ok(r.parameters.some((p) => p.type === "text" && p.name === "Title" && p.value === "Live"), "Title field with its default text");
    aeClip = r.clip.clip_id;
    const p = await t.call("import_mogrt", { ...S, file_path: basicTitle, time: 8 });
    t.ok(p.kind === "premiere" && p.editable === false, "Basic Title is a Premiere graphic");
    t.near(p.clip.start, 8, 0.05, "start");
    t.ok(p.clip.duration > 4, "template's own length");
    ppClip = p.clip.clip_id;
    const back = await t.call("list_mogrt_clips", { ...S, track_index: 1 });
    t.eq(back.clips.map((c) => c.clip.clip_id), [aeClip, ppClip], "both clips are on V2");
    await t.fails("import_mogrt", { ...S, file_path: t.media.captions }, "BAD_ARGS");
  });

  await t.tool("list_mogrt_parameters", async () => {
    const r = await t.call("list_mogrt_parameters", { ...S, clip_id: aeClip });
    t.ok(r.editable && r.count > 0 && r.parameters.length === r.count, "lists parameters");
    const title = r.parameters.find((p) => p.name === "Title");
    t.ok(title.type === "text" && title.value === "Live" && typeof title.font === "string", "text field with font");
    const color = r.parameters.find((p) => p.name === "Main Color");
    t.ok(color.type === "color" && /^#[0-9a-f]{6}$/.test(color.value), `colour as hex (${color.value})`);
    t.eq(r.parameters.find((p) => p.name === "Align Bottom").type, "boolean", "checkbox");
    const pp = await t.call("list_mogrt_parameters", { ...S, clip_id: ppClip });
    t.ok(pp.editable === false && pp.text_layers.length === 1 && pp.text_layers[0].name === "Your Title Here", "Premiere graphic: text layer name");
    await t.fails("list_mogrt_parameters", { ...S, track_type: "video", track_index: 0, clip_index: 0 }, "BAD_ARGS");
  });

  await t.tool("set_mogrt_text", async () => {
    const r = await t.call("set_mogrt_text", { ...S, clip_id: aeClip, text: "Hello MCP" });
    t.eq(r.text, "Hello MCP", "text read back");
    t.eq(r.previous_text, "Live", "previous text");
    t.eq(r.name, "Title", "first text field");
    const two = await t.call("set_mogrt_text", { ...S, clip_id: aeClip, param_name: "title", text: "Line one\nLine two" });
    t.eq(two.text, "Line one\nLine two", "line break kept");
    const list = await t.call("list_mogrt_parameters", { ...S, clip_id: aeClip });
    const title = list.parameters.find((p) => p.name === "Title");
    t.eq(title.value, "Line one\nLine two", "field shows the new text");
    await t.fails("set_mogrt_text", { ...S, clip_id: ppClip, text: "x" }, "UNSUPPORTED");
    await t.fails("set_mogrt_text", { ...S, clip_id: aeClip, param_name: "Main Color", text: "x" }, "BAD_ARGS");
  });

  await t.tool("set_mogrt_parameter", async () => {
    const txt = await t.call("set_mogrt_parameter", { ...S, clip_id: aeClip, param_name: "Title", value: "Via parameter" });
    t.eq(txt.after.value, "Via parameter", "text field set by name");
    const col = await t.call("set_mogrt_parameter", { ...S, clip_id: aeClip, param_name: "Main Color", value: "#ff8000" });
    t.eq(col.after.value, "#ff8000", "colour read back");
    t.ok(col.before.value !== col.after.value, "colour changed");
    const list = await t.call("list_mogrt_parameters", { ...S, clip_id: aeClip });
    const align = list.parameters.find((p) => p.name === "Align Bottom");
    const flip = await t.call("set_mogrt_parameter", { ...S, clip_id: aeClip, param_index: align.index, value: !align.value });
    t.eq(flip.after.value, !align.value, "checkbox read back");
    await t.fails("set_mogrt_parameter", { ...S, clip_id: aeClip, param_name: "No Such Param", value: 1 }, "NOT_FOUND");
    await t.fails("set_mogrt_parameter", { ...S, clip_id: aeClip, param_name: "Align Bottom", value: 3 }, "BAD_ARGS");
  });

  let titleClip = null;
  await t.tool("add_text_title", async () => {
    const before = await t.host("execute_extendscript", { script: `return $._pmcp.seq({ sequence_id: ${JSON.stringify(seq.sequence_id)} }).videoTracks.numTracks;`, as_function: true });
    const r = await t.call("add_text_title", { ...S, text: "Chapter One", subtitle: "The start", time: 5, duration: 2.5, video_track_index: before.result, position: [0.5, 0.8] });
    t.eq(r.text, "Chapter One", "text set");
    t.eq(r.subtitle, "The start", "subtitle set");
    t.eq(r.clip.track_index, before.result, "on a new top track");
    t.eq(r.tracks_added, 1, "one track added");
    t.near(r.clip.start, 5, 0.05, "start");
    t.near(r.clip.duration, 2.5, 0.05, "duration");
    t.ok(Array.isArray(r.position) && Math.abs(r.position[0] - 0.5) < 0.01 && Math.abs(r.position[1] - 0.8) < 0.01, `position read back ${JSON.stringify(r.position)}`);
    titleClip = r.clip;
    const back = await t.call("is_mogrt_clip", { ...S, clip_id: r.clip.clip_id });
    t.eq(back.texts.map((x) => x.text).slice(0, 2), ["Chapter One", "The start"], "texts read back from the timeline");
    await t.fails("add_text_title", { ...S, text: "x", time: 20, template_path: basicTitle }, "UNSUPPORTED");
    const unchanged = await t.call("list_mogrt_clips", { ...S, track_index: 1 });
    t.eq(unchanged.count, 2, "nothing placed for a Premiere-made template");
  });

  await t.tool("is_mogrt_clip", async () => {
    const yes = await t.call("is_mogrt_clip", { ...S, clip_id: aeClip });
    t.ok(yes.is_mogrt === true && yes.kind === "after_effects" && yes.text === "Via parameter", "After Effects template clip and its text");
    const pp = await t.call("is_mogrt_clip", { ...S, clip_id: ppClip });
    t.ok(pp.is_mogrt === true && pp.kind === "premiere" && pp.text === "Your Title Here", "Premiere graphic and its layer name");
    const no = await t.call("is_mogrt_clip", { ...S, track_type: "video", track_index: 0, clip_index: 0 });
    t.ok(no.is_mogrt === false && no.kind === null && no.text === null, "footage is not a template");
  });

  await t.tool("list_mogrt_clips", async () => {
    const r = await t.call("list_mogrt_clips", S);
    t.eq(r.count, 3, "three template clips");
    t.ok(r.clips.some((c) => c.clip.clip_id === titleClip.clip_id && c.text === "Chapter One"), "title text listed");
    t.ok(r.clips.some((c) => c.clip.clip_id === aeClip && c.text === "Via parameter"), "overlay text listed");
    t.ok(r.clips.some((c) => c.clip.clip_id === ppClip && c.kind === "premiere"), "Premiere graphic listed");
    const one = await t.call("list_mogrt_clips", { ...S, track_index: titleClip.track_index });
    t.eq(one.count, 1, "track filter");
  });

  await t.tool("replace_mogrt_text", async () => {
    const dry = await t.call("replace_mogrt_text", { ...S, find: "chapter", replace: "Part", dry_run: true });
    t.eq(dry.replaced, 1, "dry run finds one");
    t.eq(dry.premiere_graphics_skipped, 1, "Premiere graphic skipped");
    const still = await t.call("is_mogrt_clip", { ...S, clip_id: titleClip.clip_id });
    t.eq(still.text, "Chapter One", "dry run changes nothing");
    const r = await t.call("replace_mogrt_text", { ...S, find: "Chapter", replace: "Part", case_sensitive: true });
    t.eq(r.replaced, 1, "one replaced");
    t.eq(r.changes[0].after, "Part One", "after text");
    const back = await t.call("is_mogrt_clip", { ...S, clip_id: titleClip.clip_id });
    t.eq(back.text, "Part One", "read back");
    const none = await t.call("replace_mogrt_text", { ...S, find: "part", replace: "X", case_sensitive: true });
    t.eq(none.replaced, 0, "case-sensitive match finds nothing");
  });

  // ---- SRT files ----------------------------------------------------------------------------------
  const srt = t.out("graphics_written.srt");
  const segments = [
    { start: 0.5, end: 2, text: "Héllo thère" },
    { start: 2.5, end: 4.5, text: "Second line\nwith a break" },
    { start: 5, end: 5.3, text: "This one is far too fast for anybody to read" },
  ];

  await t.tool("write_srt_file", async () => {
    const r = await t.call("write_srt_file", { file_path: srt, segments });
    t.eq(r.count, 3, "count");
    t.ok(fs.existsSync(srt) && fs.readFileSync(srt, "utf8").includes("00:00:02,500 --> 00:00:04,500\r\nSecond line\r\nwith a break"), "file content");
    t.eq(r.readability_warnings, 1, "warns about the fast caption");
    await t.fails("write_srt_file", { file_path: srt, segments }, "FILE_EXISTS");
    await t.fails("write_srt_file", { file_path: t.out("bad.srt"), segments: [{ start: 2, end: 3, text: "a" }, { start: 1, end: 2, text: "b" }] }, "BAD_ARGS");
    t.ok(!fs.existsSync(t.out("bad.srt")), "nothing written for invalid segments");
  });

  await t.tool("parse_srt_file", async () => {
    const r = await t.call("parse_srt_file", { file_path: srt });
    t.eq(r.count, 3, "count");
    t.eq(r.segments[1], { start: 2.5, end: 4.5, text: "Second line\nwith a break" }, "segment round-trips");
    const fixture = await t.call("parse_srt_file", { file_path: t.media.captions });
    t.eq(fixture.segments.map((s) => s.text), ["First caption line", "Second caption line", "Third caption line"], "fixture texts");
    t.eq(fixture.duration, 5.5, "duration");
    await t.fails("parse_srt_file", { file_path: t.out("missing.srt") }, "FILE_NOT_FOUND");
  });

  await t.tool("shift_srt_file", async () => {
    const out = t.out("graphics_shifted.srt");
    const r = await t.call("shift_srt_file", { file_path: srt, offset: -1, output_path: out });
    t.eq(r.count, 3, "kept all");
    t.eq(r.clamped, 1, "first caption clamped");
    const back = await t.call("parse_srt_file", { file_path: out });
    t.eq(back.segments[0].start, 0, "clamped to 0");
    t.eq(back.segments[1].start, 1.5, "shifted start");
    t.eq(back.segments[2].end, 4.3, "shifted end");
    await t.fails("shift_srt_file", { file_path: srt, offset: 1 }, "FILE_EXISTS");
    await t.fails("shift_srt_file", { file_path: srt, offset: -1, output_path: t.out("strict.srt"), strict: true }, "BAD_ARGS");
  });

  await t.tool("check_caption_readability", async () => {
    const r = await t.call("check_caption_readability", { file_path: srt, only_problems: true });
    t.eq(r.total, 3, "total");
    t.eq(r.captions.length, 1, "only the problem caption");
    t.ok(r.captions[0].index === 2 && r.captions[0].warnings.some((w) => w.issue === "too_fast"), "fast caption flagged");
    const clean = await t.call("check_caption_readability", { segments: [{ start: 0, end: 2, text: "Fine" }] });
    t.eq(clean.with_warnings, 0, "clean caption");
    const strict = await t.call("check_caption_readability", { segments: [{ start: 0, end: 2, text: "Fine" }], max_cps: 1 });
    t.eq(strict.counts.too_fast, 1, "custom limit applied");
  });

  // ---- captions in Premiere -------------------------------------------------------------------------
  const capSeq = await t.sequence("captions");
  const C = { sequence_id: capSeq.sequence_id };
  const fixtureCaptions = [
    { start: 0.5, end: 2, text: "First caption line" },
    { start: 2.5, end: 4, text: "Second caption line" },
    { start: 4.5, end: 5.5, text: "Third caption line" },
  ];

  await t.tool("import_captions_file", async () => {
    const r = await t.call("import_captions_file", { ...C, file_path: t.media.captions, start: 0 });
    t.ok(r.item && r.item.item_id && r.item.name === "captions.srt", "caption item imported");
    t.ok(r.caption_track_created === true && r.format === "subtitle" && r.caption_tracks === 1, "one caption track");
    t.eq(r.track.captions, fixtureCaptions, "captions read back from the sequence");
    await t.fails("import_captions_file", { ...C, file_path: t.out("missing.srt") }, "FILE_NOT_FOUND");
  });

  await t.tool("create_caption_track", async () => {
    const r = await t.call("create_caption_track", { ...C, item_name: "captions.srt", start: 2, format: "cea708" });
    t.ok(r.caption_track_created === true && r.format === "cea708" && r.start === 2, "caption track created");
    t.eq(r.caption_tracks, 2, "two caption tracks now");
    t.eq(r.track.captions.map((c) => c.start), [2.5, 4.5, 6.5], "offset by start");
    await t.fails("create_caption_track", { ...C, item_id: t.items.video_a }, "BAD_ARGS");
  });

  await t.tool("list_caption_tracks", async () => {
    const r = await t.call("list_caption_tracks", C);
    t.eq(r.caption_tracks, 2, "two tracks");
    t.ok(
      r.tracks.every((tr) => tr.count === 3 && tr.captions.map((c) => c.text).join("|") === "First caption line|Second caption line|Third caption line"),
      `texts of both tracks: ${JSON.stringify(r.tracks)}`,
    );
    // Multi-line and non-ASCII text survive the round trip through Premiere.
    const own = await t.sequence("captions2");
    await t.call("import_captions_file", { sequence_id: own.sequence_id, file_path: srt });
    const back = await t.call("list_caption_tracks", { sequence_id: own.sequence_id, track_index: 0 });
    t.eq(back.tracks[0].captions.map((c) => c.text), segments.map((s) => s.text), "multi-line and accented text read back");
    t.eq(back.tracks[0].captions.map((c) => [c.start, c.end]), segments.map((s) => [s.start, s.end]), "times read back");
    const empty = await t.call("list_caption_tracks", { sequence_id: seq.sequence_id });
    t.eq(empty.caption_tracks, 0, "a sequence without captions");
    await t.fails("list_caption_tracks", { ...C, track_index: 5 }, "NOT_FOUND");
  });

  await t.tool("srt_from_markers", async () => {
    const mseq = await t.sequence("markers");
    await t.host("execute_extendscript", {
      script: `var s = $._pmcp.seq({ sequence_id: ${JSON.stringify(mseq.sequence_id)} });
        var m1 = s.markers.createMarker(1); m1.name = "Intro";
        var m2 = s.markers.createMarker(3); m2.name = ""; m2.comments = "From comment"; m2.end = 5;
        var m3 = s.markers.createMarker(8); m3.name = "Outro";
        var m4 = s.markers.createMarker(10); m4.name = "";
        return s.markers.numMarkers;`,
      as_function: true,
    });
    const file = t.out("graphics_markers.srt");
    const r = await t.call("srt_from_markers", { sequence_id: mseq.sequence_id, file_path: file, default_duration: 4 });
    t.eq(r.count, 3, "three captions");
    t.eq(r.segments, [
      { start: 1, end: 3, text: "Intro" },
      { start: 3, end: 5, text: "From comment" },
      { start: 8, end: 12, text: "Outro" },
    ], "segments");
    t.eq(r.skipped.length, 1, "empty marker skipped");
    const back = await t.call("parse_srt_file", { file_path: file });
    t.eq(back.segments.map((s) => s.text), ["Intro", "From comment", "Outro"], "file readable");
    await t.fails("srt_from_markers", { sequence_id: mseq.sequence_id, file_path: file }, "FILE_EXISTS");
  });
}
