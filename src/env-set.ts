import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { envEntries } from "./status.js";
import { capture } from "./utils.js";

/**
 * Write one key to .env.local for an agent. The value goes into the file and
 * nowhere else: it is not returned, logged, or included in any error.
 */

export interface EnvSetResult {
  ok: boolean;
  name: string;
  file: ".env.local";
  action: "added" | "updated" | "none";
  next: string;
}

const FILE = ".env.local";

/** Names env_set wrote in this server process, per project folder. A deploy may push these. */
const written = new Map<string, Set<string>>();
export const writtenThisSession = (cwd: string): Set<string> => written.get(cwd) ?? new Set();

/**
 * The text to put after NAME= so that dotenv and dotenv-expand, which Next.js
 * uses, read back exactly `value`. Returns null when no form can hold it.
 *
 * Single quotes and backticks keep every character as written. Double quotes
 * do not (they turn \n into a newline), so they are never used. The one thing
 * that is still special inside quotes is $, which dotenv-expand treats as a
 * variable unless it is written \$.
 */
export function serializeEnvValue(value: string): string | null {
  if (/^[A-Za-z0-9_@%+=:,./-]*$/.test(value)) return value;
  // A backslash right before a $ would be read as the escape for it.
  if (/\\\$/.test(value)) return null;
  const body = value.replace(/\$/g, "\\$");
  if (!value.includes("'")) return `'${body}'`;
  if (!value.includes("`")) return `\`${body}\``;
  return null;
}

export async function envSet(cwd: string, name: string, value: string): Promise<EnvSetResult> {
  const refuse = (next: string): EnvSetResult => ({ ok: false, name, file: FILE, action: "none", next });

  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    // The name is echoed only once it is known to be a name, not a pasted secret.
    return { ...refuse("Env var names are letters, digits and underscores, like STRIPE_SECRET_KEY."), name: "" };
  }
  if (/[\r\n]/.test(value)) return refuse("The value has a line break. Env values are one line.");
  if (!existsSync(join(cwd, "package.json"))) {
    return refuse("No package.json here. Start the server from the project root.");
  }

  // Refuse to put a secret where git would pick it up.
  const inGit = (await capture("git", ["rev-parse", "--git-dir"], { cwd })).code === 0;
  if (inGit && (await capture("git", ["check-ignore", "-q", FILE], { cwd })).code !== 0) {
    return refuse(`${FILE} is not git-ignored, so the value could be committed. Add ${FILE} to .gitignore, then call env_set again.`);
  }

  const path = join(cwd, FILE);
  // A link would carry the value to wherever it points, possibly a tracked file.
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    return refuse(`${FILE} is a symlink, so the value would be written somewhere else. Replace it with a regular file, then call env_set again.`);
  }
  const text = stat ? readFileSync(path, "utf8").replace(/\r\n?/g, "\n") : "";
  const serialized = serializeEnvValue(value);
  if (serialized === null) {
    return refuse("This value cannot be stored in a way Next.js reads back unchanged (it has both a single quote and a backtick, or a backslash before a $). Ask the person to add it to .env.local by hand.");
  }
  const entry = `${name}=${serialized}`;
  // The last assignment wins when read back, and its old value may span lines:
  // replace all of it, so no part of an old key is left behind.
  const old = [...text.matchAll(envEntries())].filter((m) => m[1] === name).pop();
  const next = old
    ? `${text.slice(0, old.index)}${entry}${text.slice(old.index + old[0].length)}`
    : `${text.replace(/\n+$/, "")}${text.trim() ? "\n" : ""}${entry}`;
  writeFileSync(path, `${next.replace(/\n+$/, "")}\n`, { mode: 0o600 });

  written.set(cwd, (written.get(cwd) ?? new Set()).add(name));
  return {
    ok: true,
    name,
    file: FILE,
    action: old ? "updated" : "added",
    next: value
      ? "Saved. Restart the dev server to pick it up. Call status or doctor to see what it turned on."
      : "Saved as empty, which turns the feature off.",
  };
}
