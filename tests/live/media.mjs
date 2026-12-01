// Test media for the live suite.
//
// Shared originals live in MEDIA_DIR (generated once with ffmpeg, then made read-only). Every run
// works on its own COPIES (stageMedia), so a spec that relinks, overwrites or deletes media can only
// damage its own run, and Premiere never holds the shared originals open.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const TMP_ROOT = path.join(os.tmpdir(), "pmcp-live");
const MEDIA_VERSION = "v2";
export const MEDIA_DIR = path.join(TMP_ROOT, `media-${MEDIA_VERSION}`);

const SEQ_FRAMES = 12;

/** Absolute paths of the media set inside `dir`. */
function layout(dir) {
  return {
    dir,
    video_a: path.join(dir, "video_a.mp4"), // 1280x720 30 fps 6 s, 440 Hz tone
    video_b: path.join(dir, "video_b.mp4"), // 1280x720 30 fps 6 s, 880 Hz tone
    video_c: path.join(dir, "video_c.mp4"), // 1920x1080 30 fps 4 s, no audio
    audio_gaps: path.join(dir, "audio_gaps.wav"), // tone 0-2, silence 2-4, tone 4-6, silence 6-8, tone 8-10
    music: path.join(dir, "music.wav"), // a click every 0.5 s (120 BPM), 10 s
    still: path.join(dir, "still.png"), // 1920x1080 teal
    still_b: path.join(dir, "still_b.png"), // 1920x1080 orange
    image_sequence_dir: path.join(dir, "seq"),
    image_sequence_first: path.join(dir, "seq", "frame_0001.png"), // 12 frames 640x360
    captions: path.join(dir, "captions.srt"),
    lut: path.join(dir, "identity_17.cube"), // 17-point identity LUT (Premiere rejects tiny 2-point LUTs)
    markers_csv: path.join(dir, "markers.csv"),
  };
}

function ff(args) {
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: ["ignore", "ignore", "inherit"] });
}

