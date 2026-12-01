/*
 * MCP Premiere Pro Bridge - CEP panel.
 *
 * A deliberately tiny, stable relay. It hosts a local IPC endpoint (a named pipe on
 * Windows, a Unix domain socket on macOS), authenticates clients with a per-session
 * token, and evaluates the ExtendScript they send inside Premiere Pro. All tool logic
 * lives in the MCP server, so this file rarely needs to change.
 *
 * Wire protocol: newline-delimited JSON.
 *   -> {id, type:"hello", token}        <- {id, ok:true, result:{...bridge info}}
 *   -> {id, type:"ping"}                <- {id, ok:true, result:{pong:true, time}}
 *   -> {id, type:"eval", script}        <- {id, ok:true, result:"<string from ExtendScript>"}
 *   -> {id, type:"reload"}              <- {id, ok:true}   (then the panel reloads itself)
 */
(function () {
  "use strict";

  var PANEL_VERSION = "1.0.3";
  // A client must authenticate this fast, and no single message may exceed this size.
  var HANDSHAKE_MS = 10000;
  var MAX_LINE_BYTES = 16 * 1024 * 1024;
  // An eval still running after this long means the ExtendScript engine is stuck (or doing a
  // very long export). New evals cannot run before it finishes, so they fail fast instead of queueing.
  var BUSY_LIMIT_MS = 90000;
  var PROTOCOL = 1;
  var APP_ID = "mcp-premiere-pro";

  // ---- Node access -------------------------------------------------------------------
  function nodeRequire(name) {
    if (typeof require === "function") return require(name);
    var cn = typeof cep_node !== "undefined" ? cep_node : window.cep_node;
    if (cn && typeof cn.require === "function") return cn.require(name);
    throw new Error("Node.js is not enabled in this CEP panel (missing --enable-nodejs in CSXS/manifest.xml).");
  }

  var net, fs, os, path, crypto, proc;
  var ui = {};
  var state = { clients: 0, calls: 0, serving: false, endpoint: "", token: "", server: null, retryTimer: null, sockets: [], deadProbes: 0, fallbackSuffix: "", inflight: [] };

  function $(id) {
    return document.getElementById(id);
  }

  function setStatus(kind, text) {
    if (ui.dot) ui.dot.className = "dot dot-" + kind;
    if (ui.status) ui.status.textContent = text;
  }

  function log(text, isError) {
    if (!ui.log) return;
    var li = document.createElement("li");
    var t = document.createElement("time");
    t.textContent = new Date().toTimeString().slice(0, 8);
    li.appendChild(t);
    li.appendChild(document.createTextNode(text));
    if (isError) li.className = "err";
    ui.log.insertBefore(li, ui.log.firstChild);
    while (ui.log.childNodes.length > 60) ui.log.removeChild(ui.log.lastChild);
  }

  function refresh() {
    if (ui.clients) ui.clients.textContent = String(state.clients);
    if (ui.calls) ui.calls.textContent = String(state.calls);
    if (ui.endpoint) ui.endpoint.textContent = state.endpoint || "—";
  }

  // ---- Host (ExtendScript) -----------------------------------------------------------
  function hostEnvironment() {
    try {
      return JSON.parse(window.__adobe_cep__.getHostEnvironment());
    } catch (e) {
      return {};
    }
  }

  function evalHost(script, label, done) {
    var job = { label: label, started: Date.now() };
    state.inflight.push(job);
    function finish(result) {
      var at = state.inflight.indexOf(job);
      if (at >= 0) state.inflight.splice(at, 1);
      done(result);
    }
    try {
      window.__adobe_cep__.evalScript(script, function (result) {
        finish(typeof result === "string" ? result : String(result));
      });
    } catch (e) {
      finish("EvalScript error.");
    }
  }

  /** The oldest eval still waiting for the engine, or null. */
  function engineState() {
    if (!state.inflight.length) return { busy: false, queued: 0 };
    var oldest = state.inflight[0];
    return { busy: true, busy_for_ms: Date.now() - oldest.started, busy_with: oldest.label, queued: state.inflight.length };
  }

  // ---- Paths -------------------------------------------------------------------------
  function isWindows() {
    return proc.platform === "win32";
  }

  function stateDir() {
    if (proc.env.PMCP_STATE_DIR) return proc.env.PMCP_STATE_DIR;
    if (isWindows()) return path.join(proc.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), APP_ID);
    return path.join(os.homedir(), "Library", "Application Support", APP_ID);
  }

  function userTag() {
    var name = "user";
    try {
      name = os.userInfo().username || name;
    } catch (e) {}
    return String(name).replace(/[^A-Za-z0-9_-]/g, "_");
  }

  // Normally a fixed per-user name, so the visible panel and the background instance agree on
  // who serves. If that name is held by something that does not answer (a handle leaked by a
  // page reload, or a crashed process), fall back to a unique name: clients read the endpoint
  // from bridge.json, so any name works.
  function endpointPath() {
    if (proc.env.PMCP_ENDPOINT) return proc.env.PMCP_ENDPOINT;
    var name = APP_ID + "-" + userTag() + state.fallbackSuffix;
    if (isWindows()) return "\\\\.\\pipe\\" + name;
    var uid = typeof proc.getuid === "function" ? String(proc.getuid()) : userTag();
    var short = "pmcp-" + uid + state.fallbackSuffix + ".sock";
    var candidate = path.join(os.tmpdir(), short);
    return candidate.length <= 100 ? candidate : path.join("/tmp", short);
  }

  function infoFile() {
    return path.join(stateDir(), "bridge.json");
  }

  function bridgeInfo() {
    var env = hostEnvironment();
    return {
      protocol: PROTOCOL,
      panelVersion: PANEL_VERSION,
      endpoint: state.endpoint,
      pid: proc.pid,
      appId: env.appId || "PPRO",
      appName: env.appName || "",
      appVersion: env.appVersion || "",
      appLocale: env.appUILocale || env.appLocale || "",
      platform: proc.platform,
      node: proc.versions ? proc.versions.node : "",
      startedAt: state.startedAt,
    };
  }

  function writeInfoFile() {
    var dir = stateDir();
    fs.mkdirSync(dir, { recursive: true });
    var data = bridgeInfo();
    data.token = state.token;
    var tmp = infoFile() + "." + proc.pid + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 384 /* 0600 */ });
    fs.renameSync(tmp, infoFile());
  }

  function removeInfoFile() {
    try {
      var cur = JSON.parse(fs.readFileSync(infoFile(), "utf8"));
      if (cur && cur.token === state.token) fs.unlinkSync(infoFile());
    } catch (e) {}
  }

  function safeEqual(a, b) {
    if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
    var diff = 0;
    for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
  }

  // ---- Connections -------------------------------------------------------------------
  function handleConnection(sock) {
    var authed = false;
    var buffer = "";
    sock.setEncoding("utf8");
    state.sockets.push(sock);
    var handshakeTimer = setTimeout(function () {
      if (!authed) sock.destroy();
    }, HANDSHAKE_MS);

    function send(obj) {
      if (!sock.destroyed) sock.write(JSON.stringify(obj) + "\n");
    }

    function onMessage(msg) {
      if (!authed) {
        if (msg && msg.type === "hello" && safeEqual(msg.token, state.token)) {
          authed = true;
          clearTimeout(handshakeTimer);
          state.clients++;
          refresh();
          log("client connected");
          send({ id: msg.id, ok: true, result: bridgeInfo() });
        } else {
          send({ id: msg ? msg.id : null, ok: false, error: { code: "UNAUTHORIZED", message: "Bad or missing bridge token." } });
          sock.destroy();
        }
        return;
      }
      if (msg.type === "ping") {
        send({ id: msg.id, ok: true, result: { pong: true, time: Date.now(), engine: engineState() } });
      } else if (msg.type === "eval") {
        if (typeof msg.script !== "string") {
          send({ id: msg.id, ok: false, error: { code: "BAD_REQUEST", message: "eval needs a script string." } });
          return;
        }
        var started = Date.now();
        var label = typeof msg.label === "string" ? msg.label : "eval";
        var eng = engineState();
        if (eng.busy && eng.busy_for_ms > BUSY_LIMIT_MS) {
          log("rejected " + label + ": engine busy " + Math.round(eng.busy_for_ms / 1000) + " s with " + eng.busy_with, true);
          send({
            id: msg.id,
            ok: false,
            error: {
              code: "ENGINE_BUSY",
              message:
                "Premiere Pro's script engine has been busy for " + Math.round(eng.busy_for_ms / 1000) + " s with \"" + eng.busy_with + "\". " +
                "If that is not a long export, the engine is stuck: save your work from the Premiere UI and restart Premiere Pro."
            }
          });
          return;
        }
        evalHost(msg.script, label, function (result) {
          state.calls++;
          if (ui.last) ui.last.textContent = label + " (" + (Date.now() - started) + " ms)";
          refresh();
          log(label + "  " + (Date.now() - started) + " ms", result === "EvalScript error.");
          send({ id: msg.id, ok: true, result: result });
        });
      } else if (msg.type === "reload") {
        send({ id: msg.id, ok: true, result: { reloading: true } });
        setTimeout(function () {
          shutdown();
          window.location.reload();
        }, 150);
      } else {
        send({ id: msg.id, ok: false, error: { code: "BAD_REQUEST", message: "Unknown message type: " + msg.type } });
      }
    }

    sock.on("data", function (chunk) {
      buffer += chunk;
      if (buffer.length > MAX_LINE_BYTES) {
        send({ id: null, ok: false, error: { code: "TOO_LARGE", message: "Message too large." } });
        sock.destroy();
        return;
      }
      var nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        var line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        var msg;
        try {
          msg = JSON.parse(line);
        } catch (e) {
          send({ id: null, ok: false, error: { code: "BAD_JSON", message: "Request was not valid JSON." } });
          continue;
        }
        try {
          onMessage(msg);
        } catch (e2) {
          send({ id: msg && msg.id, ok: false, error: { code: "PANEL_ERROR", message: String(e2 && e2.message ? e2.message : e2) } });
        }
      }
    });
    sock.on("close", function () {
      clearTimeout(handshakeTimer);
      var at = state.sockets.indexOf(sock);
      if (at >= 0) state.sockets.splice(at, 1);
      if (authed) {
        state.clients = Math.max(0, state.clients - 1);
        refresh();
        log("client disconnected");
      }
    });
    sock.on("error", function () {});
  }

  // ---- Server lifecycle --------------------------------------------------------------
  function listen() {
    var endpoint = endpointPath();
    var server = net.createServer(handleConnection);

    server.on("error", function (err) {
      if (err && err.code === "EADDRINUSE") {
        probeExisting(endpoint);
      } else {
        setStatus("bad", "Bridge error: " + (err && err.message ? err.message : err));
        log("listen error: " + (err && err.code ? err.code : err), true);
        scheduleRetry();
      }
    });

    server.listen(endpoint, function () {
      state.server = server;
      state.serving = true;
      state.deadProbes = 0;
      state.endpoint = endpoint;
      state.token = crypto.randomBytes(32).toString("hex");
      state.startedAt = new Date().toISOString();
      try {
        writeInfoFile();
        setStatus("ok", "Bridge running. Premiere Pro is ready for MCP clients.");
        log("listening");
      } catch (e) {
        setStatus("bad", "Could not write bridge.json: " + e.message);
        log("bridge.json write failed: " + e.message, true);
      }
      refresh();
    });
  }

  // The endpoint is taken: either our twin instance (background + visible panel both run
  // this file) already serves it, or a dead process left a stale socket file behind.
  function probeExisting(endpoint) {
    var probe = net.connect(endpoint);
    var settled = false;
    function finish(alive) {
      if (settled) return;
      settled = true;
      probe.destroy();
      if (alive) {
        state.deadProbes = 0;
        state.endpoint = endpoint;
        setStatus("ok", "Bridge is running in the other panel instance.");
        refresh();
      } else {
        state.deadProbes++;
        if (!isWindows()) {
          try {
            fs.unlinkSync(endpoint);
          } catch (e) {}
        }
        if (state.deadProbes >= 3 && !state.fallbackSuffix) {
          state.fallbackSuffix = "-" + proc.pid + "-" + crypto.randomBytes(3).toString("hex");
          log("endpoint is held but silent; using a unique endpoint");
        }
      }
      scheduleRetry(alive ? 5000 : 500);
    }
    probe.on("connect", function () {
      probe.write(JSON.stringify({ id: 0, type: "ping" }) + "\n");
    });
    probe.on("data", function (chunk) {
      if (String(chunk).indexOf("{") >= 0) finish(true);
    });
    probe.on("error", function () {
      finish(false);
    });
    setTimeout(function () {
      finish(false);
    }, 1500);
  }

  function scheduleRetry(delay) {
    if (state.retryTimer) clearTimeout(state.retryTimer);
    state.retryTimer = setTimeout(function () {
      state.retryTimer = null;
      if (!state.serving) listen();
    }, delay || 3000);
  }

  function shutdown() {
    if (state.retryTimer) clearTimeout(state.retryTimer);
    if (state.healTimer) clearInterval(state.healTimer);
    if (state.serving) {
      removeInfoFile();
      var open = state.sockets.slice();
      for (var i = 0; i < open.length; i++) {
        try {
          open[i].destroy();
        } catch (e) {}
      }
      state.sockets = [];
      try {
        state.server.close();
      } catch (e2) {}
      state.serving = false;
    }
  }

  // bridge.json is how clients find us. If it disappears while we are serving (deleted by a
  // cleanup tool, or removed by the other instance closing), put it back.
  function healInfoFile() {
    if (!state.serving) return;
    try {
      if (!fs.existsSync(infoFile())) {
        writeInfoFile();
        log("bridge.json was missing; rewritten");
      }
    } catch (e) {}
  }

  function start() {
    ui = { dot: $("dot"), status: $("status"), endpoint: $("endpoint"), clients: $("clients"), calls: $("calls"), last: $("last"), log: $("log"), version: $("version") };
    if (ui.version) ui.version.textContent = "v" + PANEL_VERSION;
    try {
      net = nodeRequire("net");
      fs = nodeRequire("fs");
      os = nodeRequire("os");
      path = nodeRequire("path");
      crypto = nodeRequire("crypto");
      proc = typeof process !== "undefined" ? process : nodeRequire("process");
    } catch (e) {
      setStatus("bad", e.message);
      return;
    }
    window.addEventListener("beforeunload", shutdown);
    state.healTimer = setInterval(healInfoFile, 5000);
    listen();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
