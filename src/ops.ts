import { createHmac, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { UPSTREAM_REMOTE } from "./constants.js";
import { mergeUpstream } from "./registry-unit.js";
import { declaredEnvKeys, makeRedactor, readEnvLocalValues, readEnvValues, readJson, stripCredentials, tail } from "./status.js";
import { writtenThisSession } from "./env-set.js";
import { capture, commandExists, detectPackageManager } from "./utils.js";

/**
 * Tools that change something outside the working tree's source files: the
 * database, the git history, production. Each one plans first and acts only
 * when called with confirm: true. Without it, the result says exactly what
 * would happen, so the agent can put that in front of the person.
 *
 * The agent sets confirm itself, so deploy and a remote database need more:
 * the server asks the person when the client supports elicitation, and
 * otherwise wants back the planToken of a plan that still matches.
 */

const UPSTREAM_REF = `${UPSTREAM_REMOTE}/main`;

async function git(cwd: string, args: string[], timeoutMs = 15_000): Promise<string | null> {
  const r = await capture("git", args, { cwd, timeoutMs });
  return r.code === 0 ? r.out.trim() : null;
}

// --- approval -----------------------------------------------------------

export interface Approval {
  confirm?: boolean;
  /** From an earlier refusal; only read when there is no way to ask. */
  planToken?: string;
  /** Put the question to the person. Set when the client supports elicitation. */
  ask?: (message: string) => Promise<boolean>;
}

const TOKEN_KEY = randomBytes(32);
/** Bumped on use, so a token runs its plan once. */
let used = 0;

/** Everything a plan was made from. If any of it moves, the token stops matching. */
async function planToken(cwd: string, plan: string[]): Promise<string> {
  const head = (await git(cwd, ["rev-parse", "HEAD"])) ?? "";
  const branch = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])) ?? "";
  const changes = (await git(cwd, ["status", "--porcelain"])) ?? "";
  return createHmac("sha256", TOKEN_KEY)
    .update(JSON.stringify([used, cwd, head, branch, changes, ...plan]))
    .digest("hex")
    .slice(0, 16);
}

/** Null to go ahead, or what to return instead of running. */
export async function needsApproval(
  cwd: string,
  tool: string,
  plan: string[],
  wouldDo: string,
  approval: Approval,
  nothing: string
): Promise<{ confirmRequired?: true; planToken?: string; next: string } | null> {
  const token = approval.ask ? undefined : await planToken(cwd, plan);
  const retry = token
    ? `Show the person wouldDo, and call ${tool} with confirm: true and this planToken once they agree.`
    : `Call ${tool} with confirm: true; the person is then asked to approve it.`;
  const refusal = { confirmRequired: true as const, planToken: token, next: `${nothing} ${retry}` };
  if (approval.confirm !== true) return refusal;
  if (approval.ask) {
    const yes = await approval.ask(wouldDo).catch(() => false);
    return yes ? null : { next: `${nothing} The person did not approve it. Do not retry unless they ask.` };
  }
  if (approval.planToken !== token) return refusal;
  used++;
  return null;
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
  /** The new branch, once it exists. */
  branch: string | null;
  /** The branch the working tree is on when the call returns. */
  checkedOut: string | null;
  /** True when a merge was started and not finished: conflicts, or git stalled. */
  mergeInProgress: boolean;
  merged: number;
  conflicts: string[];
  next: string;
}

/** Long enough for a real merge, short enough that a signing or hook prompt cannot hang the server. */
const MERGE_TIMEOUT_MS = 120_000;

/**
 * Merge upstream into a new local branch. Never pushes and never opens a PR.
 * It does switch the working tree to that branch and leaves it there, with the
 * merge half done if there were conflicts; the result always says where it is.
 */
