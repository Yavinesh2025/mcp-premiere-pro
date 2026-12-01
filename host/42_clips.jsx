/*
 * mcp-premiere-pro host library - group "clips": clip properties, timeline selection, linking
 * and read-only clip queries. Structural edits live in group "timeline".
 *
 * Verified on Premiere Pro 26.5.2:
 *   - clip.setSelected(bool, updateUI) changes one clip only (linked partners are NOT selected);
 *     seq.setSelection([]) clears; both work on a sequence that is not the active one.
 *   - clip.name and clip.disabled are writable and affect that one clip, not its linked partners.
 *   - QE timeInterpolationType: 0 frame sampling, 1 frame blending (== frameBlend true), 2 optical flow.
 *   - QE antiAliasQuality cannot be read or written (throws), QE setReverse() throws:
 *     reverse through setSpeed(speed, "", true, ...).
 *   - QE setSpeed changes one track item only: linked audio keeps its speed unless it is set too.
 *     It never ripples or lengthens a clip, and it is only exact on clips that show their whole
 *     source (see applySpeed).
 *   - clip.remove(true, x) shifts later clips only when no other track still covers the span.
 *   - seq.linkSelection()/unlinkSelection() act on the selection; unlink needs the whole link
 *     group selected. Two video clips of one track cannot be linked.
 *   - qe.project.getSequenceAt()/numSequences can still list a project that was closed earlier:
 *     only qe.project.getActiveSequence() is trusted here (P.qeSeq).
 */
