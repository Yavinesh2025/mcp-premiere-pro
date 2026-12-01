/*
 * mcp-premiere-pro host library - group "transitions": transition objects on the timeline.
 *
 * API facts verified live on Premiere Pro 26.5.2 (2026-12-01):
 *   - qe.project.getVideoTransitionList() / getAudioTransitionList() return arrays of NAME STRINGS
 *     (157 video incl. legacy and duplicate names; 3 audio). getVideoTransitionList(1) returns a
 *     108-name subset. getVideoTransitionByName("No Such Thing") still returns an object, so names
 *     are validated against the list first.
 *   - qeItem.addTransition(transition, addToStart, durationTC, offsetTC, alignment, singleSided,
 *     alignToVideo): durationTC is a timecode string (P.tc). offsetTC must be "00:00:00:00": any
 *     other offset makes the call return true and add NOTHING. alignment is the fraction of the
 *     transition that lies BEFORE the cut: 0.5 = centred, 0 = starts at the cut, 1 = ends at the
 *     cut. addToStart=true puts it on the clip's in edge, false on its out edge. At an edge with no
 *     adjacent neighbour the transition is single-sided and lies inside the clip.
 *     The call returns true even when it adds nothing, so every add reads the track back.
 *   - Premiere centres a transition on a cut even when the clips have no media handles (it uses
 *     repeated frames there, as in the UI); no error is raised.
 *     For AUDIO the alignment argument differs: 0 = ends at the cut, any value in (0, 1] = starts
 *     at the cut, values outside [0, 1] add nothing; there is no centred value.
 *   - Adding where a transition already exists swaps its type but keeps the OLD duration and
 *     position, so a replace removes the old one first.
 *   - track.transitions is a TrackItemCollection of TrackItems (type 2) with name, matchName,
 *     start, end, duration, nodeId and remove(false, false), which deletes the transition.
 *     Their start / end are WRITABLE (video and audio): that is how durations are changed and how
 *     audio transitions are centred.
 *   - QE tracks: numTransitions / getTransitionAt(i) list gaps ("Empty") and transitions
 *     ("Transition") together, so the DOM collection is used for reading and removing.
 */
