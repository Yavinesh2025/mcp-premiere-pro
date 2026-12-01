import { describe, expect, it } from "vitest";
import {
  convertTime,
  dropFramesPerMinute,
  framesToTimecode,
  resolveFrameRate,
  TICKS_PER_SECOND,
  TimeError,
  timecodeToFrames,
} from "../../src/lib/application-time.js";
import { tools } from "../../src/tools/application.js";

const r2997 = resolveFrameRate(29.97);
const r5994 = resolveFrameRate(59.94);
const r25 = resolveFrameRate(25);

/** Assert that `fn` throws a TimeError (code BAD_ARGS) whose message contains `text`. */
function expectTimeError(fn: () => unknown, text?: string | RegExp) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(TimeError);
  expect((caught as TimeError).code).toBe("BAD_ARGS");
  expect((caught as TimeError).name).toBe("TimeError");
  if (text !== undefined) expect((caught as TimeError).message).toMatch(text);
}

describe("TICKS_PER_SECOND", () => {
  it("is Premiere's 254016000000 and divides evenly by the NTSC frame duration", () => {
    expect(TICKS_PER_SECOND).toBe(254016000000n);
    expect((TICKS_PER_SECOND * 1001n) % 30000n).toBe(0n);
    expect((TICKS_PER_SECOND * 1001n) / 30000n).toBe(8475667200n);
    expect((TICKS_PER_SECOND * 1001n) % 24000n).toBe(0n);
    expect((TICKS_PER_SECOND * 1001n) % 60000n).toBe(0n);
  });
});

describe("resolveFrameRate", () => {
  it("maps the NTSC family to exact n*1000/1001 fractions", () => {
    expect(resolveFrameRate(29.97)).toEqual({ num: 30000, den: 1001, base: 30, fps: 30000 / 1001 });
    expect(resolveFrameRate(23.976)).toEqual({ num: 24000, den: 1001, base: 24, fps: 24000 / 1001 });
    expect(resolveFrameRate(59.94)).toEqual({ num: 60000, den: 1001, base: 60, fps: 60000 / 1001 });
    expect(resolveFrameRate(47.952)).toMatchObject({ num: 48000, den: 1001, base: 48 });
    expect(resolveFrameRate(119.88)).toMatchObject({ num: 120000, den: 1001, base: 120 });
    // Two-decimal spellings are close enough (within 0.011) to count as NTSC.
    expect(resolveFrameRate(23.98)).toMatchObject({ num: 24000, den: 1001 });
    expect(resolveFrameRate(30000 / 1001)).toMatchObject({ num: 30000, den: 1001 });
  });

  it("keeps integer rates as n/1", () => {
    for (const fps of [1, 24, 25, 30, 50, 60, 120, 1000]) expect(resolveFrameRate(fps)).toEqual({ num: fps, den: 1, base: fps, fps });
  });

  it("keeps other fractional rates to 6 decimals and never lets base fall below 1", () => {
    expect(resolveFrameRate(12.5)).toEqual({ num: 12500000, den: 1000000, base: 13, fps: 12.5 });
    expect(resolveFrameRate(0.4)).toEqual({ num: 400000, den: 1000000, base: 1, fps: 0.4 });
    expect(resolveFrameRate(29.5)).toMatchObject({ den: 1000000, fps: 29.5 });
  });

  it("rejects zero, negative, non-finite and non-number rates", () => {
    for (const bad of [0, -25, Number.NaN, Infinity, -Infinity, "30", null, undefined]) {
      expectTimeError(() => resolveFrameRate(bad as never), "fps must be a positive number");
    }
  });
});

describe("dropFramesPerMinute", () => {
  it("is 2 for 29.97, 4 for 59.94 and 0 for everything else", () => {
    expect(dropFramesPerMinute(r2997)).toBe(2);
    expect(dropFramesPerMinute(r5994)).toBe(4);
    expect(dropFramesPerMinute(resolveFrameRate(23.976))).toBe(0);
    expect(dropFramesPerMinute(resolveFrameRate(119.88))).toBe(0);
    expect(dropFramesPerMinute(resolveFrameRate(30))).toBe(0);
    expect(dropFramesPerMinute(resolveFrameRate(60))).toBe(0);
    expect(dropFramesPerMinute(r25)).toBe(0);
  });
});

