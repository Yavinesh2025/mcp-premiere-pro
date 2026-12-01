/*
 * mcp-premiere-pro host library - group "timeline": structural editing.
 *
 * Verified on Premiere Pro 26.5.2:
 *   - seq.insertClip / seq.overwriteClip(item, time, vIndex, aIndex) take seconds, a Time or a ticks
 *     string. insertClip ripples ONLY the tracks that receive media, not the whole sequence.
 *   - track.overwriteClip / insertClip(item, time) on track N also put the linked counterpart on
 *     track N of the other type (video on V2 => audio on A2, and the other way round).
 *   - clip.start, clip.end, clip.inPoint and clip.outPoint are four independent setters: setting
 *     start does not move the source in point (the content slips) and setting end leaves a stale
 *     outPoint. This file always writes them as a consistent set.
 *   - clip.move(Time) and clip.end/start never touch linked clips; clip.getLinkedItems() includes
 *     the clip itself. clip.remove(false, false) removes one clip only. clip.remove(true, ...)
 *     ripples every track, and only when no other track has material in the way, so ripple is done
 *     here with explicit moves.
 *   - clip.projectItem is writable (the clip keeps its position and effects).
 *   - A project item keeps its own in/out (stills: 0 to the default still duration). Clearing
 *     them makes a still 12 hours long, so in/out are restored by setting, never by clearing.
 *   - track.clips is NOT kept in time order: a clip that was moved keeps its old index. Anything
 *     that needs neighbours or order sorts by start time first (see ordered()).
 *   - clip.move() does not overwrite: moving onto another clip leaves two overlapping clips, so
 *     the destination is always cleared first (clearSpan). clip.end can be set past the end of
 *     the source media, so growth is clamped here.
 *   - qeTrack.razor() leaves the right-hand halves of linked clips unlinked; cutAt() links them again.
 *   - qeItem.moveToTrack(videoTrackDelta, audioTrackDelta, timeOffset, copy): deltas are relative,
 *     the offset is a relative timecode, copy=true duplicates the clip (effects included).
 *     qeItem.rippleDelete() and qeItem.move() do nothing in this build.
 *   - A still's length set through the item's in/out is rounded to the item's own frame grid
 *     (25 fps here), so it can end a frame short on a 30 fps timeline: fitEnd() corrects it.
 *   - QE offsets are timecode strings with an optional leading "-": slip(+n) shows EARLIER source,
 *     slide(+n) moves the clip later, roll(+n, true, false) rolls the start edge and
 *     roll(+n, false, true) the end edge. QE calls change one track item, never its linked clips.
 *
 * Rules this file follows everywhere:
 *   - clips are tracked by nodeId across an edit and re-resolved afterwards (DOM clip objects and
 *     clip indices go stale as soon as the structure of a track changes);
 *   - positions are computed in ticks, so clips stay on the frame grid;
 *   - every function reads the resulting state back and returns that, never the request;
 *   - no QE call sits in a long loop (a long QE loop can hang Premiere's script engine).
 */
