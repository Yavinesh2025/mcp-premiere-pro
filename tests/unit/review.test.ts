import { describe, expect, it } from "vitest";
import { auditSequence, covered, editStatistics, mediaList, projectReport, reportHtml, reportMarkdown, toCsv, type RvClip, type RvSequence } from "../../src/lib/review-analysis.js";
import { checkSpec, DELIVERY_SPECS, parsePar } from "../../src/lib/review-specs.js";

const F = 1 / 30;
let n = 0;
function clip(p: Partial<RvClip> & { start: number; end: number }): RvClip {
  n++;
  return { clip_id: `c${n}`, name: `clip${n}`, track_type: "video", track_index: 0, clip_index: 0, in_point: 0, out_point: p.end - p.start, disabled: false, speed: 1, reversed: false, item_id: "a", linked: [], ...p };
}
function seq(video: RvClip[][], audio: RvClip[][] = [], extra: Partial<RvSequence> = {}): RvSequence {
  return {
    sequence_id: "s",
    name: "S",
    duration: 20,
    fps: 30,
    width: 1920,
    height: 1080,
    frame_duration: F,
    settings: { frame_width: 1920, frame_height: 1080, fps: 30, pixel_aspect_ratio: "1:1", field_type_id: 0, audio_sample_rate: 48000, audio_channel_type_id: 1, audio_channel_count: 2 },
    tracks: [...video.map((clips, i) => ({ track_type: "video" as const, track_index: i, name: `V${i + 1}`, clips: clips.map((c) => ({ ...c, track_type: "video" as const, track_index: i })) })), ...audio.map((clips, i) => ({ track_type: "audio" as const, track_index: i, name: `A${i + 1}`, clips: clips.map((c) => ({ ...c, track_type: "audio" as const, track_index: i })) }))],
    markers: [],
    items: [
      { item_id: "a", name: "a.mp4", media_path: "C:/m/a.mp4", offline: false, is_sequence: false, video_in: 0, video_out: 10, audio_in: 0, audio_out: 10 },
      { item_id: "silent", name: "s.mp4", media_path: "C:/m/s.mp4", offline: true, is_sequence: false, video_in: 0, video_out: 4, audio_in: 0, audio_out: 0 },
    ],
    ...extra,
  };
}
const types = (s: RvSequence, o = {}) => auditSequence(s, o).map((i) => `${i.type}@${i.track}`);

describe("auditSequence", () => {
  it("finds gaps, flash frames, overlaps, disabled, offline and past-end clips", () => {
    const s = seq([[clip({ start: 0, end: 2, item_id: "silent" }), clip({ start: 3, end: 3 + 2 * F, item_id: "silent" }), clip({ start: 3.05, end: 5, item_id: "silent", disabled: true }), clip({ start: 6, end: 11, item_id: "silent" })]]);
    const t = types(s);
    expect(t).toContain("gap@V1");
    expect(t).toContain("flash_frame@V1");
    expect(t).toContain("overlap@V1");
    expect(t).toContain("disabled_clip@V1");
    expect(t.filter((x) => x === "offline_media@V1")).toHaveLength(4);
    expect(t).toContain("past_media_end@V1");
    expect(t).not.toContain("audio_missing@V1");
  });
  it("rates a gap covered by another video track as info", () => {
    const s = seq([[clip({ start: 0, end: 2 }), clip({ start: 3, end: 5 })], [clip({ start: 1, end: 4 })]], [[clip({ start: 0, end: 5 })]]);
    const gap = auditSequence(s, { checks: ["gaps"] }).find((i) => i.track === "V1");
    expect(gap?.severity).toBe("info");
  });
  it("reports linked audio out of sync, and missing audio", () => {
    const v = clip({ start: 0, end: 5 });
    const a = clip({ start: 5 * F, end: 5 + 5 * F });
    v.linked = [a.clip_id];
    a.linked = [v.clip_id];
    const lonely = clip({ start: 10, end: 12, in_point: 3 });
    const s = seq([[v, lonely]], [[a]]);
    const issues = auditSequence(s, { checks: ["sync"] });
    expect(issues.map((i) => i.type)).toEqual(["out_of_sync", "audio_missing"]);
    expect(issues[0].details?.offset_frames).toBe(5);
    expect(auditSequence(s, { checks: ["sync"], sync_tolerance_frames: 5 }).map((i) => i.type)).toEqual(["audio_missing"]);
  });
  it("reports empty tracks and unnamed markers, sorted by time with track-less issues last", () => {
    const s = seq([[clip({ start: 0, end: 5 })], []], [[clip({ start: 0, end: 5 })]], { markers: [{ marker_id: "m", name: " ", comments: "", type: "Comment", start: 2, end: 2 }] });
    expect(types(s)).toEqual(["unnamed_marker@null", "empty_track@V2"]);
  });
  it("covered() merges ranges", () => {
    expect(covered(1, 4, [{ start: 0, end: 2 }, { start: 2, end: 5 }])).toBe(true);
    expect(covered(1, 4, [{ start: 0, end: 2 }, { start: 2.5, end: 5 }])).toBe(false);
  });
});