(function () {
  var P = $._pmcp;

  // addTransition alignment argument. Video: fraction of the transition before the cut.
  // Audio: 0 = ends at the cut, anything in (0, 1] = starts at the cut; there is no centred value,
  // so a centred audio transition is added at the cut and then moved with the start/end setters.
  var ALIGN = { center: 0.5, start_at_cut: 0, end_at_cut: 1 };
  var ALIGN_AUDIO = { center: 1, start_at_cut: 1, end_at_cut: 0 };
  var ZERO_TC = "00:00:00:00";

  // ---- catalogue --------------------------------------------------------------------------
  function catalogue(type) {
    var q = P.qe();
    var raw = type === "audio" ? q.project.getAudioTransitionList() : q.project.getVideoTransitionList();
    var out = [];
    var seen = {};
    var i, n;
    for (i = 0; i < raw.length; i++) {
      n = String(raw[i]);
      if (!seen.hasOwnProperty("k" + n)) {
        seen["k" + n] = true;
        out.push(n);
      }
    }
    return out;
  }

  /** Canonical transition name (exact, then case-insensitive) or a NOT_FOUND error with hints. */
  function resolveName(type, name) {
    var list = catalogue(type);
    var want = P.trim(name);
    var lw = P.lower(want);
    var i, hints;
    for (i = 0; i < list.length; i++) {
      if (list[i] === want) {
        return list[i];
      }
    }
    for (i = 0; i < list.length; i++) {
      if (P.lower(list[i]) === lw) {
        return list[i];
      }
    }
    hints = P.filter(list, function (n) {
      return P.lower(n).indexOf(lw) >= 0 || lw.indexOf(P.lower(n)) >= 0;
    });
    P.fail(
      "No " + type + ' transition named "' + name + '".' + (hints.length ? " Close matches: " + hints.slice(0, 10).join(", ") : " Use list_" + type + "_transitions."),
      "NOT_FOUND"
    );
  }

  function transitionObject(type, canonical) {
    var q = P.qe();
    var t = type === "audio" ? q.project.getAudioTransitionByName(canonical) : q.project.getVideoTransitionByName(canonical);
    if (!t) {
      P.fail("Premiere could not load the " + type + ' transition "' + canonical + '".', "FAILED");
    }
    return t;
  }

  P.fn.list_video_transitions = function (a) {
    var list = catalogue("video");
    var f = P.has(a, "filter") ? P.lower(P.trim(a.filter)) : "";
    var legacy = P.has(a, "include_legacy") ? !!a.include_legacy : true;
    var names = P.filter(list, function (n) {
      var ln = P.lower(n);
      if (f && ln.indexOf(f) < 0) {
        return false;
      }
      if (!legacy && (ln.indexOf("(legacy)") >= 0 || ln.indexOf("(obsolete)") >= 0)) {
        return false;
      }
      return true;
    });
    return { total: list.length, count: names.length, names: names };
  };

  P.fn.list_audio_transitions = function () {
    var list = catalogue("audio");
    return { count: list.length, names: list };
  };

  // ---- reading the timeline ---------------------------------------------------------------
  function tol(seq) {
    return P.frameTicks(seq) / P.TICKS / 2 + 0.000001;
  }

  function clipsOf(track) {
    var out = [];
    var i;
    for (i = 0; i < track.clips.numItems; i++) {
      out.push(track.clips[i]);
    }
    return out;
  }

  function briefClip(c, index) {
    return { clip_id: String(c.nodeId), name: c.name, clip_index: index, start: P.sec(c.start), end: P.sec(c.end) };
  }

  /** Cuts on a track: places where one clip ends exactly where the next one starts. */
  function cutsOf(seq, track) {
    var cs = clipsOf(track);
    var e = tol(seq);
    var out = [];
    var i;
    for (i = 0; i + 1 < cs.length; i++) {
      if (Math.abs(P.sec(cs[i].end) - P.sec(cs[i + 1].start)) <= e) {
        out.push({ time: P.sec(cs[i + 1].start), from: cs[i], from_index: i, to: cs[i + 1], to_index: i + 1 });
      }
    }
    return out;
  }

  function alignmentName(s, en, cut, e) {
    // A centred transition of an odd number of frames sits half a frame off the cut.
    if (Math.abs((s + en) / 2 - cut) <= 2 * e) {
      return "center";
    }
    if (Math.abs(s - cut) <= e) {
      return "start_at_cut";
    }
    if (Math.abs(en - cut) <= e) {
      return "end_at_cut";
    }
    return "offset";
  }

  /** Describe one DOM transition and work out which clip edge or cut it sits on. */
  function describeTransition(seq, track, type, ti, tr, index, cuts, cs) {
    var e = tol(seq);
    var s = P.sec(tr.start);
    var en = P.sec(tr.end);
    var d = {
      track_type: type,
      track_index: ti,
      transition_index: index,
      transition_id: String(tr.nodeId),
      name: tr.name,
      match_name: P.attempt(function () {
        return tr.matchName;
      }, null),
      start: s,
      end: en,
      duration: P.r(en - s),
      cut_time: null,
      alignment: null,
      edge: null,
      from_clip: null,
      to_clip: null
    };
    var i, c;
    for (i = 0; i < cuts.length; i++) {
      c = cuts[i];
      if (c.time >= s - e && c.time <= en + e) {
        d.cut_time = c.time;
        d.edge = "cut";
        d.alignment = alignmentName(s, en, c.time, e);
        d.from_clip = briefClip(c.from, c.from_index);
        d.to_clip = briefClip(c.to, c.to_index);
        return d;
      }
    }
    for (i = 0; i < cs.length; i++) {
      if (Math.abs(P.sec(cs[i].start) - s) <= e) {
        d.edge = "clip_start";
        d.to_clip = briefClip(cs[i], i);
        return d;
      }
    }
    for (i = 0; i < cs.length; i++) {
      if (Math.abs(P.sec(cs[i].end) - en) <= e) {
        d.edge = "clip_end";
        d.from_clip = briefClip(cs[i], i);
        return d;
      }
    }
    return d;
  }

  function trackTransitions(seq, type, ti) {
    var track = P.track(seq, type, ti);
    var cuts = cutsOf(seq, track);
    var cs = clipsOf(track);
    var out = [];
    var i;
    for (i = 0; i < track.transitions.numItems; i++) {
      out.push(describeTransition(seq, track, type, Number(ti), track.transitions[i], i, cuts, cs));
    }
    return out;
  }

  function sequenceTransitions(seq, onlyType) {
    var types = onlyType ? [P.trackType(onlyType)] : ["video", "audio"];
    var out = [];
    var k, i, coll;
    for (k = 0; k < types.length; k++) {
      coll = P.tracks(seq, types[k]);
      for (i = 0; i < coll.numTracks; i++) {
        out = out.concat(trackTransitions(seq, types[k], i));
      }
    }
    return out;
  }

  P.fn.list_track_transitions = function (a) {
    var seq = P.seq(a);
    var type = P.trackType(P.need(a, "track_type"));
    var ti = Number(P.need(a, "track_index"));
    var list = trackTransitions(seq, type, ti);
    return { sequence_id: String(seq.sequenceID), track_type: type, track_index: ti, count: list.length, transitions: list };
  };

  P.fn.list_sequence_transitions = function (a) {
    var seq = P.seq(a);
    var list = sequenceTransitions(seq, P.has(a, "track_type") ? a.track_type : null);
    return { sequence_id: String(seq.sequenceID), count: list.length, transitions: list };
  };

  P.fn.get_clip_transitions = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var id = String(ref.clip.nodeId);
    var all = trackTransitions(seq, ref.track_type, ref.track_index);
    var hits = P.filter(all, function (d) {
      return (d.from_clip && d.from_clip.clip_id === id) || (d.to_clip && d.to_clip.clip_id === id);
    });
    var out = { clip: P.describeRef(ref), at_start: null, at_end: null, transitions: hits };
    P.each(hits, function (d) {
      if (d.to_clip && d.to_clip.clip_id === id) {
        out.at_start = d;
      }
      if (d.from_clip && d.from_clip.clip_id === id) {
        out.at_end = d;
      }
    });
    return out;
  };

  P.fn.list_cuts = function (a) {
    var seq = P.seq(a);
    var type = P.trackType(P.need(a, "track_type"));
    var ti = Number(P.need(a, "track_index"));
    var track = P.track(seq, type, ti);
    var cuts = cutsOf(seq, track);
    var trs = trackTransitions(seq, type, ti);
    var out = P.map(cuts, function (c) {
      var tr = null;
      P.each(trs, function (d) {
        if (d.edge === "cut" && Math.abs(d.cut_time - c.time) <= tol(seq)) {
          tr = d;
          return false;
        }
      });
      return { time: c.time, from_clip: briefClip(c.from, c.from_index), to_clip: briefClip(c.to, c.to_index), transition: tr };
    });
    return { sequence_id: String(seq.sequenceID), track_type: type, track_index: ti, clip_count: track.clips.numItems, count: out.length, cuts: out };
  };

  function findById(seq, type, ti, id) {
    var list = trackTransitions(seq, type, ti);
    var i;
    for (i = 0; i < list.length; i++) {
      if (list[i].transition_id === String(id)) {
        return list[i];
      }
    }
    return null;
  }

  /** New [start, end] for a transition of duration dur that keeps its place on the cut or edge. */
  function newSpan(seq, d, dur, alignment) {
    var s, c, f;
    if (d.edge === "cut") {
      c = d.cut_time;
      if (alignment === "start_at_cut") {
        s = c;
      } else if (alignment === "end_at_cut") {
        s = c - dur;
      } else if (alignment === "offset") {
        f = d.duration > 0 ? (c - d.start) / d.duration : 0.5;
        s = c - f * dur;
      } else {
        s = c - dur / 2;
      }
    } else if (d.edge === "clip_end") {
      s = d.end - dur;
    } else {
      s = d.start;
    }
    s = P.snap(seq, s);
    return [s, P.snap(seq, s + dur)];
  }

  /** Write a new [start, end] on an existing transition; returns the read-back, or null if Premiere did not take it. */
  function applySpan(seq, d, span) {
    var track = P.track(seq, d.track_type, d.track_index);
    var e = tol(seq);
    var tr = null;
    var i, after;
    for (i = 0; i < track.transitions.numItems; i++) {
      if (String(track.transitions[i].nodeId) === d.transition_id) {
        tr = track.transitions[i];
      }
    }
    if (!tr) {
      return null;
    }
    P.attempt(function () {
      // Move the side that goes outward first so the span never collapses on the way.
      if (span[0] < d.start) {
        tr.start = P.t(span[0]);
        tr.end = P.t(span[1]);
      } else {
        tr.end = P.t(span[1]);
        tr.start = P.t(span[0]);
      }
      return true;
    }, false);
    after = findById(seq, d.track_type, d.track_index, d.transition_id);
    if (after && Math.abs(after.start - span[0]) <= e && Math.abs(after.end - span[1]) <= e) {
      return after;
    }
    return null;
  }

  // ---- adding -------------------------------------------------------------------------------
  function idSet(track) {
    var ids = {};
    var i;
    for (i = 0; i < track.transitions.numItems; i++) {
      ids["k" + track.transitions[i].nodeId] = true;
    }
    return ids;
  }

  function findTransitionAtEdge(seq, type, ti, clipId, atStart) {
    var list = trackTransitions(seq, type, ti);
    var i, d;
    for (i = 0; i < list.length; i++) {
      d = list[i];
      if (atStart && d.to_clip && d.to_clip.clip_id === clipId) {
        return d;
      }
      if (!atStart && d.from_clip && d.from_clip.clip_id === clipId) {
        return d;
      }
    }
    return null;
  }

  function removeById(seq, type, ti, id) {
    var track = P.track(seq, type, ti);
    var i;
    for (i = 0; i < track.transitions.numItems; i++) {
      if (String(track.transitions[i].nodeId) === String(id)) {
        track.transitions[i].remove(false, false);
        return true;
      }
    }
    return false;
  }

  /**
   * Add one transition on one edge of a resolved clip. Returns the described new transition.
   * opts: {type, name (canonical), duration, alignment, replace}
   */
  function addOnEdge(seq, ref, atStart, opts) {
    var type = ref.track_type;
    var ti = ref.track_index;
    var clipId = String(ref.clip.nodeId);
    var existing = findTransitionAtEdge(seq, type, ti, clipId, atStart);
    var replaced = null;
    var before, track, qi, ok, list, i, d, durTc;
    if (existing) {
      if (!opts.replace) {
        return { skipped: true, reason: "a transition already exists there", existing: existing };
      }
      removeById(seq, type, ti, existing.transition_id);
      replaced = existing;
    }
    track = P.track(seq, type, ti);
    before = idSet(track);
    qi = P.qeClip(seq, ref);
    durTc = P.tc(seq, P.snap(seq, opts.duration));
    ok = qi.addTransition(transitionObject(type, opts.name), !!atStart, durTc, ZERO_TC, (type === "audio" ? ALIGN_AUDIO : ALIGN)[opts.alignment], false, true);
    list = trackTransitions(seq, type, ti);
    for (i = 0; i < list.length; i++) {
      d = list[i];
      if (!before.hasOwnProperty("k" + d.transition_id)) {
        if (d.edge === "cut" && d.alignment !== opts.alignment) {
          d = applySpan(seq, d, newSpan(seq, d, d.duration, opts.alignment)) || d;
        }
        d.replaced = replaced;
        return d;
      }
    }
    P.fail(
      "Premiere did not add the transition (addTransition returned " + ok + ") at the " + (atStart ? "start" : "end") + " of clip " + ref.clip.name + ". The clip may be too short for the duration.",
      "FAILED"
    );
  }

  function addOpts(a, type) {
    var dflt = type === "audio" ? "Constant Power" : "Cross Dissolve";
    var alignment = P.has(a, "alignment") ? String(a.alignment) : "center";
    var dur = P.has(a, "duration") ? Number(a.duration) : 1;
    if (!ALIGN.hasOwnProperty(alignment)) {
      P.fail('alignment must be "center", "start_at_cut" or "end_at_cut"', "BAD_ARGS");
    }
    if (isNaN(dur) || dur <= 0) {
      P.fail("duration must be a positive number of seconds", "BAD_ARGS");
    }
    return {
      type: type,
      name: resolveName(type, P.has(a, "name") ? String(a.name) : dflt),
      duration: dur,
      alignment: alignment,
      replace: P.has(a, "replace_existing") ? !!a.replace_existing : true
    };
  }

  function addOnClip(a, type) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var pos = P.has(a, "position") ? String(a.position) : "end";
    var opts, out, r;
    if (ref.track_type !== type) {
      P.fail("That clip is on a " + ref.track_type + " track; use add_" + ref.track_type + "_transition.", "BAD_ARGS");
    }
    if (pos !== "start" && pos !== "end" && pos !== "both") {
      P.fail('position must be "start", "end" or "both"', "BAD_ARGS");
    }
    opts = addOpts(a, type);
    out = { clip: null, added: [], skipped: [] };
    if (pos === "start" || pos === "both") {
      r = addOnEdge(seq, ref, true, opts);
      (r.skipped ? out.skipped : out.added).push(r);
      ref = P.clipRef(seq, { clip_id: String(ref.clip.nodeId) });
    }
    if (pos === "end" || pos === "both") {
      r = addOnEdge(seq, ref, false, opts);
      (r.skipped ? out.skipped : out.added).push(r);
    }
    out.clip = P.describeRef(P.clipRef(seq, { clip_id: String(ref.clip.nodeId) }));
    return out;
  }

  P.fn.add_video_transition = function (a) {
    return addOnClip(a, "video");
  };
  P.fn.add_audio_transition = function (a) {
    return addOnClip(a, "audio");
  };

  /** The cut nearest to a time on a track, within tolerance seconds. */
  function nearestCut(seq, type, ti, time, within) {
    var cuts = cutsOf(seq, P.track(seq, type, ti));
    var best = null;
    var i, dist;
    for (i = 0; i < cuts.length; i++) {
      dist = Math.abs(cuts[i].time - time);
      if (dist <= within + tol(seq) && (!best || dist < best.dist)) {
        best = { cut: cuts[i], dist: dist };
      }
    }
    return best ? best.cut : null;
  }

  P.fn.add_transition_at_cut = function (a) {
    var seq = P.seq(a);
    var type = P.trackType(P.need(a, "track_type"));
    var ti = Number(P.need(a, "track_index"));
    var time = Number(P.need(a, "time"));
    var within = P.has(a, "tolerance") ? Number(a.tolerance) : 1;
    var opts = addOpts(a, type);
    var cut = nearestCut(seq, type, ti, time, within);
    var ref, r;
    if (!cut) {
      P.fail("No cut (two adjacent clips) within " + within + " s of " + time + " s on " + type + " track " + ti + ". Use list_cuts to see the cuts.", "NOT_FOUND");
    }
    ref = { clip: cut.from, track: P.track(seq, type, ti), track_type: type, track_index: ti, clip_index: cut.from_index };
    r = addOnEdge(seq, ref, false, opts);
    return { cut_time: cut.time, skipped: !!r.skipped, transition: r.skipped ? r.existing : r, replaced: r.skipped ? null : r.replaced };
  };

  /** Plan for add_transitions_to_all_cuts: the cuts to visit, including matching audio cuts. */
  P.fn._transitions_plan_cuts = function (a) {
    var seq = P.seq(a);
    var e = tol(seq);
    var targets = [];
    var vtracks = [];
    var seen = {};
    var type = P.has(a, "track_type") ? P.trackType(a.track_type) : "video";
    var i, k, cuts, c, links, j, l, key, acuts, n, coll;
    if (P.has(a, "track_index")) {
      P.track(seq, type, a.track_index);
      vtracks.push(Number(a.track_index));
    } else {
      coll = P.tracks(seq, type);
      for (i = 0; i < coll.numTracks; i++) {
        vtracks.push(i);
      }
    }
    for (k = 0; k < vtracks.length; k++) {
      cuts = cutsOf(seq, P.track(seq, type, vtracks[k]));
      for (i = 0; i < cuts.length; i++) {
        c = cuts[i];
        targets.push({ track_type: type, track_index: vtracks[k], time: c.time, from_clip: c.from.name, to_clip: c.to.name });
        if (type !== "video" || !a.include_audio) {
          continue;
        }
        // Matching audio cut: a linked audio clip of the outgoing clip whose track has a cut here.
        links = P.attempt(function () {
          return c.from.getLinkedItems();
        }, null);
        if (!links) {
          continue;
        }
        for (j = 0; j < links.numItems; j++) {
          l = links[j];
          if (String(l.mediaType) !== "Audio") {
            continue;
          }
          key = "a" + l.parentTrackIndex + "@" + c.time;
          if (seen.hasOwnProperty(key)) {
            continue;
          }
          acuts = cutsOf(seq, P.track(seq, "audio", l.parentTrackIndex));
          for (n = 0; n < acuts.length; n++) {
            if (Math.abs(acuts[n].time - c.time) <= e) {
              seen[key] = true;
              targets.push({ track_type: "audio", track_index: Number(l.parentTrackIndex), time: c.time, from_clip: acuts[n].from.name, to_clip: acuts[n].to.name });
              break;
            }
          }
        }
      }
    }
    return { sequence_id: String(seq.sequenceID), frame: P.r(P.frameTicks(seq) / P.TICKS), targets: targets };
  };

  // ---- removing -----------------------------------------------------------------------------
  function pickTransition(seq, a) {
    var type = P.trackType(P.need(a, "track_type"));
    var ti = Number(P.need(a, "track_index"));
    var list = trackTransitions(seq, type, ti);
    var i, time, best, dist, idx;
    if (P.has(a, "transition_index")) {
      idx = Number(a.transition_index);
      if (isNaN(idx) || idx < 0 || idx >= list.length) {
        P.fail("transition_index " + a.transition_index + " is out of range (the track has " + list.length + " transitions).", "NOT_FOUND");
      }
      return list[idx];
    }
    if (!P.has(a, "time")) {
      P.fail("Pass transition_index or time.", "BAD_ARGS");
    }
    time = Number(a.time);
    best = null;
    for (i = 0; i < list.length; i++) {
      if (time >= list[i].start - tol(seq) && time <= list[i].end + tol(seq)) {
        dist = Math.abs((list[i].start + list[i].end) / 2 - time);
        if (!best || dist < best.dist) {
          best = { d: list[i], dist: dist };
        }
      }
    }
    if (!best) {
      P.fail("No transition covers " + time + " s on " + type + " track " + ti + ".", "NOT_FOUND");
    }
    return best.d;
  }

  P.fn.remove_transition = function (a) {
    var seq = P.seq(a);
    var d = pickTransition(seq, a);
    removeById(seq, d.track_type, d.track_index, d.transition_id);
    return { removed: d, remaining: trackTransitions(seq, d.track_type, d.track_index).length };
  };

  P.fn.remove_all_transitions = function (a) {
    var seq = P.seq(a);
    var tracks = [];
    var removed = 0;
    var types, k, i, coll, track, guard, n;
    if (P.has(a, "track_index")) {
      tracks.push({ type: P.trackType(P.need(a, "track_type")), index: Number(a.track_index) });
      P.track(seq, tracks[0].type, tracks[0].index);
    } else {
      types = P.has(a, "track_type") ? [P.trackType(a.track_type)] : ["video", "audio"];
      for (k = 0; k < types.length; k++) {
        coll = P.tracks(seq, types[k]);
        for (i = 0; i < coll.numTracks; i++) {
          tracks.push({ type: types[k], index: i });
        }
      }
    }
    for (k = 0; k < tracks.length; k++) {
      track = P.track(seq, tracks[k].type, tracks[k].index);
      guard = 0;
      while (track.transitions.numItems > 0 && guard < 1000) {
        n = track.transitions.numItems;
        track.transitions[n - 1].remove(false, false);
        guard++;
        track = P.track(seq, tracks[k].type, tracks[k].index);
        if (track.transitions.numItems >= n) {
          P.fail("Premiere did not remove a transition on " + tracks[k].type + " track " + tracks[k].index + ".", "FAILED");
        }
        removed++;
      }
    }
    return { removed: removed, remaining: sequenceTransitions(seq, null).length, tracks_visited: tracks.length };
  };

  // ---- changing -----------------------------------------------------------------------------
  /** Remove an existing transition and add a new one on the same clip edge. */
  function reAdd(seq, d, name, duration, alignment) {
    var type = d.track_type;
    var atStart, clipId, ref, r;
    if (d.edge === "cut" || d.edge === "clip_end") {
      atStart = false;
      clipId = d.from_clip.clip_id;
    } else if (d.edge === "clip_start") {
      atStart = true;
      clipId = d.to_clip.clip_id;
    } else {
      P.fail("Cannot tell which clip edge this transition belongs to, so it cannot be re-created.", "UNSUPPORTED");
    }
    if (alignment === "offset" || !alignment) {
      alignment = "center";
    }
    removeById(seq, type, d.track_index, d.transition_id);
    ref = P.clipRef(seq, { clip_id: clipId });
    try {
      r = addOnEdge(seq, ref, atStart, { type: type, name: name, duration: duration, alignment: alignment, replace: true });
    } catch (e) {
      // Put the original back so a failed change never loses the transition.
      P.attempt(function () {
        return addOnEdge(seq, P.clipRef(seq, { clip_id: clipId }), atStart, {
          type: type,
          name: resolveName(type, d.name),
          duration: d.duration,
          alignment: d.alignment === "offset" || !d.alignment ? "center" : d.alignment,
          replace: true
        });
      }, null);
      throw e;
    }
    return r;
  }

  /**
   * Change a transition's duration. TrackItem.start / .end of a transition are writable in this
   * build (verified live), so the transition keeps its settings. If Premiere does not take the new
   * span, fall back to removing and re-adding it with the same name.
   */
  P.fn.set_transition_duration = function (a) {
    var seq = P.seq(a);
    var d = pickTransition(seq, a);
    var dur = Number(P.need(a, "duration"));
    var alignment = P.has(a, "alignment") ? String(a.alignment) : d.alignment;
    var after, r;
    if (isNaN(dur) || dur <= 0) {
      P.fail("duration must be a positive number of seconds", "BAD_ARGS");
    }
    if (P.has(a, "alignment") && !ALIGN.hasOwnProperty(alignment)) {
      P.fail('alignment must be "center", "start_at_cut" or "end_at_cut"', "BAD_ARGS");
    }
    after = applySpan(seq, d, newSpan(seq, d, dur, alignment));
    if (after) {
      return { before: d, after: after, method: "set start/end" };
    }
    // Premiere did not take the span: re-add the transition at the new duration.
    after = findById(seq, d.track_type, d.track_index, d.transition_id);
    r = reAdd(seq, after || d, resolveName(d.track_type, d.name), dur, alignment);
    return { before: d, after: r, method: "removed and re-added" };
  };

  P.fn.replace_transition = function (a) {
    var seq = P.seq(a);
    var d = pickTransition(seq, a);
    var name = resolveName(d.track_type, String(P.need(a, "name")));
    var r = reAdd(seq, d, name, P.has(a, "duration") ? Number(a.duration) : d.duration, d.alignment);
    return { before: d, after: r };
  };
})();
