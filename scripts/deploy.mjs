#!/usr/bin/env node
// Manual-approval release: tag HEAD and push it to the git remote "origin".
//
//   node scripts/deploy.mjs        (npm run deploy)
//
// Releases are never automatic. Every run must pass these gates, in order:
//   1. HEAD is a commit on a branch and the working tree is clean
//   2. the full CI (npm run ci) passed for exactly HEAD with a clean tree (.ci/last-pass.json)
//   3. a git remote named "origin" exists
//   4. a person at an interactive terminal types exactly DEPLOY
// There is deliberately no --yes flag and no environment override.
//
// Then: git tag deploy-YYYYMMDD-HHMMSS (UTC), git push origin HEAD:<the branch it tracks on origin,
// else the same name>, git push origin <tag>.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lastPassFile = path.join(root, ".ci", "last-pass.json");

function git(args, { inherit = false } = {}) {
  const res = spawnSync("git", args, { cwd: root, encoding: "utf8", stdio: inherit ? "inherit" : "pipe" });
  return {
    ok: !res.error && res.status === 0,
    out: (res.stdout || "").trim(),
    err: res.error ? res.error.message : (res.stderr || "").trim(),
  };
}

function stop(message) {
  console.error(`\ndeploy: STOP  ${message}`);
  process.exit(1);
}

function previousDeployTag(exclude) {
  const tags = git(["tag", "--list", "deploy-*", "--sort=-refname"]);
  if (!tags.ok) return null;
  return (
    tags.out
      .split(/\r?\n/)
      .map((t) => t.trim())
      .filter((t) => /^deploy-\d{8}-\d{6}$/.test(t) && t !== exclude)[0] || null
  );
}

function printRollback(newTag, previousTag) {
  const target = previousTag || "<previous deploy-YYYYMMDD-HHMMSS tag>";
  console.log("\nRollback recipe (if this release has to be undone):");
  console.log(`  1. git switch -c rollback-${newTag.replace(/^deploy-/, "")} ${target}   # check out the previous deploy tag on a branch`);
  console.log("  2. npm run ci                                   # the full CI must pass for that commit");
  console.log("  3. npm run deploy                               # type DEPLOY; pushes that branch and a new deploy tag");
  console.log(`  To move the current branch back instead: git revert --no-edit ${target}..HEAD, then steps 2 and 3.`);
  if (!previousTag) console.log("  (This was the first tagged deploy: there is no earlier deploy tag yet. List them with: git tag --list \"deploy-*\")");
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

async function main() {
  if (process.argv.length > 2) {
    stop(`this script takes no arguments (got: ${process.argv.slice(2).join(" ")}). Approval is typed by a person; there is no flag to skip it.`);
  }

  // ---- gate 1: git state ---------------------------------------------------------------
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
    stop("HEAD is detached, so there is no branch to push. Create one first, e.g.: git switch -c release-fix");
  }

  // ---- gate 2: CI passed for exactly this commit --------------------------------------
  if (!fs.existsSync(lastPassFile)) stop("no .ci/last-pass.json: the full CI has not passed yet. Run: npm run ci");
  let pass;
  try {
    pass = JSON.parse(fs.readFileSync(lastPassFile, "utf8"));
  } catch (err) {
    stop(`.ci/last-pass.json is unreadable (${err.message}). Run: npm run ci`);
  }
  if (!pass || typeof pass.commit !== "string" || pass.commit !== head.out) {
    stop(`the full CI last passed for ${pass && pass.commit ? String(pass.commit).slice(0, 12) : "no commit"}, but HEAD is ${head.out.slice(0, 12)}. Run: npm run ci`);
  }
  if (pass.dirty !== false) {
    stop("the full CI passed with uncommitted changes in the tree, so it did not test exactly this commit. Run: npm run ci");
  }

  // ---- gate 3: the remote ------------------------------------------------------------
  const remote = git(["remote", "get-url", "origin"]);
  if (!remote.ok || !remote.out) {
    stop('there is no git remote named "origin". Add one first: git remote add origin <url>');
  }
  // Push to the branch this one tracks on origin (here the local "release" tracks origin/main).
  // A bare `git push origin HEAD` would create a same-named branch on GitHub instead.
  const upstream = git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  const target = upstream.ok && upstream.out.startsWith("origin/") ? upstream.out.slice("origin/".length) : branch.out;
  const refspec = `HEAD:refs/heads/${target}`;

  // ---- gate 4: a person approves -----------------------------------------------------
  if (!process.stdin.isTTY) {
    stop("approval needs an interactive terminal (stdin is not a TTY). Run npm run deploy yourself in a terminal.");
  }
  const now = new Date();
  const p2 = (n) => String(n).padStart(2, "0");
  const tag = `deploy-${now.getUTCFullYear()}${p2(now.getUTCMonth() + 1)}${p2(now.getUTCDate())}-${p2(now.getUTCHours())}${p2(now.getUTCMinutes())}${p2(now.getUTCSeconds())}`;
  if (git(["rev-parse", "-q", "--verify", `refs/tags/${tag}`]).ok) stop(`tag ${tag} already exists. Wait a second and run the deploy again.`);
  const previous = previousDeployTag(tag);
  const subject = git(["log", "-1", "--format=%s"]).out;

  console.log("About to release:");
  console.log(`  commit   ${head.out}  ${subject}`);
  console.log(`  branch   ${branch.out} -> origin/${target}`);
  console.log(`  remote   origin  ${remote.out}`);
  console.log(`  CI       passed ${pass.time} (${pass.tools} tools)`);
  console.log(`  previous ${previous || "none (first tagged deploy)"}`);
  console.log("This will run:");
  console.log(`  git tag ${tag}`);
  console.log(`  git push origin ${refspec}`);
  console.log(`  git push origin ${tag}`);

  const answer = await ask("\nType DEPLOY to release, anything else to cancel: ");
  if (answer !== "DEPLOY") {
    console.log("deploy: cancelled. Nothing was tagged or pushed.");
    process.exit(1);
  }

  // The tree must still be what was approved.
  const headNow = git(["rev-parse", "HEAD"]);
  const statusNow = git(["status", "--porcelain"]);
  if (!headNow.ok || headNow.out !== head.out || !statusNow.ok || statusNow.out) {
    stop("the repository changed while waiting for approval. Nothing was tagged or pushed; run the deploy again.");
  }

  // ---- release -------------------------------------------------------------------------
  console.log(`\n== git tag ${tag}`);
  const tagged = git(["tag", tag, head.out]);
  if (!tagged.ok) stop(`git tag failed:\n  ${tagged.err}`);

  console.log(`== git push origin ${refspec}`);
  if (!git(["push", "origin", refspec], { inherit: true }).ok) {
    // Nothing was released, so the tag must not claim otherwise.
    const removed = git(["tag", "-d", tag]);
    stop(`git push origin ${refspec} failed. Nothing was released${removed.ok ? `; the local tag ${tag} was removed again` : `; remove the local tag yourself: git tag -d ${tag}`}.`);
  }

  console.log(`== git push origin ${tag}`);
  if (!git(["push", "origin", tag], { inherit: true }).ok) {
    console.error(`\ndeploy: the branch was pushed but the tag was not. Push it when the remote is reachable: git push origin ${tag}`);
    printRollback(tag, previous);
    process.exit(1);
  }

  console.log(`\ndeploy: released ${head.out.slice(0, 12)} as ${tag} to origin/${target}.`);
  printRollback(tag, previous);
}

main().catch((err) => {
  console.error(`deploy: ${err?.stack || err}`);
  process.exit(1);
});
