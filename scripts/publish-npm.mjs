#!/usr/bin/env node
// Manual-approval npm release: publish the version in package.json to the public npm registry.
//
//   node scripts/publish-npm.mjs        (npm run publish:npm)
//
// Publishing is never automatic. Every run must pass these gates, in order:
//   0. no arguments, and no npm --dry-run (npm would only pretend, but the tag would still be pushed)
//   1. logged in to npm (npm whoami)
//   2. the working tree is clean and HEAD is on a branch
//   3. HEAD is already on GitHub's default branch (git fetch origin; origin/<default> contains it):
//      npm and GitHub must ship the same commit
//   4. the tag v<version>, if it already exists locally or on origin, points to HEAD
//   5. the full CI (npm run ci) passed for exactly HEAD with a clean tree (.ci/last-pass.json)
//   6. server.json agrees with package.json (name = mcpName, version, the npm package entry)
//   7. <name>@<version> is not on npm yet (npm view; E404 means not published)
//   8. information only, never a gate: the latest live-test summary (.ci/live-report.json)
//   9. a person at an interactive terminal types exactly PUBLISH
//  10. HEAD and the clean tree are unchanged after the answer
// There is deliberately no --yes flag and no environment override.
//
// Then: npm publish with the terminal attached (npm's one-time password or browser login reaches
// the person, and prepublishOnly re-runs the full CI), git tag -a v<version> unless the tag
// exists, git push origin v<version>, and the GitHub release v<version> (gh) with the package
// attached: npm pack is reproducible, so the tagged commit is packed again and attached only if
// its integrity equals what npm serves. Notes = description + the CHANGELOG.md section + install
// lines. Next step: npm run publish:registry.
//
// A bad release is fixed by publishing a new version and deprecating the bad one:
//   npm deprecate <name>@<version> "<why>"
// Never npm unpublish: it is only allowed for 72 h and burns the version number for good.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lastPassFile = path.join(root, ".ci", "last-pass.json");
const liveReportFile = path.join(root, ".ci", "live-report.json");
const BUMP =
  "Bump the version in package.json, package-lock.json, src/server.ts SERVER_VERSION, host/01_core.jsx P.version, server.json (both places), CHANGELOG.md and the README.md pins.";

function git(args, { inherit = false } = {}) {
  const res = spawnSync("git", args, { cwd: root, encoding: "utf8", stdio: inherit ? "inherit" : "pipe" });
  return {
    ok: !res.error && res.status === 0,
    out: (res.stdout || "").trim(),
    err: res.error ? res.error.message : (res.stderr || "").trim(),
  };
}

// npm is npm.cmd on Windows, which only starts through a shell. Node 24+ warns (DEP0190) when an
// args array is combined with shell: true, so there the command goes as one string, and every
// argument is limited to characters that cmd.exe passes through literally.
function npm(args, { inherit = false } = {}) {
  const bad = args.find((a) => !/^[A-Za-z0-9@/._~+-]+$/.test(a));
  if (bad !== undefined) stop(`refusing to pass ${JSON.stringify(bad)} to npm. Check "name" and "version" in package.json.`);
  const options = { cwd: root, encoding: "utf8", stdio: inherit ? "inherit" : "pipe" };
  const res = process.platform === "win32" ? spawnSync(["npm", ...args].join(" "), { ...options, shell: true }) : spawnSync("npm", args, options);
  return {
    ok: !res.error && res.status === 0,
    why: res.error ? res.error.message : res.signal ? `stopped by ${res.signal}` : `exit ${res.status}`,
    out: (res.stdout || "").trim(),
    err: res.error ? res.error.message : (res.stderr || "").trim(),
  };
}

/** npm's own reason for a failure, e.g. "npm error code E401 | npm error 401 Unauthorized - GET ...". */
function npmReason(res) {
  const lines = res.err
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/complete log of this run/i.test(l));
  return lines.slice(0, 2).join(" | ") || res.why;
}

function stop(message) {
  console.error(`\npublish:npm: STOP  ${message}`);
  process.exit(1);
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    let answered = false;
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      resolve(answer);
    });
    rl.on("close", () => {
      if (!answered) resolve(null);
    });
  });
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

