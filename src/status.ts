import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execa } from "execa";
import { UPSTREAM_REMOTE } from "./constants.js";

/**
 * Read-only project report for agents. Everything here is derived from files
 * and git refs in `cwd`; env vars are reported by name and presence only, and
 * no value ever leaves this module.
 */

export interface ProjectStatus {
  cwd: string;
  isShipkitProject: boolean;
  /** Why we think so, or what is missing. Written for an agent to act on. */
  reason: string;
  template: "bones" | "shipkit" | "unknown" | null;
  version: { local: string | null; latest: string | null };
  upstream: {
    url: string | null;
    latestCommit: string | null;
    /** null when upstream could not be reached or this is not a git repo. */
    upToDate: boolean | null;
  };
  packageManager: string | null;
  database: { configured: boolean };
  providers: Record<string, string[]>;
  envFiles: string[];
}

/** Env files a Next.js dev server loads, lowest precedence first. */
const ENV_FILES = [".env", ".env.development", ".env.local", ".env.development.local"];

/**
 * A provider counts as configured when every key in its list is set to a
 * non-empty value. Names come from the Bones .env.example.
 */
const PROVIDERS: Record<string, Record<string, string[]>> = {
  auth: {
    github: ["AUTH_GITHUB_ID", "AUTH_GITHUB_SECRET"],
    google: ["AUTH_GOOGLE_ID", "AUTH_GOOGLE_SECRET"],
    discord: ["AUTH_DISCORD_ID", "AUTH_DISCORD_SECRET"],
    gitlab: ["AUTH_GITLAB_ID", "AUTH_GITLAB_SECRET"],
    bitbucket: ["AUTH_BITBUCKET_ID", "AUTH_BITBUCKET_SECRET"],
    twitter: ["AUTH_TWITTER_ID", "AUTH_TWITTER_SECRET"],
  },
  email: { resend: ["RESEND_API_KEY"] },
  payments: {
    stripe: ["STRIPE_SECRET_KEY"],
    polar: ["POLAR_ACCESS_TOKEN"],
    lemonsqueezy: ["LEMONSQUEEZY_API_KEY"],
  },
  storage: {
    s3: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_BUCKET_NAME"],
    "vercel-blob": ["VERCEL_BLOB_READ_WRITE_TOKEN"],
  },
  cms: { payload: ["PAYLOAD_SECRET"] },
};

/** Names of the keys set to a non-empty value in one dotenv file. */
export function envKeysIn(file: string, opts?: { includeEmpty?: boolean }): Set<string> {
  const keys = new Set<string>();
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return keys;
  }
  for (const line of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m?.[1]) continue;
    const value = (m[2] ?? "").replace(/\s+#.*$/, "").trim().replace(/^(['"])(.*)\1$/, "$2");
    if (value || opts?.includeEmpty) keys.add(m[1]);
  }
  return keys;
}

/** Names of every key set in the project's env files or the process env. */
export function configuredEnvKeys(cwd: string): { keys: Set<string>; files: string[] } {
  const keys = new Set<string>();
  const files: string[] = [];
  for (const name of ENV_FILES) {
    const path = join(cwd, name);
    if (!existsSync(path)) continue;
    files.push(name);
    for (const k of envKeysIn(path)) keys.add(k);
  }
  for (const [k, v] of Object.entries(process.env)) if (v) keys.add(k);
  return { keys, files };
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** True when components.json registers the @shipkit registry, as Bones does. */
export function hasShipkitRegistry(cwd: string): boolean {
  const registries = readJson(join(cwd, "components.json"))?.registries;
  return !!registries && typeof registries === "object" && "@shipkit" in registries;
}

/** Drop any user:token@ from a remote URL before it is shown to anyone. */
export function stripCredentials(url: string): string {
  return url.replace(/^([a-z+]+:\/\/)[^/@]+@/i, "$1");
}

async function git(cwd: string, args: string[]): Promise<string | null> {
  try {
    const r = await execa("git", args, {
      cwd,
      reject: false,
      timeout: 10_000,
      // An agent has no terminal to answer a credential prompt.
      env: { GIT_TERMINAL_PROMPT: "0" },
    });
    return r.exitCode === 0 ? r.stdout.trim() : null;
  } catch {
    return null;
  }
}

/** package.json version on the upstream default branch, for public GitHub repos. */
async function latestUpstreamVersion(url: string): Promise<string | null> {
  const m = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(url);
  if (!m) return null;
  try {
    const res = await fetch(`https://raw.githubusercontent.com/${m[1]}/${m[2]}/HEAD/package.json`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const version = ((await res.json()) as { version?: unknown }).version;
    return typeof version === "string" ? version : null;
  } catch {
    return null;
  }
}

function templateOf(url: string | null): ProjectStatus["template"] {
  if (!url) return "unknown";
  if (/shipkit-io\/bones(\.git)?$/.test(url)) return "bones";
  if (/\/shipkit(\.git)?$/.test(url)) return "shipkit";
  return "unknown";
}

export async function getStatus(cwd: string): Promise<ProjectStatus> {
  const pkg = readJson(join(cwd, "package.json"));
  const registry = hasShipkitRegistry(cwd);
  const remote = await git(cwd, ["remote", "get-url", UPSTREAM_REMOTE]);
  const url = remote ? stripCredentials(remote) : null;
  const template = templateOf(url);

  const isShipkitProject = !!pkg && (registry || template === "bones" || template === "shipkit");
  const reason = !pkg
    ? "No package.json here. Run from the project root."
    : registry
      ? "components.json registers the @shipkit registry."
      : isShipkitProject
        ? `The ${UPSTREAM_REMOTE} git remote points at the ${template} template.`
        : "No @shipkit registry in components.json and no upstream remote pointing at Bones or ShipKit.";

  let latestCommit: string | null = null;
  let upToDate: boolean | null = null;
  let latest: string | null = null;
  if (remote && isShipkitProject) {
    const [head, version] = await Promise.all([
      git(cwd, ["ls-remote", UPSTREAM_REMOTE, "HEAD"]),
      latestUpstreamVersion(url ?? ""),
    ]);
    latest = version;
    latestCommit = head?.split(/\s+/)[0] || null;
    if (latestCommit) {
      // A commit we have never fetched cannot be merged yet.
      const have = await git(cwd, ["cat-file", "-e", `${latestCommit}^{commit}`]);
      upToDate =
        have !== null && (await git(cwd, ["merge-base", "--is-ancestor", latestCommit, "HEAD"])) !== null;
    }
  }

  const { keys, files } = configuredEnvKeys(cwd);
  const providers: Record<string, string[]> = {};
  for (const [kind, options] of Object.entries(PROVIDERS)) {
    providers[kind] = Object.entries(options)
      .filter(([, needed]) => needed.every((k) => keys.has(k)))
      .map(([name]) => name);
  }

  const pm = typeof pkg?.packageManager === "string" ? pkg.packageManager.split("@")[0] : null;

  return {
    cwd,
    isShipkitProject,
    reason,
    template: isShipkitProject ? template : null,
    version: { local: typeof pkg?.version === "string" ? pkg.version : null, latest },
    upstream: { url, latestCommit, upToDate },
    packageManager: pm || null,
    database: { configured: keys.has("DATABASE_URL") },
    providers,
    envFiles: files,
  };
}
