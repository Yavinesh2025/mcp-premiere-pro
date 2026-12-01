/**
 * Turning the raw .sqpreset paths from `qe.getSequencePresets()` into a filtered, named list.
 * Done in Node so the host only passes strings through.
 */

export interface SequencePreset {
  /** File name without ".sqpreset". */
  name: string;
  /** Category path below the SequencePresets folder, with "/" separators, e.g. "Digital SLR/1080p". */
  folder: string;
  /** Full path of the .sqpreset file, as Premiere reports it. */
  path: string;
}

export function describeSequencePreset(presetPath: string): SequencePreset {
  const parts = presetPath.replace(/\\/g, "/").split("/");
  const file = parts.pop() || "";
  const name = file.replace(/\.sqpreset$/i, "");
  const marker = parts.lastIndexOf("SequencePresets");
  const folder = (marker >= 0 ? parts.slice(marker + 1) : parts.slice(-1)).join("/");
  return { name, folder, path: presetPath };
}

export interface SequencePresetList {
  total: number;
  matched: number;
  returned: number;
  presets: SequencePreset[];
}

/** Keep presets whose name or folder contains every word of the filter (case-insensitive). */
export function listSequencePresets(paths: string[], filter?: string, limit = 50): SequencePresetList {
  const words = (filter || "").toLowerCase().split(/\s+/).filter(Boolean);
  const matches = paths.map(describeSequencePreset).filter((p) => {
    const hay = `${p.name} ${p.folder}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  const presets = matches.slice(0, limit);
  return { total: paths.length, matched: matches.length, returned: presets.length, presets };
}
