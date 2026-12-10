// Release metadata that several files repeat must agree, so a version bump or a new tool can never
// reach npm or the MCP Registry half-updated. package.json is the reference for the version and the
// repository; loadToolDefs() (the registry the server itself uses) is the reference for tool counts.
// Every failure names the file to fix.
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { loadToolDefs } from "../../src/registry.js";
import { ROOT, testGroups } from "./_host-vm.js";

// ---- helpers --------------------------------------------------------------------------------

/** A repository file as text, without a BOM and with LF line endings. */
const readText = (file: string): string => fs.readFileSync(path.join(ROOT, file), "utf8").replace(/^\ufeff/, "").replace(/\r\n/g, "\n");

const readJson = (file: string): any => {
  try {
    return JSON.parse(readText(file));
  } catch (err) {
    throw new Error(`${file}: ${(err as Error).message}`, { cause: err });
  }
};

/** The first capture group of `re` in a repository file. */
const capture = (file: string, re: RegExp): string | undefined => re.exec(readText(file))?.[1];
const lineOf = (text: string, index = 0): number => text.slice(0, index).split("\n").length;
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const SEMVER = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?`;

/** Each match of `pattern` in `text` that differs from `expected`, or a note that there is none. */
const countProblems = (where: string, text: unknown, pattern: RegExp, expected: string): string[] => {
  const said = [...String(text ?? "").matchAll(pattern)].map((m) => m[0]);
  if (said.length === 0) return [`${where} does not say "${expected}"`];
  return said.filter((s) => s !== expected).map((s) => `${where} is stale: it says "${s}", expected "${expected}"`);
};

// ---- the files ------------------------------------------------------------------------------

const pkg = readJson("package.json");
const lock = readJson("package-lock.json");
const serverJson = readJson("server.json");
const changelog = readText("CHANGELOG.md");
const readme = readText("README.md");
const version: string = pkg.version;
/** server.json package entries that point at this npm package. */
const npmEntries: any[] = (serverJson.packages ?? []).filter((p: any) => p?.registryType === "npm" && p?.identifier === pkg.name);
/** <owner> and <repo> from package.json repository.url, git+https://github.com/<owner>/<repo>.git */
const github = /^(?:git\+)?https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/.exec(pkg.repository?.url ?? "");
const [owner, repo] = github ? [github[1], github[2]] : ["<owner>", "<repo>"];
const repoUrl = `https://github.com/${owner}/${repo}`;

// ---- the checks -----------------------------------------------------------------------------

describe(`one version everywhere (package.json: ${version})`, () => {
  it("package.json version is semver", () => {
    expect(version, "package.json version").toMatch(new RegExp(`^${SEMVER}$`));
  });

  it.each([
    ["package-lock.json version", lock.version],
    ['package-lock.json packages[""].version', lock.packages?.[""]?.version],
    ["src/server.ts SERVER_VERSION", capture("src/server.ts", /\bSERVER_VERSION\s*=\s*["']([^"']*)["']/)],
    ["host/01_core.jsx P.version", capture("host/01_core.jsx", /\bP\.version\s*=\s*["']([^"']*)["']/)],
    ["server.json version", serverJson.version],
    [`server.json packages[] npm "${pkg.name}" version`, npmEntries[0]?.version],
  ])("%s equals package.json version", (where, found) => {
    expect(found, `${where} differs from package.json version`).toBe(version);
  });
});

describe("MCP Registry identity", () => {
  it("package.json repository.url is a GitHub repository", () => {
    expect(github, `package.json repository.url ${JSON.stringify(pkg.repository?.url)} is not git+https://github.com/<owner>/<repo>.git`).not.toBeNull();
  });

  it(`package.json mcpName and server.json name are io.github.${owner}/${repo}`, () => {
    expect.soft(pkg.mcpName, "package.json mcpName").toBe(`io.github.${owner}/${repo}`);
    expect.soft(serverJson.name, "server.json name").toBe(`io.github.${owner}/${repo}`);
  });

  it(`server.json repository is ${repoUrl} on GitHub`, () => {
    expect.soft(serverJson.repository?.url, "server.json repository.url").toBe(repoUrl);
    expect.soft(serverJson.repository?.source, "server.json repository.source").toBe("github");
  });
});

describe("MCP Registry limits (server.json)", () => {
  it("has a non-empty title", () => {
    expect(typeof serverJson.title === "string" && serverJson.title.trim() !== "", "server.json title must be a non-empty string").toBe(true);
  });

  it("has a non-empty description of at most 100 characters", () => {
    const description = serverJson.description;
    expect(typeof description === "string" && description.trim() !== "", "server.json description must be a non-empty string").toBe(true);
    // Counted in UTF-8 bytes: the same as characters for ASCII, and never looser than the registry.
    expect(Buffer.byteLength(description), `server.json description is too long for the MCP Registry (100 at most): "${description}"`).toBeLessThanOrEqual(100);
  });

  it(`lists exactly one npm package "${pkg.name}", started over stdio`, () => {
    expect(npmEntries.length, `server.json packages[] needs exactly one entry with registryType "npm" and identifier "${pkg.name}"`).toBe(1);
    expect(npmEntries[0]?.transport?.type, `server.json packages[] npm "${pkg.name}" transport.type`).toBe("stdio");
  });
});

