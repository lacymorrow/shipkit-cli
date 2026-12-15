import { join, posix } from "node:path";
import { isValidItem, parseItems, shadcnArgs, unansweredOverwrite } from "./add.js";
import { envKeysIn, hasShipkitRegistry, makeRedactor, tail } from "./status.js";
import { capture } from "./utils.js";

/**
 * `add` for agents. It asks shadcn for a dry run first, so it knows which
 * existing files an install would replace before anything is written. It then
 * refuses to replace a file unless told to, and never replaces one whose
 * current contents are not in git.
 */

const ENV_FILES = [".env.local", ".env.example", ".env"];

export interface AddResult {
  ok: boolean;
  /** Set when existing files would be replaced and overwrite was not given. */
  confirmRequired?: true;
  wouldDo?: string;
  items: string[];
  command: string;
  /** Files written, relative to the project root. */
  created: string[];
  /** Existing files that were replaced, or would be. Their old versions are in git. */
  overwritten: string[];
  /** Other files the install touched, such as package.json and the lockfile. */
  alsoChanged: string[];
  /** Names only. The agent or the person fills the values in. */
  envKeysAdded: string[];
  /** Last lines of shadcn's output, with secrets removed. */
  output: string;
  next: string;
}

interface Plan {
  create: string[];
  overwrite: string[];
}

/** Read the file plan out of `shadcn add --dry-run`. Null when it has none. */
export function parseDryRun(output: string): Plan | null {
  const text = output.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
  if (!/Files \(\d+\)/.test(text)) return null;
  const plan: Plan = { create: [], overwrite: [] };
  for (const m of text.matchAll(/^\W*([~+])\s+(\S+)\s+(overwrite|create)\b/gm)) {
    if (m[2]) plan[m[3] === "create" ? "create" : "overwrite"].push(m[2]);
  }
  return plan;
}

/**
 * `git status` as a path -> status map, or null outside a git repo. Porcelain
 * names paths from the repository root; the keys here are relative to cwd, like
 * shadcn's plan. -z keeps paths with spaces from being quoted.
 */
async function gitSnapshot(cwd: string, only: string[] = []): Promise<Map<string, string> | null> {
  const top = await capture("git", ["rev-parse", "--show-prefix"], { cwd });
  const r = await capture(
    "git",
    ["--literal-pathspecs", "status", "--porcelain", "-z", "--untracked-files=all", "--", ...only],
    { cwd }
  );
  if (top.code !== 0 || r.code !== 0) return null;
  const prefix = top.out.trim();
  const map = new Map<string, string>();
  const entries = r.out.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] ?? "";
    if (entry.length <= 3) continue;
    const status = entry.slice(0, 2);
    map.set(posix.relative(`/${prefix}`, `/${entry.slice(3)}`), status);
    // A rename or copy is followed by the old path as its own entry.
    if (/[RC]/.test(status)) i++;
  }
  return map;
}

/** The files among `paths` that git tracks. */
async function trackedFiles(cwd: string, paths: string[]): Promise<Set<string>> {
  const r = await capture("git", ["--literal-pathspecs", "ls-files", "-z", "--", ...paths], { cwd });
  return new Set(r.code === 0 ? r.out.split("\0").filter(Boolean) : []);
}

function envKeySnapshot(cwd: string): Map<string, Set<string>> {
  return new Map(ENV_FILES.map((f) => [f, envKeysIn(join(cwd, f), { includeEmpty: true })]));
}

