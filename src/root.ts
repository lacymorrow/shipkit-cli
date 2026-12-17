import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * The folder a tool should act on, worked out fresh on every call.
 *
 * The server is started in one folder and never told when the tree under it
 * changes. A project made by `create` can land in that folder or in a child of
 * it, and any later tool that moves things must be found the same way, so
 * nothing caches the answer: the folder itself if it holds a package.json,
 * otherwise its single child folder that does, otherwise the folder itself.
 */
export function resolveRoot(base: string): string {
  if (existsSync(join(base, "package.json"))) return base;
  let children: string[] = [];
  try {
    children = readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules")
      .map((e) => join(base, e.name))
      .filter((d) => existsSync(join(d, "package.json")));
  } catch {
    return base;
  }
  return children.length === 1 ? (children[0] as string) : base;
}
