/*
 * mcp-premiere-pro host library - group "application": workspaces, the proxies toggle,
 * the Events panel, preferences and sequence presets. (convert_time is computed by the server.)
 */
(function () {
  var P = $._pmcp;

  // Premiere records the workspace name here. It is written when the preferences are flushed,
  // so it can lag behind a switch made a moment ago.
  var WORKSPACE_PREF = "FE.Application.LastWorkspaceName";

  function workspaceNames() {
    var list = app.getWorkspaces();
    var out = [];
    var i;
    if (list) {
      for (i = 0; i < list.length; i++) {
        out.push(String(list[i]));
      }
    }
    return out;
  }

  function prefs() {
    if (!app.properties) {
      P.fail("app.properties is not available in this Premiere Pro build.", "UNSUPPORTED");
    }
    return app.properties;
  }

  function prefKey(a) {
    var key = P.trim(String(P.need(a, "key")));
    if (key === "") {
      P.fail("key must not be empty.", "BAD_ARGS");
    }
    return key;
  }

  /** Premiere stores every preference as text. Offer the obvious typed reading next to it. */
  function parsePref(text) {
    if (text === "true") {
      return true;
    }
    if (text === "false") {
      return false;
    }
    if (/^-?\d+(\.\d+)?$/.test(text) && text.length < 16) {
      return Number(text);
    }
    return text;
  }

  function readPref(key) {
    var p = prefs();
    var exists = !!p.doesPropertyExist(key);
    var value = null;
    if (exists) {
      value = String(p.getProperty(key));
    }
    return {
      key: key,
      exists: exists,
      value: value,
      parsed: exists ? parsePref(value) : null,
      read_only: exists
        ? !!P.attempt(function () {
            return p.isPropertyReadOnly(key);
          }, false)
        : false
    };
  }

  P.fn.list_workspaces = function () {
    var names = workspaceNames();
    var last = P.attempt(function () {
      return String(app.properties.getProperty(WORKSPACE_PREF));
    }, null);
    return {
      count: names.length,
      workspaces: names,
      last_recorded_workspace: last && P.indexOf(names, last) >= 0 ? last : null
    };
  };

  P.fn.set_workspace = function (a) {
    var want = P.trim(String(P.need(a, "name")));
    var names = workspaceNames();
    var match = null;
    var i, ok;
    for (i = 0; i < names.length; i++) {
      if (names[i] === want) {
        match = names[i];
        break;
      }
    }
    if (match === null) {
      for (i = 0; i < names.length; i++) {
        if (P.lower(names[i]) === P.lower(want)) {
          match = names[i];
          break;
        }
      }
    }
    if (match === null) {
      P.fail('No workspace named "' + want + '". Available: ' + names.join(", "), "NOT_FOUND");
    }
    ok = app.setWorkspace(match);
    if (!ok) {
      P.fail('Premiere Pro refused to switch to the workspace "' + match + '".', "FAILED");
    }
    return { workspace: match, switched: true };
  };

  P.fn.get_proxies_enabled = function () {
    return { enabled: !!app.getEnableProxies() };
  };

  P.fn.set_proxies_enabled = function (a) {
    var want = !!P.need(a, "enabled");
    var before = !!app.getEnableProxies();
    var now;
    app.setEnableProxies(want ? 1 : 0);
    now = !!app.getEnableProxies();
    if (now !== want) {
      P.fail("Premiere Pro did not change the Enable Proxies toggle.", "FAILED");
    }
    return { enabled: now, previous: before, changed: now !== before };
  };

  P.fn.show_event_message = function (a) {
    var message = String(P.need(a, "message"));
    var level = P.has(a, "level") ? P.lower(a.level) : "info";
    var ok;
    if (level !== "info" && level !== "warning" && level !== "error") {
      P.fail('level must be "info", "warning" or "error".', "BAD_ARGS");
    }
    ok = app.setSDKEventMessage(message, level);
    if (!ok) {
      P.fail("Premiere Pro did not accept the event message.", "FAILED");
    }
    return { posted: true, level: level, message: message };
  };

  P.fn.get_preference = function (a) {
    return readPref(prefKey(a));
  };

  P.fn.has_preference = function (a) {
    var r = readPref(prefKey(a));
    return { key: r.key, exists: r.exists, read_only: r.read_only };
  };

  P.fn.set_preference = function (a) {
    var key = prefKey(a);
    var value = P.need(a, "value");
    var persistent = P.has(a, "persistent") ? !!a.persistent : true;
    var create = P.has(a, "create") ? !!a.create : true;
    var before = readPref(key);
    var type = typeof value;
    var after;
    if (type !== "string" && type !== "number" && type !== "boolean") {
      P.fail("value must be a string, a number or a boolean.", "BAD_ARGS");
    }
    if (!before.exists && !create) {
      P.fail('Preference "' + key + '" does not exist (pass create=true to add it).', "NOT_FOUND");
    }
    if (before.exists && before.read_only) {
      P.fail('Preference "' + key + '" is read-only.', "UNSUPPORTED");
    }
    prefs().setProperty(key, value, persistent ? 1 : 0, create);
    after = readPref(key);
    if (!after.exists || after.value !== String(value)) {
      P.fail('Premiere Pro did not store "' + key + '" (it reads back as ' + (after.exists ? '"' + after.value + '"' : "missing") + ").", "FAILED");
    }
    return {
      key: key,
      value: after.value,
      parsed: after.parsed,
      previous: before.value,
      existed: before.exists,
      changed: !before.exists || before.value !== after.value,
      persistent: persistent
    };
  };

  P.fn.clear_preference = function (a) {
    var key = prefKey(a);
    var before = readPref(key);
    var after;
    if (before.exists) {
      if (before.read_only) {
        P.fail('Preference "' + key + '" is read-only.', "UNSUPPORTED");
      }
      prefs().clearProperty(key);
    }
    after = readPref(key);
    return { key: key, existed: before.exists, previous: before.value, exists: after.exists, value: after.value };
  };

  /** Raw preset paths only; the server derives names and folders and applies the filter. */
  P.fn.list_sequence_presets = function () {
    var paths = P.qe().getSequencePresets();
    var out = [];
    var i;
    if (!paths) {
      P.fail("Premiere Pro returned no sequence presets.", "FAILED");
    }
    for (i = 0; i < paths.length; i++) {
      out.push(String(paths[i]));
    }
    return { paths: out };
  };
})();
