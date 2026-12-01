// Live spec for group "sequences": create, inspect, configure and export whole sequences.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import zlib from "node:zlib";

export default async function (t) {
  const main = await t.sequence("main"); // video_a (0-6 s) + video_b (6-12 s) on V1, their audio on A1
  const sid = main.sequence_id;

  /** Run ExtendScript in the scratch project for setup/verification. `seq` is the given sequence. */
  const script = async (sequenceId, body) => {
    const r = await t.host("execute_extendscript", {
      script: "var P = $._pmcp; var seq = P.seq({ sequence_id: '" + sequenceId + "' });\n" + body,
      as_function: true,
      enable_qe: true,
    });
    return r.result;
  };
  const ids = async () => (await t.call("list_sequences")).sequences.map((s) => s.sequence_id);

  // ---- finding and switching -------------------------------------------------------------
  await t.tool("list_sequences", async () => {
    const r = await t.call("list_sequences");
    t.eq(r.count, r.sequences.length, "count matches the list");
    const mine = r.sequences.find((s) => s.sequence_id === sid);
    t.ok(mine, "lists the sequence built for this spec");
    t.eq(mine.name, main.name, "name");
    t.near(mine.duration, 12, 0.05, "duration");
    t.eq([mine.width, mine.height, mine.fps], [1280, 720, 30], "frame size and fps");
    t.eq(mine.path, main.name, "bin path of a sequence in the project root");
  });

  await t.tool("find_sequences", async () => {
    const sub = await t.call("find_sequences", { name_pattern: "SEQUENCES_MAIN" });
    t.ok(sub.count === 1 && sub.sequences[0].sequence_id === sid, "case-insensitive substring");
    const re = await t.call("find_sequences", { name_pattern: "^T\\d+_sequences_main$", regex: true });
    t.eq(re.count, 1, "regular expression");
    const exact = await t.call("find_sequences", { name_pattern: main.name, exact: true });
    t.eq(exact.count, 1, "exact name");
    const partialExact = await t.call("find_sequences", { name_pattern: "sequences_main", exact: true });
    t.eq(partialExact.count, 0, "exact does not match a substring");
    const none = await t.call("find_sequences", { name_pattern: "zzz-no-such-sequence" });
    t.eq(none.count, 0, "no match for nonsense");
    await t.fails("find_sequences", { name_pattern: "(", regex: true }, "BAD_ARGS");
  });

  const second = await t.sequence("second", ["video_c"]); // becomes the active sequence

  await t.tool("set_active_sequence", async () => {
    const r = await t.call("set_active_sequence", { sequence_id: sid });
    t.ok(r.is_active === true && r.sequence_id === sid, "reports the sequence as active");
    const active = await script(sid, "return String(app.project.activeSequence.sequenceID);");
    t.eq(active, sid, "Premiere's active sequence changed");
    const byName = await t.call("set_active_sequence", { sequence_name: second.name });
    t.eq(byName.sequence_id, second.sequence_id, "by name");
    await t.fails("set_active_sequence", { sequence_id: "nope" }, "NOT_FOUND");
  });

  await t.tool("get_active_sequence", async () => {
    await t.call("set_active_sequence", { sequence_id: sid });
    const r = await t.call("get_active_sequence");
    t.ok(r.has_active_sequence === true, "has an active sequence");
    t.eq(r.sequence.sequence_id, sid, "it is the one just activated");
    t.ok(typeof r.sequence.player_position === "number", "playhead position reported");
  });

  // ---- creating ----------------------------------------------------------------------------
  // A stock 1080p25 preset, straight from the QE DOM (listing presets is a tool of another group).
  const presetPath = await script(
    sid,
    "var all = qe.getSequencePresets(); var i; for (i = 0; i < all.length; i++) { if (/HD 1080p 25 fps\\.sqpreset$/i.test(String(all[i]))) { return String(all[i]); } } return null;",
  );

  let presetSeq = null;
  await t.tool("create_sequence_from_preset", async () => {
    t.ok(presetPath, "a preset path is known");
    const before = await ids();
    presetSeq = await t.call("create_sequence_from_preset", { name: "Preset sequence", preset_path: presetPath });
    t.eq(presetSeq.name, "Preset sequence", "name");
    t.ok(!before.includes(presetSeq.sequence_id), "a new sequence id");
    t.ok((await ids()).includes(presetSeq.sequence_id), "listed in the project");
    t.eq([presetSeq.width, presetSeq.height, presetSeq.fps], [1920, 1080, 25], "settings come from the 1080p25 preset");
    t.ok(presetSeq.is_active === true, "the new sequence is active");
    await t.fails("create_sequence_from_preset", { name: "Bad", preset_path: "C:/nope/missing.sqpreset" }, "FILE_NOT_FOUND");
    t.eq((await ids()).length, before.length + 1, "a failed call creates nothing");
  });

  await t.tool("create_sequence_from_clips", async () => {
    const bin = await script(sid, "var b = app.project.rootItem.createBin('Sequences spec bin'); return String(b.nodeId);");
    const r = await t.call("create_sequence_from_clips", { name: "From clips", item_ids: [t.items.video_c, t.items.video_a], bin_id: bin });
    t.eq(r.name, "From clips", "name");
    t.eq([r.width, r.height], [1920, 1080], "settings follow the first clip (video_c)");
    t.near(r.duration, 10, 0.05, "4 s + 6 s");
    t.eq(r.path, "Sequences spec bin/From clips", "created in the target bin");
    const st = await t.call("get_sequence_structure", { sequence_id: r.sequence_id, track_type: "video" });
    t.eq(st.tracks[0].clips.map((c) => c.item_id), [t.items.video_c, t.items.video_a], "clips are placed in the order given");
    await t.fails("create_sequence_from_clips", { name: "Bad", item_ids: ["nope"] }, "NOT_FOUND");
  });

  let created = null;
  await t.tool("create_sequence", async () => {
    created = await t.call("create_sequence", { name: "Vertical 23.976", frame_width: 1080, frame_height: 1920, fps: 23.976, audio_sample_rate: 44100 });
    t.eq(created.name, "Vertical 23.976", "name");
    t.eq(created.not_applied, [], "every setting was accepted");
    const s = await t.call("get_sequence_settings", { sequence_id: created.sequence_id });
    t.eq([s.frame_width, s.frame_height], [1080, 1920], "frame size read back");
    t.near(s.fps, 23.976, 0.001, "fps read back");
    t.eq(s.frame_duration_ticks, "10594584000", "23.976 is stored as exactly 24000/1001");
    t.eq(s.pixel_aspect_ratio, "1:1", "square pixels by default");
    t.eq(s.field_type, "progressive", "progressive by default");
    t.eq(s.audio_sample_rate, 44100, "audio sample rate");
    t.eq(s.video_display_format, "23.976_timecode", "display format matched to the frame rate");
    t.eq([s.preview_width, s.preview_height], [1080, 1920], "preview size follows the frame size");
    const st = await t.call("get_sequence_structure", { sequence_id: created.sequence_id });
    t.eq(st.total_clips, 0, "the new sequence is empty");
  });

  let copy = null;
  await t.tool("duplicate_sequence", async () => {
    const before = await ids();
    const r = await t.call("duplicate_sequence", { sequence_id: sid, new_name: "Main duplicate" });
    copy = r.new_sequence;
    t.eq(r.source_sequence_id, sid, "source id");
    t.ok(copy.sequence_id !== sid && !before.includes(copy.sequence_id), "the copy has its own id");
    t.eq(copy.name, "Main duplicate", "new name applied");
    t.near(copy.duration, 12, 0.05, "same duration");
    const st = await t.call("get_sequence_structure", { sequence_id: copy.sequence_id });
    t.eq(st.total_clips, 4, "clips were copied");
    const plain = await t.call("duplicate_sequence", { sequence_id: second.sequence_id });
    t.eq(plain.new_sequence.name, second.name + " Copy", "default name");
    t.eq((await ids()).length, before.length + 2, "two sequences were added");
  });

  await t.tool("rename_sequence", async () => {
    t.ok(copy, "a duplicate exists");
    const r = await t.call("rename_sequence", { sequence_id: copy.sequence_id, new_name: "Renamed duplicate" });
    t.eq(r.name, "Renamed duplicate", "new name");
    t.eq(r.previous_name, "Main duplicate", "previous name");
    const found = await t.call("find_sequences", { name_pattern: "Renamed duplicate", exact: true });
    t.ok(found.count === 1 && found.sequences[0].sequence_id === copy.sequence_id, "found under the new name");
    const itemName = await script(copy.sequence_id, "return seq.projectItem.name;");
    t.eq(itemName, "Renamed duplicate", "the project item was renamed too");
  });

  await t.tool("delete_sequence", async () => {
    t.ok(copy, "a duplicate exists");
    const before = await ids();
    const r = await t.call("delete_sequence", { sequence_id: copy.sequence_id });
    t.ok(r.deleted === true && r.sequence_id === copy.sequence_id, "reports the deletion");
    const after = await ids();
    t.ok(!after.includes(copy.sequence_id) && after.length === before.length - 1, "gone from the project");
    t.eq(r.sequences_left, after.length, "sequences_left");
    await t.fails("delete_sequence", {}, "BAD_ARGS");
    await t.fails("delete_sequence", { sequence_id: copy.sequence_id }, "NOT_FOUND");
  });

  // ---- settings ----------------------------------------------------------------------------
  await t.tool("get_sequence_settings", async () => {
    const s = await t.call("get_sequence_settings", { sequence_id: sid });
    t.eq([s.frame_width, s.frame_height, s.fps], [1280, 720, 30], "frame size and fps of the 720p30 fixture");
    t.eq(s.pixel_aspect_ratio, "1:1", "pixel aspect ratio");
    t.eq(s.field_type, "progressive", "field type");
    t.eq(s.audio_sample_rate, 48000, "audio sample rate in Hz");
    t.eq(s.audio_channel_type, "stereo", "audio channel type");
    t.eq(s.video_display_format, "30_timecode", "video display format name");
    t.eq(s.video_display_format_id, 104, "video display format id");
    t.eq(s.audio_display_format, "audio_samples", "audio display format");
    t.ok(s.preview_width > 0 && s.preview_height > 0 && s.preview_codec.length > 0, "preview size and codec");
    t.ok(typeof s.max_bit_depth === "boolean" && typeof s.max_render_quality === "boolean", "render flags are booleans");
    t.ok(s.working_color_space && s.available_working_color_spaces.includes(s.working_color_space), "working colour space is one of the available ones");
    t.eq([s.start_time, s.start_timecode], [0, "00:00:00:00"], "start time");
  });

  await t.tool("set_sequence_settings", async () => {
    t.ok(presetSeq, "the preset sequence exists");
    const id = presetSeq.sequence_id;
    const r = await t.call("set_sequence_settings", { sequence_id: id, fps: 29.97, frame_width: 1280, frame_height: 720, max_bit_depth: true, max_render_quality: true, audio_sample_rate: 44100, pixel_aspect_ratio: "4:3", field_type: "upper_first" });
    t.eq(r.not_applied, [], "everything was accepted");
    const s = await t.call("get_sequence_settings", { sequence_id: id });
    t.eq([s.frame_width, s.frame_height], [1280, 720], "frame size");
    t.near(s.fps, 29.97, 0.001, "fps");
    t.eq(s.frame_duration_ticks, "8475667200", "29.97 is stored as exactly 30000/1001");
    t.eq([s.max_bit_depth, s.max_render_quality], [true, true], "render flags");
    t.eq(s.audio_sample_rate, 44100, "audio sample rate");
    t.eq(s.pixel_aspect_ratio, "4:3", "pixel aspect ratio");
    t.eq(s.field_type, "upper_first", "field type");
    const other = s.available_working_color_spaces.find((n) => n !== s.working_color_space);
    if (other) {
      const c = await t.call("set_sequence_settings", { sequence_id: id, working_color_space: other });
      t.eq(c.settings.working_color_space, other, "working colour space changed");
    }
    const partial = await t.call("set_sequence_settings", { sequence_id: id, max_bit_depth: false });
    t.eq(partial.applied, ["max_bit_depth"], "a partial update reports only what was asked");
    t.eq([partial.settings.max_bit_depth, partial.settings.max_render_quality, partial.settings.frame_width], [false, true, 1280], "other settings are untouched");
    await t.fails("set_sequence_settings", { sequence_id: id }, "BAD_ARGS");
    await t.fails("set_sequence_settings", { sequence_id: id, working_color_space: "No such space" }, "BAD_ARGS");
  });

  await t.tool("set_sequence_frame_size", async () => {
    t.ok(created, "the created sequence exists");
    const r = await t.call("set_sequence_frame_size", { sequence_id: created.sequence_id, width: 1080, height: 1350 });
    t.eq([r.width, r.height, r.preview_width, r.preview_height], [1080, 1350, 1080, 1350], "result");
    const dom = await script(created.sequence_id, "return [seq.frameSizeHorizontal, seq.frameSizeVertical];");
    t.eq(dom, [1080, 1350], "Sequence.frameSizeHorizontal/Vertical changed");
    const keep = await t.call("set_sequence_frame_size", { sequence_id: created.sequence_id, width: 1920, height: 1080, match_preview_size: false });
    t.eq([keep.width, keep.height, keep.preview_width, keep.preview_height], [1920, 1080, 1080, 1350], "preview size is kept when asked");
  });

  // ---- timecode ----------------------------------------------------------------------------
  const tcSeq = await t.sequence("timecode", ["video_c"]);
  const tid = tcSeq.sequence_id;

  await t.tool("set_sequence_display_format", async () => {
    const r = await t.call("set_sequence_display_format", { sequence_id: tid, video_display_format: "frames", audio_display_format: "milliseconds" });
    t.eq([r.video_display_format, r.video_display_format_id, r.audio_display_format, r.audio_display_format_id], ["frames", 109, "milliseconds", 201], "result");
    const dom = await script(tid, "return [seq.videoDisplayFormat, seq.audioDisplayFormat];");
    t.eq(dom, [109, 201], "Sequence.videoDisplayFormat / audioDisplayFormat changed");
    t.eq(r.example_timecode, "30", "one second reads as 30 frames");
    const back = await t.call("set_sequence_display_format", { sequence_id: tid, video_display_format: "30_timecode" });
    t.eq([back.video_display_format, back.audio_display_format], ["30_timecode", "milliseconds"], "only the video format changed");
    await t.fails("set_sequence_display_format", { sequence_id: tid }, "BAD_ARGS");
  });

  await t.tool("set_sequence_start_time", async () => {
    const r = await t.call("set_sequence_start_time", { sequence_id: tid, start_time: 3600 });
    t.eq([r.start_time, r.start_timecode], [3600, "01:00:00:00"], "one hour");
    const zp = await script(tid, "return seq.zeroPoint;");
    t.eq(zp, "914457600000000", "Sequence.zeroPoint in ticks");
    const byTc = await t.call("set_sequence_start_time", { sequence_id: tid, start_timecode: "00:10:00:00" });
    t.eq([byTc.start_time, byTc.start_timecode], [600, "00:10:00:00"], "from a timecode string");
    const s = await t.call("get_sequence_settings", { sequence_id: tid });
    t.eq(s.start_time, 600, "reported by get_sequence_settings");
    await t.fails("set_sequence_start_time", { sequence_id: tid }, "BAD_ARGS");
  });

  await t.tool("sequence_time_to_timecode", async () => {
    await t.call("set_sequence_start_time", { sequence_id: tid, start_time: 3600 });
    const r = await t.call("sequence_time_to_timecode", { sequence_id: tid, time: 1.5 });
    t.eq(r.timecode, "01:00:01:15", "ruler timecode includes the start time");
    t.eq(r.frame, 45, "frame number");
    const rel = await t.call("sequence_time_to_timecode", { sequence_id: tid, time: 1.5, include_start_time: false });
    t.eq(rel.timecode, "00:00:01:15", "without the start time");
    const snapped = await t.call("sequence_time_to_timecode", { sequence_id: tid, time: 1.51 });
    t.eq([snapped.timecode, snapped.snapped_time], ["01:00:01:15", 1.5], "snaps to the nearest frame");
  });

  await t.tool("sequence_timecode_to_time", async () => {
    const r = await t.call("sequence_timecode_to_time", { sequence_id: tid, timecode: "01:00:01:15" });
    t.near(r.time, 1.5, 0.0001, "ruler timecode back to seconds");
    t.eq(r.frame, 45, "frame number");
    const rel = await t.call("sequence_timecode_to_time", { sequence_id: tid, timecode: "00:00:01:15", includes_start_time: false });
    t.near(rel.time, 1.5, 0.0001, "relative timecode");
    await t.fails("sequence_timecode_to_time", { sequence_id: tid, timecode: "00:59:59:29" }, "BAD_ARGS"); // before the start
    await t.fails("sequence_timecode_to_time", { sequence_id: tid, timecode: "01:00:01:30" }, "BAD_ARGS"); // frame 30 does not exist at 30 fps
    await t.fails("sequence_timecode_to_time", { sequence_id: tid, timecode: "soon" }, "BAD_ARGS");
    // Round trip through Premiere's own formatter in every flavour of display format.
    await t.call("set_sequence_start_time", { sequence_id: tid, start_time: 0 });
    for (const fmt of ["24_timecode", "29.97_drop_timecode", "59.94_drop_timecode", "50_timecode", "frames", "feet_frames_16mm", "feet_frames_35mm", "30_timecode"]) {
      await t.call("set_sequence_display_format", { sequence_id: tid, video_display_format: fmt });
      for (const time of [0, 59.9, 725.5, 3725.5]) {
        const tc = await t.call("sequence_time_to_timecode", { sequence_id: tid, time });
        const back = await t.call("sequence_timecode_to_time", { sequence_id: tid, timecode: tc.timecode });
        t.near(back.time, tc.snapped_time, 0.0005, `${fmt}: ${tc.timecode} -> seconds`);
        t.eq(back.normalized_timecode, tc.timecode, `${fmt}: Premiere formats the result back to the same string`);
      }
    }
  });

  // ---- reading the timeline ------------------------------------------------------------------
  await t.tool("get_sequence_structure", async () => {
    const r = await t.call("get_sequence_structure", { sequence_id: sid });
    t.eq([r.sequence_id, r.total_clips, r.returned_clips, r.truncated], [sid, 4, 4, false], "totals");
    const v1 = r.tracks.find((x) => x.track_type === "video" && x.track_index === 0);
    const a1 = r.tracks.find((x) => x.track_type === "audio" && x.track_index === 0);
    t.eq(v1.clips.map((c) => c.clip_id), main.video[0].map((c) => c.clip_id), "V1 clip ids match the fixture");
    t.eq(v1.clips.map((c) => [c.start, c.end]), [[0, 6], [6, 12]], "V1 clip times");
    t.eq(a1.clips.map((c) => c.clip_id), main.audio[0].map((c) => c.clip_id), "A1 clip ids match the fixture");
    t.eq(v1.clips[0].item_id, t.items.video_a, "source item id");
    t.ok(typeof v1.name === "string" && v1.locked === false && v1.clip_count === 2, "track fields");
    t.eq(r.tracks.length, r.video_tracks + r.audio_tracks, "every track is listed");
    const audio = await t.call("get_sequence_structure", { sequence_id: sid, track_type: "audio" });
    t.ok(audio.tracks.length === audio.audio_tracks && audio.tracks.every((x) => x.track_type === "audio"), "audio only");
    t.eq(audio.total_clips, 2, "audio clip total");
    const capped = await t.call("get_sequence_structure", { sequence_id: sid, max_clips: 1, include_empty_tracks: false });
    t.eq([capped.total_clips, capped.returned_clips, capped.truncated], [4, 1, true], "max_clips caps the result and says so");
    t.eq(capped.tracks.length, 2, "empty tracks left out");
    await t.fails("get_sequence_structure", { sequence_id: "nope" }, "NOT_FOUND");
  });

  // A sequence with holes: V1 = video_a (disabled), gap 6-12, video_c 12-16; A1 = gap 0-6, video_b audio 6-12.
  const holes = await t.sequence("holes", ["video_a", "video_b", "video_c"]);
  const hid = holes.sequence_id;
  await script(hid, "seq.videoTracks[0].clips[1].remove(false, false); seq.audioTracks[0].clips[0].remove(false, false); seq.videoTracks[0].clips[0].disabled = true; return true;");

  await t.tool("get_sequence_summary", async () => {
    const r = await t.call("get_sequence_summary", { sequence_id: hid });
    t.near(r.duration, 16, 0.05, "duration");
    t.eq(r.duration_timecode, "00:00:16:00", "duration as timecode");
    t.eq([r.total_clips, r.video_clips, r.audio_clips], [3, 2, 1], "clip counts");
    t.eq([r.gaps, r.gap_duration], [2, 12], "two gaps of 6 s");
    t.eq(r.disabled_clips, 1, "one disabled clip");
    t.eq(r.distinct_source_items, 3, "three source items");
    t.eq([...r.source_item_ids].sort(), [t.items.video_a, t.items.video_b, t.items.video_c].sort(), "source item ids");
    const v1 = r.tracks.find((x) => x.track_type === "video" && x.track_index === 0);
    t.eq([v1.clips, v1.gaps, v1.disabled_clips], [2, 1, 1], "per-track numbers for V1");
    t.eq([r.in_point_set, r.out_point_set], [false, false], "no in/out points yet");
    const full = await t.call("get_sequence_summary", { sequence_id: sid });
    t.eq([full.total_clips, full.gaps, full.disabled_clips, full.distinct_source_items], [4, 0, 0, 2], "the gapless fixture");
  });

  await t.tool("find_sequence_gaps", async () => {
    const r = await t.call("find_sequence_gaps", { sequence_id: hid });
    t.eq(r.count, 2, "two gaps");
    const v = r.gaps.find((g) => g.track_type === "video");
    const a = r.gaps.find((g) => g.track_type === "audio");
    t.eq([v.track_index, v.start, v.end, v.duration, v.after_clip_index, v.before_clip_index], [0, 6, 12, 6, 0, 1], "gap between two clips on V1");
    t.eq([a.track_index, a.start, a.end, a.after_clip_index, a.before_clip_index], [0, 0, 6, null, 0], "leading gap on A1");
    t.eq(r.total_gap_duration, 12, "total");
    const noLead = await t.call("find_sequence_gaps", { sequence_id: hid, include_leading: false });
    t.eq(noLead.gaps.map((g) => g.track_type), ["video"], "leading gaps can be left out");
    const long = await t.call("find_sequence_gaps", { sequence_id: hid, min_duration: 7 });
    t.eq(long.count, 0, "min_duration filters shorter gaps");
    const videoOnly = await t.call("find_sequence_gaps", { sequence_id: hid, track_type: "video" });
    t.eq(videoOnly.count, 1, "track_type filter");
    const none = await t.call("find_sequence_gaps", { sequence_id: sid });
    t.eq(none.count, 0, "no gaps in the back-to-back fixture");
  });

  // ---- in/out points -------------------------------------------------------------------------
  await t.tool("get_sequence_in_out", async () => {
    const r = await t.call("get_sequence_in_out", { sequence_id: sid });
    t.eq([r.in_set, r.out_set, r.in_point, r.out_point], [false, false, null, null], "nothing set on a fresh sequence");
    t.eq([r.effective_in, r.effective_out], [0, 12], "effective range is the whole sequence");
  });

  await t.tool("set_sequence_in_out", async () => {
    const r = await t.call("set_sequence_in_out", { sequence_id: sid, in_point: 2, out_point: 5 });
    t.eq([r.in_set, r.out_set, r.in_point, r.out_point, r.duration], [true, true, 2, 5, 3], "result");
    const dom = await script(sid, "return [Number(seq.getInPoint()), Number(seq.getOutPoint())];");
    t.eq(dom, [2, 5], "Sequence.getInPoint/getOutPoint");
    const onlyIn = await t.call("set_sequence_in_out", { sequence_id: sid, in_point: 3.01 });
    t.eq([onlyIn.in_point, onlyIn.out_point], [3, 5], "only the in point moves, snapped to a frame");
    const read = await t.call("get_sequence_in_out", { sequence_id: sid });
    t.eq([read.in_point, read.out_point], [3, 5], "get_sequence_in_out agrees");
    await t.fails("set_sequence_in_out", { sequence_id: sid, out_point: 1 }, "BAD_ARGS");
    await t.fails("set_sequence_in_out", { sequence_id: sid }, "BAD_ARGS");
  });

  await t.tool("clear_sequence_in_out", async () => {
    await t.call("set_sequence_in_out", { sequence_id: sid, in_point: 2, out_point: 5 });
    const one = await t.call("clear_sequence_in_out", { sequence_id: sid, which: "in" });
    t.eq([one.in_set, one.out_set, one.out_point], [false, true, 5], "only the in point cleared");
    const both = await t.call("clear_sequence_in_out", { sequence_id: sid });
    t.eq([both.in_set, both.out_set], [false, false], "both cleared");
    const dom = await script(sid, "return [Number(seq.getInPoint()), Number(seq.getOutPoint())];");
    t.ok(dom[0] < 0 && dom[1] < 0, "Premiere reports no in/out point");
  });

  // ---- work area -----------------------------------------------------------------------------
  await t.tool("get_work_area", async () => {
    // Whether the bar is on for a new sequence follows the last state used in the app, so set it.
    await script(sid, "seq.setWorkAreaEnabled(false); return true;");
    const off = await t.call("get_work_area", { sequence_id: sid });
    t.eq(off.enabled, false, "reports the bar as off");
    t.eq([off.in_point, off.out_point, off.duration], [0, 12, 12], "it spans the sequence by default");
    await script(sid, "seq.setWorkAreaEnabled(true); return true;");
    const on = await t.call("get_work_area", { sequence_id: sid });
    t.eq(on.enabled, true, "reports the bar as on");
  });

  await t.tool("set_work_area_enabled", async () => {
    const on = await t.call("set_work_area_enabled", { sequence_id: sid, enabled: true });
    t.eq(on.enabled, true, "enabled");
    t.eq(await script(sid, "return seq.isWorkAreaEnabled();"), true, "Sequence.isWorkAreaEnabled");
    const off = await t.call("set_work_area_enabled", { sequence_id: sid, enabled: false });
    t.eq(off.enabled, false, "disabled");
    t.eq(await script(sid, "return seq.isWorkAreaEnabled();"), false, "Sequence.isWorkAreaEnabled");
  });

  // ---- derived sequences ---------------------------------------------------------------------
  await t.tool("create_subsequence", async () => {
    const before = await ids();
    const r = await t.call("create_subsequence", { sequence_id: sid, in_point: 2, out_point: 5, new_name: "Main sub" });
    t.eq([r.in_point, r.out_point], [2, 5], "range used");
    t.ok(!before.includes(r.new_sequence.sequence_id), "a new sequence");
    t.eq(r.new_sequence.name, "Main sub", "new name");
    t.near(r.new_sequence.duration, 3, 0.05, "the subsequence is as long as the range");
    const st = await t.call("get_sequence_structure", { sequence_id: r.new_sequence.sequence_id, track_type: "video" });
    t.eq(st.tracks[0].clips.map((c) => [c.start, c.end, c.in_point, c.out_point]), [[0, 3, 2, 5]], "it holds the 2-5 s part of video_a");
    t.near((await t.call("get_sequence_summary", { sequence_id: sid })).duration, 12, 0.05, "the source is unchanged");
    await t.call("clear_sequence_in_out", { sequence_id: sid });
    await t.fails("create_subsequence", { sequence_id: sid }, "BAD_ARGS");
  });

  await t.tool("auto_reframe_sequence", async () => {
    const before = await ids();
    const r = await t.call("auto_reframe_sequence", { sequence_id: second.sequence_id, numerator: 1, denominator: 1, new_name: "Square reframe" });
    t.ok(!before.includes(r.new_sequence.sequence_id), "a new sequence");
    t.eq(r.new_sequence.name, "Square reframe", "name");
    t.eq(r.new_sequence.width, r.new_sequence.height, "1:1 frame");
    t.near(r.new_sequence.duration, 4, 0.05, "same duration as the source");
    const src = (await t.call("list_sequences")).sequences.find((s) => s.sequence_id === second.sequence_id);
    t.eq([src.width, src.height], [1920, 1080], "the source keeps its frame size");
  });

  // ---- export of the whole sequence ----------------------------------------------------------
  await t.tool("export_sequence_fcp_xml", async () => {
    const out = t.out("sequences_main.xml");
    const r = await t.call("export_sequence_fcp_xml", { sequence_id: sid, output_path: out });
    t.ok(fs.existsSync(out) && fs.statSync(out).size > 500, "the XML file exists and is not empty");
    t.eq(r.size_bytes, fs.statSync(out).size, "size reported");
    const xml = fs.readFileSync(out, "utf8");
    t.ok(xml.includes("<xmeml") && xml.includes(main.name) && xml.includes("video_a.mp4"), "it is FCP XML of this sequence");
    await t.fails("export_sequence_fcp_xml", { sequence_id: sid, output_path: out }, "BAD_ARGS"); // exists, no overwrite
    await t.call("export_sequence_fcp_xml", { sequence_id: sid, output_path: out, overwrite: true });
    t.ok(fs.statSync(out).size > 500, "overwritten");
  });

  await t.tool("export_sequence_as_project", async () => {
    const out = t.out("sequences_main_only.prproj");
    const r = await t.call("export_sequence_as_project", { sequence_id: sid, output_path: out });
    t.ok(fs.existsSync(out) && fs.statSync(out).size > 1000, "the project file exists and is not empty");
    t.eq(r.size_bytes, fs.statSync(out).size, "size reported");
    t.eq((await t.host("get_app_info")).active_project.path, t.project_path, "the scratch project is still the active project");
  });

  // ---- render status -------------------------------------------------------------------------
  await t.tool("get_sequence_render_status", async () => {
    await t.call("set_active_sequence", { sequence_id: second.sequence_id });
    const r = await t.call("get_sequence_render_status", { sequence_id: sid });
    t.ok(Array.isArray(r.green) && Array.isArray(r.yellow) && Array.isArray(r.red), "three lists of ranges");
    const all = [...r.green, ...r.yellow, ...r.red];
    t.ok(all.every((x) => x.end > x.start && x.start >= 0 && x.end <= 12), "every range lies inside the sequence");
    t.eq(r.green_duration + r.yellow_duration + r.red_duration, 12, "the bars cover the 12 s of clips");
    t.eq([r.green_duration, r.fully_rendered], [0, false], "nothing has been rendered");
    t.ok(typeof r.analysis_done === "boolean" && typeof r.background_effects_incomplete === "boolean", "analysis flags");
    t.eq((await t.call("get_active_sequence")).sequence.sequence_id, second.sequence_id, "the previously active sequence is active again");
  });

  await t.tool("close_sequence", async () => {
    await t.call("set_active_sequence", { sequence_id: second.sequence_id });
    const r = await t.call("close_sequence", { sequence_id: tid });
    t.eq([r.closed, r.still_in_project], [true, true], "closed, not deleted");
    t.ok(r.active_sequence_id !== tid, "another sequence (or none) is active now");
    const active = await t.call("get_active_sequence");
    t.ok(!active.has_active_sequence || active.sequence.sequence_id !== tid, "Premiere's active sequence is not the closed one");
    t.ok((await ids()).includes(tid), "the sequence is still in the project");
    const reopened = await t.call("set_active_sequence", { sequence_id: tid });
    t.eq(reopened.is_active, true, "it can be opened again");
  });

  // ---- preview files -------------------------------------------------------------------------
  await t.tool("render_sequence_previews", async () => {
    const r = await t.call("render_sequence_previews", { sequence_id: sid });
    t.eq([r.green_duration_before, r.green_duration_after, r.fully_rendered], [0, 12, true], "the whole sequence is rendered");
    const status = await t.call("get_sequence_render_status", { sequence_id: sid });
    t.eq([status.green_duration, status.yellow_duration, status.red_duration], [12, 0, 0], "the render bar is green");
  });

  await t.tool("delete_sequence_previews", async () => {
    const part = await t.call("delete_sequence_previews", { sequence_id: sid, start: 0, end: 6 });
    t.eq([part.start, part.end, part.deleted_duration, part.green_duration_after], [0, 6, 6, 6], "the first clip's previews are gone, the second clip's stay");
    const all = await t.call("delete_sequence_previews", { sequence_id: sid });
    t.eq([all.start, all.end, all.deleted_duration, all.green_duration_after], [0, 12, 6, 0], "the rest is gone");
    t.eq((await t.call("get_sequence_render_status", { sequence_id: sid })).green_duration, 0, "the render bar has no green left");
    await t.fails("delete_sequence_previews", { sequence_id: sid, start: 5, end: 2 }, "BAD_ARGS");
  });

  // ---- custom properties ---------------------------------------------------------------------
  await t.tool("attach_sequence_custom_property", async () => {
    const r = await t.call("attach_sequence_custom_property", { sequence_id: sid, property_id: "pmcp.spec.note", value: "hello 123" });
    t.eq([r.attached, r.property_id, r.value], [true, "pmcp.spec.note", "hello 123"], "result");
    // The scripting API cannot read it back; it is stored in the project file with the sequence.
    const out = t.out("sequences_custom_property.prproj");
    await t.call("export_sequence_as_project", { sequence_id: sid, output_path: out });
    const xml = zlib.gunzipSync(fs.readFileSync(out)).toString("utf8");
    t.ok(xml.includes("<pmcp.spec.note>hello 123</pmcp.spec.note>"), "the property is in the exported project file");
    await t.fails("attach_sequence_custom_property", { sequence_id: sid, property_id: "not valid <", value: "x" });
  });

  // ---- scene edit detection ------------------------------------------------------------------
  // The fixtures have no cuts inside a clip, so build one: three 3 s shots in one file.
  const cutFile = t.out("sequences_scene_cut.mp4");
  let cutError = null;
  try {
    execFileSync(
      "ffmpeg",
      ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=3", "-f", "lavfi", "-i", "smptehdbars=size=640x360:rate=30:duration=3", "-f", "lavfi", "-i", "color=c=red:size=640x360:rate=30:duration=3", "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0", "-c:v", "libx264", "-pix_fmt", "yuv420p", cutFile],
      { stdio: "ignore" },
    );
  } catch (e) {
    cutError = e.message;
  }
  if (cutError || !fs.existsSync(cutFile)) {
    t.skip("detect_scene_edits", "ffmpeg is needed to generate a clip with scene cuts: " + cutError);
  } else {
    await t.tool("detect_scene_edits", async () => {
      const itemId = await script(
        sid,
        "app.project.importFiles(['" + cutFile.split("\\").join("/") + "'], true, app.project.rootItem, false); return String(P.item({ item_name: 'sequences_scene_cut.mp4' }).nodeId);",
      );
      const sc = await t.call("create_sequence_from_clips", { name: "Scene cuts", item_ids: [itemId] });
      const before = await t.call("get_sequence_structure", { sequence_id: sc.sequence_id, track_type: "video" });
      const clipId = before.tracks[0].clips[0].clip_id;
      t.eq(before.total_clips, 1, "one 9 s clip to start with");

      const m = await t.call("detect_scene_edits", { sequence_id: sc.sequence_id, clip_ids: [clipId], operation: "create_markers" });
      t.eq([m.operation, m.analysed_clips.length, m.markers_added, m.cuts_added], ["create_markers", 1, 2, 0], "two cuts found, timeline untouched");
      t.near(m.markers[0].source_time, 3, 0.05, "first cut at 3 s");
      t.near(m.markers[1].source_time, 6, 0.05, "second cut at 6 s");
      t.eq(m.markers[0].item_id, itemId, "markers are on the source item");
      const markerCount = await script(sc.sequence_id, "return seq.videoTracks[0].clips[0].projectItem.getMarkers().numMarkers;");
      t.eq(markerCount, 2, "the source item has two clip markers");

      const c = await t.call("detect_scene_edits", { sequence_id: sc.sequence_id, clip_ids: [clipId], operation: "apply_cuts", sensitivity: "medium" });
      t.eq([c.video_clips_before, c.video_clips_after, c.cuts_added], [1, 3, 2], "the clip was cut in three");
      t.near(c.cut_times[0], 3, 0.05, "cut at 3 s");
      t.near(c.cut_times[1], 6, 0.05, "cut at 6 s");
      const after = await t.call("get_sequence_structure", { sequence_id: sc.sequence_id, track_type: "video" });
      t.eq(after.tracks[0].clips.map((k) => [k.start, k.end]), [[0, 3], [3, 6], [6, 9]], "three clips on the timeline");

      await t.fails("detect_scene_edits", { sequence_id: sc.sequence_id, clip_ids: ["nope"] }, "NOT_FOUND");
    });
  }
}
