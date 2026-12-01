// Live spec for group "markers": markers on a sequence's timeline.
import fs from "node:fs";

// The standard marker set most blocks start from (times in seconds, in time order).
const STD = [
  { time: 1, name: "Intro", comment: "opening shot", type: "chapter" },
  { time: 3, name: "Fix audio", comment: "TODO hum", color: "yellow" },
  { time: 5, name: "Scene 2", comment: "second scene", type: "chapter", duration: 2 },
  { time: 8, name: "Site", type: "web_link", url: "https://example.com/", frame_target: "_blank" },
  { time: 10, name: "todo end", type: "segmentation" },
];

export default async function (t) {
  const seq = await t.sequence("main"); // 12 s: video_a 0-6, video_b 6-12
  const dst = await t.sequence("target"); // created last, so this one is the active sequence
  const S = { sequence_id: seq.sequence_id };
  const D = { sequence_id: dst.sequence_id };

  // ---- independent read-back straight from the Premiere DOM (not through this group's code) ----
  const script = (body) => t.host("execute_extendscript", { script: body, as_function: true }).then((r) => r.result);
  const raw = (id) =>
    script(
      `var s = $._pmcp.seq({ sequence_id: ${JSON.stringify(id)} }); var mk = s.markers; var out = []; var m = mk.getFirstMarker(); var n = 0;
       while (m && n < 5000) { out.push({ id: m.guid, name: m.name, comments: m.comments, start: m.start.seconds, end: m.end.seconds, type: m.type, color: m.getColorByIndex() }); m = mk.getNextMarker(m); n++; }
       return out;`,
    );
  const playhead = (id) => script(`return $._pmcp.seq({ sequence_id: ${JSON.stringify(id)} }).getPlayerPosition().seconds;`);
  const setPlayhead = (id, sec) => script(`var s = $._pmcp.seq({ sequence_id: ${JSON.stringify(id)} }); s.setPlayerPosition($._pmcp.secToTicks(${sec})); return s.getPlayerPosition().seconds;`);
  const activeId = () => script("return String(app.project.activeSequence.sequenceID);");

  /** Replace every marker of a sequence with the given set; returns the new markers in time order. */
  const setup = async (ref, specs) => {
    await t.call("delete_all_markers", ref);
    if (!specs.length) return [];
    return (await t.call("add_markers", { ...ref, markers: specs })).markers;
  };
  const names = (markers) => markers.map((m) => m.name);
  const times = (markers) => markers.map((m) => m.time);

  await t.tool("list_marker_colors", async () => {
    const r = await t.call("list_marker_colors");
    t.eq(r.colors.map((c) => c.color), ["green", "red", "purple", "orange", "yellow", "white", "blue", "cyan"], "palette");
    t.eq(r.colors.map((c) => c.color_index), [0, 1, 2, 3, 4, 5, 6, 7], "indices");
    t.eq(r.types, ["comment", "chapter", "segmentation", "web_link"], "types");
    // The defaults it reports must be what Premiere really does.
    await t.call("delete_all_markers", S);
    for (const type of r.types) {
      const m = await t.call("add_marker", { ...S, time: 1, type, url: "https://example.com/" });
      t.eq(m.color, r.default_color_of_type[type], `default colour of ${type}`);
    }
    // Every colour name maps to the index it claims.
    for (const c of r.colors) {
      const m = await t.call("add_marker", { ...S, time: 2, color: c.color });
      t.eq(m.color_index, c.color_index, `colour ${c.color}`);
    }
  });

  await t.tool("add_marker", async () => {
    await t.call("delete_all_markers", S);
    const r = await t.call("add_marker", { ...S, time: 1.5, name: "A", comment: "first", duration: 0.5, color: "blue" });
    t.ok(r.marker_id, "returns an id");
    t.near(r.time, 1.5, 0.001, "time");
    t.near(r.end, 2, 0.001, "end");
    t.near(r.duration, 0.5, 0.001, "duration");
    t.eq([r.name, r.comment, r.type, r.color, r.color_index, r.index], ["A", "first", "comment", "blue", 6, 0], "fields");
    t.ok(/^00[:;]00[:;]01[:;]15$/.test(r.timecode), `timecode ${r.timecode}`);
    t.eq(r.sequence_id, seq.sequence_id, "sequence id");
    let dom = await raw(seq.sequence_id);
    t.eq(dom.length, 1, "one marker in the DOM");
    t.eq([dom[0].id, dom[0].name, dom[0].comments, dom[0].start, dom[0].end, dom[0].type, dom[0].color], [r.marker_id, "A", "first", 1.5, 2, "Comment", 6], "DOM state");

    const link = await t.call("add_marker", { ...S, time: 3, name: "L", type: "web_link", url: "https://example.com/page", frame_target: "_blank" });
    t.eq([link.type, link.url, link.frame_target, link.color], ["web_link", "https://example.com/page", "_blank", "orange"], "web link");
    const chap = await t.call("add_marker", { ...S, time: 4, type: "chapter", color: 7 });
    t.eq([chap.type, chap.color_index, chap.name, chap.duration], ["chapter", 7, "", 0], "type then colour");

    // No time: the playhead position is used.
    await setPlayhead(seq.sequence_id, 2.25);
    const atPlayhead = await t.call("add_marker", { ...S, name: "P" });
    t.near(atPlayhead.time, 2.25, 0.001, "added at the playhead");
    t.eq(atPlayhead.index, 1, "index in time order");

    const snapped = await t.call("add_marker", { ...S, time: 5.0101, snap_to_frame: true });
    t.near(snapped.time, 5, 0.0001, "snapped to the frame");
    const exact = await t.call("add_marker", { ...S, time: 7.0123 });
    t.near(exact.time, 7.0123, 0.0001, "off-frame time kept as given");

    dom = await raw(seq.sequence_id);
    t.eq(dom.length, 6, "six markers in the DOM");
    await t.fails("add_marker", { sequence_id: "nope", time: 1 }, "NOT_FOUND");
    await t.fails("add_marker", { ...S, time: 1, type: "web_link" }, "BAD_ARGS");
    await t.fails("add_marker", { ...S, time: -1 });
    await t.fails("add_marker", { ...S, time: 1, color: 8 });
    t.eq((await raw(seq.sequence_id)).length, 6, "failed calls added nothing");
  });

  await t.tool("add_markers", async () => {
    await t.call("delete_all_markers", S);
    const r = await t.call("add_markers", { ...S, markers: STD });
    t.eq(r.added, 5, "added");
    t.eq(r.total, 5, "total");
    t.eq(names(r.markers), ["Intro", "Fix audio", "Scene 2", "Site", "todo end"], "names in time order");
    t.eq(times(r.markers), [1, 3, 5, 8, 10], "times");
    t.eq(r.markers.map((m) => m.type), ["chapter", "comment", "chapter", "web_link", "segmentation"], "types");
    t.eq(r.markers.map((m) => m.color), ["red", "yellow", "red", "orange", "purple"], "colours");
    t.near(r.markers[2].duration, 2, 0.001, "duration");
    t.eq(r.markers[3].url, "https://example.com/", "url");
    t.ok(new Set(r.markers.map((m) => m.marker_id)).size === 5, "five distinct ids");
    const dom = await raw(seq.sequence_id);
    t.eq(dom.map((m) => [m.name, m.start, m.end, m.type, m.color]), [["Intro", 1, 1, "Chapter", 1], ["Fix audio", 3, 3, "Comment", 4], ["Scene 2", 5, 7, "Chapter", 1], ["Site", 8, 8, "WebLink", 3], ["todo end", 10, 10, "Segmentation", 2]], "DOM state");

    const off = await t.call("add_markers", { ...S, markers: [{ time: 1, name: "late" }], time_offset: 10.5 });
    t.near(off.markers[0].time, 11.5, 0.001, "time_offset");
    t.eq(off.total, 6, "total after the second call");

    // One bad entry: nothing at all is created.
    await t.fails("add_markers", { ...S, markers: [{ time: 2, name: "ok" }, { time: 3, type: "web_link" }] }, "BAD_ARGS");
    await t.fails("add_markers", { ...S, markers: [{ time: 2, name: "ok" }], time_offset: -5 }, "BAD_ARGS");
    await t.fails("add_markers", { ...S, markers: [] });
    t.eq((await raw(seq.sequence_id)).length, 6, "failed batches added nothing");
  });

  await t.tool("list_markers", async () => {
    const made = await setup(S, STD);
    const all = await t.call("list_markers", S);
    t.eq([all.total, all.matched, all.markers.length], [5, 5, 5], "counts");
    t.eq(all.markers.map((m) => m.marker_id), made.map((m) => m.marker_id), "same ids as add_markers returned");
    t.eq(all.markers.map((m) => m.index), [0, 1, 2, 3, 4], "indices");
    t.eq(all.fps, 30, "fps");
    t.near(all.sequence_duration, 12, 0.05, "sequence duration");
    t.eq(names((await t.call("list_markers", { ...S, type: "chapter" })).markers), ["Intro", "Scene 2"], "by type");
    t.eq(names((await t.call("list_markers", { ...S, color: "yellow" })).markers), ["Fix audio"], "by colour name");
    t.eq(names((await t.call("list_markers", { ...S, color: 1 })).markers), ["Intro", "Scene 2"], "by colour index");
    t.eq(names((await t.call("list_markers", { ...S, from_time: 3, to_time: 8 })).markers), ["Fix audio", "Scene 2", "Site"], "by time range (inclusive)");
    t.eq(names((await t.call("list_markers", { ...S, text: "todo" })).markers), ["Fix audio", "todo end"], "by text in name or comment");
    t.eq(names((await t.call("list_markers", { ...S, type: "chapter", from_time: 2 })).markers), ["Scene 2"], "filters combine");
    const page = await t.call("list_markers", { ...S, limit: 2, offset: 1 });
    t.eq([names(page.markers), page.matched], [["Fix audio", "Scene 2"], 5], "paging");
    t.eq((await t.call("list_markers", { ...S, text: "zzz" })).matched, 0, "no match");
    await t.fails("list_markers", { sequence_id: "nope" }, "NOT_FOUND");
  });

  await t.tool("get_marker", async () => {
    const made = await setup(S, STD);
    const byId = await t.call("get_marker", { ...S, marker_id: made[2].marker_id });
    t.eq([byId.name, byId.comment, byId.time, byId.end, byId.duration, byId.type, byId.index, byId.total], ["Scene 2", "second scene", 5, 7, 2, "chapter", 2, 5], "by id");
    const byIndex = await t.call("get_marker", { ...S, marker_index: 3 });
    t.eq([byIndex.marker_id, byIndex.url, byIndex.frame_target], [made[3].marker_id, "https://example.com/", "_blank"], "by index, web link fields");
    t.ok(byId.url === undefined, "no url on a non-link marker");
    await t.fails("get_marker", { ...S, marker_id: "nope" }, "NOT_FOUND");
    await t.fails("get_marker", { ...S, marker_index: 99 }, "NOT_FOUND");
    await t.fails("get_marker", S, "BAD_ARGS");
    // An id of another sequence is not found in this one.
    await t.fails("get_marker", { ...D, marker_id: made[0].marker_id }, "NOT_FOUND");
  });

  await t.tool("find_markers", async () => {
    await setup(S, STD);
    await setup(D, [{ time: 2, name: "elsewhere", comment: "a Todo in the other sequence" }]);
    const both = await t.call("find_markers", { ...S, query: "todo" });
    t.eq([both.matched, names(both.markers)], [2, ["Fix audio", "todo end"]], "name or comment, case-insensitive");
    t.eq(both.markers.map((m) => m.matched_in), [["comment"], ["name"]], "matched_in");
    t.eq(names((await t.call("find_markers", { ...S, query: "todo", search_in: "name" })).markers), ["todo end"], "name only");
    t.eq(names((await t.call("find_markers", { ...S, query: "TODO", case_sensitive: true })).markers), ["Fix audio"], "case sensitive");
    const everywhere = await t.call("find_markers", { query: "todo", all_sequences: true });
    // Other specs may leave sequences in the scratch project, so only count the hits in ours.
    const mine = everywhere.markers.filter((m) => m.sequence_id === seq.sequence_id || m.sequence_id === dst.sequence_id);
    t.eq(mine.length, 3, "all sequences");
    t.ok(everywhere.matched >= 3 && everywhere.sequences_searched >= 2, "searched several sequences");
    t.ok(mine.some((m) => m.sequence_id === dst.sequence_id && m.name === "elsewhere" && m.sequence_name === dst.name), "hit in the other sequence carries its sequence");
    const capped = await t.call("find_markers", { query: "todo", all_sequences: true, limit: 1 });
    t.eq([capped.matched, capped.markers.length, capped.truncated], [everywhere.matched, 1, true], "limit");
    t.eq((await t.call("find_markers", { ...S, query: "no such text" })).matched, 0, "nothing found");
    await t.fails("find_markers", { sequence_id: "nope", query: "x" }, "NOT_FOUND");
    await t.call("delete_all_markers", D);
  });

  await t.tool("count_markers", async () => {
    await setup(S, STD);
    const r = await t.call("count_markers", S);
    t.eq([r.total, r.matched, r.with_duration, r.first_time, r.last_time], [5, 5, 1, 1, 10], "totals");
    t.eq(r.by_type, { comment: 1, chapter: 2, segmentation: 1, web_link: 1 }, "by type");
    t.eq(r.by_color, { green: 0, red: 2, purple: 1, orange: 1, yellow: 1, white: 0, blue: 0, cyan: 0 }, "by colour");
    const f = await t.call("count_markers", { ...S, type: "chapter", from_time: 2 });
    t.eq([f.total, f.matched, f.by_type.chapter, f.first_time], [5, 1, 1, 5], "filtered");
    await t.call("delete_all_markers", S);
    const empty = await t.call("count_markers", S);
    t.eq([empty.total, empty.matched, empty.first_time], [0, 0, null], "empty sequence");
  });

  await t.tool("get_nearest_marker", async () => {
    const made = await setup(S, STD);
    const near = await t.call("get_nearest_marker", { ...S, time: 4.2 });
    t.eq([near.found, near.marker.name, near.inside_marker], [true, "Scene 2", false], "nearest");
    t.near(near.offset, 0.8, 0.001, "offset");
    const before = await t.call("get_nearest_marker", { ...S, time: 4.2, direction: "before" });
    t.eq(before.marker.name, "Fix audio", "before");
    t.near(before.offset, -1.2, 0.001, "negative offset");
    const inside = await t.call("get_nearest_marker", { ...S, time: 6, direction: "before" });
    t.eq([inside.marker.name, inside.inside_marker], ["Scene 2", true], "inside a span marker");
    t.eq((await t.call("get_nearest_marker", { ...S, time: 4.2, type: "segmentation" })).marker.name, "todo end", "with a filter");
    await setPlayhead(seq.sequence_id, 8.4);
    const atPlayhead = await t.call("get_nearest_marker", S);
    t.eq([atPlayhead.marker.marker_id, atPlayhead.time], [made[3].marker_id, 8.4], "defaults to the playhead");
    t.near(await playhead(seq.sequence_id), 8.4, 0.001, "the playhead did not move");
    const none = await t.call("get_nearest_marker", { ...S, time: 0.5, direction: "before" });
    t.eq([none.found, none.marker], [false, null], "none before the first marker");
  });

  await t.tool("update_marker", async () => {
    const made = await setup(S, STD);
    const id = made[1].marker_id; // "Fix audio", comment, yellow, 3 s
    const r = await t.call("update_marker", { ...S, marker_id: id, name: "Fixed", comment: "done", time: 3.5, duration: 1, color: "cyan" });
    t.eq(r.marker_id, id, "the id survives");
    t.eq(r.changed, ["name", "comment", "color", "time", "duration"], "changed");
    let dom = (await raw(seq.sequence_id)).find((m) => m.id === id);
    t.eq([dom.name, dom.comments, dom.start, dom.end, dom.type, dom.color], ["Fixed", "done", 3.5, 4.5, "Comment", 7], "DOM state after the update");

    // Moving a span marker keeps its duration; duration 0 makes it a point marker again.
    const moved = await t.call("update_marker", { ...S, marker_id: made[2].marker_id, time: 6 });
    t.eq([moved.time, moved.end, moved.duration, moved.name], [6, 8, 2, "Scene 2"], "move keeps the duration and the rest");
    const point = await t.call("update_marker", { ...S, marker_id: made[2].marker_id, duration: 0 });
    t.eq([point.time, point.end], [6, 6], "point marker");

    // Type change: the colour follows the type unless a colour is given or keep_color is set.
    const typed = await t.call("update_marker", { ...S, marker_id: id, type: "chapter" });
    t.eq([typed.type, typed.color], ["chapter", "red"], "type change takes the type's colour");
    const kept = await t.call("update_marker", { ...S, marker_id: id, type: "segmentation", keep_color: true });
    t.eq([kept.type, kept.color], ["segmentation", "red"], "keep_color");
    const both = await t.call("update_marker", { ...S, marker_id: id, type: "comment", color: "white" });
    t.eq([both.type, both.color], ["comment", "white"], "type and colour together");

    // Link fields of a web link: the colour is left alone because the type does not change.
    await t.call("set_marker_color", { ...S, marker_id: made[3].marker_id, color: "blue" });
    const link = await t.call("update_marker", { ...S, marker_id: made[3].marker_id, url: "https://example.org/new" });
    t.eq([link.type, link.url, link.frame_target, link.color], ["web_link", "https://example.org/new", "_blank", "blue"], "url of a web link");
    const byIndex = await t.call("update_marker", { ...S, marker_index: 0, name: "First" });
    t.eq([byIndex.marker_id, byIndex.name], [made[0].marker_id, "First"], "by index");

    await t.fails("update_marker", { ...S, marker_id: id }, "BAD_ARGS");
    await t.fails("update_marker", { ...S, marker_id: id, url: "https://example.com/" }, "BAD_ARGS");
    await t.fails("update_marker", { ...S, marker_id: id, type: "web_link" }, "BAD_ARGS");
    await t.fails("update_marker", { ...S, marker_id: "nope", name: "x" }, "NOT_FOUND");
    dom = (await raw(seq.sequence_id)).find((m) => m.id === id);
    t.eq([dom.name, dom.type, dom.color], ["Fixed", "Comment", 5], "failed calls changed nothing");
  });

  await t.tool("set_marker_color", async () => {
    const made = await setup(S, STD);
    const one = await t.call("set_marker_color", { ...S, marker_id: made[0].marker_id, color: "green" });
    t.eq([one.changed, one.color, one.color_index, one.markers[0].color], [1, "green", 0, "green"], "one marker");
    const many = await t.call("set_marker_color", { ...S, marker_ids: [made[1].marker_id, made[4].marker_id, made[2].marker_id], color: 6 });
    t.eq([many.changed, names(many.markers)], [3, ["Fix audio", "Scene 2", "todo end"]], "several markers");
    const dom = await raw(seq.sequence_id);
    t.eq(dom.map((m) => m.color), [0, 6, 6, 3, 6], "DOM colours");
    t.eq(dom.map((m) => m.type), ["Chapter", "Comment", "Chapter", "WebLink", "Segmentation"], "types untouched");
    const byIndex = await t.call("set_marker_color", { ...S, marker_index: 3, color: "white" });
    t.eq(byIndex.markers[0].name, "Site", "by index");
    await t.fails("set_marker_color", { ...S, marker_ids: [made[0].marker_id, "nope"], color: 2 }, "NOT_FOUND");
    await t.fails("set_marker_color", { ...S, color: 2 }, "BAD_ARGS");
    t.eq((await raw(seq.sequence_id))[0].color, 0, "a failed call changed nothing");
  });

  await t.tool("set_marker_type", async () => {
    const made = await setup(S, STD);
    const id = made[1].marker_id; // comment, yellow
    const chap = await t.call("set_marker_type", { ...S, marker_id: id, type: "chapter" });
    t.eq([chap.type, chap.previous_type, chap.color], ["chapter", "comment", "red"], "to chapter");
    await t.fails("set_marker_type", { ...S, marker_id: id, type: "web_link" }, "BAD_ARGS");
    const link = await t.call("set_marker_type", { ...S, marker_id: id, type: "web_link", url: "https://example.com/a?b=1&c=2", frame_target: "_top" });
    t.eq([link.type, link.url, link.frame_target, link.color, link.previous_type], ["web_link", "https://example.com/a?b=1&c=2", "_top", "orange", "chapter"], "to web link");
    const seg = await t.call("set_marker_type", { ...S, marker_id: id, type: "segmentation", keep_color: true });
    t.eq([seg.type, seg.color, seg.url], ["segmentation", "orange", undefined], "to segmentation, colour kept");
    const back = await t.call("set_marker_type", { ...S, marker_index: 1, type: "comment" });
    t.eq([back.marker_id, back.type, back.color], [id, "comment", "green"], "back to comment");
    const dom = (await raw(seq.sequence_id)).find((m) => m.id === id);
    t.eq([dom.type, dom.color, dom.name, dom.start], ["Comment", 0, "Fix audio", 3], "DOM state");
    // A web link keeps its address when only the frame target changes type-wise.
    const relink = await t.call("set_marker_type", { ...S, marker_id: made[3].marker_id, type: "web_link", frame_target: "_self" });
    t.eq([relink.url, relink.frame_target], ["https://example.com/", "_self"], "existing url kept");
    await t.fails("set_marker_type", { ...S, marker_id: "nope", type: "chapter" }, "NOT_FOUND");
  });

  await t.tool("shift_markers", async () => {
    const made = await setup(S, STD);
    const all = await t.call("shift_markers", { ...S, offset: 2 });
    t.eq([all.shifted, all.clamped_to_zero, times(all.markers)], [5, 0, [3, 5, 7, 10, 12]], "all markers later");
    t.eq(all.markers.map((m) => m.marker_id), made.map((m) => m.marker_id), "ids survive");
    let dom = await raw(seq.sequence_id);
    t.eq(dom.map((m) => [m.start, m.end]), [[3, 3], [5, 5], [7, 9], [10, 10], [12, 12]], "DOM times, duration kept");

    const chapters = await t.call("shift_markers", { ...S, offset: -2.5, type: "chapter" });
    t.eq([chapters.shifted, times(chapters.markers)], [2, [0.5, 4.5]], "only chapters, earlier");
    dom = await raw(seq.sequence_id);
    t.eq(dom.map((m) => [m.name, m.start]), [["Intro", 0.5], ["Scene 2", 4.5], ["Fix audio", 5], ["Site", 10], ["todo end", 12]], "order after the partial shift");

    const some = await t.call("shift_markers", { ...S, offset: 1, marker_ids: [made[3].marker_id] });
    t.eq([some.shifted, some.markers[0].name, some.markers[0].time], [1, "Site", 11], "by ids");

    // Before the start: fails without moving anything, or clamps on request.
    await t.fails("shift_markers", { ...S, offset: -1 }, "BAD_ARGS");
    t.eq((await raw(seq.sequence_id)).map((m) => m.start), [0.5, 4.5, 5, 11, 12], "the failed shift moved nothing");
    const clamped = await t.call("shift_markers", { ...S, offset: -1, clamp_to_zero: true });
    t.eq([clamped.shifted, clamped.clamped_to_zero], [5, 1], "clamped");
    t.eq((await raw(seq.sequence_id)).map((m) => m.start), [0, 3.5, 4, 10, 11], "clamped times");
    t.eq((await t.call("shift_markers", { ...S, offset: 3, text: "zzz" })).shifted, 0, "no match shifts nothing");
    await t.fails("shift_markers", { ...S, offset: 1, marker_ids: ["nope"] }, "NOT_FOUND");
  });

  await t.tool("copy_markers_to_sequence", async () => {
    await setup(S, STD);
    await setup(D, [{ time: 0.25, name: "already here" }]);
    const r = await t.call("copy_markers_to_sequence", { ...S, target_sequence_id: dst.sequence_id, time_offset: 1.5 });
    t.eq([r.copied, r.skipped_before_start, r.cleared_in_target, r.target_total], [5, 0, 0, 6], "counts");
    t.eq([r.source.sequence_id, r.target.sequence_id], [seq.sequence_id, dst.sequence_id], "source and target");
    let dom = await raw(dst.sequence_id);
    t.eq(
      dom.map((m) => [m.name, m.comments, m.start, m.end, m.type, m.color]),
      [["already here", "", 0.25, 0.25, "Comment", 0], ["Intro", "opening shot", 2.5, 2.5, "Chapter", 1], ["Fix audio", "TODO hum", 4.5, 4.5, "Comment", 4], ["Scene 2", "second scene", 6.5, 8.5, "Chapter", 1], ["Site", "", 9.5, 9.5, "WebLink", 3], ["todo end", "", 11.5, 11.5, "Segmentation", 2]],
      "copies in the target",
    );
    t.eq(r.markers.find((m) => m.name === "Site").url, "https://example.com/", "link copied");
    t.eq((await raw(seq.sequence_id)).map((m) => m.start), [1, 3, 5, 8, 10], "source untouched");

    // Filter + clear_target, addressed by name; markers that would land before 0 are skipped.
    const part = await t.call("copy_markers_to_sequence", { ...S, target_sequence_name: dst.name, type: "chapter", time_offset: -2, clear_target: true });
    t.eq([part.copied, part.skipped_before_start, part.cleared_in_target, part.target_total], [1, 1, 6, 1], "filtered copy");
    dom = await raw(dst.sequence_id);
    t.eq(dom.map((m) => [m.name, m.start, m.end]), [["Scene 2", 3, 5]], "target after clear_target");

    await t.fails("copy_markers_to_sequence", { ...S, target_sequence_id: seq.sequence_id }, "BAD_ARGS");
    await t.fails("copy_markers_to_sequence", S, "BAD_ARGS");
    await t.fails("copy_markers_to_sequence", { ...S, target_sequence_id: "nope" }, "NOT_FOUND");
    t.eq((await raw(dst.sequence_id)).length, 1, "failed calls copied nothing");
    await t.call("delete_all_markers", D);
  });

  await t.tool("delete_marker", async () => {
    const made = await setup(S, STD);
    const r = await t.call("delete_marker", { ...S, marker_id: made[1].marker_id });
    t.eq([r.deleted, r.remaining, r.marker.name, r.marker.time], [1, 4, "Fix audio", 3], "by id");
    let dom = await raw(seq.sequence_id);
    t.eq(dom.map((m) => m.name), ["Intro", "Scene 2", "Site", "todo end"], "gone from the DOM");
    const byIndex = await t.call("delete_marker", { ...S, marker_index: 0 });
    t.eq([byIndex.marker.marker_id, byIndex.remaining], [made[0].marker_id, 3], "by index");
    await t.fails("delete_marker", { ...S, marker_id: made[1].marker_id }, "NOT_FOUND");
    await t.fails("delete_marker", S, "BAD_ARGS");
    dom = await raw(seq.sequence_id);
    t.eq(dom.map((m) => m.name), ["Scene 2", "Site", "todo end"], "three left");
  });

  await t.tool("delete_markers", async () => {
    const made = await setup(S, STD);
    const byType = await t.call("delete_markers", { ...S, type: "chapter" });
    t.eq([byType.deleted, byType.remaining, byType.deleted_markers.map((m) => m.name)], [2, 3, ["Intro", "Scene 2"]], "by type");
    t.eq((await raw(seq.sequence_id)).map((m) => m.name), ["Fix audio", "Site", "todo end"], "DOM after the filter delete");
    const byIds = await t.call("delete_markers", { ...S, marker_ids: [made[4].marker_id, made[1].marker_id] });
    t.eq([byIds.deleted, byIds.remaining], [2, 1], "by ids");
    t.eq((await raw(seq.sequence_id)).map((m) => m.name), ["Site"], "DOM after the id delete");
    await setup(S, STD);
    const range = await t.call("delete_markers", { ...S, from_time: 4, to_time: 9, text: "s" });
    t.eq(range.deleted_markers.map((m) => m.name), ["Scene 2", "Site"], "time range and text combine");
    t.eq((await t.call("delete_markers", { ...S, text: "zzz" })).deleted, 0, "no match deletes nothing");
    await t.fails("delete_markers", S, "BAD_ARGS");
    await t.fails("delete_markers", { ...S, marker_ids: ["nope"] }, "NOT_FOUND");
    t.eq((await raw(seq.sequence_id)).length, 3, "three left");
  });

  await t.tool("delete_all_markers", async () => {
    await t.call("add_markers", { ...S, markers: STD });
    await t.call("add_markers", { ...D, markers: [{ time: 1, name: "keep me" }] });
    const before = (await raw(seq.sequence_id)).length;
    t.ok(before >= 5, "markers to delete");
    const r = await t.call("delete_all_markers", S);
    t.eq([r.deleted, r.remaining, r.deleted_markers.length], [before, 0, before], "all deleted");
    t.eq((await raw(seq.sequence_id)).length, 0, "DOM is empty");
    t.eq((await raw(dst.sequence_id)).map((m) => m.name), ["keep me"], "other sequences are untouched");
    t.eq((await t.call("delete_all_markers", S)).deleted, 0, "nothing left to delete");
    await t.fails("delete_all_markers", { sequence_id: "nope" }, "NOT_FOUND");
    await t.call("delete_all_markers", D);
  });

  await t.tool("go_to_marker", async () => {
    const made = await setup(S, STD);
    await setPlayhead(seq.sequence_id, 0);
    const r = await t.call("go_to_marker", { ...S, marker_id: made[2].marker_id });
    t.eq([r.moved, r.previous_playhead, r.playhead, r.marker.name], [true, 0, 5, "Scene 2"], "result");
    t.near(await playhead(seq.sequence_id), 5, 0.0001, "playhead in the DOM");
    t.eq(await activeId(), dst.sequence_id, "the active sequence did not change");
    const act = await t.call("go_to_marker", { ...S, marker_index: 4, activate: true });
    t.eq(act.playhead, 10, "by index");
    t.near(await playhead(seq.sequence_id), 10, 0.0001, "playhead in the DOM (2)");
    t.eq(await activeId(), seq.sequence_id, "activate=true opens the sequence");
    await t.fails("go_to_marker", { ...S, marker_id: "nope" }, "NOT_FOUND");
    t.near(await playhead(seq.sequence_id), 10, 0.0001, "a failed call does not move the playhead");
  });

  await t.tool("go_to_next_marker", async () => {
    await setup(S, STD);
    await setPlayhead(seq.sequence_id, 0);
    const a = await t.call("go_to_next_marker", S);
    t.eq([a.moved, a.marker.name, a.playhead], [true, "Intro", 1], "first marker");
    const b = await t.call("go_to_next_marker", S);
    t.eq([b.marker.name, b.previous_playhead, b.playhead], ["Fix audio", 1, 3], "a marker under the playhead is not 'next'");
    t.near(await playhead(seq.sequence_id), 3, 0.0001, "playhead in the DOM");
    const c = await t.call("go_to_next_marker", { ...S, type: "segmentation" });
    t.eq([c.marker.name, c.playhead], ["todo end", 10], "with a filter");
    const end = await t.call("go_to_next_marker", S);
    t.eq([end.moved, end.marker, end.playhead], [false, null, 10], "nothing after the last marker");
    t.near(await playhead(seq.sequence_id), 10, 0.0001, "playhead stays");
    const wrapped = await t.call("go_to_next_marker", { ...S, wrap: true });
    t.eq([wrapped.moved, wrapped.marker.name], [true, "Intro"], "wrap");
    await setPlayhead(seq.sequence_id, 3.4);
    t.eq((await t.call("go_to_next_marker", S)).marker.name, "Scene 2", "from between two markers");
    await t.fails("go_to_next_marker", { sequence_id: "nope" }, "NOT_FOUND");
  });

  await t.tool("go_to_previous_marker", async () => {
    await setup(S, STD);
    await setPlayhead(seq.sequence_id, 11);
    const a = await t.call("go_to_previous_marker", S);
    t.eq([a.moved, a.marker.name, a.playhead], [true, "todo end", 10], "last marker");
    const b = await t.call("go_to_previous_marker", S);
    t.eq([b.marker.name, b.previous_playhead, b.playhead], ["Site", 10, 8], "a marker under the playhead is not 'previous'");
    t.near(await playhead(seq.sequence_id), 8, 0.0001, "playhead in the DOM");
    const c = await t.call("go_to_previous_marker", { ...S, color: "red" });
    t.eq([c.marker.name, c.playhead], ["Scene 2", 5], "with a filter");
    await setPlayhead(seq.sequence_id, 1);
    const start = await t.call("go_to_previous_marker", S);
    t.eq([start.moved, start.marker, start.playhead], [false, null, 1], "nothing before the first marker");
    const wrapped = await t.call("go_to_previous_marker", { ...S, wrap: true });
    t.eq([wrapped.moved, wrapped.marker.name], [true, "todo end"], "wrap");
    await t.call("delete_all_markers", S);
    const empty = await t.call("go_to_previous_marker", S);
    t.eq([empty.moved, empty.playhead], [false, 10], "no markers at all");
  });

  await t.tool("add_markers_at_clip_starts", async () => {
    const cs = await t.sequence("clips", ["video_a", "video_b", "video_c"]); // V1: 0-6, 6-12, 12-16; A1: 0-6, 6-12
    const C = { sequence_id: cs.sequence_id };
    const clips = cs.video[0];
    t.eq(clips.length, 3, "three clips on V1");
    const r = await t.call("add_markers_at_clip_starts", { ...C, name_prefix: "Shot: ", span_clips: true, color: "purple", comment: "auto" });
    t.eq([r.clips, r.added, r.skipped_existing, r.track_type, r.track_index], [3, 3, 0, "video", 0], "counts");
    const dom = await raw(cs.sequence_id);
    t.eq(dom.map((m) => [m.name, m.comments, m.color]), clips.map((c) => ["Shot: " + c.name, "auto", 2]), "named after the clips");
    dom.forEach((m, i) => {
      t.near(m.start, clips[i].start, 0.001, `start of marker ${i}`);
      t.near(m.end, clips[i].end, 0.001, `end of marker ${i}`);
    });
    const again = await t.call("add_markers_at_clip_starts", { ...C, skip_existing: true });
    t.eq([again.added, again.skipped_existing], [0, 3], "skip_existing");
    const audio = await t.call("add_markers_at_clip_starts", { ...C, track_type: "audio", track_index: 0, type: "chapter" });
    t.eq(audio.added, cs.audio[0].length, "one marker per audio clip");
    t.eq(audio.markers.map((m) => [m.name, m.type, m.duration]), cs.audio[0].map((c) => [c.name, "chapter", 0]), "audio track, point markers");
    t.eq((await raw(cs.sequence_id)).length, 3 + cs.audio[0].length, "DOM total");
    await t.fails("add_markers_at_clip_starts", { ...C, track_index: 40 }, "NOT_FOUND");
    await t.fails("add_markers_at_clip_starts", { ...C, type: "web_link" }, "BAD_ARGS");
  });

  await t.tool("add_markers_at_interval", async () => {
    await t.call("delete_all_markers", S);
    const r = await t.call("add_markers_at_interval", { ...S, interval: 2 });
    t.near(r.end, 12, 0.05, "defaults to the sequence end");
    const expected = Math.floor(r.end / 2 + 1e-6) + 1;
    t.eq([r.added, r.start], [expected, 0], "count");
    let dom = await raw(seq.sequence_id);
    t.eq(dom.slice(0, 4).map((m) => [m.name, m.start]), [["Marker 1", 0], ["Marker 2", 2], ["Marker 3", 4], ["Marker 4", 6]], "grid and names");
    t.eq(dom.length, expected, "DOM count");

    const skip = await t.call("add_markers_at_interval", { ...S, interval: 1, start: 0, end: 4, skip_existing: true, name_prefix: "Half ", color: "cyan" });
    t.eq([skip.added, skip.skipped_existing, names(skip.markers)], [2, 3, ["Half 2", "Half 4"]], "skip_existing keeps the numbering");

    await t.call("delete_all_markers", S);
    const ranged = await t.call("add_markers_at_interval", { ...S, interval: 1.5, start: 1, end: 5, name_prefix: "Beat ", start_number: 10, type: "chapter", comment: "c" });
    t.eq(ranged.markers.map((m) => [m.name, m.time, m.type, m.comment]), [["Beat 10", 1, "chapter", "c"], ["Beat 11", 2.5, "chapter", "c"], ["Beat 12", 4, "chapter", "c"]], "range, prefix, numbering");

    await t.call("delete_all_markers", S);
    const snapped = await t.call("add_markers_at_interval", { ...S, interval: 0.35, end: 1, number_names: false, name_prefix: "x" });
    t.eq(names(snapped.markers), ["x", "x", "x"], "number_names=false");
    snapped.markers.forEach((m) => t.near(m.time * 30, Math.round(m.time * 30), 0.0001, `time ${m.time} is on a frame`));
    await t.call("delete_all_markers", S);
    const exact = await t.call("add_markers_at_interval", { ...S, interval: 0.35, end: 1, snap_to_frames: false });
    t.near(exact.markers[1].time, 0.35, 0.0001, "snap_to_frames=false keeps the exact time");

    await t.fails("add_markers_at_interval", { ...S, interval: 0.001 }, "BAD_ARGS");
    await t.fails("add_markers_at_interval", { ...S, interval: 1, start: 5, end: 2 }, "BAD_ARGS");
    t.eq((await raw(seq.sequence_id)).length, 3, "failed calls added nothing");
  });

  await t.tool("export_markers", async () => {
    await setup(S, STD);
    const csvFile = t.out("markers_export.csv");
    const csv = await t.call("export_markers", { ...S, file_path: csvFile });
    t.eq([csv.format, csv.count], ["csv", 5], "csv result");
    const csvText = fs.readFileSync(csvFile, "utf8");
    t.eq(csv.bytes, Buffer.byteLength(csvText), "bytes");
    const lines = csvText.trim().split("\r\n");
    t.eq(lines[0], "name,time,duration,comment,type,color,url,frame_target,timecode", "csv header");
    t.eq(lines.length, 6, "header + 5 rows");
    t.ok(lines[1].startsWith("Intro,1,0,opening shot,chapter,red,,,"), `first row: ${lines[1]}`);
    t.ok(lines[3].startsWith("Scene 2,5,2,second scene,chapter,red"), `span row: ${lines[3]}`);
    t.ok(lines[4].startsWith("Site,8,0,,web_link,orange,https://example.com/,_blank,"), `link row: ${lines[4]}`);

    const jsonFile = t.out("sub/dir/markers_export.json");
    const json = await t.call("export_markers", { ...S, file_path: jsonFile, type: "chapter" });
    t.eq([json.format, json.count], ["json", 2], "json result, filtered");
    const data = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
    t.eq([data.sequence_id, data.sequence_name, data.count, data.fps], [seq.sequence_id, seq.name, 2, 30], "json header");
    t.eq(data.markers.map((m) => [m.name, m.time, m.duration, m.type]), [["Intro", 1, 0, "chapter"], ["Scene 2", 5, 2, "chapter"]], "json markers");

    const ytFile = t.out("chapters.txt");
    const yt = await t.call("export_markers", { ...S, file_path: ytFile });
    t.eq([yt.format, yt.count], ["youtube", 6], "youtube result (0:00 added)");
    t.eq(fs.readFileSync(ytFile, "utf8"), "0:00 Intro\n0:01 Intro\n0:03 Fix audio\n0:05 Scene 2\n0:08 Site\n0:10 todo end\n", "chapter file");
    const asCsv = await t.call("export_markers", { ...S, file_path: t.out("markers.data"), format: "csv" });
    t.eq(asCsv.format, "csv", "explicit format");

    await t.fails("export_markers", { ...S, file_path: csvFile }, "FILE_EXISTS");
    await t.call("delete_marker", { ...S, marker_index: 0 });
    const again = await t.call("export_markers", { ...S, file_path: csvFile, overwrite: true });
    t.eq(again.count, 4, "overwrite");
    t.eq(fs.readFileSync(csvFile, "utf8").trim().split("\r\n").length, 5, "file replaced");
    await t.fails("export_markers", { ...S, file_path: t.out("markers.unknown") }, "BAD_ARGS");
    await t.fails("export_markers", { ...S, file_path: "relative.csv" }, "BAD_ARGS");
    await t.fails("export_markers", { sequence_id: "nope", file_path: t.out("never.csv") }, "NOT_FOUND");
    t.ok(!fs.existsSync(t.out("never.csv")), "no file is written when the call fails");
  });

  await t.tool("import_markers", async () => {
    await t.call("delete_all_markers", S);
    const r = await t.call("import_markers", { ...S, file_path: t.media.markers_csv });
    t.eq([r.format, r.imported, r.parsed, r.skipped.length, r.total], ["csv", 3, 3, 0, 3], "fixture csv");
    let dom = await raw(seq.sequence_id);
    t.eq(
      dom.map((m) => [m.name, m.comments, m.start, m.end, m.type]),
      [["Intro", "first marker", 0.5, 0.5, "Comment"], ["Middle", "second marker", 2, 3, "Chapter"], ["End", "third marker", 4.5, 4.5, "Comment"]],
      "markers created from the fixture",
    );

    // Round trip: export the standard set as CSV and as JSON, import each into the other sequence.
    await setup(S, STD);
    const want = (await raw(seq.sequence_id)).map((m) => [m.name, m.comments, m.start, m.end, m.type, m.color]);
    const csvFile = t.out("roundtrip.csv");
    await t.call("export_markers", { ...S, file_path: csvFile });
    await t.call("delete_all_markers", D);
    const fromCsv = await t.call("import_markers", { ...D, file_path: csvFile });
    t.eq([fromCsv.imported, fromCsv.warnings.length], [5, 0], "csv round trip count");
    dom = await raw(dst.sequence_id);
    t.eq(dom.map((m) => [m.name, m.comments, m.start, m.end, m.type, m.color]), want, "csv round trip keeps every field");
    t.eq(fromCsv.markers.find((m) => m.name === "Site").url, "https://example.com/", "link survives");

    const jsonFile = t.out("roundtrip.json");
    await t.call("export_markers", { ...S, file_path: jsonFile });
    await t.call("delete_all_markers", D);
    const dry = await t.call("import_markers", { ...D, file_path: jsonFile, dry_run: true });
    t.eq([dry.dry_run, dry.imported, dry.parsed], [true, 0, 5], "dry run");
    t.eq((await raw(dst.sequence_id)).length, 0, "dry run creates nothing");
    const fromJson = await t.call("import_markers", { ...D, file_path: jsonFile, time_offset: 1 });
    t.eq(fromJson.imported, 5, "json round trip count");
    dom = await raw(dst.sequence_id);
    t.eq(dom.map((m) => [m.name, m.comments, m.start - 1, m.end - 1, m.type, m.color]), want, "json round trip with time_offset");

    // Premiere Pro's own export: UTF-16, tab separated, timecodes. Plus a row that cannot be used.
    const tsv = "Marker Name\tDescription\tIn\tOut\tDuration\tMarker Type\r\nOne\tdesc, with comma\t00:00:01:00\t00:00:01:00\t00:00:00:00\tComment\r\nTwo\t\t00:00:02:15\t00:00:04:15\t00:00:02:00\tChapter\r\nBroken\t\tnot a time\t\t\tComment\r\n";
    const tsvFile = t.out("premiere_export.csv");
    fs.writeFileSync(tsvFile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(tsv, "utf16le")]));
    await t.call("delete_all_markers", D);
    const fromTsv = await t.call("import_markers", { ...D, file_path: tsvFile });
    t.eq([fromTsv.imported, fromTsv.skipped.length, fromTsv.skipped[0].row], [2, 1, 4], "premiere export");
    dom = await raw(dst.sequence_id);
    t.eq(dom.map((m) => [m.name, m.comments, m.start, m.end, m.type]), [["One", "desc, with comma", 1, 1, "Comment"], ["Two", "", 2.5, 4.5, "Chapter"]], "timecodes read at the sequence frame rate");

    // A chapter list.
    const txtFile = t.out("chapters_in.txt");
    fs.writeFileSync(txtFile, "0:00 Start\n0:07 Second part\nsome other line\n");
    await t.call("delete_all_markers", D);
    const fromTxt = await t.call("import_markers", { ...D, file_path: txtFile });
    t.eq([fromTxt.format, fromTxt.imported, fromTxt.skipped.length], ["youtube", 2, 1], "chapter list");
    t.eq((await raw(dst.sequence_id)).map((m) => [m.name, m.start, m.type]), [["Start", 0, "Chapter"], ["Second part", 7, "Chapter"]], "chapter markers");

    const badFile = t.out("bad.csv");
    fs.writeFileSync(badFile, "foo,bar\nx,y\n");
    await t.fails("import_markers", { ...D, file_path: badFile }, "BAD_ARGS");
    await t.fails("import_markers", { ...D, file_path: t.out("missing.csv") }, "FILE_NOT_FOUND");
    await t.fails("import_markers", { sequence_id: "nope", file_path: t.media.markers_csv }, "NOT_FOUND");
    t.eq((await raw(dst.sequence_id)).length, 2, "failed imports created nothing");
    await t.call("delete_all_markers", D);
  });

  await t.tool("markers_to_youtube_chapters", async () => {
    await setup(S, [
      { time: 0, name: "Start" },
      { time: 15.9, name: "Part one", type: "chapter" },
      { time: 70, comment: "Second part\nmore detail", type: "chapter" },
    ]);
    const r = await t.call("markers_to_youtube_chapters", S);
    t.eq(r.text, "0:00 Start\n0:15 Part one\n1:10 Second part", "chapter text");
    t.eq([r.count, r.markers_used, r.intro_added, r.warnings], [3, 3, false, []], "valid list, no warnings");
    t.eq(r.chapters[2], { time: 70, timestamp: "1:10", title: "Second part" }, "chapter entry");
    const chaptersOnly = await t.call("markers_to_youtube_chapters", { ...S, type: "chapter", intro_title: "Opening" });
    t.eq([chaptersOnly.text, chaptersOnly.intro_added], ["0:00 Opening\n0:15 Part one\n1:10 Second part", true], "filter + added 0:00 chapter");
    const strict = await t.call("markers_to_youtube_chapters", { ...S, type: "chapter", ensure_zero_start: false });
    t.eq(strict.text, "0:15 Part one\n1:10 Second part", "no added chapter");
    t.ok(strict.warnings.some((w) => w.includes("0:00")) && strict.warnings.some((w) => w.includes("at least 3")), "warnings about YouTube's rules");
    await t.call("update_marker", { ...S, marker_index: 2, time: 3700 });
    t.eq((await t.call("markers_to_youtube_chapters", S)).text, "0:00:00 Start\n0:00:15 Part one\n1:01:40 Second part", "hours form");
    await t.call("delete_all_markers", S);
    const empty = await t.call("markers_to_youtube_chapters", S);
    t.eq([empty.text, empty.count], ["", 0], "no markers");
    await t.fails("markers_to_youtube_chapters", { sequence_id: "nope" }, "NOT_FOUND");
  });
}
