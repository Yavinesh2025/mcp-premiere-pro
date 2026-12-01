/*
 * mcp-premiere-pro host library - group "footage": media properties of ONE project item
 * (interpretation, in/out, label, start time, proxy, offline state, metadata, XMP, colour,
 * source-clip markers).
 *
 * Facts verified live on Premiere Pro 26.5.2:
 *   - setInPoint/setOutPoint/setStartTime take seconds as a Number (a String is read as ticks).
 *   - Media types for in/out: 1 = video, 2 = audio, 4 = all.
 *   - Marker.start / Marker.end are assigned as seconds (Number); assigning a Time object throws.
 *   - attachProxy and setInputLUTFromFilePath need OS-native paths (they fail quietly otherwise).
 *   - There are deliberately NO relink and refresh tools: changeMediaPath() opens a modal "File
 *     Import Failure" dialog (which blocks every script call) when it gets a forward-slash path
 *     or a file Premiere cannot import, importFiles(..., suppressUI = true) opens the same dialog
 *     for a damaged PNG (so a file cannot be proven importable beforehand), and refreshMedia()
 *     could not be shown to stay silent when the file on disk has become unreadable.
 *   - attachProxy() and setInputLUTFromFilePath() fail silently on a damaged file.
 *   - Assigning Marker.start moves the marker and keeps its duration.
 *   - new XMPMeta("garbage") does not throw and setXMPMetadata("garbage") returns true.
 *   - setOverrideFrameRate(0) corrupts the timebase, so a rate must be > 0.
 *   - XMP and clip markers are written back into the media file on disk.
 */
