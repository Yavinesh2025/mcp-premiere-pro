## What this changes

<!-- One or two sentences. Link the issue if there is one: Fixes #123 -->

## Checklist

- [ ] The tool contract in `docs/CONTRIBUTING-TOOLS.md` is followed (definition in `src/tools/`, ES3 host function in `host/`, no modal dialogs, state read back after every change).
- [ ] Every new or changed tool has a live spec in `tests/live/<group>.live.mjs` (one `t.tool("name", ...)` block per tool).
- [ ] `npm run ci` passes.
- [ ] `npm run test:live -- --only <group>` was run against a real Premiere Pro, and its summary is pasted below.
- [ ] `docs/TOOLS.md` was regenerated (`npm run docs`) if tools were added, removed or renamed.

## Live test result

Premiere Pro version and OS:

```
paste the summary of: npm run test:live -- --only <group>
```