export async function addForAgent(
  cwd: string,
  items: string[],
  overwrite?: boolean
): Promise<AddResult> {
  const names = parseItems(items);
  const base = { items: names, command: "", created: [], overwritten: [], alsoChanged: [], envKeysAdded: [], output: "" };
  const refuse = (next: string): AddResult => ({ ...base, ok: false, next });

  if (names.length === 0) return refuse("Name at least one item, for example payments.");
  const bad = names.filter((n) => !isValidItem(n));
  if (bad.length > 0) {
    return refuse(`Not a registry item name: ${bad.join(", ")}. Use lowercase names like payments or email.`);
  }
  if (!hasShipkitRegistry(cwd)) {
    return refuse("This folder has no @shipkit registry in components.json. Call status to check the project, and run from the project root.");
  }

  const redact = makeRedactor(cwd);
  const filesBefore = await gitSnapshot(cwd);

  // Plan before acting. A dry run writes nothing, so a refusal leaves the
  // project exactly as it was.
  const dry = await capture("npx", [...shadcnArgs(names, false).args, "--dry-run"], { cwd, timeoutMs: 120_000 });
  if (dry.code !== 0) {
    return { ...refuse("shadcn could not resolve those items. Read output; check the item names."), output: tail(dry.out, redact) };
  }
  // No readable plan means no way to know what would be replaced, so stop here
  // rather than run blind. overwrite: true does not get past this.
  const plan = parseDryRun(dry.out);
  if (plan === null) {
    return {
      ...refuse("Could not read shadcn's plan for this install, so nothing was changed: without it there is no way to tell which files would be replaced. Run shipkit add in a terminal instead."),
      output: tail(dry.out, redact),
    };
  }

  const willOverwrite = plan.overwrite;
  if (willOverwrite.length > 0) {
    // Only a file whose current contents are committed can be brought back.
    // The status snapshot misses git-ignored files, so ask git which of these
    // it tracks: untracked, ignored and modified files all count as unsaved.
    const tracked = filesBefore === null ? new Set<string>() : await trackedFiles(cwd, willOverwrite);
    // Ask about exactly these paths, so nothing depends on matching names across
    // a whole-repo listing. null (git failed) counts every file as unsaved.
    const changes = filesBefore === null ? null : await gitSnapshot(cwd, willOverwrite);
    const unsaved = willOverwrite.filter((f) => !tracked.has(f) || changes === null || changes.has(f));
    if (unsaved.length > 0) {
      return {
        ...refuse(
          filesBefore === null
            ? "This would replace existing files and the folder is not a git repository, so the old versions could not be recovered. Run git init and commit first."
            : `This would replace files whose current contents are not committed: ${unsaved.join(", ")}. Commit them first (git add -f for an ignored file), then call add again.`
        ),
        overwritten: willOverwrite,
      };
    }
    if (overwrite !== true) {
      return {
        ...refuse(
          "Nothing was changed. Show the person wouldDo, and call add again with overwrite: true once they agree."
        ),
        confirmRequired: true,
        wouldDo: `Install ${names.join(", ")}: create ${plan.create.length} file${plan.create.length === 1 ? "" : "s"} and replace ${willOverwrite.length} existing one${willOverwrite.length === 1 ? "" : "s"} (listed in overwritten) with the registry's version. All of them are committed, so git can restore any local edits.`,
        created: plan.create,
        overwritten: willOverwrite,
      };
    }
  }

  const { args } = shadcnArgs(names, willOverwrite.length > 0);
  const command = `npx ${args.join(" ")}`;
  const keysBefore = envKeySnapshot(cwd);
  const r = await capture("npx", args, { cwd, timeoutMs: 10 * 60_000 });
  const filesAfter = await gitSnapshot(cwd);
  const keysAfter = envKeySnapshot(cwd);

  const changed =
    filesBefore && filesAfter
      ? [...filesAfter].filter(([path, st]) => filesBefore.get(path) !== st).map(([path]) => path).sort()
      : [];
  const planned = new Set([...plan.create, ...willOverwrite]);
  const envKeysAdded = new Set<string>();
  for (const [file, keys] of keysAfter) {
    for (const k of keys) if (!keysBefore.get(file)?.has(k)) envKeysAdded.add(k);
  }

  // shadcn exits 0 when it stops on an overwrite prompt nobody can answer.
  const blocked = unansweredOverwrite(r.out);
  const ok = r.code === 0 && blocked === null;
  return {
    ok,
    items: names,
    command,
    created: changed.filter((f) => filesAfter?.get(f) === "??"),
    overwritten: changed.filter((f) => willOverwrite.includes(f)),
    alsoChanged: changed.filter((f) => filesAfter?.get(f) !== "??" && !planned.has(f)),
    envKeysAdded: [...envKeysAdded].sort(),
    output: tail(r.out, redact),
    next: ok
      ? envKeysAdded.size > 0
        ? "Installed. Fill in the new keys with env_set; each feature turns on when its keys exist."
        : "Installed. Call status to see which providers are configured."
      : blocked
        ? `Nothing was installed: shadcn stopped to ask about ${blocked}, which already exists. Commit it, then run shipkit add in a terminal.`
        : "shadcn add failed. Read output for the cause; nothing was rolled back, so check the file lists.",
  };
}
