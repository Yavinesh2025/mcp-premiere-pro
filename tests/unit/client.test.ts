import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BridgeClient, BridgeError, buildCallScript, buildLoadHostScript, esLiteral, parseHostEnvelope } from "../../src/bridge/client.js";
import { FakePanel, sleep, waitFor } from "./_fake-panel.js";
import { coreBundleSource, createHostVm, type HostVm } from "./_host-vm.js";

const NEED_HOST = "__PMCP_NEED_HOST__";
const ASCII_ONE_LINE = /^[\x20-\x7e]*$/;

const TRICKY_STRINGS = [
  "",
  "plain",
  'double "quotes" and \'single\'',
  "back\\slash and C:\\Users\\name",
  "line1\nline2\r\n\ttabbed",
  "caf\u00e9 na\u00efve \u00fcber",
  "\u65e5\u672c\u8a9e \u0440\u0443\u0441\u0441\u043a\u0438\u0439",
  "emoji \ud83d\ude00 pair",
  "separators \u2028 and \u2029",
  "controls \u0000 \u0001 \u001f \u007f \u0080 \u00a0",
  "last BMP \uffff",
  "${not} `a template`",
];

async function rejection(p: Promise<unknown>): Promise<BridgeError> {
  try {
    await p;
  } catch (e) {
    return e as BridgeError;
  }
  throw new Error("expected the call to be rejected, but it resolved");
}

function thrown(fn: () => unknown): BridgeError {
  try {
    fn();
  } catch (e) {
    return e as BridgeError;
  }
  throw new Error("expected a throw");
}

describe("esLiteral", () => {
  it.each(TRICKY_STRINGS.map((s) => [JSON.stringify(s), s]))("produces an ASCII literal that evaluates back to %s", (_label, value) => {
    const lit = esLiteral(value);
    expect(lit).toMatch(ASCII_ONE_LINE);
    expect(vm.runInNewContext(lit)).toBe(value);
  });

  it("escapes every UTF-16 code unit above 0x7e", () => {
    let all = "";
    for (let c = 0x7f; c <= 0xffff; c += 0x3d) all += String.fromCharCode(c);
    const lit = esLiteral(all);
    expect(lit).toMatch(ASCII_ONE_LINE);
    expect(vm.runInNewContext(lit)).toBe(all);
  });
});

describe("buildCallScript", () => {
  const dispatcher = () => {
    const calls: Array<{ fn: string; json: string }> = [];
    return { calls, dispatch: (fn: string, json: string) => (calls.push({ fn, json }), '{"ok":true,"data":1}') };
  };

  it("is one ASCII line whatever the arguments contain", () => {
    const script = buildCallScript("set_name", { name: TRICKY_STRINGS.join("|") }, "abc123");
    expect(script).toMatch(ASCII_ONE_LINE);
  });

  it("asks for the host library when it is not loaded", () => {
    expect(vm.runInNewContext(buildCallScript("ping", {}, "h1"), { $: {} })).toBe(NEED_HOST);
  });

  it("asks for the host library when a different version is loaded, without calling it", () => {
    const d = dispatcher();
    const result = vm.runInNewContext(buildCallScript("ping", {}, "new-hash"), { $: { _pmcp: { hash: "old-hash", dispatch: d.dispatch } } });
    expect(result).toBe(NEED_HOST);
    expect(d.calls).toEqual([]);
  });

  it("dispatches the function with the arguments as JSON when the hash matches", () => {
    const d = dispatcher();
    const args = { name: 'A "quoted" \u00e9\u65e5\ud83d\ude00\u2028 name', path: "C:\\clips\\a.mp4", nested: { list: [1, 2.5, null, true] } };
    const result = vm.runInNewContext(buildCallScript("rename_clip", args, "h1"), { $: { _pmcp: { hash: "h1", dispatch: d.dispatch } } });
    expect(result).toBe('{"ok":true,"data":1}');
    expect(d.calls).toHaveLength(1);
    expect(d.calls[0].fn).toBe("rename_clip");
    expect(JSON.parse(d.calls[0].json)).toEqual(args);
  });

  it("sends an empty object when there are no arguments", () => {
    const d = dispatcher();
    vm.runInNewContext(buildCallScript("ping", undefined, "h1"), { $: { _pmcp: { hash: "h1", dispatch: d.dispatch } } });
    expect(JSON.parse(d.calls[0].json)).toEqual({});
  });
});