describe("statistics and lists", () => {
  it("measures the program picture", () => {
    const s = seq([[clip({ start: 0, end: 6 }), clip({ start: 6, end: 12, item_id: "b" }), clip({ start: 13, end: 17 })], [clip({ start: 2, end: 3, item_id: "b" })]]);
    const r = editStatistics(s);
    expect(r.shot_count).toBe(5);
    expect(r.gap_count).toBe(1);
    expect(r.cut_count).toBe(3);
    expect(r.shortest_shot?.duration).toBe(1);
  });
  it("builds an EDL-like list and CSV", () => {
    const s = seq([[clip({ start: 2, end: 4, name: 'he said "hi", ok' }), clip({ start: 0, end: 2 })]], [[clip({ start: 0, end: 4 })]]);
    const rows = mediaList(s);
    expect(rows.map((r) => `${r.track}@${r.timeline_in}`)).toEqual(["V1@0", "A1@0", "V1@2"]);
    const csv = toCsv(rows as never, ["event", "clip_name"]);
    expect(csv.split("\r\n")[3]).toBe('3,"he said ""hi"", ok"');
  });
  it("summarises a project", () => {
    const rep = projectReport({
      project_name: "P",
      project_path: "C:/p.prproj",
      truncated: false,
      used_item_ids: ["a"],
      sequences: [{ sequence_id: "s", name: "S", duration: 10, fps: 25, width: 1920, height: 1080, video_tracks: 3, audio_tracks: 3, item_id: "x", clip_count: 2 }],
      items: [
        { item_id: "b1", name: "Bin", kind: "bin", path: "Bin", depth: 0, children: 2 },
        { item_id: "a", name: "a.mp4", kind: "clip", path: "Bin/a.mp4", depth: 1, media_path: "a.mp4", video_in: 0, video_out: 6, audio_in: 0, audio_out: 6 },
        { item_id: "i", name: "i.png", kind: "clip", path: "Bin/i.png", depth: 1, media_path: "i.png", offline: true, video_in: 0, video_out: 3, audio_in: 0, audio_out: 0 },
      ],
    });
    expect(rep.totals).toMatchObject({ bins: 1, offline: 1, unused: 1, media_duration_seconds: 6 });
    expect(rep.by_media_type).toMatchObject({ bin: 1, video_with_audio: 1, image: 1 });
    expect(reportMarkdown(rep)).toContain("| S | 0:10.00 | 1920x1080 | 25 | 3/3 | 2 |");
    expect(reportHtml(rep)).toContain("<td>Bin/i.png</td>");
  });
});

describe("delivery specs", () => {
  const facts = { frame_width: 1920, frame_height: 1080, fps: 29.97003, pixel_aspect_ratio: "1:1", field_type_id: 0, audio_sample_rate: 48000, audio_channel_count: 2, duration: 100 };
  it("passes a matching target and fails the right fields", () => {
    expect(checkSpec(facts, DELIVERY_SPECS.youtube_1080p).pass).toBe(true);
    const b = checkSpec(facts, DELIVERY_SPECS.broadcast_hd_25i);
    expect(b.checks.filter((c) => !c.pass).map((c) => c.field)).toEqual(["fps", "field_order"]);
    expect(checkSpec(facts, DELIVERY_SPECS.instagram_reel).checks.filter((c) => !c.pass).map((c) => c.field)).toEqual(["frame_width", "frame_height"]);
  });
  it("parses pixel aspect ratios", () => {
    expect(parsePar("10:11")).toBeCloseTo(0.909, 3);
    expect(parsePar("1.0")).toBe(1);
  });
});
