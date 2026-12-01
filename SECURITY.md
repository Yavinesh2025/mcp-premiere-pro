# Security policy

## Reporting a vulnerability

Please report security problems privately through GitHub:
**[Report a vulnerability](https://github.com/Yavinesh2025/mcp-premiere-pro/security/advisories/new)**
(repository > Security > Advisories > Report a vulnerability). Do not open a public issue.

Include the version (`npx mcp-premiere-pro --version`), your OS and Premiere Pro version, and the
steps to reproduce. You should get an answer within a week. Fixes are released as a new version
and credited in the advisory unless you prefer otherwise.

Only the latest released version receives security fixes.

## Threat model

mcp-premiere-pro is a local tool. It makes no network requests and opens no network port.

- **Transport.** The MCP server talks to the Premiere panel over a named pipe
  (`\\.\pipe\mcp-premiere-pro-<user>` on Windows) or a Unix domain socket in the user's temp
  folder (macOS). The panel accepts commands only after the client sends a random token that the
  panel regenerates on every start and writes to `bridge.json` in a per-user folder
  (`%LOCALAPPDATA%\mcp-premiere-pro` or `~/Library/Application Support/mcp-premiere-pro`).
  Anything that can read that file, or that runs as your user, can control Premiere. That is the
  trust boundary: other users on the machine and remote hosts are out; your own processes are in.
- **The MCP client is trusted.** Whatever the AI assistant asks for, the server does, within the
  tools that are exposed. Prompt injection (for example text inside a media file's metadata or a
  caption file that the assistant reads) can lead the assistant to call tools you did not intend.
  Review what the assistant does and work on copies of important projects.
- **`execute_extendscript` runs arbitrary code** inside Premiere Pro's ExtendScript engine, which
  can read and write any file your user can. Set `PMCP_NO_SCRIPTS=1` in the server's environment
  to remove it. `PMCP_READ_ONLY=1` and `PMCP_NO_DESTRUCTIVE=1` narrow the exposed tools further
  (see the README's Configuration section).
- **The CEP panel** is unsigned and needs CEP's `PlayerDebugMode`, which `install-panel` turns on
  for your user only. That setting lets any unsigned CEP extension load in Adobe apps.

Reports that are in scope: bypassing the token handshake, another local user reaching the pipe,
a tool doing something beyond its description (for example writing outside the path it was given),
`PMCP_NO_SCRIPTS` / `PMCP_READ_ONLY` / `PMCP_NO_DESTRUCTIVE` not hiding what they promise, and
injection through tool arguments into the generated ExtendScript.