export async function syncApply(cwd: string, confirm: boolean | undefined): Promise<SyncApply> {
  const check = await syncCheck(cwd);
  const current = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])) ?? "HEAD";
  const none = { branch: null, checkedOut: current, mergeInProgress: false, merged: 0, conflicts: [] };
  if (!check.ok) return { ...none, ok: false, next: check.next };
  if (check.behind === 0) return { ...none, ok: true, next: check.next };
  if (check.dirty) {
    return { ...none, ok: false, next: "The working tree has uncommitted changes. Commit or stash them, then call sync_apply again." };
  }

  const branch = `sync-upstream-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}`;
  const wouldDo = `Create local branch ${branch} from ${current} and merge ${check.behind} upstream commit${check.behind === 1 ? "" : "s"} (${check.filesChanged} files) into it. ${
    check.conflicts.length > 0
      ? `Expect conflicts in: ${check.conflicts.join(", ")}.`
      : "It merges cleanly."
  } The working tree is switched to ${branch} and left there${
    check.conflicts.length > 0 ? ", mid-merge until the conflicts are resolved" : ""
  }. Nothing is pushed and ${current} is not changed.`;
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
    return { ...none, ok: false, next: `Could not create branch ${branch}. Nothing was changed.` };
  }
  const merged = await mergeUpstream(cwd, UPSTREAM_REF, { timeoutMs: MERGE_TIMEOUT_MS });
  const checkedOut = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])) ?? branch;
  if (merged) {
    return {
      ok: true,
      branch,
      checkedOut,
      mergeInProgress: false,
      merged: check.behind,
      conflicts: [],
      next: `Merged. The working tree is now on ${branch}, not ${current}. Run the build and tests, then merge it into ${current} or push it and open a pull request. To go back: git checkout ${current}.`,
    };
  }
  const mergeInProgress = (await git(cwd, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])) !== null;
  const conflicts = ((await git(cwd, ["diff", "--name-only", "--diff-filter=U"])) ?? "").split("\n").filter(Boolean);
  const backOut = `${mergeInProgress ? "git merge --abort && " : ""}git checkout ${current} && git branch -D ${branch}`;
  return {
    ok: false,
    branch,
    checkedOut,
    mergeInProgress,
    merged: 0,
    conflicts,
    next:
      conflicts.length > 0
        ? `The merge stopped with conflicts. The working tree is on ${branch} with the merge in progress. Resolve the files in conflicts and git commit, or back out with: ${backOut}.`
        : `git did not finish the merge within ${MERGE_TIMEOUT_MS / 1000}s or refused it; a commit hook or commit signing that needs a person is the usual cause. The working tree is on ${branch}${mergeInProgress ? " with the merge in progress" : ""}. Run git commit in a terminal to finish, or back out with: ${backOut}. If git reports an index.lock, delete .git/index.lock first.`,
  };
}

// --- database -----------------------------------------------------------

export interface DbResult {
  ok: boolean;
  confirmRequired?: true;
  wouldDo?: string;
  planToken?: string;
  command: string | null;
  /** Where DATABASE_URL points, without revealing it. */
  databaseTarget: "local" | "remote" | "unset";
  output: string;
  next: string;
}

/**
 * "local" only when the host is provably this machine. Anything else, including
 * a host we cannot read, is "remote": a wrong "local" would hide the warning
 * that the database may be production.
 */
