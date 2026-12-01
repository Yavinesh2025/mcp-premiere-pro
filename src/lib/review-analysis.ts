/**
 * Pure analysis for the "review" group. Input is what host/82_review.jsx returns
 * (review_read_sequence / review_read_project); everything here is unit-testable without Premiere.
 */

export interface RvClip {
  clip_id: string;
  name: string;
  track_type: "video" | "audio";
  track_index: number;
  clip_index: number;
  start: number;
  end: number;
  in_point: number;
  out_point: number;
  disabled: boolean;
  speed: number;
  reversed: boolean;
  item_id: string | null;
  linked: string[];
}

export interface RvTrack {
  track_type: "video" | "audio";
  track_index: number;
  name: string;
  locked?: boolean;
  muted?: boolean;
  clips: RvClip[];
}

export interface RvItem {
  item_id: string;
  name: string;
  media_path: string | null;
  offline: boolean;
  is_sequence: boolean;
  video_in: number | null;
  video_out: number | null;
  audio_in: number | null;
  audio_out: number | null;
}

export interface RvMarker {
  marker_id: string;
  name: string;
  comments: string;
  type: string;
  start: number;
  end: number;
}

export interface RvSequence {
  sequence_id: string;
  name: string;
  duration: number | null;
  fps: number;
  width: number;
  height: number;
  frame_duration: number;
  settings: {
    frame_width: number;
    frame_height: number;
    fps: number;
    pixel_aspect_ratio: string;
    field_type_id: number;
    audio_sample_rate: number;
    audio_channel_type_id: number;
    audio_channel_count: number;
  };
  tracks: RvTrack[];
  markers: RvMarker[];
  items: RvItem[];
}

export type Severity = "error" | "warning" | "info";

export interface Issue {
  type: string;
  severity: Severity;
  time: number | null;
  end: number | null;
  track_type: "video" | "audio" | null;
  track_index: number | null;
  track: string | null;
  clip_id: string | null;
  clip_name: string | null;
  message: string;
  suggested_fix: string;
  details?: Record<string, unknown>;
}

export const AUDIT_CHECKS = ["gaps", "overlaps", "flash_frames", "disabled", "offline", "past_media_end", "empty_tracks", "sync", "unnamed_markers"] as const;
export type AuditCheck = (typeof AUDIT_CHECKS)[number];

export interface AuditOptions {
  checks?: AuditCheck[];
  min_gap_seconds?: number;
  flash_frame_max_frames?: number;
  sync_tolerance_frames?: number;
}

const r = (n: number) => Math.round(n * 1e6) / 1e6;
const STILL_EXT = /\.(png|jpe?g|tiff?|bmp|gif|psd|ai|eps|tga|exr|dpx|heic|heif|webp|ico)$/i;

export const trackLabel = (type: "video" | "audio", index: number) => `${type === "video" ? "V" : "A"}${index + 1}`;

export function isStill(item: RvItem | undefined): boolean {
  return !!item && !!item.media_path && STILL_EXT.test(item.media_path);
}

export function hasAudio(item: RvItem | undefined): boolean {
  return !!item && !item.is_sequence && item.audio_out !== null && item.audio_in !== null && item.audio_out - item.audio_in > 0;
}

export function sortedClips(track: RvTrack): RvClip[] {
  return [...track.clips].sort((a, b) => a.start - b.start || a.end - b.end);
}

/** True when [from, to] is fully covered by the union of the given ranges. */
export function covered(from: number, to: number, ranges: Array<{ start: number; end: number }>, tol = 1e-6): boolean {
  let cursor = from;
  for (const x of [...ranges].sort((a, b) => a.start - b.start)) {
    if (x.start > cursor + tol) break;
    if (x.end > cursor) cursor = x.end;
    if (cursor >= to - tol) return true;
  }
  return cursor >= to - tol;
}

function syncOffset(v: RvClip, a: RvClip): number {
  return a.start - a.in_point - (v.start - v.in_point);
}

const SEV_RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

export function sortIssues(issues: Issue[]): Issue[] {
  return issues.sort((a, b) => {
    const ta = a.time ?? Number.POSITIVE_INFINITY;
    const tb = b.time ?? Number.POSITIVE_INFINITY;
    if (ta !== tb) return ta - tb;
    if (SEV_RANK[a.severity] !== SEV_RANK[b.severity]) return SEV_RANK[a.severity] - SEV_RANK[b.severity];
    if ((a.track_type ?? "") !== (b.track_type ?? "")) return (a.track_type ?? "") < (b.track_type ?? "") ? 1 : -1;
    return (a.track_index ?? -1) - (b.track_index ?? -1);
  });
}

