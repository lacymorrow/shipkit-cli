import { existsSync } from "node:fs";
import { join } from "node:path";
import { UPSTREAM_REMOTE } from "./constants.js";
import { mergeUpstream } from "./registry-unit.js";
import { makeRedactor, readEnvValues, readJson, stripCredentials, tail } from "./status.js";
import { capture, commandExists, detectPackageManager } from "./utils.js";

/**
 * Tools that change something outside the working tree's source files: the
 * database, the git history, production. Each one plans first and acts only
 * when called with confirm: true. Without it, the result says exactly what
 * would happen, so the agent can put that in front of the person.
 */

const UPSTREAM_REF = `${UPSTREAM_REMOTE}/main`;

async function git(cwd: string, args: string[], timeoutMs = 15_000): Promise<string | null> {
  const r = await capture("git", args, { cwd, timeoutMs });
  return r.code === 0 ? r.out.trim() : null;
}

// --- sync ---------------------------------------------------------------

export interface SyncCheck {
  ok: boolean;
  upstream: string | null;
  /** Commits on upstream that this project does not have. */
  behind: number;
  /** Up to 20 of them, newest first. */
  commits: string[];
  filesChanged: number;
  /** Files a merge would leave in conflict. Empty means it merges cleanly. */
  conflicts: string[];
  /** Uncommitted changes in the working tree, which sync_apply refuses to merge over. */
  dirty: boolean;
  next: string;
}

/** Fetch upstream and report what a sync would bring in. Changes no files. */
export async function syncCheck(cwd: string): Promise<SyncCheck> {
  const base = { upstream: null, behind: 0, commits: [], filesChanged: 0, conflicts: [], dirty: false };
  if ((await git(cwd, ["rev-parse", "--git-dir"])) === null) {
    return { ...base, ok: false, next: "Not a git repository. Start the server from the project root." };
  }
  const url = await git(cwd, ["remote", "get-url", UPSTREAM_REMOTE]);
  if (!url) {
    return {
      ...base,
      ok: false,
      next: "No upstream remote. Run git remote add upstream https://github.com/shipkit-io/bones.git",
    };
  }
  const upstream = stripCredentials(url);
  if ((await git(cwd, ["fetch", UPSTREAM_REMOTE], 60_000)) === null) {
    return { ...base, upstream, ok: false, next: "Could not fetch upstream. Check the network and git credentials." };
  }
  const dirty = !!(await git(cwd, ["status", "--porcelain"]));
  if ((await git(cwd, ["merge-base", "HEAD", UPSTREAM_REF])) === null) {
    return {
      ...base,
      upstream,
      dirty,
      ok: false,
      next: "This repo shares no history with upstream. Run shipkit sync in a terminal once to graft it.",
    };
  }

  const behind = Number(await git(cwd, ["rev-list", "--count", `HEAD..${UPSTREAM_REF}`])) || 0;
  const commits = ((await git(cwd, ["log", "--format=%h %s", "-n", "20", `HEAD..${UPSTREAM_REF}`])) ?? "")
    .split("\n")
    .filter(Boolean);
  const filesChanged = ((await git(cwd, ["diff", "--name-only", `HEAD...${UPSTREAM_REF}`])) ?? "")
    .split("\n")
    .filter(Boolean).length;

  // merge-tree does the merge in memory: exit 1 means conflicts, and the names
  // follow the tree id up to the first blank line.
  let conflicts: string[] = [];
  if (behind > 0) {
    const mt = await capture("git", ["merge-tree", "--write-tree", "--name-only", "HEAD", UPSTREAM_REF], { cwd });
    if (mt.code === 1) conflicts = (mt.out.split("\n\n")[0] ?? "").split("\n").slice(1).filter(Boolean);
  }

  return {
    ok: true,
    upstream,
    behind,
    commits,
    filesChanged,
    conflicts,
    dirty,
    next:
      behind === 0
        ? "Up to date with upstream. Nothing to sync."
        : conflicts.length > 0
          ? `${behind} commits behind. A merge would conflict in ${conflicts.length} file${conflicts.length === 1 ? "" : "s"}; sync_apply will leave those for you to resolve.`
          : `${behind} commits behind and it merges cleanly. Call sync_apply to see the plan.`,
  };
}

export interface SyncApply {
  ok: boolean;
  confirmRequired?: true;
  wouldDo?: string;
  branch: string | null;
  merged: number;
  conflicts: string[];
  next: string;
}