(function () {
  var P = $._pmcp;

  var NS_PRIVATE = "http://ns.adobe.com/premierePrivateProjectMetaData/1.0/";
  var ZERO_GUID = "00000000-0000-0000-0000-000000000000";
  var LABEL_NAMES = ["Violet", "Iris", "Caribbean", "Lavender", "Cerulean", "Forest", "Rose", "Mango", "Purple", "Blue", "Teal", "Magenta", "Tan", "Green", "Brown", "Yellow"];
  var FIELD_NAMES = ["default", "progressive", "upper_first", "lower_first"];
  var FIELD_CODES = [-1, 0, 1, 2];
  var ALPHA_NAMES = ["none", "straight", "premultiplied", "ignore"];
  var ALPHA_CODES = [0, 1, 2, 3];
  var LOGGING = [
    { arg: "description", id: "Column.PropertyText.Description" },
    { arg: "scene", id: "Column.PropertyText.Scene" },
    { arg: "shot", id: "Column.PropertyText.Shot" },
    { arg: "log_note", id: "Column.Intrinsic.LogNote" },
    { arg: "tape_name", id: "Column.Intrinsic.TapeName" }
  ];

  // ---- private helpers -------------------------------------------------------------------
  /** A project item that carries media (not a bin, not the root). */
  function media(a) {
    var it = P.item(a);
    if (it.type === ProjectItemType.BIN || it.type === ProjectItemType.ROOT) {
      P.fail('"' + it.name + '" is a bin, not a clip.', "BAD_ARGS");
    }
    return it;
  }

  function nameOf(names, codes, code) {
    var i = P.indexOf(codes, code);
    return i < 0 ? "unknown" : names[i];
  }

  function codeOf(names, codes, name, what) {
    var i = P.indexOf(names, P.lower(name));
    if (i < 0) {
      P.fail(what + ' must be one of: ' + names.join(", "), "BAD_ARGS");
    }
    return codes[i];
  }

  function mediaTypeCode(v) {
    var s = P.lower(typeof v === "undefined" || v === null ? "all" : v);
    if (s === "all") {
      return 4;
    }
    if (s === "video") {
      return 1;
    }
    if (s === "audio") {
      return 2;
    }
    P.fail('media_type must be "all", "video" or "audio"', "BAD_ARGS");
  }

  function fpsFromTimebase(ticks) {
    var n = Number(ticks);
    if (!n || isNaN(n) || n <= 0 || n > P.TICKS * 1000) {
      return null;
    }
    return P.r(P.TICKS / n);
  }

  function interp(it) {
    var fi = P.attempt(function () {
      return it.getFootageInterpretation();
    }, null);
    if (!fi || typeof fi !== "object") {
      P.fail('"' + it.name + '" has no footage interpretation (it is not a media clip).', "UNSUPPORTED");
    }
    return fi;
  }

  function describeColorSpace(cs) {
    if (!cs || typeof cs !== "object") {
      return null;
    }
    if (
      P.attempt(function () {
        return !!cs.empty;
      }, false)
    ) {
      return null;
    }
    return {
      name: String(cs.name),
      primaries: cs.primaries,
      transfer_characteristic: cs.transferCharacteristic,
      matrix_equation: cs.matrixEquation,
      is_scene_referred: !!cs.isSceneReferred
    };
  }

  function describeInterp(it) {
    var fi = interp(it);
    return {
      frame_rate: P.r(fi.frameRate),
      pixel_aspect_ratio: P.r(fi.pixelAspectRatio),
      field_type: nameOf(FIELD_NAMES, FIELD_CODES, fi.fieldType),
      field_type_code: fi.fieldType,
      alpha_usage: nameOf(ALPHA_NAMES, ALPHA_CODES, fi.alphaUsage),
      alpha_usage_code: fi.alphaUsage,
      ignore_alpha: !!fi.ignoreAlpha,
      invert_alpha: !!fi.invertAlpha,
      remove_pulldown: !!fi.removePulldown,
      input_lut_id: String(fi.inputLUTID),
      has_input_lut: String(fi.inputLUTID) !== ZERO_GUID,
      color_space_override: P.attempt(function () {
        var cs = describeColorSpace(fi.colorSpace);
        return cs ? cs.name : null;
      }, null)
    };
  }

  function point(it, which, code) {
    return P.attempt(function () {
      return P.sec(which === "in" ? it.getInPoint(code) : it.getOutPoint(code));
    }, null);
  }

  function inOut(it) {
    function side(code) {
      var i = point(it, "in", code);
      var o = point(it, "out", code);
      return { in_point: i, out_point: o, duration: i === null || o === null ? null : P.r(o - i) };
    }
    return { video: side(1), audio: side(2) };
  }

  function labelName(index) {
    return index >= 0 && index < LABEL_NAMES.length ? LABEL_NAMES[index] : null;
  }

  function readLabel(it) {
    var n = Number(it.getColorLabel());
    return { label: n, label_name: labelName(n) };
  }

  function checkLabel(v) {
    var n = Number(v);
    if (isNaN(n) || n < 0 || n > 15 || Math.floor(n) !== n) {
      P.fail("label must be a whole number from 0 to 15.", "BAD_ARGS");
    }
    return n;
  }

  /** Project-panel columns of an item: [{id, name, value}]. */
  function columns(it) {
    var raw = P.attempt(function () {
      return it.getProjectColumnsMetadata();
    }, null);
    var list, out, i;
    if (!raw) {
      return [];
    }
    list = P.attempt(function () {
      return P.json.parse(String(raw));
    }, null);
    out = [];
    if (!list || !P.isArray(list)) {
      return out;
    }
    for (i = 0; i < list.length; i++) {
      out.push({ id: String(list[i].ColumnID), name: String(list[i].ColumnName), value: list[i].ColumnValue === null || typeof list[i].ColumnValue === "undefined" ? "" : String(list[i].ColumnValue) });
    }
    return out;
  }

  function columnValue(cols, id) {
    var i;
    for (i = 0; i < cols.length; i++) {
      if (cols[i].id === id) {
        return cols[i].value;
      }
    }
    return null;
  }

  function ticksTextToSec(v) {
    if (v === null || !/^-?\d+$/.test(String(v))) {
      return null;
    }
    return P.r(P.ticksToSec(v));
  }

  /** Load Adobe's XMP script library (XMPMeta, XMPConst) or fail with UNSUPPORTED. */
  function xmpLib() {
    try {
      if (ExternalObject.AdobeXMPScript === undefined) {
        ExternalObject.AdobeXMPScript = new ExternalObject("lib:AdobeXMPScript");
      }
    } catch (e) {
      P.fail("Adobe's XMP script library (AdobeXMPScript) could not be loaded on this machine: " + e.message, "UNSUPPORTED");
    }
    if (typeof XMPMeta === "undefined") {
      P.fail("Adobe's XMP script library (AdobeXMPScript) is not available on this machine.", "UNSUPPORTED");
    }
  }

  function parseXmp(text, what) {
    xmpLib();
    try {
      return new XMPMeta(String(text));
    } catch (e) {
      P.fail((what || "The XMP packet") + " is not valid XMP: " + e.message, "BAD_ARGS");
    }
  }

  function itemXmp(it) {
    var raw = P.attempt(function () {
      return it.getXMPMetadata();
    }, null);
    if (raw === null || typeof raw === "undefined") {
      P.fail('"' + it.name + '" has no XMP metadata.', "UNSUPPORTED");
    }
    return String(raw);
  }

  /** Value of the private project-metadata property `id`, or null when it is not set. */
  function projectMetaValue(it, id) {
    var x = parseXmp(it.getProjectMetadata(), "The project metadata");
    if (!x.doesPropertyExist(NS_PRIVATE, id)) {
      return null;
    }
    return String(x.getProperty(NS_PRIVATE, id).value);
  }

  /** Write private project-metadata properties: pairs = [{id, value}]. Returns values read back. */
  function writeProjectMeta(it, pairs) {
    var x = parseXmp(it.getProjectMetadata(), "The project metadata");
    var ids = [];
    var out = [];
    var i, ok, got;
    for (i = 0; i < pairs.length; i++) {
      // setProperty(..., "") throws "Composite nodes can't have values": clear by deleting instead.
      if (String(pairs[i].value) === "") {
        x.deleteProperty(NS_PRIVATE, pairs[i].id);
      } else {
        x.setProperty(NS_PRIVATE, pairs[i].id, String(pairs[i].value));
      }
      ids.push(pairs[i].id);
    }
    ok = it.setProjectMetadata(x.serialize(), ids);
    for (i = 0; i < pairs.length; i++) {
      got = projectMetaValue(it, pairs[i].id);
      out.push({ id: pairs[i].id, requested: String(pairs[i].value), value: got === null ? "" : got, applied: (got === null ? "" : got) === String(pairs[i].value) });
    }
    return { accepted: ok !== false, results: out };
  }

  function proxyInfo(it) {
    var has = P.attempt(function () {
      return !!it.hasProxy();
    }, false);
    return {
      item_id: String(it.nodeId),
      name: it.name,
      can_proxy: P.attempt(function () {
        return !!it.canProxy();
      }, false),
      has_proxy: has,
      proxy_path: has
        ? P.attempt(function () {
            return it.getProxyPath() || null;
          }, null)
        : null,
      media_path: P.attempt(function () {
        return it.getMediaPath() || null;
      }, null),
      proxies_enabled: P.attempt(function () {
        return !!app.getEnableProxies();
      }, null)
    };
  }

  function linkState(it) {
    return {
      item_id: String(it.nodeId),
      name: it.name,
      media_path: P.attempt(function () {
        return it.getMediaPath() || null;
      }, null),
      offline: P.attempt(function () {
        return !!it.isOffline();
      }, false),
      can_relink: P.attempt(function () {
        return !!it.canChangeMediaPath();
      }, false)
    };
  }

  // ---- overview --------------------------------------------------------------------------
  P.fn.get_item_media_info = function (a) {
    var it = P.item(a);
    var d = P.describeItem(it);
    var cols, io, lab;
    if (d.kind === "bin" || d.kind === "root") {
      lab = readLabel(it);
      d.label = lab.label;
      d.label_name = lab.label_name;
      d.is_bin = true;
      return d;
    }
    cols = columns(it);
    io = inOut(it);
    lab = readLabel(it);
    d.is_bin = false;
    d.fps = P.attempt(function () {
      return fpsFromTimebase(it.interpretedTimebase);
    }, null);
    d.source_fps = P.attempt(function () {
      return fpsFromTimebase(it.sourceTimebase);
    }, null);
    d.timebase_ticks = P.attempt(function () {
      return String(it.interpretedTimebase);
    }, null);
    d.duration = ticksTextToSec(columnValue(cols, "Column.Intrinsic.MediaDuration"));
    d.start_time = P.attempt(function () {
      return P.sec(it.startTime());
    }, null);
    d.video_in_point = io.video.in_point;
    d.video_out_point = io.video.out_point;
    d.audio_in_point = io.audio.in_point;
    d.audio_out_point = io.audio.out_point;
    d.video_info = columnValue(cols, "Column.Intrinsic.VideoInfo") || null;
    d.audio_info = columnValue(cols, "Column.Intrinsic.AudioInfo") || null;
    d.label = lab.label;
    d.label_name = lab.label_name;
    d.is_sequence = d.kind === "sequence";
    d.is_multicam = P.attempt(function () {
      return !!it.isMulticamClip();
    }, false);
    d.is_merged = P.attempt(function () {
      return !!it.isMergedClip();
    }, false);
    d.is_adjustment_layer = P.attempt(function () {
      return !!it.isAdjustmentLayer();
    }, false);
    d.is_offline = d.offline;
    d.has_proxy = P.attempt(function () {
      return !!it.hasProxy();
    }, false);
    d.can_proxy = P.attempt(function () {
      return !!it.canProxy();
    }, false);
    d.can_relink = P.attempt(function () {
      return !!it.canChangeMediaPath();
    }, false);
    return d;
  };

  // ---- interpretation --------------------------------------------------------------------
  P.fn.get_footage_interpretation = function (a) {
    var it = media(a);
    var out = describeInterp(it);
    out.item_id = String(it.nodeId);
    out.name = it.name;
    return out;
  };

  P.fn.set_footage_interpretation = function (a) {
    var it = media(a);
    var fi = interp(it);
    var requested = {};
    var n = 0;
    var ok;
    if (P.has(a, "frame_rate")) {
      if (!(Number(a.frame_rate) > 0)) {
        P.fail("frame_rate must be greater than 0.", "BAD_ARGS");
      }
      fi.frameRate = Number(a.frame_rate);
      requested.frame_rate = Number(a.frame_rate);
      n++;
    }
    if (P.has(a, "pixel_aspect_ratio")) {
      if (!(Number(a.pixel_aspect_ratio) > 0)) {
        P.fail("pixel_aspect_ratio must be greater than 0.", "BAD_ARGS");
      }
      fi.pixelAspectRatio = Number(a.pixel_aspect_ratio);
      requested.pixel_aspect_ratio = Number(a.pixel_aspect_ratio);
      n++;
    }
    if (P.has(a, "field_type")) {
      fi.fieldType = codeOf(FIELD_NAMES, FIELD_CODES, a.field_type, "field_type");
      requested.field_type = P.lower(a.field_type);
      n++;
    }
    if (P.has(a, "alpha_usage")) {
      fi.alphaUsage = codeOf(ALPHA_NAMES, ALPHA_CODES, a.alpha_usage, "alpha_usage");
      requested.alpha_usage = P.lower(a.alpha_usage);
      n++;
    }
    if (P.has(a, "ignore_alpha")) {
      fi.ignoreAlpha = !!a.ignore_alpha;
      requested.ignore_alpha = !!a.ignore_alpha;
      n++;
    }
    if (P.has(a, "invert_alpha")) {
      fi.invertAlpha = !!a.invert_alpha;
      requested.invert_alpha = !!a.invert_alpha;
      n++;
    }
    if (P.has(a, "remove_pulldown")) {
      fi.removePulldown = !!a.remove_pulldown;
      requested.remove_pulldown = !!a.remove_pulldown;
      n++;
    }
    if (n === 0) {
      P.fail("Pass at least one of frame_rate, pixel_aspect_ratio, field_type, alpha_usage, ignore_alpha, invert_alpha, remove_pulldown.", "BAD_ARGS");
    }
    ok = it.setFootageInterpretation(fi);
    if (ok === false) {
      P.fail('Premiere rejected the footage interpretation for "' + it.name + '".', "FAILED");
    }
    return { item_id: String(it.nodeId), name: it.name, changed: true, requested: requested, interpretation: describeInterp(it) };
  };

  P.fn.set_item_frame_rate_override = function (a) {
    var it = media(a);
    var fps = Number(P.need(a, "frame_rate"));
    var before, beforeOut, ok, after;
    if (isNaN(fps) || fps <= 0) {
      P.fail("frame_rate must be greater than 0.", "BAD_ARGS");
    }
    before = interp(it).frameRate;
    beforeOut = point(it, "out", 1);
    ok = it.setOverrideFrameRate(fps);
    after = interp(it).frameRate;
    if (ok === false || Math.abs(after - fps) > 0.01) {
      P.fail('Premiere did not apply the frame rate ' + fps + ' to "' + it.name + '" (it reads ' + P.r(after) + ").", "FAILED");
    }
    return {
      item_id: String(it.nodeId),
      name: it.name,
      frame_rate_before: P.r(before),
      frame_rate: P.r(after),
      source_fps: fpsFromTimebase(it.sourceTimebase),
      video_out_point_before: beforeOut,
      video_out_point: point(it, "out", 1)
    };
  };

  P.fn.set_item_pixel_aspect_ratio = function (a) {
    var it = media(a);
    var num = Number(P.need(a, "numerator"));
    var den = Number(P.need(a, "denominator"));
    var before, ok, after;
    if (isNaN(num) || isNaN(den) || num <= 0 || den <= 0) {
      P.fail("numerator and denominator must be greater than 0.", "BAD_ARGS");
    }
    before = interp(it).pixelAspectRatio;
    ok = it.setOverridePixelAspectRatio(num, den);
    after = interp(it).pixelAspectRatio;
    if (ok === false || Math.abs(after - num / den) > 0.02) {
      P.fail('Premiere did not apply the pixel aspect ratio ' + num + "/" + den + ' to "' + it.name + '" (it reads ' + P.r(after) + ").", "FAILED");
    }
    return { item_id: String(it.nodeId), name: it.name, pixel_aspect_ratio_before: P.r(before), pixel_aspect_ratio: P.r(after) };
  };

  // ---- in / out --------------------------------------------------------------------------
  P.fn.get_item_in_out = function (a) {
    var it = media(a);
    var out = inOut(it);
    out.item_id = String(it.nodeId);
    out.name = it.name;
    return out;
  };

  P.fn.set_item_in_out = function (a) {
    var it = media(a);
    var code = mediaTypeCode(a.media_type);
    var hasIn = P.has(a, "in_point");
    var hasOut = P.has(a, "out_point");
    var out;
    if (!hasIn && !hasOut) {
      P.fail("Pass in_point and/or out_point.", "BAD_ARGS");
    }
    if (hasIn && hasOut && Number(a.out_point) <= Number(a.in_point)) {
      P.fail("out_point must be greater than in_point.", "BAD_ARGS");
    }
    // Set the out point first when both move later, so the in point never passes the out point.
    if (hasOut) {
      it.setOutPoint(Number(a.out_point), code);
    }
    if (hasIn) {
      it.setInPoint(Number(a.in_point), code);
    }
    if (hasOut) {
      it.setOutPoint(Number(a.out_point), code);
    }
    out = inOut(it);
    out.item_id = String(it.nodeId);
    out.name = it.name;
    out.media_type = P.lower(a.media_type || "all");
    return out;
  };

  P.fn.clear_item_in_out = function (a) {
    var it = media(a);
    var code = mediaTypeCode(a.media_type);
    var doIn = !P.has(a, "clear_in") || !!a.clear_in;
    var doOut = !P.has(a, "clear_out") || !!a.clear_out;
    var out;
    if (!doIn && !doOut) {
      P.fail("clear_in and clear_out are both false: nothing to clear.", "BAD_ARGS");
    }
    if (doIn) {
      it.clearInPoint(code);
    }
    if (doOut) {
      it.clearOutPoint(code);
    }
    out = inOut(it);
    out.item_id = String(it.nodeId);
    out.name = it.name;
    out.cleared_in = doIn;
    out.cleared_out = doOut;
    return out;
  };

  // ---- colour labels -----------------------------------------------------------------------
  P.fn.get_item_color_label = function (a) {
    var it = P.item(a);
    var out = readLabel(it);
    out.item_id = String(it.nodeId);
    out.name = it.name;
    return out;
  };

  P.fn.set_item_color_label = function (a) {
    var it = P.item(a);
    var want = checkLabel(P.need(a, "label"));
    var before = readLabel(it);
    var ok = it.setColorLabel(want);
    var after = readLabel(it);
    if (ok === false || after.label !== want) {
      P.fail('Premiere did not set label ' + want + ' on "' + it.name + '".', "FAILED");
    }
    return { item_id: String(it.nodeId), name: it.name, label_before: before.label, label: after.label, label_name: after.label_name };
  };

  P.fn.set_items_color_label = function (a) {
    var ids = P.need(a, "item_ids");
    var want = checkLabel(P.need(a, "label"));
    var byId = {};
    var changed = [];
    var failed = [];
    var i, it, id;
    if (!P.isArray(ids) || ids.length === 0) {
      P.fail("item_ids must be a non-empty array.", "BAD_ARGS");
    }
    // One walk of the project instead of one per id.
    P.walk(P.project().rootItem, function (x) {
      byId[String(x.nodeId)] = x;
    });
    for (i = 0; i < ids.length; i++) {
      id = String(ids[i]);
      it = byId.hasOwnProperty(id) ? byId[id] : null;
      if (!it) {
        failed.push({ item_id: id, reason: "not found" });
      } else if (it.setColorLabel(want) === false || Number(it.getColorLabel()) !== want) {
        failed.push({ item_id: id, reason: "Premiere did not set the label" });
      } else {
        changed.push({ item_id: id, name: it.name });
      }
    }
    return { label: want, label_name: labelName(want), changed: changed, failed: failed };
  };

  P.fn.list_color_labels = function () {
    var out = [];
    var i, custom;
    for (i = 0; i < LABEL_NAMES.length; i++) {
      custom = P.attempt(function () {
        var key = "BE.Prefs.LabelNames." + i;
        if (app.properties.doesPropertyExist(key)) {
          return String(app.properties.getProperty(key));
        }
        return null;
      }, null);
      out.push({ label: i, default_name: LABEL_NAMES[i], name: custom && custom !== "undefined" && custom !== "" ? custom : LABEL_NAMES[i] });
    }
    return { count: out.length, labels: out };
  };

  // ---- start time / scale ------------------------------------------------------------------
  function startOf(it) {
    var t = P.attempt(function () {
      return it.startTime();
    }, null);
    if (!t) {
      P.fail('"' + it.name + '" has no media start time.', "UNSUPPORTED");
    }
    return t;
  }

  P.fn.get_item_start_time = function (a) {
    var it = media(a);
    var t = startOf(it);
    return { item_id: String(it.nodeId), name: it.name, start_time: P.sec(t), start_ticks: String(t.ticks) };
  };

  P.fn.set_item_start_time = function (a) {
    var it = media(a);
    var want = Number(P.need(a, "start_time"));
    var before, after;
    if (isNaN(want) || want < 0) {
      P.fail("start_time must be 0 or greater.", "BAD_ARGS");
    }
    before = P.sec(startOf(it));
    // A ticks string keeps full precision; a Number would be read as seconds.
    it.setStartTime(P.secToTicks(want));
    after = startOf(it);
    if (Math.abs(P.sec(after) - want) > 0.05) {
      P.fail('Premiere did not apply the start time to "' + it.name + '" (it reads ' + P.sec(after) + " s).", "FAILED");
    }
    return { item_id: String(it.nodeId), name: it.name, start_time_before: before, start_time: P.sec(after), start_ticks: String(after.ticks) };
  };

  P.fn.set_item_scale_to_frame_size = function (a) {
    var it = media(a);
    var ok = it.setScaleToFrameSize();
    if (ok === false) {
      P.fail('Premiere did not turn on Scale to Frame Size for "' + it.name + '".', "FAILED");
    }
    return {
      item_id: String(it.nodeId),
      name: it.name,
      scale_to_frame_size: true,
      note: "Applies to instances placed on a timeline from now on. The project item itself has no readable flag."
    };
  };

  // ---- proxies ---------------------------------------------------------------------------
  P.fn.get_proxy_info = function (a) {
    return proxyInfo(media(a));
  };

  P.fn.attach_proxy = function (a) {
    var it = media(a);
    var path = P.requireFile(P.need(a, "proxy_path"));
    var ok, info;
    if (
      !P.attempt(function () {
        return !!it.canProxy();
      }, false)
    ) {
      P.fail('"' + it.name + '" cannot take a proxy.', "UNSUPPORTED");
    }
    // OS-native path: attachProxy fails quietly on a forward-slash path. 0 = attach as proxy
    // (1 would replace the full-resolution media, which this tool does not offer).
    ok = it.attachProxy(P.nativePath(path), 0);
    info = proxyInfo(it);
    if (!info.has_proxy) {
      P.fail('Premiere did not attach "' + a.proxy_path + '" to "' + it.name + '" (attachProxy returned ' + ok + ").", "FAILED");
    }
    info.attached = true;
    return info;
  };

  P.fn.detach_proxy = function (a) {
    var it = media(a);
    var before = proxyInfo(it);
    var ok, info;
    if (!before.has_proxy) {
      P.fail('"' + it.name + '" has no proxy attached.', "FAILED");
    }
    ok = it.detachProxy();
    info = proxyInfo(it);
    if (info.has_proxy) {
      P.fail('Premiere did not detach the proxy of "' + it.name + '" (detachProxy returned ' + ok + ").", "FAILED");
    }
    info.detached = true;
    info.proxy_path_before = before.proxy_path;
    return info;
  };

  // ---- offline state --------------------------------------------------------------------
  P.fn.set_item_offline = function (a) {
    var it = media(a);
    var before = linkState(it);
    var ok, out;
    if (!before.offline) {
      ok = it.setOffline();
    }
    out = linkState(it);
    if (!out.offline) {
      P.fail('Premiere did not take "' + it.name + '" offline (setOffline returned ' + ok + ").", "FAILED");
    }
    out.was_offline = before.offline;
    out.media_path_before = before.media_path;
    return out;
  };

  // ---- project-panel metadata ------------------------------------------------------------------
  P.fn.get_item_metadata = function (a) {
    var it = P.item(a);
    var cols = columns(it);
    var all = !!a.include_empty;
    var fields = {};
    var ids = {};
    var n = 0;
    var i;
    for (i = 0; i < cols.length; i++) {
      if (all || cols[i].value !== "") {
        fields[cols[i].name] = cols[i].value;
        ids[cols[i].name] = cols[i].id;
        n++;
      }
    }
    return { item_id: String(it.nodeId), name: it.name, field_count: n, fields: fields, field_ids: ids };
  };

  function resolveColumn(it, field) {
    var want = P.trim(field);
    var cols, i;
    if (/^Column\./.test(want)) {
      return want;
    }
    cols = columns(it);
    for (i = 0; i < cols.length; i++) {
      if (P.lower(cols[i].name) === P.lower(want)) {
        return cols[i].id;
      }
    }
    for (i = 0; i < LOGGING.length; i++) {
      if (LOGGING[i].arg === P.lower(want).replace(/\s+/g, "_")) {
        return LOGGING[i].id;
      }
    }
    P.fail('No Project-panel metadata column named "' + field + '". Use a name or id from get_item_metadata (include_empty=true).', "NOT_FOUND");
  }

  P.fn.set_item_metadata_field = function (a) {
    var it = P.item(a);
    var field = String(P.need(a, "field"));
    var value = String(P.need(a, "value"));
    var id, res;
    xmpLib();
    id = resolveColumn(it, field);
    res = writeProjectMeta(it, [{ id: id, value: value }]);
    if (!res.results[0].applied) {
      P.fail('Premiere did not store "' + value + '" in ' + id + ' (it reads "' + res.results[0].value + '"). The column may be read-only.', "FAILED");
    }
    return { item_id: String(it.nodeId), name: it.name, field: field, field_id: id, value: res.results[0].value };
  };

  P.fn.set_item_logging_fields = function (a) {
    var it = P.item(a);
    var pairs = [];
    var out = { item_id: String(it.nodeId), name: it.name, fields: {} };
    var i, res, bad;
    xmpLib();
    for (i = 0; i < LOGGING.length; i++) {
      if (P.has(a, LOGGING[i].arg)) {
        pairs.push({ id: LOGGING[i].id, value: String(a[LOGGING[i].arg]), arg: LOGGING[i].arg });
      }
    }
    if (pairs.length === 0) {
      P.fail("Pass at least one of description, scene, shot, log_note, tape_name.", "BAD_ARGS");
    }
    res = writeProjectMeta(it, pairs);
    bad = [];
    for (i = 0; i < pairs.length; i++) {
      out.fields[pairs[i].arg] = res.results[i].value;
      if (!res.results[i].applied) {
        bad.push(pairs[i].arg);
      }
    }
    if (bad.length) {
      P.fail("Premiere did not store: " + bad.join(", ") + ".", "FAILED", out.fields);
    }
    return out;
  };

  // ---- XMP -----------------------------------------------------------------------------------
  P.fn.get_item_xmp = function (a) {
    var it = media(a);
    var xmp = itemXmp(it);
    var max = P.has(a, "max_length") ? Number(a.max_length) : 20000;
    var cut = xmp.length > max;
    return { item_id: String(it.nodeId), name: it.name, length: xmp.length, truncated: cut, xmp: cut ? xmp.substring(0, max) : xmp };
  };

  P.fn.set_item_xmp = function (a) {
    var it = media(a);
    var xmp = String(P.need(a, "xmp"));
    var before = itemXmp(it).length;
    var ok;
    // XMPMeta parses arbitrary text as an empty packet, so check the envelope ourselves first.
    if (xmp.indexOf("<x:xmpmeta") < 0 && xmp.indexOf("<rdf:RDF") < 0) {
      P.fail("xmp is not an XMP packet (no x:xmpmeta or rdf:RDF element).", "BAD_ARGS");
    }
    parseXmp(xmp, "xmp");
    ok = it.setXMPMetadata(xmp);
    if (ok === false) {
      P.fail('Premiere rejected the XMP packet for "' + it.name + '".', "FAILED");
    }
    return { item_id: String(it.nodeId), name: it.name, length_before: before, length: itemXmp(it).length };
  };

  function readXmpProperty(x, ns, name) {
    var out = { exists: false, value: null };
    var prop, n, i, items;
    if (!x.doesPropertyExist(ns, name)) {
      return out;
    }
    prop = x.getProperty(ns, name);
    out.exists = true;
    out.value = prop && typeof prop.value !== "undefined" && prop.value !== null ? String(prop.value) : "";
    n = P.attempt(function () {
      return prop.options & XMPConst.PROP_IS_ARRAY ? x.countArrayItems(ns, name) : -1;
    }, -1);
    if (n >= 0) {
      items = [];
      for (i = 1; i <= n; i++) {
        items.push(String(x.getArrayItem(ns, name, i).value));
      }
      out.is_array = true;
      out.items = items;
      out.value = items.length ? items[0] : "";
    }
    return out;
  }

  P.fn.get_item_xmp_property = function (a) {
    var it = media(a);
    var ns = String(P.need(a, "namespace"));
    var name = String(P.need(a, "name"));
    var x = parseXmp(itemXmp(it), "The item's XMP");
    var out;
    try {
      out = readXmpProperty(x, ns, name);
    } catch (e) {
      // An unregistered namespace cannot hold a property.
      out = { exists: false, value: null };
    }
    out.item_id = String(it.nodeId);
    out.item_name = it.name;
    out.namespace = ns;
    out.name = name;
    return out;
  };

  P.fn.set_item_xmp_property = function (a) {
    var it = media(a);
    var ns = String(P.need(a, "namespace"));
    var name = String(P.need(a, "name"));
    var value = String(P.need(a, "value"));
    var x = parseXmp(itemXmp(it), "The item's XMP");
    var prefix, ok, back;
    prefix = P.attempt(function () {
      return XMPMeta.getNamespacePrefix(ns);
    }, "");
    if (!prefix) {
      prefix = XMPMeta.registerNamespace(ns, P.has(a, "prefix") ? String(a.prefix) : "pmcp");
    }
    try {
      if (x.doesPropertyExist(ns, name) && (x.getProperty(ns, name).options & XMPConst.PROP_IS_ARRAY)) {
        P.fail(name + " is an array property; this tool sets simple text properties only.", "UNSUPPORTED");
      }
      x.setProperty(ns, name, value);
    } catch (e) {
      if (e.pmcpCode) {
        throw e;
      }
      P.fail("Could not set " + name + " in " + ns + ": " + e.message, "BAD_ARGS");
    }
    ok = it.setXMPMetadata(x.serialize());
    back = readXmpProperty(parseXmp(itemXmp(it), "The item's XMP"), ns, name);
    if (ok === false || !back.exists || back.value !== value) {
      P.fail('Premiere did not keep the XMP property ' + name + ' on "' + it.name + '".', "FAILED");
    }
    return { item_id: String(it.nodeId), item_name: it.name, namespace: ns, prefix: String(prefix).replace(/:$/, ""), name: name, value: back.value };
  };

  // ---- colour --------------------------------------------------------------------------------
  function overrideList(it) {
    // A property (not a method) in this build, despite its name.
    var list = P.attempt(function () {
      var l = it.getOverrideColorSpaceList;
      return typeof l === "function" ? l.call(it) : l;
    }, null);
    return list && typeof list.length === "number" ? list : [];
  }

  function colorState(it, withList) {
    var out = {
      item_id: String(it.nodeId),
      name: it.name,
      is_color_managed: P.attempt(function () {
        return !!it.isColorManagedMedia();
      }, false),
      color_space: P.attempt(function () {
        return describeColorSpace(it.getColorSpace());
      }, null),
      original_color_space: P.attempt(function () {
        return describeColorSpace(it.getOriginalColorSpace());
      }, null),
      override_color_space: P.attempt(function () {
        return describeColorSpace(it.getOverrideColorSpace());
      }, null),
      embedded_lut_id: P.attempt(function () {
        return String(it.getEmbeddedLUTID());
      }, null),
      input_lut_id: P.attempt(function () {
        return String(it.getInputLUTID());
      }, null)
    };
    var list, i, names;
    out.has_embedded_lut = !!out.embedded_lut_id && out.embedded_lut_id !== ZERO_GUID;
    out.has_input_lut = !!out.input_lut_id && out.input_lut_id !== ZERO_GUID;
    if (withList) {
      list = overrideList(it);
      names = [];
      for (i = 0; i < list.length; i++) {
        names.push(String(list[i].name));
      }
      out.override_color_spaces = names;
    }
    return out;
  }

  P.fn.get_item_color_space = function (a) {
    var it = media(a);
    return colorState(it, !P.has(a, "include_override_list") || !!a.include_override_list);
  };

  P.fn.set_item_color_space_override = function (a) {
    var it = media(a);
    var want = P.lower(P.trim(P.need(a, "color_space")));
    var list = overrideList(it);
    var before = colorState(it, false);
    var pick = null;
    var i, ok, after;
    for (i = 0; i < list.length; i++) {
      if (P.lower(String(list[i].name)) === want) {
        pick = list[i];
        break;
      }
    }
    if (!pick) {
      P.fail('No override colour space named "' + a.color_space + '". Use a name from get_item_color_space.', "NOT_FOUND");
    }
    ok = it.setOverrideColorSpace(pick);
    after = colorState(it, false);
    if (ok === false || !after.color_space || P.lower(after.color_space.name) !== want) {
      P.fail('Premiere did not apply the colour space "' + a.color_space + '" to "' + it.name + '".', "FAILED");
    }
    after.color_space_before = before.color_space;
    return after;
  };

  P.fn.set_item_input_lut = function (a) {
    var it = media(a);
    var path = P.requireFile(P.need(a, "lut_path"));
    var fi = interp(it);
    var before = String(fi.inputLUTID);
    var ret, ok, after;
    ret = fi.setInputLUTFromFilePath(P.nativePath(path));
    ok = it.setFootageInterpretation(fi);
    after = String(interp(it).inputLUTID);
    if (ok === false || after === ZERO_GUID) {
      P.fail('Premiere did not accept the LUT file ' + a.lut_path + ' for "' + it.name + '" (setInputLUTFromFilePath returned "' + ret + '").', "FAILED");
    }
    return { item_id: String(it.nodeId), name: it.name, lut_path: path, input_lut_id_before: before, input_lut_id: after, has_input_lut: true };
  };

  P.fn.clear_item_input_lut = function (a) {
    var it = media(a);
    var fi = interp(it);
    var before = String(fi.inputLUTID);
    var ok, after;
    fi.inputLUTID = ZERO_GUID;
    ok = it.setFootageInterpretation(fi);
    after = String(interp(it).inputLUTID);
    if (ok === false || after !== ZERO_GUID) {
      P.fail('Premiere did not remove the input LUT of "' + it.name + '".', "FAILED");
    }
    return { item_id: String(it.nodeId), name: it.name, input_lut_id_before: before, had_input_lut: before !== ZERO_GUID, input_lut_id: after, has_input_lut: false };
  };

  // ---- source-clip markers ---------------------------------------------------------------------
  var MARKER_TYPES = ["comment", "chapter", "segmentation", "weblink"];

  function markersOf(it) {
    var ms = P.attempt(function () {
      return it.getMarkers();
    }, null);
    if (!ms) {
      P.fail('"' + it.name + '" cannot hold clip markers.', "UNSUPPORTED");
    }
    return ms;
  }

  function allMarkers(ms) {
    var out = [];
    var m = ms.getFirstMarker();
    var guard = 0;
    while (m && guard < 100000) {
      out.push(m);
      m = ms.getNextMarker(m);
      guard++;
    }
    return out;
  }

  function describeMarker(m) {
    var type = P.lower(String(m.type));
    var d = {
      marker_id: String(m.guid),
      name: String(m.name),
      comment: String(m.comments),
      start: P.sec(m.start),
      end: P.sec(m.end),
      duration: P.r(P.sec(m.end) - P.sec(m.start)),
      type: type,
      color_index: P.attempt(function () {
        return m.getColorByIndex();
      }, null)
    };
    if (type === "weblink") {
      d.url = P.attempt(function () {
        return String(m.getWebLinkURL());
      }, null);
      d.frame_target = P.attempt(function () {
        return String(m.getWebLinkFrameTarget());
      }, null);
    }
    return d;
  }

  function findMarker(ms, id) {
    var list = allMarkers(ms);
    var i;
    for (i = 0; i < list.length; i++) {
      if (String(list[i].guid) === String(id)) {
        return list[i];
      }
    }
    P.fail("No clip marker with marker_id " + id, "NOT_FOUND");
  }

  function applyMarkerType(m, a) {
    var type = P.lower(a.type);
    if (P.indexOf(MARKER_TYPES, type) < 0) {
      P.fail("type must be one of: " + MARKER_TYPES.join(", "), "BAD_ARGS");
    }
    if (type === "comment") {
      m.setTypeAsComment();
    } else if (type === "chapter") {
      m.setTypeAsChapter();
    } else if (type === "segmentation") {
      m.setTypeAsSegmentation();
    } else {
      if (!P.has(a, "url")) {
        P.fail('A "weblink" marker needs url.', "BAD_ARGS");
      }
      m.setTypeAsWebLink(String(a.url), P.has(a, "frame_target") ? String(a.frame_target) : "");
    }
  }

  function checkMarkerArgs(a) {
    if (P.has(a, "type")) {
      if (P.indexOf(MARKER_TYPES, P.lower(a.type)) < 0) {
        P.fail("type must be one of: " + MARKER_TYPES.join(", "), "BAD_ARGS");
      }
      if (P.lower(a.type) === "weblink" && !P.has(a, "url")) {
        P.fail('A "weblink" marker needs url.', "BAD_ARGS");
      }
    }
    if (P.has(a, "color_index") && (Number(a.color_index) < 0 || Number(a.color_index) > 7)) {
      P.fail("color_index must be 0-7.", "BAD_ARGS");
    }
  }

  P.fn.add_item_marker = function (a) {
    var it = media(a);
    var ms = markersOf(it);
    var time = Number(P.need(a, "time"));
    var m, out;
    if (isNaN(time) || time < 0) {
      P.fail("time must be 0 or greater.", "BAD_ARGS");
    }
    checkMarkerArgs(a);
    m = ms.createMarker(time);
    if (!m) {
      P.fail('Premiere did not create a marker on "' + it.name + '".', "FAILED");
    }
    if (P.has(a, "name")) {
      m.name = String(a.name);
    }
    if (P.has(a, "comment")) {
      m.comments = String(a.comment);
    }
    if (P.has(a, "duration") && Number(a.duration) > 0) {
      m.end = time + Number(a.duration);
    }
    if (P.has(a, "type")) {
      applyMarkerType(m, a);
    }
    if (P.has(a, "color_index")) {
      m.setColorByIndex(Number(a.color_index));
    }
    out = describeMarker(m);
    out.item_id = String(it.nodeId);
    out.item_name = it.name;
    out.marker_count = ms.numMarkers;
    return out;
  };

  P.fn.list_item_markers = function (a) {
    var it = media(a);
    var list = allMarkers(markersOf(it));
    return { item_id: String(it.nodeId), name: it.name, count: list.length, markers: P.map(list, describeMarker) };
  };

  P.fn.update_item_marker = function (a) {
    var it = media(a);
    var ms = markersOf(it);
    var m = findMarker(ms, P.need(a, "marker_id"));
    var start = P.sec(m.start);
    var dur = P.sec(m.end) - start;
    var newStart = P.has(a, "time") ? Number(a.time) : start;
    var newDur = P.has(a, "duration") ? Number(a.duration) : dur;
    var out;
    checkMarkerArgs(a);
    if (isNaN(newStart) || newStart < 0 || isNaN(newDur) || newDur < 0) {
      P.fail("time and duration must be 0 or greater.", "BAD_ARGS");
    }
    if (P.has(a, "name")) {
      m.name = String(a.name);
    }
    if (P.has(a, "comment")) {
      m.comments = String(a.comment);
    }
    if (P.has(a, "time") || P.has(a, "duration")) {
      // Assigning start moves the whole marker (its duration travels with it), so set it first.
      m.start = newStart;
      m.end = newStart + newDur;
    }
    if (P.has(a, "type")) {
      applyMarkerType(m, a);
    }
    if (P.has(a, "color_index")) {
      m.setColorByIndex(Number(a.color_index));
    }
    // Moving a marker can re-order the collection: read it again by id.
    out = describeMarker(findMarker(ms, a.marker_id));
    out.item_id = String(it.nodeId);
    out.item_name = it.name;
    return out;
  };

  P.fn.delete_item_marker = function (a) {
    var it = media(a);
    var ms = markersOf(it);
    var m = findMarker(ms, P.need(a, "marker_id"));
    var before = ms.numMarkers;
    ms.deleteMarker(m);
    if (ms.numMarkers !== before - 1) {
      P.fail("Premiere did not delete the marker " + a.marker_id, "FAILED");
    }
    return { item_id: String(it.nodeId), name: it.name, deleted: true, marker_id: String(a.marker_id), marker_count: ms.numMarkers };
  };

  P.fn.clear_item_markers = function (a) {
    var it = media(a);
    var ms = markersOf(it);
    var before = ms.numMarkers;
    var guard = 0;
    var m;
    while (ms.numMarkers > 0 && guard < 100000) {
      m = ms.getFirstMarker();
      if (!m) {
        break;
      }
      ms.deleteMarker(m);
      guard++;
    }
    return { item_id: String(it.nodeId), name: it.name, deleted: before - ms.numMarkers, marker_count: ms.numMarkers };
  };
})();