/** Why server.json disagrees with package.json, or null when it agrees. */
function serverJsonProblem(pkg) {
  const file = path.join(root, "server.json");
  if (!fs.existsSync(file)) return "there is no server.json in the repository root";
  let server;
  try {
    server = readJson(file);
  } catch (err) {
    return `server.json is not valid JSON (${err.message})`;
  }
  if (!server || typeof server !== "object") return "server.json is not a JSON object";
  if (!pkg.mcpName) return 'package.json has no "mcpName" (the MCP Registry checks it on npm)';
  if (server.name !== pkg.mcpName) return `server.json "name" is ${JSON.stringify(server.name)} but package.json "mcpName" is ${JSON.stringify(pkg.mcpName)}`;
  if (server.version !== pkg.version) return `server.json "version" is ${JSON.stringify(server.version)} but package.json "version" is ${JSON.stringify(pkg.version)}`;
  const entry = (Array.isArray(server.packages) ? server.packages : []).find((p) => p && p.registryType === "npm" && p.identifier === pkg.name);
  if (!entry) return `server.json has no packages[] entry with registryType "npm" and identifier ${JSON.stringify(pkg.name)}`;
  if (entry.version !== pkg.version) return `the npm entry in server.json packages[] has version ${JSON.stringify(entry.version)} but package.json "version" is ${JSON.stringify(pkg.version)}`;
  return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The GitHub release notes: description, this version's CHANGELOG.md section, install lines. */
function releaseNotes(pkg, tag, slug, integrity) {
  const changelog = fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8").replace(/\r\n/g, "\n");
  const heading = new RegExp(`^## \\[${pkg.version.replace(/[.+]/g, "\\$&")}\\][^\n]*\n`, "m").exec(changelog);
  let section = "";
  if (heading) {
    const body = changelog.slice(heading.index + heading[0].length);
    const next = body.search(/^## \[|^\[[^\]]+\]: /m);
    section = (next >= 0 ? body.slice(0, next) : body).trim();
  }
  const spec = `${pkg.name}@${pkg.version}`;
  return [
    pkg.description,
    "",
    section,
    "",
    "### Install",
    "",
    "With Node.js 20 or later, install the bridge panel once, then quit and reopen Premiere Pro:",
    "",
    "```sh",
    `npx -y ${spec} install-panel`,
    "```",
    "",
    "Then add the server to your MCP client, for example Claude Code:",
    "",
    "```sh",
    `claude mcp add premiere-pro -- npx -y ${spec}`,
    "```",
    "",
    `[npm](https://www.npmjs.com/package/${pkg.name}) · [official MCP Registry](https://registry.modelcontextprotocol.io/?q=${encodeURIComponent(pkg.mcpName)}) (\`${pkg.mcpName}\`) · [setup guide](https://github.com/${slug}/tree/${tag}#install) · [tool reference](https://github.com/${slug}/blob/${tag}/docs/TOOLS.md)`,
    "",
    `The attached \`${pkg.name}-${pkg.version}.tgz\` is the file npm serves for ${spec} (integrity \`${integrity}\`).`,
    "",
  ].join("\n");
}

/**
 * The GitHub release for `tag` with the npm tarball attached. npm pack is reproducible, so the
 * tagged commit is packed again; the file is attached only when its integrity equals npm's.
 */
async function githubRelease(pkg, tag, slug) {
  const gh = (args) => {
    const res = spawnSync("gh", args, { cwd: root, encoding: "utf8" });
    return { ok: !res.error && res.status === 0, out: (res.stdout || "").trim(), err: res.error ? res.error.message : (res.stderr || "").trim() };
  };
  if (gh(["release", "view", tag, "-R", slug]).ok) return { ok: true, note: "already existed; left as it is" };
  const dest = ".ci/release"; // gitignored, and only characters npm() accepts
  fs.rmSync(path.join(root, dest), { recursive: true, force: true });
  const packed = npm(["pack", "--json", "--pack-destination", dest]);
  if (!packed.ok) return { ok: false, why: `npm pack failed (${npmReason(packed)})` };
  let info;
  try {
    info = JSON.parse(packed.out.slice(packed.out.search(/^\[/m)))[0]; // prepack's build log comes first
  } catch {
    return { ok: false, why: "could not read the output of npm pack --json" };
  }
  // The registry can take a moment to show a new version.
  let served = "";
  for (let attempt = 0; attempt < 12 && !served; attempt++) {
    if (attempt) await sleep(5000);
    const view = npm(["view", `${pkg.name}@${pkg.version}`, "dist.integrity"]);
    if (view.ok) served = view.out;
  }
  if (served !== info.integrity) {
    return { ok: false, why: `the repacked file (${info.integrity}) is not the one npm serves (${served || "not visible yet"}), so it was not attached` };
  }
  const notesFile = path.join(root, dest, "notes.md");
  fs.writeFileSync(notesFile, releaseNotes(pkg, tag, slug, info.integrity));
  const created = gh(["release", "create", tag, path.join(root, dest, info.filename), "-R", slug, "--verify-tag", "--title", `${pkg.name} ${tag} for Adobe Premiere Pro`, "--notes-file", notesFile]);
  if (!created.ok) return { ok: false, why: `gh release create failed (${created.err.split(/\r?\n/)[0] || "no output"})` };
  return { ok: true, note: created.out };
}

/** One line about the latest live run, for the person approving. Never a gate. */
function liveSummary() {
  if (!fs.existsSync(liveReportFile)) return "no live report on this machine";
  try {
    const report = readJson(liveReportFile);
    const s = report.summary || {};
    const n = (v) => (v === undefined || v === null ? "?" : v);
    return `${report.generated || "undated"}, Premiere ${n(s.premiere)}: ${n(s.pass)} pass, ${n(s.fail)} fail, ${n(s.skip)} skip, ${n(s.untested)} untested of ${n(s.tools_in_scope)} tools`;
  } catch (err) {
    return `.ci/live-report.json is unreadable (${err.message})`;
  }
}

async function main() {
  // ---- gate 0: arguments ---------------------------------------------------------------
  if (process.argv.length > 2) {
    stop(`this script takes no arguments (got: ${process.argv.slice(2).join(" ")}). Approval is typed by a person; there is no flag to skip it.`);
  }
  // `npm run publish:npm --dry-run` exports npm_config_dry_run, which the npm publish below would
  // obey and then exit 0, so the tag for an unpublished version would be pushed.
  if (process.env.npm_config_dry_run === "true") {
    stop("npm --dry-run is not supported here: npm publish would only pretend, but the tag would still be pushed. To preview the package contents run: npm pack --dry-run");
  }

  let pkg;
  try {
    pkg = readJson(path.join(root, "package.json"));
  } catch (err) {
    stop(`package.json is unreadable (${err.message}).`);
  }
  const spec = `${pkg.name}@${pkg.version}`;
  const tag = `v${pkg.version}`;
  const tagMessage = `${pkg.name} ${pkg.version} (npm)`;

  // ---- gate 1: npm login ---------------------------------------------------------------
  const who = npm(["whoami"]);
  if (!who.ok || !who.out) {
    if (who.ok || /\b(E401|ENEEDAUTH)\b/.test(who.err)) stop("not logged in to npm. Run: npm login");
    stop(`npm whoami failed (${npmReason(who)}). Check the network, then try again or run: npm login`);
  }

  // ---- gate 2: git state ---------------------------------------------------------------
  const head = git(["rev-parse", "HEAD"]);
  if (!head.ok) stop("git rev-parse HEAD failed: this folder is not a git repository with at least one commit.\n  " + head.err);
  const status = git(["status", "--porcelain"]);
  if (!status.ok) stop("git status failed:\n  " + status.err);
  if (status.out) {
    const lines = status.out.split(/\r?\n/);
    stop("the working tree is not clean. Commit or stash these first:\n    " + lines.slice(0, 15).join("\n    ") + (lines.length > 15 ? "\n    ..." : ""));
  }
  const branch = git(["symbolic-ref", "--short", "-q", "HEAD"]);
  if (!branch.ok || !branch.out) {
    stop("HEAD is detached. Publish from the branch that is on GitHub, e.g.: git switch release");
  }

  // ---- gate 3: the same commit is on GitHub --------------------------------------------
  const remote = git(["remote", "get-url", "origin"]);
  if (!remote.ok || !remote.out) {
    stop('there is no git remote named "origin", so it is unknown whether HEAD is on GitHub. Add it: git remote add origin <url>');
  }
  const fetched = git(["fetch", "-q", "origin"]);
  if (!fetched.ok) stop(`git fetch origin failed, so it is unknown whether HEAD is on GitHub. Check the network and try again.\n  ${fetched.err}`);
  // The commit must be on GitHub's default branch (the code people see), not just on any branch.
  const symref = git(["ls-remote", "--symref", "origin", "HEAD"]);
  const defaultBranch = /^ref:\s+refs\/heads\/(\S+)\s+HEAD/m.exec(symref.out)?.[1];
  if (!symref.ok || !defaultBranch) stop(`could not read the default branch of origin (git ls-remote --symref origin HEAD). Check the network and try again.\n  ${symref.err}`);
  const onDefault = git(["merge-base", "--is-ancestor", head.out, `refs/remotes/origin/${defaultBranch}`]);
  if (!onDefault.ok) stop(`HEAD is not on GitHub's default branch (origin/${defaultBranch}) yet; push it first (npm run deploy). npm and GitHub must ship the same commit.`);
  const onOrigin = [`origin/${defaultBranch}`];

  // ---- gate 4: the version tag, if it exists, is this commit ----------------------------
  const localTag = git(["rev-parse", "-q", "--verify", `refs/tags/${tag}^{commit}`]);
  const localTagCommit = localTag.ok && localTag.out ? localTag.out : null;
  if (localTagCommit && localTagCommit !== head.out) {
    stop(`tag ${tag} already exists and points to ${localTagCommit.slice(0, 12)}, not HEAD ${head.out.slice(0, 12)}: this version was released from another commit. ${BUMP}`);
  }
  const lsRemote = git(["ls-remote", "--tags", "origin", `refs/tags/${tag}*`]);
  if (!lsRemote.ok) stop(`git ls-remote origin failed, so tag ${tag} on GitHub could not be checked. Check the network and try again.\n  ${lsRemote.err}`);
  const remoteRefs = new Map(
    lsRemote.out
      .split(/\r?\n/)
      .map((l) => l.trim().split(/\s+/))
      .filter((parts) => parts.length === 2)
      .map(([sha, ref]) => [ref, sha]),
  );
  // An annotated tag has a peeled "^{}" line naming its commit; a lightweight tag only the plain one.
  const remoteTagCommit = remoteRefs.get(`refs/tags/${tag}^{}`) || remoteRefs.get(`refs/tags/${tag}`) || null;
  if (remoteTagCommit && remoteTagCommit !== head.out) {
    stop(`tag ${tag} on GitHub points to ${remoteTagCommit.slice(0, 12)}, not HEAD ${head.out.slice(0, 12)}: this version was released from another commit. ${BUMP}`);
  }

  // ---- gate 5: CI passed for exactly this commit ---------------------------------------
  if (!fs.existsSync(lastPassFile)) stop("no .ci/last-pass.json: the full CI has not passed yet. Run: npm run ci");
  let pass;
  try {
    pass = readJson(lastPassFile);
  } catch (err) {
    stop(`.ci/last-pass.json is unreadable (${err.message}). Run: npm run ci`);
  }
  if (!pass || typeof pass.commit !== "string" || pass.commit !== head.out) {
    stop(`the full CI last passed for ${pass && pass.commit ? String(pass.commit).slice(0, 12) : "no commit"}, but HEAD is ${head.out.slice(0, 12)}. Run: npm run ci`);
  }
  if (pass.dirty !== false) {
    stop("the full CI passed with uncommitted changes in the tree, so it did not test exactly this commit. Run: npm run ci");
  }

  // ---- gate 6: server.json matches package.json ----------------------------------------
  const problem = serverJsonProblem(pkg);
  if (problem) stop(`server.json does not match package.json: ${problem}. Fix it, commit, then run npm run ci and npm run deploy again.`);

  // ---- gate 7: this version is not on npm yet ------------------------------------------
  const view = npm(["view", spec, "version"]);
  if (view.ok && view.out) {
    if (view.out === pkg.version) stop(`${spec} is already on npm. ${BUMP}`);
    stop(`npm view ${spec} version printed something unexpected: ${view.out.split(/\r?\n/)[0]}`);
  }
  if (!view.ok && !/\bE404\b/.test(view.err)) {
    stop(`npm view ${spec} failed (${npmReason(view)}), so it is unknown whether this version is on npm already. Check the network and try again.`);
  }

  // ---- 8: live tests, information only -------------------------------------------------
  console.log(`Live tests (information only, not a gate): ${liveSummary()}`);

  // ---- gate 9: a person approves -------------------------------------------------------
  if (!process.stdin.isTTY) {
    stop("approval needs an interactive terminal (stdin is not a TTY). Run npm run publish:npm yourself in a terminal.");
  }
  const subject = git(["log", "-1", "--format=%s"]).out;
  console.log("\nAbout to publish to npm:");
  console.log(`  package   ${spec}  (MCP name ${pkg.mcpName})`);
  console.log(`  npm user  ${who.out}`);
  console.log(`  commit    ${head.out}  ${subject}`);
  console.log(`  branch    ${branch.out}  (on GitHub in ${onOrigin.join(", ")})`);
  console.log(`  CI        passed ${pass.time} (${pass.tools} tools)`);
  console.log("This will run:");
  console.log("  npm publish   (prepublishOnly re-runs the full CI; npm may ask for a one-time password or a browser login)");
  if (!localTagCommit && !remoteTagCommit) console.log(`  git tag -a ${tag} -m "${tagMessage}"`);
  console.log(remoteTagCommit ? `  (tag ${tag} is already on GitHub at this commit)` : `  git push origin ${tag}`);
  console.log(`  gh release create ${tag}   (the same tarball npm serves, checked by integrity; notes from CHANGELOG.md)`);

  const answer = await ask(`\nType PUBLISH to publish ${spec} to npm, anything else to cancel: `);
  if (answer !== "PUBLISH") {
    console.log("publish:npm: cancelled. Nothing was published.");
    process.exit(1);
  }

  // ---- gate 10: the tree is still what was approved ------------------------------------
  const headNow = git(["rev-parse", "HEAD"]);
  const statusNow = git(["status", "--porcelain"]);
  if (!headNow.ok || headNow.out !== head.out || !statusNow.ok || statusNow.out) {
    stop("the repository changed while waiting for approval. Nothing was published; run npm run publish:npm again.");
  }

  // ---- publish -------------------------------------------------------------------------
  console.log("\n== npm publish");
  const published = npm(["publish"], { inherit: true });
  if (!published.ok) {
    stop(`npm publish failed (${published.why}; its output is above). No tag was created or pushed. To see whether the version reached npm anyway: npm view ${spec} version`);
  }

  // npm has the version from here on, so a git problem must not read as "nothing happened".
  let incomplete = false;
  if (!localTagCommit && !remoteTagCommit) {
    console.log(`\n== git tag -a ${tag}`);
    const tagged = git(["tag", "-a", tag, "-m", tagMessage, head.out]);
    if (!tagged.ok) {
      console.error(`\npublish:npm: ${spec} IS on npm, but git tag failed:\n  ${tagged.err}\n  Create and push the tag yourself: git tag -a ${tag} -m "${tagMessage}" ${head.out} && git push origin ${tag}`);
      incomplete = true;
    }
  }
  if (!incomplete && !remoteTagCommit) {
    console.log(`== git push origin ${tag}`);
    if (!git(["push", "origin", tag], { inherit: true }).ok) {
      console.error(`\npublish:npm: ${spec} IS on npm, but pushing the tag failed. Retry when GitHub is reachable: git push origin ${tag}`);
      incomplete = true;
    }
  }

  // The same derivation as tests/unit/release-metadata.test.ts: package.json repository.url.
  const github = /^(?:git\+)?https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/.exec(String(pkg.repository?.url ?? ""));
  const slug = github ? `${github[1]}/${github[2]}` : null;
  if (!incomplete && slug) {
    console.log(`== GitHub release ${tag}`);
    const release = await githubRelease(pkg, tag, slug);
    if (!release.ok) {
      console.error(
        `\npublish:npm: ${spec} IS on npm and tagged, but the GitHub release was not created: ${release.why}.\n` +
          `  Create it yourself: npm pack --pack-destination .ci/release, then gh release create ${tag} .ci/release/${pkg.name}-${pkg.version}.tgz --verify-tag`,
      );
      incomplete = true;
    } else if (release.note) {
      console.log(`  ${release.note}`);
    }
  }
  console.log(`\npublish:npm: published ${spec} from ${head.out.slice(0, 12)} (tag ${tag}).`);
  console.log(`  npm      https://www.npmjs.com/package/${pkg.name}`);
  if (slug) console.log(`  GitHub   https://github.com/${slug}/releases/tag/${tag}${incomplete ? "   (see the message above)" : ""}`);
  console.log("Next: npm run publish:registry (lists this version in the official MCP Registry)");
  if (incomplete) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`publish:npm: ${err?.stack || err}`);
  process.exit(1);
});
