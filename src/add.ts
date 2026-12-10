import * as p from "@clack/prompts";
import pc from "picocolors";
import { isNonInteractive, run } from "./utils.js";

export interface AddOptions {
  yes?: boolean;
  overwrite?: boolean;
  cwd?: string;
}

/**
 * Items that replace a Bones stub file on install (see docs/agents/install.md in
 * shipkit-io/bones). shadcn needs --overwrite for those, and only those.
 */
export const STUB_OVERWRITERS = new Set(["payments", "storage", "payload"]);

/** Accept "stripe" or "@shipkit/stripe"; return the bare item name. */
export function normalizeItem(item: string): string {
  return item.trim().replace(/^@shipkit\//, "");
}

/** Bare, validated item names from user input like "payments,@shipkit/email". */
export function parseItems(items: string[]): string[] {
  return items.flatMap((i) => i.split(",")).map(normalizeItem).filter(Boolean);
}

/** Registry item names are lowercase slugs; anything else never reaches npx. */
export function isValidItem(name: string): boolean {
  return /^[a-z0-9][a-z0-9-]*$/.test(name);
}

/**
 * shadcn asks before replacing a file even with -y, and with no terminal to
 * answer it exits 0 having written nothing. Returns the file it stopped on.
 */
export function unansweredOverwrite(output: string): string | null {
  const m = /The file (\S+) already exists\. Would you like to overwrite\?[^\n]*$/.exec(
    output.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").trimEnd()
  );
  return m?.[1] ?? null;
}

/** The exact npx arguments `add` runs for these items. */
export function shadcnArgs(names: string[], overwrite?: boolean): { args: string[]; overwrite: boolean } {
  const ow = overwrite ?? names.some((n) => STUB_OVERWRITERS.has(n));
  const args = ["--yes", "shadcn@latest", "add", ...names.map((n) => `@shipkit/${n}`), "-y"];
  if (ow) args.push("--overwrite");
  return { args, overwrite: ow };
}

/**
 * Add ShipKit registry items to the project in cwd with `npx shadcn add`.
 * Bones registers the @shipkit registry in components.json, so bare names work.
 */
export async function add(items: string[], opts: AddOptions): Promise<void> {
  const cwd = opts.cwd ?? process.cwd();
  const names = parseItems(items);
  if (names.length === 0) {
    p.log.error("Name at least one item, for example: shipkit add payments email");
    process.exit(1);
  }

  const { args, overwrite } = shadcnArgs(names, opts.overwrite);

  p.log.info(`npx ${args.join(" ")}`);
  if (overwrite) {
    p.log.info(
      `--overwrite is on because ${names.filter((n) => STUB_OVERWRITERS.has(n)).join(", ") || "you asked for it"} replaces a Bones stub file.`
    );
  }

  const nonInteractive = opts.yes ?? isNonInteractive();
  if (!nonInteractive) {
    const go = await p.confirm({ message: "Run it?", initialValue: true });
    if (p.isCancel(go) || !go) {
      p.cancel("Cancelled.");
      process.exit(0);
    }
  }

  const s = p.spinner();
  s.start(`Adding ${names.join(", ")}...`);
  const out = await run("npx", args, { cwd, stdin: "ignore" });
  if (out === null) {
    s.stop("shadcn add failed. Run the command above yourself to see the error.");
    process.exit(1);
  }
  const blocked = unansweredOverwrite(out);
  if (blocked) {
    s.stop(`Stopped: ${blocked} already exists, so shadcn wrote no files.`);
    p.log.info(`Run it again with ${pc.cyan("--overwrite")} to replace it.`);
    process.exit(1);
  }
  s.stop(`Added ${names.join(", ")}.`);

  // shadcn prints the env keys it appended and each item's docs; show that.
  const tail = out.split("\n").filter((l) => l.trim()).slice(-25).join("\n");
  if (tail) console.log(`\n${pc.dim(tail)}\n`);
  p.log.info(`Fill in the empty keys in ${pc.cyan(".env.local")}; each feature turns on when its keys exist.`);
}
