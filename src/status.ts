import { existsSync, readFileSync, readdirSync } from "node:fs";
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
  /** What to do next when there is no project here; null otherwise. */
  next: string | null;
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
export const ENV_FILES = [".env", ".env.development", ".env.local", ".env.development.local"];

/**
 * A provider counts as configured when every key in its list is set to a
 * non-empty value. Names come from the Bones .env.example.
 */
export const PROVIDERS: Record<string, Record<string, string[]>> = {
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
  },
  storage: {
    s3: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_BUCKET_NAME"],
    "vercel-blob": ["VERCEL_BLOB_READ_WRITE_TOKEN"],
  },
  cms: { payload: ["PAYLOAD_SECRET"] },
};

/**
 * Decode the right-hand side of a dotenv line the way dotenv does: quotes come
 * off, a double-quoted value turns \n into a newline, and \$ is a literal $.
 * `expands` is true when the value still refers to another variable.
 */
function decodeEnvValue(raw: string): { value: string; expands: boolean } {
  const quoted = /^(['"`])([\s\S]*)\1/.exec(raw);
  let value = quoted ? (quoted[2] ?? "") : raw.replace(/\s+#.*$/, "").trim();
  if (quoted?.[1] === '"') value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
  const expands = /(^|[^\\])\$[A-Za-z_{]/.test(value);
  return { value: value.replace(/\\\$/g, "$"), expands };
}

/**
 * One match per assignment, name then raw value. A quoted value may run over
 * several lines, like a PEM key; anything else ends with its line. The same
 * forms dotenv reads.
 */
export function envEntries(): RegExp {
  return /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*((?:'(?:\\'|[^'])*'|"(?:\\"|[^"])*"|`(?:\\`|[^`])*`)(?=[ \t]*(?:#.*)?$)|.*)(?:[ \t]*#.*)?$/gm;
}

/** KEY -> value for one dotenv file. Values stay inside this process. */
function parseEnvFile(file: string): Map<string, { value: string; expands: boolean }> {
  const vars = new Map<string, { value: string; expands: boolean }>();
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return vars;
  }
  for (const m of text.replace(/\r\n?/g, "\n").matchAll(envEntries())) {
    if (m[1]) vars.set(m[1], decodeEnvValue((m[2] ?? "").trim()));
  }
  return vars;
}

/** Names of the keys set to a non-empty value in one dotenv file. */
export function envKeysIn(file: string, opts?: { includeEmpty?: boolean }): Set<string> {
  const keys = new Set<string>();
  for (const [k, v] of parseEnvFile(file)) if (v.value || opts?.includeEmpty) keys.add(k);
  return keys;
}

/**
 * The project's env files merged the way Next.js loads them in development.
 * Handed to a child process only; never put this in a tool result. A value
 * that refers to another variable is left out, so the project's own loader
 * expands it instead of the child getting it half done.
 */
export function readEnvValues(cwd: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const name of ENV_FILES) {
    for (const [k, v] of parseEnvFile(join(cwd, name))) {
      if (v.value && !v.expands) values[k] = v.value;
      else delete values[k];
    }
  }
  return values;
}

/** Values from .env.local alone: what `env_set` writes, and the only file a deploy pushes from. */
export function readEnvLocalValues(cwd: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [k, v] of parseEnvFile(join(cwd, ".env.local"))) if (v.value && !v.expands) values[k] = v.value;
  return values;
}

/** Names the project declares as its own: .env.example (or .sample/.template) and a src/env.* schema. */
export function declaredEnvKeys(cwd: string): Set<string> {
  const keys = new Set<string>();
  for (const f of [".env.example", ".env.sample", ".env.template"]) {
    for (const k of envKeysIn(join(cwd, f), { includeEmpty: true })) keys.add(k);
  }
  for (const f of ["src/env.ts", "src/env.mjs", "src/env.js", "env.ts", "env.mjs"]) {
    try {
      for (const m of readFileSync(join(cwd, f), "utf8").matchAll(/^\s*["']?([A-Z][A-Z0-9_]{2,})["']?\s*:/gm)) keys.add(m[1]);
    } catch {
      /* no schema file here */
    }
  }
  return keys;
}

/** Every .env* file in the project that can hold real values, production ones included. */
function secretFiles(cwd: string): string[] {
  try {
    return readdirSync(cwd).filter((f) => /^\.env(\.|$)/.test(f) && !/\.(example|sample|template)$/.test(f));
  } catch {
    return [];
  }
}

/** A name that says its value is a credential, so even a short value is hidden. */
const SECRET_NAME = /SECRET|TOKEN|PASSWORD|PASSWD|PASS$|CREDENTIAL|PRIVATE|API_?KEY|ACCESS_?KEY|_KEY$|_URL$|_URI$|_DSN$|^DSN$/i;

/** Query parameters whose value is a credential. */
const SECRET_PARAM = "[\\w.-]*(?:pass|pwd|secret|token|key|auth|sig|credential)[\\w.-]*";

/** The credentials inside a URL, which a driver may print on their own. */
function urlCredentials(value: string): string[] {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return [];
  const raw: string[] = [];
  const userinfo = /^[a-z][a-z0-9+.-]*:\/\/([^\s]*)@/i.exec(value)?.[1];
  if (userinfo) {
    const at = userinfo.indexOf(":");
    raw.push(...(at < 0 ? [userinfo] : [userinfo.slice(0, at), userinfo.slice(at + 1)]));
  }
  for (const m of value.matchAll(new RegExp(`[?&]${SECRET_PARAM}=([^&#\\s]+)`, "gi"))) {
    if (m[1]) raw.push(m[1]);
  }
  return raw.flatMap((p) => {
    try {
      return [p, decodeURIComponent(p)];
    } catch {
      return [p];
    }
  });
}

/**
 * Returns a function that removes secrets from text before it is shown to an
 * agent. It knows the values in every .env* file of the project and the
 * credential-looking values in the process env, and it also strips the
 * credentials from any URL, the value in any KEY=value, and the absolute
 * path of the project.
 *
 * Values under 6 characters are only hidden when their name marks them as a
 * credential, and never under 3: hiding "true" or "3000" everywhere would
 * wreck the output without protecting anything.
 */
export function makeRedactor(cwd: string): (text: string) => string {
  const secrets = new Set<string>();
  const consider = (name: string, value: string | undefined) => {
    if (!value) return;
    const named = SECRET_NAME.test(name);
    if (value.length >= (named ? 3 : 6)) secrets.add(value);
    // A child may print one line of a multi-line value, such as a PEM key.
    if (value.includes("\n")) {
      for (const line of value.split("\n")) {
        const part = line.trim();
        if (part.length >= 6 && !part.startsWith("-----")) secrets.add(part);
      }
    }
    for (const part of urlCredentials(value)) if (part.length >= 3) secrets.add(part);
  };
  for (const file of secretFiles(cwd)) {
    for (const [k, v] of parseEnvFile(join(cwd, file))) consider(k, v.value);
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (SECRET_NAME.test(k) || urlCredentials(v ?? "").length > 0) consider(k, v);
  }
  // Longest first, so a value that contains another is replaced whole.
  const ordered = [...secrets].sort((a, b) => b.length - a.length);

  return (text) => {
    let out = text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
    for (const s of ordered) out = out.split(s).join("<redacted>");
    // Absolute paths carry the person's username and are noise to an agent.
    out = out.split(cwd).join(".");
    return out
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s"'<>]*@/gi, "$1<redacted>@")
      .replace(new RegExp(`([?&]${SECRET_PARAM}=)[^&#\\s"'<>]+`, "gi"), "$1<redacted>")
      .replace(/\b([A-Z][A-Z0-9_]{2,})=("[^"\n]*"|'[^'\n]*'|`[^`\n]*`|\S+)/g, "$1=<redacted>");
  };
}

/** The last non-empty lines of a command's output, redacted. */
export function tail(text: string, redact: (t: string) => string, lines = 25): string {
  return redact(text)
    .split("\n")
    .filter((l) => l.trim())
    .slice(-lines)
    .join("\n");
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

export function readJson(path: string): Record<string, unknown> | null {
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
    ? "No project in this folder: there is no package.json."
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
    next: pkg
      ? null
      : "This folder has no project. Call the create tool to scaffold a new app from Bones here, or with a name to make a new folder. Do not scaffold it by hand with shell commands.",
    template: isShipkitProject ? template : null,
    version: { local: typeof pkg?.version === "string" ? pkg.version : null, latest },
    upstream: { url, latestCommit, upToDate },
    packageManager: pm || null,
    database: { configured: keys.has("DATABASE_URL") },
    providers,
    envFiles: files,
  };
}