/** Find problems in one sequence. Returns issues sorted by time (track-less issues last). */
export function auditSequence(seq: RvSequence, opts: AuditOptions = {}): Issue[] {
  const on = new Set<AuditCheck>(opts.checks?.length ? opts.checks : AUDIT_CHECKS);
  const frame = seq.frame_duration > 0 ? seq.frame_duration : 1 / (seq.fps || 30);
  const half = frame / 2;
  const minGap = Math.max(opts.min_gap_seconds ?? 0, half);
  const flashMax = (opts.flash_frame_max_frames ?? 2) * frame + half;
  const syncTol = Math.max((opts.sync_tolerance_frames ?? 0) * frame, 0) + half;
  const items = new Map(seq.items.map((i) => [i.item_id, i]));
  const byId = new Map<string, RvClip>();
  for (const t of seq.tracks) for (const c of t.clips) byId.set(c.clip_id, c);
  const issues: Issue[] = [];
  const base = (c: RvClip) => ({ time: r(c.start), end: r(c.end), track_type: c.track_type, track_index: c.track_index, track: trackLabel(c.track_type, c.track_index), clip_id: c.clip_id, clip_name: c.name });
  const videoClips = seq.tracks.filter((t) => t.track_type === "video").flatMap((t) => t.clips);

  for (const track of seq.tracks) {
    const label = trackLabel(track.track_type, track.track_index);
    const clips = sortedClips(track);
    if (on.has("empty_tracks") && clips.length === 0) {
      issues.push({ type: "empty_track", severity: "info", time: null, end: null, track_type: track.track_type, track_index: track.track_index, track: label, clip_id: null, clip_name: null, message: `${label} has no clips.`, suggested_fix: "delete_track" });
    }
    let cursor: number | null = null;
    let prev: RvClip | null = null;
    for (const c of clips) {
      if (cursor !== null && prev) {
        const gap = c.start - cursor;
        if (on.has("gaps") && gap >= minGap) {
          let severity: Severity = "info";
          if (track.track_type === "video") {
            const others = videoClips.filter((x) => x.clip_id !== c.clip_id && !x.disabled && !(x.track_index === track.track_index));
            severity = covered(cursor, c.start, others) ? "info" : "warning";
          }
          issues.push({
            type: "gap",
            severity,
            time: r(cursor),
            end: r(c.start),
            track_type: track.track_type,
            track_index: track.track_index,
            track: label,
            clip_id: c.clip_id,
            clip_name: c.name,
            message: `${r(gap)} s gap on ${label} before "${c.name}"${severity === "warning" ? " (nothing on other video tracks covers it: black in the program)" : ""}.`,
            suggested_fix: "close_gap_at",
            details: { duration: r(gap), frames: Math.round(gap / frame), before_clip_id: prev.clip_id },
          });
        }
        if (on.has("overlaps") && c.start < cursor - half) {
          issues.push({ type: "overlap", severity: "error", ...base(c), message: `"${c.name}" overlaps "${prev.name}" on ${label} by ${r(cursor - c.start)} s.`, suggested_fix: "move_clip", details: { overlap: r(cursor - c.start), other_clip_id: prev.clip_id } });
        }
      }
      if (cursor === null || c.end > cursor) {
        cursor = c.end;
        prev = c;
      }
      const dur = c.end - c.start;
      const item = c.item_id ? items.get(c.item_id) : undefined;
      if (on.has("flash_frames") && c.track_type === "video" && dur <= flashMax) {
        const frames = Math.round(dur / frame);
        issues.push({ type: "flash_frame", severity: "error", ...base(c), message: `"${c.name}" on ${label} is only ${frames} frame(s) long.`, suggested_fix: "remove_clip", details: { frames, duration: r(dur) } });
      }
      if (on.has("disabled") && c.disabled) {
        issues.push({ type: "disabled_clip", severity: "warning", ...base(c), message: `"${c.name}" on ${label} is disabled (not seen or heard).`, suggested_fix: "set_clip_enabled" });
      }
      if (on.has("offline") && item?.offline) {
        issues.push({ type: "offline_media", severity: "error", ...base(c), message: `"${c.name}" on ${label} uses offline media${item.media_path ? ` (${item.media_path})` : ""}.`, suggested_fix: "replace_clip_media", details: { item_id: item.item_id, media_path: item.media_path } });
      }
      if (on.has("past_media_end") && item && !item.is_sequence && !isStill(item) && !c.reversed) {
        const mediaEnd = c.track_type === "video" ? item.video_out : item.audio_out;
        const speed = Math.abs(c.speed || 1);
        if (mediaEnd !== null && mediaEnd > 0) {
          const played = c.in_point + dur;
          const limit = mediaEnd / speed;
          if (played > limit + half) {
            issues.push({ type: "past_media_end", severity: "warning", ...base(c), message: `"${c.name}" on ${label} runs ${r(played - limit)} s past the end of its media.`, suggested_fix: "trim_clip_end", details: { over_by: r(played - limit), media_end: r(limit) } });
          }
        }
      }
      if (on.has("sync") && c.track_type === "video" && item && hasAudio(item)) {
        const linkedAudio = c.linked.map((id) => byId.get(id)).filter((x): x is RvClip => !!x && x.track_type === "audio" && x.item_id === c.item_id);
        const candidates = linkedAudio.length ? linkedAudio : seq.tracks.filter((t) => t.track_type === "audio").flatMap((t) => t.clips).filter((a) => a.item_id === c.item_id && a.start < c.end - half && a.end > c.start + half);
        if (!candidates.length) {
          issues.push({ type: "audio_missing", severity: "warning", ...base(c), message: `"${c.name}" on ${label} has audio in its source, but no audio clip of it plays with it.`, suggested_fix: "overwrite_clip" });
        } else {
          const offsets = candidates.map((a) => ({ a, off: syncOffset(c, a) }));
          const inSync = offsets.some((o) => Math.abs(o.off) <= syncTol);
          if (!inSync) {
            const worst = offsets.reduce((m, o) => (Math.abs(o.off) < Math.abs(m.off) ? o : m));
            issues.push({
              type: "out_of_sync",
              severity: linkedAudio.length ? "error" : "warning",
              ...base(c),
              message: `"${c.name}" on ${label} is ${r(worst.off)} s (${Math.round(worst.off / frame)} frames) out of sync with its ${linkedAudio.length ? "linked" : "unlinked"} audio on ${trackLabel("audio", worst.a.track_index)}.`,
              suggested_fix: "move_clip",
              details: { offset: r(worst.off), offset_frames: Math.round(worst.off / frame), audio_clip_id: worst.a.clip_id, linked: linkedAudio.length > 0 },
            });
          }
        }
      }
    }
  }
  if (on.has("unnamed_markers")) {
    for (const m of seq.markers) {
      if (!m.name.trim()) {
        issues.push({ type: "unnamed_marker", severity: "info", time: r(m.start), end: r(m.end), track_type: null, track_index: null, track: null, clip_id: null, clip_name: null, message: `Marker at ${r(m.start)} s has no name.`, suggested_fix: "update_marker", details: { marker_id: m.marker_id } });
      }
    }
  }
  return sortIssues(issues);
}

