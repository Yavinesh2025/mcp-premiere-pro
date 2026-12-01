import { describe, expect, it } from "vitest";
import { checkHostFile } from "../../scripts/build-host.mjs";

/** Check a snippet the way a host file body is checked. */
function check(body: string): { problems: string[]; functions: Array<{ name: string; where: string }> } {
  return checkHostFile("/repo/host/50_sample.jsx", body);
}

/** Wrap statements in the usual host file shell. */
function hostFile(statements: string): string {
  return `(function () {\n  var P = $._pmcp;\n${statements}\n})();\n`;
}

const problemsOf = (statements: string): string[] => check(hostFile(statements)).problems;

describe("checkHostFile accepts valid ES3 host code", () => {
  it("accepts a typical tool implementation and reports its P.fn functions", () => {
    const res = check(
      hostFile(`
  function helper(seq) {
    var out = [];
    var i;
    for (i = 0; i < seq.markers.numMarkers; i++) {
      out.push(seq.markers[i].name);
    }
    return out;
  }
  P.fn.list_things = function (a) {
    var seq = P.seq(a);
    var names = P.map(helper(seq), function (n) { return P.trim(n); });
    var kept = P.filter(names, function (n) { return n !== ""; });
    P.each(kept, function (n, i) { kept[i] = P.lower(n); });
    return { count: kept.length, names: kept, text: P.json.stringify(kept), keys: P.keys(a) };
  };
  P.fn.set_thing = function (a) {
    var obj = {};
    obj["default"] = P.need(a, "value");
    try {
      obj.time = Number(a.time);
    } catch (e) {
      P.fail("bad time: " + e.message, "BAD_ARGS");
    }
    return obj;
  };`),
    );
    expect(res.problems).toEqual([]);
    expect(res.functions.map((f) => f.name)).toEqual(["list_things", "set_thing"]);
  });

  it("reports where each P.fn function is defined", () => {
    const res = check("var P = $._pmcp;\n\nP.fn.first = function () {};\n\n\nP.fn.second = function () {};\n");
    expect(res.functions).toEqual([
      { name: "first", where: "50_sample.jsx:3" },
      { name: "second", where: "50_sample.jsx:6" },
    ]);
  });

  it("accepts nested ternaries when the inner one is parenthesised", () => {
    expect(problemsOf("  var x = a ? 1 : (b ? 2 : 3);")).toEqual([]);
    expect(problemsOf("  var y = a ? (b ? 1 : 2) : 3;")).toEqual([]);
    expect(problemsOf("  var z = (a ? b : c) ? 1 : 2;")).toEqual([]);
  });

  it("accepts the P.* replacements for the banned methods", () => {
    expect(problemsOf("  var a = P.map([1], function (v) { return v; });\n  var b = P.filter(a, function (v) { return v; });\n  var c = P.trim(' x ');")).toEqual([]);
  });

  it("accepts \\u escapes and ASCII control whitespace", () => {
    expect(problemsOf('  var s = "caf\\u00e9";\r\n\tvar t = "tab\\there";')).toEqual([]);
  });

  it("does not mistake property names and strings for banned calls", () => {
    expect(problemsOf('  var o = { map: 1, filter: 2 };\n  var s = "JSON.parse(x) and list.map(f)";\n  var m = o.map + o.filter; // arr.forEach(f)')).toEqual([]);
  });
});

