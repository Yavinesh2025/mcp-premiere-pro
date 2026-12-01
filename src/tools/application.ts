import { z } from "zod";
import { listSequencePresets } from "../lib/application-presets.js";
import { convertTime } from "../lib/application-time.js";
import { tool, type ToolDef } from "../registry.js";

const prefKey = z
  .string()
  .min(1)
  .describe('Preference key exactly as Premiere Pro stores it, e.g. "BE.Prefs.AutoSave.Interval" or "BE.Prefs.StillImages.DurationInSeconds". Keys are case-sensitive.');

/** Group "application": app-wide state that is not tied to one project (workspaces, proxies toggle, preferences, presets, time maths). */
export const tools: ToolDef[] = [
  tool({
    name: "list_workspaces",
    group: "application",
    title: "List workspaces",
    description:
      "List the names of every workspace (panel layout) in Premiere Pro, including the user's own. Returns count, workspaces, and last_recorded_workspace: the workspace named in Premiere's preferences, which is written when preferences are saved and can lag behind a recent switch (Premiere has no API for the workspace on screen; null when unknown). Use set_workspace to switch.",
    input: {},
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_workspace",
    group: "application",
    title: "Switch workspace",
    description:
      "Switch Premiere Pro to a workspace (panel layout) by name. This rearranges the user's panels and takes 3-10 s, so use it only when asked. Fails with NOT_FOUND (listing the available names) when no workspace has that name. Returns the workspace name Premiere switched to.",
    input: {
      name: z.string().min(1).describe('Workspace name from list_workspaces, e.g. "Editing" or "Color". Case-insensitive.'),
    },
    annotations: { idempotent: true },
    timeoutMs: 120000,
  }),
  tool({
    name: "get_proxies_enabled",
    group: "application",
    title: "Get the proxies toggle",
    description:
      "Report whether the application-wide Enable Proxies toggle is on (enabled=true/false). When on, clips that have a proxy attached play back from the proxy instead of the full-resolution media. Use set_proxies_enabled to change it.",
    input: {},
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_proxies_enabled",
    group: "application",
    title: "Turn proxies on or off",
    description:
      "Turn the application-wide Enable Proxies toggle on or off. It affects playback of every clip that has a proxy attached, in all open projects; it does not create or attach proxies (see attach_proxy). Returns the new state, the previous state and whether it changed.",
    input: {
      enabled: z.boolean().describe("true = play back from proxies, false = play back from full-resolution media."),
    },
    annotations: { idempotent: true },
  }),
  tool({
    name: "show_event_message",
    group: "application",
    title: "Post a message to the Events panel",
    description:
      "Post a message to Premiere Pro's Events panel (Window > Events). Use it to leave the editor a visible note about what an automated step did. It does not open a dialog and does not wait for the user. Returns posted=true with the level and message.",
    input: {
      message: z.string().min(1).max(2000).describe("Text to show, 1-2000 characters."),
      level: z.enum(["info", "warning", "error"]).optional().describe('Severity icon of the entry. Default "info".'),
    },
    annotations: { readOnly: false },
  }),
  tool({
    name: "get_preference",
    group: "application",
    title: "Read a preference",
    description:
      "Read one Premiere Pro preference by its key (the names used in the 'Adobe Premiere Pro Prefs' file). Returns exists, value (the text Premiere stores), parsed (the same as a boolean or number when the text is one) and read_only. A key that does not exist returns exists=false and value=null, not an error. Use has_preference to check existence only.",
    input: { key: prefKey },
    annotations: { readOnly: true },
  }),
  tool({
    name: "has_preference",
    group: "application",
    title: "Check a preference exists",
    description: "Check whether a Premiere Pro preference key exists, and whether it is read-only, without returning its value. Returns key, exists and read_only. Use get_preference for the value.",
    input: { key: prefKey },
    annotations: { readOnly: true },
  }),
  tool({
    name: "set_preference",
    group: "application",
    title: "Write a preference",
    description:
      "Write one Premiere Pro preference. Preferences are application-wide and many are only read at startup, so a change may need a restart to take effect; a wrong value can change how Premiere behaves, so read the current value with get_preference first. Returns the value read back after the write, the previous value, and whether the key existed and changed. Fails with NOT_FOUND if the key does not exist and create=false, UNSUPPORTED if it is read-only, FAILED if the value does not read back.",
    input: {
      key: prefKey,
      value: z.union([z.string(), z.number(), z.boolean()]).describe("New value. Numbers and booleans are stored as text (true becomes \"true\")."),
      persistent: z.boolean().optional().describe("true = keep the value across restarts; false = for this session only. Default true."),
      create: z.boolean().optional().describe("Create the key if it does not exist yet. Default true; false makes a missing key an error."),
    },
    annotations: { destructive: true, idempotent: true }, // persistent app preference
  }),
  tool({
    name: "clear_preference",
    group: "application",
    title: "Delete a preference",
    description:
      "Delete one Premiere Pro preference key, so Premiere falls back to its built-in default for it. Returns whether the key existed before, its previous value, and whether it still exists afterwards. Clearing a key that does not exist is not an error; a read-only key fails with UNSUPPORTED.",
    input: { key: prefKey },
    annotations: { destructive: true, idempotent: true },
  }),
  tool({
    name: "list_sequence_presets",
    group: "application",
    title: "List sequence presets",
    description:
      "List the sequence presets (.sqpreset files) installed with Premiere Pro (several hundred). Returns each preset's name, its folder (category path such as \"Digital SLR/1080p\") and the full file path, which is what create_sequence_from_preset and create_sequence take as preset_path. Pass filter to keep the result small.",
    input: {
      filter: z.string().optional().describe('Words that must all appear in the preset name or folder, case-insensitive, e.g. "1080p 25" or "HDR". Omit to list all presets (up to limit).'),
      limit: z.number().int().min(1).max(1000).optional().describe("Maximum presets returned, 1-1000. Default 50."),
    },
    annotations: { readOnly: true },
    // The host returns the raw paths; naming and filtering happen here.
    handler: async (args, ctx) => {
      const res = await ctx.host("list_sequence_presets", {});
      return listSequencePresets((res.paths || []).map(String), args.filter, args.limit ?? 50);
    },
  }),
  tool({
    name: "convert_time",
    group: "application",
    title: "Convert between seconds, frames, ticks and timecode",
    description:
      "Convert a time value between seconds, frames, ticks (254016000000 per second, Premiere's internal unit) and timecode at a given frame rate. Pure arithmetic: Premiere Pro is not called and no project is needed, so it ignores any sequence start time; use sequence_time_to_timecode or sequence_timecode_to_time for a sequence's own ruler. 23.976, 29.97 and 59.94 are treated as the exact NTSC rates (n*1000/1001). Drop-frame timecode (29.97 and 59.94 only) is written 00;00;00;00 and non-drop 00:00:00:00. Returns all four representations; frames is the nearest frame (0-based) and frame_aligned says whether the input fell exactly on it.",
    input: {
      value: z.union([z.number(), z.string()]).describe('The value to convert: a number for seconds or frames, a number or digit string for ticks, a string such as "00:01:00:00" for timecode.'),
      from: z.enum(["seconds", "frames", "ticks", "timecode"]).describe("Unit of value."),
      fps: z.number().positive().max(1000).describe("Frame rate in frames per second, above 0 and up to 1000, e.g. 23.976, 24, 25, 29.97, 30, 50, 59.94, 60."),
      drop_frame: z
        .boolean()
        .optional()
        .describe('Use drop-frame timecode (29.97 / 59.94 fps only). Default: true when a timecode value is written with ";", otherwise false.'),
    },
    annotations: { readOnly: true },
    handler: async (args) => convertTime(args),
  }),
];