export function summarizeIssues(issues: Issue[]) {
  const by_type: Record<string, number> = {};
  const by_severity: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  for (const i of issues) {
    by_type[i.type] = (by_type[i.type] || 0) + 1;
    by_severity[i.severity]++;
  }
  return { total: issues.length, by_severity, by_type };
}

// ---- media list (EDL-like) -----------------------------------------------------------------

export interface MediaRow {
  event: number;
  track: string;
  track_type: "video" | "audio";
  clip_id: string;
  clip_name: string;
  item_id: string | null;
  source_name: string | null;
  media_path: string | null;
  source_in: number;
  source_out: number;
  timeline_in: number;
  timeline_out: number;
  duration: number;
  speed: number;
  disabled: boolean;
  offline: boolean;
}

export function mediaList(seq: RvSequence, opts: { track_type?: "video" | "audio"; include_disabled?: boolean } = {}): MediaRow[] {
  const items = new Map(seq.items.map((i) => [i.item_id, i]));
  const clips = seq.tracks
    .filter((t) => !opts.track_type || t.track_type === opts.track_type)
    .flatMap((t) => t.clips)
    .filter((c) => opts.include_disabled !== false || !c.disabled)
    .sort((a, b) => a.start - b.start || (a.track_type === b.track_type ? a.track_index - b.track_index : a.track_type === "video" ? -1 : 1));
  return clips.map((c, i) => {
    const it = c.item_id ? items.get(c.item_id) : undefined;
    return {
      event: i + 1,
      track: trackLabel(c.track_type, c.track_index),
      track_type: c.track_type,
      clip_id: c.clip_id,
      clip_name: c.name,
      item_id: c.item_id,
      source_name: it?.name ?? null,
      media_path: it?.media_path ?? null,
      source_in: r(c.in_point),
      source_out: r(c.out_point),
      timeline_in: r(c.start),
      timeline_out: r(c.end),
      duration: r(c.end - c.start),
      speed: c.speed,
      disabled: c.disabled,
      offline: !!it?.offline,
    };
  });
}

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: Array<Record<string, unknown>>, columns: string[]): string {
  return [columns.join(","), ...rows.map((row) => columns.map((c) => csvCell(row[c])).join(","))].join("\r\n") + "\r\n";
}

