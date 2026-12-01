# Writing tools for mcp-premiere-pro

A tool group is three files with the same group name:

| File | What it is |
| --- | --- |
| `src/tools/<group>.ts` | Tool definitions: name, description, zod input schema. Exports `tools: ToolDef[]`. |
| `host/NN_<group>.jsx` | ExtendScript implementations that run inside Premiere Pro. |
| `tests/live/<group>.live.mjs` | Live spec that exercises every tool of the group against a real Premiere Pro. |

Nothing else needs editing: tool modules, host files and specs are discovered by folder.
**Only touch your own group's three files** (plus `src/lib/<group>*.ts` if you need helpers).

## 1. Tool definitions (`src/tools/<group>.ts`)

```ts
import { z } from "zod";
import { tool, type ToolDef } from "../registry.js";
import { seqRef, clipRef, itemRef, binRef, trackRef, trackType } from "../schemas.js";

export const tools: ToolDef[] = [
  tool({
    name: "add_marker",                 // snake_case, verb first, unique across the server
    group: "markers",                   // must equal the file name
    title: "Add sequence marker",
    description:
      "Add a marker to a sequence at a time. Returns the new marker's id, time and colour. " +
      "Use add_markers_batch for many markers.",
    input: {
      ...seqRef,
      time: z.number().min(0).describe("Marker position on the timeline, in seconds."),
      name: z.string().optional().describe("Marker name."),
    },
    annotations: { readOnly: false },   // readOnly | destructive | idempotent
    // hostFn: "add_marker",            // defaults to `name`
    // timeoutMs: 120000,               // default 30 s; raise for imports/exports/renders
  }),
];
```

- With no `handler`, the tool calls the host function `P.fn.<name>` with the validated arguments
  and returns its result as JSON. That is the normal case.
- Add `handler: async (args, ctx) => {...}` only when the server must do work itself (read/write
  files, run ffmpeg, return an image, combine several host calls). `ctx.host(fn, args, {timeoutMs})`
  calls a host function. Return plain data, or `imageResult(path, meta)` from `../registry.js`.
- **Descriptions are the product.** A model picks tools by reading them. Say what the tool does,
  when to use it instead of a neighbour, the unit of every argument, and what comes back.
  Every argument gets `.describe()`. No marketing words.
- Shared argument fragments (always use these, never invent new names for the same thing):
  `seqRef` (sequence_id / sequence_name, default active), `clipRef` (clip_id, or track_type +
  track_index + clip_index), `itemRef` (item_id / item_path / item_name), `binRef` (bin_id /
  bin_path / bin_name, default root), `trackRef` (track_type + track_index).
- Units: **seconds** (floats) for every time unless the name says `_frames`, `_ticks` or
  `_timecode`. Indices are 0-based. Colours are `[r, g, b]` 0-255 or `"#rrggbb"`. Volume in dB.
- Annotate honestly: `readOnly: true` for pure reads, `destructive: true` for deletes and for
  anything that discards work.

## 2. Host functions (`host/NN_<group>.jsx`)

```js
(function () {
  var P = $._pmcp;

  P.fn.add_marker = function (a) {
    var seq = P.seq(a);
    var m = seq.markers.createMarker(Number(P.need(a, "time")));
    if (P.has(a, "name")) {
      m.name = String(a.name);
    }
    return { marker_id: m.guid, time: P.sec(m.start), name: m.name };
  };
})();
```

ExtendScript is **ES3**. `scripts/build-host.mjs` rejects a file that breaks any of these:

- ASCII only. Use `\uXXXX` escapes for anything else.
- No `let`/`const`/arrow functions/template strings/destructuring/default parameters/`for...of`.
- No trailing commas. No reserved words as identifiers or property names (`obj.default`,
  `{ class: 1 }`, `x.in`, `x.export` ...): use `obj["default"]`.
- No `.forEach/.map/.filter/.reduce/.some/.every/.trim/.bind/.includes/.find`, no `Object.keys`,
  `Array.isArray`, `JSON.*`, `Date.now`. Use the `P.*` helpers. (Arrays also have **no
  `.indexOf`** in ExtendScript: use `P.indexOf(arr, v)`. Strings do have `.indexOf`.)
