import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execa } from "execa";

interface Outcome {
  code: number | null;
  stdout: string;
  all: string;
  timedOut: boolean;
}

/**
 * Run a command and always come back. With `timeoutMs`, the command gets its
 * own process group and the whole group is killed at the deadline: killing
 * only the command would leave a child of it (a git hook, a pinentry) holding
 * the output pipe open, and the wait would never end.
 */
async function execute(
  cmd: string,
  args: string[],
  opts: { cwd?: string; stdin?: "ignore"; input?: string; timeoutMs?: number; env?: Record<string, string> }
): Promise<Outcome> {
  const failed = (all: string, timedOut = false): Outcome => ({ code: null, stdout: "", all, timedOut });
  try {
    const sub = execa(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      reject: false,
      all: true,
      ...(opts.stdin ? { stdin: opts.stdin } : {}),
      ...(opts.input !== undefined ? { input: opts.input } : {}),
      ...(opts.timeoutMs ? { detached: true } : {}),
    });
    const done = sub.then(
      (r): Outcome => ({ code: r.exitCode ?? null, stdout: r.stdout, all: r.all ?? "", timedOut: false }),
      (err): Outcome => failed(err instanceof Error ? (err.message.split("\n")[0] ?? "") : "")
    );
    if (!opts.timeoutMs) return await done;

    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<Outcome>((resolve) => {
      timer = setTimeout(() => {
        try {
          if (sub.pid) process.kill(-sub.pid, "SIGKILL");
        } catch {
          sub.kill("SIGKILL");
        }
        resolve(failed("Timed out.", true));
      }, opts.timeoutMs);
    });
    const outcome = await Promise.race([done, deadline]);
    clearTimeout(timer);
    return outcome;
  } catch (err) {
    return failed(err instanceof Error ? (err.message.split("\n")[0] ?? "") : "");
  }
}

/**
 * Run a shell command safely with args array. Returns stdout or null on failure.
 * `stdin: "ignore"` gives the child an empty stdin, so a tool that stops to ask
 * a question gets EOF and exits instead of waiting forever.
 */
export async function run(
  cmd: string,
  args: string[],
  opts?: { cwd?: string; stdin?: "ignore"; timeoutMs?: number; env?: Record<string, string> }
): Promise<string | null> {
  const r = await execute(cmd, args, opts ?? {});
  return r.code === 0 ? r.stdout.trim() : null;
}

/**
 * Run a command for an agent: no terminal, no stdin, combined output, never
 * throws. `code` is null when the command could not start or timed out.
 */
export async function capture(
  cmd: string,
  args: string[],
  opts?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; input?: string }
): Promise<{ code: number | null; out: string }> {
  const r = await execute(cmd, args, {
    cwd: opts?.cwd,
    env: { GIT_TERMINAL_PROMPT: "0", ...opts?.env },
    // `input` is written to the child's stdin, so a value never appears in argv.
    ...(opts?.input !== undefined ? { input: opts.input } : { stdin: "ignore" as const }),
    timeoutMs: opts?.timeoutMs,
  });
  return { code: r.code, out: r.all };
}

/**
 * Run a shell command safely with args array, throw on failure. Returns stdout.
 */
export async function runOrThrow(
  cmd: string,
  args: string[],
  opts?: { cwd?: string }
): Promise<string> {
  const result = await execa(cmd, args, { cwd: opts?.cwd });
  return result.stdout.trim();
}

/**
 * Check if a command exists on PATH.
 */
export async function commandExists(cmd: string): Promise<boolean> {
  const result = await run("which", [cmd]);
  return result !== null;
}

/**
 * Check if a git remote repo is accessible.
 */
export async function canAccessRepo(url: string): Promise<boolean> {
  const result = await run("git", ["ls-remote", url]);
  return result !== null;
}

/**
 * Detect if running non-interactively (CI, piped, or agent).
 */
export function isNonInteractive(): boolean {
  return (
    !process.stdout.isTTY ||
    !!process.env.CI ||
    !!process.env.OPENCLAW ||
    !!process.env.SHIPKIT_NON_INTERACTIVE
  );
}

/**
 * Validate a project name (lowercase, numbers, hyphens, underscores, dots).
 */
export function validateProjectName(name: string): string | undefined {
  if (!name) return "Project name is required";
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(name))
    return "Must start with a letter/number and contain only lowercase letters, numbers, hyphens, underscores, dots";
  if (name.length > 100) return "Must be 100 characters or fewer";
  return undefined;
}

/**
 * Validate a template repo string (owner/name format).
 */
export function validateTemplateRepo(repo: string): string | undefined {
  if (!/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(repo))
    return "Template must be in format 'owner/repo'";
  return undefined;
}

/**
 * Open a URL in the default browser (cross-platform).
 */
export async function openUrl(url: string): Promise<void> {
  const platform = process.platform;
  if (platform === "darwin") {
    await run("open", [url]);
  } else if (platform === "win32") {
    await run("cmd", ["/c", "start", url]);
  } else {
    await run("xdg-open", [url]);
  }
}

export type PackageManager = "bun" | "pnpm" | "npm" | "yarn";

/**
 * Pick the package manager the template expects: the `packageManager` field in
 * package.json first, then the lockfile, then whatever is installed.
 */
export async function detectPackageManager(dir: string): Promise<PackageManager> {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      packageManager?: string;
    };
    const declared = pkg.packageManager?.split("@")[0];
    if (declared === "bun" || declared === "pnpm" || declared === "npm" || declared === "yarn") {
      return declared;
    }
  } catch {
    // no package.json or unreadable; fall through
  }
  if (existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"))) return "bun";
  if (existsSync(join(dir, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(dir, "yarn.lock"))) return "yarn";
  if (existsSync(join(dir, "package-lock.json"))) return "npm";
  if (await commandExists("bun")) return "bun";
  return "npm";
}