export const MEDIA_LIST_COLUMNS = ["event", "track", "clip_name", "source_name", "media_path", "source_in", "source_out", "timeline_in", "timeline_out", "duration", "speed", "disabled", "offline", "clip_id", "item_id"];

// ---- edit statistics ---------------------------------------------------------------------

export interface Segment {
  start: number;
  end: number;
  clip_id: string | null;
  name: string | null;
  track_index: number | null;
  item_id: string | null;
}

/** The picture the viewer sees: the top-most enabled video clip at each moment, merged into segments. */
export function programSegments(seq: RvSequence): Segment[] {
  const clips = seq.tracks.filter((t) => t.track_type === "video").flatMap((t) => t.clips).filter((c) => !c.disabled && c.end > c.start);
  if (!clips.length) return [];
  const bounds = [...new Set(clips.flatMap((c) => [c.start, c.end]).concat([0]).map(r))].sort((a, b) => a - b);
  const segs: Segment[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const a = bounds[i];
    const b = bounds[i + 1];
    const mid = (a + b) / 2;
    let top: RvClip | null = null;
    for (const c of clips) {
      if (c.start <= mid && c.end > mid && (!top || c.track_index > top.track_index || (c.track_index === top.track_index && c.start > top.start))) top = c;
    }
    const last = segs[segs.length - 1];
    const id = top ? top.clip_id : null;
    if (last && last.clip_id === id && Math.abs(last.end - a) < 1e-6) {
      last.end = b;
    } else {
      segs.push({ start: a, end: b, clip_id: id, name: top?.name ?? null, track_index: top?.track_index ?? null, item_id: top?.item_id ?? null });
    }
  }
  return segs;
}

