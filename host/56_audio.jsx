/*
 * mcp-premiere-pro host library - group "audio": clip volume in dB, pan, volume envelopes
 * (fades, keyframes, ducking, muted ranges) and track-level audio effects.
 *
 * Facts measured live on Premiere Pro 26.5.2:
 *   - Every audio clip carries the intrinsic component "Volume" (match name "Internal Volume
 *     Stereo" / "... Mono" / "... 5.1"). Its parameters are [0] "" (Bypass, boolean) and [1] "Level".
 *   - Level is stored as linear amplitude scaled so that stored = 10^((dB - 15) / 20):
 *     0 dB = 0.177828, +15 dB = 1.0, -infinity = 0. Confirmed against QE
 *     getParamControlValue("Level"), which returns the Effect Controls dB text
 *     (0.0562 -> "-10.00", 0.5 -> "8.98", 0 -> "-999.00").
 *   - Keyframe times are clip source time (seconds from the media start).
 */
(function () {
  var P = $._pmcp;

  var SILENCE_DB = -100; // at or below this a level is written as 0 (-infinity)
  var MAX_DB = 15;
  var INTRINSIC_VOLUME = /^internal volume( |$)/i;

  // ---- dB <-> stored -------------------------------------------------------------------
  function dbToStored(db) {
    var d = Number(db);
    if (isNaN(d)) {
      P.fail("Level must be a number of dB.", "BAD_ARGS");
    }
    if (d <= SILENCE_DB) {
      return 0;
    }
    if (d > MAX_DB) {
      d = MAX_DB;
    }
    return Math.pow(10, (d - 15) / 20);
  }
  /** dB rounded to 0.01, or null for silence. */
  function storedToDb(v) {
    var n = Number(v);
    var db;
    if (isNaN(n) || n <= 0.0000001) {
      return null;
    }
    db = 20 * (Math.log(n) / Math.LN10) + 15;
    return Math.round(db * 100) / 100;
  }

  // ---- clip resolution ------------------------------------------------------------------
  function linkedAudioIds(clip) {
    var ids = [];
    var li = P.attempt(function () {
      return clip.getLinkedItems();
    }, null);
    var i;
    if (li) {
      for (i = 0; i < li.numItems; i++) {
        if (String(li[i].mediaType) === "Audio") {
          ids.push(String(li[i].nodeId));
        }
      }
    }
    return ids;
  }

  /** Resolve an audio clip reference; video clips are rejected with BAD_ARGS. */
  function audioRef(seq, a) {
    var b = a;
    var ref, ids;
    if (!P.has(a, "clip_id") && P.has(a, "clip_index") && !P.has(a, "track_type")) {
      // Clip position without track_type means an audio track in this group.
      b = {};
      b.track_type = "audio";
      b.track_index = a.track_index;
      b.clip_index = a.clip_index;
    }
    ref = P.clipRef(seq, b);
    if (ref.track_type !== "audio") {
      ids = linkedAudioIds(ref.clip);
      P.fail(
        'Clip "' + ref.clip.name + '" is a video clip; audio tools need an audio clip.' + (ids.length ? " Its linked audio clip_id: " + ids.join(", ") + "." : " It has no linked audio."),
        "BAD_ARGS"
      );
    }
    return ref;
  }

  function volumeComp(clip) {
    var i, c;
    for (i = 0; i < clip.components.numItems; i++) {
      c = clip.components[i];
      if (INTRINSIC_VOLUME.test(String(c.matchName))) {
        return c;
      }
    }
    for (i = 0; i < clip.components.numItems; i++) {
      c = clip.components[i];
      if (String(c.displayName) === "Volume") {
        return c;
      }
    }
    P.fail('Clip "' + clip.name + '" has no Volume component.', "NOT_FOUND");
  }

  function levelParam(clip) {
    var comp = volumeComp(clip);
    var i, p;
    for (i = 0; i < comp.properties.numItems; i++) {
      p = comp.properties[i];
      if (String(p.displayName) === "Level") {
        return p;
      }
    }
    if (comp.properties.numItems > 1) {
      return comp.properties[1];
    }
    P.fail("The Volume component has no Level parameter.", "NOT_FOUND");
  }

  function bypassParam(clip) {
    var comp = volumeComp(clip);
    return comp.properties.numItems > 1 ? comp.properties[0] : null;
  }

  /** "stereo" | "mono" | "5.1" | ... from the intrinsic Volume match name. */
  function channelLayout(clip) {
    var mn = P.attempt(function () {
      return String(volumeComp(clip).matchName);
    }, "");
    var m = /^internal volume (.+)$/i.exec(mn);
    return m ? P.lower(m[1]) : null;
  }

  // ---- time / keys ----------------------------------------------------------------------
  function cStart(clip) {
    return P.ticksToSec(clip.start.ticks);
  }
  function cEnd(clip) {
    return P.ticksToSec(clip.end.ticks);
  }
  function cIn(clip) {
    return P.ticksToSec(clip.inPoint.ticks);
  }
  /** Sequence seconds -> clip source seconds. */
  function toSrc(clip, t) {
    return cIn(clip) + (Number(t) - cStart(clip));
  }
  function fromSrc(clip, s) {
    return P.r(cStart(clip) + (Number(s) - cIn(clip)));
  }
  function keySec(k) {
    return P.ticksToSec(k.ticks);
  }
  function keys(p) {
    var ks = P.attempt(function () {
      return p.getKeys();
    }, null);
    var out = [];
    var i;
    if (ks && typeof ks.length === "number") {
      for (i = 0; i < ks.length; i++) {
        out.push(ks[i]);
      }
    }
    return out;
  }
  function isTV(p) {
    return P.attempt(function () {
      return !!p.isTimeVarying();
    }, false);
  }
  function halfFrame(seq) {
    return P.frameTicks(seq) / P.TICKS / 2;
  }
  function nearestKey(p, src, tol) {
    var ks = keys(p);
    var best = null;
    var bestD = 0;
    var i, d;
    for (i = 0; i < ks.length; i++) {
      d = Math.abs(keySec(ks[i]) - src);
      if (d <= tol + 0.0000005 && (best === null || d < bestD)) {
        best = ks[i];
        bestD = d;
      }
    }
    return best;
  }
  function keyList(clip, p) {
    return P.map(keys(p), function (k) {
      var v = P.attempt(function () {
        return p.getValueAtKey(k);
      }, null);
      return { time: fromSrc(clip, keySec(k)), clip_time: P.r(keySec(k)), level_db: storedToDb(v) };
    });
  }
  /** Stored level at a sequence time (the envelope value when keyframed). */
  function storedAt(clip, p, t) {
    if (!isTV(p) || keys(p).length === 0) {
      return Number(p.getValue());
    }
    return Number(
      P.attempt(function () {
        return p.getValueAtTime(P.t(toSrc(clip, t)));
      }, p.getValue())
    );
  }
  function ensureTV(p) {
    if (!isTV(p)) {
      p.setTimeVarying(true);
      if (!isTV(p)) {
        P.fail("Premiere would not enable keyframes on Volume > Level.", "FAILED");
      }
    }
  }
  /** Write one key (sequence time t) with a stored value; updates an existing key at that time. */
  function putKey(seq, clip, p, t, stored) {
    var src = toSrc(clip, t);
    var key = nearestKey(p, src, Math.min(halfFrame(seq), 0.0005));
    if (key === null) {
      p.addKey(P.t(src));
      key = nearestKey(p, src, halfFrame(seq));
      if (key === null) {
        P.fail("Premiere did not create a volume keyframe at " + P.r(t) + " s.", "FAILED");
      }
    }
    p.setValueAtKey(key, stored, true);
    return key;
  }
  /** Remove keys whose sequence time is within [t0, t1]. Returns the count removed. */
  function removeKeysIn(clip, p, t0, t1) {
    var s0 = toSrc(clip, t0) - 0.000001;
    var s1 = toSrc(clip, t1) + 0.000001;
    var ks = keys(p);
    var n = 0;
    var i, s;
    for (i = ks.length - 1; i >= 0; i--) {
      s = keySec(ks[i]);
      if (s >= s0 && s <= s1) {
        p.removeKey(ks[i]);
        n++;
      }
    }
    return n;
  }
  function removeAllKeys(p) {
    var ks = keys(p);
    var i;
    for (i = ks.length - 1; i >= 0; i--) {
      p.removeKey(ks[i]);
    }
    return ks.length;
  }
  /** Clamp a sequence time into the clip's timeline span. */
  function clampToClip(clip, t) {
    return Math.max(cStart(clip), Math.min(cEnd(clip), Number(t)));
  }
  /** Write an envelope: points [{t, stored}] (sequence time). Clears existing keys inside the span first. */
  function writeEnvelope(seq, clip, p, points) {
    var lo = null;
    var hi = null;
    var removed;
    P.each(points, function (pt) {
      lo = lo === null ? pt.t : Math.min(lo, pt.t);
      hi = hi === null ? pt.t : Math.max(hi, pt.t);
    });
    ensureTV(p);
    removed = removeKeysIn(clip, p, lo, hi);
    P.each(points, function (pt) {
      putKey(seq, clip, p, pt.t, pt.stored);
    });
    return removed;
  }

  function describeLevel(ref) {
    var clip = ref.clip;
    var p = levelParam(clip);
    var bp = bypassParam(clip);
    var tv = isTV(p) && keys(p).length > 0;
    var o = {
      clip_id: String(clip.nodeId),
      name: clip.name,
      track_index: ref.track_index,
      start: P.sec(clip.start),
      end: P.sec(clip.end),
      channel_layout: channelLayout(clip),
      keyframed: tv,
      level_db: tv ? null : storedToDb(p.getValue()),
      silent: tv ? null : storedToDb(p.getValue()) === null,
      stored_value: tv ? null : P.r(p.getValue()),
      bypassed: bp
        ? P.attempt(function () {
            return !!bp.getValue();
          }, null)
        : null
    };
    if (tv) {
      o.keyframes = keyList(clip, p);
      o.keyframe_count = o.keyframes.length;
    }
    return o;
  }

  // ---- static level ----------------------------------------------------------------------
  function setLevel(ref, db, clearKeys) {
    var p = levelParam(ref.clip);
    var nk = keys(p).length;
    var removed = 0;
    if (nk > 0 || isTV(p)) {
      if (nk > 0 && !clearKeys) {
        P.fail('Volume of "' + ref.clip.name + '" is keyframed (' + nk + " keyframes). Pass clear_keyframes=true, or use add_volume_keyframes / adjust_clip_volume.", "UNSUPPORTED");
      }
      removed = removeAllKeys(p);
      p.setTimeVarying(false);
    }
    p.setValue(dbToStored(db), true);
    var o = describeLevel(ref);
    o.removed_keyframes = removed;
    o.applied = Math.abs(Number(p.getValue()) - dbToStored(db)) < 0.00001;
    if (!o.applied) {
      P.fail("Premiere did not keep the new level (read back " + o.level_db + " dB).", "FAILED");
    }
    return o;
  }

  P.fn.get_clip_volume = function (a) {
    var seq = P.seq(a);
    return describeLevel(audioRef(seq, a));
  };

  P.fn.set_clip_volume = function (a) {
    var seq = P.seq(a);
    var ref = audioRef(seq, a);
    var before = describeLevel(ref);
    var o = setLevel(ref, P.need(a, "level_db"), !!a.clear_keyframes);
    o.previous_level_db = before.level_db;
    return o;
  };

  /** Audio clips from clip_ids + track_indices (prefix lets duck_audio take two sets). */
  function clipSet(seq, a, prefix, what) {
    var p = prefix || "";
    var out = [];
    var seen = {};
    var ids = P.has(a, p + "clip_ids") ? a[p + "clip_ids"] : [];
    var tis = P.has(a, p + "track_indices") ? a[p + "track_indices"] : [];
    var i, j, ref, tr;
    if (!ids.length && !tis.length) {
      P.fail("Pass " + p + "clip_ids and/or " + p + "track_indices (" + what + ").", "BAD_ARGS");
    }
    for (i = 0; i < ids.length; i++) {
      ref = audioRef(seq, { clip_id: ids[i] });
      if (!seen[String(ref.clip.nodeId)]) {
        seen[String(ref.clip.nodeId)] = true;
        out.push(ref);
      }
    }
    for (i = 0; i < tis.length; i++) {
      tr = P.track(seq, "audio", tis[i]);
      for (j = 0; j < tr.clips.numItems; j++) {
        if (!seen[String(tr.clips[j].nodeId)]) {
          seen[String(tr.clips[j].nodeId)] = true;
          out.push({ clip: tr.clips[j], track: tr, track_type: "audio", track_index: Number(tis[i]), clip_index: j });
        }
      }
    }
    return out;
  }

  P.fn.set_clips_volume = function (a) {
    var seq = P.seq(a);
    var db = P.need(a, "level_db");
    var refs = clipSet(seq, a, "", "clips to change");
    var results = P.map(refs, function (ref) {
      var o;
      try {
        o = setLevel(ref, db, !!a.clear_keyframes);
        o.ok = true;
      } catch (e) {
        o = { clip_id: String(ref.clip.nodeId), name: ref.clip.name, ok: false, error: String(e.message || e) };
      }
      return o;
    });
    return {
      level_db: storedToDb(dbToStored(db)),
      targets: results.length,
      succeeded: P.filter(results, function (r) {
        return r.ok;
      }).length,
      results: results
    };
  };

  P.fn.adjust_clip_volume = function (a) {
    var seq = P.seq(a);
    var ref = audioRef(seq, a);
    var delta = Number(P.need(a, "delta_db"));
    var p = levelParam(ref.clip);
    var before = describeLevel(ref);
    var factor = Math.pow(10, delta / 20);
    var maxStored = dbToStored(MAX_DB);
    var ks, o;
    if (before.keyframed) {
      ks = keys(p);
      P.each(ks, function (k) {
        var v = Number(p.getValueAtKey(k));
        p.setValueAtKey(k, Math.min(maxStored, v * factor), true);
      });
    } else {
      p.setValue(Math.min(maxStored, Number(p.getValue()) * factor), true);
    }
    o = describeLevel(ref);
    o.delta_db = delta;
    o.previous_level_db = before.level_db;
    if (before.keyframed) {
      o.previous_keyframes = before.keyframes;
    }
    return o;
  };

  // ---- pan ------------------------------------------------------------------------------------
  // The clip panner is not in clip.components (DOM); only QE getClipPanComponent() reaches it.
  // Its "Balance" parameter is in display units, -100 (left) .. +100 (right), as text.
  function panComp(seq, ref) {
    var qi = P.qeClip(seq, ref);
    var pc = P.attempt(function () {
      return qi.getClipPanComponent();
    }, null);
    if (!pc) {
      P.fail('Clip "' + ref.clip.name + '" has no panner (only mono and stereo clips in a stereo or mono sequence have one).', "NOT_FOUND");
    }
    return pc;
  }
  function panKeys(pc) {
    var k = P.attempt(function () {
      return pc.getParamKeyframes("Balance");
    }, null);
    return k && typeof k.length === "number" ? k.length : 0;
  }
  function readPan(seq, ref) {
    var pc = panComp(seq, ref);
    var raw = String(pc.getParamValue("Balance"));
    var n = parseFloat(raw);
    var pos = null;
    if (!isNaN(n)) {
      if (n < -0.005) {
        pos = "left";
      } else if (n > 0.005) {
        pos = "right";
      } else {
        pos = "center";
      }
    }
    return {
      clip_id: String(ref.clip.nodeId),
      name: ref.clip.name,
      component: String(pc.name),
      pan: isNaN(n) ? null : P.r(n),
      position: pos,
      raw_value: raw,
      keyframe_count: panKeys(pc)
    };
  }

  P.fn.get_clip_pan = function (a) {
    var seq = P.seq(a);
    return readPan(seq, audioRef(seq, a));
  };

  P.fn.set_clip_pan = function (a) {
    var seq = P.seq(a);
    var ref = audioRef(seq, a);
    var want = Number(P.need(a, "pan"));
    var before, pc, o;
    if (isNaN(want) || want < -100 || want > 100) {
      P.fail("pan must be between -100 and +100.", "BAD_ARGS");
    }
    before = readPan(seq, ref);
    if (before.keyframe_count > 0) {
      P.fail("The clip's pan is keyframed (" + before.keyframe_count + " keyframes); this tool sets a static pan only.", "UNSUPPORTED");
    }
    pc = panComp(seq, ref);
    pc.setParamValue("Balance", String(want), "");
    o = readPan(seq, ref);
    o.previous_pan = before.pan;
    if (o.pan === null || Math.abs(o.pan - want) > 0.01) {
      P.fail("Premiere did not keep the pan (read back " + o.raw_value + ").", "FAILED");
    }
    return o;
  };

  // ---- envelopes --------------------------------------------------------------------------
  function floorStored(a) {
    return P.has(a, "floor_db") ? dbToStored(a.floor_db) : 0;
  }

  function fade(a, isIn) {
    var seq = P.seq(a);
    var ref = audioRef(seq, a);
    var clip = ref.clip;
    var p = levelParam(clip);
    var dur = Number(P.need(a, "duration"));
    var s = cStart(clip);
    var e = cEnd(clip);
    var len = e - s;
    var lastFrame = P.frameTicks(seq) / P.TICKS;
    var t0, t1, level, pts, removed, o;
    if (!(dur > 0)) {
      P.fail("duration must be positive.", "BAD_ARGS");
    }
    dur = Math.min(dur, len);
    if (isIn) {
      t0 = s;
      t1 = s + dur;
    } else {
      // A key exactly at clip.end lies one frame past the last frame and is not kept.
      t1 = Math.max(s, e - lastFrame);
      t0 = Math.max(s, t1 - dur);
    }
    level = P.has(a, "level_db") ? dbToStored(a.level_db) : storedAt(clip, p, isIn ? t1 : t0);
    if (isIn) {
      pts = [
        { t: t0, stored: floorStored(a) },
        { t: t1, stored: level }
      ];
    } else {
      pts = [
        { t: t0, stored: level },
        { t: t1, stored: floorStored(a) }
      ];
    }
    removed = writeEnvelope(seq, clip, p, pts);
    o = {
      clip_id: String(clip.nodeId),
      fade: isIn ? "in" : "out",
      start: P.r(t0),
      end: P.r(t1),
      duration: P.r(t1 - t0),
      from_db: storedToDb(pts[0].stored),
      to_db: storedToDb(pts[1].stored),
      replaced_keyframes: removed
    };
    o.keyframes = keyList(clip, p);
    o.keyframe_count = o.keyframes.length;
    return o;
  }

  P.fn.fade_in_audio = function (a) {
    return fade(a, true);
  };
  P.fn.fade_out_audio = function (a) {
    return fade(a, false);
  };

  P.fn.add_volume_keyframes = function (a) {
    var seq = P.seq(a);
    var ref = audioRef(seq, a);
    var clip = ref.clip;
    var p = levelParam(clip);
    var list = P.need(a, "keyframes");
    var s = cStart(clip);
    var e = cEnd(clip);
    var removed = 0;
    var o;
    if (!list.length) {
      P.fail("keyframes is empty.", "BAD_ARGS");
    }
    P.each(list, function (k) {
      var t = Number(P.need(k, "time"));
      P.need(k, "level_db");
      if (t < s - 0.000001 || t > e + 0.000001) {
        P.fail("Keyframe time " + t + " s is outside the clip (" + P.r(s) + " - " + P.r(e) + " s, sequence time).", "BAD_ARGS");
      }
    });
    ensureTV(p);
    if (a.replace_existing) {
      removed = removeAllKeys(p);
    }
    P.each(list, function (k) {
      putKey(seq, clip, p, Number(k.time), dbToStored(k.level_db));
    });
    o = { clip_id: String(clip.nodeId), added: list.length, removed_existing: removed };
    o.keyframes = keyList(clip, p);
    o.keyframe_count = o.keyframes.length;
    return o;
  };

  P.fn.get_volume_keyframes = function (a) {
    var seq = P.seq(a);
    var ref = audioRef(seq, a);
    var p = levelParam(ref.clip);
    var o = { clip_id: String(ref.clip.nodeId), name: ref.clip.name, time_varying: isTV(p) };
    o.keyframes = keyList(ref.clip, p);
    o.keyframe_count = o.keyframes.length;
    if (o.keyframe_count === 0) {
      o.level_db = storedToDb(p.getValue());
    }
    return o;
  };

  P.fn.clear_volume_keyframes = function (a) {
    var seq = P.seq(a);
    var ref = audioRef(seq, a);
    var clip = ref.clip;
    var p = levelParam(clip);
    var ranged = P.has(a, "start_time") || P.has(a, "end_time");
    var before = keys(p).length;
    var removed, o;
    if (ranged) {
      removed = removeKeysIn(clip, p, P.has(a, "start_time") ? Number(a.start_time) : -1e9, P.has(a, "end_time") ? Number(a.end_time) : 1e9);
    } else {
      removed = removeAllKeys(p);
    }
    if (keys(p).length === 0 && isTV(p)) {
      p.setTimeVarying(false);
    }
    if (P.has(a, "level_db")) {
      if (keys(p).length > 0) {
        P.fail("level_db can only be set when no keyframes remain.", "BAD_ARGS");
      }
      p.setValue(dbToStored(a.level_db), true);
    }
    o = describeLevel(ref);
    o.removed_count = removed;
    if (keys(p).length !== before - removed) {
      P.fail("Premiere removed " + (before - keys(p).length) + " keyframes instead of " + removed + ".", "FAILED");
    }
    return o;
  };

  // ---- ducking / muting ----------------------------------------------------------------------
  /** Merge [s, e] ranges closer than gap. */
  function mergeRanges(list, gap) {
    var sorted = list.slice(0);
    var out = [];
    var i, cur;
    sorted.sort(function (x, y) {
      return x.s - y.s;
    });
    for (i = 0; i < sorted.length; i++) {
      if (out.length && sorted[i].s - out[out.length - 1].e <= gap) {
        cur = out[out.length - 1];
        cur.e = Math.max(cur.e, sorted[i].e);
      } else {
        out.push({ s: sorted[i].s, e: sorted[i].e });
      }
    }
    return out;
  }

  /**
   * Lower clip by `factor` (stored multiplier, 0 = silence) over range [rs, re] with ramps.
   * Returns the points written, or null when the range misses the clip.
   */
  function dipPoints(clip, p, rs, re, rampIn, rampOut, factor) {
    var s = cStart(clip);
    var e = cEnd(clip);
    var a0 = rs - rampIn;
    var a1 = re + rampOut;
    var pts = [];
    var base0, base1, low0, low1;
    if (a1 <= s || a0 >= e) {
      return null;
    }
    // Base levels sampled before anything is written.
    base0 = storedAt(clip, p, clampToClip(clip, a0));
    base1 = storedAt(clip, p, clampToClip(clip, a1));
    low0 = storedAt(clip, p, clampToClip(clip, rs)) * factor;
    low1 = storedAt(clip, p, clampToClip(clip, re)) * factor;
    if (a0 >= s) {
      pts.push({ t: a0, stored: base0 });
    }
    pts.push({ t: clampToClip(clip, rs), stored: low0 });
    pts.push({ t: clampToClip(clip, re), stored: low1 });
    if (a1 <= e) {
      pts.push({ t: a1, stored: base1 });
    }
    // Collapse duplicates created by clamping.
    return P.filter(pts, function (pt, i) {
      return i === 0 || Math.abs(pt.t - pts[i - 1].t) > 0.0005;
    });
  }

  function applyDips(seq, ref, ranges, rampIn, rampOut, factor) {
    var clip = ref.clip;
    var p = levelParam(clip);
    var plans = [];
    var written = [];
    var i, pts;
    for (i = 0; i < ranges.length; i++) {
      pts = dipPoints(clip, p, ranges[i].s, ranges[i].e, rampIn, rampOut, factor);
      if (pts) {
        plans.push(pts);
      }
    }
    if (!plans.length) {
      return null;
    }
    for (i = 0; i < plans.length; i++) {
      writeEnvelope(seq, clip, p, plans[i]);
      P.each(plans[i], function (pt) {
        written.push({ time: P.r(pt.t), level_db: storedToDb(pt.stored) });
      });
    }
    return { clip_id: String(clip.nodeId), name: clip.name, track_index: ref.track_index, written: written, keyframe_count: keys(p).length };
  }

  P.fn.duck_audio = function (a) {
    var seq = P.seq(a);
    var voice = clipSet(seq, a, "voice_", "voice clips");
    var music = clipSet(seq, a, "music_", "music clips");
    var duck = P.has(a, "duck_db") ? Number(a.duck_db) : -12;
    var attack = P.has(a, "attack") ? Number(a.attack) : 0.25;
    var release = P.has(a, "release") ? Number(a.release) : 0.5;
    var gap = P.has(a, "merge_gap") ? Number(a.merge_gap) : 1;
    var voiceIds = {};
    var raw = [];
    var ranges, results, skipped;
    if (duck >= 0) {
      P.fail("duck_db must be negative.", "BAD_ARGS");
    }
    P.each(voice, function (r) {
      voiceIds[String(r.clip.nodeId)] = true;
      raw.push({ s: cStart(r.clip), e: cEnd(r.clip) });
    });
    // Ranges whose ramps would overlap are merged too, so the music never pumps between them.
    ranges = mergeRanges(raw, Math.max(gap, attack + release));
    results = [];
    skipped = [];
    P.each(music, function (r) {
      var res;
      if (voiceIds[String(r.clip.nodeId)]) {
        P.fail('Clip "' + r.clip.name + '" (' + r.clip.nodeId + ") is in both the voice and the music set.", "BAD_ARGS");
      }
      res = applyDips(seq, r, ranges, attack, release, Math.pow(10, duck / 20));
      if (res) {
        results.push(res);
      } else {
        skipped.push(String(r.clip.nodeId));
      }
    });
    return {
      duck_db: duck,
      attack: attack,
      release: release,
      voice_ranges: P.map(ranges, function (x) {
        return { start: P.r(x.s), end: P.r(x.e) };
      }),
      music_clips_ducked: results.length,
      music_clips_untouched: skipped,
      results: results
    };
  };

  P.fn.mute_audio_range = function (a) {
    var seq = P.seq(a);
    var t0 = Number(P.need(a, "start_time"));
    var t1 = Number(P.need(a, "end_time"));
    var ramp = P.has(a, "ramp") ? Number(a.ramp) : 0.03;
    var refs, results;
    if (!(t1 > t0)) {
      P.fail("end_time must be after start_time.", "BAD_ARGS");
    }
    if (P.has(a, "clip_id") || P.has(a, "clip_index")) {
      refs = [audioRef(seq, a)];
    } else if (P.has(a, "track_indices")) {
      refs = clipSet(seq, { track_indices: a.track_indices }, "", "tracks");
    } else {
      P.fail("Pass clip_id, track_index + clip_index, or track_indices.", "BAD_ARGS");
    }
    results = [];
    P.each(refs, function (r) {
      var res = applyDips(seq, r, [{ s: t0, e: t1 }], ramp, ramp, 0);
      if (res) {
        results.push(res);
      }
    });
    if (!results.length) {
      P.fail("No audio clip overlaps " + t0 + " - " + t1 + " s.", "NOT_FOUND");
    }
    return { start_time: P.r(t0), end_time: P.r(t1), ramp: ramp, clips_changed: results.length, results: results };
  };

  // ---- track-level effects ----------------------------------------------------------------------
  // A QE audio track lists [0] "Track" (AudioFader), [1] AudioMeter, then one component per
  // occupied effect slot named "Fx Slot N: <effect>" (N = 1..5). qeTrack.addAudioEffect(fx, slot0, false)
  // puts the effect in slot slot0 + 1, REPLACING whatever is there; without a slot it always
  // goes to slot 1. QEComponent.remove() returns true but leaves track effects in place, so effects
  // are switched off with the "Bypass" parameter instead.
  var SLOTS = 5;
  var SLOT_RE = /^Fx Slot (\d+): (.*)$/;

  function qeAudioTrack(seq, index) {
    P.track(seq, "audio", index); // range check with a clear error
    return P.qeTrack(seq, "audio", Number(index));
  }

  function trackEffects(seq, index) {
    var qt = qeAudioTrack(seq, index);
    var out = [];
    var i, c, m, byp;
    for (i = 0; i < qt.numComponents; i++) {
      c = qt.getComponentAt(i);
      m = SLOT_RE.exec(String(c.name));
      if (!m) {
        continue;
      }
      byp = P.attempt(function () {
        return String(c.getParamValue("Bypass"));
      }, null);
      out.push({ slot: Number(m[1]), name: m[2], component_index: i, bypassed: byp === null ? null : byp === "true" });
    }
    return out;
  }

  function trackFxComp(seq, index, slot) {
    var qt = qeAudioTrack(seq, index);
    var i, c, m;
    for (i = 0; i < qt.numComponents; i++) {
      c = qt.getComponentAt(i);
      m = SLOT_RE.exec(String(c.name));
      if (m && Number(m[1]) === Number(slot)) {
        return c;
      }
    }
    return null;
  }

  /** Resolve {slot} | {effect_name} to a slot number of an occupied slot. */
  function findSlot(seq, a) {
    var fx = trackEffects(seq, P.need(a, "track_index"));
    var want, i;
    if (P.has(a, "slot")) {
      for (i = 0; i < fx.length; i++) {
        if (fx[i].slot === Number(a.slot)) {
          return fx[i];
        }
      }
      P.fail("Effect slot " + a.slot + " of audio track " + a.track_index + " is empty.", "NOT_FOUND");
    }
    if (P.has(a, "effect_name")) {
      want = P.lower(P.trim(a.effect_name));
      for (i = 0; i < fx.length; i++) {
        if (P.lower(fx[i].name) === want) {
          return fx[i];
        }
      }
      P.fail('Audio track ' + a.track_index + ' has no effect named "' + a.effect_name + '". It has: ' + (fx.length ? P.map(fx, function (f) {
        return f.slot + ": " + f.name;
      }).join(", ") : "none") + ".", "NOT_FOUND");
    }
    P.fail("Pass slot or effect_name.", "BAD_ARGS");
  }

  function audioEffectName(name) {
    var q = P.qe();
    var list = q.project.getAudioEffectList();
    var want = P.lower(P.trim(name));
    var i;
    for (i = 0; i < list.length; i++) {
      if (P.lower(String(list[i])) === want) {
        return String(list[i]);
      }
    }
    P.fail('No audio effect named "' + name + '" in this Premiere Pro. See list_audio_effects.', "NOT_FOUND");
  }

  P.fn.list_track_audio_effects = function (a) {
    var seq = P.seq(a);
    var idx = Number(P.need(a, "track_index"));
    var fx = trackEffects(seq, idx);
    return { track_index: idx, track_name: P.track(seq, "audio", idx).name, slots: SLOTS, count: fx.length, effects: fx };
  };

  P.fn.apply_track_audio_effect = function (a) {
    var seq = P.seq(a);
    var idx = Number(P.need(a, "track_index"));
    var name = audioEffectName(P.need(a, "effect_name"));
    var before = trackEffects(seq, idx);
    var used = {};
    var slot = null;
    var replaced = null;
    var i, fx, after, hit;
    P.each(before, function (f) {
      used[f.slot] = f;
    });
    if (P.has(a, "slot")) {
      slot = Number(a.slot);
      if (used[slot]) {
        if (!a.replace) {
          P.fail("Slot " + slot + " already holds " + used[slot].name + ". Pass replace=true or another slot.", "BAD_ARGS");
        }
        replaced = used[slot].name;
      }
    } else {
      for (i = 1; i <= SLOTS; i++) {
        if (!used[i]) {
          slot = i;
          break;
        }
      }
      if (slot === null) {
        P.fail("All " + SLOTS + " effect slots of audio track " + idx + " are full.", "UNSUPPORTED");
      }
    }
    fx = P.qe().project.getAudioEffectByName(name);
    if (!fx) {
      P.fail('Premiere could not load the audio effect "' + name + '".', "NOT_FOUND");
    }
    qeAudioTrack(seq, idx).addAudioEffect(fx, slot - 1, false);
    after = trackEffects(seq, idx);
    hit = null;
    P.each(after, function (f) {
      if (f.slot === slot) {
        hit = f;
      }
    });
    if (!hit || P.lower(hit.name) !== P.lower(name)) {
      P.fail('Premiere did not put "' + name + '" in slot ' + slot + " of audio track " + idx + ".", "FAILED");
    }
    return { track_index: idx, slot: slot, effect: hit.name, replaced: replaced, effects: after };
  };

  P.fn.set_track_audio_effect_bypass = function (a) {
    var seq = P.seq(a);
    var idx = Number(P.need(a, "track_index"));
    var want = !!P.need(a, "bypassed");
    var f = findSlot(seq, a);
    var c = trackFxComp(seq, idx, f.slot);
    var now;
    c.setParamValue("Bypass", want ? "true" : "false", "");
    now = String(trackFxComp(seq, idx, f.slot).getParamValue("Bypass")) === "true";
    if (now !== want) {
      P.fail("Premiere did not change the bypass of " + f.name + ".", "FAILED");
    }
    return { track_index: idx, slot: f.slot, effect: f.name, previous_bypassed: f.bypassed, bypassed: now };
  };

  // ---- track summary -------------------------------------------------------------------------------
  P.fn.get_track_audio_info = function (a) {
    var seq = P.seq(a);
    var idx = Number(P.need(a, "track_index"));
    var tr = P.track(seq, "audio", idx);
    var clips = [];
    var layouts = {};
    var total = 0;
    var i, ref, d;
    for (i = 0; i < tr.clips.numItems; i++) {
      ref = { clip: tr.clips[i], track: tr, track_type: "audio", track_index: idx, clip_index: i };
      d = describeLevel(ref);
      d.clip_index = i;
      if (d.keyframes) {
        delete d.keyframes;
      }
      if (d.channel_layout) {
        layouts[d.channel_layout] = true;
      }
      total += P.ticksToSec(tr.clips[i].duration.ticks);
      clips.push(d);
    }
    return {
      track_index: idx,
      name: tr.name,
      muted: P.attempt(function () {
        return !!tr.isMuted();
      }, null),
      locked: P.attempt(function () {
        return !!tr.isLocked();
      }, null),
      channel_layouts: P.keys(layouts),
      clip_count: clips.length,
      total_clip_duration: P.r(total),
      clips: clips,
      effects: trackEffects(seq, idx)
    };
  };
})();
