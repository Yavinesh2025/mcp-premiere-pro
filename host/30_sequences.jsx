/*
 * mcp-premiere-pro host library - group "sequences": create, inspect, configure and export
 * whole sequences. Tracks, clip editing, markers and media export live in their own groups.
 */
(function () {
  var P = $._pmcp;

  /** getInPoint()/getOutPoint() report -400000 seconds when the point is not set. */
  var UNSET_SECONDS = -400000;

  // base = frames per timecode second, drop = frames dropped per minute (drop-frame timecode).
  var VIDEO_FORMATS = [
    { id: 100, name: "24_timecode", base: 24, drop: 0 },
    { id: 101, name: "25_timecode", base: 25, drop: 0 },
    { id: 102, name: "29.97_drop_timecode", base: 30, drop: 2 },
    { id: 103, name: "29.97_non_drop_timecode", base: 30, drop: 0 },
    { id: 104, name: "30_timecode", base: 30, drop: 0 },
    { id: 105, name: "50_timecode", base: 50, drop: 0 },
    { id: 106, name: "59.94_drop_timecode", base: 60, drop: 4 },
    { id: 107, name: "59.94_non_drop_timecode", base: 60, drop: 0 },
    { id: 108, name: "60_timecode", base: 60, drop: 0 },
    { id: 109, name: "frames", base: 0, drop: 0 },
    { id: 110, name: "23.976_timecode", base: 24, drop: 0 },
    { id: 111, name: "feet_frames_16mm", base: 0, drop: 0, perFoot: 40 },
    { id: 112, name: "feet_frames_35mm", base: 0, drop: 0, perFoot: 16 },
    { id: 113, name: "48_timecode", base: 48, drop: 0 }
  ];
  var AUDIO_FORMATS = [
    { id: 200, name: "audio_samples" },
    { id: 201, name: "milliseconds" }
  ];
  var FIELD_TYPES = ["progressive", "upper_first", "lower_first"];
  var CHANNEL_TYPES = ["mono", "stereo", "5.1", "multichannel", "4_channel", "8_channel"];

  // ---- private helpers -----------------------------------------------------------------
  function formatBy(list, key, value) {
    var i;
    for (i = 0; i < list.length; i++) {
      if (String(list[i][key]) === String(value)) {
        return list[i];
      }
    }
    return null;
  }
  function videoFormat(id) {
    return formatBy(VIDEO_FORMATS, "id", id);
  }
  function formatName(list, id) {
    var f = formatBy(list, "id", id);
    return f ? f.name : "unknown_" + id;
  }
  function formatId(list, name, argName) {
    var f = formatBy(list, "name", name);
    if (!f) {
      P.fail("Unknown " + argName + ' "' + name + '".', "BAD_ARGS");
    }
    return f.id;
  }
  function fieldName(id) {
    var n = Number(id);
    return n >= 0 && n < FIELD_TYPES.length ? FIELD_TYPES[n] : "unknown_" + id;
  }
  function channelName(id) {
    var n = Number(id);
    return n >= 0 && n < CHANNEL_TYPES.length ? CHANNEL_TYPES[n] : "unknown_" + id;
  }
  function timeFromTicks(ticks) {
    var t = new Time();
    t.ticks = String(ticks);
    return t;
  }
  /** Ticks per frame for a frame rate; the NTSC rates are stored exactly (x * 1000 / 1001). */
  function frameTicksForFps(fps) {
    var f = Number(fps);
    var ntsc = [24, 30, 60, 120];
    var i;
    for (i = 0; i < ntsc.length; i++) {
      if (Math.abs(f - (ntsc[i] * 1000) / 1001) < 0.011 && Math.abs(f - ntsc[i]) > 0.001) {
        return Math.round((P.TICKS * 1001) / (ntsc[i] * 1000));
      }
    }
    return Math.round(P.TICKS / f);
  }
  /** The display format Premiere would pick for a frame rate. */
  function defaultFormatForFps(fps) {
    var table = [
      [23.976, 110],
      [24, 100],
      [25, 101],
      [29.97, 102],
      [30, 104],
      [48, 113],
      [50, 105],
      [59.94, 106],
      [60, 108]
    ];
    var i;
    for (i = 0; i < table.length; i++) {
      if (Math.abs(Number(fps) - table[i][0]) < 0.006) {
        return table[i][1];
      }
    }
    return 109;
  }
  function zeroSeconds(seq) {
    return P.ticksToSec(seq.zeroPoint);
  }
  /** Timecode as the timeline ruler shows it (start time included unless told otherwise). */
  function rulerTimecode(seq, sec, withoutStart) {
    var total = Number(sec) + (withoutStart ? 0 : zeroSeconds(seq));
    return P.t(total).getFormatted(seq.getSettings().videoFrameRate, seq.videoDisplayFormat);
  }
  function seqIds() {
    return P.map(P.sequences(), function (s) {
      return String(s.sequenceID);
    });
  }
  /** Sequences that exist now but did not when `beforeIds` was taken. */
  function sequencesAddedSince(beforeIds) {
    return P.filter(P.sequences(), function (s) {
      return P.indexOf(beforeIds, String(s.sequenceID)) < 0;
    });
  }
  function findSeqById(id) {
    var all = P.sequences();
    var i;
    for (i = 0; i < all.length; i++) {
      if (String(all[i].sequenceID) === String(id)) {
        return all[i];
      }
    }
    return null;
  }
  function isActive(seq) {
    var cur = P.project().activeSequence;
    return !!(cur && String(cur.sequenceID) === String(seq.sequenceID));
  }
  /** nodeId -> bin path of every project item, from one walk of the project. */
  function pathIndex() {
    var map = {};
    P.walk(P.project().rootItem, function (it, path) {
      map[String(it.nodeId)] = path;
    });
    return map;
  }
  function describeWithPath(seq, index) {
    var d = P.describeSeq(seq);
    var idx = index || pathIndex();
    d.path = d.item_id !== null && typeof idx[String(d.item_id)] !== "undefined" ? idx[String(d.item_id)] : null;
    return d;
  }
  function moveToBin(seq, a) {
    var bin;
    if (!P.has(a, "bin_id") && !P.has(a, "bin_path") && !P.has(a, "bin_name")) {
      return;
    }
    bin = P.bin(a);
    seq.projectItem.moveBin(bin);
  }
  /** Run fn while `seq` is active, then make the previously active sequence active again. */
  function withActive(seq, fn) {
    var proj = P.project();
    var prev = proj.activeSequence;
    var prevId = prev ? String(prev.sequenceID) : null;
    var result;
    P.activate(seq);
    try {
      result = fn();
    } finally {
      if (prevId && prevId !== String(seq.sequenceID)) {
        prev = findSeqById(prevId);
        if (prev) {
          P.attempt(function () {
            P.activate(prev);
          }, null);
        }
      }
    }
    return result;
  }

  // ---- finding and switching -----------------------------------------------------------
  P.fn.list_sequences = function () {
    var proj = P.project();
    var index = pathIndex();
    var list = P.map(P.sequences(), function (s) {
      return describeWithPath(s, index);
    });
    return {
      count: list.length,
      active_sequence_id: proj.activeSequence ? String(proj.activeSequence.sequenceID) : null,
      sequences: list
    };
  };

  P.fn.find_sequences = function (a) {
    var pattern = String(P.need(a, "name_pattern"));
    var index = pathIndex();
    var re = null;
    var hits;
    if (a.regex) {
      try {
        re = new RegExp(pattern, "i");
      } catch (e) {
        P.fail("name_pattern is not a valid regular expression: " + e.message, "BAD_ARGS");
      }
    }
    hits = P.filter(P.sequences(), function (s) {
      var name = String(s.name);
      if (a.exact) {
        return name === pattern;
      }
      if (re) {
        return re.test(name);
      }
      return P.lower(name).indexOf(P.lower(pattern)) >= 0;
    });
    return {
      count: hits.length,
      sequences: P.map(hits, function (s) {
        return describeWithPath(s, index);
      })
    };
  };

  P.fn.get_active_sequence = function () {
    var proj = P.project();
    var seq = proj.activeSequence;
    var d;
    if (!seq) {
      return { has_active_sequence: false, sequence: null };
    }
    d = describeWithPath(seq);
    d.player_position = P.attempt(function () {
      return P.sec(seq.getPlayerPosition());
    }, null);
    return { has_active_sequence: true, sequence: d };
  };

  P.fn.set_active_sequence = function (a) {
    var seq = P.seq(a);
    P.activate(seq);
    if (!isActive(seq)) {
      P.fail('Premiere Pro did not make "' + seq.name + '" the active sequence.', "FAILED");
    }
    return describeWithPath(seq);
  };

  P.fn.close_sequence = function (a) {
    var seq = P.seq(a);
    var id = String(seq.sequenceID);
    var proj = P.project();
    var qs = P.qeSeq(seq); // brings the tab to the front; QE can tell whether it is open
    var stillOpen, act;
    seq.close();
    stillOpen = P.attempt(function () {
      return !!qs.isOpen();
    }, null);
    act = proj.activeSequence;
    if (stillOpen === true || (stillOpen === null && act && String(act.sequenceID) === id)) {
      P.fail('Premiere Pro did not close "' + seq.name + '".', "FAILED");
    }
    return {
      sequence_id: id,
      name: seq.name,
      closed: true,
      still_in_project: !!findSeqById(id),
      active_sequence_id: act ? String(act.sequenceID) : null,
      active_sequence_name: act ? act.name : null
    };
  };

  // ---- creating ------------------------------------------------------------------------
  /**
   * Create a sequence from a .sqpreset with no dialog and return it.
   * Uses Project.newSequence(name, presetPath): it is missing from the reflection data but exists
   * and returns the Sequence. qe.project.newSequence also creates one, but that sequence never
   * shows up in app.project.sequences, so no other tool could address it.
   */
  function newFromPreset(name, presetPath) {
    var proj = P.project();
    var before = seqIds();
    var added;
    P.requireFile(presetPath);
    if (!/\.sqpreset$/i.test(String(presetPath))) {
      P.fail("preset_path must point to a .sqpreset file.", "BAD_ARGS");
    }
    if (typeof proj.newSequence !== "function") {
      P.fail("This Premiere Pro build cannot create a sequence from a preset without a dialog.", "UNSUPPORTED");
    }
    proj.newSequence(String(name), P.nativePath(presetPath));
    added = sequencesAddedSince(before);
    if (added.length !== 1) {
      P.fail("Premiere Pro did not create a sequence from " + presetPath + ".", "FAILED");
    }
    return added[0];
  }

  P.fn.create_sequence_from_preset = function (a) {
    var name = String(P.need(a, "name"));
    var preset = String(P.need(a, "preset_path"));
    var seq;
    P.project();
    if (P.has(a, "bin_id") || P.has(a, "bin_path") || P.has(a, "bin_name")) {
      P.bin(a); // fail before creating anything if the bin does not exist
    }
    seq = newFromPreset(name, preset);
    moveToBin(seq, a);
    P.activate(seq);
    return describeWithPath(seq);
  };

  P.fn.create_sequence_from_clips = function (a) {
    var proj = P.project();
    var name = String(P.need(a, "name"));
    var ids = P.need(a, "item_ids");
    var bin = P.bin(a);
    var before = seqIds();
    var items = [];
    var i, it, kind, seq, added, out;
    if (!P.isArray(ids) || ids.length === 0) {
      P.fail("item_ids must be a non-empty array of project item ids.", "BAD_ARGS");
    }
    for (i = 0; i < ids.length; i++) {
      it = P.item({ item_id: ids[i] });
      kind = P.itemKind(it);
      if (kind === "bin" || kind === "root") {
        P.fail('"' + it.name + '" is a bin, not a clip.', "BAD_ARGS");
      }
      items.push(it);
    }
    seq = proj.createNewSequenceFromClips(name, items, bin);
    if (!seq || !seq.sequenceID) {
      added = sequencesAddedSince(before);
      if (added.length !== 1) {
        P.fail("Premiere Pro did not create the sequence.", "FAILED");
      }
      seq = added[0];
    }
    out = describeWithPath(seq);
    out.clip_count = 0;
    P.eachClip(seq, function () {
      out.clip_count++;
    });
    return out;
  };

  // ---- settings ------------------------------------------------------------------------
  function readSettings(seq) {
    var s = seq.getSettings();
    var csList = [];
    var i;
    P.attempt(function () {
      for (i = 0; i < s.workingColorSpaceList.length; i++) {
        csList.push(String(s.workingColorSpaceList[i].name));
      }
    }, null);
    return {
      sequence_id: String(seq.sequenceID),
      name: seq.name,
      frame_width: s.videoFrameWidth,
      frame_height: s.videoFrameHeight,
      fps: P.r(P.TICKS / Number(s.videoFrameRate.ticks)),
      frame_duration_ticks: String(s.videoFrameRate.ticks),
      pixel_aspect_ratio: String(s.videoPixelAspectRatio),
      field_type: fieldName(s.videoFieldType),
      field_type_id: s.videoFieldType,
      audio_sample_rate: Math.round(P.TICKS / Number(s.audioSampleRate.ticks)),
      audio_channel_type: channelName(s.audioChannelType),
      audio_channel_type_id: s.audioChannelType,
      audio_channel_count: s.audioChannelCount,
      video_display_format: formatName(VIDEO_FORMATS, s.videoDisplayFormat),
      video_display_format_id: s.videoDisplayFormat,
      audio_display_format: formatName(AUDIO_FORMATS, s.audioDisplayFormat),
      audio_display_format_id: s.audioDisplayFormat,
      preview_width: s.previewFrameWidth,
      preview_height: s.previewFrameHeight,
      preview_codec: String(s.previewCodec),
      preview_file_format: String(s.previewFileFormat),
      max_bit_depth: !!s.maximumBitDepth,
      max_render_quality: !!s.maximumRenderQuality,
      composite_linear_color: !!s.compositeLinearColor,
      auto_tone_map: P.attempt(function () {
        return !!s.autoToneMapEnabled;
      }, null),
      working_color_space: P.attempt(function () {
        return String(s.workingColorSpace.name);
      }, null),
      available_working_color_spaces: csList,
      editing_mode: String(s.editingMode),
      vr_projection: s.vrProjection,
      vr_layout: s.vrLayout,
      vr_horizontal_captured_view: s.vrHorzCapturedView,
      vr_vertical_captured_view: s.vrVertCapturedView,
      start_time: P.r(zeroSeconds(seq)),
      start_timecode: rulerTimecode(seq, 0)
    };
  }

  /**
   * Apply the settings present in `a` and compare with what Premiere reports afterwards.
   * Returns { applied: [names], not_applied: [{setting, requested, actual}], settings }.
   */
  function applySettings(seq, a) {
    var s = seq.getSettings();
    var want = {};
    var keys, i, k, after, applied, notApplied, cs, found, actual, same;
    if (P.has(a, "frame_width")) {
      s.videoFrameWidth = Number(a.frame_width);
      want.frame_width = Number(a.frame_width);
    }
    if (P.has(a, "frame_height")) {
      s.videoFrameHeight = Number(a.frame_height);
      want.frame_height = Number(a.frame_height);
    }
    if (P.has(a, "fps")) {
      s.videoFrameRate = timeFromTicks(frameTicksForFps(a.fps));
      want.fps = P.r(P.TICKS / frameTicksForFps(a.fps));
    }
    if (P.has(a, "pixel_aspect_ratio")) {
      s.videoPixelAspectRatio = String(a.pixel_aspect_ratio);
      want.pixel_aspect_ratio = String(a.pixel_aspect_ratio);
    }
    if (P.has(a, "field_type")) {
      k = P.indexOf(FIELD_TYPES, String(a.field_type));
      if (k < 0) {
        P.fail('field_type must be "progressive", "upper_first" or "lower_first".', "BAD_ARGS");
      }
      s.videoFieldType = k;
      want.field_type = String(a.field_type);
    }
    if (P.has(a, "audio_sample_rate")) {
      s.audioSampleRate = timeFromTicks(Math.round(P.TICKS / Number(a.audio_sample_rate)));
      want.audio_sample_rate = Number(a.audio_sample_rate);
    }
    if (P.has(a, "preview_width")) {
      s.previewFrameWidth = Number(a.preview_width);
      want.preview_width = Number(a.preview_width);
    }
    if (P.has(a, "preview_height")) {
      s.previewFrameHeight = Number(a.preview_height);
      want.preview_height = Number(a.preview_height);
    }
    if (P.has(a, "max_bit_depth")) {
      s.maximumBitDepth = !!a.max_bit_depth;
      want.max_bit_depth = !!a.max_bit_depth;
    }
    if (P.has(a, "max_render_quality")) {
      s.maximumRenderQuality = !!a.max_render_quality;
      want.max_render_quality = !!a.max_render_quality;
    }
    if (P.has(a, "video_display_format")) {
      s.videoDisplayFormat = formatId(VIDEO_FORMATS, a.video_display_format, "video_display_format");
      want.video_display_format = String(a.video_display_format);
    }
    if (P.has(a, "audio_display_format")) {
      s.audioDisplayFormat = formatId(AUDIO_FORMATS, a.audio_display_format, "audio_display_format");
      want.audio_display_format = String(a.audio_display_format);
    }
    if (P.has(a, "working_color_space")) {
      found = null;
      cs = s.workingColorSpaceList;
      for (i = 0; i < cs.length; i++) {
        if (P.lower(cs[i].name) === P.lower(a.working_color_space)) {
          found = cs[i];
        }
      }
      if (!found) {
        P.fail('No working colour space named "' + a.working_color_space + '". See get_sequence_settings.available_working_color_spaces.', "BAD_ARGS");
      }
      s.workingColorSpace = found;
      want.working_color_space = String(found.name);
    }
    keys = P.keys(want);
    if (keys.length === 0) {
      P.fail("Pass at least one setting to change.", "BAD_ARGS");
    }
    seq.setSettings(s);
    after = readSettings(seq);
    applied = [];
    notApplied = [];
    for (i = 0; i < keys.length; i++) {
      k = keys[i];
      actual = after[k];
      if (k === "fps") {
        same = Math.abs(Number(actual) - Number(want[k])) < 0.0005;
      } else {
        same = String(actual) === String(want[k]);
      }
      if (same) {
        applied.push(k);
      } else {
        notApplied.push({ setting: k, requested: want[k], actual: actual });
      }
    }
    return { applied: applied, not_applied: notApplied, settings: after };
  }

  P.fn.get_sequence_settings = function (a) {
    return readSettings(P.seq(a));
  };

  P.fn.set_sequence_settings = function (a) {
    var seq = P.seq(a);
    var r = applySettings(seq, a);
    if (r.applied.length === 0) {
      P.fail("Premiere Pro did not accept any of the requested settings.", "FAILED", r.not_applied);
    }
    return r;
  };

  P.fn.set_sequence_frame_size = function (a) {
    var seq = P.seq(a);
    var w = Number(P.need(a, "width"));
    var h = Number(P.need(a, "height"));
    var req = { frame_width: w, frame_height: h };
    var r;
    if (a.match_preview_size !== false) {
      req.preview_width = w;
      req.preview_height = h;
    }
    r = applySettings(seq, req);
    if (r.settings.frame_width !== w || r.settings.frame_height !== h) {
      P.fail("Premiere Pro kept the frame size at " + r.settings.frame_width + "x" + r.settings.frame_height + ".", "FAILED", r.not_applied);
    }
    return {
      sequence_id: String(seq.sequenceID),
      name: seq.name,
      width: r.settings.frame_width,
      height: r.settings.frame_height,
      preview_width: r.settings.preview_width,
      preview_height: r.settings.preview_height,
      not_applied: r.not_applied
    };
  };

  P.fn.set_sequence_display_format = function (a) {
    var seq = P.seq(a);
    var req = {};
    var r;
    if (!P.has(a, "video_display_format") && !P.has(a, "audio_display_format")) {
      P.fail("Pass video_display_format and/or audio_display_format.", "BAD_ARGS");
    }
    if (P.has(a, "video_display_format")) {
      req.video_display_format = a.video_display_format;
    }
    if (P.has(a, "audio_display_format")) {
      req.audio_display_format = a.audio_display_format;
    }
    r = applySettings(seq, req);
    if (r.not_applied.length) {
      P.fail("Premiere Pro did not accept the display format.", "FAILED", r.not_applied);
    }
    return {
      sequence_id: String(seq.sequenceID),
      name: seq.name,
      video_display_format: r.settings.video_display_format,
      video_display_format_id: r.settings.video_display_format_id,
      audio_display_format: r.settings.audio_display_format,
      audio_display_format_id: r.settings.audio_display_format_id,
      example_timecode: rulerTimecode(seq, 1)
    };
  };

  function defaultPreset() {
    var all = P.qe().getSequencePresets();
    var prefer = [/HD 1080p 25 fps\.sqpreset$/i, /HD 1080p[^\\\/]*\.sqpreset$/i, /DSLR 1080p25\.sqpreset$/i, /1080p[^\\\/]*\.sqpreset$/i];
    var i, j;
    for (j = 0; j < prefer.length; j++) {
      for (i = 0; i < all.length; i++) {
        if (prefer[j].test(String(all[i]))) {
          return String(all[i]);
        }
      }
    }
    if (!all || all.length === 0) {
      P.fail("No sequence presets are installed; pass preset_path.", "FAILED");
    }
    return String(all[0]);
  }

  P.fn.create_sequence = function (a) {
    var name = String(P.need(a, "name"));
    var req = {};
    var keys = ["frame_width", "frame_height", "fps", "pixel_aspect_ratio", "field_type", "audio_sample_rate", "preview_width", "preview_height", "max_bit_depth", "max_render_quality", "video_display_format", "audio_display_format", "working_color_space"];
    var preset, seq, r, i, out;
    P.project();
    P.need(a, "frame_width");
    P.need(a, "frame_height");
    P.need(a, "fps");
    if (P.has(a, "bin_id") || P.has(a, "bin_path") || P.has(a, "bin_name")) {
      P.bin(a);
    }
    for (i = 0; i < keys.length; i++) {
      if (P.has(a, keys[i])) {
        req[keys[i]] = a[keys[i]];
      }
    }
    if (!P.has(req, "pixel_aspect_ratio")) {
      req.pixel_aspect_ratio = "1:1";
    }
    if (!P.has(req, "field_type")) {
      req.field_type = "progressive";
    }
    if (!P.has(req, "preview_width")) {
      req.preview_width = req.frame_width;
    }
    if (!P.has(req, "preview_height")) {
      req.preview_height = req.frame_height;
    }
    if (!P.has(req, "video_display_format")) {
      req.video_display_format = formatName(VIDEO_FORMATS, defaultFormatForFps(req.fps));
    }
    preset = P.has(a, "preset_path") ? String(a.preset_path) : defaultPreset();
    seq = newFromPreset(name, preset);
    r = applySettings(seq, req);
    moveToBin(seq, a);
    P.activate(seq);
    out = describeWithPath(seq);
    out.base_preset = preset;
    out.applied = r.applied;
    out.not_applied = r.not_applied;
    out.settings = r.settings;
    return out;
  };

  // ---- duplicate / delete / rename -----------------------------------------------------
  P.fn.duplicate_sequence = function (a) {
    var seq = P.seq(a);
    var before = seqIds();
    var added, copy;
    seq.clone();
    added = sequencesAddedSince(before);
    if (added.length !== 1) {
      P.fail('Premiere Pro did not duplicate "' + seq.name + '".', "FAILED");
    }
    copy = added[0];
    if (P.has(a, "new_name")) {
      copy.name = String(a.new_name);
    }
    return { source_sequence_id: String(seq.sequenceID), source_name: seq.name, new_sequence: describeWithPath(copy) };
  };

  P.fn.delete_sequence = function (a) {
    var proj = P.project();
    var seq, id, name;
    if (!P.has(a, "sequence_id") && !P.has(a, "sequence_name")) {
      P.fail("Pass sequence_id or sequence_name: delete_sequence never defaults to the active sequence.", "BAD_ARGS");
    }
    seq = P.seq(a);
    id = String(seq.sequenceID);
    name = String(seq.name);
    proj.deleteSequence(seq);
    if (findSeqById(id)) {
      P.fail('Premiere Pro did not delete "' + name + '".', "FAILED");
    }
    return { deleted: true, sequence_id: id, name: name, sequences_left: proj.sequences.numSequences };
  };

  P.fn.rename_sequence = function (a) {
    var seq = P.seq(a);
    var newName = String(P.need(a, "new_name"));
    var old = String(seq.name);
    var out;
    seq.name = newName;
    if (String(seq.name) !== newName) {
      P.fail('Premiere Pro kept the name "' + seq.name + '".', "FAILED");
    }
    out = describeWithPath(seq);
    out.previous_name = old;
    return out;
  };

  // ---- reading the timeline ------------------------------------------------------------
  function describeTrack(tr, type, index) {
    return {
      track_type: type,
      track_index: index,
      name: tr.name,
      locked: P.attempt(function () {
        return !!tr.isLocked();
      }, false),
      muted: P.attempt(function () {
        return !!tr.isMuted();
      }, false),
      targeted: P.attempt(function () {
        return !!tr.isTargeted();
      }, false),
      clip_count: tr.clips.numItems,
      transition_count: P.attempt(function () {
        return tr.transitions.numItems;
      }, 0)
    };
  }

  P.fn.get_sequence_structure = function (a) {
    var seq = P.seq(a);
    var types = P.has(a, "track_type") ? [P.trackType(a.track_type)] : ["video", "audio"];
    var max = P.has(a, "max_clips") ? Number(a.max_clips) : 2000;
    var includeEmpty = a.include_empty_tracks !== false;
    var out = P.describeSeq(seq);
    var total = 0;
    var returned = 0;
    var ti, coll, i, j, tr, d;
    out.tracks = [];
    for (ti = 0; ti < types.length; ti++) {
      coll = P.tracks(seq, types[ti]);
      for (i = 0; i < coll.numTracks; i++) {
        tr = coll[i];
        total += tr.clips.numItems;
        if (tr.clips.numItems === 0 && !includeEmpty) {
          continue;
        }
        d = describeTrack(tr, types[ti], i);
        d.clips = [];
        for (j = 0; j < tr.clips.numItems && returned < max; j++) {
          d.clips.push(P.describeClip(tr.clips[j], types[ti], i, j));
          returned++;
        }
        out.tracks.push(d);
      }
    }
    out.total_clips = total;
    out.returned_clips = returned;
    out.truncated = returned < total;
    return out;
  };

  /** Gaps of one track: [{start, end, duration, before_clip_index, after_clip_index}] in seconds. */
  function trackGaps(tr, minDuration, includeLeading) {
    var gaps = [];
    var cursor = 0;
    var j, c, s, e;
    for (j = 0; j < tr.clips.numItems; j++) {
      c = tr.clips[j];
      s = P.ticksToSec(c.start.ticks);
      e = P.ticksToSec(c.end.ticks);
      if (s - cursor >= minDuration && (j > 0 || includeLeading)) {
        gaps.push({ start: P.r(cursor), end: P.r(s), duration: P.r(s - cursor), after_clip_index: j > 0 ? j - 1 : null, before_clip_index: j });
      }
      if (e > cursor) {
        cursor = e;
      }
    }
    return gaps;
  }
  function minGap(seq, a) {
    var half = P.frameTicks(seq) / P.TICKS / 2;
    if (P.has(a, "min_duration") && Number(a.min_duration) > half) {
      return Number(a.min_duration);
    }
    return half;
  }

  P.fn.find_sequence_gaps = function (a) {
    var seq = P.seq(a);
    var types = P.has(a, "track_type") ? [P.trackType(a.track_type)] : ["video", "audio"];
    var min = minGap(seq, a);
    var leading = a.include_leading !== false;
    var out = [];
    var total = 0;
    var ti, coll, i, g, k;
    for (ti = 0; ti < types.length; ti++) {
      coll = P.tracks(seq, types[ti]);
      for (i = 0; i < coll.numTracks; i++) {
        g = trackGaps(coll[i], min, leading);
        for (k = 0; k < g.length; k++) {
          g[k].track_type = types[ti];
          g[k].track_index = i;
          total += g[k].duration;
          out.push(g[k]);
        }
      }
    }
    return { sequence_id: String(seq.sequenceID), name: seq.name, min_duration: P.r(min), count: out.length, total_gap_duration: P.r(total), gaps: out };
  };

  P.fn.get_sequence_summary = function (a) {
    var seq = P.seq(a);
    var out = P.describeSeq(seq);
    var min = minGap(seq, {});
    var types = ["video", "audio"];
    var seen = {};
    var sources = [];
    var tracks = [];
    var counts = { video: 0, audio: 0 };
    var gapCount = 0;
    var gapSeconds = 0;
    var disabled = 0;
    var contentEnd = 0;
    var ti, coll, i, j, tr, c, g, k, id, dis, e;
    for (ti = 0; ti < types.length; ti++) {
      coll = P.tracks(seq, types[ti]);
      for (i = 0; i < coll.numTracks; i++) {
        tr = coll[i];
        dis = 0;
        for (j = 0; j < tr.clips.numItems; j++) {
          c = tr.clips[j];
          if (
            P.attempt(function () {
              return !!c.disabled;
            }, false)
          ) {
            dis++;
          }
          id = P.attempt(function () {
            return c.projectItem ? String(c.projectItem.nodeId) : null;
          }, null);
          if (id !== null && !seen[id]) {
            seen[id] = true;
            sources.push(id);
          }
          e = P.ticksToSec(c.end.ticks);
          if (e > contentEnd) {
            contentEnd = e;
          }
        }
        g = trackGaps(tr, min, true);
        for (k = 0; k < g.length; k++) {
          gapSeconds += g[k].duration;
        }
        gapCount += g.length;
        disabled += dis;
        counts[types[ti]] += tr.clips.numItems;
        tracks.push({ track_type: types[ti], track_index: i, name: tr.name, clips: tr.clips.numItems, gaps: g.length, disabled_clips: dis });
      }
    }
    out.duration_timecode = rulerTimecode(seq, out.duration || 0, true);
    out.content_end = P.r(contentEnd);
    out.total_clips = counts.video + counts.audio;
    out.video_clips = counts.video;
    out.audio_clips = counts.audio;
    out.gaps = gapCount;
    out.gap_duration = P.r(gapSeconds);
    out.disabled_clips = disabled;
    out.distinct_source_items = sources.length;
    out.source_item_ids = sources;
    out.markers = P.attempt(function () {
      return seq.markers.numMarkers;
    }, 0);
    out.in_point_set = Number(seq.getInPoint()) > UNSET_SECONDS / 2;
    out.out_point_set = Number(seq.getOutPoint()) > UNSET_SECONDS / 2;
    out.tracks = tracks;
    return out;
  };

  // ---- in/out points -------------------------------------------------------------------
  function seqEndSeconds(seq) {
    return P.ticksToSec(seq.end);
  }
  function readInOut(seq) {
    var i = P.ticksToSec(seq.getInPointAsTime().ticks);
    var o = P.ticksToSec(seq.getOutPointAsTime().ticks);
    var inSet = i > UNSET_SECONDS / 2;
    var outSet = o > UNSET_SECONDS / 2;
    var end = seqEndSeconds(seq);
    return {
      sequence_id: String(seq.sequenceID),
      name: seq.name,
      in_set: inSet,
      out_set: outSet,
      in_point: inSet ? P.r(i) : null,
      out_point: outSet ? P.r(o) : null,
      effective_in: P.r(inSet ? i : 0),
      effective_out: P.r(outSet ? o : end),
      duration: P.r((outSet ? o : end) - (inSet ? i : 0)),
      sequence_duration: P.r(end)
    };
  }
  function near(seq, x, y) {
    return Math.abs(Number(x) - Number(y)) <= (P.frameTicks(seq) / P.TICKS) * 0.51;
  }

  P.fn.get_sequence_in_out = function (a) {
    return readInOut(P.seq(a));
  };

  P.fn.set_sequence_in_out = function (a) {
    var seq = P.seq(a);
    var cur = readInOut(seq);
    var hasIn = P.has(a, "in_point");
    var hasOut = P.has(a, "out_point");
    var i, o, out;
    if (!hasIn && !hasOut) {
      P.fail("Pass in_point and/or out_point (seconds).", "BAD_ARGS");
    }
    i = hasIn ? P.snap(seq, a.in_point) : cur.in_point;
    o = hasOut ? P.snap(seq, a.out_point) : cur.out_point;
    if (i !== null && o !== null && o <= i) {
      P.fail("The out point (" + P.r(o) + " s) must be after the in point (" + P.r(i) + " s).", "BAD_ARGS");
    }
    if (hasIn) {
      seq.setInPoint(P.t(i));
    }
    if (hasOut) {
      seq.setOutPoint(P.t(o));
    }
    out = readInOut(seq);
    if ((hasIn && !(out.in_set && near(seq, out.in_point, i))) || (hasOut && !(out.out_set && near(seq, out.out_point, o)))) {
      P.fail("Premiere Pro did not take the in/out points (now in=" + out.in_point + ", out=" + out.out_point + ").", "FAILED");
    }
    return out;
  };

  P.fn.clear_sequence_in_out = function (a) {
    var seq = P.seq(a);
    var which = P.has(a, "which") ? String(a.which) : "both";
    var out;
    if (which !== "both" && which !== "in" && which !== "out") {
      P.fail('which must be "both", "in" or "out".', "BAD_ARGS");
    }
    // Premiere reports an unset point as -400000 s, and setting that value clears the point.
    if (which !== "out") {
      seq.setInPoint(UNSET_SECONDS);
    }
    if (which !== "in") {
      seq.setOutPoint(UNSET_SECONDS);
    }
    out = readInOut(seq);
    if ((which !== "out" && out.in_set) || (which !== "in" && out.out_set)) {
      P.fail("Premiere Pro did not clear the in/out points (now in=" + out.in_point + ", out=" + out.out_point + ").", "FAILED");
    }
    out.cleared = which;
    return out;
  };

  // ---- work area -----------------------------------------------------------------------
  function readWorkArea(seq) {
    var i = P.ticksToSec(seq.getWorkAreaInPointAsTime().ticks);
    var o = P.ticksToSec(seq.getWorkAreaOutPointAsTime().ticks);
    return {
      sequence_id: String(seq.sequenceID),
      name: seq.name,
      enabled: !!seq.isWorkAreaEnabled(),
      in_point: P.r(i),
      out_point: P.r(o),
      duration: P.r(o - i),
      sequence_duration: P.r(seqEndSeconds(seq))
    };
  }

  P.fn.get_work_area = function (a) {
    return readWorkArea(P.seq(a));
  };

  P.fn.set_work_area_enabled = function (a) {
    var seq = P.seq(a);
    var want = !!P.need(a, "enabled");
    var out;
    seq.setWorkAreaEnabled(want);
    out = readWorkArea(seq);
    if (out.enabled !== want) {
      P.fail("Premiere Pro kept the work area bar " + (out.enabled ? "enabled" : "disabled") + ".", "FAILED");
    }
    return out;
  };

  // There is no set_work_area: Sequence.setWorkAreaInPoint/OutPoint (seconds, ticks as number or
  // string, Time) and QE setWorkInPoint/setWorkOutPoint/setWorkInOutPoints all return without
  // moving the work area in Premiere Pro 26.5.2.

  // ---- start time and timecode conversion ----------------------------------------------
  /** Timecode text in the sequence's own display format -> frame count (Premiere has no parser). */
  function parseTimecode(seq, text) {
    var fmt = videoFormat(seq.videoDisplayFormat);
    var s = P.trim(text);
    var parts, h, m, sec, f, totalMinutes, frames, i;
    if (!fmt) {
      P.fail("This sequence uses an unknown video display format (" + seq.videoDisplayFormat + ").", "UNSUPPORTED");
    }
    if (fmt.name === "frames") {
      if (!/^\d+$/.test(s)) {
        P.fail('This sequence displays time as a frame count; "' + text + '" is not a whole number.', "BAD_ARGS");
      }
      return Number(s);
    }
    if (fmt.perFoot) {
      parts = s.split("+");
      if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) {
        P.fail('This sequence displays time as feet+frames (e.g. "12+08"); cannot read "' + text + '".', "BAD_ARGS");
      }
      return Number(parts[0]) * fmt.perFoot + Number(parts[1]);
    }
    parts = s.split(/[:;.,]/);
    if (parts.length < 1 || parts.length > 4) {
      P.fail('Cannot read "' + text + '" as timecode (expected HH:MM:SS:FF).', "BAD_ARGS");
    }
    for (i = 0; i < parts.length; i++) {
      if (!/^\d+$/.test(parts[i])) {
        P.fail('Cannot read "' + text + '" as timecode (expected HH:MM:SS:FF).', "BAD_ARGS");
      }
    }
    while (parts.length < 4) {
      parts.unshift("0");
    }
    h = Number(parts[0]);
    m = Number(parts[1]);
    sec = Number(parts[2]);
    f = Number(parts[3]);
    if (m > 59 || sec > 59 || f >= fmt.base) {
      P.fail('"' + text + '" is not a valid ' + fmt.name + " value (minutes and seconds go to 59, frames to " + (fmt.base - 1) + ").", "BAD_ARGS");
    }
    frames = fmt.base * (h * 3600 + m * 60 + sec) + f;
    if (fmt.drop) {
      totalMinutes = h * 60 + m;
      frames -= fmt.drop * (totalMinutes - Math.floor(totalMinutes / 10));
    }
    return frames;
  }

  P.fn.sequence_time_to_timecode = function (a) {
    var seq = P.seq(a);
    var sec = Number(P.need(a, "time"));
    var withStart = a.include_start_time !== false;
    var snapped = P.snap(seq, sec);
    return {
      sequence_id: String(seq.sequenceID),
      time: P.r(sec),
      timecode: rulerTimecode(seq, snapped, !withStart),
      frame: P.secToFrames(seq, snapped),
      snapped_time: P.r(snapped),
      fps: P.fps(seq),
      video_display_format: formatName(VIDEO_FORMATS, seq.videoDisplayFormat),
      start_time: P.r(zeroSeconds(seq)),
      includes_start_time: withStart
    };
  };

  P.fn.sequence_timecode_to_time = function (a) {
    var seq = P.seq(a);
    var text = String(P.need(a, "timecode"));
    var withStart = a.includes_start_time !== false;
    var frames = parseTimecode(seq, text);
    var absolute = P.framesToSec(seq, frames);
    var sec = withStart ? absolute - zeroSeconds(seq) : absolute;
    if (sec < -1e-9) {
      P.fail('"' + text + '" is before the start time of the sequence (' + rulerTimecode(seq, 0) + ").", "BAD_ARGS");
    }
    if (sec < 0) {
      sec = 0;
    }
    return {
      sequence_id: String(seq.sequenceID),
      timecode: text,
      time: P.r(sec),
      frame: P.secToFrames(seq, sec),
      normalized_timecode: rulerTimecode(seq, sec, !withStart),
      fps: P.fps(seq),
      video_display_format: formatName(VIDEO_FORMATS, seq.videoDisplayFormat),
      start_time: P.r(zeroSeconds(seq)),
      includes_start_time: withStart
    };
  };

  P.fn.set_sequence_start_time = function (a) {
    var seq = P.seq(a);
    var sec;
    if (P.has(a, "start_time")) {
      sec = Number(a.start_time);
    } else if (P.has(a, "start_timecode")) {
      sec = P.framesToSec(seq, parseTimecode(seq, String(a.start_timecode)));
    } else {
      P.fail("Pass start_time (seconds) or start_timecode.", "BAD_ARGS");
    }
    if (isNaN(sec) || sec < 0) {
      P.fail("The start time must be 0 or later.", "BAD_ARGS");
    }
    sec = P.snap(seq, sec);
    seq.setZeroPoint(P.secToTicks(sec));
    if (!near(seq, zeroSeconds(seq), sec)) {
      P.fail("Premiere Pro kept the start time at " + P.r(zeroSeconds(seq)) + " s.", "FAILED");
    }
    return {
      sequence_id: String(seq.sequenceID),
      name: seq.name,
      start_time: P.r(zeroSeconds(seq)),
      start_timecode: rulerTimecode(seq, 0),
      start_ticks: String(seq.zeroPoint)
    };
  };

  // ---- derived sequences ---------------------------------------------------------------
  P.fn.create_subsequence = function (a) {
    var seq = P.seq(a);
    var before = seqIds();
    var range, sub, added;
    if (P.has(a, "in_point") || P.has(a, "out_point")) {
      P.fn.set_sequence_in_out({ sequence_id: String(seq.sequenceID), in_point: a.in_point, out_point: a.out_point });
    }
    range = readInOut(seq);
    if (!range.in_set || !range.out_set) {
      P.fail("Set both an in point and an out point first (or pass in_point and out_point).", "BAD_ARGS");
    }
    sub = seq.createSubsequence(a.ignore_track_targeting !== false);
    added = sequencesAddedSince(before);
    if (added.length !== 1) {
      P.fail("Premiere Pro did not create a subsequence.", "FAILED");
    }
    sub = added[0];
    if (P.has(a, "new_name")) {
      sub.name = String(a.new_name);
    }
    return {
      source_sequence_id: String(seq.sequenceID),
      in_point: range.in_point,
      out_point: range.out_point,
      new_sequence: describeWithPath(sub)
    };
  };

  P.fn.auto_reframe_sequence = function (a) {
    var seq = P.seq(a);
    var num = Number(P.need(a, "numerator"));
    var den = Number(P.need(a, "denominator"));
    var preset = P.has(a, "motion_preset") ? String(a.motion_preset) : "default";
    var name = P.has(a, "new_name") ? String(a.new_name) : seq.name + " - (" + num + "x" + den + ")";
    var before = seqIds();
    var added, made;
    if (P.indexOf(["slower", "default", "faster"], preset) < 0) {
      P.fail('motion_preset must be "slower", "default" or "faster".', "BAD_ARGS");
    }
    seq.autoReframeSequence(num, den, preset, name, !!a.use_nested_sequences);
    added = sequencesAddedSince(before);
    if (added.length < 1) {
      P.fail("Premiere Pro did not create a reframed sequence.", "FAILED");
    }
    made = added[added.length - 1];
    return {
      source_sequence_id: String(seq.sequenceID),
      aspect_ratio: num + ":" + den,
      motion_preset: preset,
      analysis_done: P.attempt(function () {
        return !!made.isDoneAnalyzingForVideoEffects();
      }, null),
      new_sequence: describeWithPath(made)
    };
  };

  // ---- render status ---------------------------------------------------------------------
  /** QE reports render bars as a flat list of QETime: start, end, start, end, ... */
  function barRanges(seq, list) {
    var out = [];
    var i;
    if (!list) {
      return out;
    }
    // QETime.secs is a 32-bit float (6.00000047683716 for 6 s): snap it to the frame grid.
    for (i = 0; i + 1 < list.length; i += 2) {
      out.push({ start: P.r(P.snap(seq, list[i].secs)), end: P.r(P.snap(seq, list[i + 1].secs)) });
    }
    return out;
  }
  function rangesTotal(ranges) {
    var sum = 0;
    var i;
    for (i = 0; i < ranges.length; i++) {
      sum += ranges[i].end - ranges[i].start;
    }
    return P.r(sum);
  }
  function readRenderStatus(seq) {
    var qs = P.qeSeq(seq);
    var green = barRanges(seq, qs.getGreenBarTimes());
    var yellow = barRanges(seq, qs.getYellowBarTimes());
    var red = barRanges(seq, qs.getRedBarTimes());
    return {
      sequence_id: String(seq.sequenceID),
      name: seq.name,
      duration: P.r(seqEndSeconds(seq)),
      green: green,
      yellow: yellow,
      red: red,
      green_duration: rangesTotal(green),
      yellow_duration: rangesTotal(yellow),
      red_duration: rangesTotal(red),
      fully_rendered: yellow.length === 0 && red.length === 0,
      needs_render: red.length > 0,
      background_effects_incomplete: P.attempt(function () {
        return !!qs.isIncompleteBackgroundVideoEffects();
      }, null),
      analysis_done: P.attempt(function () {
        return !!seq.isDoneAnalyzingForVideoEffects();
      }, null)
    };
  }

  P.fn.get_sequence_render_status = function (a) {
    var seq = P.seq(a);
    return withActive(seq, function () {
      return readRenderStatus(seq);
    });
  };

  /** Seconds of the given ranges that fall inside [start, end]. */
  function overlap(ranges, start, end) {
    var sum = 0;
    var i, s, e;
    for (i = 0; i < ranges.length; i++) {
      s = Math.max(ranges[i].start, start);
      e = Math.min(ranges[i].end, end);
      if (e > s) {
        sum += e - s;
      }
    }
    return sum;
  }

  P.fn.render_sequence_previews = function (a) {
    var seq = P.seq(a);
    return withActive(seq, function () {
      var qs = P.qeSeq(seq);
      var before = readRenderStatus(seq);
      var t0 = new Date().getTime();
      var ok = qs.renderAll(); // synchronous: returns when the preview files are written
      var elapsed = (new Date().getTime() - t0) / 1000;
      var after = readRenderStatus(seq);
      if (!ok) {
        P.fail("Premiere Pro did not render the previews.", "FAILED");
      }
      return {
        sequence_id: String(seq.sequenceID),
        name: seq.name,
        fully_rendered: after.fully_rendered,
        green_duration_before: before.green_duration,
        green_duration_after: after.green_duration,
        render_seconds: P.r(elapsed),
        status: after
      };
    });
  };

  P.fn.delete_sequence_previews = function (a) {
    var seq = P.seq(a);
    var total = seqEndSeconds(seq);
    var s = P.has(a, "start") ? P.snap(seq, a.start) : 0;
    var e = P.has(a, "end") ? P.snap(seq, a.end) : total;
    if (e > total) {
      e = total;
    }
    if (e <= s) {
      P.fail("end (" + P.r(e) + " s) must be after start (" + P.r(s) + " s).", "BAD_ARGS");
    }
    return withActive(seq, function () {
      var qs = P.qeSeq(seq);
      var before = readRenderStatus(seq);
      var ok = qs.deletePreviewFiles(P.tc(seq, s), P.tc(seq, e));
      var after = readRenderStatus(seq);
      var left = overlap(after.green, s, e);
      if (!ok || left > P.frameTicks(seq) / P.TICKS) {
        P.fail("Premiere Pro did not delete the previews (" + P.r(left) + " s still rendered in the range).", "FAILED");
      }
      return {
        sequence_id: String(seq.sequenceID),
        name: seq.name,
        start: P.r(s),
        end: P.r(e),
        deleted_duration: P.r(overlap(before.green, s, e)),
        green_duration_before: before.green_duration,
        green_duration_after: after.green_duration,
        status: after
      };
    });
  };

  // ---- scene edit detection ------------------------------------------------------------
  function markerTimes(item) {
    var out = [];
    var coll, m, guard;
    P.attempt(function () {
      coll = item.getMarkers();
      m = coll.getFirstMarker();
      guard = 0;
      while (m && guard < 5000) {
        out.push(P.sec(m.start));
        m = coll.getNextMarker(m);
        guard++;
      }
    }, null);
    return out;
  }
  function videoClipStarts(seq) {
    var out = [];
    P.eachClip(
      seq,
      function (c) {
        out.push(P.sec(c.start));
      },
      "video"
    );
    return out;
  }
  function hasNumber(list, v) {
    var i;
    for (i = 0; i < list.length; i++) {
      if (Math.abs(list[i] - v) < 0.0005) {
        return true;
      }
    }
    return false;
  }

  P.fn.detect_scene_edits = function (a) {
    var seq = P.seq(a);
    var ops = { apply_cuts: "ApplyCuts", create_markers: "CreateMarkers" };
    var levels = { low: "LowSensitivity", medium: "MediumSensitivity", high: "HighSensitivity" };
    var op = P.has(a, "operation") ? String(a.operation) : "create_markers";
    var level = P.has(a, "sensitivity") ? String(a.sensitivity) : "medium";
    var refs = [];
    var selected = [];
    var items = [];
    var seen = {};
    var markersBefore = [];
    var newMarkers = [];
    var cuts = [];
    var startsBefore, startsAfter, i, k, ok, t0, elapsed, times;
    if (!ops.hasOwnProperty(op)) {
      P.fail('operation must be "create_markers" or "apply_cuts".', "BAD_ARGS");
    }
    if (!levels.hasOwnProperty(level)) {
      P.fail('sensitivity must be "low", "medium" or "high".', "BAD_ARGS");
    }
    if (P.has(a, "clip_ids")) {
      if (!P.isArray(a.clip_ids) || a.clip_ids.length === 0) {
        P.fail("clip_ids must be a non-empty array.", "BAD_ARGS");
      }
      for (i = 0; i < a.clip_ids.length; i++) {
        refs.push(P.clipRef(seq, { clip_id: a.clip_ids[i] }));
      }
    }
    P.activate(seq);
    if (refs.length) {
      P.eachClip(seq, function (c) {
        if (c.isSelected()) {
          c.setSelected(false, true);
        }
      });
      for (i = 0; i < refs.length; i++) {
        refs[i].clip.setSelected(true, true);
      }
    }
    P.eachClip(
      seq,
      function (c, tt, ti, ci) {
        var id;
        if (c.isSelected()) {
          selected.push(P.describeClip(c, tt, ti, ci));
          id = P.attempt(function () {
            return c.projectItem ? String(c.projectItem.nodeId) : null;
          }, null);
          if (id !== null && !seen[id]) {
            seen[id] = true;
            items.push(c.projectItem);
          }
        }
      },
      "video"
    );
    if (selected.length === 0) {
      P.fail("No video clip is selected in this sequence. Pass clip_ids or select the clips to analyse.", "BAD_ARGS");
    }
    for (i = 0; i < items.length; i++) {
      markersBefore.push(markerTimes(items[i]));
    }
    startsBefore = videoClipStarts(seq);
    t0 = new Date().getTime();
    ok = seq.performSceneEditDetectionOnSelection(ops[op], !!a.apply_cuts_to_linked_audio, levels[level]);
    elapsed = (new Date().getTime() - t0) / 1000;
    if (!ok) {
      P.fail("Premiere Pro did not run scene edit detection on the selection.", "FAILED");
    }
    startsAfter = videoClipStarts(seq);
    for (i = 0; i < startsAfter.length; i++) {
      if (!hasNumber(startsBefore, startsAfter[i]) && !hasNumber(cuts, startsAfter[i])) {
        cuts.push(startsAfter[i]);
      }
    }
    cuts.sort(function (x, y) {
      return x - y;
    });
    for (i = 0; i < items.length; i++) {
      times = markerTimes(items[i]);
      for (k = 0; k < times.length; k++) {
        if (!hasNumber(markersBefore[i], times[k])) {
          newMarkers.push({ item_id: String(items[i].nodeId), item_name: items[i].name, source_time: times[k] });
        }
      }
    }
    return {
      sequence_id: String(seq.sequenceID),
      name: seq.name,
      operation: op,
      sensitivity: level,
      analysed_clips: selected,
      video_clips_before: startsBefore.length,
      video_clips_after: startsAfter.length,
      cuts_added: cuts.length,
      cut_times: cuts,
      markers_added: newMarkers.length,
      markers: newMarkers,
      analysis_seconds: P.r(elapsed)
    };
  };

  // ---- custom properties ---------------------------------------------------------------
  P.fn.attach_sequence_custom_property = function (a) {
    var seq = P.seq(a);
    var id = String(P.need(a, "property_id"));
    var value = String(P.need(a, "value"));
    var ok;
    // The id becomes an XML element name in the project file, so keep it a safe name.
    if (!/^[A-Za-z_][A-Za-z0-9_.\-]*$/.test(id)) {
      P.fail("property_id must start with a letter or underscore and contain only letters, digits, dots, hyphens and underscores.", "BAD_ARGS");
    }
    ok = seq.attachCustomProperty(id, value);
    if (!ok) {
      P.fail("Premiere Pro did not attach the property.", "FAILED");
    }
    return { sequence_id: String(seq.sequenceID), name: seq.name, property_id: id, value: value, attached: true };
  };

  // ---- export of the whole sequence ----------------------------------------------------
  P.fn.export_sequence_fcp_xml = function (a) {
    var seq = P.seq(a);
    var out = P.fsPath(P.need(a, "output_path"));
    // Needs the OS-native path: with forward slashes it returns false and writes nothing.
    var ok = seq.exportAsFinalCutProXML(P.nativePath(out), true);
    if (!ok || !P.fileExists(out)) {
      P.fail("Premiere Pro did not write " + out + ".", "FAILED");
    }
    return { sequence_id: String(seq.sequenceID), name: seq.name, output_path: out };
  };

  P.fn.export_sequence_as_project = function (a) {
    var seq = P.seq(a);
    var out = P.fsPath(P.need(a, "output_path"));
    seq.exportAsProject(out);
    if (!P.fileExists(out)) {
      P.fail("Premiere Pro did not write " + out + ".", "FAILED");
    }
    return { sequence_id: String(seq.sequenceID), name: seq.name, output_path: out };
  };
})();
