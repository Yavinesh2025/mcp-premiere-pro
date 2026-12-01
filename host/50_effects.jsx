/*
 * mcp-premiere-pro host library - group "effects": effects, their parameters, keyframes.
 *
 * Vocabulary: an "effect" is a Component of a TrackItem (clip.components[i]); a "parameter" is a
 * ComponentParam (component.properties[j]). Keyframe times are stored by Premiere in clip source
 * time; tools take and return sequence time unless time_base is "clip".
 */
(function () {
  var P = $._pmcp;

  // Components Premiere puts on a clip itself. They cannot be removed.
  // Video: fixed match names (the last three are the layers of a graphic clip).
  var INTRINSIC_MATCH = ["ae.adbe opacity", "ae.adbe motion", "ae.adbe time remapping", "ae.adbe vector motion", "ae.adbe text", "ae.adbe shape", "ae.adbe capsule"];
  // Audio: "Internal Volume Stereo", "Internal Channel Volume Stereo", "Internal Panner Mono"...
  // The APPLIED effects of the same names have no channel-layout suffix ("Internal Channel Volume").
  var INTRINSIC_AUDIO = /^internal (volume|channel volume|panner|pan|balance) \S/;

  // setInterpolationTypeAtKey constants, verified live by sampling the curve between two keys
  // (6 behaves like linear and 7/8 like hold in this build, so they are not offered).
  var INTERP = { linear: 0, ease_in: 1, ease_out: 2, ease_in_out: 3, hold: 4, bezier: 5 };

  // ---- components ----------------------------------------------------------------------
  function isIntrinsic(comp) {
    var mn = P.lower(P.attempt(function () {
      return comp.matchName;
    }, ""));
    return P.indexOf(INTRINSIC_MATCH, mn) >= 0 || INTRINSIC_AUDIO.test(mn);
  }

  function describeComp(comp, index) {
    return {
      effect_index: index,
      name: comp.displayName,
      match_name: comp.matchName,
      parameter_count: P.attempt(function () {
        return comp.properties.numItems;
      }, 0),
      intrinsic: isIntrinsic(comp)
    };
  }

  function listComps(clip) {
    var out = [];
    var i;
    for (i = 0; i < clip.components.numItems; i++) {
      out.push(describeComp(clip.components[i], i));
    }
    return out;
  }

  /** Comparable form of a display name: trimmed, lower case, typographic apostrophes made plain. */
  function norm(s) {
    return P.lower(P.trim(s)).replace(/[\u2018\u2019]/g, "'");
  }

  function nameMatches(comp, want, partial) {
    var dn = norm(comp.displayName);
    var mn = norm(comp.matchName);
    if (partial) {
      return dn.indexOf(want) >= 0 || mn.indexOf(want) >= 0;
    }
    return dn === want || mn === want;
  }

  /** Resolve {effect_index} | {effect_name} to {comp, index}. */
  function findComp(clip, a) {
    var n = clip.components.numItems;
    var i, want;
    if (P.has(a, "effect_index")) {
      i = Number(a.effect_index);
      if (isNaN(i) || i < 0 || i >= n || Math.floor(i) !== i) {
        P.fail("effect_index " + a.effect_index + " is out of range (the clip has " + n + " effects).", "NOT_FOUND");
      }
      return { comp: clip.components[i], index: i };
    }
    if (P.has(a, "effect_name")) {
      want = norm(a.effect_name);
      for (i = 0; i < n; i++) {
        if (nameMatches(clip.components[i], want, false)) {
          return { comp: clip.components[i], index: i };
        }
      }
      P.fail('The clip has no effect named "' + a.effect_name + '". It has: ' + P.map(listComps(clip), function (c) {
        return c.name;
      }).join(", "), "NOT_FOUND");
    }
    P.fail("Pass effect_index or effect_name.", "BAD_ARGS");
  }

  // ---- parameters ----------------------------------------------------------------------
  /** Resolve {param_index} | {param_name} to {param, index}. */
  function findParam(comp, a) {
    var n = comp.properties.numItems;
    var i, want, names;
    if (P.has(a, "param_index")) {
      i = Number(a.param_index);
      if (isNaN(i) || i < 0 || i >= n || Math.floor(i) !== i) {
        P.fail("param_index " + a.param_index + " is out of range (" + comp.displayName + " has " + n + " parameters).", "NOT_FOUND");
      }
      return { param: comp.properties[i], index: i };
    }
    if (P.has(a, "param_name")) {
      want = norm(a.param_name);
      names = [];
      for (i = 0; i < n; i++) {
        if (norm(comp.properties[i].displayName) === want) {
          return { param: comp.properties[i], index: i };
        }
        names.push(comp.properties[i].displayName);
      }
      P.fail('"' + comp.displayName + '" has no parameter named "' + a.param_name + '". It has: ' + names.join(", "), "NOT_FOUND");
    }
    P.fail("Pass param_index or param_name.", "BAD_ARGS");
  }

  function valueType(v) {
    var t = typeof v;
    if (v === null || t === "undefined") {
      return "unknown";
    }
    if (t === "number" || t === "boolean" || t === "string") {
      return t;
    }
    if (v instanceof Array) {
      return "array";
    }
    return "object";
  }

  /** {value, readable, value_type}; never throws. */
  function readValue(p) {
    var v;
    try {
      v = p.getValue();
    } catch (e) {
      return { value: null, readable: false, value_type: "unknown" };
    }
    if (typeof v === "undefined") {
      return { value: null, readable: false, value_type: "unknown" };
    }
    return { value: P.plain(v), readable: true, value_type: valueType(v) };
  }

  function keyTimes(p) {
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

  function describeParam(p, index) {
    var rv = readValue(p);
    var col = readColor(p);
    var o = {
      param_index: index,
      name: p.displayName,
      value: rv.value,
      value_type: col ? "color" : rv.value_type,
      readable: rv.readable,
      supports_keyframes: P.attempt(function () {
        return !!p.areKeyframesSupported();
      }, false),
      time_varying: isTV(p),
      keyframe_count: keyTimes(p).length
    };
    if (col) {
      // getValue() of a colour is one packed number; the usable form is `color`.
      o.color = col;
    }
    return o;
  }

  function listParams(comp) {
    var out = [];
    var i;
    for (i = 0; i < comp.properties.numItems; i++) {
      out.push(describeParam(comp.properties[i], i));
    }
    return out;
  }

  /** Colour of a parameter as [r, g, b, a] (0-255), or null when it is not a colour. */
  function readColor(p) {
    return P.attempt(function () {
      var c = p.getColorValue();
      if (c === null || typeof c === "undefined") {
        return null;
      }
      if (c instanceof Array && c.length >= 4) {
        // getColorValue returns [alpha, red, green, blue]
        return [Math.round(c[1]), Math.round(c[2]), Math.round(c[3]), Math.round(c[0])];
      }
      if (typeof c.red !== "undefined") {
        return [Math.round(c.red), Math.round(c.green), Math.round(c.blue), Math.round(c.alpha)];
      }
      return null;
    }, null);
  }

  function parseColor(v, what) {
    var s, out;
    if (v instanceof Array) {
      if (v.length < 3) {
        P.fail(what + " must be [r, g, b] or \"#rrggbb\".", "BAD_ARGS");
      }
      out = [Number(v[0]), Number(v[1]), Number(v[2]), v.length > 3 ? Number(v[3]) : 255];
    } else {
      s = String(v).replace(/^#/, "");
      if (!/^[0-9a-fA-F]{6}$/.test(s)) {
        P.fail(what + " must be [r, g, b] or \"#rrggbb\".", "BAD_ARGS");
      }
      out = [parseInt(s.substr(0, 2), 16), parseInt(s.substr(2, 2), 16), parseInt(s.substr(4, 2), 16), 255];
    }
    return out;
  }

  function setColor(p, rgba) {
    p.setColorValue(rgba[3], rgba[0], rgba[1], rgba[2], true);
    return readColor(p);
  }

  function sameValue(x, y) {
    var i;
    if (x instanceof Array && y instanceof Array) {
      if (x.length !== y.length) {
        return false;
      }
      for (i = 0; i < x.length; i++) {
        if (!sameValue(x[i], y[i])) {
          return false;
        }
      }
      return true;
    }
    if (typeof x === "boolean" || typeof y === "boolean") {
      return !!x === !!y;
    }
    if (typeof x === "number" && typeof y === "number") {
      return Math.abs(x - y) <= 0.0001 * Math.max(1, Math.abs(x), Math.abs(y));
    }
    return x === y;
  }

  /** Set a static value and report what Premiere holds afterwards. */
  function setParam(p, value) {
    var before = readValue(p);
    var nKeys = keyTimes(p).length;
    var after;
    if (nKeys > 0) {
      // setValue on a keyframed parameter changes a hidden static value and no keyframe.
      P.fail('"' + p.displayName + '" is animated (' + nKeys + " keyframes). Change it with add_keyframe, or call clear_keyframes first.", "UNSUPPORTED");
    }
    try {
      p.setValue(value, true);
    } catch (e) {
      P.fail('Premiere rejected the value for "' + p.displayName + '": ' + (e.message || e), "FAILED");
    }
    after = readValue(p);
    return {
      previous_value: before.value,
      value: after.value,
      value_type: after.value_type,
      readable: after.readable,
      applied: after.readable ? sameValue(after.value, value) : null
    };
  }

  // ---- time ----------------------------------------------------------------------------
  function timeBase(a) {
    var b = P.has(a, "time_base") ? P.lower(a.time_base) : "sequence";
    if (b !== "sequence" && b !== "clip") {
      P.fail('time_base must be "sequence" or "clip".', "BAD_ARGS");
    }
    return b;
  }
  function clipStart(clip) {
    return P.ticksToSec(clip.start.ticks);
  }
  function clipIn(clip) {
    return P.ticksToSec(clip.inPoint.ticks);
  }
  /** Tool time -> clip source seconds (what ComponentParam methods take). */
  function toSrc(clip, base, t) {
    return base === "clip" ? Number(t) : clipIn(clip) + (Number(t) - clipStart(clip));
  }
  /** Clip source seconds -> tool time. */
  function fromSrc(clip, base, s) {
    return P.r(base === "clip" ? Number(s) : clipStart(clip) + (Number(s) - clipIn(clip)));
  }
  function srcOf(timeObj) {
    return P.ticksToSec(timeObj.ticks);
  }
  function halfFrame(seq) {
    return P.frameTicks(seq) / P.TICKS / 2;
  }
  /** The existing key (Time object) nearest to src within tol seconds, or null. */
  function nearestKey(p, src, tol) {
    var ks = keyTimes(p);
    var best = null;
    var bestD = 0;
    var i, d;
    for (i = 0; i < ks.length; i++) {
      d = Math.abs(srcOf(ks[i]) - src);
      if (d <= tol + 0.0000005 && (best === null || d < bestD)) {
        best = ks[i];
        bestD = d;
      }
    }
    return best;
  }

  function keyList(x, base) {
    var ks = keyTimes(x.param);
    return P.map(ks, function (k, i) {
      return {
        index: i,
        time: fromSrc(x.clip, base, srcOf(k)),
        value: P.attempt(function () {
          return P.plain(x.param.getValueAtKey(k));
        }, null)
      };
    });
  }

  // ---- call context ----------------------------------------------------------------------
  function ctx(a, wantParam) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var c = findComp(ref.clip, a);
    var x = { seq: seq, ref: ref, clip: ref.clip, comp: c.comp, effect_index: c.index };
    var pp;
    if (wantParam) {
      pp = findParam(c.comp, a);
      x.param = pp.param;
      x.param_index = pp.index;
    }
    return x;
  }

  function head(x) {
    var o = {
      clip_id: String(x.clip.nodeId),
      effect_index: x.effect_index,
      effect_name: x.comp.displayName
    };
    if (x.param) {
      o.param_index = x.param_index;
      o.param_name = x.param.displayName;
    }
    return o;
  }

  function needKeyframes(x) {
    var ok = P.attempt(function () {
      return !!x.param.areKeyframesSupported();
    }, false);
    if (!ok) {
      P.fail('Parameter "' + x.param.displayName + '" (index ' + x.param_index + ") of " + x.comp.displayName + " does not support keyframes.", "UNSUPPORTED");
    }
  }

  function interpCode(name) {
    var k = P.lower(name);
    if (!INTERP.hasOwnProperty(k)) {
      P.fail("Unknown interpolation: " + name + ". Use one of: " + P.keys(INTERP).join(", "), "BAD_ARGS");
    }
    return INTERP[k];
  }

  // ---- effect catalogue --------------------------------------------------------------------
  function effectNames(type) {
    var q = P.qe();
    var list = type === "video" ? q.project.getVideoEffectList() : q.project.getAudioEffectList();
    var out = [];
    var i;
    if (list) {
      for (i = 0; i < list.length; i++) {
        out.push(String(list[i]));
      }
    }
    return out;
  }

  /** Exact (case-insensitive) effect name in the installed list, or null. */
  function canonicalName(type, name) {
    var names = effectNames(type);
    var want = P.lower(P.trim(name));
    var i;
    for (i = 0; i < names.length; i++) {
      if (P.lower(names[i]) === want) {
        return names[i];
      }
    }
    return null;
  }

  function requireEffectName(type, name) {
    var hit = canonicalName(type, name);
    var want, near;
    if (hit !== null) {
      return hit;
    }
    want = P.lower(P.trim(name));
    near = P.filter(effectNames(type), function (n) {
      return P.lower(n).indexOf(want) >= 0 || want.indexOf(P.lower(n)) >= 0;
    });
    P.fail(
      "No " + type + ' effect named "' + name + '" in this Premiere Pro.' + (near.length ? " Similar: " + near.slice(0, 8).join(", ") + "." : " See list_" + type + "_effects."),
      "NOT_FOUND"
    );
  }

  function listEffects(type, a) {
    var names = effectNames(type);
    var total = names.length;
    var want;
    if (P.has(a, "filter") && P.trim(a.filter) !== "") {
      want = P.lower(P.trim(a.filter));
      names = P.filter(names, function (n) {
        return P.lower(n).indexOf(want) >= 0;
      });
    }
    return { effect_type: type, total_installed: total, count: names.length, effects: names };
  }

  P.fn.list_video_effects = function (a) {
    return listEffects("video", a);
  };
  P.fn.list_audio_effects = function (a) {
    return listEffects("audio", a);
  };

  // ---- apply -----------------------------------------------------------------------------
  function qeIds(qi) {
    var ids = [];
    var i;
    for (i = 0; i < qi.numComponents; i++) {
      ids.push(String(qi.getComponentAt(i).id));
    }
    return ids;
  }

  /** Add an effect to a resolved clip. Returns {comp, index}. */
  function applyEffect(seq, ref, type, name) {
    var canonical = requireEffectName(type, name);
    var q = P.qe();
    var before, after, fx, qi, i;
    if (ref.track_type !== type) {
      P.fail("A " + type + " effect can only go on a " + type + " clip; this clip is on a " + ref.track_type + " track.", "BAD_ARGS");
    }
    fx = type === "video" ? q.project.getVideoEffectByName(canonical) : q.project.getAudioEffectByName(canonical);
    if (!fx || !fx.name) {
      P.fail("Premiere could not load the " + type + ' effect "' + canonical + '".', "NOT_FOUND");
    }
    qi = P.qeClip(seq, ref);
    before = qeIds(qi);
    if (type === "video") {
      qi.addVideoEffect(fx);
    } else {
      qi.addAudioEffect(fx);
    }
    // Premiere puts a new video effect right after the intrinsic ones and a new audio effect
    // last, so the new component is found by its QE id (QE and DOM indices are the same).
    qi = P.qeClip(seq, ref);
    after = qeIds(qi);
    if (after.length <= before.length) {
      P.fail('Premiere did not add "' + canonical + '" to the clip.', "FAILED");
    }
    for (i = 0; i < after.length; i++) {
      if (P.indexOf(before, after[i]) < 0) {
        if (i >= ref.clip.components.numItems) {
          break;
        }
        return { comp: ref.clip.components[i], index: i, effect: canonical };
      }
    }
    P.fail('"' + canonical + '" was added but could not be located on the clip.', "FAILED");
  }

  function applied(ref, made) {
    var o = describeComp(made.comp, made.index);
    o.clip_id = String(ref.clip.nodeId);
    o.effect = made.effect;
    o.parameters = listParams(made.comp);
    return o;
  }

  P.fn.apply_video_effect = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    return applied(ref, applyEffect(seq, ref, "video", P.need(a, "effect_name")));
  };

  P.fn.apply_audio_effect = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    return applied(ref, applyEffect(seq, ref, "audio", P.need(a, "effect_name")));
  };

  /** Set a list of {param_index|param_name, value} on a component; per-entry results. */
  function setMany(comp, entries) {
    return P.map(entries, function (e) {
      var o = { param_index: P.has(e, "param_index") ? e.param_index : null, param_name: P.has(e, "param_name") ? e.param_name : null };
      var pp, r;
      try {
        pp = findParam(comp, e);
        o.param_index = pp.index;
        o.param_name = pp.param.displayName;
        r = setParam(pp.param, P.need(e, "value"));
        o.previous_value = r.previous_value;
        o.value = r.value;
        o.applied = r.applied;
        o.ok = true;
      } catch (err) {
        o.ok = false;
        o.error = String(err.message || err);
      }
      return o;
    });
  }

  P.fn.apply_effect_to_clips = function (a) {
    var seq = P.seq(a);
    var name = P.need(a, "effect_name");
    var type, refs, results, okCount, canonical, total, off, next;
    if (P.has(a, "effect_type")) {
      type = P.trackType(a.effect_type);
    } else if (canonicalName("video", name) === null && canonicalName("audio", name) !== null) {
      type = "audio";
    } else {
      type = "video";
    }
    canonical = requireEffectName(type, name);
    refs = [];
    if (P.has(a, "clips")) {
      P.each(a.clips, function (c) {
        refs.push(P.clipRef(seq, c));
      });
    } else {
      P.eachClip(
        seq,
        function (c, tt, ti, ci, track) {
          if (!P.has(a, "track_index") || Number(a.track_index) === ti) {
            refs.push({ clip: c, track: track, track_type: tt, track_index: ti, clip_index: ci });
          }
        },
        P.has(a, "track_type") ? a.track_type : type
      );
      if (P.has(a, "track_index")) {
        P.track(seq, P.has(a, "track_type") ? a.track_type : type, a.track_index);
      }
    }
    // The server asks for a few clips per call (_offset/_limit) so that one script call never
    // runs a long burst of QE DOM calls.
    total = refs.length;
    next = null;
    if (P.has(a, "_limit")) {
      off = P.has(a, "_offset") ? Number(a._offset) : 0;
      refs = refs.slice(off, off + Number(a._limit));
      next = off + Number(a._limit) < total ? off + Number(a._limit) : null;
    }
    okCount = 0;
    results = P.map(refs, function (ref) {
      var o = { clip_id: String(ref.clip.nodeId), name: ref.clip.name, track_type: ref.track_type, track_index: ref.track_index, clip_index: ref.clip_index };
      var made;
      if (ref.track_type !== type) {
        o.ok = false;
        o.skipped = true;
        o.error = "A " + type + " effect cannot go on a " + ref.track_type + " clip.";
        return o;
      }
      try {
        made = applyEffect(seq, ref, type, canonical);
        o.ok = true;
        o.effect_index = made.index;
        o.match_name = made.comp.matchName;
        if (P.has(a, "parameters")) {
          o.parameters = setMany(made.comp, a.parameters);
        }
        okCount++;
      } catch (err) {
        o.ok = false;
        o.error = String(err.message || err);
      }
      return o;
    });
    return { effect: canonical, effect_type: type, clips: total, applied: okCount, results: results, _next: next };
  };

  // ---- inspect ---------------------------------------------------------------------------
  P.fn.list_clip_effects = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var list = listComps(ref.clip);
    return {
      clip_id: String(ref.clip.nodeId),
      name: ref.clip.name,
      track_type: ref.track_type,
      track_index: ref.track_index,
      clip_index: ref.clip_index,
      count: list.length,
      applied_count: P.filter(list, function (c) {
        return !c.intrinsic;
      }).length,
      effects: list
    };
  };

  P.fn.get_effect_parameters = function (a) {
    var x = ctx(a, false);
    var o = head(x);
    o.match_name = x.comp.matchName;
    o.intrinsic = isIntrinsic(x.comp);
    o.parameters = listParams(x.comp);
    o.parameter_count = o.parameters.length;
    return o;
  };

  function valueAt(x, base, t) {
    var src = toSrc(x.clip, base, t);
    var v;
    try {
      v = x.param.getValueAtTime(P.t(src));
    } catch (e) {
      P.fail('Parameter "' + x.param.displayName + '" cannot be evaluated at a time: ' + (e.message || e), "UNSUPPORTED");
    }
    if (typeof v === "undefined") {
      P.fail('Parameter "' + x.param.displayName + '" cannot be evaluated at a time.', "UNSUPPORTED");
    }
    return P.plain(v);
  }

  P.fn.get_effect_parameter = function (a) {
    var x = ctx(a, true);
    var o = head(x);
    var d = describeParam(x.param, x.param_index);
    var base = timeBase(a);
    o.value = d.value;
    o.value_type = d.value_type;
    o.readable = d.readable;
    o.supports_keyframes = d.supports_keyframes;
    o.time_varying = d.time_varying;
    o.keyframe_count = d.keyframe_count;
    if (d.color) {
      o.color = d.color;
    }
    if (P.has(a, "time")) {
      o.time = P.r(Number(a.time));
      o.time_base = base;
      o.value_at_time = valueAt(x, base, a.time);
    }
    return o;
  };

  P.fn.get_parameter_value_at_time = function (a) {
    var x = ctx(a, true);
    var base = timeBase(a);
    var o = head(x);
    o.time = P.r(Number(P.need(a, "time")));
    o.time_base = base;
    o.clip_source_time = P.r(toSrc(x.clip, base, a.time));
    o.value = valueAt(x, base, a.time);
    o.time_varying = isTV(x.param);
    return o;
  };

  P.fn.find_clips_with_effect = function (a) {
    var seq = P.seq(a);
    var want = norm(P.need(a, "effect_name"));
    var out = [];
    var total = 0;
    P.eachClip(
      seq,
      function (c, tt, ti, ci) {
        var hits = [];
        var i, d;
        for (i = 0; i < c.components.numItems; i++) {
          if (nameMatches(c.components[i], want, !!a.partial)) {
            hits.push({ effect_index: i, name: c.components[i].displayName, match_name: c.components[i].matchName });
          }
        }
        if (hits.length) {
          d = { clip_id: String(c.nodeId), name: c.name, track_type: tt, track_index: ti, clip_index: ci, start: P.sec(c.start), end: P.sec(c.end), effects: hits };
          total += hits.length;
          out.push(d);
        }
      },
      P.has(a, "track_type") ? a.track_type : undefined
    );
    return { sequence_id: String(seq.sequenceID), effect_name: a.effect_name, clip_count: out.length, effect_count: total, clips: out };
  };

  // ---- set -------------------------------------------------------------------------------
  P.fn.set_effect_parameter = function (a) {
    var x = ctx(a, true);
    var o = head(x);
    var r = setParam(x.param, P.need(a, "value"));
    o.previous_value = r.previous_value;
    o.value = r.value;
    o.value_type = r.value_type;
    o.applied = r.applied;
    o.time_varying = isTV(x.param);
    return o;
  };

  P.fn.set_effect_parameters = function (a) {
    var x = ctx(a, false);
    var o = head(x);
    var list = P.need(a, "parameters");
    o.results = setMany(x.comp, list);
    o.set = P.filter(o.results, function (r) {
      return r.ok;
    }).length;
    o.failed = o.results.length - o.set;
    return o;
  };

  P.fn.set_effect_color_parameter = function (a) {
    var x = ctx(a, true);
    var o = head(x);
    var want = [Number(P.need(a, "r")), Number(P.need(a, "g")), Number(P.need(a, "b")), P.has(a, "a") ? Number(a.a) : 255];
    var before = readColor(x.param);
    var after;
    if (before === null) {
      P.fail('Parameter "' + x.param.displayName + '" (index ' + x.param_index + ") of " + x.comp.displayName + " is not a colour.", "UNSUPPORTED");
    }
    try {
      after = setColor(x.param, want);
    } catch (e) {
      P.fail("Premiere rejected the colour: " + (e.message || e), "FAILED");
    }
    o.previous_color = before;
    o.color = after;
    o.applied = !!after && sameValue(after, want);
    return o;
  };

  // ---- remove ----------------------------------------------------------------------------
  /** Remove component `index` of a clip through the QE DOM. */
  function removeComp(seq, ref, index) {
    var comp = ref.clip.components[index];
    var name = comp.displayName;
    var mn = comp.matchName;
    var before = ref.clip.components.numItems;
    var qi, qc;
    if (isIntrinsic(comp)) {
      P.fail('"' + name + '" is an intrinsic effect and cannot be removed.', "UNSUPPORTED");
    }
    qi = P.qeClip(seq, ref);
    qc = qi.getComponentAt(index);
    if (!qc || P.lower(String(qc.matchName)) !== P.lower(mn)) {
      P.fail('Could not address "' + name + '" through the QE DOM (index mismatch).', "FAILED");
    }
    qc.remove();
    if (ref.clip.components.numItems !== before - 1) {
      P.fail('Premiere did not remove "' + name + '".', "FAILED");
    }
    return { effect_index: index, name: name, match_name: mn };
  }

  P.fn.remove_effect = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var c = findComp(ref.clip, a);
    var removed = removeComp(seq, ref, c.index);
    return { clip_id: String(ref.clip.nodeId), removed: removed, count: ref.clip.components.numItems, effects: listComps(ref.clip) };
  };

  function removeApplied(seq, ref) {
    var removed = [];
    var i;
    for (i = ref.clip.components.numItems - 1; i >= 0; i--) {
      if (!isIntrinsic(ref.clip.components[i])) {
        removed.push(removeComp(seq, ref, i));
      }
    }
    removed.reverse();
    return removed;
  }

  P.fn.remove_all_effects = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var removed = removeApplied(seq, ref);
    var o = { clip_id: String(ref.clip.nodeId), removed_count: removed.length, removed: removed };
    o.intrinsic_reset = false;
    if (a.reset_intrinsic) {
      // QETrackItem.removeEffects(motion, opacity, videoEffects, ?, volume): found live. The
      // volume flag throws on a video clip and nothing in it removes audio effects.
      if (ref.track_type === "video") {
        P.qeClip(seq, ref).removeEffects(true, true, false, false, false);
      } else {
        P.qeClip(seq, ref).removeEffects(false, false, false, false, true);
      }
      o.intrinsic_reset = true;
    }
    o.count = ref.clip.components.numItems;
    o.effects = listComps(ref.clip);
    return o;
  };

  P.fn.remove_effect_from_clips = function (a) {
    var seq = P.seq(a);
    var want = norm(P.need(a, "effect_name"));
    var clips = [];
    var total = 0;
    var limit = P.has(a, "_limit") ? Number(a._limit) : 0;
    var more = false;
    P.eachClip(
      seq,
      function (c, tt, ti, ci, track) {
        var ref = { clip: c, track: track, track_type: tt, track_index: ti, clip_index: ci };
        var n = 0;
        var i;
        if (limit && clips.length >= limit) {
          // Enough for one script call; the server calls again for the rest.
          for (i = 0; i < c.components.numItems; i++) {
            if (nameMatches(c.components[i], want, false)) {
              more = true;
              return false;
            }
          }
          return;
        }
        for (i = c.components.numItems - 1; i >= 0; i--) {
          if (nameMatches(c.components[i], want, false)) {
            removeComp(seq, ref, i);
            n++;
          }
        }
        if (n) {
          total += n;
          clips.push({ clip_id: String(c.nodeId), name: c.name, track_type: tt, track_index: ti, clip_index: ci, removed: n });
        }
      },
      P.has(a, "track_type") ? a.track_type : undefined
    );
    return { sequence_id: String(seq.sequenceID), effect_name: a.effect_name, removed_count: total, clip_count: clips.length, clips: clips, _more: more };
  };

  // ---- copy ------------------------------------------------------------------------------
  /** Copy value (and keyframes) of one parameter onto another. Returns "static" | "keyframes" | throws. */
  function copyParam(src, dst, srcClip, dstClip) {
    var ks, i, rel, t, v, col;
    if (isTV(src)) {
      ks = keyTimes(src);
      if (isTV(dst)) {
        // Turning the stopwatch off and on again drops the target's own keyframes.
        dst.setTimeVarying(false);
      }
      dst.setTimeVarying(true);
      for (i = 0; i < ks.length; i++) {
        rel = srcOf(ks[i]) - clipIn(srcClip);
        t = P.t(clipIn(dstClip) + rel);
        v = src.getValueAtKey(ks[i]);
        dst.addKey(t);
        dst.setValueAtKey(t, v, true);
      }
      return "keyframes";
    }
    v = src.getValue();
    if (typeof v === "undefined") {
      throw new Error("unreadable");
    }
    if (isTV(dst)) {
      dst.setTimeVarying(false);
    }
    col = readColor(src);
    if (col) {
      setColor(dst, col);
    } else {
      dst.setValue(v, true);
    }
    return "static";
  }

  function copyComp(src, dst, srcClip, dstClip) {
    var n = Math.min(src.properties.numItems, dst.properties.numItems);
    var o = { parameters_copied: 0, keyframed_parameters: 0, parameters_failed: [] };
    var i, kind;
    for (i = 0; i < n; i++) {
      try {
        kind = copyParam(src.properties[i], dst.properties[i], srcClip, dstClip);
        o.parameters_copied++;
        if (kind === "keyframes") {
          o.keyframed_parameters++;
        }
      } catch (e) {
        o.parameters_failed.push({ param_index: i, name: src.properties[i].displayName });
      }
    }
    return o;
  }

  P.fn.copy_effects = function (a) {
    var seq = P.seq(a);
    var src = P.clipRef(seq, a, "source_");
    var type = src.track_type;
    var srcComps = [];
    var n = src.clip.components.numItems;
    var i, c, results;
    // Premiere puts a new video effect in front of the applied ones and a new audio effect
    // behind them: walk the source so that the target ends up in the source's order.
    for (i = 0; i < n; i++) {
      c = src.clip.components[i];
      if (isIntrinsic(c)) {
        srcComps.push({ comp: c, index: i, intrinsic: true });
      }
    }
    for (i = 0; i < n; i++) {
      c = src.clip.components[type === "video" ? n - 1 - i : i];
      if (!isIntrinsic(c)) {
        srcComps.push({ comp: c, index: type === "video" ? n - 1 - i : i, intrinsic: false });
      }
    }
    results = P.map(P.need(a, "targets"), function (tgt) {
      var o = { ok: true, effects_copied: [], effects_failed: [] };
      var ref, j, k, sc, made, r, dc;
      try {
        ref = P.clipRef(seq, tgt);
        o.clip_id = String(ref.clip.nodeId);
        o.name = ref.clip.name;
        if (ref.track_type !== type) {
          P.fail("The source is a " + type + " clip and this target is a " + ref.track_type + " clip.", "BAD_ARGS");
        }
        if (String(ref.clip.nodeId) === String(src.clip.nodeId)) {
          P.fail("The target is the source clip itself.", "BAD_ARGS");
        }
        if (a.replace_existing) {
          o.removed_existing = removeApplied(seq, ref).length;
        }
        for (j = 0; j < srcComps.length; j++) {
          sc = srcComps[j];
          try {
            if (sc.intrinsic) {
              if (!a.include_intrinsic) {
                continue;
              }
              dc = null;
              for (k = 0; k < ref.clip.components.numItems; k++) {
                if (ref.clip.components[k].matchName === sc.comp.matchName) {
                  dc = ref.clip.components[k];
                  break;
                }
              }
              if (!dc) {
                throw new Error("the target has no " + sc.comp.displayName + " effect");
              }
              r = copyComp(sc.comp, dc, src.clip, ref.clip);
              r.intrinsic = true;
            } else {
              made = applyEffect(seq, ref, type, sc.comp.displayName);
              r = copyComp(sc.comp, made.comp, src.clip, ref.clip);
              r.intrinsic = false;
            }
            r.name = sc.comp.displayName;
            o.effects_copied.push(r);
          } catch (e1) {
            o.effects_failed.push({ name: sc.comp.displayName, error: String(e1.message || e1) });
          }
        }
        o.effects = listComps(ref.clip);
        if (o.effects_failed.length) {
          o.ok = false;
        }
      } catch (e2) {
        o.ok = false;
        o.error = String(e2.message || e2);
      }
      return o;
    });
    return {
      source_clip_id: String(src.clip.nodeId),
      source_effects: P.map(
        P.filter(srcComps, function (s) {
          return !s.intrinsic || !!a.include_intrinsic;
        }),
        function (s) {
          return s.comp.displayName;
        }
      ),
      targets: results.length,
      succeeded: P.filter(results, function (r) {
        return r.ok;
      }).length,
      results: results
    };
  };

  // ---- keyframes -------------------------------------------------------------------------
  /** Add (or update) one key. Returns the Time object of the key. */
  function putKey(x, src, hasValue, value, interp) {
    var tol = halfFrame(x.seq);
    var key = nearestKey(x.param, src, Math.min(tol, 0.0005));
    var t;
    if (key === null) {
      t = P.t(src);
      x.param.addKey(t);
      key = nearestKey(x.param, src, tol);
      if (key === null) {
        P.fail("Premiere did not create a keyframe at " + P.r(src) + " s (clip source time). The time may be outside the clip's media.", "FAILED");
      }
    }
    if (hasValue) {
      x.param.setValueAtKey(key, value, true);
    }
    if (interp !== null) {
      x.param.setInterpolationTypeAtKey(key, interp, true);
    }
    return key;
  }

  function ensureTV(x) {
    if (!isTV(x.param)) {
      x.param.setTimeVarying(true);
      if (!isTV(x.param)) {
        P.fail('Premiere would not enable animation on "' + x.param.displayName + '".', "FAILED");
      }
    }
  }

  P.fn.add_keyframe = function (a) {
    var x = ctx(a, true);
    var base = timeBase(a);
    var src = toSrc(x.clip, base, P.need(a, "time"));
    var o = head(x);
    var current, key, existed;
    needKeyframes(x);
    // addKey() gives a new key an arbitrary value (found live), so a key added without a value
    // is set explicitly to what the parameter evaluates to at that time.
    current = P.attempt(function () {
      return keyTimes(x.param).length ? x.param.getValueAtTime(P.t(src)) : x.param.getValue();
    }, undefined);
    existed = nearestKey(x.param, src, 0.0005) !== null;
    ensureTV(x);
    key = putKey(x, src, P.has(a, "value"), a.value, P.has(a, "interpolation") ? interpCode(a.interpolation) : null);
    if (!P.has(a, "value") && !existed && typeof current !== "undefined") {
      x.param.setValueAtKey(key, current, true);
    }
    o.time = fromSrc(x.clip, base, srcOf(key));
    o.time_base = base;
    o.clip_source_time = P.r(srcOf(key));
    o.value = P.attempt(function () {
      return P.plain(x.param.getValueAtKey(key));
    }, null);
    o.interpolation = P.has(a, "interpolation") ? P.lower(a.interpolation) : null;
    o.keyframe_count = keyTimes(x.param).length;
    return o;
  };

  P.fn.add_keyframes = function (a) {
    var x = ctx(a, true);
    var base = timeBase(a);
    var list = P.need(a, "keyframes");
    var o = head(x);
    var removed = 0;
    var ks, i;
    needKeyframes(x);
    if (!list.length) {
      P.fail("keyframes is empty.", "BAD_ARGS");
    }
    P.each(list, function (k) {
      P.need(k, "time");
      P.need(k, "value");
      if (P.has(k, "interpolation")) {
        interpCode(k.interpolation);
      }
    });
    ensureTV(x);
    if (a.replace_existing) {
      ks = keyTimes(x.param);
      for (i = ks.length - 1; i >= 0; i--) {
        x.param.removeKey(ks[i]);
        removed++;
      }
    }
    P.each(list, function (k) {
      putKey(x, toSrc(x.clip, base, k.time), true, k.value, P.has(k, "interpolation") ? interpCode(k.interpolation) : null);
    });
    o.added = list.length;
    o.removed_existing = removed;
    o.time_base = base;
    o.keyframes = keyList(x, base);
    o.keyframe_count = o.keyframes.length;
    return o;
  };

  P.fn.list_keyframes = function (a) {
    var x = ctx(a, true);
    var base = timeBase(a);
    var o = head(x);
    o.supports_keyframes = P.attempt(function () {
      return !!x.param.areKeyframesSupported();
    }, false);
    o.time_varying = isTV(x.param);
    o.time_base = base;
    o.keyframes = keyList(x, base);
    o.keyframe_count = o.keyframes.length;
    if (!o.time_varying) {
      o.value = readValue(x.param).value;
    }
    return o;
  };

  function tolerance(a, seq) {
    return P.has(a, "tolerance") ? Number(a.tolerance) : halfFrame(seq);
  }

  P.fn.remove_keyframe = function (a) {
    var x = ctx(a, true);
    var base = timeBase(a);
    var src = toSrc(x.clip, base, P.need(a, "time"));
    var key = nearestKey(x.param, src, tolerance(a, x.seq));
    var o = head(x);
    var before = keyTimes(x.param).length;
    var at;
    if (key === null) {
      P.fail("No keyframe at " + a.time + " s (" + base + " time) on " + x.param.displayName + ". Use list_keyframes.", "NOT_FOUND");
    }
    at = srcOf(key);
    x.param.removeKey(key);
    o.keyframe_count = keyTimes(x.param).length;
    if (o.keyframe_count !== before - 1) {
      P.fail("Premiere did not remove the keyframe.", "FAILED");
    }
    o.removed_time = fromSrc(x.clip, base, at);
    o.time_base = base;
    o.time_varying = isTV(x.param);
    return o;
  };

  P.fn.remove_keyframes_in_range = function (a) {
    var x = ctx(a, true);
    var base = timeBase(a);
    var s = toSrc(x.clip, base, P.need(a, "start_time"));
    var e = toSrc(x.clip, base, P.need(a, "end_time"));
    var o = head(x);
    var eps = 0.000001;
    var ks, i, t, removed;
    if (e < s) {
      P.fail("end_time must not be before start_time.", "BAD_ARGS");
    }
    ks = keyTimes(x.param);
    removed = [];
    for (i = ks.length - 1; i >= 0; i--) {
      t = srcOf(ks[i]);
      if (t >= s - eps && t <= e + eps) {
        x.param.removeKey(ks[i]);
        removed.push(fromSrc(x.clip, base, t));
      }
    }
    removed.reverse();
    o.removed_count = removed.length;
    o.removed_times = removed;
    o.time_base = base;
    o.keyframe_count = keyTimes(x.param).length;
    if (o.keyframe_count !== ks.length - removed.length) {
      P.fail("Premiere removed " + (ks.length - o.keyframe_count) + " keyframes instead of " + removed.length + ".", "FAILED");
    }
    return o;
  };

  P.fn.clear_keyframes = function (a) {
    var x = ctx(a, true);
    var o = head(x);
    var ks = keyTimes(x.param);
    var i;
    for (i = ks.length - 1; i >= 0; i--) {
      x.param.removeKey(ks[i]);
    }
    if (!a.keep_time_varying && isTV(x.param)) {
      x.param.setTimeVarying(false);
    }
    o.removed_count = ks.length;
    o.keyframe_count = keyTimes(x.param).length;
    o.time_varying = isTV(x.param);
    o.value = readValue(x.param).value;
    if (o.keyframe_count !== 0) {
      P.fail("Premiere kept " + o.keyframe_count + " keyframes.", "FAILED");
    }
    return o;
  };

  P.fn.set_keyframe_interpolation = function (a) {
    var x = ctx(a, true);
    var base = timeBase(a);
    var code = interpCode(P.need(a, "interpolation"));
    var o = head(x);
    var keys = [];
    var key;
    if (a.all) {
      keys = keyTimes(x.param);
      if (!keys.length) {
        P.fail(x.param.displayName + " has no keyframes.", "NOT_FOUND");
      }
    } else {
      key = nearestKey(x.param, toSrc(x.clip, base, P.need(a, "time")), tolerance(a, x.seq));
      if (key === null) {
        P.fail("No keyframe at " + a.time + " s (" + base + " time) on " + x.param.displayName + ". Use list_keyframes.", "NOT_FOUND");
      }
      keys.push(key);
    }
    P.each(keys, function (k) {
      x.param.setInterpolationTypeAtKey(k, code, true);
    });
    o.interpolation = P.lower(a.interpolation);
    o.time_base = base;
    o.changed = keys.length;
    o.times = P.map(keys, function (k) {
      return fromSrc(x.clip, base, srcOf(k));
    });
    return o;
  };

  P.fn.set_parameter_time_varying = function (a) {
    var x = ctx(a, true);
    var want = !!P.need(a, "time_varying");
    var o = head(x);
    var was = isTV(x.param);
    if (want) {
      needKeyframes(x);
    }
    if (was !== want) {
      x.param.setTimeVarying(want);
    }
    o.previous = was;
    o.time_varying = isTV(x.param);
    o.keyframe_count = keyTimes(x.param).length;
    o.value = readValue(x.param).value;
    if (o.time_varying !== want) {
      P.fail('Premiere would not turn animation ' + (want ? "on" : "off") + ' for "' + x.param.displayName + '".', "FAILED");
    }
    return o;
  };

  // ---- conveniences ----------------------------------------------------------------------
  /** First parameter whose display name is one of `names` (case-insensitive). */
  function namedParam(comp, names) {
    var i, j;
    for (j = 0; j < names.length; j++) {
      for (i = 0; i < comp.properties.numItems; i++) {
        if (norm(comp.properties[i].displayName) === norm(names[j])) {
          return { param: comp.properties[i], index: i };
        }
      }
    }
    P.fail('"' + comp.displayName + '" has no parameter named "' + names[0] + '" in this Premiere Pro build.', "UNSUPPORTED");
  }

  /** Set a named parameter and record the read-back value under o.values[key]. */
  function setNamed(comp, o, key, names, value) {
    var pp = namedParam(comp, names);
    var r = setParam(pp.param, value);
    o.values[key] = r.value;
    if (r.applied === false) {
      o.adjusted.push(key);
    }
  }

  function setNamedColor(comp, o, key, names, rgba) {
    var pp = namedParam(comp, names);
    var after = setColor(pp.param, rgba);
    if (!after) {
      P.fail('"' + pp.param.displayName + '" of ' + comp.displayName + " is not a colour in this build.", "UNSUPPORTED");
    }
    o.values[key] = after;
    if (!sameValue(after, rgba)) {
      o.adjusted.push(key);
    }
  }

  /**
   * Apply a video effect and configure it. If configuring fails the effect is removed again,
   * so a failed call leaves the clip as it was.
   */
  function applyConfigured(a, effectName, configure) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var made = applyEffect(seq, ref, "video", effectName);
    var o = {
      clip_id: String(ref.clip.nodeId),
      effect_index: made.index,
      name: made.comp.displayName,
      match_name: made.comp.matchName,
      values: {},
      adjusted: []
    };
    try {
      if (configure) {
        configure(made.comp, o);
      }
    } catch (e) {
      P.attempt(function () {
        removeComp(seq, ref, made.index);
      }, null);
      throw e;
    }
    if (!o.adjusted.length) {
      delete o.adjusted;
    }
    return o;
  }

  P.fn.apply_gaussian_blur = function (a) {
    var legacy = !!a.legacy || P.has(a, "dimensions") || P.has(a, "repeat_edge_pixels");
    var amount = Number(P.need(a, "blurriness"));
    var dims = { both: 0, horizontal: 1, vertical: 2 };
    var d;
    if (P.has(a, "dimensions")) {
      d = P.lower(a.dimensions);
      if (!dims.hasOwnProperty(d)) {
        P.fail('dimensions must be "both", "horizontal" or "vertical".', "BAD_ARGS");
      }
    }
    return applyConfigured(a, legacy ? "Gaussian Blur (Legacy)" : "Gaussian Blur", function (comp, o) {
      o.legacy = legacy;
      if (legacy) {
        setNamed(comp, o, "blurriness", ["Blurriness"], amount);
        if (P.has(a, "dimensions")) {
          setNamed(comp, o, "dimensions", ["Blur Dimensions"], dims[d]);
          o.values.dimensions = ["both", "horizontal", "vertical"][o.values.dimensions] || o.values.dimensions;
        }
        if (P.has(a, "repeat_edge_pixels")) {
          setNamed(comp, o, "repeat_edge_pixels", ["Repeat Edge Pixels"], !!a.repeat_edge_pixels);
        }
      } else {
        setNamed(comp, o, "blurriness", ["Amount", "Blurriness"], amount);
      }
    });
  };

  P.fn.apply_flip = function (a) {
    var dir = P.lower(P.need(a, "direction"));
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var names = [];
    var added;
    if (dir === "horizontal" || dir === "both") {
      names.push("Horizontal Flip");
    }
    if (dir === "vertical" || dir === "both") {
      names.push("Vertical Flip");
    }
    if (!names.length) {
      P.fail('direction must be "horizontal", "vertical" or "both".', "BAD_ARGS");
    }
    added = P.map(names, function (n) {
      return applyEffect(seq, ref, "video", n).effect;
    });
    return {
      clip_id: String(ref.clip.nodeId),
      direction: dir,
      added: added,
      effects: listComps(ref.clip)
    };
  };

  P.fn.apply_black_and_white = function (a) {
    return applyConfigured(a, "Black & White", null);
  };

  P.fn.apply_tint = function (a) {
    return applyConfigured(a, "Tint", function (comp, o) {
      if (P.has(a, "map_black_to")) {
        setNamedColor(comp, o, "map_black_to", ["Map Black To"], parseColor(a.map_black_to, "map_black_to"));
      }
      if (P.has(a, "map_white_to")) {
        setNamedColor(comp, o, "map_white_to", ["Map White To"], parseColor(a.map_white_to, "map_white_to"));
      }
      if (P.has(a, "amount")) {
        setNamed(comp, o, "amount", ["Amount to Tint"], Number(a.amount));
      }
      o.values.map_black_to = readColor(namedParam(comp, ["Map Black To"]).param);
      o.values.map_white_to = readColor(namedParam(comp, ["Map White To"]).param);
      o.values.amount = readValue(namedParam(comp, ["Amount to Tint"]).param).value;
    });
  };

  P.fn.apply_mosaic = function (a) {
    var h = Number(P.need(a, "horizontal_blocks"));
    var v = P.has(a, "vertical_blocks") ? Number(a.vertical_blocks) : h;
    return applyConfigured(a, "Mosaic (Legacy)", function (comp, o) {
      setNamed(comp, o, "horizontal_blocks", ["Horizontal Blocks"], h);
      setNamed(comp, o, "vertical_blocks", ["Vertical Blocks"], v);
      if (P.has(a, "sharp_colors")) {
        setNamed(comp, o, "sharp_colors", ["Sharp Colors"], !!a.sharp_colors);
      }
    });
  };

  P.fn.apply_sharpen = function (a) {
    var amount = Number(P.need(a, "amount"));
    return applyConfigured(a, "Sharpen", function (comp, o) {
      setNamed(comp, o, "amount", ["Sharpen Amount", "Amount"], amount);
    });
  };

  P.fn.apply_transform_effect = function (a) {
    return applyConfigured(a, "Transform", function (comp, o) {
      if (P.has(a, "anchor_point")) {
        setNamed(comp, o, "anchor_point", ["Anchor Point"], [Number(a.anchor_point[0]), Number(a.anchor_point[1])]);
      }
      if (P.has(a, "position")) {
        setNamed(comp, o, "position", ["Position"], [Number(a.position[0]), Number(a.position[1])]);
      }
      if (P.has(a, "scale")) {
        // "Uniform Scale" is off by default in this effect; with it on, Scale Height drives both.
        setNamed(comp, o, "uniform_scale", ["Uniform Scale"], true);
        setNamed(comp, o, "scale", ["Scale Height", "Scale"], Number(a.scale));
        setNamed(comp, o, "scale_width", ["Scale Width"], Number(a.scale));
        delete o.values.scale_width;
      }
      if (P.has(a, "skew")) {
        setNamed(comp, o, "skew", ["Skew"], Number(a.skew));
      }
      if (P.has(a, "rotation")) {
        setNamed(comp, o, "rotation", ["Rotation"], Number(a.rotation));
      }
      if (P.has(a, "opacity")) {
        setNamed(comp, o, "opacity", ["Opacity"], Number(a.opacity));
      }
      if (P.has(a, "shutter_angle")) {
        setNamed(comp, o, "use_composition_shutter_angle", ["Use Composition's Shutter Angle"], false);
        setNamed(comp, o, "shutter_angle", ["Shutter Angle"], Number(a.shutter_angle));
      }
    });
  };

  P.fn.apply_drop_shadow = function (a) {
    return applyConfigured(a, "Drop Shadow", function (comp, o) {
      if (P.has(a, "color")) {
        setNamedColor(comp, o, "color", ["Shadow Color"], parseColor(a.color, "color"));
      }
      if (P.has(a, "opacity")) {
        // Drop Shadow stores opacity as 0-255 (default 127.5 = 50 %).
        setNamed(comp, o, "opacity", ["Opacity"], Number(a.opacity) * 2.55);
        if (typeof o.values.opacity === "number") {
          o.values.opacity = Math.round((o.values.opacity / 2.55) * 100) / 100;
        }
        o.adjusted = P.filter(o.adjusted, function (k) {
          return k !== "opacity";
        });
      }
      if (P.has(a, "direction")) {
        setNamed(comp, o, "direction", ["Direction"], Number(a.direction));
      }
      if (P.has(a, "distance")) {
        setNamed(comp, o, "distance", ["Distance"], Number(a.distance));
      }
      if (P.has(a, "softness")) {
        setNamed(comp, o, "softness", ["Softness"], Number(a.softness));
      }
      if (P.has(a, "shadow_only")) {
        setNamed(comp, o, "shadow_only", ["Shadow Only"], !!a.shadow_only);
      }
    });
  };

  P.fn.apply_warp_stabilizer = function (a) {
    var o = applyConfigured(a, "Warp Stabilizer", function (comp, r) {
      if (P.has(a, "smoothness")) {
        setNamed(comp, r, "smoothness", ["Smoothness"], Number(a.smoothness));
      } else {
        r.values.smoothness = readValue(namedParam(comp, ["Smoothness"]).param).value;
      }
    });
    // Premiere starts analysing as soon as the effect is on the clip and offers no way to
    // wait for it or to read its progress from a script.
    o.analysis_started = true;
    o.analysis_complete = null;
    o.note = "Analysis runs in the background inside Premiere Pro; this call does not wait for it. The clip is stabilised once the banner in the Program Monitor disappears.";
    return o;
  };
})();
