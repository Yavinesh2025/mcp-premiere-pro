// Live spec for group "items": the Project panel as a tree of bins and project items.
// Everything it creates is prefixed IT_ and lives in the scratch project; the runner's
// imported items are only read, never moved or deleted.
import fs from "node:fs";

export default async function (t) {
  const ids = (list) => list.map((x) => x.item_id);
  const fixtureIds = Object.values(t.items);
  /** Run ExtendScript for setup/verification (not a tool under test). */
  const js = async (script) => (await t.host("execute_extendscript", { script, as_function: true })).result;
  const allIds = async () => ids((await t.call("list_project_items", { recursive: true, limit: 5000 })).items);
  const fixturesIntact = async (message) => {
    const now = await allIds();
    t.ok(fixtureIds.every((id) => now.includes(id)), message || "the runner's imported items are still there");
  };

  const seq = await t.sequence("usage"); // video_a + video_b on V1/A1
  let binA, binB, binC, sub, subHard;

  await t.tool("create_bin", async () => {
    const r = await t.call("create_bin", { name: "IT_A/IT_B/IT_C" });
    t.eq(r.path, "IT_A/IT_B/IT_C", "deepest bin is returned");
    t.eq(r.kind, "bin", "kind");
    t.eq(r.created_paths, ["IT_A", "IT_A/IT_B", "IT_A/IT_B/IT_C"], "every missing level was created");
    binC = r.item_id;
    const again = await t.call("create_bin", { name: "IT_A/IT_B/IT_C" });
    t.eq(again.item_id, binC, "existing levels are reused");
    t.eq(again.created, false, "nothing created the second time");
    binA = (await t.call("create_bin", { name: "IT_A" })).item_id;
    const child = await t.call("create_bin", { name: "IT_B", bin_id: binA });
    t.eq(child.path, "IT_A/IT_B", "parent given by bin_id");
    binB = child.item_id;
    const dup = await t.call("create_bin", { name: "IT_C", bin_path: "IT_A/IT_B", reuse_existing: false });
    t.ok(dup.item_id !== binC && dup.created === true, "reuse_existing=false makes a second bin");
    const listed = await t.call("list_project_items", { bin_id: binB });
    t.eq(listed.items.filter((x) => x.name === "IT_C").length, 2, "both IT_C bins exist");
    await t.call("delete_project_item", { item_id: dup.item_id });
    await t.fails("create_bin", { name: "x", bin_id: "nope" }, "NOT_FOUND");
  });

  await t.tool("create_subclip", async () => {
    sub = await t.call("create_subclip", { item_id: t.items.video_a, name: "IT_sub_soft", start: 1, end: 3 });
    t.eq(sub.name, "IT_sub_soft", "name");
    t.eq(sub.kind, "clip", "a subclip is a clip");
    t.eq(sub.is_subclip, true, "recognised as a subclip");
    t.eq(sub.path, "IT_sub_soft", "created next to its source (project root)");
    t.ok(sub.media_path && sub.media_path.toLowerCase().endsWith("video_a.mp4"), "shares the source media");
    t.near(sub.start, 1, 0.05, "start read back");
    t.near(sub.end, 3, 0.05, "end read back");
    subHard = await t.call("create_subclip", { item_id: t.items.video_a, name: "IT_sub_hard", start: 1.5, end: 4, hard_boundaries: true, take_audio: false, bin_id: binC });
    t.eq(subHard.path, "IT_A/IT_B/IT_C/IT_sub_hard", "placed in the requested bin");
    t.near(subHard.start, 1.5, 0.05, "hard start");
    t.near(subHard.duration, 2.5, 0.05, "hard duration");
    await t.fails("create_subclip", { item_id: t.items.video_a, name: "bad", start: 3, end: 2 }, "BAD_ARGS");
    await t.fails("create_subclip", { item_id: t.items.video_a, name: "bad", start: 2, end: 60 }, "BAD_ARGS");
    await t.fails("create_subclip", { item_id: binA, name: "bad", start: 0, end: 1 }, "BAD_ARGS");
  });

  await t.tool("list_project_items", async () => {
    const rootList = await t.call("list_project_items");
    t.eq(rootList.bin.kind, "root", "defaults to the root");
    t.ok(fixtureIds.every((id) => ids(rootList.items).includes(id)), "imported items are listed");
    t.ok(ids(rootList.items).includes(binA) && !ids(rootList.items).includes(binB), "non-recursive lists direct children only");
    const a = rootList.items.find((x) => x.item_id === t.items.video_a);
    t.ok(a.kind === "clip" && a.path === "video_a.mp4" && /video_a\.mp4$/i.test(a.media_path) && a.offline === false, "entry shape");
    const s = rootList.items.find((x) => x.name === seq.name);
    t.eq(s && s.kind, "sequence", "a sequence is kind=sequence");
    const rec = await t.call("list_project_items", { recursive: true });
    const deep = rec.items.find((x) => x.item_id === subHard.item_id);
    t.ok(deep && deep.path === "IT_A/IT_B/IT_C/IT_sub_hard" && deep.depth === 3, "recursive listing has nested paths and depth");
    const bins = await t.call("list_project_items", { recursive: true, kind: "bin" });
    t.ok(bins.total >= 3 && bins.items.every((x) => x.kind === "bin"), "kind filter");
    const seqs = await t.call("list_project_items", { kind: "sequence" });
    t.ok(seqs.items.some((x) => x.name === seq.name) && seqs.items.every((x) => x.kind === "sequence"), "sequences only");
    const scoped = await t.call("list_project_items", { bin_path: "IT_A/IT_B" });
    t.eq(ids(scoped.items), [binC], "scoped to a bin");
    const limited = await t.call("list_project_items", { recursive: true, limit: 2 });
    t.ok(limited.returned === 2 && limited.truncated === true && limited.total === rec.total, "limit truncates but total is complete");
    await t.fails("list_project_items", { bin_id: t.items.video_a }, "BAD_ARGS");
  });

  await t.tool("get_project_item", async () => {
    const v = await t.call("get_project_item", { item_id: t.items.video_a });
    t.ok(v.kind === "clip" && v.category === "video" && v.extension === "mp4", "video clip facts");
    t.ok(v.is_subclip === false && v.is_sequence === false, "not a subclip, not a sequence");
    t.eq(v.parent.kind, "root", "parent is the root");
    t.ok(v.usage_count >= 2, "used by the test sequence (video + audio clip)");
    const st = await t.call("get_project_item", { item_name: "still.png" });
    t.ok(st.item_id === t.items.still && st.category === "image", "still by name");
    const sc = await t.call("get_project_item", { item_path: "IT_A/IT_B/IT_C/IT_sub_hard" });
    t.ok(sc.is_subclip === true && sc.depth === 3 && sc.parent.item_id === binC, "subclip by path, with parent bin");
    const sq = await t.call("get_project_item", { item_name: seq.name });
    t.ok(sq.kind === "sequence" && sq.is_sequence === true && sq.sequence_id === seq.sequence_id, "sequence item maps to its sequence_id");
    const b = await t.call("get_project_item", { item_id: binB });
    t.ok(b.kind === "bin" && b.children === 1 && b.items[0].item_id === binC, "bin lists its children");
    await t.fails("get_project_item", { item_id: "nope" }, "NOT_FOUND");
  });

  await t.tool("find_project_items", async () => {
    const byName = await t.call("find_project_items", { name_contains: "VIDEO_", kind: "clip" });
    t.ok(["video_a", "video_b", "video_c"].every((k) => ids(byName.items).includes(t.items[k])), "name_contains is case-insensitive by default");
    t.ok(byName.items.every((x) => /video_/i.test(x.name) && x.kind === "clip"), "only matching clips");
    const cs = await t.call("find_project_items", { name_contains: "VIDEO_", case_sensitive: true });
    t.ok(!cs.items.some((x) => fixtureIds.includes(x.item_id)), "case_sensitive leaves the lower-case names out");
    // Other specs may have imported the same files again, so these check membership, not equality.
    const re = await t.call("find_project_items", { name_regex: "^still(_b)?\\.png$" });
    t.ok(ids(re.items).includes(t.items.still) && ids(re.items).includes(t.items.still_b), "regular expression finds both stills");
    t.ok(re.items.every((x) => /^still(_b)?\.png$/.test(x.name)), "and nothing that does not match");
    const byPath = await t.call("find_project_items", { media_path_contains: "media/video_c" });
    t.ok(ids(byPath.items).includes(t.items.video_c), "media path substring, either slash direction");
    t.ok(byPath.items.every((x) => /video_c\.mp4$/i.test(x.media_path)), "only items of that file");
    const scoped = await t.call("find_project_items", { name_contains: "IT_sub", bin_id: binA });
    t.eq(ids(scoped.items), [subHard.item_id], "scoped to a bin subtree");
    const off = await t.call("find_project_items", { offline_only: true, name_contains: "video_" });
    t.ok(!off.items.some((x) => fixtureIds.includes(x.item_id)), "the imported fixtures are online");
    await t.fails("find_project_items", {}, "BAD_ARGS");
    await t.fails("find_project_items", { name_regex: "(" }, "BAD_ARGS");
  });

  await t.tool("get_bin_tree", async () => {
    const r = await t.call("get_bin_tree");
    t.eq(r.tree.kind, "root", "starts at the root");
    const a = r.tree.contents.find((n) => n.item_id === binA);
    const b = a && a.contents.find((n) => n.item_id === binB);
    const c = b && b.contents.find((n) => n.item_id === binC);
    t.ok(c && c.path === "IT_A/IT_B/IT_C", "nested bins");
    t.ok(c.contents.some((n) => n.item_id === subHard.item_id), "items are nested in their bin");
    t.ok(r.tree.contents.some((n) => n.item_id === t.items.video_a), "root items included");
    const shallow = await t.call("get_bin_tree", { max_depth: 0, include_items: false });
    const a0 = shallow.tree.contents.find((n) => n.item_id === binA);
    t.ok(a0 && a0.truncated === true && a0.contents === undefined, "max_depth stops expansion and marks it");
    t.ok(shallow.tree.contents.every((n) => n.kind === "bin"), "include_items=false gives bins only");
    const sub2 = await t.call("get_bin_tree", { bin_id: binB });
    t.ok(sub2.tree.item_id === binB && sub2.total_bins === 1 && sub2.total_items === 1, "subtree with totals");
  });

  await t.tool("get_item_path", async () => {
    const r = await t.call("get_item_path", { item_id: subHard.item_id });
    t.eq(r.path, "IT_A/IT_B/IT_C/IT_sub_hard", "path");
    t.eq(r.depth, 3, "depth");
    t.eq(r.parent.item_id, binC, "parent bin");
    t.eq(r.ancestors.map((x) => x.item_id), [binA, binB, binC], "ancestor chain from the root down");
    const top = await t.call("get_item_path", { item_id: t.items.music });
    t.ok(top.path === "music.wav" && top.in_root === true && top.ancestors.length === 0 && top.parent.kind === "root", "root item");
  });

  await t.tool("rename_project_item", async () => {
    const r = await t.call("rename_project_item", { item_id: sub.item_id, new_name: "IT_sub_renamed" });
    t.ok(r.name === "IT_sub_renamed" && r.old_name === "IT_sub_soft" && r.renamed === true, "clip renamed");
    t.eq((await t.call("get_project_item", { item_id: sub.item_id })).name, "IT_sub_renamed", "read back");
    const b = await t.call("rename_project_item", { item_id: binC, new_name: "IT_C2" });
    t.eq(b.path, "IT_A/IT_B/IT_C2", "bin renamed, path follows");
    t.eq((await t.call("get_item_path", { item_id: subHard.item_id })).path, "IT_A/IT_B/IT_C2/IT_sub_hard", "children follow the renamed bin");
    const s2 = await t.sequence("rename", ["still"]);
    const sr = await t.call("rename_project_item", { item_name: s2.name, new_name: "IT_seq_renamed" });
    t.eq(sr.kind, "sequence", "sequence item");
    const seqName = await js(`return $._pmcp.seq({sequence_id: ${JSON.stringify(s2.sequence_id)}}).name;`);
    t.eq(seqName, "IT_seq_renamed", "renaming the item renames the sequence");
    const same = await t.call("rename_project_item", { item_id: binC, new_name: "IT_C2" });
    t.eq(same.renamed, false, "same name is a no-op");
    await t.call("rename_project_item", { item_id: binC, new_name: "IT_C" });
    await t.fails("rename_project_item", { item_id: "nope", new_name: "x" }, "NOT_FOUND");
  });

  await t.tool("move_project_items", async () => {
    const extra = await t.call("create_bin", { name: "IT_MOVE_ME" });
    const r = await t.call("move_project_items", { item_ids: [sub.item_id, extra.item_id], bin_id: binB });
    t.eq(r.target.item_id, binB, "target");
    t.ok(r.moved.length === 2 && r.moved.every((m) => m.moved && m.in_target), "both moved");
    t.eq(r.moved[0].old_path, "IT_sub_renamed", "old path reported");
    t.eq(r.moved[0].path, "IT_A/IT_B/IT_sub_renamed", "new path reported");
    const inB = ids((await t.call("list_project_items", { bin_id: binB })).items);
    t.ok(inB.includes(sub.item_id) && inB.includes(extra.item_id), "read back from the target bin");
    const again = await t.call("move_project_items", { item_ids: [sub.item_id], bin_id: binB });
    t.eq(again.moved[0].moved, false, "already there");
    await t.fails("move_project_items", { item_ids: [binA], bin_id: binC }, "BAD_ARGS");
    await t.fails("move_project_items", { item_ids: [sub.item_id, "nope"] }, "NOT_FOUND");
    const back = await t.call("move_project_items", { item_ids: [sub.item_id] });
    t.ok(back.target.kind === "root" && back.moved[0].path === "IT_sub_renamed", "no bin argument moves to the root");
    await t.call("delete_project_item", { item_id: extra.item_id });
  });

  await t.tool("select_project_items", async () => {
    const r = await t.call("select_project_items", { item_ids: [t.items.video_a, t.items.still] });
    t.eq(ids(r.items).sort(), [t.items.video_a, t.items.still].sort(), "selection read back");
    const nested = await t.call("select_project_items", { item_ids: [subHard.item_id] });
    t.eq(ids(nested.items), [subHard.item_id], "selection is replaced, nested items work");
    await t.fails("select_project_items", { item_ids: ["nope"] }, "NOT_FOUND");
  });

  await t.tool("get_selected_project_items", async () => {
    await t.call("select_project_items", { item_ids: [t.items.music, t.items.video_b] });
    const r = await t.call("get_selected_project_items");
    t.eq(r.selected, 2, "two selected");
    t.eq(ids(r.items).sort(), [t.items.music, t.items.video_b].sort(), "the selected items");
    t.ok(r.items.every((x) => x.kind === "clip" && x.path), "standard entry shape");
    await t.call("select_project_items", { item_ids: [] });
    t.eq((await t.call("get_selected_project_items")).selected, 0, "cleared");
  });

  await t.tool("find_items_by_media_path", async () => {
    const r = await t.call("find_items_by_media_path", { media_path: t.media.video_a });
    t.ok(ids(r.items).includes(t.items.video_a), "finds the imported clip");
    t.ok(!ids(r.items).includes(sub.item_id) && !ids(r.items).includes(subHard.item_id), "subclips are left out by default");
    t.ok(r.items.every((x) => /video_a\.mp4$/i.test(x.media_path)), "only items of that file");
    const fwd = await t.call("find_items_by_media_path", { media_path: t.media.video_a.replace(/\\/g, "/") });
    t.eq(ids(fwd.items), ids(r.items), "forward slashes give the same result");
    const withSubs = await t.call("find_items_by_media_path", { media_path: t.media.video_a, include_subclips: true });
    t.ok([t.items.video_a, sub.item_id, subHard.item_id].every((id) => ids(withSubs.items).includes(id)), "subclips on request");
    t.eq(withSubs.items.find((x) => x.item_id === sub.item_id).is_subclip, true, "subclips are flagged");
    const partial = await t.call("find_items_by_media_path", { media_path: "video_a" });
    t.eq(partial.total, 0, "exact path only");
  });

  await t.tool("get_item_usage", async () => {
    const r = await t.call("get_item_usage", { item_id: t.items.video_a });
    const mine = r.sequences.find((s) => s.sequence_id === seq.sequence_id);
    t.ok(mine, "the test sequence is listed");
    t.eq(mine.clip_count, 2, "one video and one audio clip");
    t.eq(mine.clips.map((c) => c.clip_id).sort(), [seq.video[0][0].clip_id, seq.audio[0][0].clip_id].sort(), "clip ids match the timeline");
    t.ok(r.used === true && r.usage_count >= 2, "usage count");
    const unused = await t.call("get_item_usage", { item_id: sub.item_id });
    t.ok(unused.used === false && unused.usage_count === 0 && unused.sequences.length === 0, "unused subclip");
  });

  await t.tool("list_unused_items", async () => {
    const r = await t.call("list_unused_items");
    t.ok(ids(r.items).includes(sub.item_id) && ids(r.items).includes(subHard.item_id), "unused subclips are listed");
    t.ok(!ids(r.items).includes(t.items.video_a) && !ids(r.items).includes(t.items.video_b), "used clips are not");
    t.ok(r.items.every((x) => x.kind !== "bin" && x.kind !== "sequence"), "no bins, no sequences by default");
    const withSeq = await t.call("list_unused_items", { include_sequences: true });
    t.ok(withSeq.items.some((x) => x.item_id === seq.item_id), "un-nested sequences on request");
    const scoped = await t.call("list_unused_items", { bin_id: binA });
    t.eq(ids(scoped.items), [subHard.item_id], "scoped to a bin");
  });

  await t.tool("create_bars_and_tone", async () => {
    const before = await allIds();
    const r = await t.call("create_bars_and_tone", { name: "IT_bars" });
    t.ok(r.item_id && !before.includes(r.item_id), "a new project item");
    t.eq(r.name, "IT_bars", "named as asked");
    t.eq(r.kind, "clip", "kind");
    t.eq(r.path, "IT_bars", "in the project root by default");
    t.ok(r.width > 0 && r.height > 0 && r.fps > 0 && r.duration > 0, "reports the format Premiere used");
    t.ok(/Hz/.test(r.audio || ""), "it has audio (the tone)");
    const back = await t.call("get_project_item", { item_id: r.item_id });
    t.ok(back.name === "IT_bars" && back.category === "generated" && back.media_path === null, "read back: a generated item without a media file");
    t.eq((await allIds()).length, before.length + 1, "exactly one item was added");
    const inBin = await t.call("create_bars_and_tone", { bin_id: binA });
    t.eq(inBin.path, "IT_A/Bars and Tone", "default name, placed in the requested bin");
    await t.fails("create_bars_and_tone", { bin_id: "nope" }, "NOT_FOUND");
  });

  // ---- disposable imports for the offline / duplicate checks --------------------------
  const copyPath = t.out("it_dup_still.png");
  fs.copyFileSync(t.media.still, copyPath);
  const dupBin = await t.call("create_bin", { name: "IT_DUP" });
  const imported = await js(
    `var P = $._pmcp; var b = P.item({item_id: ${JSON.stringify(dupBin.item_id)}}); var f = ${JSON.stringify(copyPath.replace(/\\/g, "/"))};` +
      `app.project.importFiles([f], true, b, false); app.project.importFiles([f], true, b, false);` +
      `var o = []; for (var i = 0; i < b.children.numItems; i++) { o.push(String(b.children[i].nodeId)); } return o;`,
  );

  await t.tool("find_duplicate_items", async () => {
    t.eq(imported.length, 2, "setup: the same file was imported twice");
    const r = await t.call("find_duplicate_items");
    const g = r.duplicates.find((x) => /it_dup_still\.png$/i.test(x.media_path));
    t.ok(g, "the file imported twice is reported");
    t.eq(ids(g.items).sort(), [...imported].sort(), "both items of the group");
    t.eq(g.count, 2, "count");
    t.ok(!r.duplicates.some((x) => ids(x.items).includes(sub.item_id) || ids(x.items).includes(subHard.item_id)), "subclips are not duplicates of their source");
    const withSubs = await t.call("find_duplicate_items", { include_subclips: true });
    const va = withSubs.duplicates.find((x) => /video_a\.mp4$/i.test(x.media_path));
    t.ok(va && ids(va.items).includes(sub.item_id) && ids(va.items).includes(t.items.video_a), "include_subclips groups subclips with their source");
  });

  await t.tool("list_offline_items", async () => {
    const before = await t.call("list_offline_items");
    t.ok(!ids(before.items).includes(imported[0]), "online at first");
    const off = await js(`var it = $._pmcp.item({item_id: ${JSON.stringify(imported[0])}}); it.setOffline(); return it.isOffline();`);
    t.eq(off, true, "setup: item set offline");
    const r = await t.call("list_offline_items");
    t.ok(ids(r.items).includes(imported[0]) && !ids(r.items).includes(imported[1]), "only the offline item is listed");
    t.eq(r.total, before.total + 1, "total grew by one");
    const entry = r.items.find((x) => x.item_id === imported[0]);
    t.ok(entry.offline === true && /it_dup_still\.png$/i.test(entry.media_path), "entry keeps the last known media path");
    const scoped = await t.call("list_offline_items", { bin_id: binA });
    t.eq(scoped.total, 0, "scoped to another bin");
    const found = await t.call("find_project_items", { offline_only: true, bin_id: dupBin.item_id });
    t.eq(ids(found.items), [imported[0]], "find_project_items offline_only agrees");
  });

  await t.tool("count_project_items", async () => {
    const r = await t.call("count_project_items");
    const listed = await t.call("list_project_items", { recursive: true, limit: 5000 });
    t.eq(r.total, listed.total, "total equals the recursive listing");
    t.eq(r.by_kind.bin, listed.items.filter((x) => x.kind === "bin").length, "bins");
    t.eq(r.by_kind.sequence, listed.items.filter((x) => x.kind === "sequence").length, "sequences");
    t.eq(r.by_kind.bin + r.by_kind.clip + r.by_kind.sequence + r.by_kind.file, r.total, "kinds add up");
    t.ok(r.by_extension.mp4 >= 5 && r.by_extension.wav >= 2 && r.by_extension.png >= 4, "by extension");
    t.ok(r.by_category.video >= 5 && r.by_category.audio >= 2 && r.by_category.image >= 4 && r.by_category.generated >= 2, "by category");
    t.ok(r.subclips >= 2, "subclips counted");
    t.eq(r.offline, (await t.call("list_offline_items")).total, "offline count agrees with list_offline_items");
    t.ok(r.offline >= 1, "the offline item is counted");
    const scoped = await t.call("count_project_items", { bin_id: dupBin.item_id });
    t.ok(scoped.total === 2 && scoped.by_extension.png === 2 && scoped.offline === 1, "scoped to a bin");
  });

  await t.tool("create_smart_bin", async () => {
    const before = await t.call("count_project_items");
    const r = await t.call("create_smart_bin", { name: "IT_SEARCH", query: "video_b" });
    t.ok(r.kind === "bin" && r.smart_bin === true && r.name === "IT_SEARCH", "a search bin");
    const back = await t.call("get_project_item", { item_id: r.item_id });
    t.ok(back.smart_bin === true && back.items.some((x) => x.item_id === t.items.video_b), "it shows the matching item");
    t.eq(back.items.find((x) => x.item_id === t.items.video_b).path, "video_b.mp4", "matches keep their real path");
    // A search bin must not make items appear twice anywhere else.
    const after = await t.call("count_project_items");
    t.eq(after.total, before.total + 1, "only the search bin itself was added to the tree");
    t.eq(after.search_bins, before.search_bins + 1, "counted as a search bin");
    t.eq((await t.call("get_item_path", { item_id: t.items.video_b })).path, "video_b.mp4", "the real path of a matched item is unchanged");
    const hits = ids((await t.call("find_items_by_media_path", { media_path: t.media.video_b })).items);
    t.ok(hits.includes(t.items.video_b) && new Set(hits).size === hits.length, "an item shown by a search bin is not returned twice");
    await t.fails("create_bin", { name: "inside", bin_id: r.item_id }, "BAD_ARGS");
    await t.fails("move_project_items", { item_ids: [sub.item_id], bin_id: r.item_id }, "BAD_ARGS");
    const none = await t.call("create_smart_bin", { name: "IT_SEARCH_NONE", query: "zzz_nothing_matches_qq" });
    const noneBack = await t.call("get_project_item", { item_id: none.item_id });
    t.ok(noneBack.smart_bin === true && noneBack.children === 0, "a search bin without matches is still recognised");
    const dry = await t.call("delete_empty_bins", { dry_run: true });
    t.ok(!dry.empty_bins.some((x) => x.item_id === none.item_id || x.item_id === r.item_id), "delete_empty_bins leaves search bins alone");
    await t.call("delete_project_item", { item_id: none.item_id });
    const del = await t.call("delete_project_item", { item_id: r.item_id });
    t.eq(del.deleted, true, "a search bin is deleted without delete_contents");
    await fixturesIntact("deleting a search bin does not delete the items it showed");
  });

  await t.tool("organize_items_by_type", async () => {
    const org = await t.call("create_bin", { name: "IT_ORG" });
    const s3 = await t.sequence("organize", ["still_b"]);
    const vid = await t.call("create_subclip", { item_id: t.items.video_b, name: "IT_org_video", start: 0, end: 1, bin_id: org.item_id });
    const aud = await t.call("create_subclip", { item_id: t.items.music, name: "IT_org_audio", start: 0, end: 1, bin_id: org.item_id });
    const matte = await t.call("create_bars_and_tone", { name: "IT_org_bars", bin_id: org.item_id });
    await t.call("move_project_items", { item_ids: [imported[1], s3.item_id], bin_id: org.item_id });
    const keep = await t.call("create_bin", { name: "IT_KEEP", bin_id: org.item_id });

    const plan = await t.call("organize_items_by_type", { bin_id: org.item_id, dry_run: true });
    t.ok(plan.dry_run === true && plan.moved === 0 && plan.planned === 4, "dry run plans four moves");
    t.eq(plan.counts, { video: 1, audio: 1, image: 1, sequence: 1 }, "one item per type");
    t.eq(plan.moves.find((m) => m.item_id === vid.item_id).to_path, "IT_ORG/Video/IT_org_video", "planned target path");
    t.ok(plan.skipped.some((x) => x.item_id === matte.item_id), "generated item is skipped");
    const untouched = await t.call("list_project_items", { bin_id: org.item_id });
    t.eq(untouched.total, 6, "dry run changed nothing");

    const r = await t.call("organize_items_by_type", { bin_id: org.item_id, image_bin: "Stills" });
    t.ok(r.moved === 4 && r.created_bins.length === 4, "four moves, four new bins");
    const where = async (id) => (await t.call("get_item_path", { item_id: id })).path;
    t.eq(await where(vid.item_id), "IT_ORG/Video/IT_org_video", "video");
    t.eq(await where(aud.item_id), "IT_ORG/Audio/IT_org_audio", "audio");
    t.eq(await where(imported[1]), "IT_ORG/Stills/it_dup_still.png", "image, custom bin name");
    t.eq(await where(s3.item_id), `IT_ORG/Sequences/${s3.name}`, "sequence");
    t.eq(await where(matte.item_id), "IT_ORG/IT_org_bars", "generated item stays");
    t.eq(await where(keep.item_id), "IT_ORG/IT_KEEP", "existing sub-bins stay");
    const again = await t.call("organize_items_by_type", { bin_id: org.item_id, image_bin: "Stills" });
    t.eq(again.moved, 0, "second run has nothing left to move");
    await fixturesIntact();
  });

  await t.tool("delete_project_item", async () => {
    const before = await allIds();
    const victim = await t.call("create_subclip", { item_id: t.items.video_c, name: "IT_victim", start: 0, end: 1 });
    const r = await t.call("delete_project_item", { item_id: victim.item_id });
    t.ok(r.deleted === true && r.name === "IT_victim", "deleted");
    t.eq((await allIds()).sort(), [...before].sort(), "exactly that item is gone, nothing else");
    await t.fails("get_project_item", { item_id: victim.item_id }, "NOT_FOUND");

    // Guards: a bin with contents, and an item that a timeline uses.
    await t.fails("delete_project_item", { item_id: binA }, "BAD_ARGS");
    const used = await t.call("create_subclip", { item_id: t.items.video_c, name: "IT_used", start: 0, end: 2 });
    const s4 = await t.sequence("delete", ["video_c"]);
    const placed = await js(
      `var P = $._pmcp; var s = P.seq({sequence_id: ${JSON.stringify(s4.sequence_id)}}); s.videoTracks[0].overwriteClip(P.item({item_id: ${JSON.stringify(used.item_id)}}), 8); return s.videoTracks[0].clips.numItems;`,
    );
    t.eq(placed, 2, "setup: the subclip is on the timeline");
    await t.fails("delete_project_item", { item_id: used.item_id }, "BAD_ARGS");
    const forced = await t.call("delete_project_item", { item_id: used.item_id, allow_used: true });
    t.ok(forced.deleted === true && forced.usage_count >= 1, "allow_used deletes it");
    const left = await js(`return $._pmcp.seq({sequence_id: ${JSON.stringify(s4.sequence_id)}}).videoTracks[0].clips.numItems;`);
    t.eq(left, 1, "its timeline clip went with it, the other clip stayed");

    // A sequence, and a bin with its contents.
    const nSeq = await js("return app.project.sequences.numSequences;");
    const sd = await t.call("delete_project_item", { item_id: s4.item_id });
    t.eq(sd.kind, "sequence", "sequence item");
    t.eq(await js("return app.project.sequences.numSequences;"), nSeq - 1, "the sequence is gone");
    const full = await t.call("create_bin", { name: "IT_FULL/inner" });
    const fullTop = (await t.call("get_item_path", { item_id: full.item_id })).parent.item_id;
    const inner = await t.call("create_subclip", { item_id: t.items.video_c, name: "IT_inner", start: 0, end: 1, bin_id: full.item_id });
    const fd = await t.call("delete_project_item", { item_id: fullTop, delete_contents: true });
    t.eq(fd.deleted, true, "bin deleted with its contents");
    const now = await allIds();
    t.ok(!now.includes(fullTop) && !now.includes(full.item_id) && !now.includes(inner.item_id), "contents are gone too");
    await fixturesIntact();
    await t.fails("delete_project_item", { item_id: "nope" }, "NOT_FOUND");
  });

  await t.tool("delete_project_items", async () => {
    const before = await allIds();
    const a = await t.call("create_subclip", { item_id: t.items.video_c, name: "IT_del_a", start: 0, end: 1 });
    const b = await t.call("create_subclip", { item_id: t.items.audio_gaps, name: "IT_del_b", start: 0, end: 1, bin_id: binA });
    const g = await t.call("create_bars_and_tone", { name: "IT_del_gen" });
    const emptyBin = await t.call("create_bin", { name: "IT_DEL_BIN" });
    const s5 = await t.sequence("delete_many", ["still"]);
    const doomed = [a.item_id, b.item_id, g.item_id, emptyBin.item_id, s5.item_id];
    // Nothing is deleted when one id is wrong.
    await t.fails("delete_project_items", { item_ids: [...doomed, "nope"] }, "NOT_FOUND");
    t.eq((await allIds()).length, before.length + doomed.length, "a failed request deletes nothing");
    const r = await t.call("delete_project_items", { item_ids: doomed });
    t.eq(r.deleted, 5, "five deleted");
    t.ok(r.items.every((x) => x.deleted === true), "each reported as deleted");
    t.eq((await allIds()).sort(), [...before].sort(), "exactly those five are gone, nothing else");
    t.ok(!(await allIds()).some((id) => doomed.includes(id)), "read back: none of them is left");
    const root = await t.call("list_project_items");
    t.ok(!root.items.some((x) => x.name === "__pmcp_delete_tmp__"), "the temporary bin is gone");
    await fixturesIntact();
  });

  await t.tool("delete_empty_bins", async () => {
    const top = await t.call("create_bin", { name: "IT_EMPTY/x/y" });
    await t.call("create_bin", { name: "IT_EMPTY/z" });
    const scope = { bin_path: "IT_EMPTY" };
    const dry = await t.call("delete_empty_bins", { ...scope, dry_run: true });
    t.eq(dry.empty_bins.map((x) => x.path).sort(), ["IT_EMPTY/x", "IT_EMPTY/x/y", "IT_EMPTY/z"], "dry run lists nested empty bins");
    t.eq(dry.deleted, 0, "dry run deletes nothing");
    t.eq((await t.call("get_item_path", { item_id: top.item_id })).path, "IT_EMPTY/x/y", "still there after the dry run");
    const whole = await t.call("delete_empty_bins", { dry_run: true });
    t.ok(whole.empty_bins.some((x) => x.path === "IT_EMPTY") && !whole.empty_bins.some((x) => x.path === "IT_A"), "project-wide: the all-empty tree counts, bins with items do not");
    const r = await t.call("delete_empty_bins", scope);
    t.eq(r.deleted, 3, "three bins deleted");
    t.eq((await t.call("list_project_items", scope)).total, 0, "the start bin is kept but now empty");
    await t.call("delete_project_item", { item_name: "IT_EMPTY" });
    await fixturesIntact();
  });

  // Leave the Project panel as tidy as it was found.
  const leftovers = (await t.call("list_project_items")).items.filter((x) => /^IT_/.test(x.name)).map((x) => x.item_id);
  if (leftovers.length) await t.host("delete_project_items", { item_ids: leftovers, delete_contents: true, allow_used: true });
}