describe("checkHostFile rejects what ExtendScript cannot run", () => {
  it("rejects non-ASCII characters and names the code point and line", () => {
    const problems = problemsOf('  var a = 1;\n  var s = "caf\u00e9";');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("50_sample.jsx:4");
    expect(problems[0]).toContain("U+00E9");
  });

  it("rejects a non-ASCII character in a comment too", () => {
    expect(problemsOf("  // an em dash \u2014 here")).toHaveLength(1);
  });

  it.each([
    ["let", "  let x = 1;"],
    ["const", "  const x = 1;"],
    ["an arrow function", "  var f = function () {};\n  var g = (a) => a + 1;"],
    ["an arrow function without parentheses", "  var g = a => a;"],
    ["a template string", "  var s = `hello ${1}`;"],
    ["destructuring", "  var { a, b } = P;"],
    ["a default parameter", "  function f(a = 1) { return a; }"],
    ["for...of", "  for (var v of [1, 2]) { v; }"],
    ["a spread argument", "  P.each(...[1]);"],
    ["a getter", "  var o = { get x() { return 1; } };"],
    ["shorthand properties", "  var a = 1;\n  var o = { a };"],
    ["a class", "  class A {}"],
  ])("rejects %s", (_label, code) => {
    const problems = problemsOf(code);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join("\n")).toMatch(/not valid ES3/);
  });

  it("points a syntax error at its line", () => {
    const problems = check("var a = 1;\nvar b = 2;\nlet c = 3;\n").problems;
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^50_sample\.jsx:3 /);
  });

  it.each([
    ["an array literal", "  var a = [1, 2, ];"],
    ["an object literal", "  var o = { a: 1, b: 2, };"],
    ["a multi-line object literal", "  var o = {\n    a: 1,\n  };"],
  ])("rejects a trailing comma in %s", (_label, code) => {
    const problems = problemsOf(code);
    expect(problems).toHaveLength(1);
    // Arrays get the dedicated message; in an object literal ES3 makes it a plain syntax error.
    expect(problems[0]).toMatch(/trailing comma|not valid ES3/);
    expect(problemsOf(code.replace(/,(\s*[\]}])/, "$1"))).toEqual([]);
  });

  it("explains a trailing comma in an array and gives its line", () => {
    const problems = problemsOf("  var ok = [1];\n  var a = [\n    1,\n    2,\n  ];");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^50_sample\.jsx:6 trailing comma/);
  });

  it.each([
    ["obj.default", "  var v = P.x.default;"],
    ["obj.class", "  P.x.class = 1;"],
    ["obj.in", "  var v = P.x.in;"],
    ["obj.export", "  var v = P.x.export;"],
    ["{ class: 1 }", "  var o = { class: 1 };"],
    ["{ default: 1 }", "  var o = { default: 1 };"],
    ["a variable named enum", "  var enum = 1;"],
  ])("rejects the reserved word in %s", (_label, code) => {
    expect(problemsOf(code).length).toBeGreaterThan(0);
  });

  it("accepts reserved words as quoted keys", () => {
    expect(problemsOf('  var o = { "class": 1, "default": 2 };\n  var v = o["default"] + o["class"];')).toEqual([]);
  });

  it.each(["map", "forEach", "filter", "reduce", "some", "every", "trim", "bind", "includes", "find"])("rejects .%s() on a non-P object", (method) => {
    const problems = problemsOf(`  var list = [1, 2];\n  var r = list.${method}(function (v) { return v; });`);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`.${method}()`);
    expect(problems[0]).toContain("50_sample.jsx:4");
  });

  it("rejects banned methods on call results, members and parenthesised objects", () => {
    expect(problemsOf("  var r = P.keys(o).map(function (k) { return k; });")).toHaveLength(1);
    expect(problemsOf("  var r = a.b.c.forEach(function () {});")).toHaveLength(1);
    expect(problemsOf("  var r = (list).map(function (v) { return v; });")).toHaveLength(1);
    expect(problemsOf('  var s = "  x ".trim();')).toHaveLength(1);
  });

  it("still accepts P.map when P is parenthesised, and rejects a look-alike object", () => {
    expect(problemsOf("  var r = (P).map([1], function (v) { return v; });")).toEqual([]);
    expect(problemsOf("  var Q = [];\n  var r = Q.map(function (v) { return v; });")).toHaveLength(1);
  });

  it.each([
    ["JSON.stringify", "  var s = JSON.stringify({ a: 1 });"],
    ["JSON.parse", '  var o = JSON.parse("{}");'],
    ["a JSON member read", "  var f = JSON.stringify;"],
  ])("rejects %s and points to P.json", (_label, code) => {
    const problems = problemsOf(code);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/JSON does not exist/);
    expect(problems[0]).toMatch(/P\.json/);
  });

  it.each(["Object.keys(o)", "Array.isArray(o)", "Date.now()", "Object.assign({}, o)", "Number.isFinite(1)"])("rejects %s", (expr) => {
    const problems = problemsOf(`  var o = {};\n  var v = ${expr};`);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(expr.slice(0, expr.indexOf("(")));
  });

  it.each(["console.log(1)", "new Promise.all([])", "window.alert(1)", "require.resolve('x')"])("rejects the missing global in %s", (expr) => {
    expect(problemsOf(`  ${expr};`).length).toBeGreaterThan(0);
  });

  it.each([
    ["in the alternate", "  var x = a ? 1 : b ? 2 : 3;"],
    ["in the consequent", "  var x = a ? b ? 1 : 2 : 3;"],
    ["three levels deep", "  var x = a ? 1 : b ? 2 : c ? 3 : 4;"],
  ])("rejects a nested ternary without parentheses %s", (_label, code) => {
    const problems = problemsOf(code);
    expect(problems.length).toBeGreaterThan(0);
    for (const p of problems) expect(p).toMatch(/nested ternary/);
  });

  it("reports every problem of a file, not only the first", () => {
    const problems = problemsOf("  var a = [1, 2, ];\n  var b = a.map(function (v) { return v; });\n  var c = JSON.stringify(b);\n  var d = a ? 1 : b ? 2 : 3;");
    expect(problems).toHaveLength(4);
    expect(problems.map((p) => p.split(" ")[0]).sort()).toEqual(["50_sample.jsx:3", "50_sample.jsx:4", "50_sample.jsx:5", "50_sample.jsx:6"]);
  });

  it("finds no functions in a file that does not parse", () => {
    expect(check("P.fn.broken = function () { let x = 1; };").functions).toEqual([]);
  });
});
