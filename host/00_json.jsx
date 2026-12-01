/*
 * mcp-premiere-pro host library - JSON.
 * ExtendScript is ES3 and has no JSON object, so the library carries its own.
 * Nothing here touches global prototypes.
 */
(function () {
  if (typeof $._pmcp === "undefined") {
    $._pmcp = {};
  }
  var P = $._pmcp;
  var J = {};
  var SAFE = /^[\x20\x21\x23-\x5b\x5d-\x7e]*$/;

  function quote(s) {
    if (SAFE.test(s)) {
      return '"' + s + '"';
    }
    var out = ['"'];
    var i, c, code, hex;
    for (i = 0; i < s.length; i++) {
      c = s.charAt(i);
      code = s.charCodeAt(i);
      if (c === '"') {
        out.push('\\"');
      } else if (c === "\\") {
        out.push("\\\\");
      } else if (code === 10) {
        out.push("\\n");
      } else if (code === 13) {
        out.push("\\r");
      } else if (code === 9) {
        out.push("\\t");
      } else if (code < 32 || code > 126) {
        hex = code.toString(16);
        out.push("\\u" + "0000".substring(hex.length) + hex);
      } else {
        out.push(c);
      }
    }
    out.push('"');
    return out.join("");
  }

  // Some host objects throw when .constructor is read, so the test itself must be guarded.
  function isPlainObject(v) {
    try {
      return v.constructor === Object;
    } catch (e) {
      return false;
    }
  }
  P.isPlainObject = isPlainObject;

  function str(v, depth) {
    var t = typeof v;
    var parts, i, k, item;
    if (v === null || t === "undefined" || t === "function") {
      return "null";
    }
    if (t === "string") {
      return quote(v);
    }
    if (t === "number") {
      return isFinite(v) ? String(v) : "null";
    }
    if (t === "boolean") {
      return v ? "true" : "false";
    }
    if (depth > 40) {
      return '"[max depth]"';
    }
    if (v instanceof Array) {
      parts = [];
      for (i = 0; i < v.length; i++) {
        parts.push(str(v[i], depth + 1));
      }
      return "[" + parts.join(",") + "]";
    }
    if (v instanceof Date) {
      return quote(v.toString());
    }
    if (!isPlainObject(v)) {
      // A host (DOM) object leaked into a result: never walk it, describe it instead.
      try {
        return quote(String(v));
      } catch (e) {
        return '"[host object]"';
      }
    }
    parts = [];
    for (k in v) {
      if (v.hasOwnProperty(k)) {
        item = v[k];
        if (typeof item === "undefined" || typeof item === "function") {
          continue;
        }
        parts.push(quote(String(k)) + ":" + str(item, depth + 1));
      }
    }
    return "{" + parts.join(",") + "}";
  }

  J.stringify = function (v) {
    return str(v, 0);
  };

  // The only producer of this text is the authenticated MCP server, so eval is acceptable here.
  J.parse = function (text) {
    if (text === null || typeof text === "undefined" || text === "") {
      return null;
    }
    // U+2028 / U+2029 are line terminators in ES3 and would break a string literal.
    var safe = String(text).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    return eval("(" + safe + ")");
  };

  P.json = J;
})();