(function () {
  var P = $._pmcp;

  // ---- arguments ---------------------------------------------------------------------------
  function num(a, key) {
    var n = Number(P.need(a, key));
    if (isNaN(n)) {
      P.fail(key + " must be a number.", "BAD_ARGS");
    }
    return n;
  }
  function flag(a, key, dflt) {
    return P.has(a, key) ? !!a[key] : dflt;
  }
  function index0(a, key) {
    return P.has(a, key) ? Number(a[key]) : 0;
  }

  // ---- time: internal maths is in ticks ----------------------------------------------------
  function ft(seq) {
    return P.frameTicks(seq);
  }
  function tk(time) {
    return Number(time.ticks);
  }
  function snapTicks(seq, sec) {
    var f = ft(seq);
    return Math.round((Number(sec) * P.TICKS) / f) * f;
  }
  function S(ticks) {
    return P.r(ticks / P.TICKS);
  }
  function timeOf(ticks) {
    var t = new Time();
    t.ticks = String(Math.round(ticks));
    return t;
  }
  function seqEndTicks(seq) {
    return Number(seq.end);
  }
  function seqEnd(seq) {
    return S(seqEndTicks(seq));
  }
  function speedOf(clip) {
    var s = Math.abs(
      Number(
        P.attempt(function () {
          return clip.getSpeed();
        }, 1)
      )
    );
    return s > 0 ? s : 1;
  }

  // ---- clips by id -------------------------------------------------------------------------
  function findClip(seq, id) {
    var found = null;
    P.eachClip(seq, function (c, tt, ti, ci, track) {
      if (String(c.nodeId) === String(id)) {
        found = { clip: c, track: track, track_type: tt, track_index: ti, clip_index: ci };
        return false;
      }
    });
    return found;
  }
  function describeId(seq, id) {
    var ref = findClip(seq, id);
    return ref ? P.describeRef(ref) : null;
  }
  function describeIds(seq, ids) {
    var out = [];
    P.each(ids, function (id) {
      var d = describeId(seq, id);
      if (d) {
        out.push(d);
      }
    });
    return out;
  }
  function snapshot(seq) {
    var out = [];
    P.eachClip(seq, function (c, tt, ti, ci) {
      out.push(P.describeClip(c, tt, ti, ci));
    });
    return out;
  }
  /** Clips that exist now and were not in the snapshot taken before an edit. */
  function createdSince(seq, before) {
    var had = {};
    P.each(before, function (d) {
      had["id_" + d.clip_id] = true;
    });
    return P.filter(snapshot(seq), function (d) {
      return had["id_" + d.clip_id] !== true;
    });
  }
  function countClips(seq) {
    var n = 0;
    P.eachClip(seq, function () {
      n++;
    });
    return n;
  }
  /** Ids of the clips linked to a clip (never the clip itself). */
  function linkedIds(clip) {
    var out = [];
    var self = String(clip.nodeId);
    var coll = P.attempt(function () {
      return clip.getLinkedItems();
    }, null);
    var i, id;
    if (!coll) {
      return out;
    }
    for (i = 0; i < coll.numItems; i++) {
      id = String(coll[i].nodeId);
      if (id !== self && P.indexOf(out, id) < 0) {
        out.push(id);
      }
    }
    return out;
  }
  /** The clip plus (optionally) its linked clips, as ids. The addressed clip is first. */
  function family(ref, withLinked) {
    var ids = [String(ref.clip.nodeId)];
    if (withLinked) {
      P.each(linkedIds(ref.clip), function (id) {
        ids.push(id);
      });
    }
    return ids;
  }

  // ---- tracks ------------------------------------------------------------------------------
  /** Optional track filter shared by several tools: {type|null, index|null}. */
  function trackFilter(seq, a) {
    var type = P.has(a, "track_type") ? P.trackType(a.track_type) : null;
    var index = null;
    if (P.has(a, "track_index")) {
      if (!type) {
        P.fail("track_index needs track_type.", "BAD_ARGS");
      }
      index = Number(a.track_index);
      P.track(seq, type, index);
    }
    return { type: type, index: index };
  }
  /** Visit every track matched by a filter (null = all): cb(track, type, index). */
  function eachTrack(seq, filter, cb) {
    var types = filter && filter.type ? [filter.type] : ["video", "audio"];
    var t, coll, i;
    for (t = 0; t < types.length; t++) {
      coll = P.tracks(seq, types[t]);
      for (i = 0; i < coll.numTracks; i++) {
        if (filter && filter.index !== null && filter.index !== i) {
          continue;
        }
        cb(coll[i], types[t], i);
      }
    }
  }
  function rangeTicks(seq, a) {
    var s = snapTicks(seq, num(a, "start"));
    var e = snapTicks(seq, num(a, "end"));
    if (!(e > s)) {
      P.fail("end must be after start.", "BAD_ARGS");
    }
    return { s: s, e: e };
  }
  /** Clips of a track in time order (the DOM collection keeps a moved clip at its old index). */
  function ordered(track) {
    var out = [];
    var i, c;
    for (i = 0; i < track.clips.numItems; i++) {
      c = track.clips[i];
      out.push({ clip: c, index: i, id: String(c.nodeId), start: tk(c.start), end: tk(c.end) });
    }
    out.sort(function (x, y) {
      return x.start - y.start;
    });
    return out;
  }
  function trackEndTicks(track, exceptId) {
    var m = 0;
    var i, c;
    for (i = 0; i < track.clips.numItems; i++) {
      c = track.clips[i];
      if (String(c.nodeId) !== String(exceptId) && tk(c.end) > m) {
        m = tk(c.end);
      }
    }
    return m;
  }

  // ---- moving primitives -------------------------------------------------------------------
  /** Move a clip (by id) so that it starts at an absolute time in ticks. */
  function moveClipTo(seq, id, toTk) {
    var ref = findClip(seq, id);
    var d;
    if (!ref) {
      return false;
    }
    d = Math.round(toTk) - tk(ref.clip.start);
    if (d === 0) {
      return false;
    }
    ref.clip.move(timeOf(d));
    return true;
  }
  /**
   * Apply absolute moves [{id, to}] (ticks) in an order that never drops a clip on one that still
   * has to move: clips going left first (earliest first), then clips going right (latest first).
   */
  function applyMoves(seq, moves) {
    var left = [];
    var right = [];
    var moved = 0;
    P.each(moves, function (m) {
      var ref = findClip(seq, m.id);
      if (!ref) {
        return;
      }
      m.from = tk(ref.clip.start);
      if (m.to < m.from) {
        left.push(m);
      } else if (m.to > m.from) {
        right.push(m);
      }
    });
    left.sort(function (x, y) {
      return x.from - y.from;
    });
    right.sort(function (x, y) {
      return y.from - x.from;
    });
    P.each(left.concat(right), function (m) {
      if (moveClipTo(seq, m.id, m.to)) {
        moved++;
      }
    });
    return moved;
  }
  /** Shift every clip that starts at or after fromTk by deltaTk on the tracks of a filter. */
  function shiftFrom(seq, fromTk, deltaTk, filter, exceptId) {
    var moves = [];
    var tol = ft(seq) / 2;
    eachTrack(seq, filter, function (track) {
      var i, c;
      for (i = 0; i < track.clips.numItems; i++) {
        c = track.clips[i];
        if (tk(c.start) >= fromTk - tol && String(c.nodeId) !== String(exceptId)) {
          moves.push({ id: String(c.nodeId), to: tk(c.start) + deltaTk });
        }
      }
    });
    return applyMoves(seq, moves);
  }

  // ---- razor primitives --------------------------------------------------------------------
  /** The clip of a track that spans a time (ticks) with at least half a frame on each side, or null. */
  function spanning(seq, type, index, atTk) {
    var track = P.track(seq, type, index);
    var tol = ft(seq) / 2;
    var i, c;
    for (i = 0; i < track.clips.numItems; i++) {
      c = track.clips[i];
      if (tk(c.start) < atTk - tol && tk(c.end) > atTk + tol) {
        return c;
      }
    }
    return null;
  }
  function selectedIds(seq) {
    var out = [];
    P.eachClip(seq, function (c) {
      if (
        P.attempt(function () {
          return c.isSelected();
        }, false)
      ) {
        out.push(String(c.nodeId));
      }
    });
    return out;
  }
  function selectOnly(seq, list) {
    P.attempt(function () {
      seq.setSelection([]);
      return true;
    }, false);
    P.each(selectedIds(seq), function (id) {
      var r = findClip(seq, id);
      if (r) {
        r.clip.setSelected(false, true);
      }
    });
    P.each(list, function (id) {
      var r = findClip(seq, id);
      if (r) {
        r.clip.setSelected(true, true);
      }
    });
  }
  /** Link clips (by id) to each other unless they already are. The timeline selection is put back. */
  function ensureLinked(seq, list) {
    var first = findClip(seq, list[0]);
    var have, missing, saved;
    if (!first || list.length < 2) {
      return;
    }
    have = linkedIds(first.clip);
    missing = P.filter(list.slice(1), function (id) {
      return P.indexOf(have, id) < 0;
    });
    if (!missing.length) {
      return;
    }
    saved = selectedIds(seq);
    P.activate(seq);
    selectOnly(seq, list);
    P.attempt(function () {
      seq.linkSelection();
      return true;
    }, false);
    selectOnly(seq, saved);
  }
  /**
   * Cut the listed tracks [{type, index}] at one time (ticks). The QE razor runs only on tracks
   * where a clip really spans the time (one QE call per such track). The QE razor leaves the
   * right-hand halves of linked clips unlinked, so clips that were linked before the cut are
   * linked again half by half. Returns one entry per track that had a clip under the time.
   */
  function cutAt(seq, atTk, list) {
    var hits = [];
    var done = {};
    P.each(list, function (t) {
      var c = spanning(seq, t.type, t.index, atTk);
      if (c) {
        hits.push({ type: t.type, index: t.index, id: String(c.nodeId), linked: linkedIds(c), cut: false });
      }
    });
    P.each(hits, function (h) {
      var before = P.track(seq, h.type, h.index).clips.numItems;
      P.qeTrack(seq, h.type, h.index).razor(P.tc(seq, atTk / P.TICKS));
      h.cut = P.track(seq, h.type, h.index).clips.numItems > before;
    });
    P.each(hits, function (h, i) {
      var group = [h];
      var j, sides, k;
      if (!h.cut || done["k" + i] === true) {
        return;
      }
      for (j = i + 1; j < hits.length; j++) {
        if (hits[j].cut && P.indexOf(h.linked, hits[j].id) >= 0) {
          group.push(hits[j]);
          done["k" + j] = true;
        }
      }
      if (group.length < 2) {
        return;
      }
      sides = ["end", "start"];
      for (k = 0; k < sides.length; k++) {
        ensureLinked(
          seq,
          P.filter(
            P.map(group, function (g) {
              var r = clipAtEdge(seq, g.type, g.index, atTk, sides[k]);
              return r ? String(r.clip.nodeId) : null;
            }),
            function (id) {
              return id !== null;
            }
          )
        );
      }
    });
    return P.filter(hits, function (h) {
      return h.cut;
    });
  }
  function razorTrack(seq, type, index, atTk) {
    return cutAt(seq, atTk, [{ type: type, index: index }]).length > 0;
  }
  function razorTracks(seq, atTk, filter) {
    var list = [];
    eachTrack(seq, filter, function (track, type, index) {
      list.push({ type: type, index: index });
    });
    return cutAt(seq, atTk, list).length;
  }
  /** The clip of a track that starts (edge "start") or ends (edge "end") at a time, or null. */
  function clipAtEdge(seq, type, index, atTk, edge) {
    var track = P.track(seq, type, index);
    var tol = ft(seq) / 2;
    var i, c, v;
    for (i = 0; i < track.clips.numItems; i++) {
      c = track.clips[i];
      v = edge === "end" ? tk(c.end) : tk(c.start);
      if (Math.abs(v - atTk) <= tol) {
        return { clip: c, track: track, track_type: type, track_index: index, clip_index: i };
      }
    }
    return null;
  }
  function describeEdge(seq, type, index, atTk, edge) {
    var r = clipAtEdge(seq, type, index, atTk, edge);
    return r ? P.describeRef(r) : null;
  }

  // ---- project item source range -----------------------------------------------------------
  function isStillItem(item) {
    var p = P.attempt(function () {
      return item ? String(item.getMediaPath() || "") : "";
    }, "");
    return /\.(png|jpe?g|tiff?|bmp|gif|psd|ai|eps|tga|exr|dpx|heic|heif|webp|ico)$/i.test(p);
  }
  function itemPoint(item, which, code) {
    return P.attempt(function () {
      var t = which === "in" ? item.getInPoint(code) : item.getOutPoint(code);
      return t ? Number(t.ticks) / P.TICKS : null;
    }, null);
  }
  function readInOut(item) {
    return { vin: itemPoint(item, "in", 1), vout: itemPoint(item, "out", 1), ain: itemPoint(item, "in", 2), aout: itemPoint(item, "out", 2) };
  }
  /** Out first, then in, then out again: the in point may never pass the out point on the way. */
  function setItemInOut(item, i, o, code) {
    P.attempt(function () {
      item.setOutPoint(o, code);
      item.setInPoint(i, code);
      item.setOutPoint(o, code);
      return true;
    }, false);
  }
  function restoreInOut(item, old) {
    var now = readInOut(item);
    function differs(x, y) {
      return x !== null && y !== null && Math.abs(x - y) > 0.0000005;
    }
    if (old.vin !== null && old.vout !== null && (differs(old.vin, now.vin) || differs(old.vout, now.vout))) {
      setItemInOut(item, old.vin, old.vout, 1);
    }
    if (old.ain !== null && old.aout !== null && (differs(old.ain, now.ain) || differs(old.aout, now.aout))) {
      setItemInOut(item, old.ain, old.aout, 2);
    }
  }
  /**
   * Run fn while the project item's in/out are set to the requested source range, then put the
   * item's own in/out back. src: {source_in?, source_out?} in seconds.
   */
  function withSource(item, src, fn) {
    var hasIn = P.has(src, "source_in");
    var hasOut = P.has(src, "source_out");
    var old, i, o, result;
    var err = null;
    if (!hasIn && !hasOut) {
      return fn();
    }
    old = readInOut(item);
    i = old.vin !== null ? old.vin : old.ain;
    o = old.vout !== null ? old.vout : old.aout;
    if (hasIn) {
      i = Number(src.source_in);
    }
    if (hasOut) {
      o = Number(src.source_out);
    }
    if (i === null || o === null || isNaN(i) || isNaN(o)) {
      P.fail('Cannot read the in/out points of "' + item.name + '".', "UNSUPPORTED");
    }
    if (!(o > i)) {
      P.fail("source_out (" + o + " s) must be after source_in (" + i + " s).", "BAD_ARGS");
    }
    setItemInOut(item, i, o, 4);
    try {
      result = fn();
    } catch (e) {
      err = e;
    }
    restoreInOut(item, old);
    if (err) {
      throw err;
    }
    return result;
  }
  /** Length of an item's media in seconds, or null when unknown or unlimited (stills, sequences). */
  function mediaDuration(item, cache) {
    var key, out;
    if (!item || isStillItem(item)) {
      return null;
    }
    key = "id_" + String(item.nodeId);
    if (cache && cache.hasOwnProperty(key)) {
      return cache[key];
    }
    out = P.attempt(function () {
      var old = readInOut(item);
      var v, a, d;
      item.clearInPoint(4);
      item.clearOutPoint(4);
      v = itemPoint(item, "out", 1);
      a = itemPoint(item, "out", 2);
      restoreInOut(item, old);
      d = Math.max(v === null ? 0 : v, a === null ? 0 : a);
      return d > 0 ? d : null;
    }, null);
    if (cache) {
      cache[key] = out;
    }
    return out;
  }

  // ---- trimming primitives -----------------------------------------------------------------
  function setProp(clip, prop, ticks) {
    clip[prop] = timeOf(ticks);
  }
  /** Make the source out point agree with in point + timeline duration. */
  function syncOut(seq, id) {
    var r = findClip(seq, id);
    var c;
    if (!r) {
      return;
    }
    c = r.clip;
    setProp(c, "outPoint", tk(c.inPoint) + (tk(c.end) - tk(c.start)) * speedOf(c));
  }
  /** Set the timeline end of a clip. The start and the source in point stay. */
  function setEnd(seq, id, endTk) {
    var r = findClip(seq, id);
    if (!r) {
      return;
    }
    setProp(r.clip, "end", endTk);
    syncOut(seq, id);
  }
  /**
   * Set the timeline start of a clip as a trim: the end stays and the source in point moves by
   * the same amount, so the frames that remain keep their place on the timeline.
   */
  function setStartTrim(seq, id, startTk) {
    var r = findClip(seq, id);
    var c, oldStart, oldEnd, oldIn, d, sp;
    if (!r) {
      return;
    }
    c = r.clip;
    oldStart = tk(c.start);
    oldEnd = tk(c.end);
    oldIn = tk(c.inPoint);
    d = Math.round(startTk) - oldStart;
    if (d === 0) {
      return;
    }
    sp = speedOf(c);
    setProp(c, "start", startTk);
    c = findClip(seq, id).clip;
    setProp(c, "inPoint", oldIn + d * sp);
    c = findClip(seq, id).clip;
    if (tk(c.end) !== oldEnd) {
      setProp(c, "end", oldEnd);
    }
    syncOut(seq, id);
  }
  /** Neighbours of a clip on its track, in ticks: end of the clip before it, start of the one after. */
  function boundsOf(ref) {
    var self = String(ref.clip.nodeId);
    var start = tk(ref.clip.start);
    var prevEnd = 0;
    var nextStart = null;
    var i, c, cs;
    for (i = 0; i < ref.track.clips.numItems; i++) {
      c = ref.track.clips[i];
      if (String(c.nodeId) === self) {
        continue;
      }
      cs = tk(c.start);
      if (cs < start) {
        if (tk(c.end) > prevEnd) {
          prevEnd = tk(c.end);
        }
      } else if (nextStart === null || cs < nextStart) {
        nextStart = cs;
      }
    }
    return { prevEnd: prevEnd, nextStart: nextStart };
  }
  /** Longest duration (ticks) a clip can reach by moving its end, or null when unlimited/unknown. */
  function maxDurationTicks(seq, clip, cache) {
    var item = P.attempt(function () {
      return clip.projectItem;
    }, null);
    var md = mediaDuration(item, cache);
    var f = ft(seq);
    var room;
    if (md === null) {
      return null;
    }
    room = (md * P.TICKS - tk(clip.inPoint)) / speedOf(clip);
    return Math.floor(room / f + 0.01) * f;
  }
  /**
   * Free a span of one track (ticks): clips inside are removed, clips crossing an edge are trimmed
   * to it, a clip spanning the whole range is cut in two. Other tracks are not touched.
   */
  function clearSpan(seq, type, index, s, e, except) {
    var track = P.track(seq, type, index);
    var tol = ft(seq) / 2;
    var plan = [];
    var i, c, cs, ce, id, left;
    function spared(clipId) {
      if (except === null || typeof except === "undefined") {
        return false;
      }
      return typeof except === "object" ? except["id_" + clipId] === true : String(except) === clipId;
    }
    for (i = 0; i < track.clips.numItems; i++) {
      c = track.clips[i];
      id = String(c.nodeId);
      cs = tk(c.start);
      ce = tk(c.end);
      if (spared(id) || ce <= s + tol || cs >= e - tol) {
        continue;
      }
      if (cs >= s - tol && ce <= e + tol) {
        plan.push({ id: id, op: "remove" });
      } else if (cs < s - tol && ce > e + tol) {
        plan.push({ id: id, op: "split" });
      } else if (cs < s - tol) {
        plan.push({ id: id, op: "tail" });
      } else {
        plan.push({ id: id, op: "head" });
      }
    }
    P.each(plan, function (p) {
      var r = findClip(seq, p.id);
      if (!r) {
        return;
      }
      if (p.op === "remove") {
        r.clip.remove(false, false);
      } else if (p.op === "tail") {
        setEnd(seq, p.id, s);
      } else if (p.op === "head") {
        setStartTrim(seq, p.id, e);
      } else if (razorTrack(seq, type, index, e)) {
        left = clipAtEdge(seq, type, index, e, "end");
        if (left) {
          setEnd(seq, String(left.clip.nodeId), s);
        }
      }
    });
    return plan.length;
  }

  // ---- placing -----------------------------------------------------------------------------
  /** New clips of an item that start at a time: what one placement created. */
  function placedAt(seq, before, item, atTk) {
    var tol = ft(seq) / 2;
    var itemId = String(item.nodeId);
    return P.filter(createdSince(seq, before), function (d) {
      return Math.abs(d.start * P.TICKS - atTk) <= tol && d.item_id === itemId;
    });
  }
  function maxEnd(list) {
    var m = 0;
    P.each(list, function (d) {
      if (d.end > m) {
        m = d.end;
      }
    });
    return m;
  }
  /** Exact end (ticks) of the latest of some clips, read from the timeline. */
  function endTicksOf(seq, list) {
    var m = 0;
    P.each(list, function (d) {
      var r = findClip(seq, d.clip_id);
      if (r && tk(r.clip.end) > m) {
        m = tk(r.clip.end);
      }
    });
    return m;
  }
  function ids(list) {
    return P.map(list, function (d) {
      return d.clip_id;
    });
  }
  /** Place through the sequence: picture on video track v, sound on audio track a. */
  function placeOnSeq(seq, item, atTk, v, a, insert) {
    var before = snapshot(seq);
    var made;
    if (insert) {
      seq.insertClip(item, timeOf(atTk), v, a);
    } else {
      seq.overwriteClip(item, timeOf(atTk), v, a);
    }
    made = placedAt(seq, before, item, atTk);
    if (!made.length) {
      P.fail('Premiere did not place "' + item.name + '" at ' + S(atTk) + " s.", "FAILED");
    }
    return made;
  }
  /**
   * Insert and ripple the whole sequence: Premiere's insertClip only pushes the tracks that
   * receive media, so every other track is cut at the time and pushed by the same amount.
   */
  function insertEverywhere(seq, item, atTk, v, a, allTracks) {
    var made = placeOnSeq(seq, item, atTk, v, a, true);
    var touched = {};
    var others = [];
    var d = endTicksOf(seq, made) - atTk;
    if (!allTracks) {
      return made;
    }
    P.each(made, function (m) {
      touched[m.track_type + m.track_index] = true;
    });
    eachTrack(seq, null, function (track, type, index) {
      if (touched[type + index] !== true) {
        others.push({ type: type, index: index });
      }
    });
    cutAt(seq, atTk, others);
    P.each(others, function (o) {
      shiftFrom(seq, atTk, d, o, null);
    });
    return describeIds(seq, ids(made));
  }
  function targetTracks(seq, a) {
    var v = index0(a, "video_track_index");
    var au = index0(a, "audio_track_index");
    P.track(seq, "video", v);
    P.track(seq, "audio", au);
    return { v: v, a: au };
  }
  function placeResult(seq, made, extra) {
    var out = extra || {};
    out.clips = made;
    out.count = made.length;
    out.start = made.length ? made[0].start : null;
    out.end = made.length ? maxEnd(made) : null;
    out.sequence_duration = seqEnd(seq);
    return out;
  }

  P.fn.insert_clip = function (a) {
    var seq = P.seq(a);
    var item = P.item(a);
    var tr = targetTracks(seq, a);
    var at = snapTicks(seq, num(a, "time"));
    var all = flag(a, "ripple_all_tracks", true);
    var before = seqEnd(seq);
    var made = withSource(item, a, function () {
      return insertEverywhere(seq, item, at, tr.v, tr.a, all);
    });
    return placeResult(seq, made, { rippled_all_tracks: all, sequence_duration_before: before });
  };

  P.fn.overwrite_clip = function (a) {
    var seq = P.seq(a);
    var item = P.item(a);
    var tr = targetTracks(seq, a);
    var at = snapTicks(seq, num(a, "time"));
    var made = withSource(item, a, function () {
      return placeOnSeq(seq, item, at, tr.v, tr.a, false);
    });
    return placeResult(seq, made);
  };

  P.fn.append_clip = function (a) {
    var seq = P.seq(a);
    var item = P.item(a);
    var tr = targetTracks(seq, a);
    var endTk = seqEndTicks(seq);
    var made, stage, to, moves;
    if (a.after_sequence_end) {
      made = withSource(item, a, function () {
        return placeOnSeq(seq, item, endTk, tr.v, tr.a, false);
      });
      return placeResult(seq, made);
    }
    // Place past everything first to learn which tracks the item really uses, then pull the
    // clips back to the end of exactly those tracks.
    stage = snapTicks(seq, S(endTk) + 10);
    made = withSource(item, a, function () {
      return placeOnSeq(seq, item, stage, tr.v, tr.a, false);
    });
    to = 0;
    P.each(made, function (m) {
      var e = trackEndTicks(P.track(seq, m.track_type, m.track_index), m.clip_id);
      if (e > to) {
        to = e;
      }
    });
    moves = P.map(made, function (m) {
      return { id: m.clip_id, to: to };
    });
    applyMoves(seq, moves);
    return placeResult(seq, describeIds(seq, ids(made)));
  };

  /**
   * Give a freshly placed clip its exact end. A still's length set through the item's in/out is
   * rounded to the item's own frame grid (often 25 fps), so it can be a frame off the request.
   */
  function fitEnd(seq, m, wantEndTk, insert) {
    var r = findClip(seq, m.clip_id);
    var endNow, diff;
    if (!r) {
      return;
    }
    endNow = tk(r.clip.end);
    diff = wantEndTk - endNow;
    if (diff === 0) {
      return;
    }
    if (insert) {
      // everything after the new clip, on all tracks, follows the correction
      if (diff > 0) {
        shiftFrom(seq, endNow, diff, null, m.clip_id);
        setEnd(seq, m.clip_id, wantEndTk);
      } else {
        setEnd(seq, m.clip_id, wantEndTk);
        shiftFrom(seq, endNow, diff, null, m.clip_id);
      }
    } else {
      if (diff > 0) {
        clearSpan(seq, m.track_type, m.track_index, endNow, wantEndTk, m.clip_id);
      }
      setEnd(seq, m.clip_id, wantEndTk);
    }
  }

  P.fn.add_clips_sequentially = function (a) {
    var seq = P.seq(a);
    var tr = targetTracks(seq, a);
    var list = P.need(a, "item_ids");
    var insert = P.has(a, "mode") && String(a.mode) === "insert";
    var all = [];
    var items = [];
    var cursor, start, i, item, src, made, io, stillTk;
    if (!P.isArray(list) || !list.length) {
      P.fail("item_ids must be a non-empty array.", "BAD_ARGS");
    }
    for (i = 0; i < list.length; i++) {
      items.push(P.item({ item_id: list[i] }));
    }
    if (P.has(a, "start_time")) {
      cursor = snapTicks(seq, num(a, "start_time"));
    } else {
      cursor = Math.max(trackEndTicks(P.track(seq, "video", tr.v), null), trackEndTicks(P.track(seq, "audio", tr.a), null));
    }
    start = cursor;
    for (i = 0; i < items.length; i++) {
      item = items[i];
      src = {};
      stillTk = null;
      if (P.has(a, "still_duration") && isStillItem(item)) {
        stillTk = Math.max(snapTicks(seq, num(a, "still_duration")), ft(seq));
        io = readInOut(item);
        src.source_in = io.vin === null ? 0 : io.vin;
        src.source_out = src.source_in + stillTk / P.TICKS;
      }
      made = withSource(item, src, function () {
        return insert ? insertEverywhere(seq, item, cursor, tr.v, tr.a, true) : placeOnSeq(seq, item, cursor, tr.v, tr.a, false);
      });
      if (stillTk !== null && made.length === 1) {
        fitEnd(seq, made[0], cursor + stillTk, insert);
        made = describeIds(seq, ids(made));
      }
      P.each(made, function (m) {
        m.order = i;
        all.push(m);
      });
      cursor = endTicksOf(seq, made);
    }
    return {
      start_time: S(start),
      next_time: S(cursor),
      items_placed: items.length,
      mode: insert ? "insert" : "overwrite",
      clips: all,
      sequence_duration: seqEnd(seq)
    };
  };

  /**
   * Put an item on exactly ONE track. Premiere always places the linked counterpart on the track
   * with the same number of the other type, so the item is first placed past the end of the
   * sequence, the counterpart is deleted there, and the wanted clip is moved into position.
   */
  function placeSingle(seq, item, type, index, atTk, insert, src) {
    var stage = snapTicks(seq, seqEnd(seq) + 10);
    var before = snapshot(seq);
    var keep = null;
    var made, dur, kept;
    P.track(seq, type, index);
    withSource(item, src, function () {
      P.track(seq, type, index).overwriteClip(item, timeOf(stage));
    });
    made = placedAt(seq, before, item, stage);
    P.each(made, function (m) {
      var r;
      if (m.track_type === type && m.track_index === index && keep === null) {
        keep = m;
      } else {
        r = findClip(seq, m.clip_id);
        if (r) {
          r.clip.remove(false, false);
        }
      }
    });
    if (keep === null) {
      P.fail('"' + item.name + '" has no ' + type + " to put on a " + type + " track.", "BAD_ARGS");
    }
    kept = findClip(seq, keep.clip_id).clip;
    dur = tk(kept.end) - tk(kept.start);
    if (insert) {
      // park the new clip further out so the pushed clips cannot reach it
      moveClipTo(seq, keep.clip_id, stage + dur + ft(seq) * 300);
      razorTrack(seq, type, index, atTk);
      shiftFrom(seq, atTk, dur, { type: type, index: index }, keep.clip_id);
    } else {
      clearSpan(seq, type, index, atTk, atTk + dur, keep.clip_id);
    }
    moveClipTo(seq, keep.clip_id, atTk);
    return keep.clip_id;
  }

  P.fn.place_clip_on_track = function (a) {
    var seq = P.seq(a);
    var item = P.item(a);
    var type = P.trackType(P.need(a, "track_type"));
    var index = Number(P.need(a, "track_index"));
    var at = snapTicks(seq, num(a, "time"));
    var insert = P.has(a, "mode") && String(a.mode) === "insert";
    var before, made, id;
    P.track(seq, type, index);
    if (a.linked) {
      // Premiere's own behaviour: the counterpart lands on the same-numbered track of the other type.
      before = snapshot(seq);
      withSource(item, a, function () {
        if (insert) {
          P.track(seq, type, index).insertClip(item, timeOf(at));
        } else {
          P.track(seq, type, index).overwriteClip(item, timeOf(at));
        }
      });
      made = placedAt(seq, before, item, at);
      if (!made.length) {
        P.fail('Premiere did not place "' + item.name + '".', "FAILED");
      }
      return placeResult(seq, made, { linked: true });
    }
    id = placeSingle(seq, item, type, index, at, insert, a);
    return placeResult(seq, describeIds(seq, [id]), { linked: false });
  };

  P.fn.duplicate_clip = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var c = ref.clip;
    var id = String(c.nodeId);
    var type = ref.track_type;
    var index = P.has(a, "target_track_index") ? Number(a.target_track_index) : ref.track_index;
    var at = P.has(a, "time") ? snapTicks(seq, num(a, "time")) : tk(c.end);
    var insert = P.has(a, "mode") && String(a.mode) === "insert";
    var startTk = tk(c.start);
    var dur = tk(c.end) - startTk;
    var delta = index - ref.track_index;
    var filter = { type: type, index: index };
    // The copy is made past the end of everything first, so clearing or pushing the destination
    // can never damage the original before it has been copied.
    var stage = snapTicks(seq, seqEnd(seq) + 10) + dur;
    var before = snapshot(seq);
    var copied = true;
    var made, item, src, newId;
    P.track(seq, type, index);
    P.qeClip(seq, ref).moveToTrack(type === "video" ? delta : 0, type === "audio" ? delta : 0, qeOffset(seq, stage - startTk), true);
    made = P.filter(createdSince(seq, before), function (d) {
      return d.track_type === type && d.track_index === index;
    });
    if (made.length === 1 && findClip(seq, id)) {
      newId = made[0].clip_id;
      if (insert) {
        cutAt(seq, at, [filter]);
        shiftFrom(seq, at, dur, filter, newId);
      } else {
        clearSpan(seq, type, index, at, at + dur, newId);
      }
      moveClipTo(seq, newId, at);
    } else if (!findClip(seq, id)) {
      P.qe().project.undo();
      P.fail("Premiere moved the clip instead of copying it; the move was undone.", "FAILED");
    } else {
      // QE made no copy: place the same part of the source again (effects are not carried over).
      copied = false;
      P.each(made, function (d) {
        var r = findClip(seq, d.clip_id);
        if (r) {
          r.clip.remove(false, false);
        }
      });
      item = P.attempt(function () {
        return c.projectItem;
      }, null);
      if (!item) {
        P.fail('Clip "' + c.name + '" could not be copied and has no source project item to place again.', "UNSUPPORTED");
      }
      src = { source_in: tk(c.inPoint) / P.TICKS };
      src.source_out = src.source_in + (dur * speedOf(c)) / P.TICKS;
      newId = placeSingle(seq, item, type, index, at, insert, src);
    }
    return { clip: describeId(seq, newId), original: describeId(seq, id), effects_copied: copied, sequence_duration: seqEnd(seq) };
  };

  P.fn.replace_clip_media = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var id = String(ref.clip.nodeId);
    var item = P.item(a, "new_item_");
    var c = ref.clip;
    var old = P.describeRef(ref);
    var startTk = tk(c.start);
    var endTk = tk(c.end);
    var need = ((endTk - startTk) * speedOf(c)) / P.TICKS;
    var md = mediaDuration(item, null);
    var srcIn;
    if (P.has(a, "source_in")) {
      srcIn = num(a, "source_in");
    } else {
      srcIn = tk(c.inPoint) / P.TICKS;
      // The old in point may not exist in the new media (a still starts at 1 h): fall back to 0.
      if (md !== null && srcIn + need > md + 0.0005) {
        srcIn = 0;
      }
    }
    if (md !== null && srcIn + need > md + 0.5 / P.fps(seq)) {
      P.fail(
        '"' + item.name + '" is too short: the clip needs ' + P.r(need) + " s from " + P.r(srcIn) + " s but the media is " + P.r(md) + " s long.",
        "BAD_ARGS"
      );
    }
    c.projectItem = item;
    c = findClip(seq, id);
    if (!c || String(c.clip.projectItem.nodeId) !== String(item.nodeId)) {
      P.fail("Premiere did not accept the new source for this clip.", "FAILED");
    }
    c = c.clip;
    setProp(c, "inPoint", Math.round(srcIn * P.TICKS));
    c = findClip(seq, id).clip;
    if (tk(c.start) !== startTk) {
      setProp(c, "start", startTk);
      c = findClip(seq, id).clip;
    }
    if (tk(c.end) !== endTk) {
      setProp(c, "end", endTk);
    }
    syncOut(seq, id);
    return { clip: describeId(seq, id), previous: old, source: P.describeItem(item) };
  };

  // ---- queries -----------------------------------------------------------------------------
  P.fn.get_clip_info = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var c = ref.clip;
    var d = P.describeRef(ref);
    var item = P.attempt(function () {
      return c.projectItem;
    }, null);
    var inOrder = ordered(ref.track);
    var prev = null;
    var next = null;
    var comps = [];
    var i;
    for (i = 0; i < inOrder.length; i++) {
      if (inOrder[i].index === ref.clip_index) {
        prev = i > 0 ? inOrder[i - 1] : null;
        next = i < inOrder.length - 1 ? inOrder[i + 1] : null;
        break;
      }
    }
    d.sequence_id = String(seq.sequenceID);
    d.track_name = ref.track.name;
    d.start_frame = P.secToFrames(seq, d.start);
    d.end_frame = P.secToFrames(seq, d.end);
    d.duration_frames = P.secToFrames(seq, d.duration);
    d.start_timecode = P.tc(seq, d.start);
    d.end_timecode = P.tc(seq, d.end);
    d.is_adjustment_layer = P.attempt(function () {
      return !!c.isAdjustmentLayer();
    }, false);
    d.is_graphic = P.attempt(function () {
      return !!c.isMGT();
    }, false);
    d.source = item ? P.describeItem(item) : null;
    d.is_still = isStillItem(item);
    d.linked_clips = describeIds(seq, linkedIds(c));
    d.previous_clip = prev ? P.describeClip(prev.clip, ref.track_type, ref.track_index, prev.index) : null;
    d.next_clip = next ? P.describeClip(next.clip, ref.track_type, ref.track_index, next.index) : null;
    d.gap_before = P.r(d.start - (prev ? S(prev.end) : 0));
    d.gap_after = next ? P.r(S(next.start) - d.end) : null;
    for (i = 0; i < c.components.numItems; i++) {
      comps.push({ index: i, name: c.components[i].displayName, match_name: c.components[i].matchName });
    }
    d.components = comps;
    return d;
  };

  P.fn.list_clips = function (a) {
    var seq = P.seq(a);
    var f = trackFilter(seq, a);
    var limit = P.has(a, "limit") ? Number(a.limit) : 1000;
    var contains = P.has(a, "name_contains") ? P.lower(a.name_contains) : null;
    var re = null;
    var out = [];
    var total = 0;
    if (P.has(a, "name_regex")) {
      try {
        re = new RegExp(String(a.name_regex), "i");
      } catch (e) {
        P.fail("name_regex is not a valid regular expression: " + e.message, "BAD_ARGS");
      }
    }
    eachTrack(seq, f, function (track, type, index) {
      var inOrder = ordered(track);
      var i, c, d;
      for (i = 0; i < inOrder.length; i++) {
        c = inOrder[i].clip;
        if (contains !== null && P.lower(c.name).indexOf(contains) < 0) {
          continue;
        }
        if (re && !re.test(String(c.name))) {
          continue;
        }
        d = P.describeClip(c, type, index, inOrder[i].index);
        if (P.has(a, "item_id") && d.item_id !== String(a.item_id)) {
          continue;
        }
        if (a.disabled_only && !d.disabled) {
          continue;
        }
        total++;
        if (out.length < limit) {
          out.push(d);
        }
      }
    });
    return { sequence_id: String(seq.sequenceID), total: total, returned: out.length, truncated: total > out.length, clips: out };
  };

  P.fn.get_clip_at_time = function (a) {
    var seq = P.seq(a);
    var f = trackFilter(seq, a);
    var time = num(a, "time");
    var video = [];
    var audio = [];
    eachTrack(seq, f, function (track, type, index) {
      var i, c, d;
      for (i = 0; i < track.clips.numItems; i++) {
        c = track.clips[i];
        if (P.sec(c.start) <= time + 0.000001 && P.sec(c.end) > time + 0.000001) {
          d = P.describeClip(c, type, index, i);
          d.offset_in_clip = P.r(time - d.start);
          d.source_time = P.r(d.in_point + (time - d.start) * speedOf(c));
          if (type === "video") {
            video.unshift(d);
          } else {
            audio.push(d);
          }
          break;
        }
      }
    });
    return { time: time, timecode: P.tc(seq, time), count: video.length + audio.length, clips: video.concat(audio) };
  };

  P.fn.get_clips_in_range = function (a) {
    var seq = P.seq(a);
    var f = trackFilter(seq, a);
    var s = num(a, "start");
    var e = num(a, "end");
    var out = [];
    if (!(e > s)) {
      P.fail("end must be after start.", "BAD_ARGS");
    }
    eachTrack(seq, f, function (track, type, index) {
      var i, c, cs, ce, d;
      for (i = 0; i < track.clips.numItems; i++) {
        c = track.clips[i];
        cs = P.sec(c.start);
        ce = P.sec(c.end);
        if (ce <= s + 0.000001 || cs >= e - 0.000001) {
          continue;
        }
        if (a.fully_inside && (cs < s - 0.000001 || ce > e + 0.000001)) {
          continue;
        }
        d = P.describeClip(c, type, index, i);
        d.seconds_in_range = P.r(Math.min(ce, e) - Math.max(cs, s));
        d.fully_inside = cs >= s - 0.000001 && ce <= e + 0.000001;
        out.push(d);
      }
    });
    return { start: s, end: e, count: out.length, clips: out };
  };

  // ---- cutting -----------------------------------------------------------------------------
  P.fn.razor_track = function (a) {
    var seq = P.seq(a);
    var type = P.trackType(P.need(a, "track_type"));
    var index = Number(P.need(a, "track_index"));
    var at = snapTicks(seq, num(a, "time"));
    var cut = razorTrack(seq, type, index, at);
    return {
      cut: cut,
      time: S(at),
      left: cut ? describeEdge(seq, type, index, at, "end") : null,
      right: cut ? describeEdge(seq, type, index, at, "start") : null,
      clips_on_track: P.track(seq, type, index).clips.numItems
    };
  };

  P.fn.razor_all_tracks = function (a) {
    var seq = P.seq(a);
    var at = snapTicks(seq, num(a, "time"));
    var before = countClips(seq);
    var starting = [];
    var list = [];
    var cuts;
    eachTrack(seq, null, function (track, type, index) {
      if (!a.targeted_only || track.isTargeted()) {
        list.push({ type: type, index: index });
      }
    });
    cutAt(seq, at, list);
    cuts = countClips(seq) - before;
    eachTrack(seq, null, function (track, type, index) {
      var r = clipAtEdge(seq, type, index, at, "start");
      if (r && clipAtEdge(seq, type, index, at, "end")) {
        starting.push(P.describeRef(r));
      }
    });
    return { time: S(at), cuts: cuts, targeted_only: !!a.targeted_only, tracks_considered: list.length, clips_starting_at_time: starting, total_clips: before + cuts };
  };

  /** One batch of cut times; the server splits long lists over several calls. */
  P.fn.razor_at_times = function (a) {
    var seq = P.seq(a);
    var f = trackFilter(seq, a);
    var times = P.need(a, "times");
    var results = [];
    var total = 0;
    if (!P.isArray(times) || times.length > 16) {
      P.fail("times must be an array of at most 16 numbers per host call.", "BAD_ARGS");
    }
    P.each(times, function (v) {
      var at = snapTicks(seq, Number(v));
      var n;
      if (isNaN(at)) {
        P.fail("times must be numbers.", "BAD_ARGS");
      }
      n = razorTracks(seq, at, f);
      total += n;
      results.push({ time: S(at), cuts: n });
    });
    return { cuts: total, results: results, total_clips: countClips(seq) };
  };

  P.fn.split_clip = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var at = snapTicks(seq, num(a, "time"));
    var tol = ft(seq) / 2;
    var out = { time: S(at), left: null, right: null, linked: [] };
    var members, tracks, hits;
    if (!(at > tk(ref.clip.start) + tol && at < tk(ref.clip.end) - tol)) {
      P.fail(
        "time " + S(at) + " s is not inside the clip (" + P.sec(ref.clip.start) + " - " + P.sec(ref.clip.end) + " s). A cut needs at least one frame on each side.",
        "BAD_ARGS"
      );
    }
    members = family(ref, flag(a, "include_linked", true));
    tracks = [];
    P.each(members, function (id) {
      var r = findClip(seq, id);
      if (r && tk(r.clip.start) < at - tol && tk(r.clip.end) > at + tol) {
        tracks.push({ type: r.track_type, index: r.track_index });
      }
    });
    hits = cutAt(seq, at, tracks);
    P.each(hits, function (h) {
      var pair = {
        left: describeEdge(seq, h.type, h.index, at, "end"),
        right: describeEdge(seq, h.type, h.index, at, "start")
      };
      if (h.type === ref.track_type && h.index === ref.track_index) {
        out.left = pair.left;
        out.right = pair.right;
      } else {
        out.linked.push(pair);
      }
    });
    if (out.left === null || out.right === null) {
      P.fail("Premiere did not cut the clip at " + S(at) + " s.", "FAILED");
    }
    return out;
  };

  // ---- durations ---------------------------------------------------------------------------
  /**
   * The one engine behind duration changes and removals. spec: {"id_<clipId>": new duration in
   * ticks, 0 = remove the clip}.
   *
   * ripple=false: clips change in place; a clip never grows past the next clip on its track.
   * ripple=true:  every change is a "change point" at the clip's old end; each clip of EVERY track
   *               that starts at or after a change point shifts by its delta, so the whole sequence
   *               stays in sync. A track on which that would make clips collide falls back to its
   *               own changes only, or stays untouched (and is reported) when it has none.
   * Growth is limited by the source media. Order: remove and shrink, move, grow - nothing collides.
   */
  function relayout(seq, spec, ripple) {
    var tracks = [];
    var cache = {};
    var points = [];
    var notRippled = [];
    var removed = [];
    var moves = [];
    var tol = ft(seq) / 2;

    function place(t, pts) {
      P.each(t.list, function (e) {
        var shift = 0;
        var k;
        for (k = 0; k < pts.length; k++) {
          if (pts[k].at <= e.start + tol) {
            shift += pts[k].delta;
          }
        }
        e.to = e.start + shift;
      });
    }
    function fits(t) {
      var prevEnd = 0;
      var ok = true;
      P.each(t.list, function (e) {
        if (e.want === 0) {
          return;
        }
        if (e.to < prevEnd - 1) {
          ok = false;
        }
        prevEnd = e.to + (e.want !== null ? e.want : e.dur);
      });
      return ok;
    }
    function ownPoints(t) {
      var out = [];
      P.each(t.list, function (e) {
        if (e.want !== null && e.want !== e.dur) {
          out.push({ at: e.end, delta: e.want - e.dur });
        }
      });
      return out;
    }

    eachTrack(seq, null, function (track, type, index) {
      var t = { type: type, index: index, list: [], changed: false };
      var inOrder = ordered(track);
      var i, c, e, v, mx;
      for (i = 0; i < inOrder.length; i++) {
        c = inOrder[i].clip;
        e = { id: String(c.nodeId), start: tk(c.start), end: tk(c.end), want: null };
        e.dur = e.end - e.start;
        e.to = e.start;
        v = spec["id_" + e.id];
        if (typeof v === "number") {
          e.want = v;
          if (v > e.dur) {
            mx = maxDurationTicks(seq, c, cache);
            if (mx !== null && v > mx) {
              e.want = Math.max(mx, e.dur);
            }
          }
          t.changed = true;
        }
        t.list.push(e);
      }
      tracks.push(t);
    });

    if (!ripple) {
      P.each(tracks, function (t) {
        P.each(t.list, function (e, i) {
          if (e.want !== null && e.want > e.dur && i < t.list.length - 1 && e.start + e.want > t.list[i + 1].start) {
            e.want = Math.max(t.list[i + 1].start - e.start, e.dur);
          }
        });
      });
    } else {
      P.each(tracks, function (t) {
        P.each(t.list, function (e) {
          var known = false;
          var k;
          if (e.want === null || e.want === e.dur) {
            return;
          }
          for (k = 0; k < points.length; k++) {
            if (Math.abs(points[k].at - e.end) <= tol) {
              known = true;
            }
          }
          if (!known) {
            points.push({ at: e.end, delta: e.want - e.dur });
          }
        });
      });
      P.each(tracks, function (t) {
        var wouldMove = false;
        place(t, points);
        if (fits(t)) {
          return;
        }
        if (t.changed) {
          place(t, ownPoints(t));
          return;
        }
        P.each(t.list, function (e) {
          if (e.to !== e.start) {
            wouldMove = true;
          }
          e.to = e.start;
        });
        if (wouldMove) {
          notRippled.push({ track_type: t.type, track_index: t.index });
        }
      });
    }

    P.each(tracks, function (t) {
      P.each(t.list, function (e) {
        var r;
        if (e.want === 0) {
          r = findClip(seq, e.id);
          if (r) {
            removed.push(P.describeRef(r));
            r.clip.remove(false, false);
          }
        } else if (e.want !== null && e.want < e.dur) {
          setEnd(seq, e.id, e.start + e.want);
        }
        if (e.want !== 0 && e.to !== e.start) {
          moves.push({ id: e.id, to: e.to });
        }
      });
    });
    applyMoves(seq, moves);
    P.each(tracks, function (t) {
      P.each(t.list, function (e) {
        if (e.want !== null && e.want > e.dur) {
          setEnd(seq, e.id, e.to + e.want);
        }
      });
    });
    return { removed: removed, tracks_not_rippled: notRippled };
  }
  function durationMap(seq, members, deltaTk, durTk) {
    var map = {};
    P.each(members, function (id) {
      var r = findClip(seq, id);
      if (r) {
        map["id_" + id] = durTk !== null ? durTk : tk(r.clip.end) - tk(r.clip.start) + deltaTk;
      }
    });
    return map;
  }
  function editResult(seq, members, extra) {
    var out = extra || {};
    out.clip = describeId(seq, members[0]);
    out.linked = describeIds(seq, members.slice(1));
    out.sequence_duration = seqEnd(seq);
    return out;
  }

  P.fn.trim_clip_end = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var members = family(ref, flag(a, "include_linked", true));
    var oldEnd = tk(ref.clip.end);
    var start = tk(ref.clip.start);
    var newEnd, done;
    if (P.has(a, "time") === P.has(a, "delta")) {
      P.fail("Pass exactly one of time or delta.", "BAD_ARGS");
    }
    newEnd = P.has(a, "time") ? snapTicks(seq, num(a, "time")) : oldEnd + snapTicks(seq, num(a, "delta"));
    if (newEnd < start + ft(seq)) {
      P.fail("The new end (" + S(newEnd) + " s) must be at least one frame after the clip start (" + S(start) + " s).", "BAD_ARGS");
    }
    done = relayout(seq, durationMap(seq, members, newEnd - oldEnd, null), !!a.ripple);
    return editResult(seq, members, { requested_end: S(newEnd), previous_end: S(oldEnd), ripple: !!a.ripple, tracks_not_rippled: done.tracks_not_rippled });
  };

  P.fn.set_clip_duration = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var members = family(ref, flag(a, "include_linked", true));
    var dur = snapTicks(seq, num(a, "duration"));
    var old = tk(ref.clip.end) - tk(ref.clip.start);
    var done;
    if (dur < ft(seq)) {
      P.fail("duration must be at least one frame.", "BAD_ARGS");
    }
    done = relayout(seq, durationMap(seq, members, 0, dur), !!a.ripple);
    return editResult(seq, members, { requested_duration: S(dur), previous_duration: S(old), ripple: !!a.ripple, tracks_not_rippled: done.tracks_not_rippled });
  };

  P.fn.set_clips_duration = function (a) {
    var seq = P.seq(a);
    var dur = snapTicks(seq, num(a, "duration"));
    var withLinked = flag(a, "include_linked", true);
    var ripple = flag(a, "ripple", true);
    var map = {};
    var chosen = [];
    var notFound = [];
    var before = seqEnd(seq);
    var f, changed, done;
    function add(ref) {
      P.each(family(ref, withLinked), function (id) {
        if (typeof map["id_" + id] !== "number") {
          map["id_" + id] = dur;
          chosen.push(id);
        }
      });
    }
    function wanted(clip) {
      return !a.stills_only || isStillItem(clip.projectItem);
    }
    if (dur < ft(seq)) {
      P.fail("duration must be at least one frame.", "BAD_ARGS");
    }
    if (P.has(a, "clip_ids")) {
      P.each(a.clip_ids, function (id) {
        var ref = findClip(seq, id);
        if (!ref) {
          notFound.push(String(id));
        } else if (wanted(ref.clip)) {
          add(ref);
        }
      });
    } else {
      f = { type: P.trackType(a.track_type), index: null };
      if (P.has(a, "track_index")) {
        f.index = Number(a.track_index);
        P.track(seq, f.type, f.index);
      }
      eachTrack(seq, f, function (track, tt, ti) {
        var i;
        for (i = 0; i < track.clips.numItems; i++) {
          if (wanted(track.clips[i])) {
            add({ clip: track.clips[i], track: track, track_type: tt, track_index: ti, clip_index: i });
          }
        }
      });
    }
    done = relayout(seq, map, ripple);
    changed = describeIds(seq, chosen);
    return {
      requested_duration: S(dur),
      ripple: ripple,
      changed: changed.length,
      clips: changed,
      not_found: notFound,
      tracks_not_rippled: done.tracks_not_rippled,
      sequence_duration_before: before,
      sequence_duration: seqEnd(seq)
    };
  };

  // ---- trimming ----------------------------------------------------------------------------
  /** A start trim clamped so the clip never runs into the previous clip or before source frame 0. */
  function clampedStart(seq, ref, wantTk) {
    var c = ref.clip;
    var b = boundsOf(ref);
    var f = ft(seq);
    var to = wantTk;
    var head;
    if (to < b.prevEnd) {
      to = b.prevEnd;
    }
    if (to < tk(c.start)) {
      head = Math.floor(tk(c.inPoint) / speedOf(c) / f + 0.01) * f;
      if (tk(c.start) - to > head) {
        to = tk(c.start) - head;
      }
    }
    return to;
  }

  P.fn.trim_clip_start = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var members = family(ref, flag(a, "include_linked", true));
    var oldStart = tk(ref.clip.start);
    var newStart, delta;
    if (P.has(a, "time") === P.has(a, "delta")) {
      P.fail("Pass exactly one of time or delta.", "BAD_ARGS");
    }
    newStart = P.has(a, "time") ? snapTicks(seq, num(a, "time")) : oldStart + snapTicks(seq, num(a, "delta"));
    if (newStart < 0) {
      newStart = 0;
    }
    if (newStart > tk(ref.clip.end) - ft(seq)) {
      P.fail("The new start (" + S(newStart) + " s) must be at least one frame before the clip end (" + P.sec(ref.clip.end) + " s).", "BAD_ARGS");
    }
    delta = newStart - oldStart;
    P.each(members, function (id) {
      var r = findClip(seq, id);
      var to;
      if (!r) {
        return;
      }
      to = clampedStart(seq, r, tk(r.clip.start) + delta);
      if (to < tk(r.clip.end)) {
        setStartTrim(seq, id, to);
      }
    });
    return editResult(seq, members, { requested_start: S(newStart), previous_start: S(oldStart) });
  };

  P.fn.set_clip_bounds = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var members = family(ref, flag(a, "include_linked", true));
    var rg = rangeTicks(seq, a);
    var old = { start: P.sec(ref.clip.start), end: P.sec(ref.clip.end) };
    var dStart = rg.s - tk(ref.clip.start);
    var dEnd = rg.e - tk(ref.clip.end);
    var cache = {};
    P.each(members, function (id) {
      var r = findClip(seq, id);
      var b, s, e, cs, ce, mx;
      if (!r) {
        return;
      }
      b = boundsOf(r);
      cs = tk(r.clip.start);
      ce = tk(r.clip.end);
      s = clampedStart(seq, r, cs + dStart);
      e = ce + dEnd;
      if (b.nextStart !== null && e > b.nextStart) {
        e = b.nextStart;
      }
      if (e <= s) {
        return;
      }
      // When the clip jumps past its own end, move the end first so its length never drops to zero.
      if (s >= ce) {
        setEnd(seq, id, e);
        setStartTrim(seq, id, s);
      } else {
        setStartTrim(seq, id, s);
        setEnd(seq, id, e);
      }
      // never past the end of the source media
      r = findClip(seq, id);
      mx = maxDurationTicks(seq, r.clip, cache);
      if (mx !== null && tk(r.clip.end) - tk(r.clip.start) > mx) {
        setEnd(seq, id, tk(r.clip.start) + mx);
      }
    });
    return editResult(seq, members, { requested: { start: S(rg.s), end: S(rg.e) }, previous: old });
  };

  P.fn.set_clip_in_out = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var id = String(ref.clip.nodeId);
    var c = ref.clip;
    var sp = speedOf(c);
    var startTk = tk(c.start);
    var oldIn = tk(c.inPoint) / P.TICKS;
    var oldOut = oldIn + ((tk(c.end) - startTk) * sp) / P.TICKS;
    var old = { source_in: P.r(oldIn), source_out: P.r(oldOut), start: P.sec(c.start), end: P.sec(c.end) };
    var b = boundsOf(ref);
    var md = mediaDuration(
      P.attempt(function () {
        return c.projectItem;
      }, null),
      null
    );
    var i, o, newEnd;
    if (!P.has(a, "source_in") && !P.has(a, "source_out")) {
      P.fail("Pass source_in and/or source_out.", "BAD_ARGS");
    }
    i = P.has(a, "source_in") ? num(a, "source_in") : oldIn;
    o = P.has(a, "source_out") ? num(a, "source_out") : oldOut;
    if (!(o > i)) {
      P.fail("source_out (" + P.r(o) + " s) must be after source_in (" + P.r(i) + " s).", "BAD_ARGS");
    }
    if (md !== null && o > md + 0.5 / P.fps(seq)) {
      P.fail("source_out (" + P.r(o) + " s) is past the end of the media (" + P.r(md) + " s).", "BAD_ARGS");
    }
    newEnd = startTk + snapTicks(seq, (o - i) / sp);
    if (newEnd < startTk + ft(seq)) {
      P.fail("The source range must be at least one frame long.", "BAD_ARGS");
    }
    if (b.nextStart !== null && newEnd > b.nextStart) {
      P.fail(
        "The clip would become " + S(newEnd - startTk) + " s long and run into the next clip at " + S(b.nextStart) + " s. Move or trim that clip first, or use slip_clip to keep the duration.",
        "BAD_ARGS"
      );
    }
    setProp(c, "inPoint", Math.round(i * P.TICKS));
    c = findClip(seq, id).clip;
    setProp(c, "end", newEnd);
    c = findClip(seq, id).clip;
    setProp(c, "outPoint", Math.round(i * P.TICKS) + (newEnd - startTk) * sp);
    return { clip: describeId(seq, id), previous: old, requested: { source_in: i, source_out: o } };
  };

  // ---- removing ----------------------------------------------------------------------------
  function removeIds(seq, list) {
    var removed = [];
    P.each(list, function (id) {
      var ref = findClip(seq, id);
      if (!ref) {
        return;
      }
      removed.push(P.describeRef(ref));
      ref.clip.remove(false, false);
    });
    return removed;
  }
  /** Remove clips through the layout engine (see relayout for what ripple means). */
  function removeClips(seq, list, ripple) {
    var spec = {};
    P.each(list, function (id) {
      spec["id_" + id] = 0;
    });
    return relayout(seq, spec, ripple);
  }

  P.fn.remove_clip = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var members = family(ref, flag(a, "include_linked", true));
    var before = seqEnd(seq);
    var n = countClips(seq);
    var done = removeClips(seq, members, !!a.ripple);
    return {
      removed: done.removed,
      removed_count: n - countClips(seq),
      ripple: !!a.ripple,
      tracks_not_rippled: done.tracks_not_rippled,
      sequence_duration_before: before,
      sequence_duration: seqEnd(seq)
    };
  };

  P.fn.remove_clips = function (a) {
    var seq = P.seq(a);
    var withLinked = flag(a, "include_linked", true);
    var list = [];
    var seen = {};
    var notFound = [];
    var before = seqEnd(seq);
    var n = countClips(seq);
    var done;
    P.each(P.need(a, "clip_ids"), function (id) {
      var ref = findClip(seq, id);
      if (!ref) {
        notFound.push(String(id));
        return;
      }
      P.each(family(ref, withLinked), function (x) {
        if (seen["id_" + x] !== true) {
          seen["id_" + x] = true;
          list.push(x);
        }
      });
    });
    done = removeClips(seq, list, !!a.ripple);
    return {
      removed: done.removed,
      removed_count: n - countClips(seq),
      not_found: notFound,
      ripple: !!a.ripple,
      tracks_not_rippled: done.tracks_not_rippled,
      sequence_duration_before: before,
      sequence_duration: seqEnd(seq)
    };
  };

  // ---- moving ------------------------------------------------------------------------------
  P.fn.move_clip = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var members = family(ref, flag(a, "include_linked", true));
    var old = tk(ref.clip.start);
    var minStart = old;
    var plan = [];
    var delta;
    if (P.has(a, "delta") === P.has(a, "start")) {
      P.fail("Pass exactly one of delta or start.", "BAD_ARGS");
    }
    delta = P.has(a, "delta") ? snapTicks(seq, num(a, "delta")) : snapTicks(seq, num(a, "start")) - old;
    P.each(members, function (id) {
      var r = findClip(seq, id);
      if (r) {
        plan.push({ id: id, type: r.track_type, index: r.track_index, to: tk(r.clip.start) + delta, dur: tk(r.clip.end) - tk(r.clip.start) });
        if (tk(r.clip.start) < minStart) {
          minStart = tk(r.clip.start);
        }
      }
    });
    if (minStart + delta < 0) {
      P.fail("The move would put a clip before the start of the sequence (earliest start " + S(minStart) + " s, delta " + S(delta) + " s).", "BAD_ARGS");
    }
    P.each(plan, function (p) {
      // overwrite semantics, made explicit: free the destination on that track, then move
      clearSpan(seq, p.type, p.index, p.to, p.to + p.dur, p.id);
      moveClipTo(seq, p.id, p.to);
    });
    return editResult(seq, members, { previous_start: S(old), requested_delta: S(delta) });
  };

  P.fn.move_clips = function (a) {
    var seq = P.seq(a);
    var withLinked = flag(a, "include_linked", true);
    var delta = snapTicks(seq, num(a, "delta"));
    var plan = [];
    var moving = {};
    var notFound = [];
    var minStart = null;
    var moved;
    P.each(P.need(a, "clip_ids"), function (id) {
      var ref = findClip(seq, id);
      if (!ref) {
        notFound.push(String(id));
        return;
      }
      P.each(family(ref, withLinked), function (x) {
        var r;
        if (moving["id_" + x] === true) {
          return;
        }
        r = findClip(seq, x);
        if (!r) {
          return;
        }
        moving["id_" + x] = true;
        plan.push({ id: x, type: r.track_type, index: r.track_index, to: tk(r.clip.start) + delta, dur: tk(r.clip.end) - tk(r.clip.start) });
        if (minStart === null || tk(r.clip.start) < minStart) {
          minStart = tk(r.clip.start);
        }
      });
    });
    if (!plan.length) {
      P.fail("None of the clip_ids exist in this sequence.", "NOT_FOUND");
    }
    if (minStart + delta < 0) {
      P.fail("The move would put a clip before the start of the sequence (earliest start " + S(minStart) + " s, delta " + S(delta) + " s).", "BAD_ARGS");
    }
    // Free every destination first (clips that move themselves are spared), then move in a safe order.
    P.each(plan, function (p) {
      clearSpan(seq, p.type, p.index, p.to, p.to + p.dur, moving);
    });
    moved = applyMoves(seq, plan);
    return {
      requested_delta: S(delta),
      clips_moved: moved,
      clips: describeIds(
        seq,
        P.map(plan, function (p) {
          return p.id;
        })
      ),
      not_found: notFound,
      sequence_duration: seqEnd(seq)
    };
  };

  P.fn.move_clip_to_track = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var id = String(ref.clip.nodeId);
    var type = ref.track_type;
    var target = Number(P.need(a, "target_track_index"));
    var startTk = tk(ref.clip.start);
    var dur = tk(ref.clip.end) - startTk;
    var to = P.has(a, "start") ? snapTicks(seq, num(a, "start")) : startTk;
    var old = P.describeRef(ref);
    var before, made, moved, hit, off, tc;
    P.track(seq, type, target);
    if (target === ref.track_index) {
      P.fail("The clip is already on " + type + " track " + target + ". Use move_clip to move it in time.", "BAD_ARGS");
    }
    clearSpan(seq, type, target, to, to + dur, id);
    before = snapshot(seq);
    off = to - startTk;
    tc = P.tc(seq, Math.abs(off) / P.TICKS);
    P.qeClip(seq, findClip(seq, id)).moveToTrack(type === "video" ? target - ref.track_index : 0, type === "audio" ? target - ref.track_index : 0, off < 0 ? "-" + tc : tc, false);
    moved = findClip(seq, id);
    made = P.filter(createdSince(seq, before), function (d) {
      return d.track_type === type && d.track_index === target;
    });
    if (moved && moved.track_index === target) {
      hit = id;
    } else if (made.length) {
      // QE left the original in place and made a copy: finish the move by removing the original
      hit = made[0].clip_id;
      if (moved) {
        moved.clip.remove(false, false);
      }
    } else {
      P.fail("Premiere did not move the clip to " + type + " track " + target + ".", "FAILED");
    }
    moveClipTo(seq, hit, to);
    return { clip: describeId(seq, hit), previous: old, sequence_duration: seqEnd(seq) };
  };

  // ---- slip / slide / roll (QE) ------------------------------------------------------------
  /** A QE offset: timecode string with a leading "-" for negative values. */
  function qeOffset(seq, ticks) {
    var tc = P.tc(seq, Math.abs(ticks) / P.TICKS);
    return ticks < 0 ? "-" + tc : tc;
  }
  function neighbours(seq, ref) {
    var tol = ft(seq) / 2;
    var self = String(ref.clip.nodeId);
    var start = tk(ref.clip.start);
    var end = tk(ref.clip.end);
    var out = { prev: null, next: null };
    var i, c;
    for (i = 0; i < ref.track.clips.numItems; i++) {
      c = ref.track.clips[i];
      if (String(c.nodeId) === self) {
        continue;
      }
      if (Math.abs(tk(c.end) - start) <= tol) {
        out.prev = String(c.nodeId);
      } else if (Math.abs(tk(c.start) - end) <= tol) {
        out.next = String(c.nodeId);
      }
    }
    return out;
  }

  P.fn.slip_clip = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var members = family(ref, flag(a, "include_linked", true));
    var want = snapTicks(seq, num(a, "offset"));
    var oldIn = tk(ref.clip.inPoint);
    var cache = {};
    var off = want;
    var f = ft(seq);
    // Clamp to the source media every member really has.
    P.each(members, function (id) {
      var r = findClip(seq, id);
      var c, sp, head, md, tail;
      if (!r) {
        return;
      }
      c = r.clip;
      sp = speedOf(c);
      head = Math.floor(tk(c.inPoint) / f + 0.01) * f;
      if (off < -head) {
        off = -head;
      }
      md = mediaDuration(
        P.attempt(function () {
          return c.projectItem;
        }, null),
        cache
      );
      if (md !== null) {
        tail = Math.floor((md * P.TICKS - (tk(c.inPoint) + (tk(c.end) - tk(c.start)) * sp)) / f + 0.01) * f;
        if (tail < 0) {
          tail = 0;
        }
        if (off > tail) {
          off = tail;
        }
      }
    });
    if (off !== 0) {
      P.each(members, function (id) {
        var r = findClip(seq, id);
        if (r) {
          // QE slip(+n) shows EARLIER source, so the sign is flipped.
          P.qeClip(seq, r).slip(qeOffset(seq, -off), false);
          syncOut(seq, id);
        }
      });
    }
    return editResult(seq, members, {
      requested_offset: S(want),
      applied_offset: S(tk(findClip(seq, members[0]).clip.inPoint) - oldIn),
      limited_by_source: off !== want
    });
  };

  P.fn.slide_clip = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var members = family(ref, flag(a, "include_linked", true));
    var off = snapTicks(seq, num(a, "offset"));
    var oldStart = tk(ref.clip.start);
    var nb = neighbours(seq, ref);
    var usable = [];
    if (nb.prev === null || nb.next === null) {
      P.fail("A slide needs a clip touching this clip on both sides of the same track.", "BAD_ARGS");
    }
    P.each(members, function (id) {
      var r = findClip(seq, id);
      var x;
      if (!r) {
        return;
      }
      x = neighbours(seq, r);
      if (x.prev !== null && x.next !== null) {
        usable.push(id);
      } else {
        P.fail(
          'The linked clip "' + r.clip.name + '" on ' + r.track_type + " track " + r.track_index + " has no touching clips on both sides, so sliding would break sync. Pass include_linked=false to slide only this clip.",
          "BAD_ARGS"
        );
      }
    });
    if (off !== 0) {
      P.each(usable, function (id) {
        P.qeClip(seq, findClip(seq, id)).slide(qeOffset(seq, off), false);
      });
    }
    return editResult(seq, members, {
      requested_offset: S(off),
      applied_offset: S(tk(findClip(seq, members[0]).clip.start) - oldStart),
      previous_clip: describeId(seq, nb.prev),
      next_clip: describeId(seq, nb.next)
    });
  };

  P.fn.roll_edit = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var members = family(ref, flag(a, "include_linked", true));
    var off = snapTicks(seq, num(a, "offset"));
    var atStart = P.has(a, "edge") && String(a.edge) === "start";
    var oldEdit = atStart ? tk(ref.clip.start) : tk(ref.clip.end);
    var nb = neighbours(seq, ref);
    var other = atStart ? nb.prev : nb.next;
    var usable = [];
    var now;
    if (other === null) {
      P.fail("There is no clip touching the " + (atStart ? "start" : "end") + " of this clip, so there is no edit point to roll. Use trim_clip_" + (atStart ? "start" : "end") + ".", "BAD_ARGS");
    }
    P.each(members, function (id) {
      var r = findClip(seq, id);
      var x;
      if (!r) {
        return;
      }
      x = neighbours(seq, r);
      if ((atStart ? x.prev : x.next) !== null) {
        usable.push(id);
      }
    });
    if (off !== 0) {
      P.each(usable, function (id) {
        P.qeClip(seq, findClip(seq, id)).roll(qeOffset(seq, off), atStart, !atStart);
      });
    }
    now = findClip(seq, members[0]).clip;
    return editResult(seq, members, {
      edge: atStart ? "start" : "end",
      requested_offset: S(off),
      applied_offset: S((atStart ? tk(now.start) : tk(now.end)) - oldEdit),
      edit_point: atStart ? P.sec(now.start) : P.sec(now.end),
      neighbour: describeId(seq, other),
      rolled_clip_ids: usable
    });
  };

  // ---- ranges and gaps ---------------------------------------------------------------------
  /** Cut at both ends of a range and delete what lies inside, on the tracks of a filter. */
  function liftRange(seq, rg, filter) {
    var tol = ft(seq) / 2;
    var list = [];
    razorTracks(seq, rg.s, filter);
    razorTracks(seq, rg.e, filter);
    eachTrack(seq, filter, function (track) {
      var i, c;
      for (i = 0; i < track.clips.numItems; i++) {
        c = track.clips[i];
        if (tk(c.start) >= rg.s - tol && tk(c.end) <= rg.e + tol) {
          list.push(String(c.nodeId));
        }
      }
    });
    return removeIds(seq, list);
  }

  P.fn.lift_range = function (a) {
    var seq = P.seq(a);
    var rg = rangeTicks(seq, a);
    var f = trackFilter(seq, a);
    var before = seqEnd(seq);
    var removed = liftRange(seq, rg, f);
    return {
      start: S(rg.s),
      end: S(rg.e),
      removed_count: removed.length,
      removed: removed,
      sequence_duration_before: before,
      sequence_duration: seqEnd(seq)
    };
  };

  P.fn.extract_range = function (a) {
    var seq = P.seq(a);
    var rg = rangeTicks(seq, a);
    var before = seqEnd(seq);
    var removed = liftRange(seq, rg, null);
    var moved = shiftFrom(seq, rg.e, rg.s - rg.e, null, null);
    return {
      start: S(rg.s),
      end: S(rg.e),
      removed_count: removed.length,
      removed: removed,
      shifted_by: S(rg.s - rg.e),
      clips_moved: moved,
      sequence_duration_before: before,
      sequence_duration: seqEnd(seq)
    };
  };

  P.fn.insert_gap = function (a) {
    var seq = P.seq(a);
    var at = snapTicks(seq, num(a, "time"));
    var dur = snapTicks(seq, num(a, "duration"));
    var before = seqEnd(seq);
    var cuts, moved;
    if (dur < ft(seq)) {
      P.fail("duration must be at least one frame.", "BAD_ARGS");
    }
    cuts = razorTracks(seq, at, null);
    moved = shiftFrom(seq, at, dur, null, null);
    return {
      time: S(at),
      duration: S(dur),
      cuts: cuts,
      clips_moved: moved,
      sequence_duration_before: before,
      sequence_duration: seqEnd(seq)
    };
  };

  P.fn.close_gap_at = function (a) {
    var seq = P.seq(a);
    var type = P.trackType(P.need(a, "track_type"));
    var index = Number(P.need(a, "track_index"));
    var track = P.track(seq, type, index);
    var at = Math.round(num(a, "time") * P.TICKS);
    var prevEnd = 0;
    var nextStart = null;
    var moves = [];
    var linkedMoves = [];
    var stuck = [];
    var seen = {};
    var i, c, cs, ce, gap, moved;
    for (i = 0; i < track.clips.numItems; i++) {
      c = track.clips[i];
      cs = tk(c.start);
      ce = tk(c.end);
      if (cs <= at && ce > at) {
        P.fail("There is no gap at " + S(at) + " s on " + type + " track " + index + ': clip "' + c.name + '" is there.', "NOT_FOUND");
      }
      if (ce <= at) {
        if (ce > prevEnd) {
          prevEnd = ce;
        }
      } else if (nextStart === null || cs < nextStart) {
        nextStart = cs;
      }
    }
    if (nextStart === null) {
      P.fail("There is no clip after " + S(at) + " s on " + type + " track " + index + ", so there is no gap to close.", "NOT_FOUND");
    }
    gap = nextStart - prevEnd;
    for (i = 0; i < track.clips.numItems; i++) {
      c = track.clips[i];
      if (tk(c.start) >= nextStart) {
        moves.push({ id: String(c.nodeId), to: tk(c.start) - gap });
        seen["id_" + String(c.nodeId)] = true;
        if (a.include_linked) {
          P.each(linkedIds(c), function (id) {
            var r = findClip(seq, id);
            if (r && seen["id_" + id] !== true) {
              seen["id_" + id] = true;
              linkedMoves.push({ id: id, to: tk(r.clip.start) - gap });
            }
          });
        }
      }
    }
    // A linked clip follows only when it has room: the clip before it on its own track must end
    // before its new start, or be moving by the same amount.
    P.each(linkedMoves, function (m) {
      var r = findClip(seq, m.id);
      var start = tk(r.clip.start);
      var room = m.to >= 0;
      var j, other;
      for (j = 0; room && j < r.track.clips.numItems; j++) {
        other = r.track.clips[j];
        if (String(other.nodeId) !== m.id && tk(other.start) < start && tk(other.end) > m.to && seen["id_" + String(other.nodeId)] !== true) {
          room = false;
        }
      }
      if (room) {
        moves.push(m);
      } else {
        stuck.push(P.describeRef(r));
      }
    });
    moved = applyMoves(seq, moves);
    return {
      track_type: type,
      track_index: index,
      gap_start: S(prevEnd),
      gap_end: S(nextStart),
      gap_duration: S(gap),
      clips_moved: moved,
      linked_not_moved: stuck,
      sequence_duration: seqEnd(seq)
    };
  };

  P.fn.close_all_gaps = function (a) {
    var seq = P.seq(a);
    var f = trackFilter(seq, a);
    var mode = P.has(a, "mode") ? String(a.mode) : "per_track";
    var leading = flag(a, "include_leading", true);
    var before = seqEnd(seq);
    var moves = [];
    var gaps = [];
    var spans = [];
    var merged = [];
    var removedTotal = 0;
    var cursor, i, moved;
    if (mode !== "per_track" && mode !== "together") {
      P.fail('mode must be "per_track" or "together".', "BAD_ARGS");
    }
    if (mode === "per_track") {
      eachTrack(seq, f, function (track, type, index) {
        var cur = null;
        var prevEnd = 0;
        var inOrder = ordered(track);
        var j, c, cs, ce;
        for (j = 0; j < inOrder.length; j++) {
          c = inOrder[j].clip;
          cs = inOrder[j].start;
          ce = inOrder[j].end;
          if (cur === null) {
            cur = leading ? 0 : cs;
            prevEnd = cur;
          }
          if (cs > prevEnd) {
            gaps.push({ track_type: type, track_index: index, start: S(prevEnd), duration: S(cs - prevEnd) });
            removedTotal += cs - prevEnd;
          }
          if (cs !== cur) {
            moves.push({ id: String(c.nodeId), to: cur });
          }
          cur += ce - cs;
          prevEnd = ce;
        }
      });
    } else {
      eachTrack(seq, f, function (track) {
        var j;
        for (j = 0; j < track.clips.numItems; j++) {
          spans.push([tk(track.clips[j].start), tk(track.clips[j].end)]);
        }
      });
      spans.sort(function (x, y) {
        return x[0] - y[0];
      });
      P.each(spans, function (s) {
        var last = merged.length ? merged[merged.length - 1] : null;
        if (last && s[0] <= last[1]) {
          if (s[1] > last[1]) {
            last[1] = s[1];
          }
        } else {
          merged.push([s[0], s[1]]);
        }
      });
      cursor = merged.length && !leading ? merged[0][0] : 0;
      spans = [];
      for (i = 0; i < merged.length; i++) {
        if (merged[i][0] > cursor) {
          spans.push([cursor, merged[i][0] - cursor]);
          gaps.push({ start: S(cursor), duration: S(merged[i][0] - cursor) });
          removedTotal += merged[i][0] - cursor;
        }
        cursor = merged[i][1];
      }
      eachTrack(seq, f, function (track) {
        var j, c, cs, shift, g;
        for (j = 0; j < track.clips.numItems; j++) {
          c = track.clips[j];
          cs = tk(c.start);
          shift = 0;
          for (g = 0; g < spans.length; g++) {
            if (spans[g][0] < cs) {
              shift += spans[g][1];
            }
          }
          if (shift > 0) {
            moves.push({ id: String(c.nodeId), to: cs - shift });
          }
        }
      });
    }
    moved = applyMoves(seq, moves);
    return {
      mode: mode,
      gaps_closed: gaps.length,
      gaps: gaps,
      seconds_removed: S(removedTotal),
      clips_moved: moved,
      sequence_duration_before: before,
      sequence_duration: seqEnd(seq)
    };
  };
})();