describe("framesToTimecode", () => {
  it("writes non-drop timecode with colons", () => {
    expect(framesToTimecode(0, r25, false)).toBe("00:00:00:00");
    expect(framesToTimecode(24, r25, false)).toBe("00:00:00:24");
    expect(framesToTimecode(25, r25, false)).toBe("00:00:01:00");
    expect(framesToTimecode(90000, r25, false)).toBe("01:00:00:00");
    expect(framesToTimecode(25 * 3600 * 100, r25, false)).toBe("100:00:00:00");
    // 29.97 non-drop counts 30 labels per second, so 1800 frames read as exactly one minute.
    expect(framesToTimecode(1800, r2997, false)).toBe("00:01:00:00");
  });

  it("matches the 29.97 drop-frame reference values", () => {
    expect(framesToTimecode(0, r2997, true)).toBe("00;00;00;00");
    expect(framesToTimecode(1799, r2997, true)).toBe("00;00;59;29");
    expect(framesToTimecode(1800, r2997, true)).toBe("00;01;00;02");
    expect(framesToTimecode(3597, r2997, true)).toBe("00;01;59;29");
    expect(framesToTimecode(3598, r2997, true)).toBe("00;02;00;02");
    expect(framesToTimecode(17981, r2997, true)).toBe("00;09;59;29");
    expect(framesToTimecode(17982, r2997, true)).toBe("00;10;00;00");
    // Minute 10 is not dropped: 10;00;00 and 10;00;01 both exist.
    expect(framesToTimecode(17983, r2997, true)).toBe("00;10;00;01");
    expect(framesToTimecode(17984, r2997, true)).toBe("00;10;00;02");
    expect(framesToTimecode(19782, r2997, true)).toBe("00;11;00;02");
    expect(framesToTimecode(107892, r2997, true)).toBe("01;00;00;00");
    expect(framesToTimecode(107892 * 24, r2997, true)).toBe("24;00;00;00");
  });

  it("matches the 59.94 drop-frame reference values (4 frames dropped per minute)", () => {
    expect(framesToTimecode(3599, r5994, true)).toBe("00;00;59;59");
    expect(framesToTimecode(3600, r5994, true)).toBe("00;01;00;04");
    expect(framesToTimecode(7196, r5994, true)).toBe("00;02;00;04");
    expect(framesToTimecode(35964, r5994, true)).toBe("00;10;00;00");
    expect(framesToTimecode(215784, r5994, true)).toBe("01;00;00;00");
  });

  it("pads the frame field to 3 digits above 100 fps", () => {
    const r120 = resolveFrameRate(120);
    expect(framesToTimecode(121, r120, false)).toBe("00:00:01:001");
    expect(framesToTimecode(999, resolveFrameRate(1000), false)).toBe("00:00:00:999");
  });

  it("rejects negative or fractional frame counts and drop-frame at rates without it", () => {
    expectTimeError(() => framesToTimecode(-1, r25, false), "non-negative frame count");
    expectTimeError(() => framesToTimecode(1.5, r25, false), "non-negative frame count");
    expectTimeError(() => framesToTimecode(Number.NaN, r25, false), "non-negative frame count");
    expectTimeError(() => framesToTimecode(10, r25, true), "only for 29.97 and 59.94");
    expectTimeError(() => framesToTimecode(10, resolveFrameRate(23.976), true), "only for 29.97 and 59.94");
    expectTimeError(() => framesToTimecode(10, resolveFrameRate(30), true), "only for 29.97 and 59.94");
  });
});

