/*
 * mcp-premiere-pro host library - core helpers.
 *
 * Every tool implementation is a function P.fn.<tool_name>(args) that returns plain data
 * (objects, arrays, strings, numbers, booleans). Throw with P.fail(message, code) on errors.
 *
 * Conventions shared by all tools:
 *   - times are seconds (Number) at the boundary; use P.t(seconds) to build a Time object
 *   - sequences:  {sequence_id} | {sequence_name} | active sequence
 *   - clips:      {clip_id} | {track_type, track_index, clip_index}
 *   - items:      {item_id} | {item_path} | {item_name}
 */
(function () {
  var P = $._pmcp;
  P.fn = {};
  P.version = "1.0.0";
  P.TICKS = 254016000000;

  // ---- errors --------------------------------------------------------------------------
  P.fail = function (message, code, details) {
    var e = new Error(message);
    e.pmcpCode = code || "FAILED";
    e.pmcpDetails = details;
    throw e;
  };

  P.need = function (a, key) {
    if (a === null || typeof a === "undefined" || typeof a[key] === "undefined" || a[key] === null) {
      P.fail("Missing required argument: " + key, "BAD_ARGS");
    }
    return a[key];
  };

  P.has = function (a, key) {
    return a !== null && typeof a !== "undefined" && typeof a[key] !== "undefined" && a[key] !== null;
  };

  /**
   * Host functions that are known to hang Premiere's script engine for good. They are refused
   * before they run. Key = function name, value = why.
   */
  P.blocked = {
    get_project_panel_metadata: "Project.getProjectPanelMetadata() hangs Premiere Pro 26.5's script engine (verified twice on 2026-12-01).",
    set_project_panel_metadata: "Project panel metadata calls hang Premiere Pro 26.5's script engine.",
    add_project_metadata_field: "Project panel metadata calls hang Premiere Pro 26.5's script engine."
  };

  P.dispatch = function (name, json) {
    var out;
    if (P.blocked.hasOwnProperty(name)) {
      return P.json.stringify({ ok: false, error: { code: "UNSUPPORTED", message: P.blocked[name] } });
    }
    try {
      var f = P.fn.hasOwnProperty(name) ? P.fn[name] : null;
      if (typeof f !== "function") {
        out = { ok: false, error: { code: "UNKNOWN_FUNCTION", message: "No host function named " + name } };
      } else {
        var args = json ? P.json.parse(json) : {};
        var data = f(args || {});
        out = { ok: true, data: typeof data === "undefined" ? null : data };
      }
    } catch (e) {
      out = {
        ok: false,
        error: {
          code: e.pmcpCode || "SCRIPT_ERROR",
          message: String(e.message || e),
          line: e.line,
          details: e.pmcpDetails
        }
      };
    }
    return P.json.stringify(out);
  };

  // ---- small ES3 utilities (use these instead of ES5 array/object methods) --------------
  P.each = function (arr, cb) {
    var i;
    for (i = 0; i < arr.length; i++) {
      if (cb(arr[i], i) === false) {
        break;
      }
    }
  };
  P.map = function (arr, cb) {
    var out = [];
    var i;
    for (i = 0; i < arr.length; i++) {
      out.push(cb(arr[i], i));
    }
    return out;
  };
  P.filter = function (arr, cb) {
    var out = [];
    var i;
    for (i = 0; i < arr.length; i++) {
      if (cb(arr[i], i)) {
        out.push(arr[i]);
      }
    }
    return out;
  };
  P.indexOf = function (arr, v) {
    var i;
    for (i = 0; i < arr.length; i++) {
      if (arr[i] === v) {
        return i;
      }
    }
    return -1;
  };
  P.keys = function (obj) {
    var out = [];
    var k;
    for (k in obj) {
      if (obj.hasOwnProperty(k)) {
        out.push(k);
      }
    }
    return out;
  };
  P.trim = function (s) {
    return String(s).replace(/^\s+|\s+$/g, "");
  };
  P.lower = function (s) {
    return String(s).toLowerCase();
  };
  P.isArray = function (v) {
    return v instanceof Array;
  };
  /** Round to 6 decimals so seconds read cleanly in results. */
  P.r = function (n) {
    return Math.round(Number(n) * 1000000) / 1000000;
  };
  /** Run fn and return its value, or fallback if it throws. For optional DOM members. */
  P.attempt = function (fn, fallback) {
    try {
      var v = fn();
      return typeof v === "undefined" ? fallback : v;
    } catch (e) {
      return fallback;
    }
  };
  /** Convert an arbitrary value (possibly a host object) into plain data. */
  P.plain = function (v, depth) {
    var t = typeof v;
    var out, i, k;
    depth = depth || 0;
    if (v === null || t === "undefined") {
      return null;
    }
    if (t === "string" || t === "number" || t === "boolean") {
      return v;
    }
    if (t === "function") {
      return "[function]";
    }
    if (depth > 6) {
      return "[max depth]";
    }
    if (v instanceof Array) {
      out = [];
      for (i = 0; i < v.length; i++) {
        out.push(P.plain(v[i], depth + 1));
      }
      return out;
    }
    if (P.isPlainObject(v)) {
      out = {};
      for (k in v) {
        if (v.hasOwnProperty(k)) {
          out[k] = P.plain(v[k], depth + 1);
        }
      }
      return out;
    }
    // Time-like host objects are common enough to deserve a readable form.
    if (typeof v.ticks !== "undefined" && typeof v.seconds !== "undefined") {
      return { seconds: P.r(v.seconds), ticks: String(v.ticks) };
    }
    return P.attempt(function () {
      return String(v);
    }, "[host object]");
  };

  // ---- time ----------------------------------------------------------------------------
  P.secToTicks = function (sec) {
    return String(Math.round(Number(sec) * P.TICKS));
  };
  P.ticksToSec = function (ticks) {
    return Number(ticks) / P.TICKS;
  };
  /** Build a Premiere Time object from seconds. */
  P.t = function (sec) {
    var t = new Time();
    t.ticks = P.secToTicks(sec);
    return t;
  };
  /** Seconds (rounded) from a Time object, or null. */
  P.sec = function (timeObj) {
    if (timeObj === null || typeof timeObj === "undefined") {
      return null;
    }
    return P.r(P.ticksToSec(timeObj.ticks));
  };
  /** Ticks per frame of a sequence (Number). */
  P.frameTicks = function (seq) {
    return Number(seq.timebase);
  };
  P.fps = function (seq) {
    return P.r(P.TICKS / Number(seq.timebase));
  };
  /** Snap seconds to the nearest frame boundary of the sequence. */
  P.snap = function (seq, sec) {
    var ft = P.frameTicks(seq);
    return (Math.round((Number(sec) * P.TICKS) / ft) * ft) / P.TICKS;
  };
  /**
   * Timecode string in the sequence's own display format, e.g. "00:00:02:15".
   * QE DOM methods (razor, exportFrame*, setCTI, setInPoint, slip, ...) take time in THIS form;
   * they silently ignore ticks strings.
   */
  P.tc = function (seq, sec) {
    return P.t(sec).getFormatted(seq.getSettings().videoFrameRate, seq.videoDisplayFormat);
  };
  P.secToFrames = function (seq, sec) {
    return Math.round((Number(sec) * P.TICKS) / P.frameTicks(seq));
  };
  P.framesToSec = function (seq, frames) {
    return (Number(frames) * P.frameTicks(seq)) / P.TICKS;
  };

  // ---- app / project -------------------------------------------------------------------
  P.hasProject = function () {
    return P.attempt(function () {
      return !!(app.project && app.project.rootItem);
    }, false);
  };
  P.project = function () {
    if (!P.hasProject()) {
      P.fail("No project is open in Premiere Pro.", "NO_PROJECT");
    }
    return app.project;
  };
  /** The QE DOM (undocumented but stable): razor, ripple, effects by name, speed, frame export. */
  P.qe = function () {
    app.enableQE();
    if (typeof qe === "undefined" || !qe) {
      P.fail("The QE DOM is not available in this Premiere Pro build.", "NO_QE");
    }
    return qe;
  };

  // ---- sequences -----------------------------------------------------------------------
  P.sequences = function () {
    var proj = P.project();
    var out = [];
    var i;
    for (i = 0; i < proj.sequences.numSequences; i++) {
      out.push(proj.sequences[i]);
    }
    return out;
  };
  /** Resolve the sequence a tool should act on. */
  P.seq = function (a) {
    var proj = P.project();
    var all, i, hits;
    if (P.has(a, "sequence_id")) {
      all = P.sequences();
      for (i = 0; i < all.length; i++) {
        if (String(all[i].sequenceID) === String(a.sequence_id)) {
          return all[i];
        }
      }
      P.fail("No sequence with sequence_id " + a.sequence_id, "NOT_FOUND");
    }
    if (P.has(a, "sequence_name")) {
      all = P.sequences();
      hits = [];
      for (i = 0; i < all.length; i++) {
        if (all[i].name === a.sequence_name) {
          hits.push(all[i]);
        }
      }
      if (hits.length === 0) {
        P.fail('No sequence named "' + a.sequence_name + '"', "NOT_FOUND");
      }
      return hits[0];
    }
    if (!proj.activeSequence) {
      P.fail("There is no active sequence. Open one or pass sequence_id / sequence_name.", "NO_SEQUENCE");
    }
    return proj.activeSequence;
  };
  /** Make a sequence the active one (needed before any QE call on it). */
  P.activate = function (seq) {
    var proj = P.project();
    var cur = proj.activeSequence;
    if (!cur || String(cur.sequenceID) !== String(seq.sequenceID)) {
      proj.openSequence(seq.sequenceID);
      if (!proj.activeSequence || String(proj.activeSequence.sequenceID) !== String(seq.sequenceID)) {
        proj.activeSequence = seq;
      }
    }
    return seq;
  };
  /** QE counterpart of a sequence. Activates the sequence first. */
  P.qeSeq = function (seq) {
    var q = P.qe();
    P.activate(seq);
    var qs = q.project.getActiveSequence();
    if (!qs) {
      P.fail("QE could not resolve the active sequence.", "NO_QE");
    }
    return qs;
  };
  P.describeSeq = function (seq) {
    var proj = app.project;
    return {
      sequence_id: String(seq.sequenceID),
      name: seq.name,
      is_active: !!(proj.activeSequence && String(proj.activeSequence.sequenceID) === String(seq.sequenceID)),
      duration: P.sec(seq.end ? { ticks: seq.end } : null),
      fps: P.fps(seq),
      width: seq.frameSizeHorizontal,
      height: seq.frameSizeVertical,
      video_tracks: seq.videoTracks.numTracks,
      audio_tracks: seq.audioTracks.numTracks,
      item_id: P.attempt(function () {
        return seq.projectItem.nodeId;
      }, null)
    };
  };

  // ---- tracks --------------------------------------------------------------------------
  P.trackType = function (v) {
    var s = P.lower(typeof v === "undefined" || v === null ? "video" : v);
    if (s === "video" || s === "v") {
      return "video";
    }
    if (s === "audio" || s === "a") {
      return "audio";
    }
    P.fail('track_type must be "video" or "audio"', "BAD_ARGS");
  };
  P.tracks = function (seq, type) {
    return P.trackType(type) === "video" ? seq.videoTracks : seq.audioTracks;
  };
  P.track = function (seq, type, index) {
    var coll = P.tracks(seq, type);
    var i = Number(typeof index === "undefined" || index === null ? 0 : index);
    if (isNaN(i) || i < 0 || i >= coll.numTracks) {
      P.fail(P.trackType(type) + " track index " + index + " is out of range (sequence has " + coll.numTracks + ").", "NOT_FOUND");
    }
    return coll[i];
  };
  P.qeTrack = function (seq, type, index) {
    var qs = P.qeSeq(seq);
    var qt = P.trackType(type) === "video" ? qs.getVideoTrackAt(Number(index)) : qs.getAudioTrackAt(Number(index));
    if (!qt) {
      P.fail("QE could not resolve " + P.trackType(type) + " track " + index, "NOT_FOUND");
    }
    return qt;
  };

  // ---- clips ---------------------------------------------------------------------------
  /** Visit every clip of a sequence: cb(clip, trackType, trackIndex, clipIndex, track). Return false to stop. */
  P.eachClip = function (seq, cb, onlyType) {
    var types = onlyType ? [P.trackType(onlyType)] : ["video", "audio"];
    var ti, coll, i, j, tr;
    for (ti = 0; ti < types.length; ti++) {
      coll = P.tracks(seq, types[ti]);
      for (i = 0; i < coll.numTracks; i++) {
        tr = coll[i];
        for (j = 0; j < tr.clips.numItems; j++) {
          if (cb(tr.clips[j], types[ti], i, j, tr) === false) {
            return;
          }
        }
      }
    }
  };
  /**
   * Resolve a clip reference. Returns {clip, track, track_type, track_index, clip_index}.
   * prefix lets a tool take two clips: P.clipRef(seq, a, "source_") reads source_clip_id etc.
   */
  P.clipRef = function (seq, a, prefix) {
    var p = prefix || "";
    var found = null;
    var type, tr, ci;
    if (P.has(a, p + "clip_id")) {
      P.eachClip(seq, function (c, tt, ti, cix, track) {
        if (String(c.nodeId) === String(a[p + "clip_id"])) {
          found = { clip: c, track: track, track_type: tt, track_index: ti, clip_index: cix };
          return false;
        }
      });
      if (!found) {
        P.fail("No clip with " + p + "clip_id " + a[p + "clip_id"] + " in sequence " + seq.name, "NOT_FOUND");
      }
      return found;
    }
    if (!P.has(a, p + "clip_index")) {
      P.fail("Pass " + p + "clip_id, or " + p + "track_type + " + p + "track_index + " + p + "clip_index.", "BAD_ARGS");
    }
    type = P.trackType(a[p + "track_type"]);
    tr = P.track(seq, type, a[p + "track_index"]);
    ci = Number(a[p + "clip_index"]);
    if (isNaN(ci) || ci < 0 || ci >= tr.clips.numItems) {
      P.fail("clip_index " + a[p + "clip_index"] + " is out of range (track has " + tr.clips.numItems + " clips).", "NOT_FOUND");
    }
    return { clip: tr.clips[ci], track: tr, track_type: type, track_index: Number(a[p + "track_index"] || 0), clip_index: ci };
  };
  P.clip = function (seq, a, prefix) {
    return P.clipRef(seq, a, prefix).clip;
  };
  /** QE counterpart of a resolved clip reference (QE tracks also list gaps, so match by start time). */
  P.qeClip = function (seq, ref) {
    var qt = P.qeTrack(seq, ref.track_type, ref.track_index);
    var want = Number(ref.clip.start.ticks);
    var tol = P.frameTicks(seq) / 2;
    var i, it;
    for (i = 0; i < qt.numItems; i++) {
      it = qt.getItemAt(i);
      if (!it || String(it.type) === "Empty") {
        continue;
      }
      if (Math.abs(Number(it.start.ticks) - want) <= tol) {
        return it;
      }
    }
    P.fail("QE could not find the clip starting at " + P.sec(ref.clip.start) + " s on " + ref.track_type + " track " + ref.track_index, "NOT_FOUND");
  };
  P.describeClip = function (c, trackType, trackIndex, clipIndex) {
    return {
      clip_id: String(c.nodeId),
      name: c.name,
      track_type: trackType,
      track_index: trackIndex,
      clip_index: clipIndex,
      start: P.sec(c.start),
      end: P.sec(c.end),
      duration: P.sec(c.duration),
      in_point: P.sec(c.inPoint),
      out_point: P.sec(c.outPoint),
      media_type: c.mediaType,
      disabled: P.attempt(function () {
        return !!c.disabled;
      }, false),
      selected: P.attempt(function () {
        return !!c.isSelected();
      }, false),
      speed: P.attempt(function () {
        return c.getSpeed();
      }, 1),
      reversed: P.attempt(function () {
        return !!c.isSpeedReversed();
      }, false),
      item_id: P.attempt(function () {
        return c.projectItem ? String(c.projectItem.nodeId) : null;
      }, null)
    };
  };
  P.describeRef = function (ref) {
    return P.describeClip(ref.clip, ref.track_type, ref.track_index, ref.clip_index);
  };

  // ---- project items -------------------------------------------------------------------
  /**
   * A search (smart) bin reports type BIN, but its children are the real items that live elsewhere
   * in the tree (same nodeId, real treePath). It is recognised by a child whose treePath is not
   * under the bin's own treePath. An EMPTY search bin cannot be told apart this way; that is harmless
   * for walking because it has nothing to descend into.
   */
  P.isSearchBin = function (it) {
    return P.attempt(function () {
      if (it.type !== ProjectItemType.BIN || !it.children || it.children.numItems === 0) {
        return false;
      }
      var ownPath = it.treePath;
      var childPath = it.children[0].treePath;
      // Without real tree paths there is nothing to compare: treat it as an ordinary bin.
      if (typeof ownPath !== "string" || typeof childPath !== "string" || ownPath === "" || childPath === "") {
        return false;
      }
      var own = ownPath + "\\";
      return childPath.substring(0, own.length) !== own;
    }, false);
  };
  P.itemKind = function (it) {
    var t = it.type;
    if (t === ProjectItemType.BIN) {
      return "bin";
    }
    if (t === ProjectItemType.ROOT) {
      return "root";
    }
    if (
      P.attempt(function () {
        return it.isSequence();
      }, false)
    ) {
      return "sequence";
    }
    if (t === ProjectItemType.FILE) {
      return "file";
    }
    return "clip";
  };
  /**
   * Depth-first walk of the real bin tree: cb(item, path, depth, parent). Return false to stop the
   * whole walk. Search bins are visited themselves but never descended into, so every item is seen
   * once, at its real path.
   */
  P.walk = function (root, cb, maxDepth) {
    var stop = false;
    function visit(node, prefix, depth) {
      var i, child, p;
      if (!node.children) {
        return;
      }
      for (i = 0; i < node.children.numItems; i++) {
        if (stop) {
          return;
        }
        child = node.children[i];
        p = prefix ? prefix + "/" + child.name : child.name;
        if (cb(child, p, depth, node) === false) {
          stop = true;
          return;
        }
        if (child.type === ProjectItemType.BIN && !P.isSearchBin(child) && (typeof maxDepth === "undefined" || depth < maxDepth)) {
          visit(child, p, depth + 1);
        }
      }
    }
    visit(root, "", 0);
  };
  /**
   * Resolve a project item from {item_id} | {item_path} | {item_name}.
   * prefix lets a tool take two items: P.item(a, "bin_") reads bin_id / bin_path / bin_name.
   */
  P.item = function (a, prefix) {
    var proj = P.project();
    var p = typeof prefix === "string" ? prefix : "item_";
    var found = null;
    var key, want;
    if (P.has(a, p + "id")) {
      key = "id";
    } else if (P.has(a, p + "path")) {
      key = "path";
    } else if (P.has(a, p + "name")) {
      key = "name";
    } else {
      P.fail("Pass " + p + "id, " + p + "path or " + p + "name.", "BAD_ARGS");
    }
    want = String(a[p + key]);
    if (key === "path") {
      want = want.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    }
    P.walk(proj.rootItem, function (it, path) {
      // No nested ternaries here: ExtendScript mis-associates a ? x : b ? y : z.
      var hit;
      if (key === "id") {
        hit = String(it.nodeId) === want;
      } else if (key === "path") {
        hit = path === want;
      } else {
        hit = it.name === want;
      }
      if (hit) {
        found = it;
        return false;
      }
    });
    if (!found) {
      P.fail("No project item with " + p + key + ' "' + want + '"', "NOT_FOUND");
    }
    return found;
  };
  /** Resolve a bin; the project root when no bin_* argument is given. */
  P.bin = function (a, prefix) {
    var p = typeof prefix === "string" ? prefix : "bin_";
    var it;
    if (!P.has(a, p + "id") && !P.has(a, p + "path") && !P.has(a, p + "name")) {
      return P.project().rootItem;
    }
    it = P.item(a, p);
    if (it.type !== ProjectItemType.BIN) {
      P.fail('"' + it.name + '" is not a bin.', "BAD_ARGS");
    }
    return it;
  };
  P.itemPath = function (it) {
    var out = null;
    P.walk(P.project().rootItem, function (x, path) {
      if (String(x.nodeId) === String(it.nodeId)) {
        out = path;
        return false;
      }
    });
    return out;
  };
  P.describeItem = function (it, path) {
    var kind = P.itemKind(it);
    var d = {
      item_id: String(it.nodeId),
      name: it.name,
      kind: kind,
      path: typeof path === "string" ? path : P.itemPath(it)
    };
    if (kind === "bin") {
      d.children = it.children ? it.children.numItems : 0;
      if (P.isSearchBin(it)) {
        d.search_bin = true;
      }
    } else {
      d.media_path = P.attempt(function () {
        return it.getMediaPath() || null;
      }, null);
      d.offline = P.attempt(function () {
        return !!it.isOffline();
      }, false);
    }
    return d;
  };

  // ---- files ---------------------------------------------------------------------------
  P.fsPath = function (p) {
    return String(p).replace(/\\/g, "/");
  };
  P.isWindows = function () {
    return String($.os).indexOf("Windows") >= 0;
  };
  /** OS-native path. QE DOM file arguments need backslashes on Windows; the standard DOM accepts either. */
  P.nativePath = function (p) {
    return P.isWindows() ? String(p).replace(/\//g, "\\") : String(p);
  };
  P.fileExists = function (p) {
    return new File(P.fsPath(p)).exists;
  };
  P.requireFile = function (p) {
    if (!P.fileExists(p)) {
      P.fail("File not found: " + p, "FILE_NOT_FOUND");
    }
    return P.fsPath(p);
  };
  P.readText = function (p) {
    var f = new File(P.fsPath(p));
    var s;
    if (!f.exists) {
      P.fail("File not found: " + p, "FILE_NOT_FOUND");
    }
    f.encoding = "UTF-8";
    f.open("r");
    s = f.read();
    f.close();
    return s;
  };
  P.writeText = function (p, text) {
    var f = new File(P.fsPath(p));
    f.encoding = "UTF-8";
    if (!f.open("w")) {
      P.fail("Cannot write file: " + p, "FILE_WRITE_FAILED");
    }
    f.write(text);
    f.close();
    return P.fsPath(p);
  };

  // ---- reflection (for inspect_dom_object and development) -----------------------------
  function methodSignature(info) {
    var args = [];
    var j, arg;
    try {
      if (info.arguments) {
        for (j = 0; j < info.arguments.length; j++) {
          arg = info.arguments[j];
          args.push(String(arg.name) + (arg.dataType && String(arg.dataType) !== "undefined" ? ":" + String(arg.dataType) : ""));
        }
      }
    } catch (e) {}
    return String(info.name) + "(" + args.join(", ") + ")";
  }

  P.inspect = function (obj, withValues, maxItems) {
    var out = { type: typeof obj, class_name: null, properties: [], methods: [] };
    var limit = maxItems || 300;
    var i, info, entry, val;
    if (obj === null || typeof obj === "undefined") {
      out.type = obj === null ? "null" : "undefined";
      return out;
    }
    if (typeof obj !== "object" && typeof obj !== "function") {
      out.value = obj;
      return out;
    }
    if (!obj.reflect) {
      out.value = P.plain(obj);
      return out;
    }
    out.class_name = obj.reflect.name;
    for (i = 0; i < obj.reflect.properties.length && i < limit; i++) {
      info = obj.reflect.properties[i];
      if (String(info.name) === "__proto__" || String(info.name) === "reflect") {
        continue;
      }
      entry = { name: String(info.name), data_type: String(info.dataType) };
      if (withValues && /^(userGuid|anywhere)$|token|password|credential/i.test(String(info.name))) {
        // The user's Adobe account id and auth members are never returned by reflection.
        entry.value = "[redacted]";
      } else if (withValues) {
        try {
          val = obj[info.name];
          entry.value = typeof val === "object" && val !== null ? "[" + (val.reflect ? val.reflect.name : "object") + "]" : val;
        } catch (e) {
          entry.value = "[error: " + e.message + "]";
        }
      }
      out.properties.push(entry);
    }
    for (i = 0; i < obj.reflect.methods.length && i < limit; i++) {
      out.methods.push(methodSignature(obj.reflect.methods[i]));
    }
    return out;
  };
})();
