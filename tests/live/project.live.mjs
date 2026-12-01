// Live spec for group "project": the project file, importing, project settings, undo and
// background media processing. The spec ends with the original scratch project open, active and
// at its original path, with every extra project closed and every changed setting restored.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const DISMISS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "dismiss-dialog.ps1");

export default async function (t) {
  const norm = (p) =>
    String(p || "")
      .replace(/^\\\\\?\\/, "")
      .replace(/\\/g, "/")
      .toLowerCase();
  const same = (a, b) => norm(a) === norm(b);
  const es = (script) => t.host("execute_extendscript", { script, as_function: true, enable_qe: true }).then((r) => r.result);
  const frame = (n) => path.join(t.media.image_sequence_dir, `frame_${String(n).padStart(4, "0")}.png`);
  const BIN = "PMCP project spec";

  /**
   * Safety net for calls that could open a modal dialog in Premiere Pro (which would block every
   * other script call): if there is no answer in time, close the dialog and fail the test.
   */
  async function guarded(label, promise, ms = 70000) {
    let timer;
    const settled = promise.then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    const first = await Promise.race([settled, new Promise((resolve) => (timer = setTimeout(() => resolve(null), ms)))]);
    clearTimeout(timer);
    if (first === null) {
      const d = spawnSync("powershell", ["-NoProfile", "-File", DISMISS, "-Close"], { encoding: "utf8" });
      t.log(`${label}: no answer in ${ms / 1000} s. dismiss-dialog: ${(d.stdout || "").trim().replace(/\s+/g, " ")}`);
      await settled;
      throw new Error(`${label} did not answer within ${ms / 1000} s (a dialog was probably open in Premiere Pro)`);
    }
    if (first.error) throw first.error;
    return first.value;
  }

  const seq = await t.sequence("project");
  await es(`var b = app.project.rootItem.createBin(${JSON.stringify(BIN)}); b.createBin("Inner"); return 1;`);

  /** Close every project except the scratch project, which is then the active one again. */
  async function restoreProjects() {
    const open = await t.host("list_open_projects");
    for (const p of open.projects) {
      if (!same(p.path, t.project_path)) await t.host("close_project", { save: false, project_path: p.path });
    }
  }

  // ---- reading the project ------------------------------------------------------------------
  await t.tool("get_project_overview", async () => {
    const r = await t.call("get_project_overview");
    t.ok(same(r.project.path, t.project_path), "project path");
    t.ok(r.project.name.endsWith(".prproj"), "project name");
    t.ok(r.counts.clips >= 7 && r.counts.bins >= 2 && r.counts.sequences >= 1, "counts cover the fixtures, the spec's bins and a sequence");
    t.eq(r.counts.offline, 0, "nothing offline");
    t.eq(r.counts.items, r.counts.clips + r.counts.bins + r.counts.sequences, "counts add up");
    const s = r.sequences.find((x) => x.sequence_id === seq.sequence_id);
    t.ok(s && s.name === seq.name && s.fps === 30, "sequence listed with its settings");
    t.near(s.duration, 12, 0.1, "sequence duration in seconds");
    t.eq(r.active_sequence && r.active_sequence.sequence_id, seq.sequence_id, "active sequence");
    const clip = r.tree.find((x) => x.item_id === t.items.video_a);
    t.ok(clip && clip.kind !== "bin" && clip.offline === false, "a fixture clip is in the tree");
    const bin = r.tree.find((x) => x.name === BIN);
    t.ok(bin && bin.kind === "bin" && bin.children === 1, "the spec's bin is in the tree");
    t.ok(bin.items.length === 1 && bin.items[0].name === "Inner" && bin.items[0].path === `${BIN}/Inner`, "second level is listed");
    t.ok(r.tree_truncated === false, "not truncated");
    const small = await t.call("get_project_overview", { max_tree_items: 2 });
    t.ok(small.tree.length <= 2 && small.tree_truncated === true, "max_tree_items caps the tree");
    t.eq(small.counts, r.counts, "counts stay complete when the tree is capped");
  });

  await t.tool("get_project_info", async () => {
    const r = await t.call("get_project_info");
    t.ok(same(r.path, t.project_path), "path");
    t.ok(/^[0-9a-f-]{36}$/i.test(r.document_id), "document id");
    t.ok(typeof r.renderer === "string" && r.renderer.length > 0, "renderer name");
    t.ok(r.counts.sequences >= 1 && r.counts.clips >= 7, "counts");
    t.eq(r.active_sequence_id, seq.sequence_id, "active sequence id");
    t.ok([100, 203, 300].includes(r.graphics_white_luminance), "graphics white");
    t.ok(typeof r.media_processing.idle === "boolean", "media processing state");
    t.ok(typeof r.scratch_disks.auto_save === "string", "scratch disks");
  });

  await t.tool("list_open_projects", async () => {
    const r = await t.call("list_open_projects");
    t.eq(r.count, 1, "only the scratch project is open");
    t.ok(r.projects[0].is_active && same(r.projects[0].path, t.project_path), "it is active");
    t.ok(same(r.active_project.path, t.project_path), "active_project");
    t.ok(r.projects[0].sequences >= 1, "sequence count");
  });

  // ---- saving -----------------------------------------------------------------------------------
  await t.tool("save_project", async () => {
    const r = await t.call("save_project");
    t.ok(r.saved === true && same(r.path, t.project_path), "saved to the scratch path");
    t.eq(r.size_bytes, fs.statSync(t.project_path).size, "size matches the file on disk");
    t.ok(Math.abs(Date.parse(r.modified) - Date.now()) < 120000, "file was written just now");
  });

  const copy = t.out("project_saved_as.prproj");
  await t.tool("save_project_as", async () => {
    try {
      const r = await t.call("save_project_as", { path: t.out("project_saved_as") });
      t.ok(same(r.path, copy), ".prproj is added and the project now lives at the new path");
      t.ok(same(r.previous_path, t.project_path), "previous path");
      t.ok(fs.existsSync(copy) && r.size_bytes === fs.statSync(copy).size, "file written");
      t.ok(same((await t.host("list_open_projects")).active_project.path, copy), "active project path changed");
      await t.fails("save_project_as", { path: t.project_path }, "BAD_ARGS");
      await t.fails("save_project_as", { path: t.out("no_such_folder/x.prproj") }, "FILE_NOT_FOUND");
      const back = await t.call("save_project_as", { path: t.project_path, overwrite: true });
      t.ok(same(back.path, t.project_path), "saved back over the original");
    } finally {
      const open = await t.host("list_open_projects");
      if (!same(open.active_project.path, t.project_path)) await t.host("save_project_as", { path: t.project_path, overwrite: true });
    }
    const open = await t.host("list_open_projects");
    t.ok(open.count === 1 && same(open.active_project.path, t.project_path), "scratch project is back at its original path");
    t.eq(await es("return app.project.path;"), t.project_path, "path string is exactly the original");
    const ov = await t.host("get_project_overview");
    t.ok(ov.tree.some((x) => x.item_id === t.items.video_a) && ov.sequences.some((x) => x.sequence_id === seq.sequence_id), "item and sequence ids survived");
  });

  await t.tool("list_sequences_in_project_file", async () => {
    const r = await t.call("list_sequences_in_project_file", { project_path: copy });
    t.ok(same(r.project_path, copy) && r.size_bytes === fs.statSync(copy).size, "file reported");
    t.ok(r.count >= 1 && r.count === r.sequences.length, "sequences found");
    t.ok(r.sequences.some((x) => x.sequence_id === seq.sequence_id && x.name === seq.name), "the spec's sequence is listed with the id Premiere uses");
    await t.host("save_project");
    const live = (await t.host("get_project_overview")).sequences.map((x) => x.sequence_id).sort();
    const onDisk = (await t.call("list_sequences_in_project_file", { project_path: t.project_path })).sequences.map((x) => x.sequence_id).sort();
    t.eq(onDisk, live, "the saved scratch project lists exactly the sequences Premiere has open");
    await t.fails("list_sequences_in_project_file", { project_path: t.out("missing.prproj") }, "FILE_NOT_FOUND");
    await t.fails("list_sequences_in_project_file", { project_path: t.media.still }, "BAD_ARGS");
  });

  await t.tool("create_project_backup", async () => {
    const folder = t.out("backups");
    const r = await t.call("create_project_backup", { folder, label: "pre test" });
    t.ok(fs.existsSync(r.backup_path), "backup exists");
    t.ok(same(path.dirname(r.backup_path), folder), "in the requested folder");
    const stem = path.basename(t.project_path, ".prproj");
    t.ok(new RegExp(`${stem}_\\d{8}-\\d{6}_pre-test\\.prproj$`).test(r.backup_path), "timestamped name with the label");
    t.eq(r.size_bytes, fs.statSync(t.project_path).size, "same size as the saved project");
    t.ok(fs.readFileSync(r.backup_path).equals(fs.readFileSync(t.project_path)), "byte-identical copy");
    t.ok(r.saved_first === true && same(r.source_path, t.project_path), "saved first");
    t.ok(same((await t.host("list_open_projects")).active_project.path, t.project_path), "the open project did not move");
    const second = await t.call("create_project_backup", { folder, save_first: false });
    t.ok(second.backup_path !== r.backup_path && fs.existsSync(second.backup_path), "a second backup gets its own file");
  });

  // ---- create / open / close ---------------------------------------------------------------------
  const extra = t.out("project_created.prproj");
  try {
    await t.tool("create_project", async () => {
      const r = await t.call("create_project", { path: t.out("project_created") });
      t.ok(r.created === true && same(r.project.path, extra), "created with .prproj added");
      t.ok(r.project.is_active === true && r.open_projects === 2, "new project is active next to the scratch project");
      t.ok(fs.existsSync(extra), "project file exists");
      t.eq(r.project.root_items, 0, "it is empty");
      const open = await t.host("list_open_projects");
      t.ok(open.count === 2 && open.projects.filter((p) => p.is_active).length === 1, "exactly one of the two open projects is active");
      await t.fails("create_project", { path: extra }, "BAD_ARGS");
      await t.fails("create_project", { path: t.out("no_such_folder/x.prproj") }, "FILE_NOT_FOUND");
    });

    await t.tool("open_project", async () => {
      const r = await guarded("open_project", t.call("open_project", { path: copy, add_to_recent: false }));
      t.ok(r.opened === true && r.already_open === false, "opened");
      t.ok(same(r.project.path, copy) && r.project.is_active, "the opened project is active");
      t.ok(r.project.sequences >= 1, "it has the sequence it was saved with");
      const count = r.open_projects;
      t.eq((await t.host("list_open_projects")).count, count, "open project count reads back");
      const again = await t.call("open_project", { path: copy, add_to_recent: false });
      t.ok(again.already_open === true && again.open_projects === count, "opening it again does not duplicate it");
      // The scratch project is open behind the copy: scripts cannot bring it to the front.
      const open = await t.host("list_open_projects");
      if (same(open.active_project.path, copy)) {
        await t.fails("open_project", { path: t.project_path }, "UNSUPPORTED");
      } else {
        t.log(`skipped the open-behind check: the active project changed to ${open.active_project.name} without a script call`);
      }
      t.eq((await t.host("list_open_projects")).count, count, "a refused open changes nothing");
      await t.fails("open_project", { path: t.out("missing.prproj") }, "FILE_NOT_FOUND");
      await t.fails("open_project", { path: t.media.still }, "BAD_ARGS");
    });

    await t.tool("close_project", async () => {
      let open = await t.host("list_open_projects");
      if (!open.projects.some((p) => same(p.path, copy))) await t.host("open_project", { path: copy, add_to_recent: false });
      open = await t.host("list_open_projects");
      // 1. A named project that is open in the background, without saving.
      const background = open.projects.find((p) => !p.is_active && !same(p.path, t.project_path));
      if (background) {
        const r = await t.call("close_project", { save: false, project_path: background.path });
        t.ok(same(r.closed.path, background.path) && r.saved === false, "closed the named background project");
        t.eq(r.open_projects, open.count - 1, "one project fewer");
        t.ok(same(r.active_project.path, open.active_project.path), "the active project did not change");
        await t.fails("close_project", { save: false, project_path: background.path }, "NOT_FOUND");
      }
      // 2. The remaining extra project, saving it first.
      open = await t.host("list_open_projects");
      const last = open.projects.find((p) => !same(p.path, t.project_path));
      t.ok(last, "an extra project is still open");
      const stamp = fs.statSync(last.path).mtimeMs;
      const r = last.is_active ? await t.call("close_project", { save: true }) : await t.call("close_project", { save: true, project_path: last.path });
      t.ok(same(r.closed.path, last.path) && r.saved === true, "closed it after saving");
      t.ok(fs.statSync(last.path).mtimeMs >= stamp, "its file is on disk");
      t.eq(r.open_projects, 1, "one project left");
      t.ok(r.active_project && same(r.active_project.path, t.project_path), "the scratch project is active again");
    });
  } finally {
    await restoreProjects();
  }
  {
    const open = await t.host("list_open_projects");
    t.ok(open.count === 1 && same(open.active_project.path, t.project_path), "only the scratch project is open");
    t.eq(await es("return app.project.path;"), t.project_path, "at its original path");
  }

  // ---- importing --------------------------------------------------------------------------------
  await t.tool("import_files", async () => {
    const r = await t.call("import_files", { paths: [frame(3), frame(4)], bin_name: BIN });
    t.eq(r.imported, 2, "two items created");
    t.eq(r.items.map((x) => x.name).sort(), ["frame_0003.png", "frame_0004.png"], "named after the files");
    t.ok(r.items.every((x) => x.path.startsWith(`${BIN}/`) && x.kind !== "bin" && same(path.dirname(x.media_path), t.media.image_sequence_dir)), "in the target bin, pointing at the media");
    t.eq(r.target_bin.name, BIN, "target bin reported");
    const ov = await t.host("get_project_overview");
    t.ok(r.items.every((x) => ov.tree.find((b) => b.name === BIN).items.some((y) => y.item_id === x.item_id)), "items are really in the project");
    const before = ov.counts.items;
    await t.fails("import_files", { paths: [frame(5), t.out("missing.png")] }, "FILE_NOT_FOUND");
    await t.fails("import_files", { paths: [t.media.image_sequence_dir] }, "BAD_ARGS");
    t.eq((await t.host("get_project_overview")).counts.items, before, "nothing is imported when a path is wrong");
    await t.fails("import_files", { paths: [frame(5), t.media.lut] }, "UNSUPPORTED");
    t.eq((await t.host("get_project_overview")).counts.items, before, "a file type Premiere would reject with a dialog is refused up front");
    const root = await t.call("import_files", { paths: [frame(10)] });
    t.ok(root.imported === 1 && root.target_bin.is_root === true && root.items[0].path === "frame_0010.png", "imports into the root by default");
  });

  await t.tool("import_image_sequence", async () => {
    const r = await t.call("import_image_sequence", { path: t.media.image_sequence_first, bin_name: BIN });
    t.eq(r.imported, 1, "one clip for the whole sequence");
    t.eq(r.item.name, "frame_0001.png", "named after the first frame");
    const d = await es(`var it = $._pmcp.item({ item_id: ${JSON.stringify(r.item.item_id)} }); return { out: it.getOutPoint().seconds, still: $._pmcp.item({ item_name: "frame_0003.png" }).getOutPoint().seconds };`);
    t.log(`image sequence length ${d.out} s, single still ${d.still} s`);
    t.ok(d.out > 0 && d.out < d.still, "the clip is 12 frames long, not a default-length still");
    await t.fails("import_image_sequence", { path: t.out("missing_0001.png") }, "FILE_NOT_FOUND");
  });

  await t.tool("import_folder", async () => {
    const dir = t.out("import_folder");
    fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
    fs.copyFileSync(frame(6), path.join(dir, "a_top.png"));
    fs.copyFileSync(frame(7), path.join(dir, "sub", "b_nested.png"));
    fs.writeFileSync(path.join(dir, "notes.txt"), "not media");
    const flat = await t.call("import_folder", { folder: dir, bin_name: BIN });
    t.eq(flat.found, 1, "only the top-level media file");
    t.eq(flat.imported, 1, "imported");
    t.eq(flat.items[0].name, "a_top.png", "the right file");
    t.eq(flat.skipped_by_filter, 1, "the text file is skipped");
    const deep = await t.call("import_folder", { folder: dir, recursive: true, extensions: [".PNG"], bin_name: BIN });
    t.eq(deep.found, 2, "recursive finds the nested file; extensions ignore case and dots");
    t.eq(deep.items.map((x) => x.name).sort(), ["a_top.png", "b_nested.png"], "both imported");
    const capped = await t.call("import_folder", { folder: t.media.image_sequence_dir, extensions: ["png"], max_files: 2, bin_name: BIN });
    t.ok(capped.found === 2 && capped.truncated === true && capped.imported === 2, "max_files caps the import");
    const none = await t.call("import_folder", { folder: dir, extensions: ["mxf"] });
    t.ok(none.found === 0 && none.imported === 0, "an empty match imports nothing");
    await t.fails("import_folder", { folder: t.out("no_such_folder") }, "FILE_NOT_FOUND");
  });

  const fcpXml = t.out("project_export.xml");
  await t.tool("export_project_fcp_xml", async () => {
    const r = await guarded("export_project_fcp_xml", t.call("export_project_fcp_xml", { output_path: t.out("project_export") }));
    t.ok(r.exported === true && same(r.output_path, fcpXml), ".xml added");
    t.ok(fs.existsSync(fcpXml) && r.size_bytes === fs.statSync(fcpXml).size && r.size_bytes > 500, "file written");
    const xml = fs.readFileSync(fcpXml, "utf8");
    t.ok(xml.includes("<xmeml"), "it is a Final Cut Pro 7 XML");
    t.ok(xml.includes(seq.name) && xml.includes("video_a.mp4"), "it describes the project's sequence and media");
    await t.fails("export_project_fcp_xml", { output_path: fcpXml }, "BAD_ARGS");
  });

  const imported = { sequences: [], bins: [] };
  await t.tool("import_fcp_xml", async () => {
    t.ok(fs.existsSync(fcpXml), "needs the file written by export_project_fcp_xml");
    const before = await t.host("get_project_overview");
    const r = await guarded("import_fcp_xml", t.call("import_fcp_xml", { path: fcpXml, bin_name: BIN }));
    imported.sequences.push(...r.sequences.map((x) => x.sequence_id));
    t.ok(r.imported >= 1 && r.items.length === r.imported, "items created");
    t.ok(r.items.every((x) => x.path.startsWith(`${BIN}/`)), "inside the target bin");
    t.ok(r.sequences.some((x) => x.name === seq.name), "the sequence came back in");
    const twin = r.sequences.find((x) => x.name === seq.name);
    t.ok(twin.sequence_id !== seq.sequence_id && Math.abs(twin.duration - 12) < 0.2 && twin.width === 1280, "as a new sequence with the same shape");
    const after = await t.host("get_project_overview");
    t.eq(after.sequences.length, before.sequences.length + r.sequences.length, "sequence count reads back");
    const bad = t.out("not_fcp.xml");
    fs.writeFileSync(bad, '<?xml version="1.0"?><something/>');
    await t.fails("import_fcp_xml", { path: bad }, "BAD_ARGS");
    await t.fails("import_fcp_xml", { path: t.media.still }, "UNSUPPORTED");
    await t.fails("import_fcp_xml", { path: t.out("missing.xml") }, "FILE_NOT_FOUND");
  });

  await t.tool("import_sequences_from_project", async () => {
    const before = await t.host("get_project_overview");
    const r = await guarded("import_sequences_from_project", t.call("import_sequences_from_project", { project_path: copy, sequence_ids: [seq.sequence_id] }), 85000);
    imported.sequences.push(...r.sequences.map((x) => x.sequence_id));
    t.eq(r.imported_sequences, 1, "one sequence imported");
    t.ok(r.sequences[0].name === seq.name && r.sequences[0].sequence_id !== seq.sequence_id, "a copy with a new id");
    t.near(r.sequences[0].duration, 12, 0.2, "same length as the original");
    t.ok(r.items.some((x) => x.kind === "sequence"), "its project item is reported");
    const after = await t.host("get_project_overview");
    t.eq(after.sequences.length, before.sequences.length + 1, "sequence count reads back");
    t.ok(after.sequences.some((x) => x.sequence_id === r.sequences[0].sequence_id), "the new sequence is in the project");
    await t.fails("import_sequences_from_project", { project_path: t.out("missing.prproj"), sequence_ids: [seq.sequence_id] }, "FILE_NOT_FOUND");
    await t.fails("import_sequences_from_project", { project_path: t.media.still, sequence_ids: [seq.sequence_id] }, "BAD_ARGS");
  });

  // Remove the sequences the two import blocks added, so later specs see a tidy project.
  await es(
    `var ids = ${JSON.stringify(imported.sequences)}; var seqs = app.project.sequences; var n = 0; var i, j;
     for (i = 0; i < ids.length; i++) { for (j = seqs.numSequences - 1; j >= 0; j--) { if (String(seqs[j].sequenceID) === ids[i]) { app.project.deleteSequence(seqs[j]); n++; } } }
     return n;`,
  );

  await t.tool("consolidate_duplicates", async () => {
    // a_top.png was imported twice by the import_folder block; add one more pair to be sure.
    await t.host("import_files", { paths: [frame(8)], bin_name: BIN });
    await t.host("import_files", { paths: [frame(8)], bin_name: BIN });
    const before = (await t.host("get_project_overview")).counts.items;
    const r = await t.call("consolidate_duplicates");
    t.eq(r.items_before, before, "count before");
    t.ok(r.removed >= 1 && r.items_after === r.items_before - r.removed, "duplicates were removed");
    const ov = await t.host("get_project_overview");
    t.eq(ov.counts.items, r.items_after, "count reads back");
    const names = ov.tree.find((b) => b.name === BIN).items.map((x) => x.name);
    t.eq(names.filter((n) => n === "frame_0008.png").length, 1, "one copy of the duplicated file is left");
    const ids = await es(`var P = $._pmcp; var ids = ${JSON.stringify(Object.values(t.items))}; var n = 0; var i; for (i = 0; i < ids.length; i++) { if (P.attempt(function () { return !!P.item({ item_id: ids[i] }); }, false)) { n++; } } return n;`);
    t.eq(ids, Object.values(t.items).length, "the fixture items are untouched");
    const again = await t.call("consolidate_duplicates");
    t.eq(again.removed, 0, "nothing left to consolidate");
  });

  await t.tool("get_insertion_bin", async () => {
    const r = await t.call("get_insertion_bin");
    t.ok(typeof r.is_root === "boolean" && r.item_id, "a bin is reported");
    const check = await es(`var b = app.project.getInsertionBin(); return { id: String(b.nodeId), root: String(app.project.rootItem.nodeId) };`);
    t.eq(r.item_id, check.id, "it is Premiere's insertion bin");
    t.eq(r.is_root, check.id === check.root, "is_root is right");
    t.ok(r.is_root ? r.path === "" : r.path.length > 0, "path matches");
  });

  // ---- colour settings --------------------------------------------------------------------------
  await t.tool("get_graphics_white_luminance", async () => {
    const r = await t.call("get_graphics_white_luminance");
    t.ok(r.supported.length >= 2 && r.supported.includes(r.nits), "current value is one of the supported ones");
    t.eq(r.nits, (await t.host("get_project_info")).graphics_white_luminance, "agrees with get_project_info");
  });

  await t.tool("set_graphics_white_luminance", async () => {
    const start = await t.call("get_graphics_white_luminance");
    const other = start.supported.find((v) => v !== start.nits);
    try {
      const r = await t.call("set_graphics_white_luminance", { nits: other });
      t.ok(r.nits === other && r.previous === start.nits && r.changed === true, "changed");
      t.eq(r.supported, start.supported, "supported values included");
      t.eq((await t.call("get_graphics_white_luminance")).nits, other, "reads back");
      await t.fails("set_graphics_white_luminance", { nits: 150 }, "BAD_ARGS");
      t.eq((await t.call("get_graphics_white_luminance")).nits, other, "an unsupported value changes nothing");
    } finally {
      await t.host("set_graphics_white_luminance", { nits: start.nits });
    }
    t.eq((await t.call("get_graphics_white_luminance")).nits, start.nits, "restored");
  });

  await t.tool("get_lut_interpolation_method", async () => {
    const r = await t.call("get_lut_interpolation_method");
    t.ok(r.supported.some((m) => m.method === r.method && m.name === r.name), "current method is one of the supported ones");
    t.ok(r.supported.length >= 2, "at least two methods");
  });

  await t.tool("set_lut_interpolation_method", async () => {
    const start = await t.call("get_lut_interpolation_method");
    const other = start.supported.find((m) => m.method !== start.method);
    try {
      const r = await t.call("set_lut_interpolation_method", { method: other.method });
      t.ok(r.method === other.method && r.previous === start.method && r.changed === true, "changed by number");
      t.eq((await t.call("get_lut_interpolation_method")).method, other.method, "reads back");
      const byName = await t.call("set_lut_interpolation_method", { method: start.name });
      t.eq(byName.method, start.method, "changed by name");
      await t.fails("set_lut_interpolation_method", { method: 7 }, "BAD_ARGS");
    } finally {
      await t.host("set_lut_interpolation_method", { method: start.method });
    }
    t.eq((await t.call("get_lut_interpolation_method")).method, start.method, "restored");
  });

  // ---- undo history -----------------------------------------------------------------------------
  const useq = await t.sequence("undo");
  const v1Clips = () => es(`return $._pmcp.seq({ sequence_id: ${JSON.stringify(useq.sequence_id)} }).videoTracks[0].clips.numItems;`);
  const razor = () => es(`var P = $._pmcp; var s = P.seq({ sequence_id: ${JSON.stringify(useq.sequence_id)} }); P.qeSeq(s).razor(P.tc(s, 2)); return 1;`);

  await t.tool("undo", async () => {
    t.eq(await v1Clips(), 2, "two clips on V1 to start with");
    await razor();
    t.eq(await v1Clips(), 3, "the razor made a third clip");
    const r = await t.call("undo");
    t.ok(r.steps === 1 && r.requested === 1, "one step undone");
    t.eq(await v1Clips(), 2, "the razor cut is gone");
    await t.fails("undo", { count: 0 });
  });

  await t.tool("redo", async () => {
    t.eq(await v1Clips(), 2, "starts from the undone state");
    const r = await t.call("redo", { count: 1 });
    t.ok(r.steps === 1, "one step redone");
    t.eq(await v1Clips(), 3, "the razor cut is back");
    const back = await t.call("undo");
    t.ok(back.steps === 1 && (await v1Clips()) === 2, "and can be undone again");
  });

  // ---- renderer / cache -------------------------------------------------------------------------
  let renderers = null;
  await t.tool("list_renderers", async () => {
    const r = await t.call("list_renderers");
    t.ok(r.renderers.length >= 1 && r.renderers.includes(r.current), "current renderer is in the list");
    t.ok(r.renderers.some((n) => /software/i.test(n)), "software renderer is always available");
    t.eq(r.current, (await t.host("get_project_info")).renderer, "agrees with get_project_info");
    renderers = r;
  });

  await t.tool("set_renderer", async () => {
    const start = renderers || (await t.host("list_renderers"));
    const other = start.renderers.find((n) => n !== start.current);
    try {
      if (other) {
        const r = await t.call("set_renderer", { name: other.toLowerCase() });
        t.ok(r.renderer === other && r.previous === start.current && r.changed === true, "switched, matching the name without case");
        t.eq((await t.call("list_renderers")).current, other, "reads back");
      }
      const same1 = await t.call("set_renderer", { name: other || start.current });
      t.ok(same1.changed === false, "setting the current renderer changes nothing");
      await t.fails("set_renderer", { name: "No Such Renderer" }, "NOT_FOUND");
    } finally {
      await t.host("set_renderer", { name: start.current });
    }
    t.eq((await t.call("list_renderers")).current, start.current, "restored");
  });

  await t.tool("flush_project_cache", async () => {
    const r = await t.call("flush_project_cache");
    t.ok(r.flushed === true, "flushed");
    const ov = await t.host("get_project_overview");
    t.ok(ov.counts.offline === 0 && ov.tree.some((x) => x.item_id === t.items.video_a), "media is still online afterwards");
  });

  // ---- background processing ------------------------------------------------------------------
  await t.tool("get_media_processing_status", async () => {
    const r = await t.call("get_media_processing_status");
    for (const k of ["idle", "is_indexing", "is_audio_conforming", "is_audio_peak_generating"]) t.ok(typeof r[k] === "boolean", `${k} is a boolean`);
    t.ok(typeof r.active_progress_items === "number" && Array.isArray(r.import_failures), "counters and failures");
    t.eq(r.idle, !r.is_indexing && !r.is_audio_conforming && !r.is_audio_peak_generating && r.active_progress_items === 0, "idle is derived from the flags");
  });

  await t.tool("wait_for_media_ready", async () => {
    await t.host("import_files", { paths: [frame(9)], bin_name: BIN });
    const r = await t.call("wait_for_media_ready", { timeout_seconds: 90 });
    t.ok(r.ready === true, "media processing finished");
    t.ok(r.status.idle === true && r.polls >= 2, "idle for two polls");
    t.ok(r.waited_seconds >= 0.4 && r.waited_seconds < 90, "waited a plausible time");
    t.ok((await t.call("get_media_processing_status")).idle === true, "status agrees");
  });

  // ---- scratch disks / ingest -------------------------------------------------------------------
  await t.tool("get_scratch_disk_paths", async () => {
    const r = await t.call("get_scratch_disk_paths");
    const keys = ["video_capture", "audio_capture", "video_preview", "audio_preview", "auto_save", "cc_libraries", "motion_graphics_templates"];
    t.eq(Object.keys(r.scratch_disks).sort(), keys.slice().sort(), "every scratch disk type is reported");
    t.ok(keys.every((k) => typeof r.scratch_disks[k] === "string" && r.scratch_disks[k].length > 0), "each has a location");
  });

  await t.tool("set_scratch_disk_path", async () => {
    const dir = t.out("scratch_disk");
    fs.mkdirSync(dir, { recursive: true });
    const before = (await t.call("get_scratch_disk_paths")).scratch_disks;
    try {
      for (const type of ["audio_preview", "video_preview", "auto_save"]) {
        const r = await t.call("set_scratch_disk_path", { type, path: dir });
        t.ok(same(r.path, dir), `${type} points at the folder`);
        t.eq(r.previous, before[type], `${type} previous location`);
      }
      const now = (await t.call("get_scratch_disk_paths")).scratch_disks;
      t.ok(same(now.audio_preview, dir) && same(now.video_preview, dir) && same(now.auto_save, dir), "locations read back");
      t.eq(now.video_capture, before.video_capture, "other locations are untouched");
      const reset = await t.call("set_scratch_disk_path", { type: "audio_preview", same_as_project: true });
      t.eq(reset.path, "SameAsProject", "back to the project folder");
      await t.fails("set_scratch_disk_path", { type: "audio_preview", path: t.out("no_such_folder") }, "FILE_NOT_FOUND");
      await t.fails("set_scratch_disk_path", { type: "audio_capture", path: dir });
    } finally {
      for (const type of ["audio_preview", "video_preview", "auto_save"]) {
        if (before[type] === "SameAsProject") await t.host("set_scratch_disk_path", { type, same_as_project: true });
        else await t.host("set_scratch_disk_path", { type, path: before[type] });
      }
    }
    t.eq((await t.call("get_scratch_disk_paths")).scratch_disks, before, "restored");
  });

  await t.tool("set_transcode_on_ingest", async () => {
    // There is no getter, so read the setting back from the saved project file.
    const ingestEnabled = () => {
      const xml = zlib.gunzipSync(fs.readFileSync(t.project_path)).toString("utf8");
      const at = xml.indexOf("<IngestSettings ObjectID");
      const m = /<Enabled>(true|false)<\/Enabled>/.exec(xml.slice(at, xml.indexOf("</IngestSettings>", at)));
      return m ? m[1] === "true" : null;
    };
    try {
      const on = await t.call("set_transcode_on_ingest", { enabled: true });
      t.eq(on.enabled, true, "reported on");
      await t.host("save_project");
      t.eq(ingestEnabled(), true, "the saved project has ingest enabled");
      const off = await t.call("set_transcode_on_ingest", { enabled: false });
      t.eq(off.enabled, false, "reported off");
      await t.host("save_project");
      t.eq(ingestEnabled(), false, "the saved project has ingest disabled");
    } finally {
      await t.host("set_transcode_on_ingest", { enabled: false });
    }
  });

  // Leave the project as other specs expect it: no leftovers of this spec, saved, at its path.
  await restoreProjects();
  await es(
    `var P = $._pmcp; var names = [${JSON.stringify(BIN)}, "frame_0010.png"]; var n = 0; var i, it;
     for (i = 0; i < names.length; i++) { it = P.attempt(function () { return P.item({ item_name: names[i] }); }, null); if (it) { if (it.type === ProjectItemType.BIN) { it.deleteBin(); } else { var tmp = app.project.rootItem.createBin("pmcp tmp"); it.moveBin(tmp); tmp.deleteBin(); } n++; } }
     return n;`,
  );
  await t.host("save_project");
  const end = await t.host("list_open_projects");
  t.ok(end.count === 1 && same(end.active_project.path, t.project_path), "the spec ends with only the scratch project open");
}
