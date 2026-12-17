import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TEMPLATE_REPOS, UPSTREAM_REMOTE } from "./constants.js";
import { stripRegistryUnit } from "./registry-unit.js";
import { capture, detectPackageManager, validateProjectName } from "./utils.js";

/**
 * The only template the `create` tool can use: Bones, the free public one.
 * There is deliberately no parameter for another. The ShipKit template is
 * private, no customer's agent can read it, and a tool that offered it would
 * fail for everyone but its author.
 */
const BONES = TEMPLATE_REPOS[0];
export const BONES_URL = `https://github.com/${BONES.owner}/${BONES.name}.git`;

export interface CreateResult {
  ok: boolean;
  /** Where the project is, relative to the folder the server was started in. */
  directory: string | null;
  template: string;
  next: string;
}

/** Files an agent client may have put in an empty folder before the project exists. */
const ALLOWED_EXISTING = new Set([".mcp.json", ".cursor", ".claude", ".DS_Store", ".vscode"]);

/**
 * Scaffold Bones into `base`, or into `base/<name>` when `name` is given.
 * Local only: no GitHub repo is created. `templateUrl` is for tests and is not
 * reachable from the tool's input.
 */
export async function createForAgent(
  base: string,
  name?: string,
  templateUrl: string = BONES_URL
): Promise<CreateResult> {
  const fail = (next: string): CreateResult => ({ ok: false, directory: null, template: BONES_URL, next });
  if (name) {
    const err = validateProjectName(name);
    if (err) return fail(`${err} Pass a different name, or leave name unset to use this folder.`);
  }
  const target = name ? resolve(base, name) : resolve(base);

  if (existsSync(target)) {
    const left = readdirSync(target).filter((f) => !ALLOWED_EXISTING.has(f));
    if (left.length > 0) {
      return fail(
        `${name ? `${name}/` : "This folder"} is not empty, so nothing was created. Call create with a name to make a new folder, or call status to see what is here.`
      );
    }
  }

  // Clone beside the target, then copy in, so a folder that already holds a
  // client's config file still works and a failed clone leaves it untouched.
  const staging = mkdtempSync(join(tmpdir(), "shipkit-create-"));
  const clone = join(staging, "app");
  try {
    const r = await capture("git", ["clone", "--quiet", templateUrl, clone], { timeoutMs: 3 * 60_000 });
    if (r.code !== 0) {
      return fail("Could not download the Bones template from GitHub. Check the network, then call create again.");
    }
    mkdirSync(target, { recursive: true });
    for (const entry of readdirSync(clone)) cpSync(join(clone, entry), join(target, entry), { recursive: true });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }

  // The template is the upstream, so `sync_check` and `sync_apply` work from day one.
  await capture("git", ["remote", "rename", "origin", UPSTREAM_REMOTE], { cwd: target });
  await stripRegistryUnit(target);

  const pm = await detectPackageManager(target);
  return {
    ok: true,
    directory: name ?? ".",
    template: BONES_URL,
    next: `Created from Bones. It has no GitHub repo yet and its dependencies are not installed. Run \`${pm} install\` in ${name ?? "this folder"}, then call doctor.`,
  };
}
