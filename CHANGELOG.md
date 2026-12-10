# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [1.0.1] - 2026-12-10

Packaging release. The 456 tools are the same ones that were tested live for 1.0.0.

### Added

- Published on npm as [`mcp-premiere-pro`](https://www.npmjs.com/package/mcp-premiere-pro):
  `npx -y mcp-premiere-pro@1.0.1` runs the server and
  `npx -y mcp-premiere-pro@1.0.1 install-panel` installs the bridge panel. No clone or build needed.
- Listed in the [official MCP Registry](https://registry.modelcontextprotocol.io/?q=io.github.Yavinesh2025%2Fmcp-premiere-pro)
  as `io.github.Yavinesh2025/mcp-premiere-pro` (`server.json`, `mcpName` in `package.json`).
- `npm run publish:npm` and `npm run publish:registry`: release scripts that require a typed
  confirmation and refuse to run unless the full CI passed for the exact commit on GitHub's default
  branch. `publish:npm` also creates the GitHub release, with the same tarball npm serves attached.

### Changed

- README: install from npm, setup for Claude Code, Codex CLI, Claude Desktop and Cursor, and the
  number of tools in each toolset.

### Fixed

- `npm run deploy` pushes to the branch that the local branch tracks on GitHub (for example
  `main`); before, it created a branch with the local name.

## [1.0.0] - 2026-12-02

First public release: 456 tools, each one tested against a real Premiere Pro
(26.5.2 on Windows 11) by the live suite.

### Added

- **Bridge.** Node MCP server (stdio) that talks to a CEP panel inside Premiere Pro over a named
  pipe (Unix socket on macOS) with a per-session token. The ExtendScript tool library is
  hot-loaded into Premiere whenever it changes, so updates never need a panel reinstall.
- **Toolsets**, selectable with `PMCP_TOOLSETS`:
  - `app`: ping, bridge status, tool search (`find_tools`, `list_toolsets`), `execute_extendscript`,
    DOM inspection.
  - `application`: workspaces, proxy toggle, preferences, sequence presets, time conversion.
  - `project`: open, save, close, import, undo/redo, renderer and project settings.
  - `items`: the Project panel tree: bins, move, rename, delete, subclips, usage.
  - `footage`: one item's media: interpretation, proxies, metadata and XMP, labels, in/out, item
    markers.
  - `sequences`: create, duplicate, settings, structure, in/out, reframe, FCP XML export.
  - `tracks`: add, delete, lock, mute, target and rename tracks.
  - `navigation`: playhead, edit points, playback, Source Monitor.
  - `timeline`: insert, overwrite, move, trim, razor, ripple delete, slip, slide, roll, gaps.
  - `clips`: selection, enable, rename, speed and reverse, link, find.
  - `effects`: apply and remove effects by name, read and set parameters, keyframes, common
    effects (blur, flip, black and white, tint, mosaic, sharpen).
  - `motion`: position, scale, rotation, anchor, crop, opacity, fades and animation.
  - `color`: Lumetri Color and looks / LUTs.
  - `audio`: clip and track volume, pan, fades, ducking.
  - `transitions`: video and audio transitions on cuts and clip ends.
  - `markers`: sequence markers, import and export (CSV, YouTube chapters), chapter markers.
  - `graphics`: motion graphics templates (MOGRTs), titles, captions and SRT utilities.
  - `export`: `capture_frame` (the assistant can see the program monitor), frame and media export,
    presets, Adobe Media Encoder queue, EDL.
  - `analysis`: ffmpeg-based media analysis (silence, scene changes, loudness, contact sheets);
    works without Premiere.
  - `assembly`: multi-step editing workflows (rough cut, slideshow, remove silences, cut to beats,
    scene markers, social versions, selects, split at markers).
  - `review`: read-only audits and reports of projects and sequences.
- **Exposure switches**: `PMCP_READ_ONLY`, `PMCP_NO_DESTRUCTIVE`, `PMCP_NO_SCRIPTS`,
  `PMCP_DISABLE_TOOLS`.
- `install-panel` script that installs the CEP panel for the current user on Windows and macOS.
- Live test suite (`npm run test:live`) that runs in a scratch project and refuses to start while
  any other project is open; unit tests, ES3 gates for the host library, and GitHub Actions CI on
  Windows, macOS and Linux.

[1.0.1]: https://github.com/Yavinesh2025/mcp-premiere-pro/releases/tag/v1.0.1
[1.0.0]: https://github.com/Yavinesh2025/mcp-premiere-pro/releases/tag/v1.0.0
