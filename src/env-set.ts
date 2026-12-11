import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
  const written = serializeEnvValue(value);
  if (written === null) {
    return refuse("This value cannot be stored in a way Next.js reads back unchanged (it has both a single quote and a backtick, or a backslash before a $). Ask the person to add it to .env.local by hand.");
  }
  const entry = `${name}=${written}`;
  const at = lines.findIndex((l) => new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`).test(l));
  if (at >= 0) {
    lines[at] = entry;
  } else {
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    lines.push(entry);
  }
  writeFileSync(path, `${lines.join("\n").replace(/\n+$/, "")}\n`, { mode: 0o600 });

  return {
    ok: true,
    name,
    file: FILE,
    action: at >= 0 ? "updated" : "added",
    next: value
      ? "Saved. Restart the dev server to pick it up. Call status or doctor to see what it turned on."
      : "Saved as empty, which turns the feature off.",
  };
}
