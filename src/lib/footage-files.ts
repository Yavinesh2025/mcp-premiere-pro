import fs from "node:fs";
import path from "node:path";
import { BridgeError } from "../bridge/client.js";

/**
 * Server-side checks for files that group "footage" hands to Premiere Pro.
 *
 * Why: when Premiere is given a file it cannot import it may answer with a modal "File Import
 * Failure" dialog, and a modal dialog blocks every script call until a person closes it. So a
 * path only reaches Premiere after it passed these checks: it exists, is a non-empty file, has an
 * accepted extension and starts with the bytes that extension promises.
 */

const VIDEO = ["mp4", "m4v", "mov", "mxf", "avi", "mpg", "mpeg", "m2v", "mts", "m2ts", "m2t", "ts", "wmv", "3gp", "3g2", "f4v", "dv", "vob", "r3d", "braw", "crm", "ari", "arx"];
const AUDIO = ["wav", "bwf", "mp3", "aif", "aiff", "aac", "m4a", "wma", "ac3"];
export const PROXY_EXTENSIONS = [...VIDEO, ...AUDIO];
export const LUT_EXTENSIONS = ["cube", "look", "3dl", "lut", "cc", "cdl", "fccp", "ilut", "olut", "irx", "itx", "csp"];

const ascii = (buf: Buffer, start: number, end: number) => buf.subarray(start, end).toString("latin1");
const startsWith = (buf: Buffer, bytes: number[]) => bytes.every((b, i) => buf[i] === b);

/** True when the first bytes match what the extension promises; null when there is no rule for it. */
function signatureOk(ext: string, head: Buffer): boolean | null {
  switch (ext) {
    case "mp4":
    case "m4v":
    case "mov":
    case "m4a":
    case "3gp":
    case "3g2":
    case "f4v":
    case "crm":
      return ["ftyp", "moov", "mdat", "wide", "free", "skip", "pnot"].includes(ascii(head, 4, 8));
    case "wav":
    case "bwf":
      return ["RIFF", "RF64", "BW64"].includes(ascii(head, 0, 4));
    case "avi":
      return ascii(head, 0, 4) === "RIFF";
    case "aif":
    case "aiff":
      return ascii(head, 0, 4) === "FORM";
    case "mxf":
      return head.indexOf(Buffer.from([0x06, 0x0e, 0x2b, 0x34])) >= 0;
    case "mp3":
      return ascii(head, 0, 3) === "ID3" || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
    case "wmv":
    case "wma":
      return startsWith(head, [0x30, 0x26, 0xb2, 0x75]);
    case "mpg":
    case "mpeg":
    case "m2v":
    case "vob":
      return startsWith(head, [0x00, 0x00, 0x01]);
    default:
      return null;
  }
}

function readHead(file: string, bytes: number): Buffer {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

function checkFile(file: string, what: string, extensions: string[], kind: string): { file: string; ext: string } {
  if (!path.isAbsolute(file)) throw new BridgeError("BAD_ARGS", `${what} must be an absolute path: ${file}`);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new BridgeError("FILE_NOT_FOUND", `File not found: ${file}`);
  }
  if (!stat.isFile()) throw new BridgeError("FILE_NOT_FOUND", `Not a file: ${file}`);
  if (stat.size === 0) throw new BridgeError("BAD_ARGS", `${what} is an empty file: ${file}`);
  const ext = path.extname(file).slice(1).toLowerCase();
  if (!extensions.includes(ext)) {
    throw new BridgeError(
      "BAD_ARGS",
      `${what} must be ${kind} (${ext ? `".${ext}" is not accepted` : "the file has no extension"}).`,
      `Accepted extensions: ${extensions.join(", ")}.`,
    );
  }
  return { file, ext };
}

/**
 * A video or audio file to attach as a proxy. Throws FILE_NOT_FOUND / BAD_ARGS; returns the path
 * unchanged when it passes. Stills are not accepted.
 */
export function checkProxyFile(file: string, what: string): string {
  const { ext } = checkFile(file, what, PROXY_EXTENSIONS, "a video or audio file Premiere Pro can import");
  const ok = signatureOk(ext, readHead(file, 65536));
  if (ok === false) {
    throw new BridgeError("BAD_ARGS", `${what} does not look like a .${ext} file (its first bytes do not match the format): ${file}`, "The file may be damaged or have the wrong extension.");
  }
  return file;
}

/** A LUT file that is safe to hand to Premiere as an input LUT. */
export function checkLutFile(file: string, what: string): string {
  checkFile(file, what, LUT_EXTENSIONS, "a LUT file");
  return file;
}
