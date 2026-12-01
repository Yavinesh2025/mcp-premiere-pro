/*
 * mcp-premiere-pro host library - group "items": the Project panel as a tree of bins and items.
 *
 * Facts verified live on Premiere Pro 26.5.2 are noted next to the code that relies on them.
 *
 * Not offered, on purpose (all tested live):
 *   - qe.project.newBlackVideo / newTransparentVideo return true and add an item that only the
 *     QE DOM can see: it never appears in rootItem.children nor in the Project panel selection,
 *     so no tool could return, move or delete it.
 *   - qe.project.newColorMatte and newUniversalCountingLeader open a modal dialog.
 *   - ProjectItem.deleteBin() on a clip returns true and deletes nothing (see deleteEntries).
 */
(function () {
  var P = $._pmcp;

  var VIDEO_EXT = "mp4 mov mxf avi mkv m4v mpg mpeg mpe m2v mts m2ts m2t ts wmv webm r3d braw ari crm 3gp 3g2 flv f4v vob dv hevc".split(" ");
  var AUDIO_EXT = "wav mp3 aac m4a aif aiff flac ogg wma ac3 bwf mp2 mka opus amr caf".split(" ");
  var IMAGE_EXT = "png jpg jpeg tif tiff psd ai eps bmp gif tga exr dpx heic heif webp svg ico cin dng crw nef cr2 cr3 arw raf".split(" ");
  var TEMP_BIN = "__pmcp_delete_tmp__";

  // ---- private helpers -----------------------------------------------------------------
  function root() {
    return P.project().rootItem;
  }
  function isBin(it) {
    return it.type === ProjectItemType.BIN;
  }
  function isRoot(it) {
    return it.type === ProjectItemType.ROOT;
  }
  function count(bin) {
    return bin.children ? bin.children.numItems : 0;
  }
  function mediaPath(it) {
    return P.attempt(function () {
      return it.getMediaPath() || "";
    }, "");
  }
  function extOf(it) {
    var mp = mediaPath(it);
    var m = /\.([A-Za-z0-9]{1,8})$/.exec(mp);
    return m ? P.lower(m[1]) : "";
  }
  /** video | audio | image | sequence | generated (no media file) | other | bin */
  function categoryOf(it, kind) {
    var e;
    if (kind === "bin" || kind === "root") {
      return "bin";
    }
    if (kind === "sequence") {
      return "sequence";
    }
    e = extOf(it);
    if (e === "") {
      return mediaPath(it) === "" ? "generated" : "other";
    }
    if (P.indexOf(VIDEO_EXT, e) >= 0) {
      return "video";
    }
    if (P.indexOf(AUDIO_EXT, e) >= 0) {
      return "audio";
    }
    if (P.indexOf(IMAGE_EXT, e) >= 0) {
      return "image";
    }
    return "other";
  }
  function normPath(p) {
    return P.lower(String(p).replace(/\\/g, "/").replace(/^\/\/\?\//, ""));
  }

  /** treePath is "(backslash)project.prproj(backslash)Bin(backslash)clip.mp4"; returns "Bin/clip.mp4", the real location. */
  function treeToPath(it) {
    var parts = String(it.treePath).replace(/^\\+/, "").split("\\");
    parts.shift();
    return parts.join("/");
  }
  /**
   * Search bins (smart bins) report type BIN. Verified live: their children are the matching
   * items themselves (same nodeId), whose treePath is their real location, so a search bin must
   * never be walked as if it contained them. An empty search bin is only recognisable by its
   * project metadata ("Search Bin" media type, English UI).
   */
  function isSmartBin(bin) {
    var base, meta;
    if (!isBin(bin)) {
      return false;
    }
    if (count(bin) > 0) {
      base = String(bin.treePath) + "\\";
      return String(bin.children[0].treePath).indexOf(base) !== 0;
    }
    meta = P.attempt(function () {
      return String(bin.getProjectMetadata());
    }, "");
    return /Column\.Intrinsic\.MediaType>\s*Search Bin\s*</.test(meta);
  }

  /**
   * Depth-first walk below `node`: cb(item, path, depth, parent). `prefix` is the path of `node`.
   * Return false to stop. Search bins met on the way are reported but not entered; when `node`
   * itself is a search bin its matches are visited with their real paths.
   */
  function walkFrom(node, prefix, cb, maxDepth) {
    var stop = false;
    function visit(n, pre, depth) {
      var i, child, p, num, smart;
      if (!n.children) {
        return;
      }
      smart = isSmartBin(n);
      if (smart && depth > 0) {
        return;
      }
      num = n.children.numItems;
      for (i = 0; i < num; i++) {
        if (stop) {
          return;
        }
        child = n.children[i];
        if (smart) {
          p = treeToPath(child);
        } else {
          p = pre ? pre + "/" + child.name : child.name;
        }
        if (cb(child, p, depth, n) === false) {
          stop = true;
          return;
        }
        if (!smart && isBin(child) && (typeof maxDepth === "undefined" || depth < maxDepth)) {
          visit(child, p, depth + 1);
        }
      }
    }
    visit(node, prefix || "", 0);
  }

  /** Where an item sits: {item, path, depth, parent, parent_path} or null. One walk. */
  function locate(id) {
    var out = null;
    var want = String(id);
    var parentPaths = {};
    parentPaths[String(root().nodeId)] = "";
    walkFrom(root(), "", function (it, path, depth, parent) {
      if (isBin(it)) {
        parentPaths[String(it.nodeId)] = path;
      }
      if (String(it.nodeId) === want) {
        out = { item: it, path: path, depth: depth, parent: parent, parent_path: parentPaths[String(parent.nodeId)] };
        return false;
      }
    });
    return out;
  }

  /** Index of the whole project: byId[nodeId] = {item, path, depth, parent}. */
  function indexTree() {
    var byId = {};
    walkFrom(root(), "", function (it, path, depth, parent) {
      byId["i" + String(it.nodeId)] = { item: it, path: path, depth: depth, parent: parent };
    });
    return byId;
  }
  function lookup(index, id) {
    var e = index["i" + String(id)];
    return e ? e : null;
  }

  /**
   * Resolve an item argument to its real place in the tree: {item, path, depth, parent, parent_path}.
   * P.item may hand back the copy of an item listed by a search bin; locate() finds the real one.
   */
  function resolve(a) {
    var it = P.item(a);
    var loc = locate(it.nodeId);
    if (!loc) {
      P.fail('The item "' + it.name + '" is not in the project tree.', "NOT_FOUND");
    }
    return loc;
  }
  /** Resolve a bin argument plus its path ("" for the root). */
  function binScope(a) {
    var bin = P.bin(a);
    var loc;
    if (isRoot(bin)) {
      return { bin: bin, path: "", smart: false };
    }
    loc = locate(bin.nodeId);
    if (!loc) {
      P.fail('The bin "' + bin.name + '" is not in the project tree.', "NOT_FOUND");
    }
    return { bin: loc.item, path: loc.path, smart: isSmartBin(loc.item) };
  }
  /** Same, for tools that put things into the bin: a search bin cannot hold items. */
  function realBinScope(a) {
    var scope = binScope(a);
    if (scope.smart) {
      P.fail('"' + scope.path + '" is a search bin: it only shows items that live elsewhere and cannot contain anything.', "BAD_ARGS");
    }
    return scope;
  }
  function describe(it, path) {
    var d = P.describeItem(it, path);
    if (d.kind === "bin" && isSmartBin(it)) {
      d.smart_bin = true;
    }
    return d;
  }
  function describeBin(bin, path) {
    if (isRoot(bin)) {
      return { item_id: String(bin.nodeId), name: bin.name, kind: "root", path: "", children: count(bin) };
    }
    return describe(bin, path);
  }

  /** Sequence object behind a sequence project item, or null. */
  function sequenceOf(it) {
    var all = P.sequences();
    var i;
    for (i = 0; i < all.length; i++) {
      if (
        P.attempt(function () {
          return String(all[i].projectItem.nodeId) === String(it.nodeId);
        }, false)
      ) {
        return all[i];
      }
    }
    return null;
  }

  /** nodeId -> list of {seq, clip, track_type, track_index, clip_index} for every timeline clip. */
  function usageMap() {
    var map = {};
    P.each(P.sequences(), function (seq) {
      P.eachClip(seq, function (c, tt, ti, ci) {
        var id = P.attempt(function () {
          return c.projectItem ? String(c.projectItem.nodeId) : null;
        }, null);
        if (id === null) {
          return;
        }
        if (!map["i" + id]) {
          map["i" + id] = [];
        }
        map["i" + id].push({ seq: seq, clip: c, track_type: tt, track_index: ti, clip_index: ci });
      });
    });
    return map;
  }
  function usesOf(map, it) {
    return map["i" + String(it.nodeId)] || [];
  }

  /**
   * Is this clip a subclip? findItemsMatchingMediaPath(path, true) leaves subclips out, so an
   * item with a media path that is missing from that result is a subclip.
   */
  function isSubclip(it, cache) {
    var mp = mediaPath(it);
    var key, list, i, ids;
    if (mp === "" || isBin(it)) {
      return false;
    }
    key = "p" + normPath(mp);
    if (cache && cache[key]) {
      ids = cache[key];
    } else {
      ids = {};
      list = P.attempt(function () {
        return root().findItemsMatchingMediaPath(mp, 1);
      }, null);
      if (!list) {
        return false;
      }
      for (i = 0; i < list.length; i++) {
        ids["i" + String(list[i].nodeId)] = true;
      }
      if (cache) {
        cache[key] = ids;
      }
    }
    return !ids["i" + String(it.nodeId)];
  }

  function entry(it, path, depth) {
    var d = describe(it, path);
    if (typeof depth === "number") {
      d.depth = depth;
    }
    return d;
  }

  function kindArg(a) {
    var k;
    if (!P.has(a, "kind")) {
      return null;
    }
    k = P.lower(a.kind);
    if (k !== "bin" && k !== "clip" && k !== "sequence" && k !== "file") {
      P.fail('kind must be "bin", "clip", "sequence" or "file".', "BAD_ARGS");
    }
    return k;
  }
  function limitArg(a, dflt) {
    var n = P.has(a, "limit") ? Number(a.limit) : dflt;
    if (isNaN(n) || n < 1) {
      P.fail("limit must be a positive number.", "BAD_ARGS");
    }
    return Math.floor(n);
  }

  // ---- reading -------------------------------------------------------------------------
  P.fn.list_project_items = function (a) {
    var scope = binScope(a);
    var kind = kindArg(a);
    var limit = limitArg(a, 500);
    var recursive = !!a.recursive;
    var items = [];
    var total = 0;
    walkFrom(
      scope.bin,
      scope.path,
      function (it, path, depth) {
        if (kind && P.itemKind(it) !== kind) {
          return;
        }
        total++;
        if (items.length < limit) {
          items.push(entry(it, path, depth));
        }
      },
      recursive ? undefined : 0
    );
    return { bin: describeBin(scope.bin, scope.path), recursive: recursive, total: total, returned: items.length, truncated: total > items.length, items: items };
  };

  P.fn.get_project_item = function (a) {
    var loc = resolve(a);
    var it = loc.item;
    var kind = P.itemKind(it);
    var d = describe(it, loc.path);
    var seq, kids, subCols;
    d.depth = loc.depth;
    d.parent = describeBin(loc.parent, loc.parent_path);
    d.tree_path = P.attempt(function () {
      return String(it.treePath);
    }, null);
    d.category = categoryOf(it, kind);
    if (kind === "bin") {
      // For a search bin these are the matching items, with the paths where they really live.
      kids = [];
      walkFrom(
        it,
        d.path,
        function (child, path) {
          kids.push(entry(child, path));
        },
        0
      );
      d.items = kids;
      return d;
    }
    d.extension = extOf(it) || null;
    d.is_sequence = kind === "sequence";
    if (kind === "sequence") {
      seq = sequenceOf(it);
      d.sequence_id = seq ? String(seq.sequenceID) : null;
    }
    d.is_subclip = kind === "sequence" ? false : isSubclip(it, null);
    if (d.is_subclip) {
      subCols = columns(it);
      d.subclip_start = ticksColumn(subCols, "Column.Intrinsic.SubclipStart");
      d.subclip_end = ticksColumn(subCols, "Column.Intrinsic.SubclipEnd");
    }
    d.is_multicam = P.attempt(function () {
      return !!it.isMulticamClip();
    }, false);
    d.is_merged_clip = P.attempt(function () {
      return !!it.isMergedClip();
    }, false);
    d.is_adjustment_layer = P.attempt(function () {
      return !!it.isAdjustmentLayer();
    }, false);
    d.usage_count = usesOf(usageMap(), it).length;
    return d;
  };

  P.fn.find_project_items = function (a) {
    var scope = binScope(a);
    var kind = kindArg(a);
    var limit = limitArg(a, 200);
    var cs = !!a.case_sensitive;
    var nameSub = P.has(a, "name_contains") ? String(a.name_contains) : null;
    var pathSub = P.has(a, "media_path_contains") ? String(a.media_path_contains).replace(/\\/g, "/") : null;
    var offlineOnly = !!a.offline_only;
    var re = null;
    var items = [];
    var total = 0;
    if (P.has(a, "name_regex")) {
      try {
        re = new RegExp(String(a.name_regex), cs ? "" : "i");
      } catch (e) {
        P.fail("name_regex is not a valid regular expression: " + e.message, "BAD_ARGS");
      }
    }
    if (nameSub === null && re === null && kind === null && pathSub === null && !offlineOnly) {
      P.fail("Pass at least one filter: name_contains, name_regex, kind, media_path_contains or offline_only.", "BAD_ARGS");
    }
    if (!cs) {
      if (nameSub !== null) {
        nameSub = P.lower(nameSub);
      }
      if (pathSub !== null) {
        pathSub = P.lower(pathSub);
      }
    }
    walkFrom(scope.bin, scope.path, function (it, path, depth) {
      var k = P.itemKind(it);
      var name = cs ? String(it.name) : P.lower(it.name);
      var mp;
      if (kind && k !== kind) {
        return;
      }
      if (nameSub !== null && name.indexOf(nameSub) < 0) {
        return;
      }
      if (re !== null && !re.test(String(it.name))) {
        return;
      }
      if (pathSub !== null) {
        if (k === "bin") {
          return;
        }
        mp = mediaPath(it).replace(/\\/g, "/");
        if (!cs) {
          mp = P.lower(mp);
        }
        if (mp.indexOf(pathSub) < 0) {
          return;
        }
      }
      if (offlineOnly) {
        if (
          k === "bin" ||
          !P.attempt(function () {
            return !!it.isOffline();
          }, false)
        ) {
          return;
        }
      }
      total++;
      if (items.length < limit) {
        items.push(entry(it, path, depth));
      }
    });
    return { total: total, returned: items.length, truncated: total > items.length, items: items };
  };

  P.fn.get_bin_tree = function (a) {
    var scope = binScope(a);
    var maxDepth = P.has(a, "max_depth") ? Number(a.max_depth) : 10;
    var includeItems = !(P.has(a, "include_items") && a.include_items === false);
    var totals = { bins: 0, items: 0 };
    // "children" is the count from P.describeItem; the nested nodes live in "contents".
    function node(bin, path, depth) {
      var d = describeBin(bin, path);
      var i, child, p, num, k;
      d.bins = 0;
      d.items = 0;
      d.contents = [];
      if (d.smart_bin) {
        // A search bin shows items that live elsewhere: report it as a leaf.
        d.matches = d.children;
        return d;
      }
      num = count(bin);
      for (i = 0; i < num; i++) {
        child = bin.children[i];
        p = path ? path + "/" + child.name : child.name;
        if (isBin(child)) {
          d.bins++;
          totals.bins++;
          if (depth < maxDepth) {
            d.contents.push(node(child, p, depth + 1));
          } else {
            k = describeBin(child, p);
            k.truncated = count(child) > 0 && !k.smart_bin;
            d.contents.push(k);
          }
        } else {
          d.items++;
          totals.items++;
          if (includeItems) {
            d.contents.push(P.describeItem(child, p));
          }
        }
      }
      return d;
    }
    var tree = node(scope.bin, scope.path, 0);
    return { max_depth: maxDepth, include_items: includeItems, total_bins: totals.bins, total_items: totals.items, tree: tree };
  };

  P.fn.get_item_path = function (a) {
    var it = P.item(a);
    var want = String(it.nodeId);
    var chain = [];
    var found = null;
    // Depth-first with an explicit ancestor stack so the chain is exact even with duplicate names.
    function visit(bin, path, depth, stack) {
      var i, child, p, num, next;
      num = count(bin);
      for (i = 0; i < num && !found; i++) {
        child = bin.children[i];
        p = path ? path + "/" + child.name : child.name;
        if (String(child.nodeId) === want) {
          found = { path: p, depth: depth, parent: bin, parent_path: path };
          chain = stack;
          return;
        }
        if (isBin(child) && !isSmartBin(child)) {
          next = stack.concat([{ item_id: String(child.nodeId), name: child.name, path: p }]);
          visit(child, p, depth + 1, next);
        }
      }
    }
    visit(root(), "", 0, []);
    if (!found) {
      P.fail("The item is not in the project tree.", "NOT_FOUND");
    }
    return {
      item_id: want,
      name: it.name,
      kind: P.itemKind(it),
      path: found.path,
      depth: found.depth,
      in_root: found.depth === 0,
      parent: describeBin(found.parent, found.parent_path),
      ancestors: chain,
      tree_path: P.attempt(function () {
        return String(it.treePath);
      }, null)
    };
  };

  P.fn.count_project_items = function (a) {
    var scope = binScope(a);
    var byKind = { bin: 0, clip: 0, sequence: 0, file: 0 };
    var byCategory = { video: 0, audio: 0, image: 0, generated: 0, other: 0 };
    var byExt = {};
    var cache = {};
    var total = 0;
    var offline = 0;
    var subclips = 0;
    var searchBins = 0;
    walkFrom(scope.bin, scope.path, function (it) {
      var k = P.itemKind(it);
      var cat, e;
      total++;
      byKind[k] = (byKind[k] || 0) + 1;
      if (k === "bin" && isSmartBin(it)) {
        searchBins++;
      }
      if (k === "bin" || k === "sequence") {
        return;
      }
      cat = categoryOf(it, k);
      byCategory[cat] = (byCategory[cat] || 0) + 1;
      e = extOf(it);
      if (e !== "") {
        byExt[e] = (byExt[e] || 0) + 1;
      }
      if (
        P.attempt(function () {
          return !!it.isOffline();
        }, false)
      ) {
        offline++;
      }
      if (isSubclip(it, cache)) {
        subclips++;
      }
    });
    return {
      bin: describeBin(scope.bin, scope.path),
      total: total,
      by_kind: byKind,
      by_category: byCategory,
      by_extension: byExt,
      offline: offline,
      subclips: subclips,
      search_bins: searchBins
    };
  };

  // ---- bins ----------------------------------------------------------------------------
  function childBinNamed(parent, name) {
    var i;
    for (i = 0; i < count(parent); i++) {
      if (isBin(parent.children[i]) && parent.children[i].name === name && !isSmartBin(parent.children[i])) {
        return parent.children[i];
      }
    }
    return null;
  }
  /** createBin, then find the new bin (the return value is not relied on). */
  function makeBin(parent, name) {
    var before = {};
    var i, made;
    for (i = 0; i < count(parent); i++) {
      before["i" + String(parent.children[i].nodeId)] = true;
    }
    made = parent.createBin(name);
    if (made && made.nodeId && isBin(made)) {
      return made;
    }
    for (i = 0; i < count(parent); i++) {
      if (!before["i" + String(parent.children[i].nodeId)] && isBin(parent.children[i])) {
        return parent.children[i];
      }
    }
    P.fail('Premiere did not create the bin "' + name + '".', "FAILED");
  }
  function splitBinPath(name) {
    var parts = String(name).replace(/\\/g, "/").split("/");
    var out = [];
    var i, s;
    for (i = 0; i < parts.length; i++) {
      s = P.trim(parts[i]);
      if (s !== "") {
        out.push(s);
      }
    }
    if (out.length === 0) {
      P.fail("name must contain at least one bin name.", "BAD_ARGS");
    }
    return out;
  }

  P.fn.create_bin = function (a) {
    var scope = realBinScope(a);
    var parts = splitBinPath(P.need(a, "name"));
    var reuse = !(P.has(a, "reuse_existing") && a.reuse_existing === false);
    var cur = scope.bin;
    var path = scope.path;
    var created = [];
    var i, existing, last, d;
    for (i = 0; i < parts.length; i++) {
      last = i === parts.length - 1;
      existing = childBinNamed(cur, parts[i]);
      path = path ? path + "/" + parts[i] : parts[i];
      if (existing && (reuse || !last)) {
        cur = existing;
      } else {
        cur = makeBin(cur, parts[i]);
        created.push(path);
      }
    }
    d = P.describeItem(cur, path);
    d.created = created.length > 0;
    d.created_paths = created;
    return d;
  };

  P.fn.create_smart_bin = function (a) {
    var name = String(P.need(a, "name"));
    var query = String(P.need(a, "query"));
    var r = root();
    var before = {};
    var i, made, d;
    for (i = 0; i < count(r); i++) {
      before["i" + String(r.children[i].nodeId)] = true;
    }
    made = r.createSmartBin(name, query);
    if (!(made && made.nodeId)) {
      made = null;
      for (i = 0; i < count(r); i++) {
        if (!before["i" + String(r.children[i].nodeId)]) {
          made = r.children[i];
        }
      }
    }
    if (!made) {
      P.fail('Premiere did not create the search bin "' + name + '".', "FAILED");
    }
    d = P.describeItem(made, made.name);
    d.query = query;
    d.smart_bin = true;
    d.matches = d.children;
    return d;
  };

  P.fn.rename_project_item = function (a) {
    var it = P.item(a);
    var newName = String(P.need(a, "new_name"));
    var old = String(it.name);
    var loc, d;
    if (P.trim(newName) === "") {
      P.fail("new_name must not be empty.", "BAD_ARGS");
    }
    if (isRoot(it)) {
      P.fail("The project root cannot be renamed.", "BAD_ARGS");
    }
    if (old !== newName) {
      if (isBin(it)) {
        it.renameBin(newName);
      } else {
        it.name = newName;
      }
      if (String(it.name) !== newName) {
        // The other route, in case this build refuses the first one for this kind of item.
        P.attempt(function () {
          it.name = newName;
        }, null);
      }
      if (String(it.name) !== newName) {
        P.fail('Premiere kept the name "' + it.name + '".', "FAILED");
      }
    }
    loc = locate(it.nodeId);
    d = describe(it, loc ? loc.path : null);
    d.old_name = old;
    d.renamed = old !== newName;
    return d;
  };

  /** True when `bin` is `candidate` or lies below it. */
  function isInside(bin, candidate) {
    var hit = false;
    if (String(bin.nodeId) === String(candidate.nodeId)) {
      return true;
    }
    if (isSmartBin(candidate)) {
      return false;
    }
    walkFrom(candidate, "", function (it) {
      if (String(it.nodeId) === String(bin.nodeId)) {
        hit = true;
        return false;
      }
    });
    return hit;
  }
  function resolveIds(ids) {
    var index = indexTree();
    var out = [];
    var missing = [];
    var seen = {};
    var i, e;
    if (!P.isArray(ids)) {
      P.fail("item_ids must be an array of item ids.", "BAD_ARGS");
    }
    for (i = 0; i < ids.length; i++) {
      if (seen["i" + String(ids[i])]) {
        continue;
      }
      seen["i" + String(ids[i])] = true;
      e = lookup(index, ids[i]);
      if (e) {
        out.push(e);
      } else {
        missing.push(String(ids[i]));
      }
    }
    if (missing.length) {
      P.fail("No project item with item_id: " + missing.join(", "), "NOT_FOUND", { missing: missing });
    }
    return out;
  }

  P.fn.move_project_items = function (a) {
    var entries = resolveIds(P.need(a, "item_ids"));
    var scope = realBinScope(a);
    var target = scope.bin;
    var moved = [];
    var i, e, loc, already;
    for (i = 0; i < entries.length; i++) {
      e = entries[i];
      if (isBin(e.item) && isInside(target, e.item)) {
        P.fail('The bin "' + e.item.name + '" cannot be moved into itself or one of its own sub-bins.', "BAD_ARGS");
      }
    }
    for (i = 0; i < entries.length; i++) {
      e = entries[i];
      already = String(e.parent.nodeId) === String(target.nodeId);
      if (!already) {
        e.item.moveBin(target);
      }
      moved.push({ item: e.item, old_path: e.path, already: already });
    }
    return {
      target: describeBin(target, scope.path),
      moved: P.map(moved, function (m) {
        var d;
        loc = locate(m.item.nodeId);
        d = P.describeItem(m.item, loc ? loc.path : null);
        d.old_path = m.old_path;
        d.moved = !m.already;
        d.in_target = !!(loc && String(loc.parent.nodeId) === String(target.nodeId));
        return d;
      })
    };
  };

  // ---- deleting ------------------------------------------------------------------------
  /**
   * Delete resolved entries. The DOM only has deleteBin(), so non-bin items are moved into a
   * temporary bin that is then deleted; sequences go through project.deleteSequence().
   * Everything is validated before anything is deleted.
   */
  function deleteEntries(entries, a) {
    var allowContents = !!a.delete_contents;
    var allowUsed = !!a.allow_used;
    var uses = usageMap();
    var plan = [];
    var loose = [];
    var results = [];
    var i, e, kind, nUses, tmp, index, inside, seq, ok, used;
    for (i = 0; i < entries.length; i++) {
      e = entries[i];
      kind = P.itemKind(e.item);
      if (kind === "root") {
        P.fail("The project root cannot be deleted.", "BAD_ARGS");
      }
      if (kind === "bin" && isSmartBin(e.item)) {
        nUses = 0;
      } else if (kind === "bin") {
        if (count(e.item) > 0 && !allowContents) {
          P.fail('The bin "' + e.path + '" contains ' + count(e.item) + " item(s). Pass delete_contents=true to delete it with its contents.", "BAD_ARGS");
        }
        used = 0;
        walkFrom(e.item, e.path, function (child) {
          used += usesOf(uses, child).length;
        });
        nUses = used;
      } else {
        nUses = usesOf(uses, e.item).length;
      }
      if (nUses > 0 && !allowUsed) {
        P.fail('"' + e.path + '" is used by ' + nUses + " timeline clip(s). Pass allow_used=true to delete it anyway (those clips are removed).", "BAD_ARGS", { usage_count: nUses });
      }
      plan.push({ entry: e, kind: kind, uses: nUses, desc: P.describeItem(e.item, e.path) });
    }
    if (childBinNamed(root(), TEMP_BIN)) {
      P.fail('A bin named "' + TEMP_BIN + '" already exists at the project root; delete it first.', "FAILED");
    }
    // Items that sit inside a bin of the same request go away with that bin.
    for (i = 0; i < plan.length; i++) {
      inside = false;
      P.each(plan, function (other, j) {
        if (j !== i && other.kind === "bin" && isInside(plan[i].entry.item, other.entry.item) && String(other.entry.item.nodeId) !== String(plan[i].entry.item.nodeId)) {
          inside = true;
          return false;
        }
      });
      plan[i].covered = inside;
    }
    for (i = 0; i < plan.length; i++) {
      if (plan[i].covered) {
        continue;
      }
      if (plan[i].kind === "sequence") {
        seq = sequenceOf(plan[i].entry.item);
        if (seq) {
          app.project.deleteSequence(seq);
          plan[i].method = "deleteSequence";
          continue;
        }
      }
      if (plan[i].kind !== "bin") {
        loose.push(plan[i]);
      }
    }
    if (loose.length) {
      tmp = makeBin(root(), TEMP_BIN);
      for (i = 0; i < loose.length; i++) {
        loose[i].entry.item.moveBin(tmp);
        loose[i].method = "temporary bin";
      }
      if (count(tmp) !== loose.length) {
        // Something did not move as planned: put everything back and delete nothing.
        for (i = 0; i < loose.length; i++) {
          P.attempt(function () {
            loose[i].entry.item.moveBin(loose[i].entry.parent);
          }, null);
        }
        if (count(tmp) === 0) {
          tmp.deleteBin();
        }
        P.fail("Premiere did not move the items into the temporary bin; nothing was deleted.", "FAILED");
      }
      tmp.deleteBin();
    }
    for (i = 0; i < plan.length; i++) {
      if (!plan[i].covered && plan[i].kind === "bin") {
        plan[i].entry.item.deleteBin();
        plan[i].method = "deleteBin";
      }
    }
    index = indexTree();
    ok = true;
    for (i = 0; i < plan.length; i++) {
      plan[i].desc.deleted = !lookup(index, plan[i].desc.item_id);
      plan[i].desc.usage_count = plan[i].uses;
      if (!plan[i].desc.deleted) {
        ok = false;
      }
      results.push(plan[i].desc);
    }
    if (!ok) {
      P.fail("Premiere did not delete every item.", "FAILED", { items: results });
    }
    return results;
  }

  P.fn.delete_project_item = function (a) {
    var it = P.item(a);
    var loc = locate(it.nodeId);
    var res;
    if (!loc) {
      P.fail("The item is not in the project tree.", "NOT_FOUND");
    }
    res = deleteEntries([loc], a);
    return res[0];
  };

  P.fn.delete_project_items = function (a) {
    var entries = resolveIds(P.need(a, "item_ids"));
    var res = deleteEntries(entries, a);
    return { deleted: res.length, items: res };
  };

  P.fn.delete_empty_bins = function (a) {
    var scope = binScope(a);
    var dry = !!a.dry_run;
    var doomed = [];
    // Post-order: a bin is empty when it has no items and all its sub-bins are empty.
    function visit(bin, path, isStart) {
      var num = count(bin);
      var kids = [];
      var empty = true;
      var i, child, p;
      for (i = 0; i < num; i++) {
        kids.push(bin.children[i]);
      }
      for (i = 0; i < kids.length; i++) {
        child = kids[i];
        p = path ? path + "/" + child.name : child.name;
        if (isBin(child) && !isSmartBin(child)) {
          if (!visit(child, p, false)) {
            empty = false;
          }
        } else {
          empty = false;
        }
      }
      if (empty && !isStart) {
        doomed.push({ bin: bin, path: path, item_id: String(bin.nodeId), name: bin.name });
      }
      return empty;
    }
    visit(scope.bin, scope.path, true);
    // Only delete the top-most empty bins: their empty sub-bins go with them.
    var tops = P.filter(doomed, function (d) {
      var covered = false;
      P.each(doomed, function (o) {
        if (o !== d && d.path.indexOf(o.path + "/") === 0) {
          covered = true;
          return false;
        }
      });
      return !covered;
    });
    if (!dry) {
      P.each(tops, function (d) {
        d.bin.deleteBin();
      });
    }
    return {
      dry_run: dry,
      deleted: dry ? 0 : doomed.length,
      empty_bins: P.map(doomed, function (d) {
        return { item_id: d.item_id, name: d.name, path: d.path };
      })
    };
  };

  // ---- selection -----------------------------------------------------------------------
  /** The Project panel view that shows the active project. */
  function projectViewId() {
    var ids = P.attempt(function () {
      return app.getProjectViewIDs();
    }, null);
    var i, proj;
    if (!ids || !ids.length) {
      P.fail("No Project panel is open in Premiere Pro.", "FAILED");
    }
    for (i = 0; i < ids.length; i++) {
      proj = P.attempt(function () {
        return app.getProjectFromViewID(ids[i]);
      }, null);
      if (proj && String(proj.documentID) === String(app.project.documentID)) {
        return ids[i];
      }
    }
    return ids[0];
  }
  function selectionOf(viewId) {
    var sel = P.attempt(function () {
      return app.getProjectViewSelection(viewId);
    }, null);
    var index = indexTree();
    var out = [];
    var i, e;
    if (!sel) {
      return out;
    }
    for (i = 0; i < sel.length; i++) {
      e = lookup(index, sel[i].nodeId);
      out.push(P.describeItem(sel[i], e ? e.path : null));
    }
    return out;
  }

  P.fn.select_project_items = function (a) {
    var ids = P.need(a, "item_ids");
    var viewId = projectViewId();
    var entries = ids.length ? resolveIds(ids) : [];
    var items = P.map(entries, function (e) {
      return e.item;
    });
    var sel;
    app.setProjectViewSelection(items, viewId);
    sel = selectionOf(viewId);
    return { requested: items.length, selected: sel.length, items: sel };
  };

  P.fn.get_selected_project_items = function () {
    var sel;
    P.project();
    sel = selectionOf(projectViewId());
    return { selected: sel.length, items: sel };
  };

  // ---- media path lookups --------------------------------------------------------------
  P.fn.find_items_by_media_path = function (a) {
    var mp = String(P.need(a, "media_path"));
    var includeSub = !!a.include_subclips;
    var index = indexTree();
    var seen = {};
    var out = [];
    var want = normPath(mp);
    var list, i, e, d;
    // Verified live: the lookup needs the OS-native path (forward slashes match nothing on
    // Windows), matches substrings, and lists an item again for every search bin showing it.
    list = P.attempt(function () {
      return root().findItemsMatchingMediaPath(P.nativePath(mp), includeSub ? 0 : 1);
    }, null);
    if (list) {
      for (i = 0; i < list.length; i++) {
        if (seen["i" + String(list[i].nodeId)] || normPath(mediaPath(list[i])) !== want) {
          continue;
        }
        seen["i" + String(list[i].nodeId)] = true;
        e = lookup(index, list[i].nodeId);
        d = P.describeItem(list[i], e ? e.path : null);
        if (includeSub) {
          d.is_subclip = isSubclip(list[i], null);
        }
        out.push(d);
      }
    }
    return { media_path: mp, include_subclips: includeSub, total: out.length, items: out };
  };

  P.fn.find_duplicate_items = function (a) {
    var includeSub = !!a.include_subclips;
    var groups = {};
    var order = [];
    var cache = {};
    var out = [];
    var dupItems = 0;
    walkFrom(root(), "", function (it, path) {
      var k = P.itemKind(it);
      var mp, key;
      if (k === "bin" || k === "sequence") {
        return;
      }
      mp = mediaPath(it);
      if (mp === "") {
        return;
      }
      if (!includeSub && isSubclip(it, cache)) {
        return;
      }
      key = "p" + normPath(mp);
      if (!groups[key]) {
        groups[key] = { media_path: mp, items: [] };
        order.push(key);
      }
      groups[key].items.push(P.describeItem(it, path));
    });
    P.each(order, function (key) {
      var g = groups[key];
      if (g.items.length > 1) {
        out.push({ media_path: g.media_path, count: g.items.length, items: g.items });
        dupItems += g.items.length - 1;
      }
    });
    return { groups: out.length, redundant_items: dupItems, include_subclips: includeSub, duplicates: out };
  };

  P.fn.list_offline_items = function (a) {
    var scope = binScope(a);
    var limit = limitArg(a, 500);
    var items = [];
    var total = 0;
    walkFrom(scope.bin, scope.path, function (it, path, depth) {
      var k = P.itemKind(it);
      if (k === "bin" || k === "sequence") {
        return;
      }
      if (
        P.attempt(function () {
          return !!it.isOffline();
        }, false)
      ) {
        total++;
        if (items.length < limit) {
          items.push(entry(it, path, depth));
        }
      }
    });
    return { total: total, returned: items.length, truncated: total > items.length, items: items };
  };

  // ---- usage ---------------------------------------------------------------------------
  P.fn.get_item_usage = function (a) {
    var it = P.item(a);
    var loc = locate(it.nodeId);
    var list = usesOf(usageMap(), it);
    var bySeq = {};
    var order = [];
    var d = P.describeItem(it, loc ? loc.path : null);
    P.each(list, function (u) {
      var key = "s" + String(u.seq.sequenceID);
      if (!bySeq[key]) {
        bySeq[key] = { sequence_id: String(u.seq.sequenceID), name: u.seq.name, clip_count: 0, clips: [] };
        order.push(key);
      }
      bySeq[key].clip_count++;
      bySeq[key].clips.push(P.describeClip(u.clip, u.track_type, u.track_index, u.clip_index));
    });
    d.usage_count = list.length;
    d.used = list.length > 0;
    d.sequence_count = order.length;
    d.sequences = P.map(order, function (key) {
      return bySeq[key];
    });
    return d;
  };

  P.fn.list_unused_items = function (a) {
    var scope = binScope(a);
    var limit = limitArg(a, 500);
    var includeSeq = !!a.include_sequences;
    var uses = usageMap();
    var items = [];
    var total = 0;
    walkFrom(scope.bin, scope.path, function (it, path, depth) {
      var k = P.itemKind(it);
      if (k === "bin" || (k === "sequence" && !includeSeq)) {
        return;
      }
      if (usesOf(uses, it).length === 0) {
        total++;
        if (items.length < limit) {
          items.push(entry(it, path, depth));
        }
      }
    });
    return { total: total, returned: items.length, truncated: total > items.length, include_sequences: includeSeq, items: items };
  };

  // ---- organising ----------------------------------------------------------------------
  P.fn.organize_items_by_type = function (a) {
    var scope = realBinScope(a);
    var dry = !!a.dry_run;
    var includeSeq = !(P.has(a, "include_sequences") && a.include_sequences === false);
    var names = {
      video: P.has(a, "video_bin") ? String(a.video_bin) : "Video",
      audio: P.has(a, "audio_bin") ? String(a.audio_bin) : "Audio",
      image: P.has(a, "image_bin") ? String(a.image_bin) : "Images",
      sequence: P.has(a, "sequence_bin") ? String(a.sequence_bin) : "Sequences"
    };
    var loose = [];
    var plan = [];
    var skipped = [];
    var bins = {};
    var created = [];
    var counts = { video: 0, audio: 0, image: 0, sequence: 0 };
    var i, it, kind, cat, p, tgt, tpath;
    for (i = 0; i < count(scope.bin); i++) {
      loose.push(scope.bin.children[i]);
    }
    for (i = 0; i < loose.length; i++) {
      it = loose[i];
      kind = P.itemKind(it);
      if (kind === "bin") {
        continue;
      }
      cat = categoryOf(it, kind);
      p = scope.path ? scope.path + "/" + it.name : it.name;
      if (cat === "sequence" && !includeSeq) {
        skipped.push({ item_id: String(it.nodeId), name: it.name, kind: kind, reason: "sequences are excluded" });
        continue;
      }
      if (!names[cat]) {
        skipped.push({ item_id: String(it.nodeId), name: it.name, kind: kind, reason: cat === "generated" ? "generated item without a media file" : "unknown file type" + (extOf(it) ? " ." + extOf(it) : "") });
        continue;
      }
      tpath = scope.path ? scope.path + "/" + names[cat] : names[cat];
      plan.push({ item: it, item_id: String(it.nodeId), name: it.name, kind: kind, category: cat, from_path: p, target_bin: names[cat], to_path: tpath + "/" + it.name });
      counts[cat]++;
    }
    if (!dry) {
      for (i = 0; i < plan.length; i++) {
        cat = plan[i].category;
        if (!bins[cat]) {
          tgt = childBinNamed(scope.bin, names[cat]);
          if (!tgt) {
            tgt = makeBin(scope.bin, names[cat]);
            created.push(scope.path ? scope.path + "/" + names[cat] : names[cat]);
          }
          bins[cat] = tgt;
        }
        plan[i].item.moveBin(bins[cat]);
      }
    }
    return {
      dry_run: dry,
      bin: describeBin(scope.bin, scope.path),
      moved: dry ? 0 : plan.length,
      planned: plan.length,
      counts: counts,
      created_bins: created,
      moves: P.map(plan, function (m) {
        return { item_id: m.item_id, name: m.name, kind: m.kind, category: m.category, from_path: m.from_path, target_bin: m.target_bin, to_path: m.to_path };
      }),
      skipped: skipped
    };
  };

  // ---- creating items -----------------------------------------------------------------
  /** Project-panel columns of an item as {ColumnID: value}. Time columns are ticks strings. */
  function columns(it) {
    var out = {};
    var raw = P.attempt(function () {
      return String(it.getProjectColumnsMetadata());
    }, "");
    var arr = P.attempt(function () {
      return P.json.parse(raw);
    }, null);
    var i;
    if (!arr || !P.isArray(arr)) {
      return out;
    }
    for (i = 0; i < arr.length; i++) {
      if (arr[i] && arr[i].ColumnID) {
        out[String(arr[i].ColumnID)] = arr[i].ColumnValue;
      }
    }
    return out;
  }
  function ticksColumn(cols, id) {
    var v = cols[id];
    if (typeof v === "undefined" || v === null || String(v) === "" || isNaN(Number(v))) {
      return null;
    }
    return P.r(P.ticksToSec(v));
  }
  /** Ids of every item in the tree, to spot what a call created. */
  function idSnapshot() {
    var ids = {};
    walkFrom(root(), "", function (it) {
      ids["i" + String(it.nodeId)] = true;
    });
    return ids;
  }
  function newItemsSince(ids) {
    var out = [];
    walkFrom(root(), "", function (it) {
      if (!ids["i" + String(it.nodeId)]) {
        out.push(it);
      }
    });
    return out;
  }
  function hasBinArg(a) {
    return P.has(a, "bin_id") || P.has(a, "bin_path") || P.has(a, "bin_name");
  }

  P.fn.create_subclip = function (a) {
    var loc = resolve(a);
    var src = loc.item;
    var kind = P.itemKind(src);
    var name = String(P.need(a, "name"));
    var start = Number(P.need(a, "start"));
    var end = Number(P.need(a, "end"));
    var hard = !!a.hard_boundaries;
    var takeVideo = !(P.has(a, "take_video") && a.take_video === false);
    var takeAudio = !(P.has(a, "take_audio") && a.take_audio === false);
    var target = hasBinArg(a) ? realBinScope(a).bin : loc.parent;
    var srcCols, srcStart, srcDur, before, sub, fresh, nl, cols, d, subStart, subEnd;
    if (kind !== "clip" && kind !== "file") {
      P.fail("Only clips can be subclipped; \"" + src.name + "\" is a " + kind + ".", "BAD_ARGS");
    }
    if (P.trim(name) === "") {
      P.fail("name must not be empty.", "BAD_ARGS");
    }
    if (isNaN(start) || isNaN(end) || start < 0 || !(end > start)) {
      P.fail("start and end are seconds with 0 <= start < end.", "BAD_ARGS");
    }
    if (!takeVideo && !takeAudio) {
      P.fail("take_video and take_audio cannot both be false.", "BAD_ARGS");
    }
    srcCols = columns(src);
    srcStart = ticksColumn(srcCols, "Column.Intrinsic.MediaStart") || 0;
    srcDur = ticksColumn(srcCols, "Column.Intrinsic.MediaDuration");
    // Verified live: an out-of-range request is not refused, Premiere silently makes a
    // subclip of the whole clip. Refuse it here instead.
    if (srcDur !== null && srcDur > 0 && end > srcDur + 0.05) {
      P.fail("end (" + end + " s) is beyond the end of the media (" + srcDur + " s).", "BAD_ARGS");
    }
    before = idSnapshot();
    // Verified live: start/end must be ticks strings.
    sub = src.createSubClip(name, P.secToTicks(start), P.secToTicks(end), hard ? 1 : 0, takeVideo ? 1 : 0, takeAudio ? 1 : 0);
    if (!(sub && sub.nodeId)) {
      fresh = newItemsSince(before);
      sub = fresh.length ? fresh[fresh.length - 1] : null;
    }
    if (!sub) {
      P.fail("Premiere did not create the subclip.", "FAILED");
    }
    nl = locate(sub.nodeId);
    if (nl && String(nl.parent.nodeId) !== String(target.nodeId)) {
      sub.moveBin(target);
      nl = locate(sub.nodeId);
    }
    // Verified live: the Subclip Start / End / Duration columns hold the range (ticks) for
    // both soft and hard subclips; getInPoint()/getOutPoint() do not reflect it.
    cols = columns(sub);
    subStart = ticksColumn(cols, "Column.Intrinsic.SubclipStart");
    subEnd = ticksColumn(cols, "Column.Intrinsic.SubclipEnd");
    d = describe(sub, nl ? nl.path : null);
    d.source_item_id = String(src.nodeId);
    d.source_name = src.name;
    d.start = subStart === null ? null : P.r(subStart - srcStart);
    d.end = subEnd === null ? null : P.r(subEnd - srcStart);
    d.duration = ticksColumn(cols, "Column.Intrinsic.SubclipDuration");
    d.hard_boundaries = hard;
    d.take_video = takeVideo;
    d.take_audio = takeAudio;
    d.is_subclip = isSubclip(sub, null);
    return d;
  };

  // ---- generated items -----------------------------------------------------------------
  /** What Premiere actually made, read from the Project-panel columns ("1280 x 720 (1.0)", "30.00 fps"). */
  function generatedFacts(it) {
    var cols = columns(it);
    var info = /(\d+)\s*x\s*(\d+)(?:\s*\(([\d.]+)\))?/.exec(String(cols["Column.Intrinsic.VideoInfo"] || ""));
    var rate = /([\d.]+)\s*fps/.exec(String(cols["Column.Intrinsic.MediaTimebase"] || ""));
    return {
      width: info ? Number(info[1]) : null,
      height: info ? Number(info[2]) : null,
      pixel_aspect_ratio: info && info[3] ? Number(info[3]) : null,
      fps: rate ? Number(rate[1]) : null,
      duration: ticksColumn(cols, "Column.Intrinsic.VideoDuration"),
      audio: cols["Column.Intrinsic.AudioInfo"] ? String(cols["Column.Intrinsic.AudioInfo"]) : null
    };
  }
  /** Run `make`, find the single project item it created, name and place it, and describe it. */
  function generate(a, label, make) {
    var target, before, fresh, it, loc, d, facts, k;
    P.project();
    // Premiere puts new items in its insertion bin; make the place deterministic.
    target = hasBinArg(a) ? realBinScope(a).bin : root();
    before = idSnapshot();
    make();
    fresh = newItemsSince(before);
    if (fresh.length !== 1) {
      P.fail("Premiere did not add a " + label + " item to the project (found " + fresh.length + " new items).", "FAILED");
    }
    it = fresh[0];
    if (P.has(a, "name") && String(it.name) !== String(a.name)) {
      it.name = String(a.name);
    }
    loc = locate(it.nodeId);
    if (target && loc && String(loc.parent.nodeId) !== String(target.nodeId)) {
      it.moveBin(target);
      loc = locate(it.nodeId);
    }
    d = describe(it, loc ? loc.path : null);
    facts = generatedFacts(it);
    for (k in facts) {
      if (facts.hasOwnProperty(k)) {
        d[k] = facts[k];
      }
    }
    return d;
  }

  P.fn.create_bars_and_tone = function (a) {
    // Verified live: Project.newBarsAndTone(width, height, timebase, parNum, parDen, sampleRate,
    // name) is not reflected in this build but exists. It honours only the name: whatever size
    // and timebase are passed, the item is 1920x1080 at 29.97 fps. So this tool offers no
    // format arguments and reports the format Premiere really used.
    if (typeof app.project.newBarsAndTone !== "function") {
      P.fail("This Premiere Pro build has no Project.newBarsAndTone().", "UNSUPPORTED");
    }
    return generate(a, "Bars and Tone", function () {
      app.project.newBarsAndTone(1920, 1080, Math.round(P.TICKS / 29.97), 1, 1, 48000, P.has(a, "name") ? String(a.name) : "Bars and Tone");
    });
  };
})();
