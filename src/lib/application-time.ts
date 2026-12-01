/**
 * Time maths for the `convert_time` tool: seconds <-> frames <-> ticks <-> timecode.
 * Pure functions, no Premiere call, so they can be unit tested.
 *
 * Premiere Pro counts time in ticks: 254016000000 ticks = 1 second. That number divides evenly
 * by every common frame rate, including the NTSC ones (30000/1001 fps -> 8475667200 ticks/frame).
 */

export const TICKS_PER_SECOND = 254016000000n;

export type TimeUnit = "seconds" | "frames" | "ticks" | "timecode";

export class TimeError extends Error {
  code = "BAD_ARGS";
  constructor(message: string) {
    super(message);
    this.name = "TimeError";
  }
}

export interface FrameRate {
  /** Exact rate as a fraction: fps = num / den. */
  num: number;
  den: number;
  /** Frame count per timecode second: 30 for 29.97, 24 for 23.976. */
  base: number;
  /** num / den as a float. */
  fps: number;
}

/**
 * Resolve a frame rate. The NTSC family (23.976, 29.97, 47.952, 59.94, 119.88) is mapped to its
 * exact fraction n*1000/1001; anything else is taken literally.
 */
export function resolveFrameRate(fps: number): FrameRate {
  if (typeof fps !== "number" || !isFinite(fps) || fps <= 0) throw new TimeError("fps must be a positive number.");
  const base = Math.round(fps);
  if (base > 0 && Math.abs(fps - base) > 1e-9 && Math.abs(fps - (base * 1000) / 1001) < 0.011) {
    return { num: base * 1000, den: 1001, base, fps: (base * 1000) / 1001 };
  }
  if (Math.abs(fps - base) <= 1e-9) return { num: base, den: 1, base, fps: base };
  // An unusual fractional rate: keep 6 decimals of precision as a fraction.
  const num = Math.round(fps * 1000000);
  return { num, den: 1000000, base: Math.max(1, Math.round(fps)), fps: num / 1000000 };
}

/** Drop-frame timecode exists only for 29.97 and 59.94 fps. Returns the frames dropped per minute, or 0. */
export function dropFramesPerMinute(rate: FrameRate): number {
  if (rate.den !== 1001) return 0;
  if (rate.base === 30) return 2;
  if (rate.base === 60) return 4;
  return 0;
}

function pad(n: number, width = 2): string {
  const s = String(n);
  return s.length >= width ? s : "0".repeat(width - s.length) + s;
}

/** Frame count -> timecode. Drop-frame uses Premiere's "00;00;00;00" form, non-drop "00:00:00:00". */
export function framesToTimecode(frames: number, rate: FrameRate, dropFrame: boolean): string {
  if (!Number.isInteger(frames) || frames < 0) throw new TimeError("A timecode needs a whole, non-negative frame count.");
  let n = frames;
  const base = rate.base;
  if (dropFrame) {
    const drop = dropFramesPerMinute(rate);
    if (!drop) throw new TimeError("Drop-frame timecode exists only for 29.97 and 59.94 fps.");
    const framesPer10Min = base * 600 - drop * 9;
    const framesPerMin = base * 60 - drop;
    const tens = Math.floor(n / framesPer10Min);
    const rest = n % framesPer10Min;
    n += drop * 9 * tens;
    if (rest > drop) n += drop * Math.floor((rest - drop) / framesPerMin);
  }
  const ff = n % base;
  const totalSeconds = Math.floor(n / base);
  const ss = totalSeconds % 60;
  const mm = Math.floor(totalSeconds / 60) % 60;
  const hh = Math.floor(totalSeconds / 3600);
  const sep = dropFrame ? ";" : ":";
  return [pad(hh), pad(mm), pad(ss), pad(ff, base > 100 ? 3 : 2)].join(sep);
}

export interface ParsedTimecode {
  frames: number;
  /** True when the text used ";" (drop-frame notation). */
  usedDropSeparator: boolean;
}

/** Timecode -> frame count. Accepts "HH:MM:SS:FF", "HH;MM;SS;FF" and "HH:MM:SS;FF". */
export function timecodeToFrames(text: string, rate: FrameRate, dropFrame?: boolean): ParsedTimecode {
  const m = /^\s*(\d+)[:;](\d{1,2})[:;](\d{1,2})[:;.](\d{1,3})\s*$/.exec(String(text));
  if (!m) throw new TimeError(`"${text}" is not a timecode. Expected HH:MM:SS:FF (or HH;MM;SS;FF for drop-frame).`);
  const usedDropSeparator = String(text).indexOf(";") >= 0;
  const drop = dropFrame === undefined ? usedDropSeparator : dropFrame;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = Number(m[3]);
  const ff = Number(m[4]);
  const base = rate.base;
  if (mm > 59 || ss > 59) throw new TimeError(`"${text}": minutes and seconds must be 0-59.`);
  if (ff >= base) throw new TimeError(`"${text}": the frame field must be below ${base} at ${rate.fps.toFixed(3)} fps.`);
  let frames = (hh * 3600 + mm * 60 + ss) * base + ff;
  if (drop) {
    const d = dropFramesPerMinute(rate);
    if (!d) throw new TimeError("Drop-frame timecode exists only for 29.97 and 59.94 fps.");
    if (ss === 0 && ff < d && mm % 10 !== 0) {
      throw new TimeError(`"${text}" does not exist in drop-frame timecode: frames 0-${d - 1} are skipped at the start of every minute not divisible by 10.`);
    }
    const totalMinutes = hh * 60 + mm;
    frames -= d * (totalMinutes - Math.floor(totalMinutes / 10));
  }
  return { frames, usedDropSeparator };
}

