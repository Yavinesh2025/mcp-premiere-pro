// A stand-in for the CEP panel (panel/panel.js): a net server on a unique named pipe (Windows)
// or a socket file in the temp dir (elsewhere) that speaks the panel's newline-delimited JSON
// protocol and writes a bridge.json for the client to find.
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

let counter = 0;

export type EvalAnswer = string | undefined | Promise<string | undefined>;

export class FakePanel {
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmcp-unit-"));
  readonly infoFile = path.join(this.dir, "bridge.json");
  token = "";
  endpoint = "";
  /** Every message received from clients, in order. */
  messages: any[] = [];
  /** What "ExtendScript" answers to an eval. Return undefined to never answer. */
  evalScript: (script: string, msg: any) => EvalAnswer = () => "";
  /** Take over a message completely (return true when handled). Runs after authentication. */
  intercept: ((msg: any, send: (obj: unknown) => void, sock: net.Socket) => boolean) | null = null;
  /** Accept connections and read messages but never answer anything (a blocked panel). */
  frozen = false;

  private server: net.Server | null = null;
  private sockets = new Set<net.Socket>();

  get evals(): any[] {
    return this.messages.filter((m) => m && m.type === "eval");
  }

  get hellos(): any[] {
    return this.messages.filter((m) => m && m.type === "hello");
  }

  bridgeInfo(): Record<string, unknown> {
    return {
      protocol: 1,
      panelVersion: "1.0.0-fake",
      endpoint: this.endpoint,
      pid: process.pid,
      appId: "PPRO",
      appName: "Fake Premiere Pro",
      appVersion: "26.5.2",
      appLocale: "en_US",
      platform: process.platform,
      node: process.versions.node,
      startedAt: new Date().toISOString(),
    };
  }

  /** Write bridge.json. `overrides` lets a test describe a stale or wrong file. */
  writeInfo(overrides: Record<string, unknown> = {}): void {
    fs.writeFileSync(this.infoFile, JSON.stringify({ ...this.bridgeInfo(), token: this.token, ...overrides }, null, 2));
  }

  /** Start listening with a fresh endpoint and token (like a panel start) and publish bridge.json. */
  async start(): Promise<void> {
    counter++;
    const id = `pmcp-unit-${process.pid}-${counter}-${crypto.randomBytes(4).toString("hex")}`;
    this.endpoint = process.platform === "win32" ? `\\\\.\\pipe\\${id}` : path.join(this.dir, `${counter}.sock`);
    this.token = crypto.randomBytes(16).toString("hex");
    const server = net.createServer((sock) => this.handle(sock));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.endpoint, () => resolve());
    });
    this.server = server;
    this.writeInfo();
  }

  /** Drop every client connection but keep listening (Premiere hiccup). */
  dropConnections(): void {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
  }

  /** Stop listening and drop clients, leaving bridge.json behind (a crashed Premiere). */
  async stopListening(): Promise<void> {
    this.dropConnections();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async stop(): Promise<void> {
    await this.stopListening();
    fs.rmSync(this.dir, { recursive: true, force: true });
  }

  private handle(sock: net.Socket): void {
    this.sockets.add(sock);
    let authed = false;
    let buffer = "";
    sock.setEncoding("utf8");
    const send = (obj: unknown) => {
      if (!sock.destroyed) sock.write(JSON.stringify(obj) + "\n");
    };
    const onMessage = (msg: any) => {
      this.messages.push(msg);
      if (this.frozen) return;
      if (!authed) {
        if (msg && msg.type === "hello" && typeof msg.token === "string" && msg.token === this.token) {
          authed = true;
          send({ id: msg.id, ok: true, result: this.bridgeInfo() });
        } else {
          send({ id: msg ? msg.id : null, ok: false, error: { code: "UNAUTHORIZED", message: "Bad or missing bridge token." } });
          sock.destroy();
        }
        return;
      }
      if (this.intercept && this.intercept(msg, send, sock)) return;
      if (msg.type === "ping") {
        send({ id: msg.id, ok: true, result: { pong: true, time: Date.now() } });
      } else if (msg.type === "eval") {
        if (typeof msg.script !== "string") {
          send({ id: msg.id, ok: false, error: { code: "BAD_REQUEST", message: "eval needs a script string." } });
          return;
        }
        Promise.resolve(this.evalScript(msg.script, msg)).then((result) => {
          if (result !== undefined) send({ id: msg.id, ok: true, result });
        });
      } else if (msg.type === "reload") {
        send({ id: msg.id, ok: true, result: { reloading: true } });
      } else {
        send({ id: msg.id, ok: false, error: { code: "BAD_REQUEST", message: "Unknown message type: " + msg.type } });
      }
    };
    sock.on("data", (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          send({ id: null, ok: false, error: { code: "BAD_JSON", message: "Request was not valid JSON." } });
          continue;
        }
        onMessage(msg);
      }
    });
    sock.on("close", () => this.sockets.delete(sock));
    sock.on("error", () => {});
  }
}

/** Poll until `cond()` is true (for effects that arrive over a socket). */
export async function waitFor(cond: () => boolean, what = "condition", timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