export function editStatistics(seq: RvSequence, opts: { top_sources?: number } = {}) {
  const segs = programSegments(seq);
  const shots = segs.filter((s) => s.clip_id !== null);
  const gaps = segs.filter((s) => s.clip_id === null);
  let cuts = 0;
  for (let i = 1; i < segs.length; i++) if (segs[i].clip_id !== null && segs[i - 1].clip_id !== null) cuts++;
  const lengths = shots.map((s) => s.end - s.start);
  const programEnd = segs.length ? segs[segs.length - 1].end : 0;
  const sorted = [...lengths].sort((a, b) => a - b);
  const median = sorted.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) : null;
  const shotOut = (s: Segment | undefined) => (s ? { clip_id: s.clip_id, name: s.name, track: trackLabel("video", s.track_index ?? 0), start: r(s.start), end: r(s.end), duration: r(s.end - s.start) } : null);
  const shortest = shots.reduce<Segment | undefined>((m, s) => (!m || s.end - s.start < m.end - m.start ? s : m), undefined);
  const longest = shots.reduce<Segment | undefined>((m, s) => (!m || s.end - s.start > m.end - m.start ? s : m), undefined);
  const dur = seq.duration ?? programEnd;
  const tracks = seq.tracks.map((t) => {
    const cl = sortedClips(t);
    let used = 0;
    let cursor = -Infinity;
    for (const c of cl) {
      const s = Math.max(c.start, cursor);
      if (c.end > s) used += c.end - s;
      cursor = Math.max(cursor, c.end);
    }
    return { track: trackLabel(t.track_type, t.track_index), track_type: t.track_type, track_index: t.track_index, clips: cl.length, disabled_clips: cl.filter((c) => c.disabled).length, used_seconds: r(used), coverage_percent: dur > 0 ? Math.round((used / dur) * 1000) / 10 : 0 };
  });
  const items = new Map(seq.items.map((i) => [i.item_id, i]));
  const src = new Map<string, { item_id: string; name: string; uses: number; video_uses: number; audio_uses: number; seconds: number }>();
  for (const t of seq.tracks) {
    for (const c of t.clips) {
      if (!c.item_id) continue;
      const e = src.get(c.item_id) ?? { item_id: c.item_id, name: items.get(c.item_id)?.name ?? c.name, uses: 0, video_uses: 0, audio_uses: 0, seconds: 0 };
      e.uses++;
      if (t.track_type === "video") e.video_uses++;
      else e.audio_uses++;
      e.seconds += c.end - c.start;
      src.set(c.item_id, e);
    }
  }
  const top = [...src.values()].map((e) => ({ ...e, seconds: r(e.seconds) })).sort((a, b) => b.seconds - a.seconds || b.uses - a.uses).slice(0, opts.top_sources ?? 10);
  const total = lengths.reduce((a, b) => a + b, 0);
  return {
    sequence_id: seq.sequence_id,
    name: seq.name,
    duration: seq.duration,
    program_end: r(programEnd),
    shot_count: shots.length,
    cut_count: cuts,
    gap_count: gaps.length,
    gap_seconds: r(gaps.reduce((a, s) => a + s.end - s.start, 0)),
    average_shot_length: shots.length ? r(total / shots.length) : null,
    median_shot_length: median === null ? null : r(median),
    shortest_shot: shotOut(shortest),
    longest_shot: shotOut(longest),
    shots_per_minute: programEnd > 0 ? Math.round((shots.length / (programEnd / 60)) * 100) / 100 : null,
    tracks,
    distinct_sources: src.size,
    most_used_sources: top,
  };
}

// ---- project report ------------------------------------------------------------------------

export interface ProjectItemRow extends Partial<RvItem> {
  item_id: string;
  name: string;
  kind: string;
  path: string;
  depth: number;
  children?: number;
}

export interface ProjectRead {
  project_name: string;
  project_path: string;
  items: ProjectItemRow[];
  truncated: boolean;
  sequences: Array<{ sequence_id: string; name: string; duration: number | null; fps: number; width: number; height: number; video_tracks: number; audio_tracks: number; item_id: string | null; clip_count: number }>;
  used_item_ids: string[];
}

export function mediaTypeOf(it: ProjectItemRow): string {
  if (it.kind === "bin" || it.kind === "sequence") return it.kind;
  if (it.media_path && STILL_EXT.test(it.media_path)) return "image";
  const v = (it.video_out ?? 0) - (it.video_in ?? 0) > 0;
  const a = (it.audio_out ?? 0) - (it.audio_in ?? 0) > 0;
  if (v && a) return "video_with_audio";
  if (v) return "video";
  if (a) return "audio";
  return "other";
}

export function projectReport(p: ProjectRead) {
  const used = new Set(p.used_item_ids);
  const by_kind: Record<string, number> = {};
  const by_media_type: Record<string, number> = {};
  let mediaSeconds = 0;
  const offline: Array<{ item_id: string; name: string; path: string; media_path: string | null }> = [];
  const unused: Array<{ item_id: string; name: string; path: string; kind: string }> = [];
  for (const it of p.items) {
    by_kind[it.kind] = (by_kind[it.kind] || 0) + 1;
    const mt = mediaTypeOf(it);
    by_media_type[mt] = (by_media_type[mt] || 0) + 1;
    if (it.kind === "bin" || it.kind === "sequence") continue;
    if (it.offline) offline.push({ item_id: it.item_id, name: it.name, path: it.path, media_path: it.media_path ?? null });
    if (!used.has(it.item_id)) unused.push({ item_id: it.item_id, name: it.name, path: it.path, kind: it.kind });
    if (mt !== "image" && mt !== "other") mediaSeconds += Math.max((it.video_out ?? 0) - (it.video_in ?? 0), (it.audio_out ?? 0) - (it.audio_in ?? 0), 0);
  }
  const bins = p.items.filter((i) => i.kind === "bin").map((b) => ({ item_id: b.item_id, name: b.name, path: b.path, children: b.children ?? 0 }));
  return {
    project_name: p.project_name,
    project_path: p.project_path,
    generated: new Date().toISOString(),
    totals: { items: p.items.length, bins: bins.length, sequences: p.sequences.length, offline: offline.length, unused: unused.length, media_duration_seconds: r(mediaSeconds) },
    by_kind,
    by_media_type,
    bins,
    sequences: p.sequences.map((s) => ({ sequence_id: s.sequence_id, name: s.name, duration: s.duration, width: s.width, height: s.height, fps: s.fps, video_tracks: s.video_tracks, audio_tracks: s.audio_tracks, clip_count: s.clip_count })),
    offline_items: offline,
    unused_items: unused,
    truncated: p.truncated,
  };
}