export function hasFfmpeg() {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Write a file through a temp sibling + rename, so a reader never sees a half-written file. */
function produce(target, make) {
  if (fs.existsSync(target)) return false;
  const ext = path.extname(target);
  const tmp = path.join(path.dirname(target), `.tmp-${crypto.randomBytes(4).toString("hex")}${ext}`);
  try {
    make(tmp);
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return true;
}

const x264 = ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-g", "15"];
const aac = ["-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2"];

const RECIPES = {
  video_a: (o) => ff(["-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=6", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6", ...x264, ...aac, "-shortest", o]),
  video_b: (o) => ff(["-f", "lavfi", "-i", "smptehdbars=size=1280x720:rate=30:duration=6", "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=6", ...x264, ...aac, "-shortest", o]),
  video_c: (o) => ff(["-f", "lavfi", "-i", "testsrc=size=1920x1080:rate=30:duration=4", ...x264, "-an", o]),
  audio_gaps: (o) => ff(["-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=10", "-af", "volume='if(lt(mod(t,4),2),1,0)':eval=frame", "-ac", "2", "-c:a", "pcm_s16le", o]),
  music: (o) => ff(["-f", "lavfi", "-i", "aevalsrc='0.7*sin(2*PI*220*t)*lt(mod(t,0.5),0.06)':s=48000:d=10", "-ac", "2", "-c:a", "pcm_s16le", o]),
  still: (o) => ff(["-f", "lavfi", "-i", "color=c=0x2a9d8f:s=1920x1080", "-frames:v", "1", o]),
  still_b: (o) => ff(["-f", "lavfi", "-i", "color=c=0xe76f51:s=1920x1080", "-frames:v", "1", o]),
  captions: (o) =>
    fs.writeFileSync(
      o,
      ["1", "00:00:00,500 --> 00:00:02,000", "First caption line", "", "2", "00:00:02,500 --> 00:00:04,000", "Second caption line", "", "3", "00:00:04,500 --> 00:00:05,500", "Third caption line", ""].join("\r\n"),
    ),
  lut: (o) => {
    // Standard .cube layout: red changes fastest, then green, then blue.
    const n = 17;
    const lines = ['TITLE "identity 17"', `LUT_3D_SIZE ${n}`, "DOMAIN_MIN 0.0 0.0 0.0", "DOMAIN_MAX 1.0 1.0 1.0"];
    for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) lines.push(`${(r / (n - 1)).toFixed(6)} ${(g / (n - 1)).toFixed(6)} ${(b / (n - 1)).toFixed(6)}`);
    fs.writeFileSync(o, lines.join("\n") + "\n");
  },
  markers_csv: (o) =>
    fs.writeFileSync(o, ["name,time,duration,comment,type", "Intro,0.5,0,first marker,comment", "Middle,2,1,second marker,chapter", "End,4.5,0,third marker,comment", ""].join("\n")),
};

function seqFramesComplete(dir) {
  for (let i = 1; i <= SEQ_FRAMES; i++) {
    if (!fs.existsSync(path.join(dir, `frame_${String(i).padStart(4, "0")}.png`))) return false;
  }
  return true;
}

/** Make every shared original exist (generating only what is missing) and protect it. */
export function ensureMedia() {
  const m = layout(MEDIA_DIR);
  fs.mkdirSync(m.image_sequence_dir, { recursive: true });
  const missing = Object.keys(RECIPES).filter((k) => !fs.existsSync(m[k]));
  const needFrames = !seqFramesComplete(m.image_sequence_dir);
  const needsFfmpeg = missing.some((k) => !["captions", "lut", "markers_csv"].includes(k)) || needFrames;
  if (needsFfmpeg && !hasFfmpeg()) throw new Error("ffmpeg is required to generate the live-test media (install it and make sure it is on PATH).");
  for (const k of missing) produce(m[k], RECIPES[k]);
  if (needFrames) {
    const tmpDir = fs.mkdtempSync(path.join(MEDIA_DIR, ".seq-"));
    try {
      ff(["-f", "lavfi", "-i", "testsrc=size=640x360:rate=12:duration=1", path.join(tmpDir, "frame_%04d.png")]);
      for (const f of fs.readdirSync(tmpDir)) {
        const dest = path.join(m.image_sequence_dir, f);
        if (!fs.existsSync(dest)) fs.renameSync(path.join(tmpDir, f), dest);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  // Read-only originals: a stray overwrite or delete fails loudly instead of silently breaking every run.
  for (const k of Object.keys(RECIPES)) {
    try {
      fs.chmodSync(m[k], 0o444);
    } catch {}
  }
  return m;
}

/** Copy the media set into `<runDir>/media` (writable copies) and return their paths. */
export function stageMedia(runDir) {
  const src = ensureMedia();
  const dst = layout(path.join(runDir, "media"));
  fs.mkdirSync(dst.image_sequence_dir, { recursive: true });
  for (const k of Object.keys(RECIPES)) {
    fs.copyFileSync(src[k], dst[k]);
    fs.chmodSync(dst[k], 0o644);
  }
  for (const f of fs.readdirSync(src.image_sequence_dir)) {
    if (!f.endsWith(".png")) continue;
    const to = path.join(dst.image_sequence_dir, f);
    fs.copyFileSync(path.join(src.image_sequence_dir, f), to);
    fs.chmodSync(to, 0o644);
  }
  return dst;
}

/**
 * Delete old run folders, keeping the newest `keep`. Folders Premiere still has open fail to delete
 * and are simply left for next time.
 */
export function pruneRuns(projectsRoot, keep = 8, exceptDir) {
  let entries;
  try {
    entries = fs
      .readdirSync(projectsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith("run-"))
      .map((d) => path.join(projectsRoot, d.name))
      .filter((p) => p !== exceptDir)
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const dir of entries.slice(keep)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 0 });
      removed++;
    } catch {}
  }
  return removed;
}

if (process.argv[1] && process.argv[1].endsWith("media.mjs")) {
  console.log(JSON.stringify(ensureMedia(), null, 2));
}
