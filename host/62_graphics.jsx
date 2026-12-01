/*
 * mcp-premiere-pro host library - group "graphics": Motion Graphics Templates (.mogrt) on the
 * timeline, their parameters and text, caption tracks, and sequence markers for srt_from_markers.
 *
 * Two kinds of template clip exist (verified on Premiere Pro 26.5.2):
 *   - "after_effects": templates made in After Effects. clip.getMGTComponent() returns the
 *     "Graphic Parameters" component (matchName AE.ADBE Capsule) whose properties are the
 *     Essential Graphics fields. Text fields hold a JSON document with "textEditValue";
 *     colours are numbers whose getColorValue() is [a, r, g, b] 0-255.
 *   - "premiere": graphics made in Premiere Pro (e.g. the bundled Basic Title.mogrt). isMGT() is
 *     true but getMGTComponent() is null; each text layer is an "AE.ADBE Text" component whose
 *     Source Text value is opaque to ExtendScript (a 1-character string), so the text can be
 *     neither read nor written. The layer's instanceName (its name in the Essential Graphics
 *     panel) follows the text unless the layer was renamed.
 */
(function () {
  var P = $._pmcp;

  // ---- template kind -------------------------------------------------------------------------

  function isMgt(clip) {
    return P.attempt(function () {
      return !!clip.isMGT();
    }, false);
  }

  function capsule(clip) {
    return P.attempt(function () {
      return clip.getMGTComponent();
    }, null);
  }

  function textLayers(clip) {
    var out = [];
    var i, c;
    for (i = 0; i < clip.components.numItems; i++) {
      c = clip.components[i];
      if (c.matchName === "AE.ADBE Text") {
        out.push({ layer: out.length, name: String(c.instanceName || "") });
      }
    }
    return out;
  }

  /** "after_effects", "premiere" or null (not a template clip). */
  function kindOf(clip) {
    if (!isMgt(clip)) {
      return null;
    }
    return capsule(clip) ? "after_effects" : "premiere";
  }

  function notTemplate(clip) {
    P.fail('Clip "' + clip.name + '" is not a Motion Graphics Template clip (check with is_mogrt_clip).', "BAD_ARGS");
  }

  function premiereGraphicFail(clip) {
    P.fail(
      'Clip "' +
        clip.name +
        '" is a graphic made in Premiere Pro (such as the bundled Basic Title). Premiere Pro does not expose its text or fields to scripting; only templates made in After Effects (author_app "aefx", e.g. the bundled [AE] packages) can be edited. Use list_mogrt_parameters to see its text layer names.',
      "UNSUPPORTED"
    );
  }

  /** The editable component of an After Effects template clip, with clear errors otherwise. */
  function needCapsule(clip) {
    var k = kindOf(clip);
    if (!k) {
      notTemplate(clip);
    }
    if (k === "premiere") {
      premiereGraphicFail(clip);
    }
    return capsule(clip);
  }

  // ---- parameters ----------------------------------------------------------------------------

  /** Text fields hold a JSON document with "textEditValue". Returns {prefix, doc} or null. */
  function parseTextDoc(v) {
    var s, at, doc;
    if (typeof v !== "string") {
      return null;
    }
    s = String(v);
    at = s.indexOf("{");
    if (at < 0 || s.indexOf("textEditValue") < 0) {
      return null;
    }
    doc = P.attempt(function () {
      return P.json.parse(s.substring(at));
    }, null);
    if (!doc || typeof doc !== "object" || typeof doc.textEditValue === "undefined") {
      return null;
    }
    return { prefix: s.substring(0, at), doc: doc };
  }

  function readParam(param) {
    return P.attempt(function () {
      return param.getValue();
    }, null);
  }

  function hex2(n) {
    var s = Math.max(0, Math.min(255, Math.round(Number(n)))).toString(16);
    return s.length < 2 ? "0" + s : s;
  }

  /** [r, g, b] 0-255 of a colour parameter, or null when it is not one. */
  function colorOf(param) {
    var c = P.attempt(function () {
      return param.getColorValue();
    }, null);
    if (!c || typeof c.length !== "number" || c.length < 4) {
      return null;
    }
    return [Number(c[1]), Number(c[2]), Number(c[3])];
  }

  function first(v) {
    return v instanceof Array ? v[0] : v;
  }

  function describeParam(param, index) {
    var v = readParam(param);
    var parsed = parseTextDoc(v);
    var d = { index: index, name: String(param.displayName) };
    var rgb;
    if (parsed) {
      d.type = "text";
      d.value = textOut(parsed.doc.textEditValue);
      d.font = P.has(parsed.doc, "fontEditValue") ? P.plain(first(parsed.doc.fontEditValue)) : null;
      d.font_size = P.has(parsed.doc, "fontSizeEditValue") ? P.plain(first(parsed.doc.fontSizeEditValue)) : null;
      return d;
    }
    if (typeof v === "number") {
      rgb = colorOf(param);
      if (rgb) {
        d.type = "color";
        d.value = "#" + hex2(rgb[0]) + hex2(rgb[1]) + hex2(rgb[2]);
        d.rgb = rgb;
        return d;
      }
      d.type = "number";
      d.value = v;
      return d;
    }
    if (typeof v === "boolean") {
      d.type = "boolean";
      d.value = v;
      return d;
    }
    if (v instanceof Array && v.length === 2) {
      d.type = "point";
      d.value = P.plain(v);
      return d;
    }
    if (typeof v === "string" && v === "") {
      d.type = "group";
      d.value = null;
      return d;
    }
    d.type = v === null ? "unknown" : typeof v;
    d.value = typeof v === "string" && v.length > 500 ? v.substring(0, 500) + "..." : P.plain(v);
    return d;
  }

  function describeParams(comp) {
    var out = [];
    var i;
    for (i = 0; i < comp.properties.numItems; i++) {
      out.push(describeParam(comp.properties[i], i));
    }
    return out;
  }

  function textParams(comp) {
    var out = [];
    var i, p, parsed;
    for (i = 0; i < comp.properties.numItems; i++) {
      p = comp.properties[i];
      parsed = parseTextDoc(readParam(p));
      if (parsed) {
        out.push({ param: p, index: i, parsed: parsed, name: String(p.displayName), text: String(parsed.doc.textEditValue) });
      }
    }
    return out;
  }

  /** Resolve a parameter by param_name (case-insensitive, surrounding spaces ignored) or param_index. */
  function findParam(comp, a) {
    var i, want;
    if (P.has(a, "param_index")) {
      i = Number(a.param_index);
      if (isNaN(i) || i < 0 || i >= comp.properties.numItems) {
        P.fail("param_index " + a.param_index + " is out of range (the template has " + comp.properties.numItems + " parameters).", "NOT_FOUND");
      }
      return { param: comp.properties[i], index: i };
    }
    if (P.has(a, "param_name")) {
      want = P.lower(P.trim(a.param_name));
      for (i = 0; i < comp.properties.numItems; i++) {
        if (P.lower(P.trim(comp.properties[i].displayName)) === want) {
          return { param: comp.properties[i], index: i };
        }
      }
      P.fail('No parameter named "' + a.param_name + '". Use list_mogrt_parameters to see the names.', "NOT_FOUND");
    }
    return null;
  }

  function normText(s) {
    return String(s).replace(/\r\n?/g, "\n");
  }

  /** Write new text into a text parameter, keeping the rest of its JSON document; returns the text read back. */
  function writeText(param, parsed, text) {
    var back;
    // Premiere's own text documents use \r as the line break.
    parsed.doc.textEditValue = normText(text).replace(/\n/g, "\r");
    param.setValue(parsed.prefix + P.json.stringify(parsed.doc), true);
    back = parseTextDoc(readParam(param));
    if (!back) {
      P.fail("Premiere did not keep the text document after writing it.", "FAILED");
    }
    return normText(String(back.doc.textEditValue).replace(/\r/g, "\n"));
  }

  function textOut(s) {
    return normText(String(s).replace(/\r/g, "\n"));
  }

  function parseColor(v) {
    var m;
    if (v instanceof Array && v.length >= 3) {
      return [Number(v[0]), Number(v[1]), Number(v[2])];
    }
    if (typeof v === "string") {
      m = /^#?([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(P.trim(v));
      if (m) {
        return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
      }
    }
    return null;
  }

  // ---- placing templates -------------------------------------------------------------------------

  function ensureVideoTrack(seq, index) {
    var need = Number(index) + 1 - seq.videoTracks.numTracks;
    if (need > 0) {
      P.qeSeq(seq).addTracks(need, seq.videoTracks.numTracks, 0, 0, 0, 0, 0, 0);
      if (seq.videoTracks.numTracks <= Number(index)) {
        P.fail("Could not add video track " + index + ".", "FAILED");
      }
      return need;
    }
    return 0;
  }

  function ensureAudioTrack(seq, index) {
    var need = Number(index) + 1 - seq.audioTracks.numTracks;
    if (need > 0) {
      P.qeSeq(seq).addTracks(0, 0, need, 1, seq.audioTracks.numTracks, 0, 0, 0);
      return need;
    }
    return 0;
  }

  function clipIds(track) {
    var ids = [];
    var i;
    for (i = 0; i < track.clips.numItems; i++) {
      ids.push(String(track.clips[i].nodeId));
    }
    return ids;
  }

  function indexOfClip(track, clip) {
    var i;
    for (i = 0; i < track.clips.numItems; i++) {
      if (String(track.clips[i].nodeId) === String(clip.nodeId)) {
        return i;
      }
    }
    return -1;
  }

  /** Clip on the track now that was not there before (polls up to 30 s; importMGT is normally synchronous). */
  function newClipOn(track, before) {
    var waited = 0;
    var i, c;
    for (;;) {
      for (i = 0; i < track.clips.numItems; i++) {
        c = track.clips[i];
        if (P.indexOf(before, String(c.nodeId)) < 0) {
          return c;
        }
      }
      if (waited >= 30000) {
        return null;
      }
      $.sleep(250);
      waited += 250;
    }
  }

  /** Place a .mogrt; returns {clip, track, track_index, tracks_added}. */
  function placeMogrt(seq, file, sec, vIndex, aIndex, duration) {
    var added = ensureVideoTrack(seq, vIndex);
    var track, before, clip;
    added += ensureAudioTrack(seq, aIndex);
    track = seq.videoTracks[vIndex];
    before = clipIds(track);
    clip = seq.importMGT(P.fsPath(file), P.secToTicks(sec), Number(vIndex), Number(aIndex));
    // importMGT returns the new TrackItem; fall back to looking for it on the track.
    if (!clip || !P.attempt(function () {
      return indexOfClip(track, clip) >= 0;
    }, false)) {
      clip = newClipOn(track, before);
    }
    if (!clip) {
      P.fail("Premiere did not place the template " + file + " (no new clip appeared on video track " + vIndex + ").", "FAILED");
    }
    if (duration !== null && typeof duration !== "undefined") {
      clip.end = P.t(P.sec(clip.start) + Number(duration));
    }
    return { clip: clip, track: track, track_index: Number(vIndex), tracks_added: added };
  }

  function describePlaced(placed) {
    return P.describeClip(placed.clip, "video", placed.track_index, indexOfClip(placed.track, placed.clip));
  }

  function requireMogrt(p) {
    var file = P.requireFile(p);
    if (!/\.mogrt$/i.test(file)) {
      P.fail("Not a .mogrt file: " + p, "BAD_ARGS");
    }
    return file;
  }

  /** Summary of a clip as a template: kind, template name, texts. */
  function templateInfo(clip) {
    var k = kindOf(clip);
    var comp, texts, i, layers;
    var out = { is_mogrt: !!k, kind: k, template: null, editable: k === "after_effects", text: null, texts: [] };
    if (k === "after_effects") {
      comp = capsule(clip);
      out.template = String(clip.name);
      texts = textParams(comp);
      for (i = 0; i < texts.length; i++) {
        out.texts.push({ index: texts[i].index, name: texts[i].name, text: textOut(texts[i].text) });
      }
    } else if (k === "premiere") {
      out.template = String(clip.name);
      layers = textLayers(clip);
      for (i = 0; i < layers.length; i++) {
        out.texts.push({ layer: layers[i].layer, name: layers[i].name, text: layers[i].name, source: "layer_name" });
      }
    }
    out.text = out.texts.length ? out.texts[0].text : null;
    return out;
  }

  function motionPosition(clip) {
    var i, c, j;
    for (i = 0; i < clip.components.numItems; i++) {
      c = clip.components[i];
      if (c.matchName === "AE.ADBE Motion") {
        for (j = 0; j < c.properties.numItems; j++) {
          if (c.properties[j].displayName === "Position") {
            return c.properties[j];
          }
        }
      }
    }
    return null;
  }

  // ---- tools: templates on the timeline ------------------------------------------------------------

  P.fn.import_mogrt = function (a) {
    var seq = P.seq(a);
    var file = requireMogrt(P.need(a, "file_path"));
    var vIndex = P.has(a, "video_track_index") ? Number(a.video_track_index) : 1;
    var aIndex = P.has(a, "audio_track_index") ? Number(a.audio_track_index) : 0;
    var sec = P.has(a, "time") ? Number(a.time) : 0;
    var placed = placeMogrt(seq, file, sec, vIndex, aIndex, P.has(a, "duration") ? a.duration : null);
    var info = templateInfo(placed.clip);
    var comp = capsule(placed.clip);
    return {
      sequence_id: String(seq.sequenceID),
      file_path: file,
      clip: describePlaced(placed),
      is_mogrt: info.is_mogrt,
      kind: info.kind,
      editable: info.editable,
      tracks_added: placed.tracks_added,
      texts: info.texts,
      parameters: comp ? describeParams(comp) : []
    };
  };

  P.fn.list_mogrt_parameters = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var k = kindOf(ref.clip);
    var comp;
    if (!k) {
      notTemplate(ref.clip);
    }
    if (k === "premiere") {
      return {
        clip: P.describeRef(ref),
        kind: k,
        editable: false,
        count: 0,
        parameters: [],
        text_layers: textLayers(ref.clip),
        note: "Graphic made in Premiere Pro: its fields are not exposed to scripting. text_layers lists the names of its text layers (equal to their text unless renamed)."
      };
    }
    comp = capsule(ref.clip);
    return { clip: P.describeRef(ref), kind: k, editable: true, count: comp.properties.numItems, parameters: describeParams(comp) };
  };

  P.fn.set_mogrt_parameter = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var comp = needCapsule(ref.clip);
    var hit = findParam(comp, a);
    var v = P.need(a, "value");
    var before, parsed, rgb;
    if (!hit) {
      P.fail("Pass param_name or param_index.", "BAD_ARGS");
    }
    before = describeParam(hit.param, hit.index);
    parsed = parseTextDoc(readParam(hit.param));
    if (before.type === "group") {
      P.fail('"' + before.name + '" is a group heading, not a value.', "BAD_ARGS");
    } else if (parsed && typeof v === "string" && !a.raw) {
      writeText(hit.param, parsed, v);
    } else if (before.type === "color") {
      rgb = parseColor(v);
      if (!rgb) {
        P.fail('Colour parameter "' + before.name + '" takes [r, g, b] (0-255) or "#rrggbb".', "BAD_ARGS");
      }
      hit.param.setColorValue(255, rgb[0], rgb[1], rgb[2], true);
    } else if (before.type === "boolean") {
      if (typeof v !== "boolean") {
        P.fail('Parameter "' + before.name + '" takes true or false.', "BAD_ARGS");
      }
      hit.param.setValue(v, true);
    } else if (before.type === "number") {
      if (typeof v !== "number") {
        P.fail('Parameter "' + before.name + '" takes a number.', "BAD_ARGS");
      }
      hit.param.setValue(v, true);
    } else if (before.type === "point") {
      if (!(v instanceof Array) || v.length !== 2) {
        P.fail('Parameter "' + before.name + '" takes [x, y].', "BAD_ARGS");
      }
      hit.param.setValue([Number(v[0]), Number(v[1])], true);
    } else {
      hit.param.setValue(v, true);
    }
    return { clip: P.describeRef(ref), index: hit.index, name: before.name, before: before, after: describeParam(comp.properties[hit.index], hit.index) };
  };

  P.fn.set_mogrt_text = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var comp = needCapsule(ref.clip);
    var text = String(P.need(a, "text"));
    var hit = findParam(comp, a);
    var parsed, prev, now, texts;
    if (hit) {
      parsed = parseTextDoc(readParam(hit.param));
      if (!parsed) {
        P.fail('Parameter "' + hit.param.displayName + '" is not a text parameter.', "BAD_ARGS");
      }
    } else {
      texts = textParams(comp);
      if (!texts.length) {
        P.fail('Template "' + ref.clip.name + '" has no text parameter.', "NOT_FOUND");
      }
      hit = texts[0];
      parsed = hit.parsed;
    }
    prev = textOut(parsed.doc.textEditValue);
    now = writeText(hit.param, parsed, text);
    if (now !== normText(text)) {
      P.fail("Premiere kept the text " + P.json.stringify(now) + " instead of the requested one.", "FAILED");
    }
    return { clip: P.describeRef(ref), index: hit.index, name: String(hit.param.displayName), previous_text: prev, text: now };
  };

  /** Bundled After Effects title template used by add_text_title (its first text field is "Title"). */
  function defaultTitleTemplate() {
    var base = P.fsPath(app.path).replace(/\/+$/, "");
    var rel = "Essential Graphics/[AE] Sports Package/Sports Text Background.mogrt";
    var candidates = [base + "/" + rel, base + "/Contents/" + rel];
    var i;
    for (i = 0; i < candidates.length; i++) {
      if (P.fileExists(candidates[i])) {
        return candidates[i];
      }
    }
    P.fail("The bundled title template (" + rel + ") was not found next to " + base + ". Pass template_path (see find_mogrt_files).", "FILE_NOT_FOUND");
  }

  P.fn.add_text_title = function (a) {
    var seq = P.seq(a);
    var text = String(P.need(a, "text"));
    var vIndex = P.has(a, "video_track_index") ? Number(a.video_track_index) : 1;
    var sec = P.has(a, "time") ? Number(a.time) : 0;
    var dur = P.has(a, "duration") ? Number(a.duration) : 5;
    var file = requireMogrt(P.has(a, "template_path") ? a.template_path : defaultTitleTemplate());
    var placed, comp, texts, now, pos, sub;
    if (!(dur > 0)) {
      P.fail("duration must be greater than 0.", "BAD_ARGS");
    }
    placed = placeMogrt(seq, file, sec, vIndex, 0, dur);
    comp = capsule(placed.clip);
    texts = comp ? textParams(comp) : [];
    if (!texts.length) {
      placed.clip.remove(false, false);
      P.fail("The template " + file + " has no editable text field (templates made in Premiere Pro do not expose their text to scripting); the clip was removed again. Use a template made in After Effects.", "UNSUPPORTED");
    }
    now = writeText(texts[0].param, texts[0].parsed, text);
    sub = null;
    if (texts.length > 1) {
      sub = writeText(texts[1].param, texts[1].parsed, P.has(a, "subtitle") ? String(a.subtitle) : "");
    }
    if (P.has(a, "position")) {
      pos = motionPosition(placed.clip);
      if (!pos) {
        P.fail("The title clip has no Motion > Position parameter.", "FAILED");
      }
      pos.setValue([Number(a.position[0]), Number(a.position[1])], true);
    }
    pos = motionPosition(placed.clip);
    return {
      sequence_id: String(seq.sequenceID),
      template_path: file,
      clip: describePlaced(placed),
      text: now,
      subtitle: sub,
      text_field: texts[0].name,
      position: pos ? P.plain(readParam(pos)) : null,
      tracks_added: placed.tracks_added
    };
  };

  P.fn.is_mogrt_clip = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var info = templateInfo(ref.clip);
    info.clip = P.describeRef(ref);
    return info;
  };

  function eachTemplateClip(seq, a, cb) {
    P.eachClip(
      seq,
      function (c, tt, ti, ci) {
        if (P.has(a, "track_index") && Number(a.track_index) !== ti) {
          return;
        }
        if (isMgt(c)) {
          return cb(c, ti, ci);
        }
      },
      "video"
    );
  }

  P.fn.list_mogrt_clips = function (a) {
    var seq = P.seq(a);
    var out = [];
    eachTemplateClip(seq, a, function (c, ti, ci) {
      var info = templateInfo(c);
      out.push({ clip: P.describeClip(c, "video", ti, ci), kind: info.kind, editable: info.editable, template: info.template, text: info.text, texts: info.texts });
    });
    return { sequence_id: String(seq.sequenceID), sequence_name: seq.name, count: out.length, clips: out };
  };

  function escapeRe(s) {
    return String(s).replace(/[\\^$.*+?()[\]{}|\/]/g, "\\$&");
  }

  P.fn.replace_mogrt_text = function (a) {
    var seq = P.seq(a);
    var find = String(P.need(a, "find"));
    var repl = P.has(a, "replace") ? String(a.replace) : "";
    var re = new RegExp(escapeRe(find), a.case_sensitive ? "g" : "gi");
    var changes = [];
    var scanned = 0;
    var skipped = 0;
    eachTemplateClip(seq, a, function (c, ti, ci) {
      var comp = capsule(c);
      var texts, i, before, after, now;
      if (!comp) {
        skipped++;
        return;
      }
      scanned++;
      texts = textParams(comp);
      for (i = 0; i < texts.length; i++) {
        before = textOut(texts[i].text);
        re.lastIndex = 0;
        if (!re.test(before)) {
          continue;
        }
        re.lastIndex = 0;
        after = before.replace(re, function () {
          return repl;
        });
        now = a.dry_run ? after : writeText(texts[i].param, texts[i].parsed, after);
        changes.push({ clip_id: String(c.nodeId), track_index: ti, clip_index: ci, index: texts[i].index, name: texts[i].name, before: before, after: now });
      }
    });
    return { sequence_id: String(seq.sequenceID), dry_run: !!a.dry_run, clips_scanned: scanned, premiere_graphics_skipped: skipped, replaced: changes.length, changes: changes };
  };

  // ---- tools: captions ---------------------------------------------------------------------------

  // Sequence.CAPTION_FORMAT_* constants of Premiere Pro 26.5.2.
  var CAPTION_FORMATS = {
    subtitle: "CAPTION_FORMAT_SUBTITLE",
    cea608: "CAPTION_FORMAT_608",
    cea708: "CAPTION_FORMAT_708",
    teletext: "CAPTION_FORMAT_TELETEXT",
    open_ebu: "CAPTION_FORMAT_OPEN_EBU",
    op42: "CAPTION_FORMAT_OP42",
    op47: "CAPTION_FORMAT_OP47"
  };

  function captionFormat(name) {
    var key = name === null || typeof name === "undefined" ? "subtitle" : String(name);
    var constName = CAPTION_FORMATS.hasOwnProperty(key) ? CAPTION_FORMATS[key] : null;
    var v;
    if (!constName) {
      P.fail("Unknown caption format " + name, "BAD_ARGS");
    }
    v = P.attempt(function () {
      return Sequence[constName];
    }, undefined);
    if (typeof v === "undefined") {
      P.fail("Caption format " + key + " (Sequence." + constName + ") does not exist in this Premiere Pro build.", "UNSUPPORTED");
    }
    return { name: key, constant: "Sequence." + constName, value: v };
  }

  function isCaptionItem(item) {
    var meta = String(
      P.attempt(function () {
        return item.getProjectMetadata();
      }, "")
    );
    return /MediaType>\s*(Transcript|Caption)/i.test(meta);
  }

  function createCaptions(seq, item, start, formatName) {
    var fmt = captionFormat(formatName);
    var ret;
    if (!isCaptionItem(item)) {
      P.fail('"' + item.name + '" is not a caption item (import an .srt, .scc, .mcc, .xml or .stl file first).', "BAD_ARGS");
    }
    ret = seq.createCaptionTrack(item, Number(start), fmt.value);
    if (ret !== true) {
      P.fail("Premiere refused to create the caption track (createCaptionTrack returned " + String(ret) + ").", "FAILED");
    }
    return {
      sequence_id: String(seq.sequenceID),
      sequence_name: seq.name,
      item: P.describeItem(item),
      start: Number(start),
      format: fmt.name,
      format_constant: fmt.constant,
      caption_track_created: true
    };
  }

  P.fn.create_caption_track = function (a) {
    var seq = P.seq(a);
    return createCaptions(seq, P.item(a), P.has(a, "start") ? Number(a.start) : 0, a.format);
  };

  P.fn.import_captions_file = function (a) {
    var proj = P.project();
    var seq = P.seq(a);
    var file = P.requireFile(P.need(a, "file_path"));
    var bin = P.bin(a);
    var before = [];
    var i, item, out;
    for (i = 0; i < bin.children.numItems; i++) {
      before.push(String(bin.children[i].nodeId));
    }
    if (!proj.importFiles([file], true, bin, false)) {
      P.fail("Premiere could not import " + file, "FAILED");
    }
    item = null;
    for (i = 0; i < bin.children.numItems; i++) {
      if (P.indexOf(before, String(bin.children[i].nodeId)) < 0) {
        item = bin.children[i];
      }
    }
    if (!item) {
      P.fail("The caption file was imported but no new project item appeared in the bin.", "FAILED");
    }
    out = createCaptions(seq, item, P.has(a, "start") ? Number(a.start) : 0, a.format);
    out.file_path = file;
    return out;
  };

  /** Export one sequence to a .prproj file (no dialog) so the server can read its caption tracks. */
  P.fn.graphics_export_sequence_project = function (a) {
    var seq = P.seq(a);
    var out = P.fsPath(P.need(a, "output_path"));
    seq.exportAsProject(out);
    if (!P.fileExists(out)) {
      P.fail("Premiere Pro did not write " + out + ".", "FAILED");
    }
    return { sequence_id: String(seq.sequenceID), name: seq.name, output_path: out };
  };

  /** Sequence markers (time, duration, name, comment) for srt_from_markers. */
  P.fn.graphics_sequence_markers = function (a) {
    var seq = P.seq(a);
    var out = [];
    var m = seq.markers.getFirstMarker();
    var guard = 0;
    while (m && guard < 20000) {
      out.push({ time: P.sec(m.start), duration: P.r(P.sec(m.end) - P.sec(m.start)), name: String(m.name || ""), comment: String(m.comments || "") });
      m = seq.markers.getNextMarker(m);
      guard++;
    }
    return { sequence_id: String(seq.sequenceID), sequence_name: seq.name, duration: P.sec({ ticks: seq.end }), markers: out };
  };
})();
