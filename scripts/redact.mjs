// Redaction used before anything leaves this machine (docs generated from a live Premiere).
// Replaces the user's home folder, user name, Adobe account id and any e-mail address.
import os from "node:os";

const home = os.homedir();
const user = (() => {
  try {
    return os.userInfo().username;
  } catch {
    return "";
  }
})();

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Redact personal data from text. Safe to run on text that contains none. */
export function redact(text) {
  let out = String(text);
  // Adobe ID (e.g. 0123ABCD...@AdobeID) and e-mail addresses.
  out = out.replace(/[0-9A-F]{16,}@AdobeID/gi, "<adobe-id>");
  out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>");
  // Home folder in every spelling: C:\Users\name, C:/Users/name, \\?\C:\Users\name, JSON-escaped.
  if (home) {
    const variants = new Set([home, home.replace(/\\/g, "/"), home.replace(/\\/g, "\\\\")]);
    for (const v of variants) out = out.replace(new RegExp(escapeRe(v), "gi"), "~");
  }
  if (user && user.length >= 3) {
    out = out.replace(new RegExp(`([\\\\/])${escapeRe(user)}([\\\\/])`, "gi"), "$1<user>$2");
    out = out.replace(new RegExp(`Profile-${escapeRe(user)}`, "gi"), "Profile-<user>");
  }
  return out;
}

if (process.argv[1] && process.argv[1].endsWith("redact.mjs")) {
  // node scripts/redact.mjs <file> [...]: redact files in place.
  const fs = await import("node:fs");
  for (const file of process.argv.slice(2)) {
    const before = fs.readFileSync(file, "utf8");
    const after = redact(before);
    if (after !== before) fs.writeFileSync(file, after);
    console.log(`${file}: ${after === before ? "nothing to redact" : "redacted"}`);
  }
}
