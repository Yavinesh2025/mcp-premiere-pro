/**
 * Reading a Premiere Pro project file (.prproj) without opening it in Premiere.
 * A .prproj is gzip-compressed XML. Pure functions, so they can be unit tested.
 */
import fs from "node:fs";
import zlib from "node:zlib";

export interface ProjectFileSequence {
  /** The id Premiere reports as Sequence.sequenceID, and the one importSequences takes. */
  sequence_id: string;
  name: string;
}

const NAMED_ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };

/** Decode XML entities in ONE pass, so "&#38;amp;" stays the literal text "&amp;". */
function unescapeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|quot|apos|amp);/gi, (whole, ent: string) => {
    if (ent[0] === "#") {
      const code = ent[1] === "x" || ent[1] === "X" ? parseInt(ent.slice(2), 16) : Number(ent.slice(1));
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[ent.toLowerCase()] ?? whole;
  });
}

/** The XML inside a .prproj file (also accepts an uncompressed one). */
export function readProjectXml(file: string): string {
  const raw = fs.readFileSync(file);
  const gzipped = raw.length > 2 && raw[0] === 0x1f && raw[1] === 0x8b;
  return (gzipped ? zlib.gunzipSync(raw) : raw).toString("utf8");
}

/**
 * Every sequence stored in project XML. A sequence is a top-level
 * `<Sequence ObjectUID="guid" ...>` element whose direct child `<Name>` holds its name.
 */
export function sequencesInProjectXml(xml: string): ProjectFileSequence[] {
  const out: ProjectFileSequence[] = [];
  const open = /<Sequence ObjectUID="([0-9a-fA-F-]{36})"[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = open.exec(xml))) {
    const start = m.index + m[0].length;
    const end = xml.indexOf("</Sequence>", start);
    const body = end < 0 ? xml.slice(start) : xml.slice(start, end);
    // Direct children share the indentation of the element's first child line, whatever the
    // indent unit is (Premiere writes tabs; hand-edited files may use spaces).
    const childIndent = /\n([ \t]*)</.exec(body)?.[1];
    const direct = childIndent === undefined ? null : new RegExp(`\\n${childIndent}<Name>([^<]*)</Name>`).exec(body);
    const any = direct ?? /<Name>([^<]*)<\/Name>/.exec(body);
    out.push({ sequence_id: m[1], name: any ? unescapeXml(any[1]) : "" });
  }
  return out;
}

export function isPremiereProjectXml(xml: string): boolean {
  return /<PremiereData[\s>]/.test(xml.slice(0, 2000));
}
