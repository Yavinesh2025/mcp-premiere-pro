/*
 * mcp-premiere-pro host library - group "export": seeing frames, exporting media.
 *
 * Frame export rule: each host call exports AT MOST ONE frame and returns at once. QE writes the
 * file asynchronously; the server polls for it and only then makes the next call. Exporting many
 * frames inside one host call has hung Premiere's script engine.
 */
(function () {
  var P = $._pmcp;

  var FRAME_METHODS = { png: "PNG", jpeg: "JPEG", tiff: "TIFF", bmp: "BMP", targa: "Targa" };
  var RANGES = { entire: 0, in_to_out: 1, work_area: 2 };

  function zeroSec(seq) {
    return P.attempt(function () {
      return P.ticksToSec(seq.zeroPoint);
    }, 0);
  }

  function seqDuration(seq) {
    return P.r(P.ticksToSec(seq.end));
  }

  function rangeCode(a) {
    var r = P.has(a, "range") ? String(a.range) : "entire";
    if (!RANGES.hasOwnProperty(r)) {
      P.fail('range must be "entire", "in_to_out" or "work_area"', "BAD_ARGS");
    }
    return RANGES[r];
  }

  function presetFile(a) {
    var p = String(P.need(a, "preset_path"));
    if (!P.fileExists(p)) {
      P.fail("Preset file not found: " + p, "FILE_NOT_FOUND");
    }
    return P.nativePath(P.fsPath(p));
  }

  function ensureFolderFor(p) {
    var f = new File(P.fsPath(p));
    var parent = f.parent;
    if (parent && !parent.exists) {
      parent.create();
    }
    if (parent && !parent.exists) {
      P.fail("Cannot create the output folder " + parent.fsName, "FAILED");
    }
  }

  function playerSec(seq) {
    return P.attempt(function () {
      return P.r(seq.getPlayerPosition().seconds);
    }, 0);
  }

  /** Export one frame of a sequence through QE. The server polls for the file. */
  P.fn._export_frame = function (a) {
    var seq = P.seq(a);
    var fmt = P.lower(P.has(a, "format") ? a.format : "png");
    var base = String(P.need(a, "base_path"));
    var dur = seqDuration(seq);
    var frame = P.framesToSec(seq, 1);
    var sec, tc, q, method;
    if (!FRAME_METHODS.hasOwnProperty(fmt)) {
      P.fail("Unknown frame format " + fmt, "BAD_ARGS");
    }
    sec = P.has(a, "time") ? Number(a.time) : playerSec(seq);
    if (isNaN(sec) || sec < 0) {
      P.fail("time must be a number of seconds >= 0", "BAD_ARGS");
    }
    if (dur <= 0) {
      P.fail("Sequence " + seq.name + " is empty: there is no frame to export.", "FAILED");
    }
    if (sec > dur + 0.0001) {
      P.fail("time " + sec + " s is past the end of the sequence (" + dur + " s).", "BAD_ARGS");
    }
    sec = P.snap(seq, sec);
    if (sec > dur - frame) {
      sec = P.snap(seq, Math.max(0, dur - frame));
    }
    ensureFolderFor(base + ".x");
    q = P.qeSeq(seq);
    tc = P.tc(seq, sec + zeroSec(seq));
    method = "exportFrame" + FRAME_METHODS[fmt];
    q[method](tc, P.nativePath(P.fsPath(base)));
    return {
      sequence_id: String(seq.sequenceID),
      sequence_name: seq.name,
      time: P.r(sec),
      timecode: tc,
      frame: P.secToFrames(seq, sec),
      width: seq.frameSizeHorizontal,
      height: seq.frameSizeVertical,
      format: fmt
    };
  };

  /** Sequence facts the frame tools need: duration, fps, playhead, in/out and markers. */
  P.fn._export_seq_info = function (a) {
    var seq = P.seq(a);
    var out = P.describeSeq(seq);
    var markers = [];
    var m = P.attempt(function () {
      return seq.markers.getFirstMarker();
    }, null);
    var guard = 0;
    while (m && guard < 5000) {
      guard++;
      markers.push({
        marker_id: P.attempt(function () {
          return String(m.guid);
        }, null),
        name: m.name || "",
        comments: P.attempt(function () {
          return m.comments || "";
        }, ""),
        start: P.sec(m.start),
        end: P.sec(m.end),
        type: P.attempt(function () {
          return String(m.type);
        }, null),
        color_index: P.attempt(function () {
          return m.getColorByIndex();
        }, null)
      });
      m = P.attempt(
        (function (cur) {
          return function () {
            return seq.markers.getNextMarker(cur);
          };
        })(m),
        null
      );
    }
    out.duration = seqDuration(seq);
    out.playhead = playerSec(seq);
    out.in_point = P.attempt(function () {
      return P.r(Number(seq.getInPoint()));
    }, null);
    out.out_point = P.attempt(function () {
      return P.r(Number(seq.getOutPoint()));
    }, null);
    out.markers = markers;
    return out;
  };

  /** Install paths the server needs to find preset folders. */
  P.fn._export_env = function () {
    return {
      app_path: P.attempt(function () {
        return app.path;
      }, null),
      documents: P.attempt(function () {
        return Folder.myDocuments.fsName;
      }, null),
      temp: P.attempt(function () {
        return Folder.temp.fsName;
      }, null),
      os: $.os
    };
  };

  P.fn.list_exporters = function (a) {
    var list = app.encoder.getExporters();
    var want = P.has(a, "name_filter") ? P.lower(a.name_filter) : null;
    var withPresets = !!a.include_presets;
    var out = [];
    var i, j, e, d, ps;
    for (i = 0; i < list.length; i++) {
      e = list[i];
      if (want && P.lower(e.name).indexOf(want) < 0) {
        continue;
      }
      d = {
        name: e.name,
        class_id: e.classID,
        file_type: e.fileType,
        file_extension: P.attempt(function () {
          return e.fileExtension;
        }, null)
      };
      ps = P.attempt(function () {
        return e.getPresets();
      }, null);
      d.preset_count = ps ? ps.length : 0;
      if (withPresets && ps) {
        d.presets = [];
        for (j = 0; j < ps.length; j++) {
          d.presets.push({ name: ps[j].name, preset_id: String(ps[j].id) });
        }
      }
      out.push(d);
    }
    return { count: out.length, exporters: out };
  };

  /** Exporter names keyed by "classID:fileType" (used to label presets found on disk). */
  P.fn._export_exporter_names = function () {
    var list = app.encoder.getExporters();
    var out = {};
    var i;
    for (i = 0; i < list.length; i++) {
      out[String(list[i].classID) + ":" + String(list[i].fileType)] = { name: list[i].name, ext: P.attempt(function () { return String(list[i].fileExtension); }, null) };
    }
    return out;
  };

  P.fn.get_export_file_extension = function (a) {
    var seq = P.seq(a);
    var preset = presetFile(a);
    var ext = seq.getExportFileExtension(preset);
    if (!ext) {
      P.fail("Premiere returned no file extension for preset " + preset, "FAILED");
    }
    ext = String(ext).replace(/^\./, "");
    return { extension: ext, preset_path: P.fsPath(preset), sequence_id: String(seq.sequenceID) };
  };

  P.fn.get_last_export_folder = function () {
    var f = app.encoder.lastExportMediaFolder();
    return { folder: f ? String(f) : null };
  };

  /** Encode a sequence inside Premiere (synchronous; no Media Encoder, no dialog). */
  P.fn._export_sequence_direct = function (a) {
    var seq = P.seq(a);
    var out = String(P.need(a, "output_path"));
    var preset = presetFile(a);
    var code = rangeCode(a);
    var hasRange = P.has(a, "start") || P.has(a, "end");
    var oldIn, oldOut, res, t0, err;
    ensureFolderFor(out);
    if (hasRange) {
      oldIn = seq.getInPoint();
      oldOut = seq.getOutPoint();
      seq.setInPoint(P.has(a, "start") ? Number(a.start) : 0);
      seq.setOutPoint(P.has(a, "end") ? Number(a.end) : seqDuration(seq));
      code = 1;
    }
    t0 = new Date().getTime();
    err = null;
    try {
      res = seq.exportAsMediaDirect(P.nativePath(P.fsPath(out)), preset, code);
    } catch (e) {
      err = e;
    }
    if (hasRange) {
      seq.setInPoint(Number(oldIn));
      seq.setOutPoint(Number(oldOut));
    }
    if (err) {
      P.fail("exportAsMediaDirect failed: " + (err.message || err), "FAILED");
    }
    return {
      result: res === null || typeof res === "undefined" ? null : String(res),
      elapsed_ms: new Date().getTime() - t0,
      range_code: code,
      sequence_id: String(seq.sequenceID),
      sequence_name: seq.name,
      sequence_duration: seqDuration(seq)
    };
  };

  function jobId(job) {
    if (!job || String(job) === "0") {
      P.fail("Media Encoder did not accept the job (no job id returned). Is Adobe Media Encoder installed?", "FAILED");
    }
    return String(job);
  }

  /** Queue a sequence in Adobe Media Encoder (returns at once with the job id). */
  P.fn._export_ame_sequence = function (a) {
    var seq = P.seq(a);
    var out = String(P.need(a, "output_path"));
    var preset = presetFile(a);
    ensureFolderFor(out);
    var job = app.encoder.encodeSequence(seq, P.nativePath(P.fsPath(out)), preset, rangeCode(a), a.remove_on_completion ? 1 : 0, a.start_immediately ? 1 : 0);
    return { job_id: jobId(job), sequence_id: String(seq.sequenceID), sequence_name: seq.name, sequence_duration: seqDuration(seq) };
  };

  /** Queue a project item (clip) in Adobe Media Encoder. */
  P.fn._export_ame_item = function (a) {
    var it = P.item(a);
    var out = String(P.need(a, "output_path"));
    var preset = presetFile(a);
    var kind = P.itemKind(it);
    if (kind === "bin" || kind === "root") {
      P.fail('"' + it.name + '" is a bin, not a clip.', "BAD_ARGS");
    }
    ensureFolderFor(out);
    var job = app.encoder.encodeProjectItem(it, P.nativePath(P.fsPath(out)), preset, a.range === "in_to_out" ? 1 : 0, a.remove_on_completion ? 1 : 0, a.start_immediately ? 1 : 0);
    return { job_id: jobId(job), item_id: String(it.nodeId), item_name: it.name };
  };

  /** Queue a media file from disk in Adobe Media Encoder. */
  P.fn._export_ame_file = function (a) {
    var src = P.requireFile(P.need(a, "input_path"));
    var out = String(P.need(a, "output_path"));
    var preset = presetFile(a);
    ensureFolderFor(out);
    var job = app.encoder.encodeFile(P.nativePath(src), P.nativePath(P.fsPath(out)), preset, a.remove_on_completion ? 1 : 0);
    return { job_id: jobId(job), input_path: src };
  };
  P.fn.start_media_encoder_batch = function () {
    var r = app.encoder.startBatch();
    return { started: r !== false, result: r === null || typeof r === "undefined" ? null : String(r) };
  };

  P.fn.launch_media_encoder = function () {
    var r = app.encoder.launchEncoder();
    return { launched: r !== false, result: r === null || typeof r === "undefined" ? null : String(r) };
  };

  /** Project Manager: collect (copy) the project and its media into a folder. */
  P.fn._export_consolidate = function (a) {
    var proj = P.project();
    var pm = app.projectManager;
    var o = pm.options;
    var dest = new Folder(P.fsPath(P.need(a, "destination_folder")));
    var r, errs, i;
    if (!dest.exists) {
      dest.create();
    }
    o.destinationPath = P.nativePath(dest.fsName);
    o.clipTransferOption = o.CLIP_TRANSFER_COPY;
    o.excludeUnused = !!a.exclude_unused;
    o.handleFrameCount = P.has(a, "handle_frames") ? Number(a.handle_frames) : 0;
    o.includeAllSequences = true;
    o.includePreviews = !!a.include_previews;
    o.includeConformedAudio = !!a.include_conformed_audio;
    o.renameMedia = false;
    r = pm.process(proj);
    errs = [];
    P.attempt(function () {
      for (i = 0; i < pm.errors.length; i++) {
        errs.push(String(pm.errors[i]));
      }
    }, null);
    return { result: r === null || typeof r === "undefined" ? null : String(r), errors: errs, destination_folder: dest.fsName, project_name: proj.name };
  };
})();
