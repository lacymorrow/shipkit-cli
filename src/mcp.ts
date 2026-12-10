import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { execa } from "execa";
import { z } from "zod";
import { isValidItem, parseItems, shadcnArgs, unansweredOverwrite } from "./add.js";
import { envKeysIn, getStatus, hasShipkitRegistry } from "./status.js";

/**
 * `shipkit mcp`: a stdio MCP server so a coding agent can operate the ShipKit
 * or Bones project in the folder it was started from.
 *
 * stdout is the protocol channel. Nothing in this file, or anything it calls,
 * may print to stdout; child processes run with piped output for that reason.
 */

const ENV_FILES = [".env.local", ".env.example", ".env"];

export interface AddResult {
  ok: boolean;
  items: string[];
  command: string;
  overwrite: boolean;
  filesChanged: string[];
  /** Names only. The agent or the person fills the values in. */
  envKeysAdded: string[];
  /** Last lines of shadcn's output, with anything after KEY= removed. */
  output: string;
  next: string;
}

/** `git status --porcelain` as a path -> status map, or null outside a git repo. */
async function gitSnapshot(cwd: string): Promise<Map<string, string> | null> {
  const r = await execa("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd,
    reject: false,
  });
  if (r.exitCode !== 0) return null;
  const map = new Map<string, string>();
  for (const line of r.stdout.split("\n")) {
    if (line.length > 3) map.set(line.slice(3), line.slice(0, 2));
  }
  return map;
}

function envKeySnapshot(cwd: string): Map<string, Set<string>> {
  return new Map(ENV_FILES.map((f) => [f, envKeysIn(join(cwd, f), { includeEmpty: true })]));
}

/** Keep the tail of a tool's output and never echo an env value. */
export function redactOutput(text: string, lines = 25): string {
  return text
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    .split("\n")
    .filter((l) => l.trim())
    .slice(-lines)
    .map((l) => l.replace(/\b([A-Z][A-Z0-9_]{2,})=\S.*$/, "$1=<redacted>"))
    .join("\n");
}

/** Run `shadcn add` for the agent and report what it changed on disk. */
export async function addForAgent(
  cwd: string,
  items: string[],
  overwriteOpt?: boolean
): Promise<AddResult> {
  const names = parseItems(items);
  const { args, overwrite } = shadcnArgs(names, overwriteOpt);
  const command = `npx ${args.join(" ")}`;
  const base = { items: names, command, overwrite, filesChanged: [], envKeysAdded: [] };

  if (names.length === 0) {
    return { ...base, ok: false, output: "", next: "Name at least one item, for example payments." };
  }
  const bad = names.filter((n) => !isValidItem(n));
  if (bad.length > 0) {
    return {
      ...base,
      ok: false,
      output: "",
      next: `Not a registry item name: ${bad.join(", ")}. Use lowercase names like payments or email.`,
    };
  }
  if (!hasShipkitRegistry(cwd)) {
    return {
      ...base,
      ok: false,
      output: "",
      next: "This folder has no @shipkit registry in components.json. Call status to check the project, and run from the project root.",
    };
  }

  const filesBefore = await gitSnapshot(cwd);
  const keysBefore = envKeySnapshot(cwd);
  const r = await execa("npx", args, { cwd, reject: false, all: true, stdin: "ignore" });
  const filesAfter = await gitSnapshot(cwd);
  const keysAfter = envKeySnapshot(cwd);

  const filesChanged =
    filesBefore && filesAfter
      ? [...filesAfter].filter(([path, st]) => filesBefore.get(path) !== st).map(([path]) => path)
      : [];
  const envKeysAdded = new Set<string>();
  for (const [file, keys] of keysAfter) {
    for (const k of keys) if (!keysBefore.get(file)?.has(k)) envKeysAdded.add(k);
  }

  const blocked = unansweredOverwrite(r.all ?? "");
  const ok = r.exitCode === 0 && !blocked;
  return {
    ...base,
    ok,
    filesChanged: filesChanged.sort(),
    envKeysAdded: [...envKeysAdded].sort(),
    output: redactOutput(r.all ?? ""),
    next: ok
      ? envKeysAdded.size > 0
        ? "Fill in the new keys in .env.local. Each feature turns on when its keys exist."
        : "Installed. Call status to see which providers are configured."
      : blocked
        ? `Stopped: ${blocked} already exists, so shadcn wrote no source files. Call add again with overwrite: true to replace it, after checking the file has no local edits worth keeping.`
        : "shadcn add failed. Read output for the cause; nothing was rolled back, so check filesChanged.",
  };
}

function reply(data: object, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data as Record<string, unknown>,
    isError,
  };
}

export async function mcp(version: string): Promise<void> {
  const cwd = process.cwd();
  const server = new McpServer({ name: "shipkit", version });

  server.registerTool(
    "status",
    {
      title: "Project status",
      description:
        "Report on the ShipKit or Bones project in the current folder: whether it is one, its template version against the latest upstream, which providers are configured, and whether a database is set. Read only. Env vars are reported by name, never by value. Call this first.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => reply(await getStatus(cwd))
  );

  server.registerTool(
    "add",
    {
      title: "Add a feature",
      description:
        "Install ShipKit registry items into this project (runs npx shadcn add @shipkit/<item>). Writes files and may append empty keys to .env.local. Returns the files changed and the env key names added. Can take a minute or more.",
      inputSchema: {
        items: z
          .array(z.string())
          .min(1)
          .describe("Registry item names, for example [\"payments\", \"email\"]"),
        overwrite: z
          .boolean()
          .optional()
          .describe(
            "Overwrite existing files. Leave unset: it turns on by itself for items that replace a Bones stub."
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ items, overwrite }) => {
      const result = await addForAgent(cwd, items, overwrite);
      return reply(result, !result.ok);
    }
  );

  await server.connect(new StdioServerTransport());
}