describe("buildLoadHostScript", () => {
  function engine(evalFile: (sandbox: any, file: any) => void) {
    const sandbox: any = { $: {}, File: function (this: any, p: string) { this.given = p; } };
    sandbox.$.evalFile = (file: any) => evalFile(sandbox, file);
    return sandbox;
  }

  it("evaluates the bundle with forward slashes and stamps the hash", () => {
    let seen = "";
    const sandbox = engine((sb, file) => {
      seen = file.given;
      sb.$._pmcp = {};
    });
    const bundle = "C:\\Users\\Jos\u00e9 O'Neil\\My \"Tools\"\\dist\\host.jsx";
    const script = buildLoadHostScript(bundle, "cafe1234");
    expect(script).toMatch(ASCII_ONE_LINE);
    expect(vm.runInNewContext(script, sandbox)).toBe("ok");
    expect(seen).toBe("C:/Users/Jos\u00e9 O'Neil/My \"Tools\"/dist/host.jsx");
    expect(sandbox.$._pmcp.hash).toBe("cafe1234");
  });

  it("reports a bundle that throws while loading, with the line", () => {
    const sandbox = engine(() => {
      throw Object.assign(new Error("Syntax error"), { line: 42 });
    });
    expect(vm.runInNewContext(buildLoadHostScript("/x/host.jsx", "h"), sandbox)).toBe("err:Syntax error (line 42)");
  });

  it("reports a bundle that does not define the library", () => {
    const sandbox = engine(() => {});
    expect(vm.runInNewContext(buildLoadHostScript("/x/host.jsx", "h"), sandbox)).toMatch(/^err:.*\$\._pmcp/);
  });
});

describe("parseHostEnvelope", () => {
  it("returns the data of a success envelope", () => {
    expect(parseHostEnvelope("f", '{"ok":true,"data":{"a":[1,2]}}')).toEqual({ a: [1, 2] });
    expect(parseHostEnvelope("f", '{"ok":true,"data":null}')).toBeNull();
    expect(parseHostEnvelope("f", '{"ok":true,"data":0}')).toBe(0);
  });

  it("turns an error envelope into a BridgeError with its code, message, hint and details", () => {
    const err = thrown(() => parseHostEnvelope("f", JSON.stringify({ ok: false, error: { code: "NOT_FOUND", message: "No clip", hint: "List clips first", details: { clip_id: "9" } } })));
    expect(err).toBeInstanceOf(BridgeError);
    expect(err).toMatchObject({ code: "NOT_FOUND", message: "No clip", hint: "List clips first", details: { clip_id: "9" } });
  });

  it("keeps the script line when there are no other details", () => {
    const err = thrown(() => parseHostEnvelope("f", '{"ok":false,"error":{"code":"SCRIPT_ERROR","message":"x is undefined","line":17}}'));
    expect(err).toMatchObject({ code: "SCRIPT_ERROR", details: { line: 17 } });
  });

  it("falls back to SCRIPT_ERROR and names the function when the envelope says nothing", () => {
    for (const raw of ['{"ok":false}', "{}", "null", '{"ok":"true","data":1}']) {
      const err = thrown(() => parseHostEnvelope("trim_clip", raw));
      expect(err.code).toBe("SCRIPT_ERROR");
      expect(err.message).toContain("trim_clip");
    }
  });

  it("rejects text that is not JSON as BAD_HOST_RESPONSE with a bounded excerpt", () => {
    const err = thrown(() => parseHostEnvelope("export_frame", "undefined " + "x".repeat(5000)));
    expect(err).toBeInstanceOf(BridgeError);
    expect(err.code).toBe("BAD_HOST_RESPONSE");
    expect(err.message).toContain("export_frame");
    expect(String(err.details).startsWith("undefined x")).toBe(true);
    expect(String(err.details).length).toBeLessThanOrEqual(400);
  });
});

// A tiny tool group on top of the real core library, loaded through the real load script.
const TEST_GROUP = `
(function () {
  var P = $._pmcp;
  P.fn.echo = function (a) { return { got: a }; };
  P.fn.nothing = function () {};
  P.fn.missing_clip = function (a) { P.fail("No clip with clip_id " + a.clip_id, "NOT_FOUND", { clip_id: a.clip_id }); };
  P.fn.crash = function () { var x = null; return x.y; };
})();
`;

