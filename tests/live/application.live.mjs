// Live spec for group "application": workspaces, proxies toggle, Events panel, preferences,
// sequence presets and time conversion. Everything global that is changed here is put back.
export default async function (t) {
  const TEST_KEY = "mcp.premiere.pro.test";

  let workspaces = [];
  let recorded = null;
  await t.tool("list_workspaces", async () => {
    const r = await t.call("list_workspaces");
    t.ok(Array.isArray(r.workspaces) && r.workspaces.length > 3, "several workspaces listed");
    t.eq(r.count, r.workspaces.length, "count matches");
    t.ok(r.workspaces.includes("Editing"), "the stock Editing workspace is listed");
    t.ok(r.last_recorded_workspace === null || r.workspaces.includes(r.last_recorded_workspace), "recorded workspace is one of the list");
    workspaces = r.workspaces;
    recorded = r.last_recorded_workspace;
  });

  await t.tool("set_workspace", async () => {
    // Switch away and come back to the workspace the user was in, so their layout is not left changed.
    // (Premiere has no API that reports the workspace on screen, so the result is what setWorkspace accepted.)
    const home = recorded || "Editing";
    const away = home === "Editing" ? "Assembly" : "Editing";
    try {
      const r = await t.call("set_workspace", { name: away.toUpperCase() });
      t.eq(r.workspace, away, "name is matched ignoring case and reported as Premiere spells it");
      t.ok(r.switched === true, "switch accepted");
      await t.fails("set_workspace", { name: "No Such Workspace zzz" }, "NOT_FOUND");
      const back = await t.call("set_workspace", { name: home });
      t.ok(back.switched === true && back.workspace === home, "switched back");
    } finally {
      await t.host("set_workspace", { name: home });
    }
    t.ok((await t.host("ping")).pong === true, "the bridge survives a workspace switch");
    const after = await t.call("list_workspaces");
    t.eq(after.workspaces, workspaces, "the workspace list is unchanged");
  });

  await t.tool("get_proxies_enabled", async () => {
    const r = await t.call("get_proxies_enabled");
    t.ok(typeof r.enabled === "boolean", "boolean state");
    const info = await t.host("get_app_info");
    t.eq(r.enabled, info.proxies_enabled, "agrees with get_app_info");
  });

  await t.tool("set_proxies_enabled", async () => {
    const before = (await t.call("get_proxies_enabled")).enabled;
    try {
      const r = await t.call("set_proxies_enabled", { enabled: !before });
      t.eq(r.enabled, !before, "new state reported");
      t.eq(r.previous, before, "previous state reported");
      t.ok(r.changed === true, "changed");
      t.eq((await t.call("get_proxies_enabled")).enabled, !before, "state reads back");
      const again = await t.call("set_proxies_enabled", { enabled: !before });
      t.ok(again.changed === false, "setting the same state changes nothing");
    } finally {
      await t.host("set_proxies_enabled", { enabled: before });
    }
    t.eq((await t.call("get_proxies_enabled")).enabled, before, "restored");
  });

  await t.tool("show_event_message", async () => {
    const r = await t.call("show_event_message", { message: "mcp-premiere-pro live test: info message" });
    t.ok(r.posted === true, "posted");
    t.eq(r.level, "info", "default level");
    const w = await t.call("show_event_message", { message: "mcp-premiere-pro live test: warning message", level: "warning" });
    t.eq(w.level, "warning", "warning level");
    await t.fails("show_event_message", { message: "x", level: "loud" });
  });

  // Preferences: only ever write the suite's own key.
  await t.host("clear_preference", { key: TEST_KEY });
  try {
    await t.tool("has_preference", async () => {
      const no = await t.call("has_preference", { key: TEST_KEY });
      t.ok(no.exists === false, "own key does not exist yet");
      const yes = await t.call("has_preference", { key: "BE.Prefs.AutoSave.DoSave" });
      t.ok(yes.exists === true, "a stock preference exists");
      t.ok(typeof yes.read_only === "boolean", "read_only flag");
    });

    await t.tool("set_preference", async () => {
      const r = await t.call("set_preference", { key: TEST_KEY, value: "abc", persistent: false });
      t.eq(r.value, "abc", "value stored");
      t.ok(r.existed === false && r.previous === null && r.changed === true, "created");
      const n = await t.call("set_preference", { key: TEST_KEY, value: 42, persistent: false });
      t.eq(n.value, "42", "numbers are stored as text");
      t.eq(n.parsed, 42, "and parsed back");
      t.eq(n.previous, "abc", "previous value");
      const b = await t.call("set_preference", { key: TEST_KEY, value: true, persistent: false });
      t.eq(b.parsed, true, "boolean round-trip");
      await t.fails("set_preference", { key: TEST_KEY + ".missing", value: "x", create: false }, "NOT_FOUND");
      t.ok((await t.call("has_preference", { key: TEST_KEY + ".missing" })).exists === false, "create=false did not create the key");
    });

    await t.tool("get_preference", async () => {
      const r = await t.call("get_preference", { key: TEST_KEY });
      t.ok(r.exists === true, "exists");
      t.eq(r.value, "true", "raw text value");
      t.eq(r.parsed, true, "parsed value");
      const stock = await t.call("get_preference", { key: "BE.Prefs.AutoSave.DoSave" });
      t.ok(stock.exists && typeof stock.parsed === "boolean", "a stock boolean preference parses");
      const none = await t.call("get_preference", { key: TEST_KEY + ".missing" });
      t.ok(none.exists === false && none.value === null, "missing key reports exists=false");
    });

    await t.tool("clear_preference", async () => {
      const r = await t.call("clear_preference", { key: TEST_KEY });
      t.ok(r.existed === true && r.exists === false, "key removed");
      t.eq(r.previous, "true", "previous value returned");
      t.ok((await t.call("has_preference", { key: TEST_KEY })).exists === false, "gone when read back");
      const again = await t.call("clear_preference", { key: TEST_KEY });
      t.ok(again.existed === false && again.exists === false, "clearing a missing key is not an error");
    });
  } finally {
    await t.host("clear_preference", { key: TEST_KEY });
  }

  await t.tool("list_sequence_presets", async () => {
    const all = await t.call("list_sequence_presets", { limit: 1000 });
    t.ok(all.total > 100, "hundreds of presets installed");
    t.eq(all.matched, all.total, "no filter matches everything");
    t.eq(all.returned, all.presets.length, "returned count");
    t.ok(all.presets.every((p) => /\.sqpreset$/i.test(p.path) && p.name && !/\.sqpreset$/i.test(p.name)), "name without extension, path with it");
    const few = await t.call("list_sequence_presets", { filter: "1080P 25", limit: 3 });
    t.ok(few.matched > 0 && few.matched < all.total, "filter narrows the list");
    t.ok(few.returned <= 3 && few.presets.length === few.returned, "limit respected");
    t.ok(few.presets.every((p) => /1080p/i.test(p.name + " " + p.folder) && /25/.test(p.name + " " + p.folder)), "every result contains all filter words");
    const none = await t.call("list_sequence_presets", { filter: "zzz-no-such-preset" });
    t.eq(none.matched, 0, "nonsense filter matches nothing");
  });

  await t.tool("convert_time", async () => {
    const a = await t.call("convert_time", { value: 1.5, from: "seconds", fps: 24 });
    t.eq(a.frames, 36, "1.5 s at 24 fps");
    t.eq(a.timecode, "00:00:01:12", "timecode");
    t.eq(a.ticks, "381024000000", "ticks");
    t.ok(a.frame_aligned === true && a.drop_frame === false, "aligned, non-drop");

    const ndf = await t.call("convert_time", { value: 3600, from: "seconds", fps: 29.97 });
    t.eq(ndf.frames, 107892, "one hour of 29.97");
    t.eq(ndf.timecode, "00:59:56:12", "non-drop timecode drifts from the clock");
    t.eq(ndf.fps_fraction, "30000/1001", "exact NTSC rate");
    t.eq(ndf.ticks_per_frame, "8475667200", "ticks per frame");

    const df = await t.call("convert_time", { value: 107892, from: "frames", fps: 29.97, drop_frame: true });
    t.eq(df.timecode, "01;00;00;00", "drop-frame timecode follows the clock");
    t.near(df.seconds, 3599.9964, 0.0001, "seconds");

    const back = await t.call("convert_time", { value: "00;01;00;02", from: "timecode", fps: 29.97 });
    t.eq(back.frames, 1800, "drop-frame timecode to frames");
    t.ok(back.drop_frame === true, '";" selects drop-frame');
    const df60 = await t.call("convert_time", { value: "00;10;00;00", from: "timecode", fps: 59.94 });
    t.eq(df60.frames, 35964, "59.94 drop-frame");

    const tk = await t.call("convert_time", { value: "254016000000", from: "ticks", fps: 25 });
    t.eq(tk.seconds, 1, "ticks to seconds");
    t.eq(tk.frames, 25, "ticks to frames");

    const off = await t.call("convert_time", { value: 1.01, from: "seconds", fps: 25 });
    t.ok(off.frames === 25 && off.frame_aligned === false, "a time between frames reports the nearest frame");

    await t.fails("convert_time", { value: "00;01;00;00", from: "timecode", fps: 29.97 }, "BAD_ARGS");
    await t.fails("convert_time", { value: "00:00:01:00", from: "timecode", fps: 25, drop_frame: true }, "BAD_ARGS");
    await t.fails("convert_time", { value: "nonsense", from: "timecode", fps: 25 }, "BAD_ARGS");
  });
}