export function databaseTarget(url: string | undefined): DbResult["databaseTarget"] {
  if (!url) return "unset";
  const afterScheme = /^[a-z][a-z0-9+.-]*:\/\/(.*)$/is.exec(url.trim())?.[1];
  if (afterScheme === undefined) return "remote";
  // A password may contain / : ? or #, so the host starts after the last @.
  const hostAndRest = afterScheme.slice(afterScheme.lastIndexOf("@") + 1);
  const host = (/^\[([^\]]*)\]/.exec(hostAndRest)?.[1] ?? /^[^:/?#]*/.exec(hostAndRest)?.[0] ?? "").toLowerCase();
  const loopback =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    /^127(\.\d{1,3}){3}$/.test(host) ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1";
  // libpq lets ?host= and ?hostaddr= override the host in the URL.
  if (/[?&](host|hostaddr)=/i.test(afterScheme)) return "remote";
  return loopback ? "local" : "remote";
}

/** Run the project's own db:migrate or db:seed script. */
export async function dbRun(
  cwd: string,
  kind: "migrate" | "seed",
  approval: Approval = {}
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
  // The script text is the person's own and can carry a connection string.
  const wouldDo = `Run ${command} (${makeRedactor(cwd)(String(scripts[script]))}) to ${what} the ${target} database in DATABASE_URL.${
    target === "remote" ? " That host is not this machine, so it may be production." : ""
  }`;
  const nothing = "Nothing was run.";
  if (target === "remote") {
    const plan = [command, String(scripts[script]), env.DATABASE_URL ?? process.env.DATABASE_URL ?? ""];
    const no = await needsApproval(cwd, `db_${kind}`, plan, wouldDo, approval, nothing);
    if (no) return { ...none, ok: false, wouldDo, command, ...no };
  } else if (approval.confirm !== true) {
    return {
      ...none,
      ok: false,
      confirmRequired: true,
      wouldDo,
      command,
      next: `${nothing} Show the person wouldDo, and call db_${kind} with confirm: true once they agree.`,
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
  planToken?: string;
  method: "vercel-cli" | "github-action" | "manual";
  command: string | null;
  /** The deployment URL when the Vercel CLI printed one. */
  url: string | null;
  /** Names, never values, of the env keys pushed to the Vercel project. */
  envPushed?: string[];
  output: string;
  next: string;
}

/**
 * The keys in .env.local a deploy may send to the Vercel project, so it does not
 * ship a site without the secrets the agent just set. Names only.
 * Only a key env_set wrote this session or the project declares (.env.example,
 * env schema) is sent; every other .env.local key is listed in `skipped`, by
 * name, because that file often holds personal tokens unrelated to the site.
 * The value is read from .env.local alone, never the merged dev files.
 * A DATABASE_URL that points at this machine is never sent.
 */
function envCandidates(cwd: string): { wanted: string[]; skipped: string[] } {
  const values = readEnvLocalValues(cwd);
  const allowed = new Set([...writtenThisSession(cwd), ...declaredEnvKeys(cwd)]);
  const local = Object.keys(values).filter((k) => !/^VERCEL_/.test(k) && (k !== "DATABASE_URL" || databaseTarget(values[k]) === "remote"));
  return { wanted: local.filter((k) => allowed.has(k)), skipped: local.filter((k) => !allowed.has(k)) };
}

/** Drop the keys production already has. null when the project's keys cannot be read: guessing would overwrite. */
async function missingOnVercel(cwd: string, wanted: string[]): Promise<string[] | null> {
  if (wanted.length === 0) return [];
  const r = await capture("vercel", ["env", "ls", "production", "--format", "json"], { cwd, timeoutMs: 60_000 });
  if (r.code !== 0) return null;
  const have = new Set([...r.out.matchAll(/"key"\s*:\s*"([^"]+)"/g)].map((m) => m[1]));
  return wanted.filter((k) => !have.has(k));
}

async function envToPush(cwd: string, linked: boolean): Promise<{ push: string[]; skipped: string[]; unknown: boolean }> {
  const { wanted, skipped } = envCandidates(cwd);
  // Unlinked: the project does not exist yet as far as we can tell; the check runs again after `vercel link`.
  if (!linked) return { push: wanted, skipped, unknown: false };
  const push = await missingOnVercel(cwd, wanted);
  return { push: push ?? [], skipped, unknown: push === null };
}

/** Deploy to production the same way `shipkit deploy --yes` does. */
export async function deployForAgent(cwd: string, approval: Approval = {}): Promise<DeployResult> {
  const none = { command: null, url: null, output: "" };
  const origin = await git(cwd, ["remote", "get-url", "origin"]);
  const slug = origin ? /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(origin)?.[1] : undefined;

  const branch = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])) ?? "unknown";
  const dirty = !!(await git(cwd, ["status", "--porcelain"]));
  const state = `Branch ${branch}${dirty ? ", with uncommitted changes that would be deployed too" : ""}.`;

  if (await commandExists("vercel")) {
    const command = "vercel --prod --yes";
    const linked = existsSync(join(cwd, ".vercel", "project.json"));
    const env = await envToPush(cwd, linked);
    const skipNote = env.skipped.length > 0 ? ` Not pushed, because env_set did not write them and the project does not declare them: ${env.skipped.join(", ")}.` : "";
    const envNote = skipNote + (env.unknown
      ? " Could not read which env keys the Vercel project already has, so none will be pushed."
      : env.push.length > 0
        ? ` First it pushes ${env.push.length} key${env.push.length === 1 ? "" : "s"} from .env.local to the production environment: ${env.push.join(", ")}. A key the project already has is left as it is.`
        : "");
    const wouldDo = `Run ${command} to build this folder and put it live in production on Vercel. ${
      linked ? "The folder is linked to a Vercel project." : `The folder is not linked yet, so Vercel will create a new project for it${env.push.length > 0 ? " (vercel link --yes, so the keys have somewhere to go)" : ""}.`
    }${envNote} ${state}`;
    const no = await needsApproval(cwd, "deploy", [command, ...env.push], wouldDo, approval, "Nothing was deployed.");
    if (no) return { ...none, ok: false, wouldDo, method: "vercel-cli", command, ...no };

    const redact = makeRedactor(cwd);
    if (!linked && env.push.length > 0) {
      const l = await capture("vercel", ["link", "--yes"], { cwd, timeoutMs: 2 * 60_000 });
      if (l.code !== 0) {
        return { ...none, ok: false, method: "vercel-cli", command, output: tail(l.out, redact), next: "vercel link failed, so nothing was pushed or deployed. vercel login may be needed in a terminal." };
      }
    }
    let toPush = env.push;
    if (!linked && toPush.length > 0) {
      // link --yes can bind to an existing project: it may already hold some of these keys.
      const after = await missingOnVercel(cwd, toPush);
      toPush = after ?? [];
    }
    const pushed: string[] = [];
    const values = readEnvLocalValues(cwd);
    for (const name of toPush) {
      // The value goes in on stdin, never in argv, and nothing echoes it back.
      const a = await capture("vercel", ["env", "add", name, "production"], {
        cwd,
        input: values[name] ?? "",
        timeoutMs: 60_000,
      });
      if (a.code !== 0) {
        return {
          ...none,
          ok: false,
          method: "vercel-cli",
          command,
          envPushed: pushed,
          output: tail(a.out, redact, 5),
          next: `Could not push ${name} to Vercel, so nothing was deployed. Pushed before it: ${pushed.join(", ") || "none"}. Run the deploy again to retry; keys already on the project are skipped.`,
        };
      }
      pushed.push(name);
    }
    const r = await capture("vercel", ["--prod", "--yes"], { cwd, timeoutMs: 15 * 60_000 });
    const ok = r.code === 0;
    const url = /https:\/\/[^\s"']+/.exec(r.out.split("\n").reverse().find((l) => /https:\/\//.test(l)) ?? "")?.[0] ?? null;
    return {
      ok,
      method: "vercel-cli",
      command,
      url: ok ? url : null,
      envPushed: pushed,
      output: tail(r.out, redact),
      next: ok ? "Deployed to production." : "vercel failed. Read output for the cause; vercel login may be needed in a terminal.",
    };
  }

  const workflow = ".github/workflows/deploy-to-production.yml";
  if (slug && (await commandExists("gh")) && existsSync(join(cwd, workflow))) {
    const command = `gh workflow run deploy-to-production.yml --repo ${slug}`;
    const wouldDo = `Run ${command} to start the production deploy workflow on GitHub, which deploys what is pushed to ${slug}, not this folder. ${state}`;
    const no = await needsApproval(cwd, "deploy", [command], wouldDo, approval, "Nothing was deployed.");
    if (no) return { ...none, ok: false, wouldDo, method: "github-action", command, ...no };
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
