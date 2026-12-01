/*
 * mcp-premiere-pro host library - group "tracks": add, delete, rename, lock, mute, target and
 * read the tracks of a sequence.
 *
 * Verified on Premiere Pro 26.5.2:
 *   - track.setMute(0|1) / setLocked(0|1) / setTargeted(bool, true) work for video and audio and
 *     are read back by isMuted() / isLocked() / isTargeted(). A muted video track = eye off.
 *   - sync lock, rename, add and delete exist only in the QE DOM.
 *   - a QE sequence object goes stale after addTracks / removeVideoTrack: always fetch a new one.
 *   - qeSeq.addTracks(nVideo, videoInsertIndex, nAudio, audioType, audioInsertIndex, 0, 0, 0):
 *     the index is where the first new track lands; an index above the track count throws.
 *   - qeSeq.removeVideoTrack(i) / removeAudioTrack(i) delete a track with its clips, even a locked
 *     one, and silently do nothing for the last track of a type.
 *   - clip.remove() on a locked track returns true and removes nothing.
 *   - qeSeq.muteTracks / lockTracks / syncLockTracks throw for every argument tried: not used.
 */
(function () {
  var P = $._pmcp;

  // ---- private helpers -----------------------------------------------------------------
  /** A fresh QE sequence object (activates the sequence). Never cache it across track add/remove. */
  function qseq(seq) {
    return P.qeSeq(seq);
  }

  function qtrack(qs, type, index) {
    return type === "video" ? qs.getVideoTrackAt(index) : qs.getAudioTrackAt(index);
  }

  function scopeTypes(a) {
    var s = P.has(a, "track_type") ? P.lower(a.track_type) : "both";
    if (s === "both" || s === "all") {
      return ["video", "audio"];
    }
    return [P.trackType(s)];
  }

  function trackArgs(seq, a) {
    var type = P.trackType(P.need(a, "track_type"));
    var index = Number(P.need(a, "track_index"));
    var track = P.track(seq, type, index);
    return { type: type, index: index, track: track };
  }

  function label(type, index) {
    return (type === "video" ? "V" : "A") + (index + 1);
  }

  function describeTrack(seq, qs, type, index) {
    var tr = P.tracks(seq, type)[index];
    var n = tr.clips.numItems;
    var qt = qs ? qtrack(qs, type, index) : null;
    return {
      track_type: type,
      track_index: index,
      label: label(type, index),
      name: tr.name,
      track_id: tr.id,
      clip_count: n,
      transition_count: P.attempt(function () {
        return tr.transitions.numItems;
      }, 0),
      empty: n === 0,
      locked: !!tr.isLocked(),
      muted: !!tr.isMuted(),
      targeted: !!tr.isTargeted(),
      sync_locked: qt
        ? P.attempt(function () {
            return !!qt.isSyncLocked();
          }, null)
        : null,
      end: n > 0 ? P.sec(tr.clips[n - 1].end) : 0
    };
  }

  /** Gaps of a track from its clips (time order): before the first clip and between clips. */
  function trackGaps(seq, tr, minDuration, includeLeading) {
    var tol = P.frameTicks(seq) / 2;
    var min = Math.max(tol, Number(minDuration || 0) * P.TICKS);
    var gaps = [];
    var cursor = 0;
    var i, s, e;
    for (i = 0; i < tr.clips.numItems; i++) {
      s = Number(tr.clips[i].start.ticks);
      e = Number(tr.clips[i].end.ticks);
      if (s - cursor >= min && (cursor > 0 || includeLeading)) {
        gaps.push({
          start: P.r(P.ticksToSec(cursor)),
          end: P.r(P.ticksToSec(s)),
          duration: P.r(P.ticksToSec(s - cursor)),
          before_clip_index: i
        });
      }
      if (e > cursor) {
        cursor = e;
      }
    }
    return gaps;
  }

  function sumDurations(list) {
    var total = 0;
    var i;
    for (i = 0; i < list.length; i++) {
      total += list[i].duration;
    }
    return P.r(total);
  }

  /** Indices of the tracks of one type for which test(track) is true. */
  function indicesWhere(seq, type, test) {
    var coll = P.tracks(seq, type);
    var out = [];
    var i;
    for (i = 0; i < coll.numTracks; i++) {
      if (test(coll[i])) {
        out.push(i);
      }
    }
    return out;
  }

  function trackIds(seq, type) {
    var coll = P.tracks(seq, type);
    var out = [];
    var i;
    for (i = 0; i < coll.numTracks; i++) {
      out.push(coll[i].id);
    }
    return out;
  }

  function counts(seq) {
    return { video_tracks: seq.videoTracks.numTracks, audio_tracks: seq.audioTracks.numTracks };
  }

  // ---- reads ---------------------------------------------------------------------------
  P.fn.list_tracks = function (a) {
    var seq = P.seq(a);
    var types = scopeTypes(a);
    var qs = qseq(seq);
    var out = { sequence_id: String(seq.sequenceID), sequence_name: seq.name, video_tracks: seq.videoTracks.numTracks, audio_tracks: seq.audioTracks.numTracks };
    var ti, i, coll, list;
    for (ti = 0; ti < types.length; ti++) {
      coll = P.tracks(seq, types[ti]);
      list = [];
      for (i = 0; i < coll.numTracks; i++) {
        list.push(describeTrack(seq, qs, types[ti], i));
      }
      out[types[ti]] = list;
    }
    return out;
  };

  P.fn.get_track_info = function (a) {
    var seq = P.seq(a);
    var ref = trackArgs(seq, a);
    var out = describeTrack(seq, qseq(seq), ref.type, ref.index);
    var total = 0;
    var i;
    for (i = 0; i < ref.track.clips.numItems; i++) {
      total += Number(ref.track.clips[i].duration.ticks);
    }
    out.sequence_id = String(seq.sequenceID);
    out.clips_duration = P.r(P.ticksToSec(total));
    out.gaps = trackGaps(seq, ref.track, 0, true);
    out.gap_count = out.gaps.length;
    out.gaps_duration = sumDurations(out.gaps);
    return out;
  };

  P.fn.list_track_clips = function (a) {
    var seq = P.seq(a);
    var ref = trackArgs(seq, a);
    var from = P.has(a, "from") ? Number(a.from) * P.TICKS : null;
    var to = P.has(a, "to") ? Number(a.to) * P.TICKS : null;
    var clips = [];
    var i, c;
    for (i = 0; i < ref.track.clips.numItems; i++) {
      c = ref.track.clips[i];
      if (from !== null && Number(c.end.ticks) <= from) {
        continue;
      }
      if (to !== null && Number(c.start.ticks) >= to) {
        continue;
      }
      clips.push(P.describeClip(c, ref.type, ref.index, i));
    }
    return {
      sequence_id: String(seq.sequenceID),
      track_type: ref.type,
      track_index: ref.index,
      track_name: ref.track.name,
      total_clips: ref.track.clips.numItems,
      count: clips.length,
      clips: clips
    };
  };

  P.fn.get_track_gaps = function (a) {
    var seq = P.seq(a);
    var ref = trackArgs(seq, a);
    var gaps = trackGaps(seq, ref.track, a.min_duration, !(a.include_leading === false));
    return {
      sequence_id: String(seq.sequenceID),
      track_type: ref.type,
      track_index: ref.index,
      track_name: ref.track.name,
      count: gaps.length,
      total_duration: sumDurations(gaps),
      gaps: gaps
    };
  };

  P.fn.get_targeted_tracks = function (a) {
    var seq = P.seq(a);
    function targeted(type) {
      var coll = P.tracks(seq, type);
      return P.map(
        indicesWhere(seq, type, function (tr) {
          return !!tr.isTargeted();
        }),
        function (i) {
          return { track_index: i, label: label(type, i), name: coll[i].name };
        }
      );
    }
    return { sequence_id: String(seq.sequenceID), video: targeted("video"), audio: targeted("audio") };
  };

  // ---- add / delete --------------------------------------------------------------------
  // qeSeq.addTracks audio type numbers (found by exporting each as FCP XML).
  var AUDIO_TYPES = { standard: 1, mono: 0, "5.1": 2, adaptive: 3 };

  function addTracks(a, type) {
    var seq = P.seq(a);
    var count = P.has(a, "count") ? Number(a.count) : 1;
    var coll = P.tracks(seq, type);
    var before = coll.numTracks;
    var at = P.has(a, "insert_at") ? Number(a.insert_at) : before;
    var channel = P.has(a, "channel_type") ? P.lower(a.channel_type) : "standard";
    var oldIds = trackIds(seq, type);
    var added = [];
    var qs, i, out;
    if (isNaN(count) || count < 1 || Math.round(count) !== count) {
      P.fail("count must be a whole number >= 1.", "BAD_ARGS");
    }
    if (isNaN(at) || at < 0 || at > before) {
      P.fail("insert_at must be between 0 and " + before + " (the current number of " + type + " tracks).", "BAD_ARGS");
    }
    if (type === "audio" && typeof AUDIO_TYPES[channel] === "undefined") {
      P.fail('channel_type must be "standard", "mono", "5.1" or "adaptive".', "BAD_ARGS");
    }
    qs = qseq(seq);
    if (type === "video") {
      qs.addTracks(count, at, 0, 0, 0, 0, 0, 0);
    } else {
      qs.addTracks(0, 0, count, AUDIO_TYPES[channel], at, 0, 0, 0);
    }
    coll = P.tracks(seq, type);
    for (i = 0; i < coll.numTracks; i++) {
      if (P.indexOf(oldIds, coll[i].id) < 0) {
        added.push({ track_index: i, label: label(type, i), name: coll[i].name, track_id: coll[i].id });
      }
    }
    if (coll.numTracks !== before + count) {
      P.fail("Premiere added " + (coll.numTracks - before) + " of " + count + " requested " + type + " track(s).", "FAILED", { added: added });
    }
    out = counts(seq);
    out.sequence_id = String(seq.sequenceID);
    out.track_type = type;
    out.added = added;
    if (type === "audio") {
      out.channel_type = channel;
    }
    return out;
  }

  P.fn.add_video_tracks = function (a) {
    return addTracks(a, "video");
  };

  P.fn.add_audio_tracks = function (a) {
    return addTracks(a, "audio");
  };

  P.fn.delete_track = function (a) {
    var seq = P.seq(a);
    var ref = trackArgs(seq, a);
    var coll = P.tracks(seq, ref.type);
    var before = coll.numTracks;
    var deleted = { track_type: ref.type, track_index: ref.index, name: ref.track.name, track_id: ref.track.id, clip_count: ref.track.clips.numItems };
    var qs, out;
    if (before <= 1) {
      P.fail("A sequence keeps at least one " + ref.type + " track; the last one cannot be deleted.", "UNSUPPORTED");
    }
    if (ref.track.isLocked()) {
      P.fail(label(ref.type, ref.index) + " is locked. Unlock it with set_track_lock first.", "FAILED");
    }
    qs = qseq(seq);
    if (ref.type === "video") {
      qs.removeVideoTrack(ref.index);
    } else {
      qs.removeAudioTrack(ref.index);
    }
    if (P.tracks(seq, ref.type).numTracks !== before - 1 || P.indexOf(trackIds(seq, ref.type), deleted.track_id) >= 0) {
      P.fail("Premiere did not delete " + label(ref.type, ref.index) + ".", "FAILED");
    }
    out = counts(seq);
    out.sequence_id = String(seq.sequenceID);
    out.deleted = deleted;
    return out;
  };

  P.fn.remove_empty_tracks = function (a) {
    var seq = P.seq(a);
    var types = scopeTypes(a);
    var v0 = seq.videoTracks.numTracks;
    var a0 = seq.audioTracks.numTracks;
    var out;
    if (P.indexOf(types, "video") >= 0) {
      qseq(seq).removeEmptyVideoTracks();
    }
    if (P.indexOf(types, "audio") >= 0) {
      qseq(seq).removeEmptyAudioTracks();
    }
    out = counts(seq);
    out.sequence_id = String(seq.sequenceID);
    out.removed_video = v0 - seq.videoTracks.numTracks;
    out.removed_audio = a0 - seq.audioTracks.numTracks;
    return out;
  };

  P.fn.clear_track = function (a) {
    var seq = P.seq(a);
    var ref = trackArgs(seq, a);
    var before = ref.track.clips.numItems;
    var guard = before + 5;
    var out;
    if (ref.track.isLocked()) {
      P.fail(label(ref.type, ref.index) + " is locked. Unlock it with set_track_lock first.", "FAILED");
    }
    while (ref.track.clips.numItems > 0 && guard > 0) {
      guard--;
      ref.track.clips[ref.track.clips.numItems - 1].remove(false, false);
    }
    out = describeTrack(seq, null, ref.type, ref.index);
    out.sequence_id = String(seq.sequenceID);
    out.removed = before - ref.track.clips.numItems;
    if (ref.track.clips.numItems > 0) {
      P.fail("Premiere left " + ref.track.clips.numItems + " clip(s) on " + label(ref.type, ref.index) + ".", "FAILED", out);
    }
    delete out.sync_locked;
    return out;
  };

  // ---- single-track state --------------------------------------------------------------
  function stateResult(seq, ref) {
    var out = describeTrack(seq, qseq(seq), ref.type, ref.index);
    out.sequence_id = String(seq.sequenceID);
    return out;
  }

  P.fn.rename_track = function (a) {
    var seq = P.seq(a);
    var ref = trackArgs(seq, a);
    var name = String(P.need(a, "name"));
    var old = ref.track.name;
    var out;
    if (P.trim(name) === "") {
      P.fail("name must not be empty.", "BAD_ARGS");
    }
    qtrack(qseq(seq), ref.type, ref.index).setName(name);
    out = stateResult(seq, ref);
    out.old_name = old;
    if (out.name !== name) {
      P.fail("Premiere did not rename " + label(ref.type, ref.index) + ' (it is still "' + out.name + '").', "FAILED");
    }
    return out;
  };

  P.fn.set_track_mute = function (a) {
    var seq = P.seq(a);
    var ref = trackArgs(seq, a);
    var want = !!P.need(a, "muted");
    var out;
    ref.track.setMute(want ? 1 : 0);
    out = stateResult(seq, ref);
    if (out.muted !== want) {
      P.fail("Premiere did not change the mute state of " + label(ref.type, ref.index) + ".", "FAILED");
    }
    return out;
  };

  P.fn.set_track_lock = function (a) {
    var seq = P.seq(a);
    var ref = trackArgs(seq, a);
    var want = !!P.need(a, "locked");
    var out;
    ref.track.setLocked(want ? 1 : 0);
    out = stateResult(seq, ref);
    if (out.locked !== want) {
      P.fail("Premiere did not change the lock state of " + label(ref.type, ref.index) + ".", "FAILED");
    }
    return out;
  };

  P.fn.set_track_sync_lock = function (a) {
    var seq = P.seq(a);
    var ref = trackArgs(seq, a);
    var want = !!P.need(a, "sync_locked");
    var out;
    qtrack(qseq(seq), ref.type, ref.index).setSyncLock(want);
    out = stateResult(seq, ref);
    if (out.sync_locked !== want) {
      P.fail("Premiere did not change the sync lock of " + label(ref.type, ref.index) + ".", "FAILED");
    }
    return out;
  };

  P.fn.set_track_target = function (a) {
    var seq = P.seq(a);
    var ref = trackArgs(seq, a);
    var want = !!P.need(a, "targeted");
    var out;
    ref.track.setTargeted(want, true);
    out = stateResult(seq, ref);
    if (out.targeted !== want) {
      P.fail("Premiere did not change the targeting of " + label(ref.type, ref.index) + ".", "FAILED");
    }
    return out;
  };

  // ---- all-track state -----------------------------------------------------------------
  function setAll(a, key, apply, read) {
    var seq = P.seq(a);
    var want = !!P.need(a, key);
    var types = scopeTypes(a);
    var out = { sequence_id: String(seq.sequenceID) };
    var changed = 0;
    var ti, coll, i;
    for (ti = 0; ti < types.length; ti++) {
      coll = P.tracks(seq, types[ti]);
      for (i = 0; i < coll.numTracks; i++) {
        if (!!read(coll[i]) !== want) {
          apply(coll[i], want);
          changed++;
        }
      }
    }
    out[key] = want;
    out.changed = changed;
    out.video = indicesWhere(seq, "video", read);
    out.audio = indicesWhere(seq, "audio", read);
    out.video_tracks = seq.videoTracks.numTracks;
    out.audio_tracks = seq.audioTracks.numTracks;
    return out;
  }

  function isTargeted(tr) {
    return !!tr.isTargeted();
  }
  function isLocked(tr) {
    return !!tr.isLocked();
  }
  function isMuted(tr) {
    return !!tr.isMuted();
  }

  P.fn.set_all_tracks_target = function (a) {
    return setAll(
      a,
      "targeted",
      function (tr, v) {
        tr.setTargeted(v, true);
      },
      isTargeted
    );
  };

  P.fn.set_all_tracks_lock = function (a) {
    return setAll(
      a,
      "locked",
      function (tr, v) {
        tr.setLocked(v ? 1 : 0);
      },
      isLocked
    );
  };

  P.fn.set_all_tracks_mute = function (a) {
    return setAll(
      a,
      "muted",
      function (tr, v) {
        tr.setMute(v ? 1 : 0);
      },
      isMuted
    );
  };

  P.fn.set_all_tracks_sync_lock = function (a) {
    var seq = P.seq(a);
    var want = !!P.need(a, "sync_locked");
    var types = scopeTypes(a);
    var qs = qseq(seq);
    var out = { sequence_id: String(seq.sequenceID), sync_locked: want, changed: 0, video: [], audio: [] };
    var all = ["video", "audio"];
    var ti, i, n, qt;
    for (ti = 0; ti < all.length; ti++) {
      n = P.tracks(seq, all[ti]).numTracks;
      for (i = 0; i < n; i++) {
        qt = qtrack(qs, all[ti], i);
        if (P.indexOf(types, all[ti]) >= 0 && !!qt.isSyncLocked() !== want) {
          qt.setSyncLock(want);
          out.changed++;
        }
        if (qt.isSyncLocked()) {
          out[all[ti]].push(i);
        }
      }
    }
    out.video_tracks = seq.videoTracks.numTracks;
    out.audio_tracks = seq.audioTracks.numTracks;
    return out;
  };

  P.fn.solo_audio_track = function (a) {
    var seq = P.seq(a);
    var index = Number(P.need(a, "track_index"));
    var solo = !(a.solo === false);
    var coll = seq.audioTracks;
    var i;
    P.track(seq, "audio", index);
    for (i = 0; i < coll.numTracks; i++) {
      coll[i].setMute(solo && i !== index ? 1 : 0);
    }
    return {
      sequence_id: String(seq.sequenceID),
      solo: solo,
      track_index: index,
      track_name: coll[index].name,
      muted: indicesWhere(seq, "audio", isMuted),
      audible: indicesWhere(seq, "audio", function (tr) {
        return !tr.isMuted();
      }),
      audio_tracks: coll.numTracks
    };
  };
})();
