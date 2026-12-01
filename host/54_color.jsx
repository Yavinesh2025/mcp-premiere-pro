/*
 * mcp-premiere-pro host library - group "color": Lumetri Color, looks and LUTs, colour-correction
 * effect conveniences, sequence colour management and media colour-space overrides.
 *
 * Lumetri Color ("AE.ADBE Lumetri") has ~130 parameters, many with empty or duplicated display
 * names. Sections start at a boolean header parameter whose display name is the section title;
 * named controls are found by display name INSIDE their section (verified live on 26.5.2:
 * Basic 2-29, Creative 30-47, Curves 48-72, Color Wheels & Match 73-80, HSL Secondary 81-107,
 * Vignette 108-114, SpeedGrade Custom/other 115+).
 */
(function () {
  var P = $._pmcp;
  var LUM_MATCH = "AE.ADBE Lumetri";
  var LUM_NAME = "Lumetri Color";

  var SECTIONS = [
    { key: "basic", title: "Basic Correction" },
    { key: "creative", title: "Creative" },
    { key: "curves", title: "Curves" },
    { key: "color_wheels", title: "Color Wheels & Match" },
    { key: "hsl_secondary", title: "HSL Secondary" },
    { key: "vignette", title: "Vignette" },
    { key: "other", title: "SpeedGrade Custom" }
  ];

  // Named controls: argument key -> [section, display name].
  var BASIC = {
    exposure: ["basic", "Exposure"],
    contrast: ["basic", "Contrast"],
    highlights: ["basic", "Highlights"],
    shadows: ["basic", "Shadows"],
    whites: ["basic", "Whites"],
    blacks: ["basic", "Blacks"],
    temperature: ["basic", "Temperature"],
    tint: ["basic", "Tint"],
    saturation: ["basic", "Saturation"]
  };
  var CREATIVE = {
    look_intensity: ["creative", "Intensity"],
    faded_film: ["creative", "Faded Film"],
    sharpen: ["creative", "Sharpen"],
    vibrance: ["creative", "Vibrance"],
    saturation: ["creative", "Saturation"],
    tint_balance: ["creative", "Tint Balance"]
  };
  var VIGNETTE = {
    amount: ["vignette", "Amount"],
    midpoint: ["vignette", "Midpoint"],
    roundness: ["vignette", "Roundness"],
    feather: ["vignette", "Feather"]
  };
  var BASIC_ORDER = ["exposure", "contrast", "highlights", "shadows", "whites", "blacks", "temperature", "tint", "saturation"];
  var CREATIVE_ORDER = ["look_intensity", "faded_film", "sharpen", "vibrance", "saturation", "tint_balance"];
  var VIGNETTE_ORDER = ["amount", "midpoint", "roundness", "feather"];

  // ---- components ------------------------------------------------------------------------
  function isLumetri(comp) {
    return P.attempt(function () {
      return String(comp.matchName) === LUM_MATCH;
    }, false);
  }

  /** All Lumetri instances of a clip: [{comp, index}] in effect-list order. */
  function lumetris(clip) {
    var out = [];
    var i;
    for (i = 0; i < clip.components.numItems; i++) {
      if (isLumetri(clip.components[i])) {
        out.push({ comp: clip.components[i], index: i });
      }
    }
    return out;
  }

  function requireVideo(ref) {
    if (ref.track_type !== "video") {
      P.fail("Colour tools work on video clips; this clip is on an audio track.", "BAD_ARGS");
    }
  }

  function qeIds(qi) {
    var ids = [];
    var i;
    for (i = 0; i < qi.numComponents; i++) {
      ids.push(String(qi.getComponentAt(i).id));
    }
    return ids;
  }

  /** Add a video effect by exact name; returns {comp, index} of the new component. */
  function addEffect(seq, ref, name) {
    var q = P.qe();
    var fx = q.project.getVideoEffectByName(name);
    var qi, before, after, i;
    if (!fx || !fx.name) {
      P.fail('The video effect "' + name + '" is not available in this Premiere Pro.', "NOT_FOUND");
    }
    requireVideo(ref);
    qi = P.qeClip(seq, ref);
    before = qeIds(qi);
    qi.addVideoEffect(fx);
    after = qeIds(P.qeClip(seq, ref));
    for (i = 0; i < after.length; i++) {
      if (P.indexOf(before, after[i]) < 0 && i < ref.clip.components.numItems) {
        return { comp: ref.clip.components[i], index: i };
      }
    }
    P.fail('Premiere did not add "' + name + '" to the clip.', "FAILED");
  }

  /** Remove the component at index through QE (never an intrinsic one). */
  function removeAt(seq, ref, index) {
    var comp = ref.clip.components[index];
    var mn = String(comp.matchName);
    var n = ref.clip.components.numItems;
    var qc;
    if (mn === "AE.ADBE Opacity" || mn === "AE.ADBE Motion") {
      P.fail("Opacity and Motion cannot be removed.", "UNSUPPORTED");
    }
    qc = P.qeClip(seq, ref).getComponentAt(index);
    if (!qc || String(qc.matchName) !== mn) {
      P.fail("Could not address the effect through the QE DOM (index mismatch).", "FAILED");
    }
    qc.remove();
    if (ref.clip.components.numItems !== n - 1) {
      P.fail("Premiere did not remove the effect.", "FAILED");
    }
  }

  /** Resolve the Lumetri instance a call addresses: {comp, index, lumetri_index, added}. */
  function getLumetri(seq, ref, a, addIfMissing) {
    var li = P.has(a, "lumetri_index") ? Number(a.lumetri_index) : 0;
    var list = lumetris(ref.clip);
    var made;
    requireVideo(ref);
    if (list.length === 0) {
      if (!addIfMissing) {
        P.fail("The clip has no Lumetri Color effect. Use apply_lumetri first.", "NOT_FOUND");
      }
      made = addEffect(seq, ref, LUM_NAME);
      return { comp: made.comp, index: made.index, lumetri_index: 0, added: true };
    }
    if (isNaN(li) || li < 0 || li >= list.length) {
      P.fail("lumetri_index " + a.lumetri_index + " is out of range (the clip has " + list.length + " Lumetri Color effects).", "NOT_FOUND");
    }
    return { comp: list[li].comp, index: list[li].index, lumetri_index: li, added: false };
  }

  // ---- parameters ------------------------------------------------------------------------
  /** Section key of every parameter index of a Lumetri component. */
  function sectionMap(comp) {
    var n = comp.properties.numItems;
    var out = [];
    var cur = "general";
    var i, j, dn;
    for (i = 0; i < n; i++) {
      dn = P.attempt(function () {
        return String(comp.properties[i].displayName);
      }, "");
      for (j = 0; j < SECTIONS.length; j++) {
        if (dn === SECTIONS[j].title) {
          cur = SECTIONS[j].key;
        }
      }
      out.push(cur);
    }
    return out;
  }

  /** Index of the first parameter named `name` inside section `sec`, or -1. */
  function findNamed(comp, secs, sec, name) {
    var i;
    for (i = 0; i < secs.length; i++) {
      if (secs[i] === sec && P.attempt(function () {
        return String(comp.properties[i].displayName);
      }, "") === name) {
        return i;
      }
    }
    return -1;
  }

  /** A string is opaque data when it holds control characters or non-ASCII bytes. */
  function isData(v) {
    return typeof v === "string" && (v === "" ? false : /[^\x20-\x7e]/.test(v));
  }

  function readColor(p) {
    return P.attempt(function () {
      var c = p.getColorValue();
      if (c instanceof Array && c.length >= 4) {
        // getColorValue returns [alpha, red, green, blue]
        return [Math.round(c[1]), Math.round(c[2]), Math.round(c[3]), Math.round(c[0])];
      }
      return null;
    }, null);
  }

  /** {value, value_type}; never throws. */
  function readParam(p) {
    var v, col;
    try {
      v = p.getValue();
    } catch (e) {
      return { value: null, value_type: "unreadable" };
    }
    col = readColor(p);
    if (col) {
      return { value: col, value_type: "color" };
    }
    if (typeof v === "undefined" || v === null) {
      return { value: null, value_type: "unreadable" };
    }
    if (typeof v === "number") {
      return { value: P.r(v), value_type: "number" };
    }
    if (typeof v === "boolean") {
      return { value: v, value_type: "boolean" };
    }
    if (typeof v === "string") {
      if (isData(v)) {
        return { value: null, value_type: "data" };
      }
      return { value: v, value_type: "string" };
    }
    return { value: null, value_type: "data" };
  }

  function isAnimated(p) {
    return P.attempt(function () {
      return !!p.isTimeVarying();
    }, false);
  }

  /** Set a numeric/boolean parameter and report what Premiere holds afterwards. */
  function setNumber(comp, index, key, value) {
    var p = comp.properties[index];
    var before = readParam(p).value;
    var after;
    if (isAnimated(p)) {
      P.fail('"' + p.displayName + '" (param_index ' + index + ") is keyframed; remove its keyframes first (clear_keyframes).", "UNSUPPORTED");
    }
    try {
      p.setValue(value, true);
    } catch (e) {
      P.fail('Premiere rejected the value for "' + p.displayName + '": ' + (e.message || e), "FAILED");
    }
    after = readParam(p).value;
    return {
      control: key,
      param_index: index,
      name: String(p.displayName),
      previous_value: before,
      value: after,
      applied: typeof value === "number" && typeof after === "number" ? Math.abs(after - value) <= 0.001 * Math.max(1, Math.abs(value)) : after === value
    };
  }

  /** Apply the keys of `map` that are present in `a`. */
  function setControls(comp, a, map, order) {
    var secs = sectionMap(comp);
    var out = [];
    var i, key, idx;
    for (i = 0; i < order.length; i++) {
      key = order[i];
      if (!P.has(a, key)) {
        continue;
      }
      idx = findNamed(comp, secs, map[key][0], map[key][1]);
      if (idx < 0) {
        P.fail('Lumetri control "' + map[key][1] + '" was not found in section ' + map[key][0] + ".", "FAILED");
      }
      out.push(setNumber(comp, idx, key, Number(a[key])));
    }
    return out;
  }

  function anyKey(a, order) {
    var i;
    for (i = 0; i < order.length; i++) {
      if (P.has(a, order[i])) {
        return true;
      }
    }
    return false;
  }

  function readControls(comp, secs, map, order) {
    var o = {};
    var i, idx;
    for (i = 0; i < order.length; i++) {
      idx = findNamed(comp, secs, map[order[i]][0], map[order[i]][1]);
      o[order[i]] = idx < 0 ? null : readParam(comp.properties[idx]).value;
    }
    return o;
  }

  function head(seq, ref, L) {
    return {
      sequence_id: String(seq.sequenceID),
      clip_id: String(ref.clip.nodeId),
      clip_name: ref.clip.name,
      lumetri_index: L.lumetri_index,
      effect_index: L.index,
      lumetri_added: !!L.added
    };
  }

  // ---- tools: Lumetri Color ----------------------------------------------------------------
  P.fn.apply_lumetri = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var list, made, o;
    requireVideo(ref);
    list = lumetris(ref.clip);
    if (list.length && !a.always_add) {
      o = head(seq, ref, { comp: list[0].comp, index: list[0].index, lumetri_index: 0, added: false });
    } else {
      made = addEffect(seq, ref, LUM_NAME);
      list = lumetris(ref.clip);
      o = head(seq, ref, { comp: made.comp, index: made.index, lumetri_index: P.indexOf(P.map(list, function (x) {
        return x.index;
      }), made.index), added: true });
    }
    o.lumetri_count = lumetris(ref.clip).length;
    o.parameter_count = ref.clip.components[o.effect_index].properties.numItems;
    return o;
  };

  P.fn.get_lumetri_settings = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var L = getLumetri(seq, ref, a, false);
    var comp = L.comp;
    var secs = sectionMap(comp);
    var o = head(seq, ref, L);
    var i, k, p, rv, groups;
    o.basic = readControls(comp, secs, BASIC, BASIC_ORDER);
    o.creative = readControls(comp, secs, CREATIVE, CREATIVE_ORDER);
    o.vignette = readControls(comp, secs, VIGNETTE, VIGNETTE_ORDER);
    o.look_file = lutSlot(comp, "creative").path;
    o.input_lut_file = lutSlot(comp, "input").path;
    o.parameter_count = comp.properties.numItems;
    if (a.include_all) {
      groups = {};
      for (k = 0; k < SECTIONS.length; k++) {
        groups[SECTIONS[k].key] = [];
      }
      groups.general = [];
      for (i = 0; i < comp.properties.numItems; i++) {
        p = comp.properties[i];
        rv = readParam(p);
        groups[secs[i]].push({ param_index: i, name: String(p.displayName), value: rv.value, value_type: rv.value_type });
      }
      o.sections = groups;
    }
    return o;
  };

  function setSection(a, map, order, what) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var L, o;
    if (!anyKey(a, order)) {
      P.fail("Pass at least one of: " + order.join(", ") + ".", "BAD_ARGS");
    }
    L = getLumetri(seq, ref, a, a.add_if_missing !== false);
    o = head(seq, ref, L);
    o.section = what;
    o.changes = setControls(L.comp, a, map, order);
    o.values = readControls(L.comp, sectionMap(L.comp), map, order);
    return o;
  }

  P.fn.set_lumetri_basic = function (a) {
    return setSection(a, BASIC, BASIC_ORDER, "basic");
  };
  P.fn.set_lumetri_creative = function (a) {
    return setSection(a, CREATIVE, CREATIVE_ORDER, "creative");
  };
  P.fn.set_lumetri_vignette = function (a) {
    return setSection(a, VIGNETTE, VIGNETTE_ORDER, "vignette");
  };

  function parseColor(v) {
    var s;
    if (v instanceof Array) {
      return [Number(v[0]), Number(v[1]), Number(v[2]), v.length > 3 ? Number(v[3]) : 255];
    }
    s = String(v).replace(/^#/, "");
    if (!/^[0-9a-fA-F]{6}$/.test(s)) {
      P.fail('color must be [r, g, b] or "#rrggbb".', "BAD_ARGS");
    }
    return [parseInt(s.substr(0, 2), 16), parseInt(s.substr(2, 2), 16), parseInt(s.substr(4, 2), 16), 255];
  }

  P.fn.set_lumetri_parameter = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var L = getLumetri(seq, ref, a, false);
    var idx = Number(P.need(a, "param_index"));
    var n = L.comp.properties.numItems;
    var p, cur, o, rgba, before;
    if (isNaN(idx) || idx < 0 || idx >= n || Math.floor(idx) !== idx) {
      P.fail("param_index " + a.param_index + " is out of range (Lumetri Color has " + n + " parameters).", "NOT_FOUND");
    }
    p = L.comp.properties[idx];
    cur = readParam(p);
    o = head(seq, ref, L);
    if (P.has(a, "color")) {
      if (cur.value_type !== "color") {
        P.fail('Parameter ' + idx + ' ("' + p.displayName + '") is not a colour; it holds a ' + cur.value_type + ".", "BAD_ARGS");
      }
      rgba = parseColor(a.color);
      before = cur.value;
      p.setColorValue(rgba[3], rgba[0], rgba[1], rgba[2], true);
      o.change = { param_index: idx, name: String(p.displayName), previous_value: before, value: readColor(p) };
      o.change.applied = !!o.change.value && o.change.value[0] === Math.round(rgba[0]) && o.change.value[1] === Math.round(rgba[1]) && o.change.value[2] === Math.round(rgba[2]);
      return o;
    }
    if (!P.has(a, "value")) {
      P.fail("Pass value (number/boolean) or color.", "BAD_ARGS");
    }
    if (cur.value_type === "data" || cur.value_type === "string" || cur.value_type === "unreadable") {
      P.fail('Parameter ' + idx + ' ("' + p.displayName + '") holds ' + cur.value_type + " and cannot be set with this tool.", "UNSUPPORTED");
    }
    if (cur.value_type === "color") {
      P.fail('Parameter ' + idx + ' ("' + p.displayName + '") is a colour: pass color instead of value.', "BAD_ARGS");
    }
    if (typeof a.value !== cur.value_type) {
      P.fail('Parameter ' + idx + ' ("' + p.displayName + '") takes a ' + cur.value_type + ", not a " + typeof a.value + ".", "BAD_ARGS");
    }
    o.change = setNumber(L.comp, idx, null, a.value);
    delete o.change.control;
    return o;
  };

  /** Copy all parameter values of src onto dst (same effect). Returns {copied, failed[]} */
  function copyParams(src, dst, skipEqual) {
    var n = Math.min(src.properties.numItems, dst.properties.numItems);
    var o = { copied: 0, unchanged: 0, failed: [] };
    var i, sp, dp, v, w, col;
    for (i = 0; i < n; i++) {
      sp = src.properties[i];
      dp = dst.properties[i];
      try {
        v = sp.getValue();
        if (typeof v === "undefined") {
          throw new Error("unreadable");
        }
        if (skipEqual) {
          w = dp.getValue();
          if (P.json.stringify(P.plain(v)) === P.json.stringify(P.plain(w)) && !isAnimated(dp)) {
            o.unchanged++;
            continue;
          }
        }
        if (isAnimated(dp)) {
          dp.setTimeVarying(false);
        }
        col = readColor(sp);
        if (col) {
          dp.setColorValue(col[3], col[0], col[1], col[2], true);
        } else {
          dp.setValue(v, true);
        }
        o.copied++;
      } catch (e) {
        o.failed.push({ param_index: i, name: String(sp.displayName), error: String(e.message || e) });
      }
    }
    return o;
  }

  P.fn.reset_lumetri = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var L = getLumetri(seq, ref, a, false);
    var targetIndex = L.index;
    var tmp = addEffect(seq, ref, LUM_NAME);
    var res, o, target;
    // The new instance may have shifted the target's index.
    if (tmp.index <= targetIndex) {
      targetIndex++;
    }
    target = ref.clip.components[targetIndex];
    if (!isLumetri(target)) {
      removeAt(seq, ref, tmp.index);
      P.fail("Could not re-locate the Lumetri effect after adding the reference instance.", "FAILED");
    }
    try {
      res = copyParams(tmp.comp, target, true);
    } finally {
      removeAt(seq, ref, tmp.index);
    }
    L = getLumetri(seq, ref, a, false);
    o = head(seq, ref, L);
    o.parameters_reset = res.copied;
    o.parameters_already_default = res.unchanged;
    o.failed = res.failed;
    o.basic = readControls(L.comp, sectionMap(L.comp), BASIC, BASIC_ORDER);
    return o;
  };

  P.fn.remove_lumetri = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var list, i, removed = 0, L, effects;
    requireVideo(ref);
    list = lumetris(ref.clip);
    if (!list.length) {
      P.fail("The clip has no Lumetri Color effect.", "NOT_FOUND");
    }
    if (a.all) {
      for (i = list.length - 1; i >= 0; i--) {
        removeAt(seq, ref, list[i].index);
        removed++;
      }
    } else {
      L = getLumetri(seq, ref, a, false);
      removeAt(seq, ref, L.index);
      removed = 1;
    }
    effects = [];
    for (i = 0; i < ref.clip.components.numItems; i++) {
      effects.push({ effect_index: i, name: ref.clip.components[i].displayName, match_name: ref.clip.components[i].matchName });
    }
    return { sequence_id: String(seq.sequenceID), clip_id: String(ref.clip.nodeId), removed_count: removed, lumetri_remaining: lumetris(ref.clip).length, effects: effects };
  };

  P.fn.copy_color_grade = function (a) {
    var seq = P.seq(a);
    var srcRef = P.clipRef(seq, { clip_id: a.source_clip_id, track_type: "video", track_index: a.source_track_index, clip_index: a.source_clip_index });
    var srcL = getLumetri(seq, srcRef, { lumetri_index: a.source_lumetri_index }, false);
    var srcId = String(srcRef.clip.nodeId);
    var results = P.map(P.need(a, "targets"), function (tgt) {
      var ref, L, res, o;
      try {
        ref = P.clipRef(seq, tgt);
        if (String(ref.clip.nodeId) === srcId) {
          return { clip_id: srcId, ok: false, error: "target is the source clip" };
        }
        L = getLumetri(seq, ref, {}, true);
        // Re-resolve the source: adding an effect to another clip never moves it, but be safe.
        srcL = getLumetri(seq, P.clipRef(seq, { clip_id: srcId }), { lumetri_index: a.source_lumetri_index }, false);
        res = copyParams(srcL.comp, L.comp, false);
        o = head(seq, ref, L);
        o.ok = res.failed.length === 0;
        o.parameters_copied = res.copied;
        o.failed = res.failed;
        o.basic = readControls(L.comp, sectionMap(L.comp), BASIC, BASIC_ORDER);
        return o;
      } catch (e) {
        return { clip_id: tgt.clip_id || null, ok: false, error: String(e.message || e), code: e.pmcpCode || "FAILED" };
      }
    });
    return {
      sequence_id: String(seq.sequenceID),
      source_clip_id: srcId,
      source_basic: readControls(srcL.comp, sectionMap(srcL.comp), BASIC, BASIC_ORDER),
      succeeded: P.filter(results, function (r) {
        return r.ok;
      }).length,
      results: results
    };
  };

  P.fn.grade_clips = function (a) {
    var seq = P.seq(a);
    var refs = [];
    var results;
    if (!anyKey(a, BASIC_ORDER)) {
      P.fail("Pass at least one of: " + BASIC_ORDER.join(", ") + ".", "BAD_ARGS");
    }
    if (P.has(a, "clips")) {
      P.each(a.clips, function (c) {
        refs.push({ arg: c });
      });
    } else if (P.has(a, "track_index")) {
      P.track(seq, "video", a.track_index);
      P.eachClip(seq, function (c, tt, ti) {
        if (ti === Number(a.track_index)) {
          refs.push({ arg: { clip_id: String(c.nodeId) } });
        }
      }, "video");
    } else {
      P.fail("Pass clips or track_index.", "BAD_ARGS");
    }
    results = P.map(refs, function (r) {
      var ref, L, o;
      try {
        ref = P.clipRef(seq, r.arg);
        L = getLumetri(seq, ref, {}, true);
        o = head(seq, ref, L);
        o.changes = setControls(L.comp, a, BASIC, BASIC_ORDER);
        o.values = readControls(L.comp, sectionMap(L.comp), BASIC, BASIC_ORDER);
        o.ok = true;
        return o;
      } catch (e) {
        return { clip_id: r.arg.clip_id || null, ok: false, error: String(e.message || e), code: e.pmcpCode || "FAILED" };
      }
    });
    return {
      sequence_id: String(seq.sequenceID),
      clip_count: results.length,
      succeeded: P.filter(results, function (r) {
        return r.ok;
      }).length,
      results: results
    };
  };

  // ---- looks and LUTs ------------------------------------------------------------------------
  /**
   * LUT file of a slot: the first readable, non-empty string parameter of the section
   * ("input" = Basic Correction Input LUT, "creative" = Creative Look). Unset slots hold opaque data.
   */
  function lutSlot(comp, slot) {
    var secs = sectionMap(comp);
    var want = slot === "input" ? "basic" : "creative";
    var i, rv;
    for (i = 0; i < secs.length; i++) {
      if (secs[i] !== want) {
        continue;
      }
      rv = readParam(comp.properties[i]);
      if (rv.value_type === "string" && rv.value !== "" && /[\\\/]/.test(rv.value)) {
        return { path: rv.value, param_index: i };
      }
    }
    return { path: null, param_index: null };
  }

  function lookNames() {
    var l = P.project().getAllLumetriPresetsList();
    var out = [];
    var i;
    for (i = 0; l && i < l.length; i++) {
      out.push(String(l[i]));
    }
    return out;
  }

  function selectedIds(seq) {
    var sel = P.attempt(function () {
      return seq.getSelection();
    }, null);
    var out = [];
    var i;
    for (i = 0; sel && i < sel.length; i++) {
      out.push(String(sel[i].nodeId));
    }
    return out;
  }

  function setSelection(seq, ids) {
    P.eachClip(seq, function (c) {
      var want = P.indexOf(ids, String(c.nodeId)) >= 0;
      P.attempt(function () {
        if (!!c.isSelected() !== want) {
          c.setSelected(want, true);
        }
        return true;
      }, false);
    });
  }

  P.fn.apply_lumetri_look = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var want = P.lower(P.trim(P.need(a, "look_name")));
    var names = lookNames();
    var name = null;
    var near, keep, before, after, qi, i, newIndex, list, removed, o, L, newId, target;
    requireVideo(ref);
    for (i = 0; i < names.length; i++) {
      if (P.lower(P.trim(names[i])) === want) {
        name = names[i];
        break;
      }
    }
    if (name === null) {
      near = P.filter(names, function (n) {
        return P.lower(n).indexOf(want) >= 0;
      });
      P.fail('No Lumetri look named "' + a.look_name + '".' + (near.length ? " Similar: " + near.slice(0, 8).join(", ") + "." : " See list_lumetri_looks."), "NOT_FOUND");
    }
    P.activate(seq);
    keep = selectedIds(seq);
    qi = P.qeClip(seq, ref);
    before = qeIds(qi);
    // applyLumetriPreset acts on the selected clips of the active sequence.
    setSelection(seq, [String(ref.clip.nodeId)]);
    try {
      app.project.applyLumetriPreset(name);
    } finally {
      setSelection(seq, keep);
    }
    after = qeIds(P.qeClip(seq, ref));
    newIndex = -1;
    for (i = 0; i < after.length; i++) {
      if (P.indexOf(before, after[i]) < 0) {
        newIndex = i;
        break;
      }
    }
    if (newIndex < 0 || !isLumetri(ref.clip.components[newIndex])) {
      P.fail('Premiere did not apply the look "' + name + '" to the clip.', "FAILED");
    }
    newId = after[newIndex];
    removed = 0;
    if (a.replace_existing) {
      list = lumetris(ref.clip);
      for (i = list.length - 1; i >= 0; i--) {
        if (String(P.qeClip(seq, ref).getComponentAt(list[i].index).id) !== newId) {
          removeAt(seq, ref, list[i].index);
          removed++;
        }
      }
    }
    // Locate the new instance again (removals shift indices).
    list = lumetris(ref.clip);
    after = qeIds(P.qeClip(seq, ref));
    target = null;
    for (i = 0; i < list.length; i++) {
      if (after[list[i].index] === newId) {
        target = { comp: list[i].comp, index: list[i].index, lumetri_index: i, added: true };
      }
    }
    if (!target) {
      P.fail("The look was applied but its Lumetri Color effect could not be located.", "FAILED");
    }
    L = target;
    o = head(seq, ref, L);
    o.look = name;
    o.lumetri_count = list.length;
    o.replaced_count = removed;
    o.look_file = lutSlot(L.comp, "creative").path;
    o.input_lut_file = lutSlot(L.comp, "input").path;
    o.creative = readControls(L.comp, sectionMap(L.comp), CREATIVE, CREATIVE_ORDER);
    o.basic = readControls(L.comp, sectionMap(L.comp), BASIC, BASIC_ORDER);
    return o;
  };

  P.fn.list_lumetri_looks = function (a) {
    var l = P.project().getAllLumetriPresetsList();
    var names = [];
    var want = P.has(a, "filter") ? P.lower(P.trim(a.filter)) : "";
    var limit = P.has(a, "limit") ? Number(a.limit) : 400;
    var i, s, total = 0;
    for (i = 0; l && i < l.length; i++) {
      s = String(l[i]);
      if (want && P.lower(s).indexOf(want) < 0) {
        continue;
      }
      total++;
      if (names.length < limit) {
        names.push(s);
      }
    }
    return { total_installed: l ? l.length : 0, count: total, returned: names.length, looks: names };
  };

  // ---- colour effect conveniences --------------------------------------------------------------
  function convenience(a, effectName, keys) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var made = addEffect(seq, ref, effectName);
    var comp = made.comp;
    var o = { sequence_id: String(seq.sequenceID), clip_id: String(ref.clip.nodeId), effect_index: made.index, effect: String(comp.displayName), match_name: String(comp.matchName), changes: [], values: {} };
    var i, j, idx;
    for (i = 0; i < keys.length; i++) {
      idx = -1;
      for (j = 0; j < comp.properties.numItems; j++) {
        if (String(comp.properties[j].displayName) === keys[i][1]) {
          idx = j;
          break;
        }
      }
      if (idx < 0) {
        P.fail('"' + effectName + '" has no parameter "' + keys[i][1] + '".', "FAILED");
      }
      if (P.has(a, keys[i][0])) {
        o.changes.push(setNumber(comp, idx, keys[i][0], Number(a[keys[i][0]])));
      }
      o.values[keys[i][0]] = readParam(comp.properties[idx]).value;
    }
    return o;
  }

  P.fn.apply_brightness_contrast = function (a) {
    return convenience(a, "Brightness & Contrast", [["brightness", "Brightness"], ["contrast", "Contrast"]]);
  };
  P.fn.apply_procamp = function (a) {
    return convenience(a, "ProcAmp", [["brightness", "Brightness"], ["contrast", "Contrast"], ["hue", "Hue"], ["saturation", "Saturation"]]);
  };

  // ---- colour management -----------------------------------------------------------------------
  function csName(cs) {
    return P.attempt(function () {
      return cs && !cs.empty ? String(cs.name) : null;
    }, null);
  }
  function describeCS(cs) {
    if (!cs) {
      return null;
    }
    return P.attempt(function () {
      if (cs.empty) {
        return null;
      }
      return { name: String(cs.name), scene_referred: !!cs.isSceneReferred, primaries: cs.primaries, transfer_characteristic: cs.transferCharacteristic, matrix_equation: cs.matrixEquation };
    }, null);
  }

  function seqColor(seq) {
    var s = seq.getSettings();
    var l = s.workingColorSpaceList;
    var names = [];
    var i;
    for (i = 0; l && i < l.length; i++) {
      if (P.indexOf(names, String(l[i].name)) < 0) {
        names.push(String(l[i].name));
      }
    }
    return {
      sequence_id: String(seq.sequenceID),
      sequence_name: seq.name,
      working_color_space: csName(s.workingColorSpace),
      working_color_space_detail: describeCS(s.workingColorSpace),
      available_working_color_spaces: names,
      auto_tone_map: !!s.autoToneMapEnabled,
      auto_input_gamut_compression: !!s.autoInputGamutCompressionEnabled,
      composite_linear_color: !!s.compositeLinearColor,
      maximum_bit_depth: !!s.maximumBitDepth
    };
  }

  P.fn.get_sequence_color_settings = function (a) {
    return seqColor(P.seq(a));
  };

  var SEQ_FLAGS = [
    ["auto_tone_map", "autoToneMapEnabled"],
    ["auto_input_gamut_compression", "autoInputGamutCompressionEnabled"],
    ["composite_linear_color", "compositeLinearColor"],
    ["maximum_bit_depth", "maximumBitDepth"]
  ];

  P.fn.set_sequence_color_settings = function (a) {
    var seq = P.seq(a);
    var before = seqColor(seq);
    var s = seq.getSettings();
    var changed = [];
    var i, o, mismatch, l, want, pick;
    if (P.has(a, "working_color_space")) {
      l = s.workingColorSpaceList;
      want = P.lower(P.trim(a.working_color_space));
      pick = null;
      for (i = 0; l && i < l.length; i++) {
        if (P.lower(l[i].name) === want) {
          pick = l[i];
          break;
        }
      }
      if (!pick) {
        P.fail('"' + a.working_color_space + '" is not a working colour space of this sequence. Choices: ' + before.available_working_color_spaces.join(", "), "BAD_ARGS");
      }
      s.workingColorSpace = pick;
      changed.push("working_color_space");
    }
    for (i = 0; i < SEQ_FLAGS.length; i++) {
      if (P.has(a, SEQ_FLAGS[i][0])) {
        s[SEQ_FLAGS[i][1]] = !!a[SEQ_FLAGS[i][0]];
        changed.push(SEQ_FLAGS[i][0]);
      }
    }
    if (!changed.length) {
      P.fail("Pass at least one of: " + P.map(SEQ_FLAGS, function (f) {
        return f[0];
      }).join(", ") + ".", "BAD_ARGS");
    }
    if (!seq.setSettings(s)) {
      P.fail("Premiere rejected the new sequence settings.", "FAILED");
    }
    o = seqColor(seq);
    mismatch = P.filter(changed, function (k) {
      if (k === "working_color_space") {
        return P.lower(String(o[k])) !== P.lower(P.trim(a[k]));
      }
      return o[k] !== !!a[k];
    });
    if (mismatch.length) {
      P.fail("Premiere did not apply: " + mismatch.join(", "), "FAILED");
    }
    o.changed = changed;
    o.previous = {};
    for (i = 0; i < changed.length; i++) {
      o.previous[changed[i]] = before[changed[i]];
    }
    return o;
  };

  // ---- project colour settings ---------------------------------------------------------------------
  function projColor() {
    var proj = P.project();
    return {
      lut_interpolation_method: P.attempt(function () {
        return proj.getLUTInterpolationMethod();
      }, null),
      supported_lut_interpolation_methods: P.plain(P.attempt(function () {
        return proj.getSupportedLUTInterpolationMethods();
      }, [])),
      graphics_white_luminance: P.attempt(function () {
        return proj.getGraphicsWhiteLuminance();
      }, null),
      supported_graphics_white_luminances: P.plain(P.attempt(function () {
        return proj.getSupportedGraphicsWhiteLuminances();
      }, []))
    };
  }

  P.fn.get_project_color_settings = function () {
    return projColor();
  };

  P.fn.set_project_color_settings = function (a) {
    var proj = P.project();
    var before = projColor();
    var o;
    if (!P.has(a, "lut_interpolation_method") && !P.has(a, "graphics_white_luminance")) {
      P.fail("Pass lut_interpolation_method and/or graphics_white_luminance.", "BAD_ARGS");
    }
    if (P.has(a, "lut_interpolation_method")) {
      if (P.indexOf(before.supported_lut_interpolation_methods, Number(a.lut_interpolation_method)) < 0) {
        P.fail("lut_interpolation_method must be one of " + before.supported_lut_interpolation_methods.join(", ") + ".", "BAD_ARGS");
      }
      proj.setLUTInterpolationMethod(Number(a.lut_interpolation_method));
    }
    if (P.has(a, "graphics_white_luminance")) {
      if (P.indexOf(before.supported_graphics_white_luminances, Number(a.graphics_white_luminance)) < 0) {
        P.fail("graphics_white_luminance must be one of " + before.supported_graphics_white_luminances.join(", ") + " (nits).", "BAD_ARGS");
      }
      proj.setGraphicsWhiteLuminance(Number(a.graphics_white_luminance));
    }
    o = projColor();
    if (P.has(a, "lut_interpolation_method") && o.lut_interpolation_method !== Number(a.lut_interpolation_method)) {
      P.fail("Premiere did not change the LUT interpolation method.", "FAILED");
    }
    if (P.has(a, "graphics_white_luminance") && o.graphics_white_luminance !== Number(a.graphics_white_luminance)) {
      P.fail("Premiere did not change the graphics white luminance.", "FAILED");
    }
    o.previous = { lut_interpolation_method: before.lut_interpolation_method, graphics_white_luminance: before.graphics_white_luminance };
    return o;
  };

  // ---- media colour space ------------------------------------------------------------------------
  function mediaItem(a) {
    var seq, ref;
    if (P.has(a, "item_id") || P.has(a, "item_path") || P.has(a, "item_name")) {
      return { item: P.item(a), clip_id: null };
    }
    if (P.has(a, "clip_id") || P.has(a, "clip_index")) {
      seq = P.seq(a);
      ref = P.clipRef(seq, a);
      if (!ref.clip.projectItem) {
        P.fail("The clip has no project item.", "FAILED");
      }
      return { item: ref.clip.projectItem, clip_id: String(ref.clip.nodeId) };
    }
    P.fail("Pass item_id / item_path / item_name, or a clip (clip_id or track_type + track_index + clip_index).", "BAD_ARGS");
  }

  function overrideChoices(it) {
    var l = P.attempt(function () {
      return it.getOverrideColorSpaceList;
    }, null);
    var out = [];
    var i;
    for (i = 0; l && i < l.length; i++) {
      out.push(l[i]);
    }
    return out;
  }

  function mediaColor(m, withChoices) {
    var it = m.item;
    var o = {
      item_id: String(it.nodeId),
      item_name: it.name,
      clip_id: m.clip_id,
      color_space: csName(P.attempt(function () {
        return it.getColorSpace();
      }, null)),
      original_color_space: csName(P.attempt(function () {
        return it.getOriginalColorSpace();
      }, null)),
      override_color_space: csName(P.attempt(function () {
        return it.getOverrideColorSpace();
      }, null)),
      color_managed: P.attempt(function () {
        return !!it.isColorManagedMedia();
      }, null)
    };
    o.color_space_detail = describeCS(P.attempt(function () {
      return it.getColorSpace();
    }, null));
    if (withChoices) {
      o.override_choices = P.map(overrideChoices(it), function (c) {
        return String(c.name);
      });
    }
    return o;
  }

  P.fn.get_clip_media_color_space = function (a) {
    var m = mediaItem(a);
    if (P.itemKind(m.item) === "bin" || P.itemKind(m.item) === "root") {
      P.fail('"' + m.item.name + '" is a bin, not media.', "BAD_ARGS");
    }
    return mediaColor(m, a.include_choices !== false);
  };

  P.fn.set_clip_media_color_space_override = function (a) {
    var m = mediaItem(a);
    var it = m.item;
    var before = mediaColor(m, false);
    var choices = overrideChoices(it);
    var want, pick, i, o;
    if (P.itemKind(it) === "bin" || P.itemKind(it) === "root") {
      P.fail('"' + it.name + '" is a bin, not media.', "BAD_ARGS");
    }
    if (a.clear) {
      // setOverrideColorSpace refuses an empty ColorSpace in this build; re-applying the item's
      // own footage interpretation removes the override (verified live on 26.5.2).
      if (!it.setFootageInterpretation(it.getFootageInterpretation())) {
        P.fail("Premiere refused to re-apply the footage interpretation.", "FAILED");
      }
      o = mediaColor(m, false);
      if (o.override_color_space !== null) {
        P.fail("The override is still set (" + o.override_color_space + ").", "FAILED");
      }
      o.previous_color_space = before.color_space;
      o.previous_override = before.override_color_space;
      o.cleared = true;
      return o;
    } else {
      want = P.lower(P.trim(P.need(a, "color_space")));
      for (i = 0; i < choices.length; i++) {
        if (P.lower(choices[i].name) === want) {
          pick = choices[i];
          break;
        }
      }
      if (!pick) {
        P.fail('"' + a.color_space + '" is not a valid override for this media. Choices: ' + P.map(choices, function (c) {
          return String(c.name);
        }).join(", "), "BAD_ARGS");
      }
      if (P.attempt(function () {
        return it.isValidOverrideColorSpace(pick);
      }, true) === false) {
        P.fail('"' + pick.name + '" is not valid for this media.', "BAD_ARGS");
      }
    }
    if (!it.setOverrideColorSpace(pick)) {
      P.fail("Premiere refused the colour space override.", "FAILED");
    }
    o = mediaColor(m, false);
    if (o.color_space !== String(pick.name)) {
      P.fail("The override did not take effect (colour space is " + o.color_space + ").", "FAILED");
    }
    o.previous_color_space = before.color_space;
    o.previous_override = before.override_color_space;
    o.cleared = false;
    return o;
  };
})();
