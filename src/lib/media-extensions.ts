import fs from "node:fs";
import path from "node:path";

/**
 * File types Premiere Pro reads without asking anything. Handing Premiere a file it cannot read
 * opens a MODAL "File Import Failure" dialog, which blocks every script call until a person
 * closes it, so tools that make Premiere open a file check it against this list first.
 * (The `project` group keeps the same list for import_files.)
 */
export const PREMIERE_MEDIA_EXTENSIONS = new Set([
  ...["mp4", "mov", "m4v", "mxf", "avi", "mpg", "mpeg", "m2v", "m2ts", "mts", "wmv", "r3d", "3gp"],
  ...["wav", "mp3", "aif", "aiff", "m4a", "aac", "bwf"],
  ...["png", "jpg", "jpeg", "tif", "tiff", "bmp", "gif", "tga", "exr", "dpx"],
]);

/** Throw FILE_NOT_FOUND / UNSUPPORTED_FILE unless `file` is an existing media file Premiere can read. */
export function assertPremiereMediaFile(file: string): void {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    throw Object.assign(new Error(`File not found: ${file}`), { code: "FILE_NOT_FOUND" });
  }
  if (!st.isFile()) throw Object.assign(new Error(`Not a file: ${file}`), { code: "FILE_NOT_FOUND" });
  const ext = path.extname(file).slice(1).toLowerCase();
  if (!PREMIERE_MEDIA_EXTENSIONS.has(ext)) {
    throw Object.assign(new Error(`Premiere may not be able to read .${ext || "(no extension)"} files, and a file it cannot read opens a blocking dialog.`), {
      code: "UNSUPPORTED_FILE",
      hint: `Supported: ${[...PREMIERE_MEDIA_EXTENSIONS].join(", ")}.`,
    });
  }
}
