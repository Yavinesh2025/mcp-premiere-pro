// Live spec for group "app": connection, diagnostics, tool discovery, scripting escape hatches.
export default async function (t) {
  await t.tool("ping", async () => {
    const r = await t.call("ping");
    t.ok(r.pong === true, "pong");
    t.ok(r.project_open === true, "scratch project is open");
  });

  await t.tool("get_bridge_status", async () => {
    const r = await t.call("get_bridge_status");
    t.ok(r.connected === true, "connected");
    t.ok(typeof r.latency_ms === "number", "latency reported");
    t.ok(r.token === undefined, "the session token is never returned");
  });

  await t.tool("get_app_info", async () => {
    const r = await t.call("get_app_info");
    t.ok(/^\d+\.\d+/.test(r.version), "version looks like a version");
    t.ok(r.qe_available === true, "QE DOM available");
    t.ok(r.active_project && r.active_project.path === t.project_path, "active project is the scratch project");
    t.ok(r.user_guid === undefined, "the Adobe ID is not exposed");
  });

  await t.tool("list_toolsets", async () => {
    const r = await t.call("list_toolsets");
    t.ok(r.total_tools > 0 && r.toolsets.some((g) => g.group === "app"), "app toolset listed");
  });

  await t.tool("find_tools", async () => {
    const r = await t.call("find_tools", { query: "ping premiere" });
    t.ok(r.tools.some((x) => x.name === "ping"), "finds ping");
    const none = await t.call("find_tools", { query: "zzz-no-such-tool-zzz" });
    t.eq(none.total, 0, "no match for nonsense");
  });

  await t.tool("execute_extendscript", async () => {
    const a = await t.call("execute_extendscript", { script: "1 + 2" });
    t.eq(a.result, 3, "expression value");
    const b = await t.call("execute_extendscript", { script: "var n = app.project.sequences.numSequences; return { n: n, name: app.project.name };", as_function: true });
    t.ok(typeof b.result.n === "number", "function body with return");
    await t.fails("execute_extendscript", { script: "throw new Error('boom');" }, "SCRIPT_ERROR");
  });

  await t.tool("inspect_dom_object", async () => {
    const r = await t.call("inspect_dom_object", { expression: "app.project", include_values: true });
    t.eq(r.class_name, "Project", "class name");
    t.ok(r.methods.some((m) => m.indexOf("importFiles") === 0), "lists importFiles");
    const q = await t.call("inspect_dom_object", { expression: "qe.project" });
    t.ok(q.methods.some((m) => m.indexOf("undo") === 0), "QE reflection works");
  });
}