- **No nested ternary without parentheses.** ExtendScript parses `a ? x : b ? y : z` as
  `(a ? x : b) ? y : z`. Use `if/else`.
- Never name anything `reflect`, `watch`, `unwatch` or `toSource` on an object: they are
  read-only built-ins of every ExtendScript object and assignments fail silently.
- Never extend `Array.prototype`/`Object.prototype`/`String.prototype`. All CEP panels in
  Premiere share one script engine.

Return **plain data only** (objects, arrays, strings, numbers, booleans, null). Never return a
host object (a `Time`, a `ProjectItem`): convert with `P.sec(time)`, `P.describeItem(item)` etc.
Fail with `P.fail("message", "CODE")`. Codes in use: `BAD_ARGS`, `NOT_FOUND`, `NO_PROJECT`,
`NO_SEQUENCE`, `NO_QE`, `FILE_NOT_FOUND`, `UNSUPPORTED`, `FAILED`.

### Helpers in `host/01_core.jsx` (read that file; it is short)

| Helper | Use |
| --- | --- |
| `P.need(a, "key")`, `P.has(a, "key")` | Required / optional argument access. |
| `P.fail(msg, code)` | Throw a structured error. |
| `P.each/map/filter(arr, cb)`, `P.indexOf(arr, v)`, `P.keys(obj)`, `P.trim(s)`, `P.lower(s)` | ES3 replacements. |
| `P.attempt(fn, fallback)` | Read an optional DOM member without try/catch noise. |
| `P.t(sec)` → `Time`, `P.sec(time)` → seconds, `P.secToTicks(sec)`, `P.ticksToSec(ticks)` | Time conversion. |
| `P.tc(seq, sec)` | Timecode string in the sequence's display format. **QE methods take time in this form.** |
| `P.fps(seq)`, `P.snap(seq, sec)`, `P.secToFrames`, `P.framesToSec` | Frame maths. |
| `P.project()` | The open project or a `NO_PROJECT` error. |
| `P.seq(a)` | Resolve the sequence from `sequence_id` / `sequence_name` / active. |
| `P.activate(seq)`, `P.qe()`, `P.qeSeq(seq)`, `P.qeTrack(seq, type, index)`, `P.qeClip(seq, ref)` | QE DOM access. `P.qeSeq` makes the sequence active first. |
| `P.tracks(seq, type)`, `P.track(seq, type, index)` | Track access with range checks. |
| `P.clipRef(seq, a[, prefix])` → `{clip, track, track_type, track_index, clip_index}`, `P.clip(seq, a)` | Resolve a clip. |
| `P.eachClip(seq, cb[, type])` | Visit all clips. `cb(clip, trackType, trackIndex, clipIndex, track)`. |
| `P.describeSeq(seq)`, `P.describeClip(c, type, ti, ci)`, `P.describeRef(ref)`, `P.describeItem(item)` | Standard result shapes. Use them so every tool reports ids the same way. |
| `P.item(a[, prefix])`, `P.bin(a[, prefix])`, `P.walk(root, cb)`, `P.itemKind(item)`, `P.itemPath(item)` | Project items. |
| `P.fsPath(p)`, `P.nativePath(p)`, `P.fileExists(p)`, `P.requireFile(p)`, `P.readText(p)`, `P.writeText(p, s)` | Files. |
| `P.json.stringify/parse`, `P.plain(v)`, `P.inspect(obj)` | Data helpers. |

### Facts verified live on Premiere Pro 26.5.2

`docs/API-REFLECTION.md` lists every property and method that exists in that build, including
the undocumented QE DOM. Trust it over older documentation. Explore further with:

```
node scripts/pmcp.mjs reflect "app.project.activeSequence" --values
node scripts/pmcp.mjs call execute_extendscript @args.json     # {"script": "...", "as_function": true, "enable_qe": true}
```

- Times on standard DOM objects are `Time` objects (`.seconds`, `.ticks`). `Sequence.end`,
  `timebase`, `zeroPoint` are **ticks strings**. 254016000000 ticks = 1 second.
- QE DOM time arguments are **timecode strings** (`P.tc(seq, sec)`); ticks strings are silently
  ignored. QE file path arguments need the OS-native path (`P.nativePath`), and the
  `exportFrame*` methods append the file extension themselves (pass the path without it).
