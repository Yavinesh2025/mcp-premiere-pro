import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import { hostBundlePath, infoFilePath } from "./paths.js";

export interface BridgeInfo {
  protocol: number;
  panelVersion: string;
  endpoint: string;
  token?: string;
  pid: number;
  appId: string;
  appName: string;
  appVersion: string;
  appLocale: string;
  platform: string;
  node: string;
  startedAt: string;
}

export class BridgeError extends Error {
  constructor(
    public code: string,
    message: string,
    public hint?: string,
    public details?: unknown,
  ) {
    super(message);
    this.name = "BridgeError";
  }
}

interface Pending {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface BridgeOptions {
  infoFile?: string;
  hostBundle?: string;
  defaultTimeoutMs?: number;
  connectTimeoutMs?: number;
  /** Time allowed for the token handshake once the pipe is connected (default 30 s). */
  handshakeTimeoutMs?: number;
}

const NEED_HOST = "__PMCP_NEED_HOST__";
const NOT_RUNNING_HINT =
  "Start Premiere Pro and make sure the bridge panel is installed (`npx mcp-premiere-pro install-panel`, or `npm run install-panel` in a clone; then restart Premiere). " +
  "The panel is at Window > Extensions > MCP Premiere Pro Bridge.";

/** Turn any string into an ASCII-only ExtendScript string literal. */
export function esLiteral(value: string): string {
  return JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

/** Build the one-line script that calls a host function, or reports that the host library is stale. */
export function buildCallScript(fn: string, args: unknown, hash: string): string {
  return (
    `(typeof $._pmcp!=="undefined"&&$._pmcp.hash===${esLiteral(hash)})` +
    `?$._pmcp.dispatch(${esLiteral(fn)},${esLiteral(JSON.stringify(args ?? {}))})` +
    `:${esLiteral(NEED_HOST)}`
  );
}

export function buildLoadHostScript(bundlePath: string, hash: string): string {
  const p = esLiteral(bundlePath.replace(/\\/g, "/"));
  return (
    `(function(){try{$.evalFile(new File(${p}));` +
    `if(typeof $._pmcp==="undefined"){return "err:host bundle did not define $._pmcp";}` +
    `$._pmcp.hash=${esLiteral(hash)};return "ok";}` +
    `catch(e){return "err:"+e.message+" (line "+e.line+")";}})()`
  );
}

/** Parse the JSON envelope produced by $._pmcp.dispatch. */
export function parseHostEnvelope<T>(fn: string, raw: string): T {
  let env: any;
  try {
    env = JSON.parse(raw);
  } catch {
    throw new BridgeError("BAD_HOST_RESPONSE", `Host function ${fn} returned something that is not JSON.`, undefined, raw.slice(0, 400));
  }
  if (env && env.ok === true) return env.data as T;
  const e = (env && env.error) || {};
  throw new BridgeError(e.code || "SCRIPT_ERROR", e.message || `Host function ${fn} failed.`, e.hint, e.details ?? (e.line ? { line: e.line } : undefined));
}

/**
 * Client for the CEP panel's IPC endpoint. One persistent connection, reconnects lazily,
 * and hot-loads the ExtendScript host library whenever its content hash changes.
 */
export class BridgeClient {
  private socket: net.Socket | null = null;
  private connecting: Promise<BridgeInfo> | null = null;
  private info: BridgeInfo | null = null;
  private buffer = "";
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private hostHash = "";
  private hostMtime = -1;

  constructor(private opts: BridgeOptions = {}) {}

  get isConnected(): boolean {
    return !!this.socket && !this.socket.destroyed && !!this.info;
  }

  get bridgeInfo(): BridgeInfo | null {
    return this.info;
  }

  private readInfoFile(): BridgeInfo {
    const file = this.opts.infoFile || infoFilePath();
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      throw new BridgeError("NOT_RUNNING", "Premiere Pro's MCP bridge is not running (no bridge.json found).", NOT_RUNNING_HINT);
    }
    try {
      return JSON.parse(text) as BridgeInfo;
    } catch {
      throw new BridgeError("NOT_RUNNING", "bridge.json is unreadable.", NOT_RUNNING_HINT);
    }
  }

  async connect(): Promise<BridgeInfo> {
    if (this.isConnected) return this.info!;
    if (this.connecting) return this.connecting;
    this.connecting = this.doConnect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private doConnect(): Promise<BridgeInfo> {
    const fileInfo = this.readInfoFile();
    const timeoutMs = this.opts.connectTimeoutMs ?? 5000;
    return new Promise<BridgeInfo>((resolve, reject) => {
      const sock = net.connect(fileInfo.endpoint);
      let settled = false;
      const fail = (err: BridgeError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        reject(err);
      };
      let timer = setTimeout(() => fail(new BridgeError("NOT_RUNNING", "Timed out connecting to the Premiere Pro bridge.", NOT_RUNNING_HINT)), timeoutMs);
      sock.setEncoding("utf8");
      sock.on("error", (err: NodeJS.ErrnoException) => {
        fail(new BridgeError("NOT_RUNNING", `Cannot reach the Premiere Pro bridge (${err.code || err.message}).`, NOT_RUNNING_HINT));
      });
      sock.on("connect", () => {
        this.socket = sock;
        this.buffer = "";
        sock.on("data", (chunk: string) => this.onData(chunk));
        sock.on("close", () => this.onClose(sock));
        // The pipe is up, so the panel is alive. Its JavaScript thread can still be held for a while
        // by a long ExtendScript call from another client, so give the handshake more time and,
        // if it still does not answer, say "busy" rather than "not running".
        clearTimeout(timer);
        const helloMs = this.opts.handshakeTimeoutMs ?? Math.max(timeoutMs, 30000);
        timer = setTimeout(
          () =>
            fail(
              new BridgeError(
                "ENGINE_BUSY",
                `The Premiere Pro bridge accepted the connection but did not answer within ${Math.round(helloMs / 1000)} s.`,
                "Premiere's script engine is busy with another call, or a modal dialog is open in Premiere. Close any dialog and retry.",
              ),
            ),
          helloMs,
        );
        this.send<BridgeInfo>({ type: "hello", token: fileInfo.token }, helloMs + 1000)
          .then((info) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            this.info = info;
            resolve(info);
          })
          .catch((err) => fail(err instanceof BridgeError ? err : new BridgeError("NOT_RUNNING", String(err?.message || err), NOT_RUNNING_HINT)));
      });
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (!msg || typeof msg !== "object") continue;
      const p = this.pending.get(msg.id);
      if (!p) continue;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new BridgeError(msg.error?.code || "BRIDGE_ERROR", msg.error?.message || "Bridge request failed."));
    }
  }

  private onClose(sock: net.Socket): void {
    if (this.socket !== sock) return;
    this.socket = null;
    this.info = null;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new BridgeError("DISCONNECTED", "The Premiere Pro bridge closed the connection (was Premiere closed or the panel reloaded?)."));
      this.pending.delete(id);
    }
  }

  private send<T>(payload: Record<string, unknown>, timeoutMs: number): Promise<T> {
    const sock = this.socket;
    if (!sock || sock.destroyed) return Promise.reject(new BridgeError("DISCONNECTED", "Not connected to the Premiere Pro bridge."));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new BridgeError(
            "TIMEOUT",
            `Premiere Pro did not answer within ${Math.round(timeoutMs / 1000)} s.`,
            "Premiere may be busy, or a modal dialog may be open in the app and blocking scripts. Dismiss it and retry.",
          ),
        );
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      sock.write(JSON.stringify({ id, ...payload }) + "\n");
    });
  }

  /** Evaluate raw ExtendScript and return the string Premiere hands back. */
  async evalRaw(script: string, timeoutMs?: number, label?: string): Promise<string> {
    await this.connect();
    const result = await this.send<string>({ type: "eval", script, label }, timeoutMs ?? this.opts.defaultTimeoutMs ?? 30000);
    if (result === "EvalScript error.") {
      throw new BridgeError("EVALSCRIPT_ERROR", "Premiere Pro rejected the script (syntax error or uncaught exception).");
    }
    return result;
  }

  async ping(): Promise<{ pong: boolean; time: number }> {
    await this.connect();
    return this.send({ type: "ping" }, 5000);
  }

  /** Ask the panel to reload its own JavaScript from disk (development aid). */
  async reloadPanel(): Promise<void> {
    await this.connect();
    await this.send({ type: "reload" }, 5000);
  }

  private hostMeta(): { path: string; hash: string } {
    const file = this.opts.hostBundle || hostBundlePath();
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      throw new BridgeError("NO_HOST_BUNDLE", `Host library not found at ${file}.`, "The package is incomplete: reinstall it, or run `npm run build` in a clone of the repository.");
    }
    if (stat.mtimeMs !== this.hostMtime || !this.hostHash) {
      this.hostHash = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 16);
      this.hostMtime = stat.mtimeMs;
    }
    return { path: file, hash: this.hostHash };
  }

  /** Call a function of the ExtendScript host library and return its plain-data result. */
  async call<T = any>(fn: string, args: unknown = {}, opts: { timeoutMs?: number } = {}): Promise<T> {
    const meta = this.hostMeta();
    const script = buildCallScript(fn, args, meta.hash);
    let raw = await this.evalRaw(script, opts.timeoutMs, fn);
    if (raw === NEED_HOST) {
      const loaded = await this.evalRaw(buildLoadHostScript(meta.path, meta.hash), 30000, "load host library");
      if (loaded !== "ok") {
        throw new BridgeError("HOST_LOAD_FAILED", `Could not load the host library into Premiere Pro: ${loaded.replace(/^err:/, "")}`);
      }
      raw = await this.evalRaw(script, opts.timeoutMs, fn);
      if (raw === NEED_HOST) throw new BridgeError("HOST_LOAD_FAILED", "Host library loaded but did not stay registered.");
    }
    return parseHostEnvelope<T>(fn, raw);
  }

  close(): void {
    const sock = this.socket;
    this.socket = null;
    this.info = null;
    if (sock) sock.destroy();
  }
}