/** Merge upstream into a new local branch. Never pushes and never opens a PR. */
export async function syncApply(cwd: string, confirm: boolean | undefined): Promise<SyncApply> {
  const check = await syncCheck(cwd);
  const none = { branch: null, merged: 0, conflicts: [] };
  if (!check.ok) return { ...none, ok: false, next: check.next };
  if (check.behind === 0) return { ...none, ok: true, next: check.next };
  if (check.dirty) {
    return { ...none, ok: false, next: "The working tree has uncommitted changes. Commit or stash them, then call sync_apply again." };
  }

  const current = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])) ?? "HEAD";
  const branch = `sync-upstream-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}`;
  const wouldDo = `Create local branch ${branch} from ${current} and merge ${check.behind} upstream commit${check.behind === 1 ? "" : "s"} (${check.filesChanged} files) into it. ${
    check.conflicts.length > 0
      ? `Expect conflicts in: ${check.conflicts.join(", ")}.`
      : "It merges cleanly."
  } Nothing is pushed and ${current} is not touched.`;
  if (confirm !== true) {
    return {
      ...none,
      ok: false,
      confirmRequired: true,
      wouldDo,
      conflicts: check.conflicts,
      next: "Nothing was changed. Show the person wouldDo, and call sync_apply with confirm: true once they agree.",
    };
  }

  if ((await git(cwd, ["checkout", "-b", branch])) === null) {
    return { ...none, ok: false, next: `Could not create branch ${branch}.` };
  }
  if (await mergeUpstream(cwd, UPSTREAM_REF)) {
    return {
      ok: true,
      branch,
      merged: check.behind,
      conflicts: [],
      next: `Merged on ${branch}. Run the build and tests, then merge it into ${current} or push it and open a pull request.`,
    };
  }
  const conflicts = ((await git(cwd, ["diff", "--name-only", "--diff-filter=U"])) ?? "").split("\n").filter(Boolean);
  return {
    ok: false,
    branch,
    merged: 0,
    conflicts,
    next: `The merge on ${branch} stopped with conflicts. Resolve the files and git commit, or back out with git merge --abort && git checkout ${current} && git branch -D ${branch}.`,
  };
}

// --- database -----------------------------------------------------------

export interface DbResult {
  ok: boolean;
  confirmRequired?: true;
  wouldDo?: string;
  command: string | null;
  /** Where DATABASE_URL points, without revealing it. */
  databaseTarget: "local" | "remote" | "unset";
  output: string;
  next: string;
}

function databaseTarget(url: string | undefined): DbResult["databaseTarget"] {
  if (!url) return "unset";
  const host = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^:/?#]+)/i.exec(url)?.[1] ?? "";
  // A bare name with no dot is a container or machine on this network.
  return /^(localhost|127\.|\[::1\]|0\.0\.0\.0)/.test(host) || (host !== "" && !host.includes("."))
    ? "local"
    : "remote";
}

/** Run the project's own db:migrate or db:seed script. */
export async function dbRun(
  cwd: string,
  kind: "migrate" | "seed",
  confirm: boolean | undefined
): Promise<DbResult> {
  const script = `db:${kind}`;
  const scripts = (readJson(join(cwd, "package.json"))?.scripts ?? {}) as Record<string, unknown>;
  const env = { ...readEnvValues(cwd) };
  const target = databaseTarget(env.DATABASE_URL ?? process.env.DATABASE_URL);
  const none = { command: null, databaseTarget: target, output: "" };

  if (typeof scripts[script] !== "string") {
    return { ...none, ok: false, next: `package.json has no ${script} script, so there is nothing to run.` };
  }
  if (target === "unset") {
    return { ...none, ok: false, next: "DATABASE_URL is not set. Call env_set with name DATABASE_URL first." };
  }
  if (!existsSync(join(cwd, "node_modules"))) {
    return { ...none, ok: false, next: "Dependencies are not installed. Install them, then try again." };
  }

  const pm = await detectPackageManager(cwd);
  const command = `${pm} run ${script}`;
  const what = kind === "migrate" ? "apply pending migrations to" : "insert seed data into";
  const wouldDo = `Run ${command} (${scripts[script]}) to ${what} the ${target} database in DATABASE_URL.${
    target === "remote" ? " This is not a database on this machine; it may be production." : ""
  }`;
  if (confirm !== true) {
    return {
      ...none,
      ok: false,
      confirmRequired: true,
      wouldDo,
      command,
      next: `Nothing was run. Show the person wouldDo, and call db_${kind} with confirm: true once they agree.`,
    };
  }

  const r = await capture(pm, ["run", script], { cwd, env, timeoutMs: 5 * 60_000 });
  const ok = r.code === 0;
  return {
    ok,
    command,
    databaseTarget: target,
    output: tail(r.out, makeRedactor(cwd)),
    next: ok
      ? kind === "migrate"
        ? "Migrations applied."
        : "Seed data inserted."
      : `${command} failed. Read output for the cause; check that the database is reachable.`,
  };
}