describe("BridgeClient against a fake panel", () => {
  let panel: FakePanel;
  let client: BridgeClient;
  let bundle: string;
  let premiere: HostVm;

  /** Make the panel evaluate scripts in a fake ExtendScript engine, as CEP's evalScript does. */
  function usePremiere(): void {
    premiere = createHostVm({ load: false });
    panel.evalScript = (script) => {
      try {
        return String(premiere.run(script));
      } catch {
        return "EvalScript error.";
      }
    };
  }

  function writeBundle(source: string): void {
    const previous = fs.existsSync(bundle) ? fs.statSync(bundle).mtimeMs : 0;
    fs.writeFileSync(bundle, source);
    // Make sure the modification time moves even on a coarse file system clock.
    const next = new Date(Math.max(Date.now(), previous + 2000));
    fs.utimesSync(bundle, next, next);
  }

  beforeEach(async () => {
    panel = new FakePanel();
    await panel.start();
    bundle = path.join(panel.dir, "host.jsx");
    writeBundle(coreBundleSource(TEST_GROUP));
    client = new BridgeClient({ infoFile: panel.infoFile, hostBundle: bundle, defaultTimeoutMs: 3000, connectTimeoutMs: 3000 });
  });

  afterEach(async () => {
    client.close();
    await panel.stop();
  });

  describe("handshake", () => {
    it("sends the token from bridge.json first and returns the panel's info", async () => {
      expect(client.isConnected).toBe(false);
      const info = await client.connect();
      expect(info).toMatchObject({ protocol: 1, appVersion: "26.5.2", endpoint: panel.endpoint });
      expect(client.isConnected).toBe(true);
      expect(client.bridgeInfo).toEqual(info);
      expect(panel.messages).toHaveLength(1);
      expect(panel.messages[0]).toMatchObject({ type: "hello", token: panel.token });
    });

    it("connects once for concurrent and repeated callers", async () => {
      panel.evalScript = (script) => `echo:${script}`;
      const [a, b] = await Promise.all([client.evalRaw("a"), client.evalRaw("b"), client.connect()]);
      await client.connect();
      expect([a, b]).toEqual(["echo:a", "echo:b"]);
      expect(panel.hellos).toHaveLength(1);
    });

    it("fails with UNAUTHORIZED when the token is wrong, and recovers once bridge.json is right", async () => {
      panel.writeInfo({ token: "0".repeat(32) });
      const err = await rejection(client.connect());
      expect(err).toBeInstanceOf(BridgeError);
      expect(err.code).toBe("UNAUTHORIZED");
      await waitFor(() => !client.isConnected, "the rejected socket to close");
      expect(client.bridgeInfo).toBeNull();

      panel.writeInfo();
      await expect(client.connect()).resolves.toMatchObject({ appVersion: "26.5.2" });
    });

    it("fails with UNAUTHORIZED when bridge.json has no token", async () => {
      panel.writeInfo({ token: undefined });
      expect((await rejection(client.evalRaw("1"))).code).toBe("UNAUTHORIZED");
      expect(panel.evals).toHaveLength(0);
    });

    it("reports NOT_RUNNING with a hint when bridge.json is missing", async () => {
      fs.rmSync(panel.infoFile);
      const err = await rejection(client.connect());
      expect(err).toBeInstanceOf(BridgeError);
      expect(err.code).toBe("NOT_RUNNING");
      expect(err.hint).toMatch(/install-panel/);
      expect((await rejection(client.call("echo", {}))).code).toBe("NOT_RUNNING");
      expect((await rejection(client.ping())).code).toBe("NOT_RUNNING");
    });

    it("reports NOT_RUNNING when bridge.json is not JSON", async () => {
      fs.writeFileSync(panel.infoFile, "{ half written");
      expect((await rejection(client.connect())).code).toBe("NOT_RUNNING");
    });

    it("reports NOT_RUNNING when bridge.json is stale and nothing listens on its endpoint", async () => {
      await panel.stopListening();
      const err = await rejection(client.connect());
      expect(err.code).toBe("NOT_RUNNING");
      expect(err.hint).toBeTruthy();
    });

    // A pipe that accepts the connection proves the panel is alive; a silent handshake means its
    // thread is held by a long ExtendScript call or a modal dialog, so the error is ENGINE_BUSY.
    it("gives up with ENGINE_BUSY when the panel accepts the connection but never answers", async () => {
      const quiet = new BridgeClient({ infoFile: panel.infoFile, hostBundle: bundle, connectTimeoutMs: 120, handshakeTimeoutMs: 300 });
      panel.frozen = true;
      const started = Date.now();
      const err = await rejection(quiet.connect());
      expect(err.code).toBe("ENGINE_BUSY");
      expect(err.hint).toMatch(/dialog/);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(quiet.isConnected).toBe(false);
      expect(panel.hellos).toHaveLength(1);
      quiet.close();
    });
  });

  describe("evalRaw", () => {
    it("returns the string Premiere hands back and passes the label along", async () => {
      panel.evalScript = (script) => `result of ${script}`;
      expect(await client.evalRaw("app.version", undefined, "version check")).toBe("result of app.version");
      expect(panel.evals).toHaveLength(1);
      expect(panel.evals[0]).toMatchObject({ type: "eval", script: "app.version", label: "version check" });
    });

    it('maps the literal "EvalScript error." to EVALSCRIPT_ERROR', async () => {
      panel.evalScript = () => "EvalScript error.";
      const err = await rejection(client.evalRaw("this is not valid ("));
      expect(err).toBeInstanceOf(BridgeError);
      expect(err.code).toBe("EVALSCRIPT_ERROR");
    });

    it("maps a panel error envelope to a BridgeError with the panel's code", async () => {
      // No script at all: the panel answers BAD_REQUEST on the wire.
      const err = await rejection(client.evalRaw(undefined as unknown as string));
      expect(err).toBeInstanceOf(BridgeError);
      expect(err.code).toBe("BAD_REQUEST");
      expect(err.message).toMatch(/script/);
    });

    it("uses BRIDGE_ERROR when a failed reply carries no error object", async () => {
      panel.intercept = (msg, send) => (msg.type === "eval" ? (send({ id: msg.id, ok: false }), true) : false);
      const err = await rejection(client.evalRaw("1"));
      expect(err.code).toBe("BRIDGE_ERROR");
      expect(err.message).toBeTruthy();
    });

    it("matches replies to requests by id, whatever the order and chunking", async () => {
      const held: any[] = [];
      panel.intercept = (msg, _send, sock) => {
        if (msg.type !== "eval") return false;
        held.push(msg);
        if (held.length === 3) {
          const lines = [...held].reverse().map((m) => JSON.stringify({ id: m.id, ok: true, result: `answer to ${m.script}` }) + "\n");
          // One write: a blank line, a line that is not JSON, then three replies in reverse order.
          sock.write("\nnot json at all\n" + lines.join(""));
        }
        return true;
      };
      const results = await Promise.all(["a", "b", "c"].map((s) => client.evalRaw(s)));
      expect(results).toEqual(["answer to a", "answer to b", "answer to c"]);
    });

    it("reassembles a reply that arrives in several chunks", async () => {
      const big = "r\u00e9sultat \u65e5\u672c ".repeat(2000);
      panel.intercept = (msg, _send, sock) => {
        if (msg.type !== "eval") return false;
        const line = Buffer.from(JSON.stringify({ id: msg.id, ok: true, result: big }) + "\n", "utf8");
        const cut = Math.floor(line.length / 3);
        sock.write(line.subarray(0, cut));
        setTimeout(() => sock.write(line.subarray(cut, cut * 2)), 15);
        setTimeout(() => sock.write(line.subarray(cut * 2)), 30);
        return true;
      };
      expect(await client.evalRaw("big")).toBe(big);
    });
  });

  describe("timeouts", () => {
    it("rejects with TIMEOUT when Premiere does not answer in time, and says why that happens", async () => {
      panel.evalScript = () => undefined; // a modal dialog is open: no answer, ever
      const started = Date.now();
      const err = await rejection(client.evalRaw("blocked", 80));
      expect(err).toBeInstanceOf(BridgeError);
      expect(err.code).toBe("TIMEOUT");
      expect(err.hint).toMatch(/dialog/i);
      expect(Date.now() - started).toBeGreaterThanOrEqual(70);
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it("applies the client's default timeout and a per-call timeout for host functions", async () => {
      panel.evalScript = () => undefined;
      const impatient = new BridgeClient({ infoFile: panel.infoFile, hostBundle: bundle, defaultTimeoutMs: 60 });
      expect((await rejection(impatient.evalRaw("blocked"))).code).toBe("TIMEOUT");
      impatient.close();
      expect((await rejection(client.call("echo", {}, { timeoutMs: 60 }))).code).toBe("TIMEOUT");
    });

    it("keeps the connection usable after a timeout and ignores the late answer", async () => {
      panel.evalScript = (script) => (script === "slow" ? sleep(150).then(() => "late") : `fast:${script}`);
      expect((await rejection(client.evalRaw("slow", 40))).code).toBe("TIMEOUT");
      const next = client.evalRaw("next");
      await sleep(200); // the late answer for "slow" arrives meanwhile
      expect(await next).toBe("fast:next");
      expect(await client.evalRaw("again")).toBe("fast:again");
      expect(panel.hellos).toHaveLength(1);
    });
  });

  describe("reconnecting", () => {
    it("fails the request in flight with DISCONNECTED when the panel drops the connection", async () => {
      panel.evalScript = () => undefined;
      const inFlight = rejection(client.evalRaw("render"));
      await waitFor(() => panel.evals.length === 1, "the eval to reach the panel");
      panel.dropConnections();
      const err = await inFlight;
      expect(err).toBeInstanceOf(BridgeError);
      expect(err.code).toBe("DISCONNECTED");
      expect(client.isConnected).toBe(false);
    });

    it("reconnects on the next request after the panel dropped the connection", async () => {
      panel.evalScript = (script) => `ok:${script}`;
      expect(await client.evalRaw("one")).toBe("ok:one");
      panel.dropConnections();
      await waitFor(() => !client.isConnected, "the client to notice the drop");
      expect(await client.evalRaw("two")).toBe("ok:two");
      expect(panel.hellos).toHaveLength(2);
      expect(client.isConnected).toBe(true);
    });

    it("follows a restarted panel to its new endpoint and token", async () => {
      panel.evalScript = (script) => `ok:${script}`;
      await client.evalRaw("before");
      const oldEndpoint = panel.endpoint;
      const oldToken = panel.token;

      await panel.stopListening();
      await waitFor(() => !client.isConnected, "the client to notice the panel stopping");
      expect((await rejection(client.evalRaw("while down"))).code).toBe("NOT_RUNNING");

      await panel.start();
      expect(panel.endpoint).not.toBe(oldEndpoint);
      expect(panel.token).not.toBe(oldToken);
      expect(await client.evalRaw("after")).toBe("ok:after");
      expect(client.bridgeInfo?.endpoint).toBe(panel.endpoint);
    });

    it("can be closed and used again", async () => {
      panel.evalScript = () => "x";
      await client.evalRaw("1");
      client.close();
      expect(client.isConnected).toBe(false);
      expect(client.bridgeInfo).toBeNull();
      expect(await client.evalRaw("2")).toBe("x");
    });
  });

  describe("ping and reload", () => {
    it("pings the panel", async () => {
      const before = Date.now();
      const pong = await client.ping();
      expect(pong.pong).toBe(true);
      expect(pong.time).toBeGreaterThanOrEqual(before - 5);
    });

    it("asks the panel to reload", async () => {
      await client.reloadPanel();
      expect(panel.messages.map((m) => m.type)).toEqual(["hello", "reload"]);
    });
  });

  describe("call (host functions)", () => {
    beforeEach(() => usePremiere());

    it("loads the host library on first use, then retries the call", async () => {
      const result = await client.call("echo", { clip_id: "c1", time: 1.5 });
      expect(result).toEqual({ got: { clip_id: "c1", time: 1.5 } });
      // call -> "need host", load script, call again.
      expect(panel.evals.map((e) => e.label)).toEqual(["echo", "load host library", "echo"]);
      expect(panel.evals[0].script).toBe(panel.evals[2].script);
      expect(panel.evals[1].script).toContain(bundle.replace(/\\/g, "/"));
      expect(typeof premiere.P.hash).toBe("string");
    });

    it("does not reload the library while the bundle is unchanged", async () => {
      await client.call("echo", {});
      const afterFirst = panel.evals.length;
      expect(await client.call("echo", { n: 2 })).toEqual({ got: { n: 2 } });
      expect(await client.call("nothing")).toBeNull();
      expect(panel.evals.length).toBe(afterFirst + 2);
    });

    it("hot-loads a rebuilt bundle on the next call", async () => {
      await client.call("echo", {});
      expect((await rejection(client.call("added_later", {}))).code).toBe("UNKNOWN_FUNCTION");
      const oldHash = premiere.P.hash;

      writeBundle(coreBundleSource(TEST_GROUP + '\n$._pmcp.fn.added_later = function () { return "new code"; };\n'));
      expect(await client.call("added_later", {})).toBe("new code");
      expect(premiere.P.hash).not.toBe(oldHash);
      expect(panel.evals.filter((e) => e.label === "load host library")).toHaveLength(2);
    });

    it("loads the library again after Premiere restarted with an empty script engine", async () => {
      await client.call("echo", {});
      usePremiere(); // new engine, nothing loaded
      expect(await client.call("echo", { again: true })).toEqual({ got: { again: true } });
      expect(panel.evals.filter((e) => e.label === "load host library")).toHaveLength(2);
    });

    it("carries awkward text through the whole round trip unchanged", async () => {
      const args = { text: TRICKY_STRINGS.join(" | "), list: TRICKY_STRINGS, n: -0.000001, big: 254016000000 * 3600, flag: false, none: null };
      expect(await client.call("echo", args)).toEqual({ got: args });
      for (const e of panel.evals.filter((x) => x.label === "echo")) expect(e.script).toMatch(ASCII_ONE_LINE);
    });

    it("maps a P.fail() to a BridgeError with the host's code, message and details", async () => {
      const err = await rejection(client.call("missing_clip", { clip_id: "zz9" }));
      expect(err).toBeInstanceOf(BridgeError);
      expect(err).toMatchObject({ code: "NOT_FOUND", message: "No clip with clip_id zz9", details: { clip_id: "zz9" } });
    });

    it("maps an uncaught host exception to SCRIPT_ERROR and an unknown function to UNKNOWN_FUNCTION", async () => {
      const crash = await rejection(client.call("crash"));
      expect(crash.code).toBe("SCRIPT_ERROR");
      expect(crash.message).toBeTruthy();
      const unknown = await rejection(client.call("no_such_function"));
      expect(unknown.code).toBe("UNKNOWN_FUNCTION");
      expect(unknown.message).toContain("no_such_function");
    });

    it("fails with HOST_LOAD_FAILED when the bundle has a syntax error", async () => {
      writeBundle("this is (not ExtendScript");
      const err = await rejection(client.call("echo", {}));
      expect(err.code).toBe("HOST_LOAD_FAILED");
      expect(err.message.length).toBeGreaterThan("Could not load the host library into Premiere Pro: ".length);
    });

    it("fails with HOST_LOAD_FAILED when the bundle does not define the library", async () => {
      writeBundle("var nothingUseful = 1;");
      expect((await rejection(client.call("echo", {}))).code).toBe("HOST_LOAD_FAILED");
    });

    it("fails with HOST_LOAD_FAILED instead of looping when the library does not stay registered", async () => {
      panel.evalScript = (script) => (script.includes("evalFile") ? "ok" : NEED_HOST);
      expect((await rejection(client.call("echo", {}))).code).toBe("HOST_LOAD_FAILED");
      expect(panel.evals).toHaveLength(3);
    });

    it("fails with NO_HOST_BUNDLE before touching Premiere when dist/host.jsx is missing", async () => {
      fs.rmSync(bundle);
      const err = await rejection(client.call("echo", {}));
      expect(err.code).toBe("NO_HOST_BUNDLE");
      expect(err.hint).toMatch(/build/);
      expect(panel.messages).toHaveLength(0);
    });

    it("fails with BAD_HOST_RESPONSE when the host answers something that is not an envelope", async () => {
      panel.evalScript = () => "undefined";
      expect((await rejection(client.call("echo", {}))).code).toBe("BAD_HOST_RESPONSE");
    });

    it("fails with EVALSCRIPT_ERROR when Premiere rejects the call script", async () => {
      panel.evalScript = () => "EvalScript error.";
      expect((await rejection(client.call("echo", {}))).code).toBe("EVALSCRIPT_ERROR");
    });
  });
});
