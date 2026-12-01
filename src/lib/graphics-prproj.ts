/**
 * Reading the caption tracks of a sequence from Premiere Pro project XML (a .prproj written by
 * Sequence.exportAsProject). The scripting DOM cannot list caption tracks or read caption text,
 * but the project file stores them:
 *
 *   <Sequence ObjectUID=...> <TrackGroups> ... <TrackGroup><First>{data media type}</First><Second ObjectRef="86"/>
 *   <DataTrackGroup ObjectID="86"> <Tracks> <Track Index="0" ObjectURef="{caption track uid}"/>
 *   <CaptionDataClipTrack ObjectUID="{uid}"> <TrackItems> <TrackItem Index="0" ObjectRef="110"/>
 *   <CaptionDataClipTrackItem ObjectID="110"> <Start>ticks</Start><End>ticks</End> <BlockVectorItem ObjectRef="130"/>
 *   <Block ObjectID="130"> <FormattedTextData Encoding="base64">...flatbuffer holding the text...</FormattedTextData>
 *
 * Pure functions (no Premiere, no file system), verified on Premiere Pro 26.5.2 project files.
 */
import zlib from "node:zlib";

const TICKS = 254016000000;

export interface ProjectCaption {
  /** Seconds from the start of the sequence. */
  start: number;
  end: number;
  /** Decoded caption text, or null when it could not be decoded. */
  text: string | null;
}

export interface ProjectCaptionTrack {
  /** 0-based position among the sequence's caption tracks. */
  index: number;
  captions: ProjectCaption[];
}

export function decodeProjectFile(raw: Buffer): string {
  const gz = raw.length > 2 && raw[0] === 0x1f && raw[1] === 0x8b;
  return (gz ? zlib.gunzipSync(raw) : raw).toString("utf8");
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** The element that starts with `<Tag ObjectID="id"` (or ObjectUID), up to its first closing tag. */
function objectElement(xml: string, attr: "ObjectID" | "ObjectUID", id: string, tag?: string): string | null {
  const re = new RegExp(`<(${tag || "[A-Za-z]+"}) ${attr}="${id.replace(/[^A-Za-z0-9-]/g, "")}"[^>]*>`);
  const m = re.exec(xml);
  if (!m) return null;
  const close = xml.indexOf(`</${m[1]}>`, m.index);
  return close < 0 ? null : xml.slice(m.index, close);
}

/** Strings stored in a FlatBuffer: uint32 length, bytes, NUL. */
function flatStrings(buf: Buffer): string[] {
  const out: string[] = [];
  for (let i = 0; i + 5 <= buf.length; i++) {
    const n = buf.readUInt32LE(i);
    if (n === 0 || n > 10000 || i + 4 + n >= buf.length || buf[i + 4 + n] !== 0) continue;
    const bytes = buf.subarray(i + 4, i + 4 + n);
    if (bytes.includes(0)) continue;
    const s = bytes.toString("utf8");
    // eslint-disable-next-line no-control-regex -- control characters mark binary data on purpose
    if (s.includes("�") || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s)) continue;
    out.push(s);
    i += 3 + n;
  }
  return out;
}

/** Text of one caption block: the last string of its FlatBuffer (after the style keys and the font name). */
export function decodeCaptionText(base64: string): string | null {
  let buf: Buffer;
  try {
    buf = Buffer.from(base64.trim(), "base64");
  } catch {
    return null;
  }
  const strs = flatStrings(buf).filter((s) => s !== "AnimationType");
  if (!strs.length) return null;
  return strs[strs.length - 1].replace(/\r\n?/g, "\n");
}

/**
 * Caption tracks of one sequence in project XML. sequenceId picks the sequence (its ObjectUID);
 * without it, or when no sequence has that UID, the file must hold exactly one sequence.
 */
export function captionTracksFromProjectXml(xml: string, sequenceId?: string): { sequence_name: string | null; tracks: ProjectCaptionTrack[] } {
  const seqs = [...xml.matchAll(/<Sequence ObjectUID="([0-9a-fA-F-]{36})"/g)].map((m) => m[1]);
  let uid = sequenceId && seqs.includes(sequenceId) ? sequenceId : null;
  if (!uid) {
    if (seqs.length !== 1) throw new Error(`Expected one sequence in the exported project, found ${seqs.length}.`);
    uid = seqs[0];
  }
  const seqEl = objectElement(xml, "ObjectUID", uid, "Sequence");
  if (!seqEl) throw new Error("Sequence element not found in the exported project.");
  const name = /<Name>([^<]*)<\/Name>\s*<PreviewFormatIdentifier>/.exec(seqEl)?.[1] ?? /<Name>([^<]*)<\/Name>/.exec(seqEl.slice(seqEl.lastIndexOf("</TrackGroups>")))?.[1] ?? null;
  // Binary payloads are stored once: later elements with the same BinaryHash are empty.
  const binaries = new Map<string, string>();
  for (const m of xml.matchAll(/<[A-Za-z]+ Encoding="base64" BinaryHash="([^"]+)">([^<]*)</g)) {
    if (m[2].trim() && !binaries.has(m[1])) binaries.set(m[1], m[2]);
  }
  const blockText = (block: string): string | null => {
    const m = /<FormattedTextData([^>]*?)(\/?)>([^<]*)/.exec(block);
    if (!m) return null;
    const hash = /BinaryHash="([^"]+)"/.exec(m[1])?.[1];
    const inline = m[2] ? "" : m[3].trim();
    const data = inline || (hash ? binaries.get(hash) : undefined);
    return data ? decodeCaptionText(data) : null;
  };
  const groupRefs = [...seqEl.matchAll(/<Second ObjectRef="(\d+)"\/>/g)].map((m) => m[1]);
  const tracks: ProjectCaptionTrack[] = [];
  for (const ref of groupRefs) {
    const group = objectElement(xml, "ObjectID", ref, "DataTrackGroup");
    if (!group) continue;
    const trackRefs = [...group.matchAll(/<Track Index="(\d+)" ObjectURef="([0-9a-fA-F-]{36})"\/>/g)].map((m) => ({ index: Number(m[1]), uid: m[2] })).sort((a, b) => a.index - b.index);
    for (const tr of trackRefs) {
      const track = objectElement(xml, "ObjectUID", tr.uid, "CaptionDataClipTrack");
      if (!track) continue;
      const itemRefs = [...track.matchAll(/<TrackItem Index="(\d+)" ObjectRef="(\d+)"\/>/g)].map((m) => ({ index: Number(m[1]), ref: m[2] })).sort((a, b) => a.index - b.index);
      const captions: ProjectCaption[] = [];
      for (const it of itemRefs) {
        const item = objectElement(xml, "ObjectID", it.ref, "CaptionDataClipTrackItem");
        if (!item) continue;
        const start = Number(/<Start>(-?\d+)<\/Start>/.exec(item)?.[1] ?? NaN);
        const end = Number(/<End>(-?\d+)<\/End>/.exec(item)?.[1] ?? NaN);
        const texts = [...item.matchAll(/<BlockVectorItem Index="\d+" ObjectRef="(\d+)"\/>/g)].map((m) => {
          const block = objectElement(xml, "ObjectID", m[1], "Block");
          return block ? blockText(block) : null;
        });
        const decoded = texts.filter((x): x is string => x !== null);
        captions.push({ start: r3(start / TICKS), end: r3(end / TICKS), text: decoded.length ? decoded.join("\n") : null });
      }
      tracks.push({ index: tracks.length, captions });
    }
  }
  return { sequence_name: name, tracks };
}