describe("timecodeToFrames", () => {
  it("parses non-drop timecode", () => {
    expect(timecodeToFrames("00:00:00:00", r25)).toEqual({ frames: 0, usedDropSeparator: false });
    expect(timecodeToFrames("01:00:00:00", r25)).toEqual({ frames: 90000, usedDropSeparator: false });
    expect(timecodeToFrames("100:00:00:00", r25).frames).toBe(9000000);
    expect(timecodeToFrames("  00:00:01:12 ", r25).frames).toBe(37);
    expect(timecodeToFrames("0:0:1:2", r25).frames).toBe(27);
    // A "." before the frame field is accepted.
    expect(timecodeToFrames("00:00:01.12", r25)).toEqual({ frames: 37, usedDropSeparator: false });
    expect(timecodeToFrames("00:00:00:100", resolveFrameRate(120)).frames).toBe(100);
  });

  it("treats a ';' as drop-frame by default and matches the 29.97 reference values", () => {
    expect(timecodeToFrames("00;01;00;02", r2997)).toEqual({ frames: 1800, usedDropSeparator: true });
    expect(timecodeToFrames("00:01:00;02", r2997)).toEqual({ frames: 1800, usedDropSeparator: true });
    expect(timecodeToFrames("00;00;59;29", r2997).frames).toBe(1799);
    expect(timecodeToFrames("00;10;00;00", r2997).frames).toBe(17982);
    expect(timecodeToFrames("00:10:00;00", r2997).frames).toBe(17982);
    expect(timecodeToFrames("00;10;00;01", r2997).frames).toBe(17983);
    expect(timecodeToFrames("01;00;00;00", r2997).frames).toBe(107892);
  });

  it("matches the 59.94 drop-frame reference values", () => {
    expect(timecodeToFrames("00;01;00;04", r5994).frames).toBe(3600);
    expect(timecodeToFrames("00;10;00;00", r5994).frames).toBe(35964);
    expect(timecodeToFrames("01;00;00;00", r5994).frames).toBe(215784);
  });

  it("lets an explicit dropFrame flag override the separator", () => {
    expect(timecodeToFrames("00;01;00;02", r2997, false)).toEqual({ frames: 1802, usedDropSeparator: true });
    expect(timecodeToFrames("00:01:00:02", r2997, true)).toEqual({ frames: 1800, usedDropSeparator: false });
    expect(timecodeToFrames("00:01:00:02", r2997)).toEqual({ frames: 1802, usedDropSeparator: false });
  });

  it("rejects labels that drop-frame skips", () => {
    for (const tc of ["00;01;00;00", "00;01;00;01", "00;09;00;01", "01;01;00;00"]) {
      expectTimeError(() => timecodeToFrames(tc, r2997), "does not exist in drop-frame");
    }
    for (const tc of ["00;01;00;00", "00;01;00;03"]) expectTimeError(() => timecodeToFrames(tc, r5994), "does not exist in drop-frame");
    // Minutes divisible by 10 keep their first frames.
    expect(timecodeToFrames("00;20;00;00", r2997).frames).toBe(17982 * 2);
  });

  it("rejects malformed text and out-of-range fields", () => {
    for (const bad of ["", "abc", "1:2:3", "00:00:00:00:00", "-00:00:01:00", "00:00:01:1234", "00:000:01:00", "aa:bb:cc:dd"]) {
      expectTimeError(() => timecodeToFrames(bad, r25), "is not a timecode");
    }
    expectTimeError(() => timecodeToFrames("00:60:00:00", r25), "0-59");
    expectTimeError(() => timecodeToFrames("00:00:60:00", r25), "0-59");
    expectTimeError(() => timecodeToFrames("00:00:00:25", r25), "below 25");
    expectTimeError(() => timecodeToFrames("00:00:00:30", r2997), "below 30");
    expectTimeError(() => timecodeToFrames("00;00;01;00", r25), "only for 29.97 and 59.94");
    expectTimeError(() => timecodeToFrames("00:00:01:00", resolveFrameRate(23.976), true), "only for 29.97 and 59.94");
  });

  it("round-trips every frame of the first 25 minutes through drop-frame timecode", () => {
    for (const rate of [r2997, r5994]) {
      const max = rate.base === 30 ? 45000 : 90000;
      for (let f = 0; f < max; f++) {
        const tc = framesToTimecode(f, rate, true);
        expect(timecodeToFrames(tc, rate).frames).toBe(f);
      }
    }
  });

  it("round-trips large drop-frame values (around 23:59:59)", () => {
    const last2997 = 107892 * 24 - 1;
    expect(framesToTimecode(last2997, r2997, true)).toBe("23;59;59;29");
    for (const f of [last2997 - 5000, last2997 - 1, last2997, last2997 + 1]) expect(timecodeToFrames(framesToTimecode(f, r2997, true), r2997).frames).toBe(f);
  });
});