export interface ConvertTimeArgs {
  value: number | string;
  from: TimeUnit;
  fps: number;
  drop_frame?: boolean;
}

export interface ConvertTimeResult {
  fps: number;
  fps_fraction: string;
  drop_frame: boolean;
  seconds: number;
  frames: number;
  frame_aligned: boolean;
  ticks: string;
  ticks_per_frame: string;
  timecode: string;
}

function round6(n: number): number {
  return Math.round(n * 1000000) / 1000000;
}

/** Ticks (bigint) -> seconds without losing precision on long durations. */
function ticksToSeconds(ticks: bigint): number {
  const whole = ticks / TICKS_PER_SECOND;
  const rest = ticks % TICKS_PER_SECOND;
  return Number(whole) + Number(rest) / Number(TICKS_PER_SECOND);
}

/**
 * Convert one time value into all four representations.
 * `frames` is the nearest frame; `frame_aligned` says whether the input fell exactly on it.
 * `seconds`, `ticks` describe the input instant itself (not snapped), except when the input was
 * frames or timecode, which are frame-exact by nature.
 */
export function convertTime(args: ConvertTimeArgs): ConvertTimeResult {
  const rate = resolveFrameRate(args.fps);
  const ticksPerFrameNum = TICKS_PER_SECOND * BigInt(rate.den);
  const fpsNum = BigInt(rate.num);
  const frameTicks = (frames: bigint) => (frames * ticksPerFrameNum) / fpsNum;

  let ticks: bigint;
  let dropFrame = args.drop_frame;

  if (args.from === "timecode") {
    if (typeof args.value !== "string") throw new TimeError('value must be a timecode string such as "00:01:00:00" when from is "timecode".');
    const parsed = timecodeToFrames(args.value, rate, args.drop_frame);
    if (dropFrame === undefined) dropFrame = parsed.usedDropSeparator;
    ticks = frameTicks(BigInt(parsed.frames));
  } else if (args.from === "ticks") {
    const text = String(args.value).trim();
    if (!/^\d+$/.test(text)) throw new TimeError("value must be a whole, non-negative number of ticks.");
    ticks = BigInt(text);
  } else {
    const n = typeof args.value === "number" ? args.value : Number(String(args.value).trim());
    if (String(args.value).trim() === "" || !isFinite(n) || n < 0) throw new TimeError(`value must be a non-negative number when from is "${args.from}".`);
    if (args.from === "frames") {
      if (!Number.isInteger(n)) throw new TimeError("value must be a whole number of frames.");
      ticks = frameTicks(BigInt(n));
    } else if (args.from === "seconds") {
      const whole = Math.floor(n);
      ticks = BigInt(whole) * TICKS_PER_SECOND + BigInt(Math.round((n - whole) * Number(TICKS_PER_SECOND)));
    } else {
      throw new TimeError('from must be "seconds", "frames", "ticks" or "timecode".');
    }
  }

  if (dropFrame && !dropFramesPerMinute(rate)) throw new TimeError("Drop-frame timecode exists only for 29.97 and 59.94 fps.");
  const drop = !!dropFrame;

  // Nearest frame: frames = round(ticks * num / (TICKS * den)).
  const scaled = ticks * fpsNum * 2n + ticksPerFrameNum;
  const frames = scaled / (ticksPerFrameNum * 2n);
  const offset = ticks - frameTicks(frames);
  // Seconds are floats, so allow a hair of rounding noise (well under a microsecond).
  const aligned = (offset < 0n ? -offset : offset) <= 100000n;
  if (frames > BigInt(Number.MAX_SAFE_INTEGER)) throw new TimeError("value is too large.");

  return {
    fps: round6(rate.fps),
    fps_fraction: rate.den === 1 ? String(rate.num) : `${rate.num}/${rate.den}`,
    drop_frame: drop,
    seconds: round6(ticksToSeconds(ticks)),
    frames: Number(frames),
    frame_aligned: aligned,
    ticks: ticks.toString(),
    ticks_per_frame: (ticksPerFrameNum / fpsNum).toString(),
    timecode: framesToTimecode(Number(frames), rate, drop),
  };
}
