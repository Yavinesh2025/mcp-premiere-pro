/*
 * mcp-premiere-pro host library - fixtures for the live test suite (tests/live).
 * Functions whose names start with "_" are internal: they are not exposed as MCP tools.
 */
(function () {
  var P = $._pmcp;

  function norm(p) {
    return P.lower(P.fsPath(p)).replace(/^\/\/\?\//, "");
  }

  function isScratch(projectPath, scratchRoot) {
    return norm(projectPath).indexOf(norm(scratchRoot)) === 0;
  }

  /** Fail unless every open project lives under the scratch root. Never touches user projects. */
  function guard(scratchRoot) {
    var i;
    for (i = 0; i < app.projects.numProjects; i++) {
      if (!isScratch(app.projects[i].path, scratchRoot)) {
        P.fail(
          "A project that does not belong to the test suite is open (" + app.projects[i].name + "). Close it first: the live suite never runs next to real work.",
          "FOREIGN_PROJECT_OPEN"
        );
      }
    }
  }

  function closeScratchProjects(scratchRoot) {
    var closed = 0;
    var safety = 0;
    guard(scratchRoot);
    while (app.projects.numProjects > 0 && safety < 20) {
      safety++;
      app.project.closeDocument(false, false);
      closed++;
    }
    return closed;
  }

  P.fn._test_guard = function (a) {
    guard(P.need(a, "scratch_root"));
    return { ok: true, project_path: P.hasProject() ? app.project.path : null, open_projects: app.projects.numProjects };
  };

  /** Close leftovers, create a fresh scratch project and import the test media. */
  P.fn._test_open = function (a) {
    var scratchRoot = P.need(a, "scratch_root");
    var projectPath = P.need(a, "project_path");
    var files = a.files || {};
    var paths = [];
    var items = {};
    var k, i, child, base;
    closeScratchProjects(scratchRoot);
    if (!isScratch(projectPath, scratchRoot)) {
      P.fail("project_path must be inside scratch_root", "BAD_ARGS");
    }
    if (!app.newProject(P.fsPath(projectPath))) {
      P.fail("Premiere could not create the scratch project at " + projectPath, "FAILED");
    }
    for (k in files) {
      if (files.hasOwnProperty(k)) {
        paths.push(P.fsPath(files[k]));
      }
    }
    if (paths.length) {
      app.project.importFiles(paths, true, app.project.rootItem, false);
    }
    for (k in files) {
      if (files.hasOwnProperty(k)) {
        base = P.fsPath(files[k]).split("/").pop();
        for (i = 0; i < app.project.rootItem.children.numItems; i++) {
          child = app.project.rootItem.children[i];
          if (child.name === base) {
            items[k] = String(child.nodeId);
          }
        }
      }
    }
    return { project_path: app.project.path, project_name: app.project.name, items: items };
  };

  /** Build a fresh sequence from project items (placed back to back on V1/A1) and describe it. */
  P.fn._test_sequence = function (a) {
    var proj = P.project();
    var ids = P.need(a, "item_ids");
    var clips = [];
    var i, seq, out;
    guard(P.need(a, "scratch_root"));
    for (i = 0; i < ids.length; i++) {
      clips.push(P.item({ item_id: ids[i] }));
    }
    seq = proj.createNewSequenceFromClips(String(P.need(a, "name")), clips, proj.rootItem);
    if (!seq) {
      P.fail("createNewSequenceFromClips returned nothing", "FAILED");
    }
    P.activate(seq);
    out = P.describeSeq(seq);
    out.video = [];
    out.audio = [];
    P.eachClip(seq, function (c, tt, ti, ci) {
      var list = tt === "video" ? out.video : out.audio;
      while (list.length <= ti) {
        list.push([]);
      }
      list[ti].push(P.describeClip(c, tt, ti, ci));
    });
    return out;
  };

  P.fn._test_close = function (a) {
    return { closed: closeScratchProjects(P.need(a, "scratch_root")) };
  };
})();