describe("convertTime", () => {
  it("converts seconds at an integer rate", () => {
    expect(convertTime({ value: 1, from: "seconds", fps: 25 })).toEqual({
      fps: 25,
      fps_fraction: "25",
      drop_frame: false,
      seconds: 1,
      frames: 25,
      frame_aligned: true,
      ticks: "254016000000",
      ticks_per_frame: "10160640000",
      timecode: "00:00:01:00",
    });
  });

  it("converts drop-frame timecode at 29.97 to exact ticks and seconds", () => {
    const r = convertTime({ value: "00;01;00;02", from: "timecode", fps: 29.97 });
    expect(r).toEqual({
      fps: 29.97003,
      fps_fraction: "30000/1001",
      drop_frame: true,
      seconds: 60.06,
      frames: 1800,
      frame_aligned: true,
      ticks: (1800n * 8475667200n).toString(),
      ticks_per_frame: "8475667200",
      timecode: "00;01;00;02",
    });
  });

  it("writes drop-frame timecode from frames when asked", () => {
    const r = convertTime({ value: 17982, from: "frames", fps: 29.97, drop_frame: true });
    expect(r.timecode).toBe("00;10;00;00");
    expect(r.seconds).toBe(599.9994);
    expect(r.ticks).toBe((17982n * 8475667200n).toString());
    const r59 = convertTime({ value: 215784, from: "frames", fps: 59.94, drop_frame: true });
    expect(r59.timecode).toBe("01;00;00;00");
    expect(r59.ticks_per_frame).toBe("4237833600");
  });

  it("uses non-drop when the timecode has colons, and an explicit drop_frame=false overrides ';'", () => {
    expect(convertTime({ value: "00:01:00:00", from: "timecode", fps: 29.97 })).toMatchObject({ drop_frame: false, frames: 1800, timecode: "00:01:00:00" });
    expect(convertTime({ value: "00;01;00;02", from: "timecode", fps: 29.97, drop_frame: false })).toMatchObject({
      drop_frame: false,
      frames: 1802,
      timecode: "00:01:00:02",
    });
  });

  it("converts ticks given as a number or a digit string", () => {
    expect(convertTime({ value: "254016000000", from: "ticks", fps: 24 })).toMatchObject({ seconds: 1, frames: 24, frame_aligned: true, timecode: "00:00:01:00" });
    expect(convertTime({ value: 0, from: "ticks", fps: 24 })).toMatchObject({ seconds: 0, frames: 0, ticks: "0", timecode: "00:00:00:00" });
    expect(convertTime({ value: " 508032000000 ", from: "ticks", fps: 30 })).toMatchObject({ seconds: 2, frames: 60 });
  });

  it("keeps precision for very long tick counts", () => {
    // 1000 hours in ticks: beyond 2^53, so it must stay a bigint until the end.
    const ticks = (TICKS_PER_SECOND * 3600000n).toString();
    const r = convertTime({ value: ticks, from: "ticks", fps: 25 });
    expect(r.ticks).toBe(ticks);
    expect(r.seconds).toBe(3600000);
    expect(r.frames).toBe(90000000);
    expect(r.timecode).toBe("1000:00:00:00");
  });

  it("reports the nearest frame and frame_aligned=false between frames", () => {
    const half = convertTime({ value: 0.02, from: "seconds", fps: 25 });
    expect(half).toMatchObject({ frames: 1, frame_aligned: false, seconds: 0.02, ticks: "5080320000" });
    const justBelow = convertTime({ value: 0.019, from: "seconds", fps: 25 });
    expect(justBelow).toMatchObject({ frames: 0, frame_aligned: false });
    expect(convertTime({ value: 0.04, from: "seconds", fps: 25 })).toMatchObject({ frames: 1, frame_aligned: true });
  });

  it("accepts float seconds that land on an NTSC frame", () => {
    // 30 frames at 29.97 last exactly 1.001 s.
    const r = convertTime({ value: 1.001, from: "seconds", fps: 29.97 });
    expect(r).toMatchObject({ frames: 30, frame_aligned: true, ticks: (30n * 8475667200n).toString(), timecode: "00:00:01:00" });
    // At 23.976, 24 frames last 1.001 s as well.
    expect(convertTime({ value: 1.001, from: "seconds", fps: 23.976 })).toMatchObject({ frames: 24, frame_aligned: true, fps_fraction: "24000/1001" });
  });

  it("accepts numeric strings for seconds and frames", () => {
    expect(convertTime({ value: "1.5", from: "seconds", fps: 30 })).toMatchObject({ frames: 45, timecode: "00:00:01:15" });
    expect(convertTime({ value: " 50 ", from: "frames", fps: 25 })).toMatchObject({ seconds: 2 });
  });

  it("rejects bad values with TimeError", () => {
    expectTimeError(() => convertTime({ value: 60, from: "timecode", fps: 25 }), "timecode string");
    expectTimeError(() => convertTime({ value: "-5", from: "ticks", fps: 25 }), "whole, non-negative number of ticks");
    expectTimeError(() => convertTime({ value: "1.5", from: "ticks", fps: 25 }), "whole, non-negative number of ticks");
    expectTimeError(() => convertTime({ value: "", from: "ticks", fps: 25 }), "whole, non-negative number of ticks");
    expectTimeError(() => convertTime({ value: -1, from: "seconds", fps: 25 }), "non-negative number");
    expectTimeError(() => convertTime({ value: "", from: "seconds", fps: 25 }), "non-negative number");
    expectTimeError(() => convertTime({ value: "  ", from: "frames", fps: 25 }), "non-negative number");
    expectTimeError(() => convertTime({ value: "abc", from: "seconds", fps: 25 }), "non-negative number");
    expectTimeError(() => convertTime({ value: Infinity, from: "seconds", fps: 25 }), "non-negative number");
    expectTimeError(() => convertTime({ value: Number.NaN, from: "frames", fps: 25 }), "non-negative number");
    expectTimeError(() => convertTime({ value: 1.5, from: "frames", fps: 25 }), "whole number of frames");
    expectTimeError(() => convertTime({ value: 1, from: "minutes" as never, fps: 25 }), "from must be");
    expectTimeError(() => convertTime({ value: 1, from: "seconds", fps: 0 }), "fps must be a positive number");
    expectTimeError(() => convertTime({ value: 1, from: "seconds", fps: 25, drop_frame: true }), "only for 29.97 and 59.94");
    expectTimeError(() => convertTime({ value: "00;00;01;00", from: "timecode", fps: 25 }), "only for 29.97 and 59.94");
    expectTimeError(() => convertTime({ value: "00;01;00;00", from: "timecode", fps: 29.97 }), "does not exist in drop-frame");
    expectTimeError(() => convertTime({ value: "9".repeat(40), from: "ticks", fps: 1000 }), "too large");
  });
});

describe("convert_time tool handler", () => {
  it("is pure arithmetic: it returns convertTime's result without calling the host", async () => {
    const def = tools.find((t) => t.name === "convert_time");
    expect(def?.handler).toBeTypeOf("function");
    const ctx = {
      host: () => {
        throw new Error("convert_time must not call Premiere");
      },
    };
    const r = await def!.handler!({ value: "00;10;00;00", from: "timecode", fps: 29.97 }, ctx as never);
    expect(r).toMatchObject({ frames: 17982, drop_frame: true, timecode: "00;10;00;00" });
  });
});
