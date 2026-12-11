import { existsSync } from "node:fs";
import { join } from "node:path";
import { run } from "./utils.js";

/**
 * The shadcn registry "unit": paths that only make sense on a repo that publishes
 * `/r/*.json`. A new site never does, and once it deletes a template page
 * `registry.json` points at files that are gone (shipkit LAC-8213).
 *
 * Mirrors `REGISTRY_UNIT_PATHS` in lacymorrow/shipkit `scripts/utils/registry-unit.ts`.
 */
export const REGISTRY_UNIT_PATHS = [
  "registry.json",
  "public/r",
  "scripts/registry-check.sh",
  "scripts/registry-closure.ts",
  "scripts/registry-smoke.sh",
  ".github/workflows/registry.yml",
  "docs/features/registry.mdx",
  "tests/node/scripts/registry-artifacts-match-source.test.ts",
  "tests/node/scripts/registry-api-routes-shipped.test.ts",
] as const;

/** Git settings that turn every prompt into an immediate failure instead of a wait. */
export const NON_INTERACTIVE_GIT = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_EDITOR: "true",
  GIT_MERGE_AUTOEDIT: "no",
  GIT_ASKPASS: "true",
  SSH_ASKPASS: "true",
  GCM_INTERACTIVE: "never",
};

/** A repo is a registry source only while it still has `registry.json`. */
export function isRegistrySource(cwd: string): boolean {
  return existsSync(join(cwd, "registry.json"));
}

/**
 * Remove the unit from a fresh scaffold and commit. Returns false if there was
 * nothing to remove (a template without a registry, such as an older Bones).
 */
export async function stripRegistryUnit(cwd: string): Promise<boolean> {
  if (!isRegistrySource(cwd)) return false;
  await run("git", ["rm", "-rqf", "--ignore-unmatch", "--", ...REGISTRY_UNIT_PATHS], { cwd });
  const staged = await run("git", ["diff", "--cached", "--name-only"], { cwd });
  if (!staged) return false;
  const commit = await run(
    "git",
    [
      "commit",
      "-m",
      "chore: drop the shadcn registry\n\nThis site does not publish /r/*.json. Syncs keep the files out.",
    ],
    { cwd }
  );
  return commit !== null;
}

/**
 * `git merge upstream/main`, except a repo that is not a registry source never takes
 * the unit back. Returns false when the merge has conflicts left for a human.
 *
 * Pass `timeoutMs` when no person is at the terminal (the MCP server). Git then
 * runs with no editor and no credential or signing prompt it could wait on, and
 * each step is killed after the timeout, which also returns false.
 */
export async function mergeUpstream(
  cwd: string,
  ref: string,
  opts?: { timeoutMs?: number }
): Promise<boolean> {
  const o = opts?.timeoutMs
    ? { cwd, timeoutMs: opts.timeoutMs, stdin: "ignore" as const, env: NON_INTERACTIVE_GIT }
    : { cwd };
  if (isRegistrySource(cwd)) {
    return (await run("git", ["merge", ref, "--no-edit"], o)) !== null;
  }
  const started = await run("git", ["merge", "--no-commit", "--no-ff", ref], o);
  const merging = await run("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], o);
  if (!merging) {
    // No merge in progress: either already up to date (git exited 0) or the merge refused
    // to start (dirty tree, bad ref). Only the first is success.
    return started !== null;
  }
  await run("git", ["rm", "-rqf", "--ignore-unmatch", "--", ...REGISTRY_UNIT_PATHS], o);
  const unresolved = await run("git", ["diff", "--name-only", "--diff-filter=U"], o);
  if (unresolved) return false;
  return (await run("git", ["commit", "--no-edit"], o)) !== null;
}
