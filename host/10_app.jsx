/*
 * mcp-premiere-pro host library - group "app": connection, diagnostics, escape hatches.
 */
(function () {
  var P = $._pmcp;

  P.fn.ping = function () {
    return {
      pong: true,
      app_version: app.version,
      host_version: P.version,
      project_open: P.hasProject(),
      project_name: P.hasProject() ? app.project.name : null
    };
  };

  // These are plain properties in current builds and were methods in older ones.
  function prefPath(member) {
    return P.attempt(function () {
      var v = app[member];
      return typeof v === "function" ? v.call(app) : v;
    }, null);
  }

  P.fn.get_app_info = function () {
    var qeOk = P.attempt(function () {
      app.enableQE();
      return typeof qe !== "undefined" && !!qe;
    }, false);
    var projects = [];
    var i;
    for (i = 0; i < app.projects.numProjects; i++) {
      projects.push({ name: app.projects[i].name, path: app.projects[i].path });
    }
    return {
      app_name: "Adobe Premiere Pro",
      version: app.version,
      build: app.build,
      app_path: P.attempt(function () {
        return app.path;
      }, null),
      os: $.os,
      locale: $.locale,
      extendscript_version: $.version,
      qe_available: qeOk,
      host_library_version: P.version,
      host_function_count: P.keys(P.fn).length,
      open_projects: projects,
      active_project: P.hasProject() ? { name: app.project.name, path: app.project.path } : null,
      proxies_enabled: P.attempt(function () {
        return !!app.getEnableProxies();
      }, null),
      app_prefs_path: prefPath("getAppPrefPath"),
      user_prefs_path: prefPath("getPProPrefPath"),
      system_prefs_path: prefPath("getAppSystemPrefPath")
    };
  };

  /**
   * Run caller-supplied ExtendScript. With as_function the script is the body of a function,
   * so it can use `return`; otherwise the value of the last expression is returned.
   */
  P.fn.execute_extendscript = function (a) {
    var script = String(P.need(a, "script"));
    var value;
    if (a.enable_qe) {
      P.qe();
    }
    if (a.as_function) {
      value = eval("(function(){" + script + "\n})()");
    } else {
      value = eval(script);
    }
    return { result: P.plain(value), type: value === null ? "null" : typeof value };
  };

  /** Reflect any DOM object: its class name, properties (optionally with values) and methods. */
  P.fn.inspect_dom_object = function (a) {
    var expr = String(P.need(a, "expression"));
    var obj;
    if (/^\s*qe\b/.test(expr)) {
      P.qe();
    }
    obj = eval("(" + expr + ")");
    var out = P.inspect(obj, !!a.include_values, a.max_items);
    out.expression = expr;
    return out;
  };
})();
