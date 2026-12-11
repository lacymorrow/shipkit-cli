import { existsSync } from "node:fs";
import { join } from "node:path";
import { UPSTREAM_REMOTE } from "./constants.js";
import { PROVIDERS, configuredEnvKeys, envKeysIn, hasShipkitRegistry, readJson } from "./status.js";
import { capture, commandExists, detectPackageManager } from "./utils.js";

/**
 * Read-only health check for agents: what would stop this project from
 * building or running, and the one thing to do about each. Env vars are named,
 * never read out.
 */

export interface Check {
  id: string;
  status: "pass" | "warn" | "fail";
  message: string;
  /** What to do. Present on every warn and fail. */
  fix?: string;
}

export interface DoctorReport {
  /** True when nothing would stop a build. Warnings do not make this false. */
  ok: boolean;
  summary: string;
  checks: Check[];
}

/** Keys a Bones or ShipKit build cannot do without. */
const REQUIRED_KEYS: Record<string, string> = {
  APP_SECRET: "Sessions are signed with it and the build fails without it.",
};

/** Lowest Node major the project accepts: package.json engines, else Next.js's floor. */
function requiredNodeMajor(pkg: Record<string, unknown> | null): number {
  const engines = pkg?.engines as { node?: unknown } | undefined;
  const m = typeof engines?.node === "string" ? /(\d+)/.exec(engines.node) : null;
  return m?.[1] ? Number(m[1]) : 20;
}

export async function doctor(cwd: string): Promise<DoctorReport> {
  const checks: Check[] = [];
  const pass = (id: string, message: string) => checks.push({ id, status: "pass", message });
  const warn = (id: string, message: string, fix: string) =>
    checks.push({ id, status: "warn", message, fix });
  const fail = (id: string, message: string, fix: string) =>
    checks.push({ id, status: "fail", message, fix });

  const pkg = readJson(join(cwd, "package.json"));
  if (!pkg) {
    fail("project", "No package.json in this folder.", "Start the server from the project root.");
    return { ok: false, summary: "Not a project folder.", checks };
  }
  if (hasShipkitRegistry(cwd)) pass("project", "ShipKit project: components.json has the @shipkit registry.");
  else
    warn(
      "project",
      "components.json does not register the @shipkit registry, so add will not work.",
      'Add "registries": { "@shipkit": "https://shipkit.io/r/{name}.json" } to components.json.'
    );

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  const needNode = requiredNodeMajor(pkg);
  if (nodeMajor >= needNode) pass("node", `Node ${process.versions.node} (needs ${needNode} or newer).`);
  else fail("node", `Node ${process.versions.node} is older than ${needNode}.`, `Install Node ${needNode} or newer.`);

  const pm = await detectPackageManager(cwd);
  if (await commandExists(pm)) pass("package-manager", `${pm} is installed.`);
  else fail("package-manager", `This project uses ${pm}, which is not on PATH.`, `Install ${pm}.`);

  if (existsSync(join(cwd, "node_modules"))) pass("dependencies", "Dependencies are installed.");
  else fail("dependencies", "node_modules is missing.", `Run ${pm} install.`);

  const { keys, files } = configuredEnvKeys(cwd);
  if (files.length > 0) pass("env-file", `Env files: ${files.join(", ")}.`);
  else warn("env-file", "No env file found.", "Call env_set to create .env.local with the keys you need.");

  for (const [key, why] of Object.entries(REQUIRED_KEYS)) {
    if (keys.has(key)) pass(`env:${key}`, `${key} is set.`);
    else fail(`env:${key}`, `${key} is not set. ${why}`, `Call env_set with name ${key}.`);
  }

  if (keys.has("DATABASE_URL")) pass("database", "DATABASE_URL is set.");
  else
    warn(
      "database",
      "DATABASE_URL is not set. Sign-in, payments and anything else that stores data stays off.",
      "Call env_set with name DATABASE_URL, then db_migrate."
    );

  // A provider with some of its keys is the common half-finished setup.
  for (const [kind, options] of Object.entries(PROVIDERS)) {
    for (const [name, needed] of Object.entries(options)) {
      const missing = needed.filter((k) => !keys.has(k));
      if (missing.length > 0 && missing.length < needed.length) {
        warn(
          `provider:${name}`,
          `${name} (${kind}) is half configured. Missing: ${missing.join(", ")}.`,
          `Call env_set for ${missing.join(" and ")}.`
        );
      }
    }
  }

  const empty = [...envKeysIn(join(cwd, ".env.local"), { includeEmpty: true })].filter(
    (k) => !keys.has(k)
  );
  if (empty.length > 0) {
    warn(
      "env-empty",
      `Keys in .env.local with no value: ${empty.join(", ")}. Their features stay off.`,
      "Call env_set for each one you want on, or leave the rest empty."
    );
  }

  const isGit = (await capture("git", ["rev-parse", "--git-dir"], { cwd })).code === 0;
  if (!isGit) {
    warn("git", "Not a git repository, so sync and deploy will not work.", "Run git init and commit.");
  } else {
    const upstream = await capture("git", ["remote", "get-url", UPSTREAM_REMOTE], { cwd });
    if (upstream.code === 0) pass("git", "Git repository with an upstream remote.");
    else
      warn(
        "git",
        "No upstream remote, so sync_check cannot compare against the template.",
        "Run git remote add upstream https://github.com/shipkit-io/bones.git"
      );

    // A tracked or unignored env file is how secrets end up on GitHub.
    for (const name of files.filter((f) => f.includes(".local"))) {
      const ignored = (await capture("git", ["check-ignore", "-q", name], { cwd })).code === 0;
      if (!ignored) {
        fail(
          `env-ignored:${name}`,
          `${name} is not git-ignored, so its secrets can be committed.`,
          `Add ${name} to .gitignore, and run git rm --cached ${name} if it is already tracked.`
        );
      }
    }
  }

  const fails = checks.filter((c) => c.status === "fail").length;
  const warns = checks.filter((c) => c.status === "warn").length;
  const summary =
    fails > 0
      ? `${fails} problem${fails === 1 ? "" : "s"} to fix before this will build${warns ? `, ${warns} warning${warns === 1 ? "" : "s"}` : ""}.`
      : warns > 0
        ? `Ready to build. ${warns} warning${warns === 1 ? "" : "s"}.`
        : "Everything checks out.";
  return { ok: fails === 0, summary, checks };
}