export type ProjectReport = ReturnType<typeof projectReport>;

const fmtDur = (s: number | null) => {
  if (s === null || !Number.isFinite(s)) return "";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${h ? `${h}:` : ""}${String(m).padStart(h ? 2 : 1, "0")}:${sec.toFixed(2).padStart(5, "0")}`;
};
const mdCell = (v: unknown) => String(v ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

function tables(rep: ProjectReport): Array<{ title: string; head: string[]; rows: unknown[][] }> {
  return [
    { title: "Totals", head: ["Measure", "Value"], rows: [["Items", rep.totals.items], ["Bins", rep.totals.bins], ["Sequences", rep.totals.sequences], ["Offline items", rep.totals.offline], ["Unused items", rep.totals.unused], ["Total media duration", fmtDur(rep.totals.media_duration_seconds)]] },
    { title: "Items by type", head: ["Type", "Count"], rows: Object.entries(rep.by_media_type).map(([k, v]) => [k, v]) },
    { title: "Sequences", head: ["Name", "Duration", "Frame size", "fps", "Tracks (V/A)", "Clips"], rows: rep.sequences.map((s) => [s.name, fmtDur(s.duration), `${s.width}x${s.height}`, s.fps, `${s.video_tracks}/${s.audio_tracks}`, s.clip_count]) },
    { title: "Bins", head: ["Path", "Items"], rows: rep.bins.map((b) => [b.path, b.children]) },
    { title: "Offline items", head: ["Path", "Media path"], rows: rep.offline_items.map((o) => [o.path, o.media_path ?? ""]) },
    { title: "Unused items", head: ["Path", "Kind"], rows: rep.unused_items.map((u) => [u.path, u.kind]) },
  ];
}

export function reportMarkdown(rep: ProjectReport): string {
  const out = [`# Project report: ${rep.project_name}`, "", `Project file: \`${rep.project_path}\`  `, `Generated: ${rep.generated}`, ""];
  for (const t of tables(rep)) {
    out.push(`## ${t.title}`, "");
    if (!t.rows.length) {
      out.push("None.", "");
      continue;
    }
    out.push(`| ${t.head.join(" | ")} |`, `| ${t.head.map(() => "---").join(" | ")} |`);
    for (const row of t.rows) out.push(`| ${row.map(mdCell).join(" | ")} |`);
    out.push("");
  }
  return out.join("\n");
}

const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function reportHtml(rep: ProjectReport): string {
  const parts = [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>Project report: ${esc(rep.project_name)}</title>`,
    "<style>body{font:14px/1.45 system-ui,sans-serif;margin:24px;color:#222;background:#fff}table{border-collapse:collapse;margin:0 0 20px}th,td{border:1px solid #ccc;padding:4px 8px;text-align:left}th{background:#f2f2f2}</style>",
    "</head><body>",
    `<h1>Project report: ${esc(rep.project_name)}</h1>`,
    `<p>Project file: <code>${esc(rep.project_path)}</code><br>Generated: ${esc(rep.generated)}</p>`,
  ];
  for (const t of tables(rep)) {
    parts.push(`<h2>${esc(t.title)}</h2>`);
    if (!t.rows.length) {
      parts.push("<p>None.</p>");
      continue;
    }
    parts.push(`<table><thead><tr>${t.head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>`);
    for (const row of t.rows) parts.push(`<tr>${row.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`);
    parts.push("</tbody></table>");
  }
  parts.push("</body></html>", "");
  return parts.join("\n");
}