- A QE track lists gaps as items of `type === "Empty"`; map a DOM clip to its QE item with
  `P.qeClip(seq, ref)` (matches by start time).
- `qe.project.undo()` / `redo()` work. `qeSeq.razor(tc)` cuts the targeted tracks;
  `qeTrack.razor(tc)` cuts one track. `qeSeq.addTracks(nVideo, afterVideoIndex, nAudio, audioType,
  afterAudioIndex, 0, 0, 0)` adds tracks. `qeTrack.setName(name)` renames a track.
- `qeItem.addVideoEffect(qe.project.getVideoEffectByName(name))`, `qeItem.setSpeed(speed, "", reverse,
  ripple, flicker)`, `qeItem.addTransition(...)`, `qeComponent.remove()` exist.
- `track.overwriteClip(projectItem, seconds)` / `track.insertClip(projectItem, seconds)` place clips.
  A still placed this way gets the user's default still duration preference (3 s on the test PC), so always trim it explicitly. `clip.end = P.t(sec)` trims; `clip.move(P.t(deltaSeconds))` shifts.
- Component parameters: `param.getValue()`, `param.setValue(v, true)`, `setTimeVarying(true)`,
  `addKey(sec)`, `setValueAtKey(sec, v, true)`, `getKeys()` (array of `Time`). Keyframe times are
  in **clip source time** (seconds from the media start), not sequence time. Motion `Position` and
  `Anchor Point` are normalised `[x, y]` (0.5, 0.5 = centre).
- `Sequence.renderVideoFrameAtTime` produces no file in this build; use `qeSeq.exportFramePNG/JPEG`.
- **Never call QE `exportFrame*` many times inside one host call.** A loop of ~110 calls in one
  `evalScript` hung Premiere's script engine for good (2026-12-01; only a Premiere restart cleared
  it). Export at most a few frames per host call, and let the server loop over host calls, polling
  for each file. The same caution applies to any QE call in a tight loop.
- **Do heavy text work in TypeScript, not ExtendScript.** Parsing a large XML/JSON/metadata string
  with regular expressions inside a host function hung the engine for good (2026-12-01,
  `getProjectPanelMetadata`): ExtendScript's regex engine backtracks catastrophically on patterns
  V8 handles fine. Host functions return the raw string; a custom TypeScript handler parses it.
- The panel answers `ENGINE_BUSY` immediately when the engine has been running one call for more
  than 90 s. Treat it like `PREMIERE_DOWN`: wait and retry, and report it if it persists.
- A modal dialog in Premiere blocks all scripts (the call times out). Never call APIs that open
  dialogs (`app.project.createNewSequence(name, id)` without a preset, `exportAAF/OMF` with UI...).
  If an API always opens a dialog, do not ship a tool for it.

## 3. Live spec (`tests/live/<group>.live.mjs`)

```js
export default async function (t) {
  const seq = await t.sequence("basic");          // fresh sequence: video_a (0-6 s) + video_b (6-12 s) on V1, their audio on A1

  await t.tool("add_marker", async () => {
    const r = await t.call("add_marker", { sequence_id: seq.sequence_id, time: 1.5, name: "A" });
    t.ok(r.marker_id, "returns an id");
    t.near(r.time, 1.5, 0.02, "time");
    await t.fails("add_marker", { sequence_id: "nope", time: 1 }, "NOT_FOUND");
  });
}
```

- **Every tool gets exactly one `await t.tool("<name>", async () => {...})` block** that calls the
  tool successfully and asserts something real about the result (read the state back). A block
  that never calls its tool successfully fails.
- If a tool truly cannot run here (needs Adobe Media Encoder running, an After Effects project, a
  Team Project...), declare it: `t.skip("tool_name", "why")`. Use this rarely and honestly.
- `t.call(name, args)` → parsed result (throws on tool error). `t.callRaw` → raw MCP result (for
  image content). `t.fails(name, args, code?)` asserts an error. `t.host(fn, args)` calls a host
  function directly for setup/verification. `t.ok`, `t.eq`, `t.near(actual, expected, tol)`.
