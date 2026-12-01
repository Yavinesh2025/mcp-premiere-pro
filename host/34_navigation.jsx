/*
 * mcp-premiere-pro host library - group "navigation": playhead, edit points, timeline playback
 * and the Source Monitor.
 */
(function () {
  var P = $._pmcp;

  // ---- playhead ------------------------------------------------------------------------
  /** Playhead of a sequence in ticks (Number), relative to the sequence start. */
  function playheadTicks(seq) {
    return Number(seq.getPlayerPosition().ticks);
  }

  /** Start timecode offset of the sequence in ticks (Number). */
  function zeroTicks(seq) {
    return P.attempt(function () {
      return Number(seq.zeroPoint) || 0;
    }, 0);
  }

  /** Timecode as the timeline shows it: display format + the sequence's start timecode offset. */
  function displayTc(seq, sec) {
    return P.tc(seq, Number(sec) + P.ticksToSec(zeroTicks(seq)));
  }

  function describeTime(seq, ticks) {
    var sec = P.ticksToSec(ticks);
    return {
      seconds: P.r(sec),
      frame: P.secToFrames(seq, sec),
      timecode: displayTc(seq, sec)
    };
  }

  function position(seq) {
    var d = describeTime(seq, playheadTicks(seq));
    d.sequence_id = String(seq.sequenceID);
    d.sequence_name = seq.name;
    d.fps = P.fps(seq);
    d.duration = P.r(P.ticksToSec(seq.end));
    return d;
  }

  /** Move the playhead to a frame-snapped tick position (never below 0). */
  function moveTo(seq, ticks) {
    var ft = P.frameTicks(seq);
    var snapped = Math.round(Number(ticks) / ft) * ft;
    if (snapped < 0) {
      snapped = 0;
    }
    seq.setPlayerPosition(String(snapped));
    return snapped;
  }

  P.fn.get_playhead_position = function (a) {
    return position(P.seq(a));
  };

  P.fn.set_playhead_position = function (a) {
    var seq = P.seq(a);
    var sec = Number(P.need(a, "time"));
    if (isNaN(sec) || sec < 0) {
      P.fail("time must be a number of seconds >= 0.", "BAD_ARGS");
    }
    moveTo(seq, sec * P.TICKS);
    return position(seq);
  };

  /** Digits of a timecode without separators and leading zeros, to compare two spellings. */
  function tcDigits(tc) {
    var d = String(tc).replace(/[^0-9]/g, "").replace(/^0+/, "");
    return d === "" ? "0" : d;
  }

  P.fn.set_playhead_timecode = function (a) {
    var seq = P.seq(a);
    var tc = P.trim(P.need(a, "timecode"));
    var zero = zeroTicks(seq);
    var qs, before, parsed, out;
    if (!/[0-9]/.test(tc)) {
      P.fail('timecode must look like "00:00:04:10".', "BAD_ARGS");
    }
    qs = P.qeSeq(seq);
    before = playheadTicks(seq);
    // QE parses the string in the sequence's display format, but as a plain duration from zero:
    // it ignores the sequence's start timecode. Let it parse, then take the start offset off.
    qs.setCTI(tc);
    parsed = playheadTicks(seq);
    if (tcDigits(P.tc(seq, P.ticksToSec(parsed))) !== tcDigits(tc)) {
      seq.setPlayerPosition(String(before));
      P.fail('"' + tc + '" is not a valid timecode for this sequence (expected the form ' + displayTc(seq, 0) + ").", "BAD_ARGS");
    }
    if (parsed - zero < 0) {
      seq.setPlayerPosition(String(before));
      P.fail(tc + " is before the start of the sequence (" + displayTc(seq, 0) + ").", "BAD_ARGS");
    }
    if (zero !== 0) {
      moveTo(seq, parsed - zero);
    }
    out = position(seq);
    out.requested_timecode = tc;
    return out;
  };

  P.fn.move_playhead_by_frames = function (a) {
    var seq = P.seq(a);
    var frames = Number(P.need(a, "frames"));
    var before, out;
    if (isNaN(frames) || Math.round(frames) !== frames) {
      P.fail("frames must be a whole number.", "BAD_ARGS");
    }
    before = playheadTicks(seq);
    moveTo(seq, before + frames * P.frameTicks(seq));
    out = position(seq);
    out.frames_moved = Math.round((playheadTicks(seq) - before) / P.frameTicks(seq));
    return out;
  };

  P.fn.go_to_sequence_start = function (a) {
    var seq = P.seq(a);
    moveTo(seq, 0);
    return position(seq);
  };

  P.fn.go_to_sequence_end = function (a) {
    var seq = P.seq(a);
    moveTo(seq, Number(seq.end));
    return position(seq);
  };

  // ---- edit points ---------------------------------------------------------------------
  function scopeTypes(a) {
    var s = P.has(a, "track_type") ? P.lower(a.track_type) : "both";
    if (s === "both" || s === "all") {
      return ["video", "audio"];
    }
    return [P.trackType(s)];
  }

  /** Distinct clip boundaries, sorted: [{ticks, video_tracks: [], audio_tracks: []}]. */
  function editPoints(seq, a) {
    var types = scopeTypes(a);
    var targetedOnly = !!a.targeted_only;
    var byTicks = {};
    var list = [];
    var ti, coll, i, j, tr, type;

    function add(ticks, tt, index) {
      var key = String(ticks);
      var e = byTicks[key];
      var arr;
      if (!e) {
        e = { ticks: Number(ticks), video_tracks: [], audio_tracks: [] };
        byTicks[key] = e;
        list.push(e);
      }
      arr = tt === "video" ? e.video_tracks : e.audio_tracks;
      if (P.indexOf(arr, index) < 0) {
        arr.push(index);
      }
    }

    for (ti = 0; ti < types.length; ti++) {
      type = types[ti];
      coll = P.tracks(seq, type);
      for (i = 0; i < coll.numTracks; i++) {
        tr = coll[i];
        if (targetedOnly && !tr.isTargeted()) {
          continue;
        }
        for (j = 0; j < tr.clips.numItems; j++) {
          add(tr.clips[j].start.ticks, type, i);
          add(tr.clips[j].end.ticks, type, i);
        }
      }
    }
    list.sort(function (x, y) {
      return x.ticks - y.ticks;
    });
    return list;
  }

  function describePoint(seq, e) {
    var d = describeTime(seq, e.ticks);
    d.video_tracks = e.video_tracks;
    d.audio_tracks = e.audio_tracks;
    return d;
  }

  P.fn.list_edit_points = function (a) {
    var seq = P.seq(a);
    var pts = editPoints(seq, a);
    return {
      sequence_id: String(seq.sequenceID),
      targeted_only: !!a.targeted_only,
      count: pts.length,
      edit_points: P.map(pts, function (e) {
        return describePoint(seq, e);
      })
    };
  };

  function jump(a, direction) {
    var seq = P.seq(a);
    var pts = editPoints(seq, a);
    var cur = playheadTicks(seq);
    var tol = P.frameTicks(seq) / 2;
    var hit = null;
    var i, out;
    if (direction > 0) {
      for (i = 0; i < pts.length; i++) {
        if (pts[i].ticks > cur + tol) {
          hit = pts[i];
          break;
        }
      }
    } else {
      for (i = pts.length - 1; i >= 0; i--) {
        if (pts[i].ticks < cur - tol) {
          hit = pts[i];
          break;
        }
      }
    }
    if (hit) {
      moveTo(seq, hit.ticks);
    }
    out = position(seq);
    out.moved = !!hit;
    out.from = P.r(P.ticksToSec(cur));
    out.edit_point = hit ? describePoint(seq, hit) : null;
    return out;
  }

  P.fn.go_to_next_edit_point = function (a) {
    return jump(a, 1);
  };

  P.fn.go_to_previous_edit_point = function (a) {
    return jump(a, -1);
  };

  P.fn.get_clips_at_playhead = function (a) {
    var seq = P.seq(a);
    var types = scopeTypes(a);
    var ticks = P.has(a, "time") ? Math.round(Number(a.time) * P.TICKS) : playheadTicks(seq);
    var clips = [];
    var ti, coll, k, i, j, tr, c, d, speed;
    for (ti = 0; ti < types.length; ti++) {
      coll = P.tracks(seq, types[ti]);
      for (k = 0; k < coll.numTracks; k++) {
        // Topmost video track first (that is the one you see); audio in track order.
        i = types[ti] === "video" ? coll.numTracks - 1 - k : k;
        tr = coll[i];
        for (j = 0; j < tr.clips.numItems; j++) {
          c = tr.clips[j];
          if (Number(c.start.ticks) <= ticks && ticks < Number(c.end.ticks)) {
            d = P.describeClip(c, types[ti], i, j);
            speed = Number(d.speed) || 1;
            d.track_name = tr.name;
            d.offset = P.r(P.ticksToSec(ticks - Number(c.start.ticks)));
            d.source_time = P.r(Number(d.in_point) + d.offset * speed);
            clips.push(d);
            break;
          }
        }
      }
    }
    return {
      sequence_id: String(seq.sequenceID),
      time: P.r(P.ticksToSec(ticks)),
      frame: P.secToFrames(seq, P.ticksToSec(ticks)),
      timecode: displayTc(seq, P.ticksToSec(ticks)),
      count: clips.length,
      clips: clips
    };
  };

  P.fn.go_to_clip = function (a) {
    var seq = P.seq(a);
    var ref = P.clipRef(seq, a);
    var edge = P.has(a, "edge") ? P.lower(a.edge) : "start";
    var s = Number(ref.clip.start.ticks);
    var e = Number(ref.clip.end.ticks);
    var ticks, out;
    if (edge === "start") {
      ticks = s;
    } else if (edge === "end") {
      ticks = e;
    } else if (edge === "last_frame") {
      ticks = Math.max(s, e - P.frameTicks(seq));
    } else if (edge === "middle") {
      ticks = s + (e - s) / 2;
    } else {
      P.fail('edge must be "start", "end", "last_frame" or "middle".', "BAD_ARGS");
    }
    moveTo(seq, ticks);
    out = position(seq);
    out.edge = edge;
    out.clip = P.describeRef(ref);
    return out;
  };

  // ---- playback ------------------------------------------------------------------------
  P.fn.play_timeline = function (a) {
    var seq = P.seq(a);
    var q = P.qe();
    var out;
    P.activate(seq);
    if (P.has(a, "from")) {
      moveTo(seq, Number(a.from) * P.TICKS);
    }
    out = position(seq);
    q.startPlayback();
    out.playing = true;
    return out;
  };

  P.fn.stop_playback = function (a) {
    var seq = P.seq(a);
    var q = P.qe();
    var out;
    q.stopPlayback();
    out = position(seq);
    out.playing = false;
    return out;
  };

  // ---- source monitor ------------------------------------------------------------------
  function sourceState() {
    var sm = app.sourceMonitor;
    var item = P.attempt(function () {
      return sm.getProjectItem();
    }, null);
    var pos = P.attempt(function () {
      return sm.getPosition();
    }, null);
    var out = { loaded: !!item, item: null, position: null };
    var id;
    if (item) {
      // A file opened straight from disk is not a project item: its nodeId is all zeros.
      id = P.attempt(function () {
        return String(item.nodeId);
      }, null);
      out.in_project = !!id && !/^0+$/.test(id);
      out.item = {
        item_id: out.in_project ? id : null,
        name: P.attempt(function () {
          return item.name;
        }, null),
        media_path: P.attempt(function () {
          return item.getMediaPath() || null;
        }, null)
      };
      out.position = pos ? P.sec(pos) : null;
    }
    return out;
  }

  P.fn.get_source_monitor_state = function () {
    P.project();
    return sourceState();
  };

  P.fn.open_in_source_monitor = function (a) {
    var item = P.item(a);
    var out;
    if (item.type === ProjectItemType.BIN || item.type === ProjectItemType.ROOT) {
      P.fail('"' + item.name + '" is a bin; the Source Monitor opens clips and sequences.', "BAD_ARGS");
    }
    app.sourceMonitor.openProjectItem(item);
    out = sourceState();
    if (!out.loaded || out.item.item_id !== String(item.nodeId)) {
      P.fail('Premiere did not open "' + item.name + '" in the Source Monitor.', "FAILED");
    }
    return out;
  };

  P.fn.open_file_in_source_monitor = function (a) {
    var path = P.requireFile(P.need(a, "path"));
    var want = P.lower(path.split("/").pop());
    var out;
    P.project();
    app.sourceMonitor.openFilePath(path);
    out = sourceState();
    if (!out.loaded || P.lower(P.fsPath(out.item.media_path || out.item.name || "")).split("/").pop() !== want) {
      P.fail("Premiere did not open " + path + " in the Source Monitor.", "FAILED");
    }
    out.path = path;
    return out;
  };

  P.fn.close_source_monitor_clip = function () {
    var before, out;
    P.project();
    before = sourceState();
    if (before.loaded) {
      app.sourceMonitor.closeClip();
    }
    out = sourceState();
    out.closed = before.loaded ? before.item : null;
    return out;
  };

  P.fn.close_all_source_monitor_clips = function () {
    var before, out;
    P.project();
    before = sourceState();
    app.sourceMonitor.closeAllClips();
    out = sourceState();
    out.was_loaded = before.loaded;
    return out;
  };

  P.fn.play_source_monitor = function (a) {
    var speed = P.has(a, "speed") ? Number(a.speed) : 1;
    var out;
    P.project();
    if (isNaN(speed)) {
      P.fail("speed must be a number.", "BAD_ARGS");
    }
    out = sourceState();
    if (!out.loaded) {
      P.fail("The Source Monitor is empty. Open a clip with open_in_source_monitor first.", "NOT_FOUND");
    }
    app.sourceMonitor.play(speed);
    out.speed = speed;
    out.playing = speed !== 0;
    return out;
  };
})();