describe("npm packaging (package.json)", () => {
  it("ships server.json", () => {
    expect(pkg.files ?? [], "package.json files must include server.json").toContain("server.json");
  });

  it("publishes with public access", () => {
    expect(pkg.publishConfig?.access, "package.json publishConfig.access").toBe("public");
  });

  it(`maps the "${pkg.name}" bin to dist/index.js, so npx ${pkg.name} starts the server`, () => {
    expect(pkg.bin?.[pkg.name], `package.json bin["${pkg.name}"]`).toBe("dist/index.js");
  });

  it("runs the full CI (scripts/ci.mjs, not --quick) before npm publish", () => {
    const script = String(pkg.scripts?.prepublishOnly ?? "");
    expect.soft(script, "package.json scripts.prepublishOnly must run scripts/ci.mjs").toMatch(/\bscripts\/ci\.mjs\b/);
    expect.soft(script, "package.json scripts.prepublishOnly must run the full CI").not.toMatch(/--quick\b/);
  });
});

describe("CHANGELOG.md", () => {
  it(`has ${version} as its newest release`, () => {
    const newest = new RegExp(String.raw`^## \[(${SEMVER})\]`, "m").exec(changelog)?.[1];
    expect(newest, "CHANGELOG.md: the first ## [x.y.z] heading").toBe(version);
  });

  it(`links [${version}] to its GitHub release`, () => {
    const link = `[${version}]: ${repoUrl}/releases/tag/v${version}`;
    expect(changelog.split("\n").some((line) => line.trimEnd() === link), `CHANGELOG.md is missing the line "${link}"`).toBe(true);
  });
});

describe("README.md install commands", () => {
  it(`pins every ${pkg.name}@x.y.z to ${version}`, () => {
    const pins = [...readme.matchAll(new RegExp(String.raw`(?<![\w.-])${escapeRe(pkg.name)}@(${SEMVER})`, "g"))];
    expect(pins.length, `README.md has no pinned ${pkg.name}@${version} (e.g. npx -y ${pkg.name}@${version})`).toBeGreaterThan(0);
    const stale = pins.filter((m) => m[1] !== version).map((m) => `README.md line ${lineOf(readme, m.index)}: ${m[0]}, expected ${pkg.name}@${version}`);
    expect(stale).toEqual([]);
  });
});

// Skipped in a PMCP_TEST_GROUPS run, where other groups may be half-written; scripts/ci.mjs clears
// that switch, so CI always checks the counts.
describe.skipIf(testGroups() !== null)("tool counts (src/tools, as loadToolDefs() finds them)", () => {
  /** Tools per group, in registry order. */
  const perGroup = new Map<string, number>();
  let total = 0;

  beforeAll(async () => {
    vi.stubEnv("PMCP_DEV", ""); // a broken tool module must fail here, not shrink the counts
    try {
      for (const def of await loadToolDefs()) perGroup.set(def.group, (perGroup.get(def.group) ?? 0) + 1);
    } finally {
      vi.unstubAllEnvs();
    }
    total = [...perGroup.values()].reduce((a, b) => a + b, 0);
  }, 60_000);

  it("package.json description gives the real number of tools", () => {
    expect(countProblems("package.json description", pkg.description, /\b\d+ live-tested tools/g, `${total} live-tested tools`)).toEqual([]);
  });

  it("server.json description gives the real number of tools", () => {
    expect(countProblems("server.json description", serverJson.description, /\b\d+ live-tested tools/g, `${total} live-tested tools`)).toEqual([]);
  });

  it("README.md TOOLCOUNT block gives the real number of tools and toolsets", () => {
    const block = /<!-- TOOLCOUNT:START -->([\s\S]*?)<!-- TOOLCOUNT:END -->/.exec(readme)?.[1];
    expect(block, "README.md has no <!-- TOOLCOUNT:START --> ... <!-- TOOLCOUNT:END --> block").toBeDefined();
    expect(countProblems("README.md TOOLCOUNT block", block, /\*\*\d+ tools/g, `**${total} tools`)).toEqual([]);
    expect(countProblems("README.md TOOLCOUNT block", block, /\b\d+ toolsets/g, `${perGroup.size} toolsets`)).toEqual([]);
  });

  // The toolset table writes "`app` 7, `application` 11". Each real group must appear exactly once
  // in that form, with its real count; a second "`<group>` <n>" anywhere else is a stale duplicate.
  it("README.md gives each toolset's real number of tools, once", () => {
    const said = new Map<string, number[]>();
    for (const m of readme.matchAll(/`([a-z][a-z0-9_]*)` (\d+)/g)) {
      if (perGroup.has(m[1])) said.set(m[1], [...(said.get(m[1]) ?? []), Number(m[2])]);
    }
    const problems = [...perGroup].flatMap(([group, real]) => {
      const counts = said.get(group) ?? [];
      if (counts.length === 0) return [`README.md does not list toolset \`${group}\` (expected "\`${group}\` ${real}")`];
      const wrong = counts.filter((n) => n !== real).map((n) => `README.md says \`${group}\` ${n}, but the registry has ${real} tools in ${group}`);
      return counts.length > 1 ? [...wrong, `README.md lists \`${group}\` ${counts.length} times (${counts.join(", ")}); list it once, as \`${group}\` ${real}`] : wrong;
    });
    expect(problems).toEqual([]);
  });
});