- Fixtures: `t.items` = ids of imported items `video_a`, `video_b` (1280x720, 30 fps, 6 s, with
  audio), `video_c` (1920x1080, 4 s, silent), `audio_gaps` (10 s: tone/silence alternating every
  2 s), `music` (10 s, a click every 0.5 s), `still`, `still_b` (1920x1080 PNG). `t.media` =
  file paths of those plus `image_sequence_first`, `image_sequence_dir`, `captions` (.srt),
  `lut` (.cube), `markers_csv`, `dir`. `t.sequence(label, ["video_a", "still", ...])` builds a
  fresh sequence and returns `{sequence_id, name, video: [[clip...]], audio: [[clip...]]}` where each
  clip is a `P.describeClip` object. `t.out("name.ext")` is a path for output files.
  `t.project_path` is the scratch project.
- Each spec must be self-contained: create your own sequences/bins, never depend on another
  group's tools or on state left by another spec. Address sequences by `sequence_id`.
- The suite runs in a scratch project in the OS temp folder and refuses to start if any other
  project is open. Never open, save over, or modify anything outside `t.dir` / the scratch project.

## 4. Build and test loop

```
node scripts/dev-build.mjs <group>           # compile + bundle; reports only YOUR files' problems
node tests/live/run.mjs --only <group>       # live run (waits its turn if another run is active)
```

`dev-build` is safe to run while other groups are being edited. The live runner takes a lock, so
runs queue up; a run takes 15-60 s. Exit code 3 / `PREMIERE_DOWN` means Premiere is not reachable:
wait 90 s and retry up to 3 times, then report it instead of looping.
The report for your group is `.ci/live-report-<group>.json`.

## 5. Working in parallel on one Premiere

Several people (or agents) may build different groups at the same time against the same running
Premiere Pro. These rules keep them out of each other's way:

- **Edit only your group's files.** Never edit `host/00_json.jsx`, `host/01_core.jsx`,
  `host/99_testkit.jsx`, `src/registry.ts`, `src/schemas.ts`, `src/server.ts`, `package.json`, the
  runner, or another group's files. If you need a helper that core lacks, write it as a private
  function inside your own host file and mention it in your report.
- **Do not run** `npm run build`, `npm install`, or any `git` command. Use `node scripts/dev-build.mjs <group>`.
- **Mutating experiments run inside your spec**, under the lock, in your own scratch project:
  `const r = await t.host("execute_extendscript", { script: "...", as_function: true, enable_qe: true }); t.log(JSON.stringify(r));`
  Direct `node scripts/pmcp.mjs ...` calls outside a run must be read-only (`reflect`, `status`):
  another run's project may be open at that moment.
- **Never** quit, kill or start Premiere, and never open or modify a project other than the
  scratch project the runner creates.
- **Never reload or reinstall the bridge panel** (`pmcp reload-panel`, `scripts/panel-debug.mjs reload`,
  `npm run install-panel`). Host code hot-loads by itself; the panel is shared by everyone. If every
  call returns `NOT_RUNNING` while Premiere is open, run `node scripts/panel-debug.mjs status` once
  (read-only), then wait 90 s and retry, and report it if it persists.
- About 16 agents share the live-test lock, so a run can wait several minutes for its turn. That is
  expected; do not kill another run's process or delete the lock.
- **Dialogs block everyone.** A script call that opens a modal dialog in Premiere makes every later
  call time out (or fail with `ENGINE_BUSY`). If your run reports either, run
  `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/dismiss-dialog.ps1` to list the
  dialogs and their text, then add `-Close` to close them. Find and remove the call that caused it,
  and say so in your report.
- **Validate files on the server before Premiere sees them.** Any call that makes Premiere import or
  link a file (`importFiles`, `changeMediaPath`, `attachProxy`, LUT paths, `importMGT`) opens a modal
  "File Import Failure" dialog when the file is missing or unsupported. Check existence and extension
  in the TypeScript handler first; drop a tool that can open the dialog for inputs you cannot check.
- **Do not loop forever.** After about 8 build/test rounds, drop a tool that still fails (delete its
  definition, host function and test) instead of shipping it broken, and list it as dropped.
- A tool that cannot be made to work reliably is dropped, not faked. No tool may claim success for
  something it did not do: read state back and return what actually happened.

### Report format (final message, 250 words at most)

1. Tools shipped: count and names.
2. Dropped: name + one-line reason each.
3. Skipped in the live spec: name + reason each.
4. The final `RESULT` line of your last live run.
5. API facts you discovered that other groups should know.