// --- deploy -------------------------------------------------------------

export interface DeployResult {
  ok: boolean;
  confirmRequired?: true;
  wouldDo?: string;
  method: "vercel-cli" | "github-action" | "manual";
  command: string | null;
  /** The deployment URL when the Vercel CLI printed one. */
  url: string | null;
  output: string;
  next: string;
}

/** Deploy to production the same way `shipkit deploy --yes` does. */
export async function deployForAgent(cwd: string, confirm: boolean | undefined): Promise<DeployResult> {
  const none = { command: null, url: null, output: "" };
  const origin = await git(cwd, ["remote", "get-url", "origin"]);
  const slug = origin ? /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(origin)?.[1] : undefined;

  const branch = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])) ?? "unknown";
  const dirty = !!(await git(cwd, ["status", "--porcelain"]));
  const state = `Branch ${branch}${dirty ? ", with uncommitted changes that would be deployed too" : ""}.`;

  if (await commandExists("vercel")) {
    const command = "vercel --prod --yes";
    const linked = existsSync(join(cwd, ".vercel", "project.json"));
    const wouldDo = `Run ${command} to build this folder and put it live in production on Vercel. ${
      linked ? "The folder is linked to a Vercel project." : "The folder is not linked yet, so Vercel will create a new project for it."
    } ${state}`;
    if (confirm !== true) {
      return {
        ...none,
        ok: false,
        confirmRequired: true,
        wouldDo,
        method: "vercel-cli",
        command,
        next: "Nothing was deployed. Show the person wouldDo, and call deploy with confirm: true once they agree.",
      };
    }
    const r = await capture("vercel", ["--prod", "--yes"], { cwd, timeoutMs: 15 * 60_000 });
    const ok = r.code === 0;
    const url = /https:\/\/[^\s"']+/.exec(r.out.split("\n").reverse().find((l) => /https:\/\//.test(l)) ?? "")?.[0] ?? null;
    return {
      ok,
      method: "vercel-cli",
      command,
      url: ok ? url : null,
      output: tail(r.out, makeRedactor(cwd)),
      next: ok ? "Deployed to production." : "vercel failed. Read output for the cause; vercel login may be needed in a terminal.",
    };
  }

  const workflow = ".github/workflows/deploy-to-production.yml";
  if (slug && (await commandExists("gh")) && existsSync(join(cwd, workflow))) {
    const command = `gh workflow run deploy-to-production.yml --repo ${slug}`;
    const wouldDo = `Run ${command} to start the production deploy workflow on GitHub, which deploys what is pushed to ${slug}, not this folder. ${state}`;
    if (confirm !== true) {
      return {
        ...none,
        ok: false,
        confirmRequired: true,
        wouldDo,
        method: "github-action",
        command,
        next: "Nothing was deployed. Show the person wouldDo, and call deploy with confirm: true once they agree.",
      };
    }
    const r = await capture("gh", ["workflow", "run", "deploy-to-production.yml", "--repo", slug], { cwd, timeoutMs: 60_000 });
    const ok = r.code === 0;
    return {
      ok,
      method: "github-action",
      command,
      url: ok ? `https://github.com/${slug}/actions` : null,
      output: tail(r.out, makeRedactor(cwd)),
      next: ok ? "Workflow started. Follow it at url." : "gh could not start the workflow. Read output for the cause.",
    };
  }

  return {
    ...none,
    ok: false,
    method: "manual",
    url: slug ? `https://vercel.com/new/import?s=https://github.com/${slug}` : null,
    next: slug
      ? "No Vercel CLI and no deploy workflow here, so a person has to do the first deploy: open url and import the repo."
      : "No GitHub origin remote. Push the repo to GitHub first, then deploy.",
  };
}
