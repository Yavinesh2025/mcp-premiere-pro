/*
 * mcp-premiere-pro host library - group "markers": markers on a sequence's timeline.
 *
 * Verified live on Premiere Pro 26.5.2:
 *   - markers.createMarker(startSeconds, name, durationSeconds, comments) takes all four arguments
 *   - marker.start / marker.end accept a NUMBER of seconds (a Time object or a ticks string throws
 *     "Illegal Parameter type"); setting start moves the marker and keeps its duration
 *   - a marker whose colour was never set shows its type's default colour (comment 0, chapter 1,
 *     segmentation 2, web link 3) and follows type changes; once setColorByIndex() was called
 *     (even with the default value) the colour stays through setTypeAs*(). changeType() below
 *     therefore always writes the colour so the result does not depend on that hidden state
 *   - setTypeAsWebLink(url, "") accepts an empty frame target; getWebLinkURL() is null on other types
 *   - setColorByIndex accepts 0-7; larger values clamp to 7 and -1 is stored as -1, so it is validated here
 *   - the collection is always in time order; marker.guid survives renames and moves
 *   - marker times and the player position are measured from the start of the timeline and ignore
 *     the sequence's start timecode (zeroPoint)
 */
(function () {
  var P = $._pmcp;

  var COLORS = ["green", "red", "purple", "orange", "yellow", "white", "blue", "cyan"];
  var TYPES = ["comment", "chapter", "segmentation", "web_link"];
  var TYPE_COLOR = { comment: 0, chapter: 1, segmentation: 2, web_link: 3 };
  var MAX_BATCH = 2000;
  var EPS = 0.0005;

  // ---- value helpers ---------------------------------------------------------------------
  function colorIndex(v) {
    var n;
    if (typeof v === "number" || /^\s*-?\d+\s*$/.test(String(v))) {
      n = Number(v);
      if (n !== Math.floor(n) || n < 0 || n >= COLORS.length) {
        P.fail("color index must be an integer from 0 to " + (COLORS.length - 1) + " (see list_marker_colors).", "BAD_ARGS");
      }
      return n;
    }
    n = P.indexOf(COLORS, P.lower(P.trim(v)));
    if (n < 0) {
      P.fail('Unknown marker colour "' + v + '". Use an index 0-7 or one of: ' + COLORS.join(", ") + ".", "BAD_ARGS");
    }
    return n;
  }

  function squash(v) {
    return P.lower(String(v)).replace(/[\s_\-]+/g, "");
  }

  function typeIn(v) {
    var s = squash(v);
    if (s === "weblink") {
      return "web_link";
    }
    if (s === "comment" || s === "chapter" || s === "segmentation") {
      return s;
    }
    P.fail('Unknown marker type "' + v + '". Use one of: ' + TYPES.join(", ") + ".", "BAD_ARGS");
  }

  function typeOut(raw) {
    var s = squash(raw);
    return s === "weblink" ? "web_link" : s;
  }

  function num(v, what, min) {
    var n = Number(v);
    if (typeof v === "boolean" || v === "" || isNaN(n) || n === Infinity || n === -Infinity) {
      P.fail(what + " must be a number.", "BAD_ARGS");
    }
    if (typeof min === "number" && n < min) {
      P.fail(what + " must be at least " + min + ".", "BAD_ARGS");
    }
    return n;
  }

  function seqInfo(seq) {
    return { sequence_id: String(seq.sequenceID), sequence_name: seq.name };
  }

  function playhead(seq) {
    return P.sec(seq.getPlayerPosition());
  }

  function seqEnd(seq) {
    return P.r(P.ticksToSec(seq.end));
  }

  /** Returns a function seconds -> timecode string as the timeline shows it (start timecode included). */
  function timecoder(seq) {
    var rate = null;
    var fmt = null;
    var zero = 0;
    try {
      rate = seq.getSettings().videoFrameRate;
      fmt = seq.videoDisplayFormat;
      zero = Number(seq.zeroPoint) || 0;
    } catch (e) {
      rate = null;
    }
    return function (sec) {
      if (rate === null) {
        return null;
      }
      return P.attempt(function () {
        var t = new Time();
        t.ticks = String(Math.round(Number(sec) * P.TICKS) + zero);
        return String(t.getFormatted(rate, fmt));
      }, null);
    };
  }

  // ---- collection access -----------------------------------------------------------------
  /** Every marker of the sequence, in time order. */
  function allMarkers(seq) {
    var mk = seq.markers;
    var out = [];
    var guard = 0;
    var max, m;
    if (!mk) {
      return out;
    }
    max = Number(mk.numMarkers) + 10;
    m = mk.getFirstMarker();
    while (m && guard < max) {
      out.push(m);
      m = mk.getNextMarker(m);
      guard++;
    }
    return out;
  }

  function describe(m, index, tc) {
    var start = P.sec(m.start);
    var end = P.sec(m.end);
    var type = typeOut(m.type);
    var ci = Number(m.getColorByIndex());
    var d = {
      marker_id: String(m.guid),
      index: index,
      name: String(m.name || ""),
      comment: String(m.comments || ""),
      time: start,
      end: end,
      duration: P.r(end - start),
      timecode: tc ? tc(start) : null,
      type: type,
      color_index: ci,
      color: ci >= 0 && ci < COLORS.length ? COLORS[ci] : null
    };
    if (type === "web_link") {
      d.url = P.attempt(function () {
        return m.getWebLinkURL() || "";
      }, "");
      d.frame_target = P.attempt(function () {
        return m.getWebLinkFrameTarget() || "";
      }, "");
    }
    return d;
  }

  /** Describe the markers with the given ids, read fresh from the sequence, in time order. */
  function describeIds(seq, ids) {
    var want = {};
    var list = allMarkers(seq);
    var tc = timecoder(seq);
    var out = [];
    var i;
    for (i = 0; i < ids.length; i++) {
      want[String(ids[i])] = true;
    }
    for (i = 0; i < list.length; i++) {
      if (want.hasOwnProperty(String(list[i].guid))) {
        out.push(describe(list[i], i, tc));
      }
    }
    return out;
  }

  /** One marker described fresh (with its current index) plus the sequence it lives in. */
  function describeOne(seq, id) {
    var got = describeIds(seq, [id]);
    var d, info;
    if (!got.length) {
      P.fail("The marker " + id + " is no longer in sequence " + seq.name, "FAILED");
    }
    d = got[0];
    info = seqInfo(seq);
    d.sequence_id = info.sequence_id;
    d.sequence_name = info.sequence_name;
    return d;
  }

  /** Resolve one marker from {marker_id} | {marker_index}. Returns {marker, index, list}. */
  function resolve(seq, a) {
    var list = allMarkers(seq);
    var i, idx;
    if (P.has(a, "marker_id")) {
      for (i = 0; i < list.length; i++) {
        if (String(list[i].guid) === String(a.marker_id)) {
          return { marker: list[i], index: i, list: list };
        }
      }
      P.fail("No marker with marker_id " + a.marker_id + " in sequence " + seq.name, "NOT_FOUND");
    }
    if (P.has(a, "marker_index")) {
      idx = Number(a.marker_index);
      if (isNaN(idx) || idx !== Math.floor(idx) || idx < 0 || idx >= list.length) {
        P.fail("marker_index " + a.marker_index + " is out of range (sequence " + seq.name + " has " + list.length + " markers).", "NOT_FOUND");
      }
      return { marker: list[idx], index: idx, list: list };
    }
    P.fail("Pass marker_id or marker_index.", "BAD_ARGS");
  }

  // ---- filters ---------------------------------------------------------------------------
  function buildFilter(a) {
    var f = { active: false, type: null, color: null, from: null, to: null, text: null };
    if (P.has(a, "type")) {
      f.type = typeIn(a.type);
      f.active = true;
    }
    if (P.has(a, "color")) {
      f.color = colorIndex(a.color);
      f.active = true;
    }
    if (P.has(a, "from_time")) {
      f.from = num(a.from_time, "from_time");
      f.active = true;
    }
    if (P.has(a, "to_time")) {
      f.to = num(a.to_time, "to_time");
      f.active = true;
    }
    if (P.has(a, "text") && String(a.text) !== "") {
      f.text = P.lower(a.text);
      f.active = true;
    }
    return f;
  }

  function matches(m, f) {
    var s;
    if (!f.active) {
      return true;
    }
    if (f.type !== null && typeOut(m.type) !== f.type) {
      return false;
    }
    if (f.color !== null && Number(m.getColorByIndex()) !== f.color) {
      return false;
    }
    if (f.from !== null || f.to !== null) {
      s = P.sec(m.start);
      if (f.from !== null && s < f.from - EPS) {
        return false;
      }
      if (f.to !== null && s > f.to + EPS) {
        return false;
      }
    }
    if (f.text !== null) {
      if (P.lower(m.name || "").indexOf(f.text) < 0 && P.lower(m.comments || "").indexOf(f.text) < 0) {
        return false;
      }
    }
    return true;
  }

  /**
   * Markers chosen by {marker_ids} and/or the filter arguments (both narrow the set).
   * Returns {list, hits: [{marker, index}], narrowed}. Unknown ids are an error.
   */
  function select(seq, a) {
    var list = allMarkers(seq);
    var f = buildFilter(a);
    var ids = null;
    var hits = [];
    var missing = [];
    var i, g, k;
    if (P.has(a, "marker_ids")) {
      if (!P.isArray(a.marker_ids)) {
        P.fail("marker_ids must be an array of marker ids.", "BAD_ARGS");
      }
      ids = {};
      for (i = 0; i < a.marker_ids.length; i++) {
        ids[String(a.marker_ids[i])] = false;
      }
    }
    for (i = 0; i < list.length; i++) {
      if (ids) {
        g = String(list[i].guid);
        if (!ids.hasOwnProperty(g)) {
          continue;
        }
        ids[g] = true;
      }
      if (matches(list[i], f)) {
        hits.push({ marker: list[i], index: i });
      }
    }
    if (ids) {
      for (k in ids) {
        if (ids.hasOwnProperty(k) && ids[k] === false) {
          missing.push(k);
        }
      }
      if (missing.length) {
        P.fail("No marker in sequence " + seq.name + " with marker_id: " + missing.join(", "), "NOT_FOUND");
      }
    }
    return { list: list, hits: hits, narrowed: f.active || ids !== null };
  }

  // ---- creation --------------------------------------------------------------------------
  /** Validate a marker description before anything is created. */
  function normSpec(s, where) {
    var o = {};
    var w = where ? where + ": " : "";
    if (s === null || typeof s !== "object") {
      P.fail(w + "a marker must be an object with at least a time.", "BAD_ARGS");
    }
    if (!P.has(s, "time")) {
      P.fail(w + "time is required.", "BAD_ARGS");
    }
    o.time = num(s.time, w + "time", 0);
    o.name = P.has(s, "name") ? String(s.name) : "";
    o.comment = P.has(s, "comment") ? String(s.comment) : "";
    o.duration = P.has(s, "duration") ? num(s.duration, w + "duration", 0) : 0;
    o.type = P.has(s, "type") ? typeIn(s.type) : "comment";
    o.color = P.has(s, "color") ? colorIndex(s.color) : null;
    o.url = P.has(s, "url") ? String(s.url) : null;
    o.frame_target = P.has(s, "frame_target") ? String(s.frame_target) : "";
    if (o.type === "web_link" && !o.url) {
      P.fail(w + 'a web_link marker needs "url".', "BAD_ARGS");
    }
    return o;
  }

  function setType(m, type, url, frameTarget) {
    if (type === "chapter") {
      m.setTypeAsChapter();
    } else if (type === "segmentation") {
      m.setTypeAsSegmentation();
    } else if (type === "web_link") {
      m.setTypeAsWebLink(String(url), String(frameTarget || ""));
    } else {
      m.setTypeAsComment();
    }
    if (typeOut(m.type) !== type) {
      P.fail("Premiere Pro did not change the marker type to " + type + " (it is " + typeOut(m.type) + ").", "FAILED");
    }
  }

  function create(seq, o) {
    var m = seq.markers.createMarker(o.time, o.name, o.duration, o.comment);
    if (!m) {
      P.fail("Premiere Pro did not create a marker at " + o.time + " s.", "FAILED");
    }
    if (o.type !== "comment") {
      setType(m, o.type, o.url, o.frame_target);
    }
    if (o.color !== null) {
      m.setColorByIndex(o.color);
    }
    return m;
  }

  function createAll(seq, specs) {
    var ids = [];
    var i;
    for (i = 0; i < specs.length; i++) {
      ids.push(String(create(seq, specs[i]).guid));
    }
    return ids;
  }

  function checkBatch(n, what) {
    if (n > MAX_BATCH) {
      P.fail(what + " would create " + n + " markers; the limit per call is " + MAX_BATCH + ".", "BAD_ARGS");
    }
  }

  /** True when a marker of the list already starts within half a frame of sec. */
  function occupied(seq, list, sec) {
    var tol = P.frameTicks(seq) / P.TICKS / 2;
    var i;
    for (i = 0; i < list.length; i++) {
      if (Math.abs(P.sec(list[i].start) - sec) < tol) {
        return true;
      }
    }
    return false;
  }

  /** Optional colour/type/url arguments shared by the generator tools, validated up front. */
  function styleArgs(a) {
    var st = {
      type: P.has(a, "type") ? typeIn(a.type) : "comment",
      color: P.has(a, "color") ? colorIndex(a.color) : null,
      url: P.has(a, "url") ? String(a.url) : null,
      frame_target: P.has(a, "frame_target") ? String(a.frame_target) : "",
      comment: P.has(a, "comment") ? String(a.comment) : ""
    };
    if (st.type === "web_link" && !st.url) {
      P.fail('type "web_link" needs "url".', "BAD_ARGS");
    }
    return st;
  }

  // ---- add -------------------------------------------------------------------------------
  P.fn.add_marker = function (a) {
    var seq = P.seq(a);
    var time = P.has(a, "time") ? num(a.time, "time", 0) : playhead(seq);
    var spec, m;
    if (a.snap_to_frame) {
      time = P.snap(seq, time);
    }
    spec = normSpec({ time: time, name: a.name, comment: a.comment, duration: a.duration, type: a.type, color: a.color, url: a.url, frame_target: a.frame_target });
    m = create(seq, spec);
    return describeOne(seq, String(m.guid));
  };

  P.fn.add_markers = function (a) {
    var seq = P.seq(a);
    var input = P.need(a, "markers");
    var offset = P.has(a, "time_offset") ? num(a.time_offset, "time_offset") : 0;
    var specs = [];
    var i, s, ids, out;
    if (!P.isArray(input) || input.length === 0) {
      P.fail("markers must be a non-empty array.", "BAD_ARGS");
    }
    checkBatch(input.length, "add_markers");
    for (i = 0; i < input.length; i++) {
      s = normSpec(input[i], "markers[" + i + "]");
      s.time = s.time + offset;
      if (s.time < 0) {
        P.fail("markers[" + i + "]: time + time_offset is negative (" + P.r(s.time) + " s).", "BAD_ARGS");
      }
      specs.push(s);
    }
    ids = createAll(seq, specs);
    out = seqInfo(seq);
    out.added = ids.length;
    out.total = Number(seq.markers.numMarkers);
    out.markers = describeIds(seq, ids);
    return out;
  };

  P.fn.add_markers_at_clip_starts = function (a) {
    var seq = P.seq(a);
    var type = P.trackType(a.track_type);
    var index = P.has(a, "track_index") ? Number(a.track_index) : 0;
    var track = P.track(seq, type, index);
    var st = styleArgs(a);
    var prefix = P.has(a, "name_prefix") ? String(a.name_prefix) : "";
    var existing = a.skip_existing ? allMarkers(seq) : [];
    var specs = [];
    var skipped = 0;
    var i, c, start, ids, out;
    for (i = 0; i < track.clips.numItems; i++) {
      c = track.clips[i];
      start = P.sec(c.start);
      if (start < 0) {
        continue;
      }
      if (a.skip_existing && occupied(seq, existing, start)) {
        skipped++;
        continue;
      }
      specs.push({
        time: start,
        name: prefix + String(c.name || ""),
        comment: st.comment,
        duration: a.span_clips ? Math.max(0, P.sec(c.end) - start) : 0,
        type: st.type,
        color: st.color,
        url: st.url,
        frame_target: st.frame_target
      });
    }
    checkBatch(specs.length, "add_markers_at_clip_starts");
    ids = createAll(seq, specs);
    out = seqInfo(seq);
    out.track_type = type;
    out.track_index = index;
    out.clips = Number(track.clips.numItems);
    out.added = ids.length;
    out.skipped_existing = skipped;
    out.markers = describeIds(seq, ids);
    return out;
  };

  P.fn.add_markers_at_interval = function (a) {
    var seq = P.seq(a);
    var interval = num(P.need(a, "interval"), "interval");
    var start = P.has(a, "start") ? num(a.start, "start", 0) : 0;
    var end = P.has(a, "end") ? num(a.end, "end", 0) : seqEnd(seq);
    var st = styleArgs(a);
    var prefix = P.has(a, "name_prefix") ? String(a.name_prefix) : "Marker ";
    var first = P.has(a, "start_number") ? num(a.start_number, "start_number") : 1;
    var snap = !(a.snap_to_frames === false);
    var existing = a.skip_existing ? allMarkers(seq) : [];
    var specs = [];
    var skipped = 0;
    var count, i, time, ids, out;
    if (interval <= 0) {
      P.fail("interval must be greater than 0 seconds.", "BAD_ARGS");
    }
    if (end < start) {
      P.fail("end (" + end + " s) is before start (" + start + " s).", "BAD_ARGS");
    }
    count = Math.floor((end - start) / interval + 0.000001) + 1;
    checkBatch(count, "add_markers_at_interval");
    for (i = 0; i < count; i++) {
      time = start + i * interval;
      if (snap) {
        time = P.snap(seq, time);
      }
      if (a.skip_existing && occupied(seq, existing, time)) {
        skipped++;
        continue;
      }
      specs.push({
        time: time,
        name: a.number_names === false ? prefix : prefix + (first + i),
        comment: st.comment,
        duration: 0,
        type: st.type,
        color: st.color,
        url: st.url,
        frame_target: st.frame_target
      });
    }
    ids = createAll(seq, specs);
    out = seqInfo(seq);
    out.interval = interval;
    out.start = start;
    out.end = end;
    out.added = ids.length;
    out.skipped_existing = skipped;
    out.markers = describeIds(seq, ids);
    return out;
  };

  // ---- read ------------------------------------------------------------------------------
  P.fn.list_markers = function (a) {
    var seq = P.seq(a);
    var sel = select(seq, a);
    var tc = timecoder(seq);
    var offset = P.has(a, "offset") ? Math.max(0, Number(a.offset)) : 0;
    var limit = P.has(a, "limit") ? Math.max(0, Number(a.limit)) : sel.hits.length;
    var out = seqInfo(seq);
    var i;
    out.fps = P.fps(seq);
    out.sequence_duration = seqEnd(seq);
    out.playhead = playhead(seq);
    out.total = sel.list.length;
    out.matched = sel.hits.length;
    out.markers = [];
    for (i = offset; i < sel.hits.length && out.markers.length < limit; i++) {
      out.markers.push(describe(sel.hits[i].marker, sel.hits[i].index, tc));
    }
    return out;
  };

  P.fn.get_marker = function (a) {
    var seq = P.seq(a);
    var ref = resolve(seq, a);
    var d = describe(ref.marker, ref.index, timecoder(seq));
    var info = seqInfo(seq);
    d.sequence_id = info.sequence_id;
    d.sequence_name = info.sequence_name;
    d.total = ref.list.length;
    return d;
  };

  P.fn.find_markers = function (a) {
    var query = String(P.need(a, "query"));
    var where = P.has(a, "search_in") ? P.lower(a.search_in) : "both";
    var exact = !!a.case_sensitive;
    var needle = exact ? query : P.lower(query);
    var limit = P.has(a, "limit") ? Math.max(1, Number(a.limit)) : 500;
    var seqs = a.all_sequences ? P.sequences() : [P.seq(a)];
    var out = { query: query, search_in: where, sequences_searched: seqs.length, matched: 0, truncated: false, markers: [] };
    var si, list, tc, info, i, m, name, comment, inName, inComment, d;
    if (query === "") {
      P.fail("query must not be empty.", "BAD_ARGS");
    }
    if (where !== "both" && where !== "name" && where !== "comment") {
      P.fail('search_in must be "name", "comment" or "both".', "BAD_ARGS");
    }
    for (si = 0; si < seqs.length; si++) {
      list = allMarkers(seqs[si]);
      tc = null;
      info = seqInfo(seqs[si]);
      for (i = 0; i < list.length; i++) {
        m = list[i];
        name = String(m.name || "");
        comment = String(m.comments || "");
        inName = where !== "comment" && (exact ? name : P.lower(name)).indexOf(needle) >= 0;
        inComment = where !== "name" && (exact ? comment : P.lower(comment)).indexOf(needle) >= 0;
        if (!inName && !inComment) {
          continue;
        }
        out.matched++;
        if (out.markers.length >= limit) {
          out.truncated = true;
          continue;
        }
        if (tc === null) {
          tc = timecoder(seqs[si]);
        }
        d = describe(m, i, tc);
        d.sequence_id = info.sequence_id;
        d.sequence_name = info.sequence_name;
        d.matched_in = [];
        if (inName) {
          d.matched_in.push("name");
        }
        if (inComment) {
          d.matched_in.push("comment");
        }
        out.markers.push(d);
      }
    }
    return out;
  };

  P.fn.count_markers = function (a) {
    var seq = P.seq(a);
    var sel = select(seq, a);
    var out = seqInfo(seq);
    var i, m, ty, ci, cname, s, e;
    out.total = sel.list.length;
    out.matched = sel.hits.length;
    out.by_type = { comment: 0, chapter: 0, segmentation: 0, web_link: 0 };
    out.by_color = {};
    for (i = 0; i < COLORS.length; i++) {
      out.by_color[COLORS[i]] = 0;
    }
    out.with_duration = 0;
    out.first_time = null;
    out.last_time = null;
    for (i = 0; i < sel.hits.length; i++) {
      m = sel.hits[i].marker;
      ty = typeOut(m.type);
      out.by_type[ty] = (out.by_type[ty] || 0) + 1;
      ci = Number(m.getColorByIndex());
      cname = ci >= 0 && ci < COLORS.length ? COLORS[ci] : "other";
      out.by_color[cname] = (out.by_color[cname] || 0) + 1;
      s = P.sec(m.start);
      e = P.sec(m.end);
      if (e - s > EPS) {
        out.with_duration++;
      }
      if (out.first_time === null || s < out.first_time) {
        out.first_time = s;
      }
      if (out.last_time === null || s > out.last_time) {
        out.last_time = s;
      }
    }
    return out;
  };

  P.fn.get_nearest_marker = function (a) {
    var seq = P.seq(a);
    var time = P.has(a, "time") ? num(a.time, "time") : playhead(seq);
    var dir = P.has(a, "direction") ? P.lower(a.direction) : "nearest";
    var sel = select(seq, a);
    var best = null;
    var bestDist = 0;
    var out = seqInfo(seq);
    var i, s, dist;
    if (dir !== "nearest" && dir !== "before" && dir !== "after") {
      P.fail('direction must be "nearest", "before" or "after".', "BAD_ARGS");
    }
    for (i = 0; i < sel.hits.length; i++) {
      s = P.sec(sel.hits[i].marker.start);
      if (dir === "before" && s > time + EPS) {
        continue;
      }
      if (dir === "after" && s < time - EPS) {
        continue;
      }
      dist = Math.abs(s - time);
      if (best === null || dist < bestDist) {
        best = sel.hits[i];
        bestDist = dist;
      }
    }
    out.time = P.r(time);
    out.direction = dir;
    out.found = best !== null;
    out.marker = null;
    out.offset = null;
    out.inside_marker = false;
    if (best !== null) {
      out.marker = describe(best.marker, best.index, timecoder(seq));
      out.offset = P.r(out.marker.time - time);
      out.inside_marker = time >= out.marker.time - EPS && time <= out.marker.end + EPS;
    }
    return out;
  };

  P.fn.list_marker_colors = function () {
    var colors = [];
    var i;
    for (i = 0; i < COLORS.length; i++) {
      colors.push({ color_index: i, color: COLORS[i] });
    }
    return {
      colors: colors,
      types: TYPES,
      default_color_of_type: { comment: COLORS[TYPE_COLOR.comment], chapter: COLORS[TYPE_COLOR.chapter], segmentation: COLORS[TYPE_COLOR.segmentation], web_link: COLORS[TYPE_COLOR.web_link] }
    };
  };

  // ---- change ----------------------------------------------------------------------------
  /** Apply a type change; keeps the marker's colour when keepColor is set. */
  function changeType(m, a, keepColor) {
    var type = typeIn(P.need(a, "type"));
    var before = Number(m.getColorByIndex());
    var same = typeOut(m.type) === type;
    var url = null;
    var target = "";
    if (type === "web_link") {
      url = P.has(a, "url")
        ? String(a.url)
        : P.attempt(function () {
            return m.getWebLinkURL();
          }, null);
      if (!url) {
        P.fail('Changing a marker to web_link needs "url".', "BAD_ARGS");
      }
      target = P.has(a, "frame_target")
        ? String(a.frame_target)
        : P.attempt(function () {
            return m.getWebLinkFrameTarget() || "";
          }, "");
    }
    setType(m, type, url, target);
    // Premiere recolours a marker on a type change only if its colour was never set (see the file
    // header), so the colour is always written: the old one (also when the type stays the same
    // and only the link changes), or the new type's default.
    if ((keepColor || same) && before >= 0 && before < COLORS.length) {
      m.setColorByIndex(before);
    } else {
      m.setColorByIndex(TYPE_COLOR[type]);
    }
  }

  P.fn.update_marker = function (a) {
    var seq = P.seq(a);
    var ref = resolve(seq, a);
    var m = ref.marker;
    var id = String(m.guid);
    var changed = [];
    var color = P.has(a, "color") ? colorIndex(a.color) : null;
    var time = P.has(a, "time") ? num(a.time, "time", 0) : null;
    var duration = P.has(a, "duration") ? num(a.duration, "duration", 0) : null;
    var link = P.has(a, "url") || P.has(a, "frame_target");
    var d;
    // The type goes first: it is the only step that can still reject the arguments, and it
    // writes the colour, which an explicit color argument then overrides.
    if (P.has(a, "type") || (link && typeOut(m.type) === "web_link")) {
      changeType(m, { type: P.has(a, "type") ? a.type : "web_link", url: a.url, frame_target: a.frame_target }, color === null && !!a.keep_color);
      changed.push("type");
    } else if (link) {
      P.fail('url and frame_target apply to web_link markers only; pass type "web_link" as well.', "BAD_ARGS");
    }
    if (P.has(a, "name")) {
      m.name = String(a.name);
      changed.push("name");
    }
    if (P.has(a, "comment")) {
      m.comments = String(a.comment);
      changed.push("comment");
    }
    if (color !== null) {
      m.setColorByIndex(color);
      changed.push("color");
    }
    if (time !== null) {
      m.start = time;
      changed.push("time");
    }
    if (duration !== null) {
      m.end = P.sec(m.start) + duration;
      changed.push("duration");
    }
    if (!changed.length) {
      P.fail("Nothing to update: pass at least one of name, comment, time, duration, color, type, url, frame_target.", "BAD_ARGS");
    }
    d = describeOne(seq, id);
    d.changed = changed;
    return d;
  };

  P.fn.set_marker_color = function (a) {
    var seq = P.seq(a);
    var color = colorIndex(P.need(a, "color"));
    var ids = [];
    var sel, i, out;
    if (P.has(a, "marker_ids")) {
      sel = select(seq, { marker_ids: a.marker_ids });
      for (i = 0; i < sel.hits.length; i++) {
        sel.hits[i].marker.setColorByIndex(color);
        ids.push(String(sel.hits[i].marker.guid));
      }
    } else {
      sel = resolve(seq, a);
      sel.marker.setColorByIndex(color);
      ids.push(String(sel.marker.guid));
    }
    out = seqInfo(seq);
    out.color_index = color;
    out.color = COLORS[color];
    out.changed = ids.length;
    out.markers = describeIds(seq, ids);
    return out;
  };

  P.fn.set_marker_type = function (a) {
    var seq = P.seq(a);
    var ref = resolve(seq, a);
    var id = String(ref.marker.guid);
    var before = typeOut(ref.marker.type);
    var d;
    changeType(ref.marker, a, !!a.keep_color);
    d = describeOne(seq, id);
    d.previous_type = before;
    return d;
  };

  P.fn.shift_markers = function (a) {
    var seq = P.seq(a);
    var offset = num(P.need(a, "offset"), "offset");
    var sel = select(seq, a);
    var plan = [];
    var ids = [];
    var clamped = 0;
    var i, from, to, out;
    for (i = 0; i < sel.hits.length; i++) {
      from = P.sec(sel.hits[i].marker.start);
      to = from + offset;
      if (to < 0) {
        if (!a.clamp_to_zero) {
          P.fail(
            'Shifting by ' + offset + ' s would move the marker at ' + from + ' s ("' + sel.hits[i].marker.name + '") before the start of the sequence. Nothing was moved. Pass clamp_to_zero=true to stop such markers at 0.',
            "BAD_ARGS"
          );
        }
        to = 0;
        clamped++;
      }
      plan.push({ marker: sel.hits[i].marker, to: to });
      ids.push(String(sel.hits[i].marker.guid));
    }
    // Move the far end first so markers never cross each other on the way.
    if (offset > 0) {
      for (i = plan.length - 1; i >= 0; i--) {
        plan[i].marker.start = plan[i].to;
      }
    } else if (offset < 0) {
      for (i = 0; i < plan.length; i++) {
        plan[i].marker.start = plan[i].to;
      }
    }
    out = seqInfo(seq);
    out.offset = offset;
    out.shifted = offset === 0 ? 0 : plan.length;
    out.clamped_to_zero = clamped;
    out.total = sel.list.length;
    out.markers = describeIds(seq, ids);
    return out;
  };

  P.fn.copy_markers_to_sequence = function (a) {
    var src = P.seq(a);
    var offset = P.has(a, "time_offset") ? num(a.time_offset, "time_offset") : 0;
    var specs = [];
    var skipped = 0;
    var cleared = 0;
    var dst, sel, i, m, d, time, old, ids, out;
    if (!P.has(a, "target_sequence_id") && !P.has(a, "target_sequence_name")) {
      P.fail("Pass target_sequence_id or target_sequence_name.", "BAD_ARGS");
    }
    dst = P.seq({ sequence_id: a.target_sequence_id, sequence_name: a.target_sequence_name });
    if (String(dst.sequenceID) === String(src.sequenceID) && offset === 0) {
      P.fail("Source and target are the same sequence; pass a non-zero time_offset to duplicate markers inside one sequence.", "BAD_ARGS");
    }
    sel = select(src, a);
    checkBatch(sel.hits.length, "copy_markers_to_sequence");
    for (i = 0; i < sel.hits.length; i++) {
      m = sel.hits[i].marker;
      d = describe(m, sel.hits[i].index, null);
      time = d.time + offset;
      if (time < 0) {
        skipped++;
        continue;
      }
      if (d.type === "web_link" && !d.url) {
        d.type = "comment";
      }
      specs.push({ time: time, name: d.name, comment: d.comment, duration: Math.max(0, d.duration), type: d.type, color: d.color === null ? null : d.color_index, url: d.url || null, frame_target: d.frame_target || "" });
    }
    if (a.clear_target) {
      old = allMarkers(dst);
      for (i = 0; i < old.length; i++) {
        dst.markers.deleteMarker(old[i]);
        cleared++;
      }
    }
    ids = createAll(dst, specs);
    out = { source: seqInfo(src), target: seqInfo(dst) };
    out.time_offset = offset;
    out.copied = ids.length;
    out.skipped_before_start = skipped;
    out.cleared_in_target = cleared;
    out.target_total = Number(dst.markers.numMarkers);
    out.markers = describeIds(dst, ids);
    return out;
  };

  // ---- delete ----------------------------------------------------------------------------
  /** Delete the given {marker, index} hits (already collected, so the walk is finished). */
  function removeHits(seq, hits) {
    var gone = [];
    var i;
    for (i = 0; i < hits.length; i++) {
      gone.push({ marker_id: String(hits[i].marker.guid), name: String(hits[i].marker.name || ""), time: P.sec(hits[i].marker.start) });
    }
    for (i = 0; i < hits.length; i++) {
      seq.markers.deleteMarker(hits[i].marker);
    }
    return gone;
  }

  function deleteResult(seq, before, gone) {
    var out = seqInfo(seq);
    var after = Number(seq.markers.numMarkers);
    out.deleted = before - after;
    out.remaining = after;
    out.deleted_markers = gone;
    if (out.deleted !== gone.length) {
      P.fail("Premiere Pro deleted " + out.deleted + " of " + gone.length + " markers.", "FAILED", out);
    }
    return out;
  }

  P.fn.delete_marker = function (a) {
    var seq = P.seq(a);
    var ref = resolve(seq, a);
    var before = ref.list.length;
    var tc = timecoder(seq);
    var d = describe(ref.marker, ref.index, tc);
    var out = deleteResult(seq, before, removeHits(seq, [{ marker: ref.marker, index: ref.index }]));
    out.marker = d;
    return out;
  };

  P.fn.delete_markers = function (a) {
    var seq = P.seq(a);
    var sel = select(seq, a);
    if (!sel.narrowed) {
      P.fail("Pass marker_ids or at least one filter (type, color, from_time, to_time, text). Use delete_all_markers to remove every marker.", "BAD_ARGS");
    }
    return deleteResult(seq, sel.list.length, removeHits(seq, sel.hits));
  };

  P.fn.delete_all_markers = function (a) {
    var seq = P.seq(a);
    var list = allMarkers(seq);
    var hits = [];
    var i;
    for (i = 0; i < list.length; i++) {
      hits.push({ marker: list[i], index: i });
    }
    return deleteResult(seq, list.length, removeHits(seq, hits));
  };

  // ---- playhead --------------------------------------------------------------------------
  function moveTo(seq, hit, a) {
    var out = seqInfo(seq);
    var before = playhead(seq);
    var target = String(hit.marker.start.ticks);
    if (a.activate) {
      P.activate(seq);
    }
    seq.setPlayerPosition(target);
    out.moved = true;
    out.previous_playhead = before;
    out.playhead = playhead(seq);
    out.marker = describe(hit.marker, hit.index, timecoder(seq));
    if (Math.abs(out.playhead - out.marker.time) > EPS) {
      P.fail("The playhead is at " + out.playhead + " s instead of the marker time " + out.marker.time + " s.", "FAILED");
    }
    return out;
  }

  function notMoved(seq, why) {
    var out = seqInfo(seq);
    out.moved = false;
    out.reason = why;
    out.previous_playhead = playhead(seq);
    out.playhead = out.previous_playhead;
    out.marker = null;
    return out;
  }

  P.fn.go_to_marker = function (a) {
    var seq = P.seq(a);
    var ref = resolve(seq, a);
    return moveTo(seq, { marker: ref.marker, index: ref.index }, a);
  };

  P.fn.go_to_next_marker = function (a) {
    var seq = P.seq(a);
    var sel = select(seq, a);
    var pos = playhead(seq);
    var i;
    for (i = 0; i < sel.hits.length; i++) {
      if (P.sec(sel.hits[i].marker.start) > pos + EPS) {
        return moveTo(seq, sel.hits[i], a);
      }
    }
    if (a.wrap && sel.hits.length) {
      return moveTo(seq, sel.hits[0], a);
    }
    return notMoved(seq, sel.hits.length ? "No matching marker after the playhead." : "The sequence has no matching markers.");
  };

  P.fn.go_to_previous_marker = function (a) {
    var seq = P.seq(a);
    var sel = select(seq, a);
    var pos = playhead(seq);
    var i;
    for (i = sel.hits.length - 1; i >= 0; i--) {
      if (P.sec(sel.hits[i].marker.start) < pos - EPS) {
        return moveTo(seq, sel.hits[i], a);
      }
    }
    if (a.wrap && sel.hits.length) {
      return moveTo(seq, sel.hits[sel.hits.length - 1], a);
    }
    return notMoved(seq, sel.hits.length ? "No matching marker before the playhead." : "The sequence has no matching markers.");
  };
})();
