/*
 * mcp-premiere-pro host library - group "review": read-only collectors.
 *
 * Each function reads everything one review tool needs in ONE host call and returns plain data.
 * All analysis (gaps, flash frames, sync, statistics, report formatting) happens in TypeScript
 * (src/lib/review-*.ts). Nothing here changes the project and nothing calls the QE DOM.
 *
 * Notes:
 *   - track.clips is not kept in time order after edits; the server sorts by start time.
 *   - Project item in/out (getInPoint/getOutPoint) is reported per media type code
 *     (1 = video, 2 = audio) and is the media range unless the item has its own in/out set.
 */
(function () {
  var P = $._pmcp;

  function secOf(fn) {
    return P.attempt(function () {
      var t = fn();
      return t ? P.r(Number(t.ticks) / P.TICKS) : null;
    }, null);
  }

  function itemInfo(it) {
    return {
      item_id: String(it.nodeId),
      name: it.name,
      media_path: P.attempt(function () {
        return it.getMediaPath() || null;
      }, null),
      offline: P.attempt(function () {
        return !!it.isOffline();
      }, false),
      is_sequence: P.attempt(function () {
        return !!it.isSequence();
      }, false),
      video_in: secOf(function () {
        return it.getInPoint(1);
      }),
      video_out: secOf(function () {
        return it.getOutPoint(1);
      }),
      audio_in: secOf(function () {
        return it.getInPoint(2);
      }),
      audio_out: secOf(function () {
        return it.getOutPoint(2);
      })
    };
  }

  function settingsOf(seq) {
    var s = seq.getSettings();
    return {
      frame_width: s.videoFrameWidth,
      frame_height: s.videoFrameHeight,
      fps: P.r(P.TICKS / Number(s.videoFrameRate.ticks)),
      pixel_aspect_ratio: String(s.videoPixelAspectRatio),
      field_type_id: Number(s.videoFieldType),
      audio_sample_rate: Math.round(P.TICKS / Number(s.audioSampleRate.ticks)),
      audio_channel_type_id: Number(s.audioChannelType),
      audio_channel_count: Number(s.audioChannelCount)
    };
  }

  function linkedIds(c) {
    var out = [];
    var self = String(c.nodeId);
    var coll = P.attempt(function () {
      return c.getLinkedItems();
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

  /**
   * Everything about one sequence: settings, tracks with clips (raw, unsorted), markers and the
   * project items its clips use. Options: clips (default true), links (default true), markers
   * (default true).
   */
  P.fn.review_read_sequence = function (a) {
    var seq = P.seq(a);
    var withClips = a.clips !== false;
    var withLinks = a.links !== false;
    var withMarkers = a.markers !== false;
    var out = P.describeSeq(seq);
    var items = {};
    var types = ["video", "audio"];
    var ti, coll, i, j, tr, c, d, it, m, guard;
    out.frame_duration = P.r(Number(seq.timebase) / P.TICKS);
    out.settings = settingsOf(seq);
    out.tracks = [];
    out.markers = [];
    out.items = [];
    if (withClips) {
      for (ti = 0; ti < types.length; ti++) {
        coll = P.tracks(seq, types[ti]);
        for (i = 0; i < coll.numTracks; i++) {
          tr = coll[i];
          d = {
            track_type: types[ti],
            track_index: i,
            name: tr.name,
            locked: P.attempt(function () {
              return !!tr.isLocked();
            }, false),
            muted: P.attempt(function () {
              return !!tr.isMuted();
            }, false),
            clips: []
          };
          for (j = 0; j < tr.clips.numItems; j++) {
            c = tr.clips[j];
            it = P.attempt(function () {
              return c.projectItem || null;
            }, null);
            if (it && !items.hasOwnProperty("i" + String(it.nodeId))) {
              items["i" + String(it.nodeId)] = itemInfo(it);
            }
            d.clips.push({
              clip_id: String(c.nodeId),
              name: c.name,
              track_type: types[ti],
              track_index: i,
              clip_index: j,
              start: P.sec(c.start),
              end: P.sec(c.end),
              in_point: P.sec(c.inPoint),
              out_point: P.sec(c.outPoint),
              disabled: P.attempt(function () {
                return !!c.disabled;
              }, false),
              speed: P.attempt(function () {
                return c.getSpeed();
              }, 1),
              reversed: P.attempt(function () {
                return !!c.isSpeedReversed();
              }, false),
              item_id: it ? String(it.nodeId) : null,
              linked: withLinks ? linkedIds(c) : []
            });
          }
          out.tracks.push(d);
        }
      }
      for (i in items) {
        if (items.hasOwnProperty(i)) {
          out.items.push(items[i]);
        }
      }
    }
    if (withMarkers) {
      m = P.attempt(function () {
        return seq.markers.getFirstMarker();
      }, null);
      guard = 0;
      while (m && guard < 5000) {
        guard++;
        out.markers.push({
          marker_id: String(m.guid),
          name: String(m.name || ""),
          comments: String(m.comments || ""),
          type: String(m.type),
          start: P.sec(m.start),
          end: P.sec(m.end)
        });
        m = P.attempt(function () {
          return seq.markers.getNextMarker(m);
        }, null);
      }
    }
    return out;
  };

  /**
   * The whole project tree: every item with kind, path, media path, offline flag and in/out,
   * every sequence (described), and the ids of items used by any sequence's clips.
   */
  P.fn.review_read_project = function (a) {
    var proj = P.project();
    var items = [];
    var used = {};
    var usedList = [];
    var seqs = P.sequences();
    var seqOut = [];
    var limit = P.has(a, "max_items") ? Number(a.max_items) : 20000;
    var truncated = false;
    var i, d;
    P.walk(proj.rootItem, function (it, path, depth) {
      if (items.length >= limit) {
        truncated = true;
        return false;
      }
      var kind = P.itemKind(it);
      var e;
      if (kind === "bin") {
        e = { item_id: String(it.nodeId), name: it.name, kind: kind, path: path, depth: depth, children: it.children ? it.children.numItems : 0 };
      } else {
        e = itemInfo(it);
        e.kind = kind;
        e.path = path;
        e.depth = depth;
      }
      items.push(e);
    });
    for (i = 0; i < seqs.length; i++) {
      d = P.describeSeq(seqs[i]);
      d.clip_count = 0;
      (function (dd) {
        P.eachClip(seqs[i], function (c) {
          var id = P.attempt(function () {
            return c.projectItem ? String(c.projectItem.nodeId) : null;
          }, null);
          dd.clip_count++;
          if (id !== null && !used.hasOwnProperty("i" + id)) {
            used["i" + id] = true;
            usedList.push(id);
          }
        });
      })(d);
      seqOut.push(d);
    }
    return {
      project_name: proj.name,
      project_path: proj.path,
      items: items,
      truncated: truncated,
      sequences: seqOut,
      used_item_ids: usedList
    };
  };
})();
