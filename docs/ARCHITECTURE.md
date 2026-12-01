# Architecture

```
MCP client (Claude Code, Claude Desktop, Cursor, ...)
      │  stdio (JSON-RPC, MCP)
      ▼
Node server            dist/index.js
      │  named pipe  \\.\pipe\mcp-premiere-pro-<user>       (macOS: unix socket in $TMPDIR)
      │  newline-delimited JSON, token handshake
      ▼
CEP panel              panel/panel.js   (runs inside Premiere Pro, Node-enabled)
      │  evalScript
      ▼
ExtendScript engine    dist/host.jsx    (hot-loaded; uses the DOM and the QE DOM)
```

## Why these choices

**ExtendScript + QE DOM.** Premiere exposes two scripting surfaces today. UXP is the newer one,
but the operations editors actually need from an assistant (razor, ripple delete, slip/slide/roll,
clip speed, applying an effect or transition by name, frame export) still live in ExtendScript's
QE DOM. Tool definitions never mention the engine: a tool maps to a host function name, so a UXP
engine can be added behind the same tools later.

**A thin panel and a fat server.** The panel does one thing: evaluate the script it is sent and
return the string. Every tool implementation ships with the server in `dist/host.jsx`. Before each
call the client sends a one-line script that checks the loaded library's hash; if it differs, the
client has Premiere `$.evalFile` the new bundle and retries. The result: updating the server never
requires reinstalling the panel or restarting Premiere.

**A named pipe instead of a local web server.** No port to collide on, no firewall prompt, and
nothing for antivirus HTTP scanning to interfere with. On macOS the same code uses a Unix domain
socket.

**A session token.** When the panel starts it creates a random token and writes it, with the
endpoint, to `bridge.json` in a per-user folder (`%LOCALAPPDATA%\mcp-premiere-pro` on Windows,
`~/Library/Application Support/mcp-premiere-pro` on macOS). A client must present the token before
the panel evaluates anything. The token changes on every panel start.

**Two panel instances.** The extension declares a visible status panel and an invisible instance
that starts with the application. Both run the same file; the first to bind the endpoint serves
it, the other displays status and takes over if the first goes away. The bridge is therefore up
as soon as Premiere is, without opening any window.

## One round trip

1. The MCP client calls a tool. The SDK validates the arguments against the tool's zod schema.
2. A tool with no custom handler calls `bridge.call("<host function>", args)`.
3. The client writes `{"id": n, "type": "eval", "script": "..."}` to the pipe. The script is
   `($._pmcp && $._pmcp.hash === "<hash>") ? $._pmcp.dispatch("<fn>", "<json args>") : "__PMCP_NEED_HOST__"`.
4. The panel passes it to `evalScript`. `dispatch` parses the arguments, runs the function inside
   a try/catch and returns a JSON envelope: `{"ok": true, "data": ...}` or
   `{"ok": false, "error": {"code", "message", "line"}}`.
5. The client turns the envelope into the tool result, or into an MCP error result with the code
   and a hint.

## The host library

ExtendScript is an ES3 dialect with its own traps. `scripts/build-host.mjs` concatenates
`host/*.jsx` into the bundle and refuses anything that would break at run time inside Premiere:
non-ASCII characters, ES5+ syntax, trailing commas, reserved words as property names, array and
object helpers that do not exist there, and nested ternaries without parentheses (ExtendScript
parses `a ? x : b ? y : z` as `(a ? x : b) ? y : z`). Each file is wrapped in its own try/catch in
the bundle so a load error in one group cannot take down the others.

The library never extends built-in prototypes: every CEP panel in Premiere shares one script
engine, and adding enumerable members to `Array.prototype` would break other panels.

## Addressing

| Thing | How a tool refers to it |
| --- | --- |
| Sequence | `sequence_id` (stable GUID) or `sequence_name`; the active sequence when omitted |
| Clip on the timeline | `clip_id` (stable node id), or `track_type` + `track_index` + `clip_index` |
| Project item | `item_id` (stable node id), `item_path` (`"Bin/Sub/Name"`) or `item_name` |
| Bin | `bin_id`, `bin_path` or `bin_name`; the project root when omitted |
| Time | seconds, as a float, everywhere unless a parameter name says frames, ticks or timecode |

## Testing

- **Unit tests** (`tests/unit`, vitest) cover the registry's consistency rules, the pipe client
  against a fake panel, the exposure policy, the host gates, and the real host core executed in
  `node:vm` with fake ExtendScript globals.
- **The live suite** (`tests/live`) starts the real server over stdio and calls tools through the
  MCP SDK client against a running Premiere Pro. It creates a scratch project in the OS temp
  folder, imports generated test media, and refuses to start if any other project is open. A tool
  counts as tested only when a `t.tool("name", ...)` block calls it successfully and its
  assertions hold. The run ends with a per-tool report: pass, fail, skip (with a reason) or
  untested.
