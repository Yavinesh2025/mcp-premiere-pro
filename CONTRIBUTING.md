# Contributing

Thanks for helping. Bug reports, new tools and fixes are all welcome.

## Set up

You need Node.js 20 or later, Adobe Premiere Pro 2022 or later (Windows or macOS) for live
testing, and [ffmpeg](https://ffmpeg.org) on your PATH for the `analysis` tools and the live suite.

```bash
git clone https://github.com/Yavinesh2025/mcp-premiere-pro.git
cd mcp-premiere-pro
npm install
npm run build
npm run install-panel          # then quit and reopen Premiere Pro
git config core.hooksPath .githooks   # quick CI before every commit
node scripts/pmcp.mjs status   # checks the bridge without an MCP client
```

## How the project is organised

| Path | What lives there |
| --- | --- |
| `src/tools/<group>.ts` | tool definitions: name, zod schema, description; discovered by folder |
| `host/NN_<group>.jsx` | the ExtendScript (ES3) implementation of each tool, bundled into `dist/host.jsx` |
| `src/bridge/` | the named-pipe client that talks to the panel |
| `src/lib/` | pure TypeScript helpers (parsers, formatters, ffmpeg wrappers) |
| `panel/` | the CEP extension that runs inside Premiere and evaluates scripts |
| `tests/unit/` | vitest tests; run anywhere, no Premiere needed |
| `tests/live/` | the live suite; drives a real Premiere Pro |
| `scripts/` | build, CI, docs generator, developer CLI (`pmcp.mjs`) |

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains why it is built this way.

## Adding or changing a tool

Read [docs/CONTRIBUTING-TOOLS.md](docs/CONTRIBUTING-TOOLS.md) first. It is the contract every tool
follows: a definition in `src/tools/`, a host function in `host/`, and a live spec in
`tests/live/`. Nothing else needs wiring. A tool that cannot be live-tested, or that can open a
modal dialog in Premiere, is not accepted.

## Checks

```bash
npm run ci                          # host gates, lint, typecheck, build, unit tests, docs check
npm run test:live -- --only <group> # live suite for one toolset, against a running Premiere
npm run docs                        # regenerate docs/TOOLS.md after adding or renaming tools
```

GitHub Actions runs everything except the live suite on Windows, macOS and Linux. Paste your
live result into the pull request.

## Live-test safety rules

- **Never run the live suite with real work open.** It creates its own scratch project in the OS
  temp folder and refuses to start while any other project is open. Do not weaken that check.
- Specs touch only their scratch project and their own output folder (`t.dir`).
- Tools must never call an API that opens a modal dialog: a dialog blocks every later script call.
  Validate files on the server before Premiere imports them.
- Never loop QE DOM calls inside one host call; loop in TypeScript, one host call per step.
  Long loops inside ExtendScript have hung Premiere's script engine for good.
- Every tool reads state back and reports what actually happened. Many Premiere calls return
  `true` while doing nothing.

## Commit style

- One logical change per commit, with a short imperative subject: `timeline: add ripple_trim`.
  Prefix with the toolset or area (`clips:`, `bridge:`, `docs:`, `ci:`).
- Explain *why* in the body when it is not obvious, especially for Premiere quirks you worked around.
- `npm run ci` must pass before you open a pull request.

By contributing you agree that your work is released under the [MIT licence](LICENSE) and that you
follow the [Code of Conduct](CODE_OF_CONDUCT.md).