(function () {
  var P = $._pmcp;

  var TI_NAMES = ["frame_sampling", "frame_blending", "optical_flow"];
  var FILTER_KEYS = [
    "name_pattern",
    "track_type",
    "track_index",
    "item_id",
    "media_path",
    "disabled",
    "selected",
    "adjustment_layer",
    "mogrt",
    "min_duration",
    "max_duration",
    "range_start",
    "range_end"
  ];
  var EPS = 0.000001;

  // ---- private helpers -------------------------------------------------------------------

  /** All clips of a sequence as refs, plus a lookup by clip id. */
  function index(seq, onlyType) {
    var out = { list: [], byId: {} };
    P.eachClip(
      seq,
      function (c, tt, ti, ci, track) {
        var ref = { clip: c, track: track, track_type: tt, track_index: ti, clip_index: ci, start_ticks: Number(c.start.ticks) };
        out.list.push(ref);
        out.byId["id_" + String(c.nodeId)] = ref;
      },
      onlyType
    );
    return out;
  }

  /** Start time, then video before audio, then track, then position. */
  function timelineOrder(refs) {
    var out = refs.slice(0);
    out.sort(function (x, y) {
      if (x.start_ticks !== y.start_ticks) {
        return x.start_ticks - y.start_ticks;
      }
      if (x.track_type !== y.track_type) {
        return x.track_type === "video" ? -1 : 1;
      }
      if (x.track_index !== y.track_index) {
        return x.track_index - y.track_index;
      }
      return x.clip_index - y.clip_index;
    });
    return out;
  }

  function describeAll(refs) {
    return P.map(refs, function (r) {
      return P.describeRef(r);
    });
  }

  function isSel(c) {
    return !!P.attempt(function () {
      return c.isSelected();
    }, false);
  }

  function selectedRefs(idx) {
    return P.filter(idx.list, function (r) {
      return isSel(r.clip);
    });
  }

  function refsByIds(seq, idx, ids) {
    var out = [];
    var seen = {};
    var missing = [];
    var i, key;
    if (!P.isArray(ids) || ids.length === 0) {
      P.fail("clip_ids must be a non-empty array of clip ids.", "BAD_ARGS");
    }
    for (i = 0; i < ids.length; i++) {
      key = "id_" + String(ids[i]);
      if (seen[key] === true) {
        continue;
      }
      seen[key] = true;
      if (idx.byId[key]) {
        out.push(idx.byId[key]);
      } else {
        missing.push(String(ids[i]));
      }
    }
    if (missing.length) {
      P.fail("No clip with clip_id " + missing.join(", ") + " in sequence " + seq.name, "NOT_FOUND", { missing: missing });
    }
    return out;
  }

  /** Clips linked to ref (without ref itself). */
  function linkedRefs(idx, ref) {
    var out = [];
    var own = String(ref.clip.nodeId);
    var l = P.attempt(function () {
      return ref.clip.getLinkedItems();
    }, null);
    var i, r;
    if (!l) {
      return out;
    }
    for (i = 0; i < l.numItems; i++) {
      if (String(l[i].nodeId) === own) {
        continue;
      }
      r = idx.byId["id_" + String(l[i].nodeId)];
      if (r) {
        out.push(r);
      }
    }
    return out;
  }

  /** refs plus everything linked to them, without duplicates. */
  function withLinked(idx, refs) {
    var out = [];
    var seen = {};
    function add(r) {
      var key = "id_" + String(r.clip.nodeId);
      if (seen[key] !== true) {
        seen[key] = true;
        out.push(r);
      }
    }
    P.each(refs, function (r) {
      add(r);
      P.each(linkedRefs(idx, r), add);
    });
    return out;
  }

  function clearSelection(seq, idx) {
    P.attempt(function () {
      seq.setSelection([]);
      return true;
    }, false);
    P.each(idx.list, function (r) {
      if (isSel(r.clip)) {
        r.clip.setSelected(false, true);
      }
    });
  }

  function applySelection(seq, idx, refs, add) {
    var i;
    if (!add) {
      clearSelection(seq, idx);
    }
    for (i = 0; i < refs.length; i++) {
      refs[i].clip.setSelected(true, i === refs.length - 1);
    }
  }

  /** Standard result of every selection tool: the selection as it is now. */
  function selectionResult(seq, out) {
    var sel = timelineOrder(selectedRefs(index(seq)));
    out = out || {};
    out.sequence_id = String(seq.sequenceID);
    out.selected_count = sel.length;
    out.clips = describeAll(sel);
    return out;
  }

  function escapeRegex(s) {
    var special = "\\^$.|?*+()[]{}";
    var out = "";
    var i, ch;
    for (i = 0; i < s.length; i++) {
      ch = s.charAt(i);
      out += special.indexOf(ch) >= 0 ? "\\" + ch : ch;
    }
    return out;
  }

  function nameMatcher(pattern, mode, caseSensitive) {
    var pat = String(pattern);
    var m = mode ? String(mode) : "contains";
    var cs = caseSensitive === true;
    var re, src, i, ch;
    if (m === "regex") {
      try {
        re = new RegExp(pat, cs ? "" : "i");
      } catch (e) {
        P.fail("name_pattern is not a valid regular expression: " + pat, "BAD_ARGS");
      }
      return function (s) {
        return re.test(String(s));
      };
    }
    if (m === "wildcard") {
      src = "";
      for (i = 0; i < pat.length; i++) {
        ch = pat.charAt(i);
        if (ch === "*") {
          src += ".*";
        } else if (ch === "?") {
          src += ".";
        } else {
          src += escapeRegex(ch);
        }
      }
      re = new RegExp("^" + src + "$", cs ? "" : "i");
      return function (s) {
        return re.test(String(s));
      };
    }
    if (m === "exact") {
      return function (s) {
        return cs ? String(s) === pat : P.lower(s) === P.lower(pat);
      };
    }
    if (m !== "contains") {
      P.fail('match must be "contains", "exact", "wildcard" or "regex".', "BAD_ARGS");
    }
    return function (s) {
      return cs ? String(s).indexOf(pat) >= 0 : P.lower(s).indexOf(P.lower(pat)) >= 0;
    };
  }

  function clipItem(c) {
    return P.attempt(function () {
      return c.projectItem || null;
    }, null);
  }
  function itemId(c) {
    var it = clipItem(c);
    return it ? String(it.nodeId) : null;
  }
  function mediaPath(c) {
    var it = clipItem(c);
    if (!it) {
      return null;
    }
    return P.attempt(function () {
      return it.getMediaPath() || null;
    }, null);
  }
  function isAdj(c) {
    return !!P.attempt(function () {
      return c.isAdjustmentLayer();
    }, false);
  }
  function isMgt(c) {
    return !!P.attempt(function () {
      return c.isMGT();
    }, false);
  }
  function speedOf(c) {
    return Number(
      P.attempt(function () {
        return c.getSpeed();
      }, 1)
    );
  }
  function reversedOf(c) {
    return !!P.attempt(function () {
      return c.isSpeedReversed();
    }, false);
  }

  function hasFilter(a) {
    var i;
    for (i = 0; i < FILTER_KEYS.length; i++) {
      if (P.has(a, FILTER_KEYS[i])) {
        return true;
      }
    }
    return false;
  }

  /** Predicate over refs built from the shared filter arguments. */
  function buildFilter(a) {
    var nameOk = P.has(a, "name_pattern") ? nameMatcher(a.name_pattern, a.match, a.case_sensitive) : null;
    var tt = P.has(a, "track_type") ? P.trackType(a.track_type) : null;
    var mp = P.has(a, "media_path") ? P.lower(P.fsPath(a.media_path)) : null;
    if (P.has(a, "track_index") && !tt) {
      P.fail("track_index needs track_type.", "BAD_ARGS");
    }
    if (P.has(a, "range_start") && P.has(a, "range_end") && Number(a.range_end) <= Number(a.range_start)) {
      P.fail("range_end must be greater than range_start.", "BAD_ARGS");
    }
    return function (ref) {
      var c = ref.clip;
      var d, p;
      if (tt && ref.track_type !== tt) {
        return false;
      }
      if (P.has(a, "track_index") && ref.track_index !== Number(a.track_index)) {
        return false;
      }
      if (nameOk && !nameOk(c.name)) {
        return false;
      }
      if (P.has(a, "item_id") && itemId(c) !== String(a.item_id)) {
        return false;
      }
      if (mp !== null) {
        p = mediaPath(c);
        if (p === null || P.lower(P.fsPath(p)).indexOf(mp) < 0) {
          return false;
        }
      }
      if (P.has(a, "disabled") && !!c.disabled !== !!a.disabled) {
        return false;
      }
      if (P.has(a, "selected") && isSel(c) !== !!a.selected) {
        return false;
      }
      if (P.has(a, "adjustment_layer") && isAdj(c) !== !!a.adjustment_layer) {
        return false;
      }
      if (P.has(a, "mogrt") && isMgt(c) !== !!a.mogrt) {
        return false;
      }
      if (P.has(a, "min_duration") || P.has(a, "max_duration")) {
        d = P.sec(c.duration);
        if (P.has(a, "min_duration") && d < Number(a.min_duration) - EPS) {
          return false;
        }
        if (P.has(a, "max_duration") && d > Number(a.max_duration) + EPS) {
          return false;
        }
      }
      if (P.has(a, "range_start") && P.sec(c.end) <= Number(a.range_start) + EPS) {
        return false;
      }
      if (P.has(a, "range_end") && P.sec(c.start) >= Number(a.range_end) - EPS) {
        return false;
      }
      return true;
    };
  }

  /** Clips a batch tool acts on: clip_ids (in that order), or the filter, or all=true. */
  function targets(seq, idx, a) {
    if (P.has(a, "clip_ids")) {
      return refsByIds(seq, idx, a.clip_ids);
    }
    if (hasFilter(a) || a.all === true) {
      return timelineOrder(P.filter(idx.list, buildFilter(a)));
    }
    P.fail("Pass clip_ids, at least one filter argument, or all=true.", "BAD_ARGS");
  }

  /** Resolve the clip of a tool call into an index ref (so linked lookups share one index). */
  function resolve(seq, idx, a) {
    var ref = P.clipRef(seq, a);
    return idx.byId["id_" + String(ref.clip.nodeId)] || ref;
  }

  function requireVideo(ref, what) {
    if (ref.track_type !== "video") {
      P.fail(what + " applies to video clips only.", "BAD_ARGS");
    }
  }

  function tiName(n) {
    var i = Number(n);
    return i >= 0 && i < TI_NAMES.length ? TI_NAMES[i] : "unknown_" + String(n);
  }

  /** Per-clip flags that only the QE DOM exposes. Activates the sequence. */
  function qeProps(seq, ref) {
    var q = P.qeClip(seq, ref);
    return {
      time_interpolation: tiName(q.timeInterpolationType),
      frame_blend: !!q.frameBlend,
      scale_to_frame_size: !!q.scaleToFrameSize
    };
  }

  /** Find a clip again after an edit that may have rebuilt its track items. */
  function refetch(seq, id, trackType, trackIndex, startTicks) {
    var idx = index(seq);
    var ref = idx.byId["id_" + String(id)];
    var best = null;
    var tol = P.frameTicks(seq) / 2;
    if (ref) {
      return ref;
    }
    P.each(idx.list, function (r) {
      if (r.track_type === trackType && r.track_index === trackIndex && Math.abs(r.start_ticks - startTicks) <= tol) {
        best = r;
        return false;
      }
    });
    if (!best) {
      P.fail("The clip could not be found again after the change.", "FAILED");
    }
    return best;
  }

  /** Length of a clip's source media in seconds (the project item's out point), or null. */
  function mediaDuration(c) {
    var it = clipItem(c);
    if (!it) {
      return null;
    }
    return P.attempt(function () {
      var o = it.getOutPoint();
      return o ? P.ticksToSec(o.ticks) : null;
    }, null);
  }

  /**
   * Position in the source media (seconds from the media start) that a clip plays `offset`
   * seconds after its start. Verified by razoring speed-changed and reversed clips:
   *   - inPoint/outPoint of a speed-changed clip are in "played" seconds (source seconds divided
   *     by the speed), so forwards the source position is (inPoint + offset) * speed;
   *   - a reversed clip measures inPoint/outPoint along the reversed media, so its source
   *     position is mediaDuration - (inPoint + offset) * speed. The media duration is read from
   *     the project item's out point, which is only the media end while the item has no out mark:
   *     results for reversed clips are therefore flagged as not exact.
   * Returns { time, exact } or null when the media duration of a reversed clip is unknown.
   */
  function sourceAt(c, offset) {
    var played = (P.ticksToSec(c.inPoint.ticks) + Number(offset)) * speedOf(c);
    var d;
    if (!reversedOf(c)) {
      return { time: played, exact: true };
    }
    d = mediaDuration(c);
    if (d === null) {
      return null;
    }
    return { time: d - played, exact: false };
  }

  /** Run fn with the sequence active for QE, then give the UI back its previous active sequence. */
  function keepingActive(fn) {
    var prev = P.attempt(function () {
      return app.project.activeSequence || null;
    }, null);
    var prevId = prev ? String(prev.sequenceID) : null;
    var out, cur;
    try {
      out = fn();
    } finally {
      cur = P.attempt(function () {
        return app.project.activeSequence ? String(app.project.activeSequence.sequenceID) : null;
      }, null);
      if (prevId && cur !== prevId) {
        P.attempt(function () {
          P.activate(prev);
          return true;
        }, false);
      }
    }
    return out;
  }

  // ---- selection -------------------------------------------------------------------------

  P.fn.get_selected_clips = function (a) {
    return selectionResult(P.seq(a));
  };

  P.fn.select_clips = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var refs = refsByIds(seq, idx, P.need(a, "clip_ids"));
    if (a.include_linked === true) {
      refs = withLinked(idx, refs);
    }
    applySelection(seq, idx, refs, a.add_to_selection === true);
    return selectionResult(seq, { matched_count: refs.length });
  };

  P.fn.select_all_clips = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var tt = P.has(a, "track_type") ? P.trackType(a.track_type) : null;
    var refs = P.filter(idx.list, function (r) {
      return !tt || r.track_type === tt;
    });
    applySelection(seq, idx, refs, false);
    return selectionResult(seq, { matched_count: refs.length });
  };

  P.fn.deselect_all_clips = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var before = selectedRefs(idx).length;
    clearSelection(seq, idx);
    return selectionResult(seq, { deselected_count: before });
  };

  P.fn.select_clips_by_name = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var ok = nameMatcher(P.need(a, "name_pattern"), a.match, a.case_sensitive);
    var tt = P.has(a, "track_type") ? P.trackType(a.track_type) : null;
    var refs = P.filter(idx.list, function (r) {
      return (!tt || r.track_type === tt) && ok(r.clip.name);
    });
    applySelection(seq, idx, refs, a.add_to_selection === true);
    return selectionResult(seq, { matched_count: refs.length });
  };

  P.fn.select_clips_in_range = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var s = Number(P.need(a, "start"));
    var e = Number(P.need(a, "end"));
    var inside = String(a.mode || "overlap") === "inside";
    var tt = P.has(a, "track_type") ? P.trackType(a.track_type) : null;
    var refs;
    if (!(e > s)) {
      P.fail("end must be greater than start.", "BAD_ARGS");
    }
    if (P.has(a, "track_index")) {
      if (!tt) {
        P.fail("track_index needs track_type.", "BAD_ARGS");
      }
      P.track(seq, tt, a.track_index);
    }
    refs = P.filter(idx.list, function (r) {
      var cs, ce;
      if (tt && r.track_type !== tt) {
        return false;
      }
      if (P.has(a, "track_index") && r.track_index !== Number(a.track_index)) {
        return false;
      }
      cs = P.sec(r.clip.start);
      ce = P.sec(r.clip.end);
      if (inside) {
        return cs >= s - EPS && ce <= e + EPS;
      }
      return ce > s + EPS && cs < e - EPS;
    });
    applySelection(seq, idx, refs, a.add_to_selection === true);
    return selectionResult(seq, { matched_count: refs.length });
  };

  P.fn.select_clips_on_track = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var tt = P.trackType(P.need(a, "track_type"));
    var ti = Number(P.need(a, "track_index"));
    var refs;
    P.track(seq, tt, ti);
    refs = P.filter(idx.list, function (r) {
      return r.track_type === tt && r.track_index === ti;
    });
    applySelection(seq, idx, refs, a.add_to_selection === true);
    return selectionResult(seq, { matched_count: refs.length });
  };

  P.fn.select_clips_by_item = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var item = P.item(a);
    var want = String(item.nodeId);
    var tt = P.has(a, "track_type") ? P.trackType(a.track_type) : null;
    var refs = P.filter(idx.list, function (r) {
      return (!tt || r.track_type === tt) && itemId(r.clip) === want;
    });
    applySelection(seq, idx, refs, a.add_to_selection === true);
    return selectionResult(seq, { matched_count: refs.length, item_id: want, item_name: item.name });
  };

  P.fn.invert_clip_selection = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var tt = P.has(a, "track_type") ? P.trackType(a.track_type) : null;
    var refs = P.filter(idx.list, function (r) {
      var s = isSel(r.clip);
      if (tt && r.track_type !== tt) {
        return s;
      }
      return !s;
    });
    applySelection(seq, idx, refs, false);
    return selectionResult(seq);
  };

  P.fn.select_linked_clips = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var sel = selectedRefs(idx);
    var all = withLinked(idx, sel);
    var added = P.filter(all, function (r) {
      return !isSel(r.clip);
    });
    applySelection(seq, idx, added, true);
    return selectionResult(seq, { added_count: added.length });
  };

  P.fn.remove_selected_clips = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var ripple = a.ripple === true;
    var sel = timelineOrder(selectedRefs(idx));
    var removed, i, after, failed;
    if (sel.length === 0) {
      P.fail("No clips are selected in sequence " + seq.name + ".", "NOT_FOUND");
    }
    removed = describeAll(sel);
    // Latest first: a ripple never moves a clip that is still waiting to be removed.
    for (i = sel.length - 1; i >= 0; i--) {
      sel[i].clip.remove(ripple, true);
    }
    after = index(seq);
    failed = [];
    P.each(removed, function (d) {
      if (after.byId["id_" + d.clip_id]) {
        failed.push(d.clip_id);
      }
    });
    if (failed.length) {
      P.fail("Premiere did not remove " + failed.length + " of " + removed.length + " selected clips.", "FAILED", { not_removed: failed });
    }
    return {
      sequence_id: String(seq.sequenceID),
      ripple: ripple,
      removed_count: removed.length,
      removed: removed,
      remaining_clip_count: after.list.length
    };
  };

  // ---- enabled / name --------------------------------------------------------------------

  P.fn.set_clip_enabled = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var ref = resolve(seq, idx, a);
    var enabled = P.need(a, "enabled") === true;
    var linked = a.include_linked === false ? [] : linkedRefs(idx, ref);
    ref.clip.disabled = !enabled;
    P.each(linked, function (r) {
      r.clip.disabled = !enabled;
    });
    if (!!ref.clip.disabled !== !enabled) {
      P.fail("Premiere did not change the clip's enabled state.", "FAILED");
    }
    return { enabled: !ref.clip.disabled, clip: P.describeRef(ref), linked_changed: describeAll(linked) };
  };

  P.fn.set_clips_enabled = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var enabled = P.need(a, "enabled") === true;
    var refs = targets(seq, idx, a);
    var changed = 0;
    P.each(refs, function (r) {
      if (!!r.clip.disabled !== !enabled) {
        r.clip.disabled = !enabled;
        changed++;
      }
    });
    return {
      sequence_id: String(seq.sequenceID),
      enabled: enabled,
      matched_count: refs.length,
      changed_count: changed,
      clips: describeAll(refs)
    };
  };

  /** Rename one clip; the QE DOM is the fallback if the DOM name does not stick. */
  function renameRef(seq, ref, name) {
    ref.clip.name = name;
    if (ref.clip.name !== name) {
      P.attempt(function () {
        P.qeClip(seq, ref).setName(name);
        return true;
      }, false);
    }
    if (ref.clip.name !== name) {
      P.fail('Premiere did not rename the clip "' + ref.clip.name + '".', "FAILED");
    }
  }

  P.fn.rename_clip = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var ref = resolve(seq, idx, a);
    var name = String(P.need(a, "name"));
    var old = ref.clip.name;
    var linked = a.include_linked === false ? [] : linkedRefs(idx, ref);
    if (P.trim(name) === "") {
      P.fail("name must not be empty.", "BAD_ARGS");
    }
    renameRef(seq, ref, name);
    P.each(linked, function (r) {
      renameRef(seq, r, name);
    });
    return { previous_name: old, clip: P.describeRef(ref), linked_renamed: describeAll(linked) };
  };

  function pad(n, width) {
    var neg = n < 0;
    var s = String(Math.abs(n));
    while (s.length < width) {
      s = "0" + s;
    }
    return neg ? "-" + s : s;
  }

  function fill(pattern, key, value) {
    return pattern.split("{" + key + "}").join(String(value));
  }

  P.fn.rename_clips = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var pattern = String(P.need(a, "pattern"));
    var n = P.has(a, "start_number") ? Number(a.start_number) : 1;
    var width = P.has(a, "padding") ? Number(a.padding) : 1;
    var refs = targets(seq, idx, a);
    var out = [];
    P.each(refs, function (r, i) {
      var c = r.clip;
      var old = c.name;
      var it = clipItem(c);
      var name = pattern;
      name = fill(name, "n", pad(n + i, width));
      name = fill(name, "name", old);
      name = fill(name, "source", it ? it.name : old);
      name = fill(name, "track", (r.track_type === "video" ? "V" : "A") + (r.track_index + 1));
      name = fill(name, "index", r.clip_index);
      if (P.trim(name) === "") {
        P.fail("The pattern produces an empty name.", "BAD_ARGS");
      }
      renameRef(seq, r, name);
      out.push({
        clip_id: String(c.nodeId),
        previous_name: old,
        name: c.name,
        track_type: r.track_type,
        track_index: r.track_index,
        clip_index: r.clip_index,
        start: P.sec(c.start)
      });
    });
    return { sequence_id: String(seq.sequenceID), renamed_count: out.length, clips: out };
  };

  // ---- speed / interpolation -------------------------------------------------------------

  function speedInfo(seq, ref) {
    var c = ref.clip;
    var speed = speedOf(c);
    var out = {
      clip_id: String(c.nodeId),
      name: c.name,
      track_type: ref.track_type,
      track_index: ref.track_index,
      clip_index: ref.clip_index,
      speed: P.r(speed),
      speed_percent: P.r(speed * 100),
      reversed: reversedOf(c),
      start: P.sec(c.start),
      end: P.sec(c.end),
      duration: P.sec(c.duration)
    };
    var q = qeProps(seq, ref);
    out.time_interpolation = q.time_interpolation;
    out.frame_blend = q.frame_blend;
    return out;
  }

  P.fn.get_clip_speed = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    return keepingActive(function () {
      return speedInfo(seq, ref);
    });
  };

  function speedState(c) {
    return [speedOf(c), reversedOf(c) ? 1 : 0, String(c.start.ticks), String(c.end.ticks), String(c.inPoint.ticks), String(c.outPoint.ticks)].join("|");
  }

  /**
   * Apply speed/direction to one track item and return it re-read.
   *
   * QE setSpeed(speed, duration, reverse, ?, ?) as verified live: "" as duration lets Premiere
   * derive it; a faster clip gets shorter; a slower clip keeps its timeline duration (the two
   * trailing booleans do not ripple or lengthen it). On a clip that shows only part of its source
   * Premiere often applies a different speed than requested (2 became 1.5 on a razored piece).
   * So the result is read back, and a wrong result is undone and reported instead of returned.
   */
  function applySpeed(seq, ref, speed, reverse) {
    var id = String(ref.clip.nodeId);
    var startTicks = Number(ref.clip.start.ticks);
    var before = speedState(ref.clip);
    var name = ref.clip.name;
    var where = ref.track_type + " track " + ref.track_index;
    var q = P.qeClip(seq, ref);
    var again, got, gotRev, reverted;
    q.setSpeed(speed, "", reverse, false, false);
    again = refetch(seq, id, ref.track_type, ref.track_index, startTicks);
    got = speedOf(again.clip);
    gotRev = reversedOf(again.clip);
    if (Math.abs(got - speed) <= 0.0005 && gotRev === reverse) {
      return again;
    }
    if (speedState(again.clip) === before) {
      P.fail('Premiere did not change the speed of "' + name + '" (' + where + "). Stills, adjustment layers and graphics have no speed.", "UNSUPPORTED", {
        speed: P.r(got),
        reversed: gotRev
      });
    }
    // Premiere changed the clip, but not to what was asked: take that one edit back.
    P.attempt(function () {
      P.qe().project.undo();
      return true;
    }, false);
    reverted = P.attempt(function () {
      return speedState(refetch(seq, id, ref.track_type, ref.track_index, startTicks).clip) === before;
    }, false);
    P.fail(
      'Premiere applied speed ' +
        P.r(got) +
        (gotRev ? " (reversed)" : "") +
        " instead of " +
        P.r(speed) +
        (reverse ? " (reversed)" : "") +
        ' to "' +
        name +
        '" (' +
        where +
        "). This happens on clips that show only part of their source (trimmed or razored). " +
        (reverted ? "The change was undone; the clip is as before." : "The automatic undo could not be confirmed: check the clip."),
      "UNSUPPORTED",
      { applied_speed: P.r(got), applied_reversed: gotRev, reverted: reverted }
    );
  }

  function changeSpeed(seq, a, speed, reverse) {
    var idx = index(seq);
    var ref = resolve(seq, idx, a);
    var before = P.describeRef(ref);
    var linked = a.include_linked === false ? [] : linkedRefs(idx, ref);
    var linkedIds = P.map(linked, function (r) {
      return { id: String(r.clip.nodeId), track_type: r.track_type, track_index: r.track_index, start_ticks: r.start_ticks };
    });
    var sp = speed === null ? speedOf(ref.clip) : speed;
    var rev = reverse === null ? reversedOf(ref.clip) : reverse;
    var main = applySpeed(seq, ref, sp, rev);
    var mainId = String(main.clip.nodeId);
    var linkedOut = [];
    var skipped = [];
    P.each(linkedIds, function (l) {
      var r = P.attempt(function () {
        return refetch(seq, l.id, l.track_type, l.track_index, l.start_ticks);
      }, null);
      var done;
      if (!r) {
        skipped.push(l.id);
        return;
      }
      done = P.attempt(function () {
        return applySpeed(seq, r, sp, rev);
      }, null);
      if (done) {
        linkedOut.push(String(done.clip.nodeId));
      } else {
        skipped.push(l.id);
      }
    });
    // Everything may have shifted: describe from a fresh index.
    idx = index(seq);
    main = idx.byId["id_" + mainId];
    return {
      clip: P.describeRef(main),
      previous: { speed: before.speed, reversed: before.reversed, duration: before.duration, start: before.start, end: before.end },
      linked_changed: describeAll(
        P.filter(
          P.map(linkedOut, function (id) {
            return idx.byId["id_" + id];
          }),
          function (r) {
            return !!r;
          }
        )
      ),
      linked_not_changed: skipped
    };
  }

  P.fn.set_clip_speed = function (a) {
    var seq = P.seq(a);
    var speed = Number(P.need(a, "speed"));
    if (isNaN(speed) || speed <= 0) {
      P.fail("speed must be a positive multiplier (1 = 100 %).", "BAD_ARGS");
    }
    return changeSpeed(seq, a, speed, P.has(a, "reverse") ? a.reverse === true : null);
  };

  P.fn.reverse_clip = function (a) {
    var seq = P.seq(a);
    return changeSpeed(seq, a, null, a.reversed !== false);
  };

  P.fn.set_clip_frame_blend = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var on = P.need(a, "enabled") === true;
    var props;
    requireVideo(ref, "Frame blending");
    P.qeClip(seq, ref).setFrameBlend(on);
    props = qeProps(seq, ref);
    if (props.frame_blend !== on) {
      P.fail("Premiere did not change frame blending for this clip.", "FAILED");
    }
    return { clip_id: String(ref.clip.nodeId), name: ref.clip.name, frame_blend: props.frame_blend, time_interpolation: props.time_interpolation };
  };

  P.fn.set_clip_time_interpolation = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var mode = String(P.need(a, "mode"));
    var n = P.indexOf(TI_NAMES, mode);
    var props;
    if (n < 0) {
      P.fail('mode must be "frame_sampling", "frame_blending" or "optical_flow".', "BAD_ARGS");
    }
    requireVideo(ref, "Time interpolation");
    P.qeClip(seq, ref).setTimeInterpolationType(n);
    props = qeProps(seq, ref);
    if (props.time_interpolation !== mode) {
      P.fail("Premiere did not change the time interpolation of this clip (it reports " + props.time_interpolation + ").", "FAILED");
    }
    return { clip_id: String(ref.clip.nodeId), name: ref.clip.name, time_interpolation: props.time_interpolation, frame_blend: props.frame_blend };
  };

  P.fn.set_clip_scale_to_frame_size = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var on = P.need(a, "enabled") === true;
    var props;
    requireVideo(ref, "Scale to Frame Size");
    P.qeClip(seq, ref).setScaleToFrameSize(on);
    props = qeProps(seq, ref);
    if (props.scale_to_frame_size !== on) {
      P.fail("Premiere did not change Scale to Frame Size for this clip.", "FAILED");
    }
    return { clip_id: String(ref.clip.nodeId), name: ref.clip.name, scale_to_frame_size: props.scale_to_frame_size };
  };

  // ---- linking ---------------------------------------------------------------------------

  function linkedIdMap(idx, ref) {
    var m = {};
    P.each(linkedRefs(idx, ref), function (r) {
      m["id_" + String(r.clip.nodeId)] = true;
    });
    return m;
  }

  P.fn.link_clips = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var refs = refsByIds(seq, idx, P.need(a, "clip_ids"));
    var ok = true;
    var first, m;
    if (refs.length < 2) {
      P.fail("Linking needs at least two different clips.", "BAD_ARGS");
    }
    P.activate(seq);
    applySelection(seq, idx, refs, false);
    seq.linkSelection();
    idx = index(seq);
    first = idx.byId["id_" + String(refs[0].clip.nodeId)];
    m = first ? linkedIdMap(idx, first) : {};
    P.each(refs, function (r, i) {
      if (i > 0 && m["id_" + String(r.clip.nodeId)] !== true) {
        ok = false;
      }
    });
    if (!ok) {
      P.fail("Premiere did not link these clips. Clips that already belong to a link group must be unlinked first, and a link needs clips on different tracks.", "FAILED");
    }
    return {
      sequence_id: String(seq.sequenceID),
      linked_count: refs.length,
      clips: describeAll(
        P.map(refs, function (r) {
          return idx.byId["id_" + String(r.clip.nodeId)] || r;
        })
      )
    };
  };

  P.fn.unlink_clips = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var refs = refsByIds(seq, idx, P.need(a, "clip_ids"));
    var unlinked = [];
    var seen = {};
    var notLinked = [];
    P.activate(seq);
    P.each(refs, function (r) {
      var id = String(r.clip.nodeId);
      var group;
      if (seen["id_" + id] === true) {
        return;
      }
      group = withLinked(idx, [r]);
      if (group.length < 2) {
        notLinked.push(id);
        return;
      }
      applySelection(seq, idx, group, false);
      seq.unlinkSelection();
      if (linkedRefs(idx, r).length > 0) {
        P.fail('Premiere did not unlink "' + r.clip.name + '".', "FAILED");
      }
      P.each(group, function (g) {
        seen["id_" + String(g.clip.nodeId)] = true;
        unlinked.push(g);
      });
    });
    return {
      sequence_id: String(seq.sequenceID),
      unlinked_count: unlinked.length,
      unlinked: describeAll(unlinked),
      not_linked: notLinked
    };
  };

  P.fn.get_linked_clips = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var ref = resolve(seq, idx, a);
    var linked = linkedRefs(idx, ref);
    return { clip: P.describeRef(ref), is_linked: linked.length > 0, linked_count: linked.length, linked: describeAll(linked) };
  };

  // ---- queries ---------------------------------------------------------------------------

  /** The source side of a clip: project item, media, the part of the source it uses. */
  function sourceInfo(c) {
    var it = clipItem(c);
    var speed = speedOf(c);
    var dur = P.ticksToSec(c.duration.ticks);
    var first = sourceAt(c, 0);
    var last = sourceAt(c, dur);
    var out = {
      item: null,
      media_path: null,
      offline: null,
      // The source range the clip covers, lowest position first (a reversed clip plays it from source_out down to source_in).
      source_in: first && last ? P.r(Math.min(first.time, last.time)) : null,
      source_out: first && last ? P.r(Math.max(first.time, last.time)) : null,
      source_range_exact: !!(first && first.exact),
      in_point: P.sec(c.inPoint),
      out_point: P.sec(c.outPoint),
      speed: P.r(speed),
      reversed: reversedOf(c),
      is_adjustment_layer: isAdj(c),
      is_mogrt: isMgt(c),
      item_in: null,
      item_out: null,
      item_duration: null
    };
    var i, o;
    if (it) {
      out.item = P.describeItem(it);
      out.media_path = out.item.media_path || null;
      out.offline = typeof out.item.offline === "boolean" ? out.item.offline : null;
      i = P.attempt(function () {
        return P.sec(it.getInPoint());
      }, null);
      o = P.attempt(function () {
        return P.sec(it.getOutPoint());
      }, null);
      out.item_in = i;
      out.item_out = o;
      out.item_duration = i !== null && o !== null ? P.r(o - i) : null;
    }
    return out;
  }

  P.fn.get_clip_source_info = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var out = sourceInfo(ref.clip);
    out.clip = P.describeRef(ref);
    return out;
  };

  P.fn.get_clip_details = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var ref = resolve(seq, idx, a);
    var c = ref.clip;
    var out = P.describeRef(ref);
    var src = sourceInfo(c);
    var q = keepingActive(function () {
      return qeProps(seq, ref);
    });
    out.enabled = !out.disabled;
    out.speed_percent = P.r(out.speed * 100);
    out.source_in = src.source_in;
    out.source_out = src.source_out;
    out.time_interpolation = q.time_interpolation;
    out.frame_blend = q.frame_blend;
    out.scale_to_frame_size = q.scale_to_frame_size;
    out.is_adjustment_layer = src.is_adjustment_layer;
    out.is_mogrt = src.is_mogrt;
    out.linked_clip_ids = P.map(linkedRefs(idx, ref), function (r) {
      return String(r.clip.nodeId);
    });
    out.item = src.item;
    out.media_path = src.media_path;
    out.sequence_id = String(seq.sequenceID);
    return out;
  };

  P.fn.find_clips = function (a) {
    var seq = P.seq(a);
    var idx = index(seq);
    var limit = P.has(a, "limit") ? Number(a.limit) : 500;
    var hits = timelineOrder(P.filter(idx.list, buildFilter(a)));
    return {
      sequence_id: String(seq.sequenceID),
      total: hits.length,
      returned: Math.min(hits.length, limit),
      clips: describeAll(hits.slice(0, limit))
    };
  };

  P.fn.count_clips = function (a) {
    var seq = P.seq(a);
    var tracks = [];
    var items = [];
    var itemAt = {};
    var totals = { video: 0, audio: 0 };
    var types = ["video", "audio"];
    var t, i, j, coll, tr, row, c, it, key, entry;
    for (t = 0; t < types.length; t++) {
      coll = P.tracks(seq, types[t]);
      for (i = 0; i < coll.numTracks; i++) {
        tr = coll[i];
        row = { track_type: types[t], track_index: i, name: tr.name, clip_count: tr.clips.numItems, disabled_count: 0, total_duration: 0 };
        for (j = 0; j < tr.clips.numItems; j++) {
          c = tr.clips[j];
          if (c.disabled) {
            row.disabled_count++;
          }
          row.total_duration += P.ticksToSec(c.duration.ticks);
          it = clipItem(c);
          key = "id_" + (it ? String(it.nodeId) : "");
          if (typeof itemAt[key] !== "number") {
            itemAt[key] = items.length;
            items.push({
              item_id: it ? String(it.nodeId) : null,
              name: it ? it.name : null,
              clip_count: 0,
              video_clips: 0,
              audio_clips: 0
            });
          }
          entry = items[itemAt[key]];
          entry.clip_count++;
          if (types[t] === "video") {
            entry.video_clips++;
          } else {
            entry.audio_clips++;
          }
        }
        row.total_duration = P.r(row.total_duration);
        totals[types[t]] += row.clip_count;
        tracks.push(row);
      }
    }
    items.sort(function (x, y) {
      return y.clip_count - x.clip_count;
    });
    return {
      sequence_id: String(seq.sequenceID),
      total_clips: totals.video + totals.audio,
      video_clips: totals.video,
      audio_clips: totals.audio,
      tracks: tracks,
      source_item_count: items.length,
      items: items
    };
  };

  P.fn.get_clip_neighbors = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var clips = ref.track.clips;
    var ci = ref.clip_index;
    var prev = ci > 0 ? clips[ci - 1] : null;
    var next = ci < clips.numItems - 1 ? clips[ci + 1] : null;
    var start = P.ticksToSec(ref.clip.start.ticks);
    var end = P.ticksToSec(ref.clip.end.ticks);
    return {
      clip: P.describeRef(ref),
      previous: prev ? P.describeClip(prev, ref.track_type, ref.track_index, ci - 1) : null,
      next: next ? P.describeClip(next, ref.track_type, ref.track_index, ci + 1) : null,
      gap_before: P.r(start - (prev ? P.ticksToSec(prev.end.ticks) : 0)),
      gap_after: next ? P.r(P.ticksToSec(next.start.ticks) - end) : null,
      track_clip_count: clips.numItems
    };
  };

  P.fn.select_clip_source_in_project = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var it = clipItem(ref.clip);
    var want, sel, found, i;
    if (!it) {
      P.fail('The clip "' + ref.clip.name + '" has no project item.', "NOT_FOUND");
    }
    want = String(it.nodeId);
    it.select();
    sel = P.attempt(function () {
      return app.getCurrentProjectViewSelection();
    }, null);
    found = false;
    if (sel) {
      for (i = 0; i < sel.length; i++) {
        if (String(sel[i].nodeId) === want) {
          found = true;
        }
      }
    }
    return { clip_id: String(ref.clip.nodeId), item: P.describeItem(it), selected_in_project: found, project_selection_count: sel ? sel.length : 0 };
  };

  P.fn.match_frame = function (a) {
    var seq = P.seq(a);
    var hasClip = P.has(a, "clip_id") || P.has(a, "clip_index");
    var time, ref, c, s, e, it, src, fps;
    if (P.has(a, "time")) {
      time = Number(a.time);
    } else {
      time = P.ticksToSec(seq.getPlayerPosition().ticks);
    }
    if (hasClip) {
      ref = P.clipRef(seq, a);
    } else {
      ref = clipUnder(seq, time);
      if (!ref) {
        P.fail("No clip lies under " + P.r(time) + " s in sequence " + seq.name + ".", "NOT_FOUND");
      }
    }
    c = ref.clip;
    s = P.ticksToSec(c.start.ticks);
    e = P.ticksToSec(c.end.ticks);
    if (time < s - EPS || time >= e - EPS) {
      P.fail("time " + P.r(time) + " s is outside the clip (" + P.r(s) + " - " + P.r(e) + " s).", "BAD_ARGS");
    }
    it = clipItem(c);
    src = sourceAt(c, time - s);
    if (!src) {
      P.fail('The clip "' + c.name + '" is reversed and the length of its source media cannot be read, so its source time cannot be computed.', "UNSUPPORTED");
    }
    fps = P.fps(seq);
    return {
      sequence_id: String(seq.sequenceID),
      timeline_time: P.r(time),
      timeline_timecode: P.tc(seq, time),
      clip: P.describeRef(ref),
      source_time: P.r(src.time),
      source_frame: Math.round(src.time * fps),
      exact: src.exact,
      speed: P.r(speedOf(c)),
      reversed: reversedOf(c),
      item: it ? P.describeItem(it) : null,
      media_path: it ? mediaPath(c) : null
    };
  };

  /** The clip a viewer sees at a time: enabled clip on the highest video track, else the lowest audio track. */
  function clipUnder(seq, time) {
    var ticks = Number(P.secToTicks(time));
    var hit = null;
    var i, j, tr, c;
    for (i = seq.videoTracks.numTracks - 1; i >= 0 && !hit; i--) {
      tr = seq.videoTracks[i];
      for (j = 0; j < tr.clips.numItems; j++) {
        c = tr.clips[j];
        if (!c.disabled && Number(c.start.ticks) <= ticks && ticks < Number(c.end.ticks)) {
          hit = { clip: c, track: tr, track_type: "video", track_index: i, clip_index: j };
          break;
        }
      }
    }
    for (i = 0; i < seq.audioTracks.numTracks && !hit; i++) {
      tr = seq.audioTracks[i];
      for (j = 0; j < tr.clips.numItems; j++) {
        c = tr.clips[j];
        if (!c.disabled && Number(c.start.ticks) <= ticks && ticks < Number(c.end.ticks)) {
          hit = { clip: c, track: tr, track_type: "audio", track_index: i, clip_index: j };
          break;
        }
      }
    }
    return hit;
  }
})();
