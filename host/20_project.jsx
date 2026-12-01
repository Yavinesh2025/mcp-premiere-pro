/*
 * mcp-premiere-pro host library - group "project": the project file, importing into it,
 * project-level settings, undo history and background media processing.
 */
(function () {
  var P = $._pmcp;

  // No Project panel metadata tools on purpose: in 26.5.2 app.project.getProjectPanelMetadata()
  // hangs the script engine for good when it is called in a later script call after
  // addPropertyToProjectMetadataSchema() added a field (seen twice, 2026-12-01; only a restart of
  // Premiere clears it), and setProjectPanelMetadata() changes nothing that can be read back.

  // tool value -> [ScratchDiskType member, key that app.properties reads the location back from].
  // ScratchDiskType.FirstAudioCaptureFolder is rejected by setScratchDiskPath in 26.5, so the
  // audio capture location is read-only here (member = null).
  var SCRATCH = {
    video_capture: ["FirstVideoCaptureFolder", "BE.Prefs.ScratchDisks.FirstVideoCaptureFolder"],
    audio_capture: [null, "BE.Prefs.ScratchDisks.FirstAudioCaptureFolder"],
    video_preview: ["FirstVideoPreviewFolder", "BE.Prefs.ScratchDisks.FirstVideoPreviewFolder"],
    audio_preview: ["FirstAudioPreviewFolder", "BE.Prefs.ScratchDisks.FirstAudioPreviewFolder"],
    auto_save: ["FirstAutoSaveFolder", "BE.Prefs.ScratchDisks.FirstAutoSaveFolder"],
    cc_libraries: ["FirstCClibrariesFolder", "BE.Prefs.ScratchDisks.FirstCCLibrariesFolder"],
    motion_graphics_templates: ["FirstCapsuleMediaFolder", "BE.Prefs.ScratchDisks.FirstCapsuleMediaFolder"]
  };

  var LUT_NAMES = ["trilinear", "tetrahedral"];

  // File types importFiles takes without opening a dialog. Anything Premiere cannot read opens a
  // modal "File Import Failure" dialog (even with suppressUI), which blocks every script call.
  var IMPORT_EXT = {
    video: ["mp4", "mov", "m4v", "mxf", "avi", "mpg", "mpeg", "m2v", "m2ts", "mts", "wmv", "r3d", "3gp"],
    audio: ["wav", "mp3", "aif", "aiff", "m4a", "aac", "bwf"],
    image: ["png", "jpg", "jpeg", "tif", "tiff", "bmp", "gif", "tga", "exr", "dpx"]
  };

  // ---- private helpers -----------------------------------------------------------------
  /** Premiere reports some paths with the Windows long-path prefix "\\?\". */
  function cleanPath(p) {
    return String(p).replace(/^\\\\\?\\/, "");
  }
  function normPath(p) {
    return P.lower(P.fsPath(cleanPath(p))).replace(/\/+$/, "");
  }
  function withExt(p, ext) {
    var s = P.trim(String(p));
    if (P.lower(s).substr(s.length - ext.length) !== ext) {
      s += ext;
    }
    return s;
  }
  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }
  function iso(d) {
    if (!d) {
      return null;
    }
    return (
      d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate()) + "T" + pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes()) + ":" + pad2(d.getUTCSeconds()) + "Z"
    );
  }
  /** A File for a path that must be a file inside an existing folder. */
  function targetFile(p) {
    var f = new File(P.fsPath(p));
    if (!f.parent || !f.parent.exists) {
      P.fail("Folder not found: " + (f.parent ? f.parent.fsName : p), "FILE_NOT_FOUND");
    }
    return f;
  }
  function fileSize(p) {
    var f = new File(P.fsPath(cleanPath(p)));
    return f.exists ? f.length : null;
  }
  function describeProject(proj) {
    var active = P.hasProject() && String(app.project.documentID) === String(proj.documentID) && normPath(app.project.path) === normPath(proj.path);
    return {
      name: proj.name,
      path: cleanPath(proj.path),
      document_id: String(proj.documentID),
      is_active: active,
      sequences: P.attempt(function () {
        return proj.sequences.numSequences;
      }, null),
      root_items: P.attempt(function () {
        return proj.rootItem.children.numItems;
      }, null)
    };
  }
  function openProjects() {
    var out = [];
    var i;
    for (i = 0; i < app.projects.numProjects; i++) {
      out.push(app.projects[i]);
    }
    return out;
  }
  function findOpen(p) {
    var all = openProjects();
    var want = normPath(p);
    var i;
    for (i = 0; i < all.length; i++) {
      if (normPath(all[i].path) === want) {
        return all[i];
      }
    }
    return null;
  }
  function activeInfo() {
    return P.hasProject() ? describeProject(app.project) : null;
  }
  function countItems(proj) {
    var c = { items: 0, bins: 0, clips: 0, sequences: 0, offline: 0 };
    P.walk(proj.rootItem, function (it) {
      var kind = P.itemKind(it);
      c.items++;
      if (kind === "bin") {
        c.bins++;
      } else if (kind === "sequence") {
        c.sequences++;
      } else {
        c.clips++;
        if (
          P.attempt(function () {
            return !!it.isOffline();
          }, false)
        ) {
          c.offline++;
        }
      }
    });
    return c;
  }
  /** Set of every project item id, to find what an import added. */
  function itemIds(proj) {
    var ids = {};
    P.walk(proj.rootItem, function (it) {
      ids["i" + String(it.nodeId)] = true;
    });
    return ids;
  }
  function itemsAddedSince(proj, before) {
    var out = [];
    P.walk(proj.rootItem, function (it, path) {
      if (!before["i" + String(it.nodeId)]) {
        out.push(P.describeItem(it, path));
      }
    });
    return out;
  }
  function sequenceIds(proj) {
    var ids = {};
    var i;
    for (i = 0; i < proj.sequences.numSequences; i++) {
      ids["s" + String(proj.sequences[i].sequenceID)] = true;
    }
    return ids;
  }
  function sequencesAddedSince(proj, before) {
    var out = [];
    var i;
    for (i = 0; i < proj.sequences.numSequences; i++) {
      if (!before["s" + String(proj.sequences[i].sequenceID)]) {
        out.push(P.describeSeq(proj.sequences[i]));
      }
    }
    return out;
  }
  function describeBin(proj, bin) {
    var isRoot = String(bin.nodeId) === String(proj.rootItem.nodeId);
    return {
      is_root: isRoot,
      item_id: String(bin.nodeId),
      name: bin.name,
      path: isRoot ? "" : P.itemPath(bin),
      children: bin.children ? bin.children.numItems : 0
    };
  }
  function importFailures() {
    return P.attempt(function () {
      var f = P.qe().project.importFailures;
      var out = [];
      var i;
      for (i = 0; f && i < f.length; i++) {
        out.push(String(f[i]));
      }
      return out;
    }, []);
  }
  /** The first characters of a text file, without loading the rest. */
  function fileHead(p, chars) {
    var f = new File(P.fsPath(p));
    var s = "";
    f.encoding = "UTF-8";
    if (f.open("r")) {
      s = f.read(chars);
      f.close();
    }
    return String(s || "");
  }
  function extensionOf(p) {
    var m = /\.([A-Za-z0-9]+)$/.exec(String(p));
    return m ? P.lower(m[1]) : "";
  }
  function allowedExtensions(kinds) {
    var out = [];
    var i;
    for (i = 0; i < kinds.length; i++) {
      out = out.concat(IMPORT_EXT[kinds[i]] || [kinds[i]]);
    }
    return out;
  }
  /**
   * Existing, non-empty files of an importable type only: importFiles opens a modal error dialog
   * for a missing path and for a file type Premiere cannot read.
   */
  function existingFiles(paths, kinds) {
    var out = [];
    var missing = [];
    var folders = [];
    var refused = [];
    var allowed = allowedExtensions(kinds || ["video", "audio", "image"]);
    var i, f;
    if (!P.isArray(paths) || paths.length === 0) {
      P.fail("paths must be a non-empty array of file paths.", "BAD_ARGS");
    }
    for (i = 0; i < paths.length; i++) {
      f = File(P.fsPath(paths[i]));
      if (f instanceof Folder) {
        folders.push(String(paths[i]));
      } else if (!f.exists) {
        missing.push(String(paths[i]));
      } else if (P.indexOf(allowed, extensionOf(paths[i])) < 0 || f.length === 0) {
        refused.push(String(paths[i]));
      } else {
        out.push(P.fsPath(paths[i]));
      }
    }
    if (folders.length) {
      P.fail("These paths are folders, not files (use import_folder): " + folders.join(", "), "BAD_ARGS", { folders: folders });
    }
    if (missing.length) {
      P.fail("File not found: " + missing.join(", "), "FILE_NOT_FOUND", { missing: missing });
    }
    if (refused.length) {
      P.fail(
        "Not imported, because Premiere Pro would stop on an error dialog: " + refused.join(", ") + ". Files must be non-empty and of one of these types: " + allowed.join(", "),
        "UNSUPPORTED",
        { refused: refused, supported_extensions: allowed }
      );
    }
    return out;
  }
  function mediaStatus() {
    var qp = P.qe().project;
    var s = {
      idle: false,
      is_indexing: !!qp.isIndexing,
      is_audio_conforming: !!qp.isAudioConforming,
      is_audio_peak_generating: !!qp.isAudioPeakGenerating,
      active_progress_items: Number(qp.numActiveProgressItems) || 0,
      remaining_metadata_index_count: P.attempt(function () {
        return Number(qp.getRemainingMetadataCacheIndexCount());
      }, null),
      indexed_files: Number(qp.numIndexedFiles) || 0,
      conformed_files: Number(qp.numConformedFiles) || 0,
      audio_peak_files: Number(qp.numAudioPeakGeneratedFiles) || 0,
      import_failures: importFailures()
    };
    s.idle = !s.is_indexing && !s.is_audio_conforming && !s.is_audio_peak_generating && s.active_progress_items === 0;
    return s;
  }
  function scratchDisks() {
    var out = {};
    var keys = P.keys(SCRATCH);
    var i;
    for (i = 0; i < keys.length; i++) {
      out[keys[i]] = readScratch(keys[i]);
    }
    return out;
  }
  function readScratch(type) {
    return P.attempt(function () {
      var v = app.properties.getProperty(SCRATCH[type][1]);
      return v === "" || v === null ? null : String(v);
    }, null);
  }
  function numberList(v) {
    var out = [];
    var i;
    for (i = 0; v && i < v.length; i++) {
      out.push(Number(v[i]));
    }
    return out;
  }
  function lutMethods(proj) {
    return P.map(numberList(proj.getSupportedLUTInterpolationMethods()), function (n) {
      return { method: n, name: LUT_NAMES[n] || "method " + n };
    });
  }
  function describeLut(n) {
    return LUT_NAMES[n] || "method " + n;
  }
  // ---- overview / info -----------------------------------------------------------------
  P.fn.get_project_overview = function (a) {
    var proj = P.project();
    var cap = P.has(a, "max_tree_items") ? Number(a.max_tree_items) : 200;
    var counts = { items: 0, bins: 0, clips: 0, sequences: 0, offline: 0 };
    var tree = [];
    var topBins = {};
    var emitted = 0;
    var truncated = false;
    var active = proj.activeSequence;
    P.walk(proj.rootItem, function (it, path, depth, parent) {
      var kind = P.itemKind(it);
      var offline = false;
      var d, host;
      counts.items++;
      if (kind === "bin") {
        counts.bins++;
      } else if (kind === "sequence") {
        counts.sequences++;
      } else {
        counts.clips++;
        offline = P.attempt(function () {
          return !!it.isOffline();
        }, false);
        if (offline) {
          counts.offline++;
        }
      }
      if (depth > 1) {
        return;
      }
      if (emitted >= cap) {
        truncated = true;
        return;
      }
      d = { item_id: String(it.nodeId), name: it.name, kind: kind, path: path };
      if (kind === "bin") {
        d.children = it.children ? it.children.numItems : 0;
      } else if (kind !== "sequence") {
        d.offline = offline;
      }
      if (depth === 0) {
        if (kind === "bin") {
          d.items = [];
          topBins["b" + d.item_id] = d;
        }
        tree.push(d);
        emitted++;
      } else {
        host = topBins["b" + String(parent.nodeId)];
        if (host) {
          host.items.push(d);
          emitted++;
        }
      }
    });
    return {
      project: { name: proj.name, path: cleanPath(proj.path), document_id: String(proj.documentID) },
      open_projects: app.projects.numProjects,
      counts: counts,
      active_sequence: active ? P.describeSeq(active) : null,
      sequences: P.map(P.sequences(), function (s) {
        return P.describeSeq(s);
      }),
      tree: tree,
      tree_truncated: truncated
    };
  };

  P.fn.get_project_info = function () {
    var proj = P.project();
    var qp = P.qe().project;
    return {
      name: proj.name,
      path: cleanPath(proj.path),
      document_id: String(proj.documentID),
      is_cloud_project: P.attempt(function () {
        return !!proj.isCloudProject;
      }, false),
      project_file_bytes: fileSize(proj.path),
      size_on_disk_bytes: P.attempt(function () {
        return Number(qp.sizeOnDisk());
      }, null),
      renderer: String(qp.currentRendererName),
      counts: countItems(proj),
      active_sequence_id: proj.activeSequence ? String(proj.activeSequence.sequenceID) : null,
      graphics_white_luminance: P.attempt(function () {
        return Number(proj.getGraphicsWhiteLuminance());
      }, null),
      lut_interpolation_method: P.attempt(function () {
        return Number(proj.getLUTInterpolationMethod());
      }, null),
      scratch_disks: scratchDisks(),
      media_processing: mediaStatus()
    };
  };

  P.fn.list_open_projects = function () {
    var all = P.map(openProjects(), function (p) {
      return describeProject(p);
    });
    return { count: all.length, active_project: activeInfo(), projects: all };
  };

  // ---- create / open / close / save -----------------------------------------------------
  P.fn.create_project = function (a) {
    var p = withExt(P.need(a, "path"), ".prproj");
    var f = targetFile(p);
    var ok;
    if (f.exists) {
      P.fail("A file already exists at " + f.fsName + ". Use open_project to open it, or choose another path.", "BAD_ARGS");
    }
    ok = app.newProject(P.nativePath(P.fsPath(p)));
    if (!ok || !P.hasProject() || normPath(app.project.path) !== normPath(p)) {
      P.fail("Premiere Pro could not create a project at " + p, "FAILED");
    }
    return { created: true, project: activeInfo(), open_projects: app.projects.numProjects };
  };

  P.fn.open_project = function (a) {
    var p = P.requireFile(P.need(a, "path"));
    var addToRecent = P.has(a, "add_to_recent") ? !!a.add_to_recent : true;
    var existing = findOpen(p);
    var ok;
    if (!/\.prproj$/i.test(p)) {
      P.fail("open_project needs a .prproj file: " + p, "BAD_ARGS");
    }
    if (existing) {
      // openDocument refuses a project that is already open, and nothing in the scripting API
      // brings an open project to the front.
      if (!(P.hasProject() && normPath(app.project.path) === normPath(p))) {
        P.fail(
          "That project is already open but is not the active one, and Premiere Pro's scripting API cannot switch between open projects. Close the projects in front of it with close_project (project_path), or click its Project panel in Premiere.",
          "UNSUPPORTED"
        );
      }
    } else {
      // suppressConversionDialog, bypassLocateFileDialog, bypassWarningDialog, doNotAddToMRU.
      // The native path matters: with forward slashes Premiere registers the document under a
      // second spelling of the same file.
      ok = app.openDocument(P.nativePath(P.fsPath(p)), true, true, true, !addToRecent);
      if (!ok) {
        P.fail("Premiere Pro could not open " + p, "FAILED");
      }
    }
    if (!P.hasProject() || normPath(app.project.path) !== normPath(p)) {
      P.fail("Premiere Pro did not make " + p + " the active project.", "FAILED");
    }
    return { opened: true, already_open: !!existing, project: activeInfo(), open_projects: app.projects.numProjects };
  };

  P.fn.close_project = function (a) {
    var save = !!P.need(a, "save");
    var target, info, before;
    if (P.has(a, "project_path")) {
      target = findOpen(a.project_path);
      if (!target) {
        P.fail("That project is not open: " + a.project_path, "NOT_FOUND");
      }
    } else {
      target = P.project();
    }
    info = describeProject(target);
    before = app.projects.numProjects;
    // closeDocument(saveFirst, promptIfDirty)
    target.closeDocument(save ? 1 : 0, 0);
    if (app.projects.numProjects !== before - 1) {
      P.fail("Premiere Pro did not close " + info.name + ".", "FAILED");
    }
    return {
      closed: { name: info.name, path: info.path, document_id: info.document_id },
      saved: save,
      open_projects: app.projects.numProjects,
      active_project: activeInfo()
    };
  };

  P.fn.save_project = function () {
    var proj = P.project();
    var ok = proj.save();
    var f = new File(P.fsPath(cleanPath(proj.path)));
    if (ok === false || !f.exists) {
      P.fail("Premiere Pro could not save " + proj.name + ".", "FAILED");
    }
    return { saved: true, name: proj.name, path: cleanPath(proj.path), size_bytes: f.length, modified: iso(f.modified) };
  };

  P.fn.save_project_as = function (a) {
    var proj = P.project();
    var p = withExt(P.need(a, "path"), ".prproj");
    var f = targetFile(p);
    var previous = cleanPath(proj.path);
    var other = findOpen(p);
    var ok;
    if (normPath(previous) === normPath(p)) {
      P.fail("The project is already saved at that path; use save_project.", "BAD_ARGS");
    }
    if (other) {
      P.fail("Another open project already uses that path: " + p, "BAD_ARGS");
    }
    if (f.exists && !a.overwrite) {
      P.fail("A file already exists at " + f.fsName + " (pass overwrite=true to replace it).", "BAD_ARGS");
    }
    // A native path keeps app.project.path in the form Premiere itself uses.
    ok = proj.saveAs(P.nativePath(P.fsPath(p)));
    if (ok === false || !P.hasProject() || normPath(app.project.path) !== normPath(p) || !f.exists) {
      P.fail("Premiere Pro could not save the project as " + p, "FAILED");
    }
    return { saved: true, name: app.project.name, path: cleanPath(app.project.path), previous_path: previous, size_bytes: f.length };
  };

  P.fn.export_project_fcp_xml = function (a) {
    var proj = P.project();
    var p = withExt(P.need(a, "output_path"), ".xml");
    var f = targetFile(p);
    if (f.exists && !a.overwrite) {
      P.fail("A file already exists at " + f.fsName + " (pass overwrite=true to replace it).", "BAD_ARGS");
    }
    // exportFinalCutProXML(path, suppressUI)
    proj.exportFinalCutProXML(P.nativePath(P.fsPath(p)), 1);
    f = new File(P.fsPath(p));
    if (!f.exists || f.length === 0) {
      P.fail("Premiere Pro did not write the Final Cut Pro XML to " + p, "FAILED");
    }
    return { exported: true, output_path: P.nativePath(P.fsPath(p)), size_bytes: f.length, sequences: proj.sequences.numSequences };
  };

  // ---- import ----------------------------------------------------------------------------
  function importInto(a, paths, numbered) {
    var proj = P.project();
    var bin = P.bin(a);
    var before = itemIds(proj);
    var ok = proj.importFiles(paths, true, bin, !!numbered);
    var items = itemsAddedSince(proj, before);
    if (items.length === 0) {
      P.fail("Premiere Pro imported nothing" + (ok ? "" : " (importFiles reported failure)") + ". The files may be of an unsupported type or already damaged.", "FAILED", {
        import_failures: importFailures()
      });
    }
    return { imported: items.length, target_bin: describeBin(proj, bin), items: items, import_failures: importFailures() };
  }

  P.fn.import_files = function (a) {
    return importInto(a, existingFiles(P.need(a, "paths")), !!a.numbered_stills);
  };

  P.fn.import_image_sequence = function (a) {
    var out = importInto(a, existingFiles([P.need(a, "path")], ["image"]), true);
    out.item = out.items[0];
    return out;
  };

  P.fn.import_fcp_xml = function (a) {
    var proj = P.project();
    var paths = existingFiles([P.need(a, "path")], ["xml"]);
    var head = fileHead(paths[0], 2000);
    var seqBefore, out;
    if (head.indexOf("<xmeml") < 0) {
      P.fail("That file is not a Final Cut Pro 7 XML (no <xmeml> root element): " + a.path, "BAD_ARGS");
    }
    seqBefore = sequenceIds(proj);
    out = importInto(a, paths, false);
    out.sequences = sequencesAddedSince(proj, seqBefore);
    return out;
  };

  P.fn.import_sequences_from_project = function (a) {
    var proj = P.project();
    var p = P.requireFile(P.need(a, "project_path"));
    var ids = P.need(a, "sequence_ids");
    var wanted = [];
    var itemsBefore, seqBefore, seqs, i;
    if (!/\.prproj$/i.test(p)) {
      P.fail("project_path must be a .prproj file: " + p, "BAD_ARGS");
    }
    if (!P.isArray(ids) || ids.length === 0) {
      P.fail("sequence_ids must be a non-empty array.", "BAD_ARGS");
    }
    for (i = 0; i < ids.length; i++) {
      wanted.push(String(ids[i]));
    }
    itemsBefore = itemIds(proj);
    seqBefore = sequenceIds(proj);
    proj.importSequences(P.nativePath(P.fsPath(p)), wanted);
    seqs = sequencesAddedSince(proj, seqBefore);
    if (seqs.length === 0) {
      P.fail("No sequence was imported. Check that sequence_ids are ids of sequences inside " + p + " (list_sequences_in_project_file shows them).", "NOT_FOUND");
    }
    return { imported_sequences: seqs.length, requested: wanted.length, sequences: seqs, items: itemsAddedSince(proj, itemsBefore) };
  };

  P.fn.consolidate_duplicates = function () {
    var proj = P.project();
    var before = countItems(proj).items;
    var after;
    proj.consolidateDuplicates();
    after = countItems(proj).items;
    return { items_before: before, items_after: after, removed: before - after };
  };

  P.fn.get_insertion_bin = function () {
    var proj = P.project();
    var bin = proj.getInsertionBin();
    if (!bin) {
      bin = proj.rootItem;
    }
    return describeBin(proj, bin);
  };

  // ---- colour settings -------------------------------------------------------------------
  P.fn.get_graphics_white_luminance = function () {
    var proj = P.project();
    return { nits: Number(proj.getGraphicsWhiteLuminance()), supported: numberList(proj.getSupportedGraphicsWhiteLuminances()) };
  };

  P.fn.set_graphics_white_luminance = function (a) {
    var proj = P.project();
    var want = Number(P.need(a, "nits"));
    var supported = numberList(proj.getSupportedGraphicsWhiteLuminances());
    var before = Number(proj.getGraphicsWhiteLuminance());
    var now;
    if (P.indexOf(supported, want) < 0) {
      P.fail("Unsupported graphics white luminance " + a.nits + ". Supported values: " + supported.join(", "), "BAD_ARGS");
    }
    proj.setGraphicsWhiteLuminance(want);
    now = Number(proj.getGraphicsWhiteLuminance());
    if (now !== want) {
      P.fail("Premiere Pro kept the graphics white luminance at " + now + ".", "FAILED");
    }
    return { nits: now, previous: before, changed: now !== before, supported: supported };
  };

  P.fn.get_lut_interpolation_method = function () {
    var proj = P.project();
    var n = Number(proj.getLUTInterpolationMethod());
    return { method: n, name: describeLut(n), supported: lutMethods(proj) };
  };

  P.fn.set_lut_interpolation_method = function (a) {
    var proj = P.project();
    var raw = P.need(a, "method");
    var supported = numberList(proj.getSupportedLUTInterpolationMethods());
    var before = Number(proj.getLUTInterpolationMethod());
    var want, now;
    if (typeof raw === "number") {
      want = raw;
    } else {
      want = P.indexOf(LUT_NAMES, P.lower(raw));
      if (want < 0 && /^\d+$/.test(String(raw))) {
        want = Number(raw);
      }
    }
    if (P.indexOf(supported, want) < 0) {
      P.fail('Unsupported LUT interpolation method "' + raw + '". Use 0 (trilinear) or 1 (tetrahedral).', "BAD_ARGS");
    }
    proj.setLUTInterpolationMethod(want);
    now = Number(proj.getLUTInterpolationMethod());
    if (now !== want) {
      P.fail("Premiere Pro kept the LUT interpolation method at " + now + ".", "FAILED");
    }
    return { method: now, name: describeLut(now), previous: before, changed: now !== before, supported: lutMethods(proj) };
  };

  // ---- undo history ----------------------------------------------------------------------
  // qe.project.undoStackIndex() does not move with edits in 26.5 (it read 415 before and after a
  // razor cut and its undo), so it is not reported. undo()/redo() return true even when nothing
  // is left to undo, so "steps" counts accepted commands, not verified changes.
  function stepHistory(a, method) {
    var count = P.has(a, "count") ? Number(a.count) : 1;
    var done = 0;
    var qp, i;
    P.project();
    if (isNaN(count) || count < 1 || count > 20) {
      P.fail("count must be between 1 and 20.", "BAD_ARGS");
    }
    qp = P.qe().project;
    for (i = 0; i < count; i++) {
      if (!qp[method]()) {
        break;
      }
      done++;
    }
    if (done === 0) {
      P.fail("Premiere Pro refused the " + method + " command.", "FAILED");
    }
    return { steps: done, requested: count };
  }

  P.fn.undo = function (a) {
    return stepHistory(a, "undo");
  };

  P.fn.redo = function (a) {
    return stepHistory(a, "redo");
  };

  // ---- renderer / cache ------------------------------------------------------------------
  function rendererNames(qp) {
    var list = qp.getRendererNames();
    var out = [];
    var i;
    for (i = 0; list && i < list.length; i++) {
      out.push(String(list[i]));
    }
    return out;
  }

  P.fn.list_renderers = function () {
    var qp;
    P.project();
    qp = P.qe().project;
    return { current: String(qp.currentRendererName), renderers: rendererNames(qp) };
  };

  P.fn.set_renderer = function (a) {
    var want = P.trim(String(P.need(a, "name")));
    var qp, names, before, match, hits, i, now;
    P.project();
    qp = P.qe().project;
    names = rendererNames(qp);
    before = String(qp.currentRendererName);
    match = null;
    for (i = 0; i < names.length; i++) {
      if (P.lower(names[i]) === P.lower(want)) {
        match = names[i];
      }
    }
    if (match === null) {
      hits = P.filter(names, function (n) {
        return P.lower(n).indexOf(P.lower(want)) >= 0;
      });
      if (hits.length === 1) {
        match = hits[0];
      } else if (hits.length > 1) {
        P.fail('"' + want + '" matches several renderers: ' + hits.join(" | "), "BAD_ARGS");
      }
    }
    if (match === null) {
      P.fail('No renderer named "' + want + '". Available: ' + names.join(" | "), "NOT_FOUND");
    }
    if (match !== before) {
      qp.setRenderer(match);
    }
    now = String(qp.currentRendererName);
    if (now !== match) {
      P.fail("Premiere Pro kept the renderer at " + now + ".", "FAILED");
    }
    return { renderer: now, previous: before, changed: now !== before, renderers: names };
  };

  P.fn.flush_project_cache = function () {
    var qp, ok;
    P.project();
    qp = P.qe().project;
    ok = qp.flushCache();
    if (ok === false) {
      P.fail("Premiere Pro reported that the cache could not be flushed.", "FAILED");
    }
    return { flushed: true };
  };

  // ---- background media processing -------------------------------------------------------
  P.fn.get_media_processing_status = function () {
    P.project();
    return mediaStatus();
  };

  // ---- scratch disks / ingest ------------------------------------------------------------
  P.fn.get_scratch_disk_paths = function () {
    P.project();
    return { scratch_disks: scratchDisks() };
  };

  P.fn.set_scratch_disk_path = function (a) {
    var type = P.lower(P.need(a, "type"));
    var entry = SCRATCH[type];
    var value, before, now, folder;
    P.project();
    if (!entry || !SCRATCH.hasOwnProperty(type)) {
      P.fail("Unknown scratch disk type " + a.type + ". Use one of: " + P.keys(SCRATCH).join(", "), "BAD_ARGS");
    }
    if (entry[0] === null) {
      P.fail("Premiere Pro " + app.version + " does not let scripts change the " + type + " scratch disk.", "UNSUPPORTED");
    }
    if (a.same_as_project) {
      value = "SameAsProject";
    } else {
      folder = new Folder(P.fsPath(P.need(a, "path")));
      if (!folder.exists) {
        P.fail("Folder not found: " + a.path, "FILE_NOT_FOUND");
      }
      value = P.nativePath(P.fsPath(a.path));
    }
    before = readScratch(type);
    app.setScratchDiskPath(value, ScratchDiskType[entry[0]]);
    now = readScratch(type);
    if (now === null || (a.same_as_project ? now !== "SameAsProject" : normPath(now) !== normPath(value))) {
      P.fail("Premiere Pro did not change the " + type + " scratch disk (it reads back as " + now + ").", "FAILED");
    }
    return { type: type, path: now, previous: before, changed: now !== before };
  };

  P.fn.set_transcode_on_ingest = function (a) {
    var proj = P.project();
    var want = !!P.need(a, "enabled");
    var state = !!proj.setEnableTranscodeOnIngest(want);
    if (state !== want) {
      P.fail("Premiere Pro reports ingest is " + (state ? "on" : "off") + " after the change.", "FAILED");
    }
    return { enabled: state };
  };
})();
