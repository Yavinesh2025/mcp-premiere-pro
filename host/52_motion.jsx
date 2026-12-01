/*
 * mcp-premiere-pro host library - group "motion": the intrinsic Motion and Opacity components of
 * video clips in friendly units (pixels, percent, degrees), fades and simple transform animation.
 *
 * Facts used here (verified live on Premiere Pro 26.5.2):
 *   - Motion ("AE.ADBE Motion") params: Position, Scale, Scale Width, Uniform Scale, Rotation,
 *     Anchor Point, Anti-flicker Filter, Crop Left, Crop Top, Crop Right, Crop Bottom.
 *   - Position is normalised to the SEQUENCE frame; Anchor Point is normalised to the clip's
 *     SOURCE frame.
 *   - Keyframe times are clip source time: src = inPoint + (sequenceTime - start).
 */
(function () {
  var P = $._pmcp;

  var MOTION = "ae.adbe motion";
  var OPACITY = "ae.adbe opacity";

  // [display name, fallback index] of each parameter.
  var MP = {
    position: ["Position", 0],
    scale: ["Scale", 1],
    scale_width: ["Scale Width", 2],
    uniform: ["Uniform Scale", 3],
    rotation: ["Rotation", 4],
    anchor: ["Anchor Point", 5],
    flicker: ["Anti-flicker Filter", 6],
    crop_left: ["Crop Left", 7],
    crop_top: ["Crop Top", 8],
    crop_right: ["Crop Right", 9],
    crop_bottom: ["Crop Bottom", 10]
  };
  var OP = {
    opacity: ["Opacity", 0],
    blend: ["Blend Mode", 1]
  };

  // setInterpolationTypeAtKey codes (Premiere's per-key meaning; see easeCodes for the mapping).
  var KI = { linear: 0, ease_in: 1, ease_out: 2, ease_in_out: 3, hold: 4, bezier: 5 };

  // Opacity > Blend Mode values: the FIRST "Blend Mode" parameter (properties[1]); the second one
  // (properties[2]) has no visible effect. Values verified live by rendering a teal still over an
  // orange one (and the reverse) and matching the pixel against each mode's formula. The order is
  // alphabetical, with subtract and divide appended; values above 26 are not valid modes.
  var BLEND = [
    ["color", 0],
    ["color burn", 1],
    ["color dodge", 2],
    ["darken", 3],
    ["darker color", 4],
    ["difference", 5],
    ["dissolve", 6],
    ["exclusion", 7],
    ["hard light", 8],
    ["hard mix", 9],
    ["hue", 10],
    ["lighten", 11],
    ["lighter color", 12],
    ["linear burn", 13],
    ["linear dodge (add)", 14],
    ["linear light", 15],
    ["luminosity", 16],
    ["multiply", 17],
    ["normal", 18],
    ["overlay", 19],
    ["pin light", 20],
    ["saturation", 21],
    ["screen", 22],
    ["soft light", 23],
    ["vivid light", 24],
    ["subtract", 25],
    ["divide", 26]
  ];
  var BLEND_ALIASES = {
    add: "linear dodge (add)",
    "linear dodge": "linear dodge (add)",
    "linear dodge add": "linear dodge (add)",
    colour: "color",
    "colour burn": "color burn",
    "colour dodge": "color dodge",
    "darker colour": "darker color",
    "lighter colour": "lighter color"
  };

  var EPS = 0.0005;

  // ---- small helpers ---------------------------------------------------------------------
  function num(v, name) {
    var n = Number(v);
    if (isNaN(n)) {
      P.fail(name + " must be a number.", "BAD_ARGS");
    }
    return n;
  }

  function pair(v, name) {
    if (!(v instanceof Array) || v.length !== 2) {
      P.fail(name + " must be [x, y].", "BAD_ARGS");
    }
    return [num(v[0], name + "[0]"), num(v[1], name + "[1]")];
  }

  function r4(n) {
    return Math.round(Number(n) * 10000) / 10000;
  }

  function unitsOf(a) {
    var u = P.has(a, "units") ? P.lower(a.units) : "pixels";
    if (u === "normalised") {
      u = "normalized";
    }
    if (u !== "pixels" && u !== "normalized") {
      P.fail('units must be "pixels" or "normalized".', "BAD_ARGS");
    }
    return u;
  }

  function normName(s) {
    return P.trim(P.lower(s).replace(/[_\-]+/g, " ").replace(/\s+/g, " "));
  }

  // ---- components / parameters -----------------------------------------------------------
  function findComp(clip, matchName) {
    var i, c;
    for (i = 0; i < clip.components.numItems; i++) {
      c = clip.components[i];
      if (P.lower(P.attempt(function () {
        return c.matchName;
      }, "")) === matchName) {
        return c;
      }
    }
    return null;
  }

  function param(comp, spec) {
    var n = comp.properties.numItems;
    var want = P.lower(spec[0]);
    var i;
    for (i = 0; i < n; i++) {
      if (P.lower(P.trim(comp.properties[i].displayName)) === want) {
        return comp.properties[i];
      }
    }
    if (spec[1] < n) {
      return comp.properties[spec[1]];
    }
    P.fail(comp.displayName + " has no parameter " + spec[0], "UNSUPPORTED");
  }

  function isTV(p) {
    return P.attempt(function () {
      return !!p.isTimeVarying();
    }, false);
  }

  /** Set a static value; keyframes of that parameter are removed first. */
  function setStatic(p, v) {
    if (isTV(p)) {
      p.setTimeVarying(false);
      if (isTV(p)) {
        P.fail('Premiere would not remove the keyframes of "' + p.displayName + '".', "FAILED");
      }
    }
    p.setValue(v, true);
  }

  // ---- clip context ------------------------------------------------------------------------
  /** Resolve a video clip and its components. Rejects audio clips. */
  function ctxFromRef(seq, ref) {
    var clip = ref.clip;
    var motion, opacity;
    if (ref.track_type !== "video" || String(clip.mediaType) !== "Video") {
      P.fail('"' + clip.name + '" is an audio clip. Motion and opacity tools work on video clips only (use the audio tools for volume and pan).', "BAD_ARGS");
    }
    motion = findComp(clip, MOTION);
    opacity = findComp(clip, OPACITY);
    if (!motion) {
      P.fail('"' + clip.name + '" has no Motion component (graphics and text clips use their own transform). Use the effects tools for it.', "UNSUPPORTED");
    }
    return { seq: seq, ref: ref, clip: clip, motion: motion, opacity: opacity, W: Number(seq.frameSizeHorizontal), H: Number(seq.frameSizeVertical) };
  }

  function ctx(a) {
    var seq = P.seq(a);
    return ctxFromRef(seq, P.clipRef(seq, a));
  }

  function mp(c, key) {
    return param(c.motion, MP[key]);
  }

  function op(c, key) {
    if (!c.opacity) {
      P.fail('"' + c.clip.name + '" has no Opacity component.', "UNSUPPORTED");
    }
    return param(c.opacity, OP[key]);
  }

  // ---- source frame size -----------------------------------------------------------------
  function sizeFromText(s) {
    var m = String(s).match(/(\d+)\s*x\s*(\d+)(?:\s*\(([\d.]+)\))?/);
    if (!m) {
      return null;
    }
    return { width: Number(m[1]), height: Number(m[2]), pixel_aspect: m[3] ? Number(m[3]) : 1 };
  }

  /** {width, height, pixel_aspect, source} of the clip's media, or null when unknown. */
  function sourceSize(c) {
    var it, s, cols, md, m, all, i;
    if (c.src !== undefined) {
      return c.src;
    }
    c.src = null;
    it = P.attempt(function () {
      return c.clip.projectItem;
    }, null);
    if (!it) {
      return null;
    }
    if (P.attempt(function () {
      return it.isSequence();
    }, false)) {
      all = P.sequences();
      for (i = 0; i < all.length; i++) {
        if (P.attempt(function () {
          return String(all[i].projectItem.nodeId);
        }, "") === String(it.nodeId)) {
          c.src = { width: Number(all[i].frameSizeHorizontal), height: Number(all[i].frameSizeVertical), pixel_aspect: 1, source: "nested sequence" };
          return c.src;
        }
      }
    }
    cols = P.attempt(function () {
      return String(it.getProjectColumnsMetadata());
    }, "");
    m = cols.match(/"Video Info"[^}]*?"ColumnValue"\s*:\s*"([^"]*)"/);
    if (!m) {
      m = cols.match(/"ColumnValue"\s*:\s*"([^"]*)"[^}]*?"Video Info"/);
    }
    if (m) {
      s = sizeFromText(m[1]);
    }
    if (!s) {
      md = P.attempt(function () {
        return String(it.getProjectMetadata());
      }, "");
      m = md.match(/VideoInfo>([^<]*)</);
      if (m) {
        s = sizeFromText(m[1]);
      }
    }
    if (s) {
      s.source = "project metadata";
      c.src = s;
    }
    return c.src;
  }

  function needSource(c) {
    var s = sourceSize(c);
    if (!s) {
      P.fail('Premiere does not report the frame size of "' + c.clip.name + '", so pixel maths is not possible. Use units="normalized".', "UNSUPPORTED");
    }
    return s;
  }

  // ---- unit conversion -------------------------------------------------------------------
  function posToNorm(c, xy, u) {
    if (u === "normalized") {
      return [xy[0], xy[1]];
    }
    return [xy[0] / c.W, xy[1] / c.H];
  }

  function anchorToNorm(c, xy, u) {
    var s;
    if (u === "normalized") {
      return [xy[0], xy[1]];
    }
    s = needSource(c);
    return [xy[0] / s.width, xy[1] / s.height];
  }

  function pointOut(n, w, h) {
    if (!(n instanceof Array) || n.length < 2) {
      return null;
    }
    return { x: w ? r4(n[0] * w) : null, y: h ? r4(n[1] * h) : null, x_norm: r4(n[0]), y_norm: r4(n[1]) };
  }

  // ---- time --------------------------------------------------------------------------------
  function clipStart(c) {
    return P.ticksToSec(c.clip.start.ticks);
  }
  function clipEnd(c) {
    return P.ticksToSec(c.clip.end.ticks);
  }
  function clipIn(c) {
    return P.ticksToSec(c.clip.inPoint.ticks);
  }
  /** Offset from the clip start (seconds) -> clip source time used by keyframes. */
  function offToSrc(c, off) {
    return clipIn(c) + off;
  }
  function srcToSeq(c, src) {
    return clipStart(c) + (src - clipIn(c));
  }

  function keyList(p) {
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

  function keySec(k) {
    if (typeof k === "number") {
      return k;
    }
    return P.ticksToSec(k.ticks);
  }

  /** Remove keys whose source time lies in [s0, s1] (all keys when s0 is null). */
  function removeKeysIn(p, s0, s1) {
    var ks = keyList(p);
    var i, s;
    for (i = ks.length - 1; i >= 0; i--) {
      s = keySec(ks[i]);
      if (s0 === null || (s >= s0 - EPS && s <= s1 + EPS)) {
        p.removeKey(ks[i]);
      }
    }
  }

  function nearestKey(p, src, tol) {
    var ks = keyList(p);
    var best = null;
    var bd = tol;
    var i, d;
    for (i = 0; i < ks.length; i++) {
      d = Math.abs(keySec(ks[i]) - src);
      if (d <= bd) {
        bd = d;
        best = ks[i];
      }
    }
    return best;
  }

  /** Add a key at source time src with value v and interpolation code; returns the key Time. */
  function putKey(c, p, src, v, code) {
    var tol = P.ticksToSec(P.frameTicks(c.seq)) / 2;
    var key;
    p.addKey(P.t(src));
    key = nearestKey(p, src, tol);
    if (key === null) {
      P.fail("Premiere did not create a keyframe at " + P.r(src) + " s (clip source time) on " + p.displayName + ".", "FAILED");
    }
    p.setValueAtKey(key, v, true);
    if (code !== null) {
      p.setInterpolationTypeAtKey(key, code, true);
    }
    return key;
  }

  function ensureTV(p) {
    if (!isTV(p)) {
      p.setTimeVarying(true);
      if (!isTV(p)) {
        P.fail('Premiere would not enable animation on "' + p.displayName + '".', "FAILED");
      }
      // Turning the stopwatch on may create a key at the playhead; start from a clean slate.
      removeKeysIn(p, null, null);
    }
  }

  // ---- reading -----------------------------------------------------------------------------
  function val(p, src) {
    if (typeof src === "number" && isTV(p)) {
      return p.getValueAtTime(P.t(src));
    }
    return p.getValue();
  }

  function blendName(v) {
    var i;
    for (i = 0; i < BLEND.length; i++) {
      if (BLEND[i][1] === Number(v)) {
        return BLEND[i][0];
      }
    }
    return "unknown (" + v + ")";
  }

  function scaleToFrame(c) {
    return P.attempt(function () {
      return !!P.qeClip(c.seq, c.ref).scaleToFrameSize;
    }, false);
  }

  /** Raw transform values at an optional source time. */
  function raw(c, src) {
    var o = {
      position: val(mp(c, "position"), src),
      scale: Number(val(mp(c, "scale"), src)),
      scale_width: Number(val(mp(c, "scale_width"), src)),
      uniform: !!val(mp(c, "uniform"), src),
      rotation: Number(val(mp(c, "rotation"), src)),
      anchor: val(mp(c, "anchor"), src),
      flicker: Number(val(mp(c, "flicker"), src)),
      crop_left: Number(val(mp(c, "crop_left"), src)),
      crop_top: Number(val(mp(c, "crop_top"), src)),
      crop_right: Number(val(mp(c, "crop_right"), src)),
      crop_bottom: Number(val(mp(c, "crop_bottom"), src))
    };
    if (c.opacity) {
      o.opacity = Number(val(op(c, "opacity"), src));
      o.blend = P.attempt(function () {
        return Number(op(c, "blend").getValue());
      }, null);
    }
    return o;
  }

  /** Axis-aligned bounding box of the visible (cropped, scaled, rotated) picture, sequence pixels. */
  function bounds(c, rw) {
    var s = sourceSize(c);
    var sw, sh, par, sx, sy, ax, ay, px, py, th, cs, sn, xs, ys, i, j, dx, dy, X, Y, minX, minY, maxX, maxY;
    if (!s) {
      return null;
    }
    sw = s.width;
    sh = s.height;
    par = s.pixel_aspect || 1;
    if (scaleToFrame(c)) {
      // "Scale to Frame Size" rasterises the source at the fitted size; Scale 100 then means fitted.
      i = Math.min(c.W / (sw * par), c.H / sh);
      sw = sw * i;
      sh = sh * i;
    }
    sy = rw.scale / 100;
    sx = (rw.uniform ? rw.scale : rw.scale_width) / 100;
    ax = rw.anchor[0] * sw;
    ay = rw.anchor[1] * sh;
    px = rw.position[0] * c.W;
    py = rw.position[1] * c.H;
    th = (rw.rotation * Math.PI) / 180;
    cs = Math.cos(th);
    sn = Math.sin(th);
    xs = [(sw * rw.crop_left) / 100, sw * (1 - rw.crop_right / 100)];
    ys = [(sh * rw.crop_top) / 100, sh * (1 - rw.crop_bottom / 100)];
    minX = Infinity;
    minY = Infinity;
    maxX = -Infinity;
    maxY = -Infinity;
    for (i = 0; i < 2; i++) {
      for (j = 0; j < 2; j++) {
        dx = (xs[i] - ax) * sx * par;
        dy = (ys[j] - ay) * sy;
        X = px + dx * cs - dy * sn;
        Y = py + dx * sn + dy * cs;
        minX = Math.min(minX, X);
        maxX = Math.max(maxX, X);
        minY = Math.min(minY, Y);
        maxY = Math.max(maxY, Y);
      }
    }
    return { left: r4(minX), top: r4(minY), right: r4(maxX), bottom: r4(maxY), width: r4(maxX - minX), height: r4(maxY - minY) };
  }

  function keyed(c, key, isOp) {
    return isTV(isOp ? op(c, key) : mp(c, key));
  }

  function describe(c, seqTime) {
    var src = typeof seqTime === "number" ? offToSrc(c, seqTime - clipStart(c)) : undefined;
    var rw = raw(c, src);
    var s = sourceSize(c);
    var out = {
      clip: P.describeRef(c.ref),
      sequence_frame: { width: c.W, height: c.H },
      source_frame: s ? { width: s.width, height: s.height, pixel_aspect: s.pixel_aspect } : null,
      time: typeof seqTime === "number" ? P.r(seqTime) : null,
      position: pointOut(rw.position, c.W, c.H),
      scale: r4(rw.scale),
      uniform_scale: rw.uniform,
      scale_width: r4(rw.uniform ? rw.scale : rw.scale_width),
      scale_height: r4(rw.scale),
      rotation: r4(rw.rotation),
      anchor_point: pointOut(rw.anchor, s ? s.width : null, s ? s.height : null),
      anti_flicker: r4(rw.flicker),
      crop: { left: r4(rw.crop_left), top: r4(rw.crop_top), right: r4(rw.crop_right), bottom: r4(rw.crop_bottom) },
      opacity: c.opacity ? r4(rw.opacity) : null,
      blend_mode: c.opacity && rw.blend !== null ? blendName(rw.blend) : null,
      keyframed: {
        position: keyed(c, "position"),
        scale: keyed(c, "scale"),
        scale_width: keyed(c, "scale_width"),
        rotation: keyed(c, "rotation"),
        anchor_point: keyed(c, "anchor"),
        anti_flicker: keyed(c, "flicker"),
        crop_left: keyed(c, "crop_left"),
        crop_top: keyed(c, "crop_top"),
        crop_right: keyed(c, "crop_right"),
        crop_bottom: keyed(c, "crop_bottom"),
        opacity: c.opacity ? keyed(c, "opacity", true) : false
      },
      bounds: bounds(c, rw)
    };
    return out;
  }

  // ---- blend modes -------------------------------------------------------------------------
  function blendValue(name) {
    var n = normName(name);
    var i, names;
    if (BLEND_ALIASES.hasOwnProperty(n)) {
      n = BLEND_ALIASES[n];
    }
    for (i = 0; i < BLEND.length; i++) {
      if (BLEND[i][0] === n) {
        return BLEND[i][1];
      }
    }
    names = P.map(BLEND, function (b) {
      return b[0];
    });
    P.fail('Unknown blend mode "' + name + '". Use one of: ' + names.join(", "), "BAD_ARGS");
  }

  // ---- applying a set of fields ------------------------------------------------------------
  function hasAny(a, keys) {
    var i;
    for (i = 0; i < keys.length; i++) {
      if (P.has(a, keys[i])) {
        return true;
      }
    }
    return false;
  }

  var FIELDS = ["position", "scale", "scale_width", "scale_height", "rotation", "anchor_point", "anti_flicker", "crop_left", "crop_top", "crop_right", "crop_bottom", "opacity", "blend_mode"];

  /** Validate the transform fields of a, without touching Premiere. */
  function checkFields(a) {
    var hasW = P.has(a, "scale_width");
    var hasH = P.has(a, "scale_height");
    if (!hasAny(a, FIELDS)) {
      P.fail("Pass at least one of: " + FIELDS.join(", "), "BAD_ARGS");
    }
    if (hasW !== hasH) {
      P.fail("Pass scale_width and scale_height together (non-uniform scale), or scale alone.", "BAD_ARGS");
    }
    if (hasW && P.has(a, "scale")) {
      P.fail("Pass either scale (uniform) or scale_width + scale_height (non-uniform), not both.", "BAD_ARGS");
    }
    if (P.has(a, "blend_mode")) {
      blendValue(a.blend_mode);
    }
    if (P.has(a, "position")) {
      pair(a.position, "position");
    }
    if (P.has(a, "anchor_point")) {
      pair(a.anchor_point, "anchor_point");
    }
    unitsOf(a);
  }

  function pct(v, name, lo, hi) {
    var n = num(v, name);
    if (n < lo || n > hi) {
      P.fail(name + " must be between " + lo + " and " + hi + ".", "BAD_ARGS");
    }
    return n;
  }

  function applyFields(c, a) {
    var u = unitsOf(a);
    if (P.has(a, "anchor_point")) {
      setStatic(mp(c, "anchor"), anchorToNorm(c, pair(a.anchor_point, "anchor_point"), u));
    }
    if (P.has(a, "position")) {
      setStatic(mp(c, "position"), posToNorm(c, pair(a.position, "position"), u));
    }
    if (P.has(a, "scale")) {
      setStatic(mp(c, "uniform"), true);
      setStatic(mp(c, "scale"), pct(a.scale, "scale", 0, 10000));
    }
    if (P.has(a, "scale_width")) {
      setStatic(mp(c, "uniform"), false);
      setStatic(mp(c, "scale"), pct(a.scale_height, "scale_height", 0, 10000));
      setStatic(mp(c, "scale_width"), pct(a.scale_width, "scale_width", 0, 10000));
    }
    if (P.has(a, "rotation")) {
      setStatic(mp(c, "rotation"), num(a.rotation, "rotation"));
    }
    if (P.has(a, "anti_flicker")) {
      setStatic(mp(c, "flicker"), pct(a.anti_flicker, "anti_flicker", 0, 1));
    }
    P.each(["crop_left", "crop_top", "crop_right", "crop_bottom"], function (k) {
      if (P.has(a, k)) {
        setStatic(mp(c, k), pct(a[k], k, 0, 100));
      }
    });
    if (P.has(a, "opacity")) {
      setStatic(op(c, "opacity"), pct(a.opacity, "opacity", 0, 100));
    }
    if (P.has(a, "blend_mode")) {
      setStatic(op(c, "blend"), blendValue(a.blend_mode));
    }
  }

  // ---- tools: read -------------------------------------------------------------------------
  P.fn.get_clip_transform = function (a) {
    var c = ctx(a);
    return describe(c, P.has(a, "time") ? num(a.time, "time") : undefined);
  };

  // ---- tools: single settings -------------------------------------------------------------
  P.fn.set_clip_position = function (a) {
    var c = ctx(a);
    applyFields(c, { position: [num(P.need(a, "x"), "x"), num(P.need(a, "y"), "y")], units: a.units });
    return describe(c);
  };

  P.fn.set_clip_scale = function (a) {
    var c = ctx(a);
    applyFields(c, { scale: P.need(a, "scale") });
    return describe(c);
  };

  P.fn.set_clip_scale_xy = function (a) {
    var c = ctx(a);
    applyFields(c, { scale_width: P.need(a, "scale_width"), scale_height: P.need(a, "scale_height") });
    return describe(c);
  };

  P.fn.set_clip_rotation = function (a) {
    var c = ctx(a);
    applyFields(c, { rotation: P.need(a, "rotation") });
    return describe(c);
  };

  P.fn.set_clip_anchor_point = function (a) {
    var c = ctx(a);
    var u = unitsOf(a);
    var nA = anchorToNorm(c, [num(P.need(a, "x"), "x"), num(P.need(a, "y"), "y")], u);
    var before, after, pos;
    if (a.keep_in_place) {
      before = bounds(c, raw(c));
      if (!before) {
        needSource(c);
      }
    }
    setStatic(mp(c, "anchor"), nA);
    if (a.keep_in_place) {
      after = bounds(c, raw(c));
      pos = raw(c).position;
      setStatic(mp(c, "position"), [pos[0] + (before.left - after.left) / c.W, pos[1] + (before.top - after.top) / c.H]);
    }
    return describe(c);
  };

  P.fn.set_clip_anti_flicker = function (a) {
    var c = ctx(a);
    applyFields(c, { anti_flicker: P.need(a, "amount") });
    return describe(c);
  };

  P.fn.set_clip_transform = function (a) {
    var c = ctx(a);
    checkFields(a);
    applyFields(c, a);
    return describe(c);
  };

  P.fn.set_clips_transform = function (a) {
    var seq = P.seq(a);
    var ids = P.need(a, "clip_ids");
    var results = [];
    var ok = 0;
    var i;
    checkFields(a);
    if (!(ids instanceof Array) || ids.length === 0) {
      P.fail("clip_ids must be a non-empty array.", "BAD_ARGS");
    }
    for (i = 0; i < ids.length; i++) {
      try {
        var c = ctxFromRef(seq, P.clipRef(seq, { clip_id: ids[i] }));
        applyFields(c, a);
        results.push({ clip_id: String(ids[i]), ok: true, transform: describe(c) });
        ok++;
      } catch (e) {
        results.push({ clip_id: String(ids[i]), ok: false, code: e.pmcpCode || "FAILED", error: String(e.message || e) });
      }
    }
    return { updated: ok, failed: ids.length - ok, results: results };
  };

  P.fn.reset_clip_transform = function (a) {
    var c = ctx(a);
    var parts = P.has(a, "parts") ? a.parts : ["position", "scale", "rotation", "anchor_point", "anti_flicker", "crop", "opacity", "blend_mode"];
    var want = {};
    P.each(parts, function (p) {
      want[String(p)] = true;
    });
    if (want.position) {
      setStatic(mp(c, "position"), [0.5, 0.5]);
    }
    if (want.scale) {
      setStatic(mp(c, "uniform"), true);
      setStatic(mp(c, "scale"), 100);
      setStatic(mp(c, "scale_width"), 100);
    }
    if (want.rotation) {
      setStatic(mp(c, "rotation"), 0);
    }
    if (want.anchor_point) {
      setStatic(mp(c, "anchor"), [0.5, 0.5]);
    }
    if (want.anti_flicker) {
      setStatic(mp(c, "flicker"), 0);
    }
    if (want.crop) {
      P.each(["crop_left", "crop_top", "crop_right", "crop_bottom"], function (k) {
        setStatic(mp(c, k), 0);
      });
    }
    if (want.opacity && c.opacity) {
      setStatic(op(c, "opacity"), 100);
    }
    if (want.blend_mode && c.opacity) {
      setStatic(op(c, "blend"), blendValue("normal"));
    }
    return describe(c);
  };

  P.fn.crop_clip = function (a) {
    var c = ctx(a);
    var f = {};
    if (!hasAny(a, ["left", "top", "right", "bottom"])) {
      P.fail("Pass at least one of left, top, right, bottom.", "BAD_ARGS");
    }
    P.each(["left", "top", "right", "bottom"], function (k) {
      if (P.has(a, k)) {
        f["crop_" + k] = a[k];
      }
    });
    applyFields(c, f);
    return describe(c);
  };

  P.fn.set_clip_opacity = function (a) {
    var c = ctx(a);
    applyFields(c, { opacity: P.need(a, "opacity") });
    return describe(c);
  };

  P.fn.set_clip_blend_mode = function (a) {
    var c = ctx(a);
    var v = blendValue(P.need(a, "mode"));
    var got;
    setStatic(op(c, "blend"), v);
    got = Number(op(c, "blend").getValue());
    if (got !== v) {
      P.fail("Premiere did not accept blend mode " + a.mode + " (value " + v + ", now " + got + ").", "FAILED");
    }
    return { clip: P.describeRef(c.ref), blend_mode: blendName(got), blend_mode_value: got };
  };

  // ---- fit / fill / corner / align ---------------------------------------------------------
  function fitScale(c, fill) {
    var s = needSource(c);
    var w = s.width * (s.pixel_aspect || 1);
    var h = s.height;
    var k;
    if (scaleToFrame(c)) {
      k = Math.min(c.W / w, c.H / h);
      w = w * k;
      h = h * k;
    }
    if (fill) {
      return Math.max(c.W / w, c.H / h) * 100;
    }
    return Math.min(c.W / w, c.H / h) * 100;
  }

  function fitOrFill(a, fill) {
    var c = ctx(a);
    var sc = fitScale(c, fill);
    setStatic(mp(c, "uniform"), true);
    setStatic(mp(c, "scale"), sc);
    if (a.center !== false) {
      setStatic(mp(c, "anchor"), [0.5, 0.5]);
      setStatic(mp(c, "position"), [0.5, 0.5]);
    }
    return { scale_applied: r4(sc), transform: describe(c) };
  }

  P.fn.fit_clip_to_frame = function (a) {
    return fitOrFill(a, false);
  };

  P.fn.fill_clip_to_frame = function (a) {
    return fitOrFill(a, true);
  };

  /** Shift Position so the bounding box moves by (dx, dy) sequence pixels. */
  function shift(c, dx, dy) {
    var pos = raw(c).position;
    setStatic(mp(c, "position"), [pos[0] + dx / c.W, pos[1] + dy / c.H]);
  }

  function alignOne(c, h, v, margin) {
    var b = bounds(c, raw(c));
    var dx = 0;
    var dy = 0;
    if (!b) {
      needSource(c);
    }
    if (h === "left") {
      dx = margin - b.left;
    } else if (h === "right") {
      dx = c.W - margin - b.right;
    } else if (h === "center") {
      dx = c.W / 2 - (b.left + b.right) / 2;
    }
    if (v === "top") {
      dy = margin - b.top;
    } else if (v === "bottom") {
      dy = c.H - margin - b.bottom;
    } else if (v === "center") {
      dy = c.H / 2 - (b.top + b.bottom) / 2;
    }
    shift(c, dx, dy);
  }

  P.fn.place_clip_in_corner = function (a) {
    var c = ctx(a);
    var corner = String(P.need(a, "corner"));
    var size = P.has(a, "size") ? pct(a.size, "size", 1, 100) : 30;
    var margin = P.has(a, "margin") ? num(a.margin, "margin") : 40;
    var s, rw, visW, sc, parts;
    parts = corner.split("_");
    if (parts.length !== 2 || (parts[0] !== "top" && parts[0] !== "bottom") || (parts[1] !== "left" && parts[1] !== "right")) {
      P.fail('corner must be "top_left", "top_right", "bottom_left" or "bottom_right".', "BAD_ARGS");
    }
    s = needSource(c);
    // Scale so the visible width (after crop) equals size% of the frame width.
    rw = raw(c);
    visW = s.width * (s.pixel_aspect || 1) * (1 - rw.crop_left / 100 - rw.crop_right / 100);
    if (scaleToFrame(c)) {
      visW = visW * Math.min(c.W / (s.width * (s.pixel_aspect || 1)), c.H / s.height);
    }
    if (visW <= 0) {
      P.fail("The clip is cropped away completely.", "BAD_ARGS");
    }
    sc = ((size / 100) * c.W * 100) / visW;
    setStatic(mp(c, "uniform"), true);
    setStatic(mp(c, "scale"), sc);
    alignOne(c, parts[1], parts[0], margin);
    return { corner: corner, scale_applied: r4(sc), transform: describe(c) };
  };

  P.fn.align_clips = function (a) {
    var seq = P.seq(a);
    var ids = P.need(a, "clip_ids");
    var h = P.has(a, "horizontal") ? String(a.horizontal) : null;
    var v = P.has(a, "vertical") ? String(a.vertical) : null;
    var margin = P.has(a, "margin") ? num(a.margin, "margin") : 0;
    var out = [];
    var i, c;
    if (!h && !v) {
      P.fail("Pass horizontal and/or vertical.", "BAD_ARGS");
    }
    if (h && h !== "left" && h !== "center" && h !== "right") {
      P.fail('horizontal must be "left", "center" or "right".', "BAD_ARGS");
    }
    if (v && v !== "top" && v !== "center" && v !== "bottom") {
      P.fail('vertical must be "top", "center" or "bottom".', "BAD_ARGS");
    }
    // Resolve everything first so a bad id changes nothing.
    var list = [];
    for (i = 0; i < ids.length; i++) {
      c = ctxFromRef(seq, P.clipRef(seq, { clip_id: ids[i] }));
      needSource(c);
      if (isTV(mp(c, "position"))) {
        P.fail('Position of "' + c.clip.name + '" is keyframed; align_clips only moves clips with a static position.', "BAD_ARGS");
      }
      list.push(c);
    }
    for (i = 0; i < list.length; i++) {
      alignOne(list[i], h, v, margin);
      out.push({ clip_id: String(list[i].clip.nodeId), name: list[i].clip.name, position: pointOut(raw(list[i]).position, list[i].W, list[i].H), bounds: bounds(list[i], raw(list[i])) });
    }
    return { aligned: out.length, clips: out };
  };

  // ---- keyframes -----------------------------------------------------------------------------
  var KEYED = [
    ["position", "position", false],
    ["scale", "scale", false],
    ["scale_width", "scale_width", false],
    ["rotation", "rotation", false],
    ["anchor_point", "anchor", false],
    ["anti_flicker", "flicker", false],
    ["crop_left", "crop_left", false],
    ["crop_top", "crop_top", false],
    ["crop_right", "crop_right", false],
    ["crop_bottom", "crop_bottom", false],
    ["opacity", "opacity", true]
  ];

  function friendly(c, name, v) {
    var s;
    if (name === "position") {
      return pointOut(v, c.W, c.H);
    }
    if (name === "anchor_point") {
      s = sourceSize(c);
      return pointOut(v, s ? s.width : null, s ? s.height : null);
    }
    return r4(v);
  }

  function keysOf(c, name, key, isOp) {
    var p = isOp ? op(c, key) : mp(c, key);
    var ks, out, i, s, st;
    if (!isTV(p)) {
      return null;
    }
    ks = keyList(p);
    out = [];
    st = clipStart(c);
    for (i = 0; i < ks.length; i++) {
      s = keySec(ks[i]);
      out.push({ time: P.r(srcToSeq(c, s)), offset: P.r(srcToSeq(c, s) - st), source_time: P.r(s), value: friendly(c, name, P.attempt(function () {
        return p.getValueAtKey(ks[i]);
      }, null)) });
    }
    return out;
  }

  P.fn.get_transform_keyframes = function (a) {
    var c = ctx(a);
    var props = {};
    var count = 0;
    P.each(KEYED, function (k) {
      if (k[2] && !c.opacity) {
        return;
      }
      var list = keysOf(c, k[0], k[1], k[2]);
      if (list) {
        props[k[0]] = list;
        count += list.length;
      }
    });
    return { clip: P.describeRef(c.ref), keyframe_count: count, properties: props };
  };

  /**
   * Premiere per-key interpolation codes for [first key, second key] of a two-key move. Only the
   * code of the key where a segment STARTS shapes that segment (verified live by sampling).
   */
  function easeCodes(e) {
    var n = typeof e === "undefined" || e === null ? "linear" : String(e);
    if (n === "linear") {
      return [KI.linear, KI.linear];
    }
    if (n === "ease_in") {
      return [KI.ease_out, KI.linear];
    }
    if (n === "ease_out") {
      return [KI.ease_in, KI.linear];
    }
    if (n === "ease_in_out") {
      return [KI.ease_in_out, KI.linear];
    }
    if (n === "hold") {
      return [KI.hold, KI.hold];
    }
    P.fail('easing must be "linear", "ease_in", "ease_out", "ease_in_out" or "hold".', "BAD_ARGS");
  }

  /** Two keyframes on p at clip offsets o0/o1 with values v0/v1; keys in between are replaced. */
  function twoKeys(c, p, o0, o1, v0, v1, easing) {
    var codes = easeCodes(easing);
    var s0 = offToSrc(c, P.snap(c.seq, o0));
    var s1 = offToSrc(c, P.snap(c.seq, o1));
    ensureTV(p);
    removeKeysIn(p, s0, s1);
    putKey(c, p, s0, v0, codes[0]);
    putKey(c, p, s1, v1, codes[1]);
  }

  function clipLen(c) {
    return clipEnd(c) - clipStart(c);
  }

  function fadeTarget(p, given, name) {
    if (P.has(given, name)) {
      return pct(given[name], name, 0, 100);
    }
    return isTV(p) ? 100 : Number(p.getValue());
  }

  function fade(a, isIn) {
    var c = ctx(a);
    var p = op(c, "opacity");
    var len = clipLen(c);
    var d = num(P.need(a, "duration"), "duration");
    var full;
    if (d <= 0) {
      P.fail("duration must be greater than 0.", "BAD_ARGS");
    }
    d = Math.min(d, len);
    full = fadeTarget(p, a, isIn ? "to" : "from");
    if (isIn) {
      twoKeys(c, p, 0, d, 0, full, "linear");
    } else {
      twoKeys(c, p, len - d, len, full, 0, "linear");
    }
    return { clip: P.describeRef(c.ref), duration: P.r(d), opacity: full, keyframes: keysOf(c, "opacity", "opacity", true) };
  }

  P.fn.fade_in_clip = function (a) {
    return fade(a, true);
  };

  P.fn.fade_out_clip = function (a) {
    return fade(a, false);
  };

  function propValue(c, prop, v, u) {
    if (prop === "position") {
      return posToNorm(c, pair(v, "position value"), u);
    }
    if (prop === "anchor_point") {
      return anchorToNorm(c, pair(v, "anchor_point value"), u);
    }
    if (v instanceof Array) {
      P.fail(prop + " takes a single number.", "BAD_ARGS");
    }
    if (prop === "opacity") {
      return pct(v, "opacity", 0, 100);
    }
    return num(v, prop);
  }

  P.fn.animate_clip_transform = function (a) {
    var c = ctx(a);
    var prop = String(P.need(a, "property"));
    var u = unitsOf(a);
    var map = { position: ["position", false], scale: ["scale", false], rotation: ["rotation", false], opacity: ["opacity", true], anchor_point: ["anchor", false] };
    var tb = P.has(a, "time_base") ? String(a.time_base) : "clip";
    var len = clipLen(c);
    var st = clipStart(c);
    var o0, o1, v0, v1, p;
    if (!map.hasOwnProperty(prop)) {
      P.fail("property must be one of position, scale, rotation, opacity, anchor_point.", "BAD_ARGS");
    }
    if (tb !== "clip" && tb !== "sequence") {
      P.fail('time_base must be "clip" or "sequence".', "BAD_ARGS");
    }
    o0 = P.has(a, "start") ? num(a.start, "start") : (tb === "clip" ? 0 : st);
    o1 = P.has(a, "end") ? num(a.end, "end") : (tb === "clip" ? len : st + len);
    if (tb === "sequence") {
      o0 = o0 - st;
      o1 = o1 - st;
    }
    if (o0 < -EPS || o1 > len + EPS) {
      P.fail("start/end must lie within the clip (0 to " + P.r(len) + " s from its start).", "BAD_ARGS");
    }
    if (o1 <= o0) {
      P.fail("end must be after start.", "BAD_ARGS");
    }
    v0 = propValue(c, prop, P.need(a, "from"), u);
    v1 = propValue(c, prop, P.need(a, "to"), u);
    easeCodes(a.easing);
    if (prop === "scale") {
      setStatic(mp(c, "uniform"), true);
    }
    p = map[prop][1] ? op(c, map[prop][0]) : mp(c, map[prop][0]);
    twoKeys(c, p, o0, o1, v0, v1, a.easing);
    return { clip: P.describeRef(c.ref), property: prop, start: P.r(o0), end: P.r(o1), easing: P.has(a, "easing") ? a.easing : "linear", keyframes: keysOf(c, prop, map[prop][0], map[prop][1]) };
  };

  P.fn.ken_burns = function (a) {
    var c = ctx(a);
    var dir = P.has(a, "direction") ? String(a.direction) : "zoom_in";
    var amount = P.has(a, "amount") ? num(a.amount, "amount") : 15;
    var len = clipLen(c);
    var fill = fitScale(c, true);
    var big = fill * (1 + amount / 100);
    var pos = mp(c, "position");
    var sc = mp(c, "scale");
    var s, w, h, mx, my;
    easeCodes(a.easing);
    setStatic(mp(c, "uniform"), true);
    setStatic(mp(c, "anchor"), [0.5, 0.5]);
    setStatic(sc, fill);
    setStatic(pos, [0.5, 0.5]);
    if (dir === "zoom_in") {
      twoKeys(c, sc, 0, len, fill, big, a.easing);
    } else if (dir === "zoom_out") {
      twoKeys(c, sc, 0, len, big, fill, a.easing);
    } else if (dir === "pan_left" || dir === "pan_right" || dir === "pan_up" || dir === "pan_down") {
      setStatic(sc, big);
      s = needSource(c);
      w = s.width * (s.pixel_aspect || 1) * (big / 100);
      h = s.height * (big / 100);
      if (scaleToFrame(c)) {
        w = w * Math.min(c.W / (s.width * (s.pixel_aspect || 1)), c.H / s.height);
        h = h * Math.min(c.W / (s.width * (s.pixel_aspect || 1)), c.H / s.height);
      }
      mx = Math.max(0, (w - c.W) / 2) / c.W;
      my = Math.max(0, (h - c.H) / 2) / c.H;
      if (dir === "pan_left") {
        twoKeys(c, pos, 0, len, [0.5 + mx, 0.5], [0.5 - mx, 0.5], a.easing);
      } else if (dir === "pan_right") {
        twoKeys(c, pos, 0, len, [0.5 - mx, 0.5], [0.5 + mx, 0.5], a.easing);
      } else if (dir === "pan_up") {
        twoKeys(c, pos, 0, len, [0.5, 0.5 + my], [0.5, 0.5 - my], a.easing);
      } else {
        twoKeys(c, pos, 0, len, [0.5, 0.5 - my], [0.5, 0.5 + my], a.easing);
      }
    } else {
      P.fail("direction must be zoom_in, zoom_out, pan_left, pan_right, pan_up or pan_down.", "BAD_ARGS");
    }
    return {
      clip: P.describeRef(c.ref),
      direction: dir,
      fill_scale: r4(fill),
      zoomed_scale: r4(big),
      keyframes: { scale: keysOf(c, "scale", "scale", false), position: keysOf(c, "position", "position", false) }
    };
  };
})();
