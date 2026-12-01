/*
 * mcp-premiere-pro host library - group "assembly" (composite editing workflows).
 * The workflows themselves run on the server (src/tools/assembly.ts) and call other groups'
 * host functions one small step at a time. Only three private readers/creators live here.
 */
(function () {
  var P = $._pmcp;

  function point(item, which, code) {
    return P.attempt(function () {
      var t = which === "in" ? item.getInPoint(code) : item.getOutPoint(code);
      return t ? P.r(Number(t.ticks) / P.TICKS) : null;
    }, null);
  }

  function describeSource(it, path) {
    var d = P.describeItem(it, path);
    d.video_in = point(it, "in", 1);
    d.video_out = point(it, "out", 1);
    d.audio_in = point(it, "in", 2);
    d.audio_out = point(it, "out", 2);
    return d;
  }

  /**
   * Items for a workflow, in Project-panel (DOM) order: item_ids as given, or the children of a bin
   * (recursive optional), optionally filtered by a case-insensitive name substring. Bins are skipped.
   */
  P.fn._assembly_items = function (a) {
    var out = [];
    var ids, i, it, root, needle;
    P.project();
    if (P.has(a, "item_ids")) {
      ids = a.item_ids;
      for (i = 0; i < ids.length; i++) {
        it = P.item({ item_id: ids[i] });
        if (it.type !== ProjectItemType.BIN) {
          out.push(describeSource(it));
        }
      }
      return { items: out };
    }
    root = P.bin(a);
    needle = P.has(a, "name_contains") ? P.lower(a.name_contains) : null;
    P.walk(
      root,
      function (x, path) {
        if (x.type === ProjectItemType.BIN) {
          return;
        }
        if (needle !== null && P.lower(x.name).indexOf(needle) < 0) {
          return;
        }
        out.push(describeSource(x, path));
      },
      a.recursive ? 50 : 0
    );
    return { items: out };
  };

  /** One clip (clip_id or track_type+track_index+clip_index) or every clip of one track, with its media path. */
  P.fn._assembly_clips = function (a) {
    var seq = P.seq(a);
    var out = [];
    var tr, type, idx, j;
    function add(c, tt, ti, ci) {
      var d = P.describeClip(c, tt, ti, ci);
      d.media_path = P.attempt(function () {
        return c.projectItem ? String(c.projectItem.getMediaPath() || "") : "";
      }, "");
      out.push(d);
    }
    if (P.has(a, "clip_id") || P.has(a, "clip_index")) {
      var ref = P.clipRef(seq, a);
      add(ref.clip, ref.track_type, ref.track_index, ref.clip_index);
    } else {
      type = P.trackType(P.need(a, "track_type"));
      idx = Number(P.need(a, "track_index"));
      tr = P.track(seq, type, idx);
      for (j = 0; j < tr.clips.numItems; j++) {
        add(tr.clips[j], type, idx, j);
      }
    }
    return { sequence: P.describeSeq(seq), clips: out };
  };

  /**
   * New sequence whose settings match one project item (createNewSequenceFromClips), emptied again
   * so the workflow can place exactly what it wants.
   */
  P.fn._assembly_new_sequence = function (a) {
    var proj = P.project();
    var name = String(P.need(a, "name"));
    var it = P.item({ item_id: P.need(a, "item_id") });
    var seq = proj.createNewSequenceFromClips(name, [it], proj.rootItem);
    var ids = [];
    var left = 0;
    if (!seq || !seq.sequenceID) {
      P.fail("Premiere Pro did not create the sequence.", "FAILED");
    }
    P.eachClip(seq, function (c) {
      ids.push(c);
    });
    P.each(ids, function (c) {
      c.remove(false, false);
    });
    P.eachClip(seq, function () {
      left++;
    });
    if (left > 0) {
      P.fail("Could not empty the new sequence (" + left + " clips left).", "FAILED");
    }
    P.activate(seq);
    return P.describeSeq(seq);
  };
})();
