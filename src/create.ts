import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { add } from "./add.js";
import { TEMPLATE_REPOS, UPSTREAM_REMOTE } from "./constants.js";
import { stripRegistryUnit } from "./registry-unit.js";
import {
  canAccessRepo,
  commandExists,
  detectPackageManager,
  isNonInteractive,
  run,
  runOrThrow,
  validateProjectName,
  validateTemplateRepo,
} from "./utils.js";

/** The version doing the generating. `@latest` would run whatever was published last. */
const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

/** Project-scoped MCP config. Same shape Claude Code, Cursor and VS Code read. */
export const MCP_JSON = {
  mcpServers: {
    shipkit: { command: "npx", args: ["-y", `create-shipkit-app@${version}`, "mcp"] },
  },
};

export const MCP_CONFIG_FILES = [".mcp.json", ".cursor/mcp.json"];

/** Write each MCP config file that is not there yet. Returns the ones written. */
export function writeMcpConfig(targetDir: string): string[] {
  return MCP_CONFIG_FILES.filter((file) => {
    const path = resolve(targetDir, file);
    if (existsSync(path)) return false;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(MCP_JSON, null, 2)}\n`);
    return true;
  });
}

export interface CreateOptions {
  yes?: boolean;
  template?: string;
  directory?: string;
  install?: boolean;
  add?: string;
}

/**
 * Find the best accessible template repo.
 */
async function resolveTemplate(
  preferred?: string
): Promise<{ owner: string; name: string; label: string } | null> {
  if (preferred) {
    const err = validateTemplateRepo(preferred);
    if (err) {
      p.log.error(err);
      return null;
    }
    const parts = preferred.split("/");
    const owner = parts[0];
    const name = parts[1];
    if (!owner || !name) {
      p.log.error("Template must be in format 'owner/repo'");
      return null;
    }
    const accessible = await canAccessRepo(`https://github.com/${preferred}.git`);
    if (accessible) return { owner, name, label: preferred };
    p.log.warn(`Cannot access ${preferred}, trying defaults...`);
  }

  for (const repo of TEMPLATE_REPOS) {
    const url = `https://github.com/${repo.owner}/${repo.name}.git`;
    p.log.info(`Checking access to ${pc.cyan(repo.label)}...`);
    if (await canAccessRepo(url)) {
      p.log.success(`Using ${pc.green(repo.label)}`);
      return repo;
    }
    p.log.warn(`No access to ${repo.label}`);
  }

  return null;
}

export async function create(projectName: string | undefined, opts: CreateOptions): Promise<void> {
  const nonInteractive = opts.yes ?? isNonInteractive();

  p.intro(pc.bgCyan(pc.black(" create-shipkit-app ")));

  // --- Preflight checks ---
  const hasGh = await commandExists("gh");
  const hasGit = await commandExists("git");

  if (!hasGit) {
    p.log.error("git is required but not found on PATH.");
    process.exit(1);
  }

  // --- Project name ---
  let name = projectName;
  if (!name) {
    if (nonInteractive) {
      p.log.error("Project name is required in non-interactive mode.");
      process.exit(1);
    }
    const input = await p.text({
      message: "What is your project name?",
      placeholder: "my-shipkit-app",
      validate: (value) => (value ? validateProjectName(value) : "Project name is required"),
    });
    if (p.isCancel(input)) {
      p.cancel("Cancelled.");
      process.exit(0);
    }
    name = input;
  } else {
    const err = validateProjectName(name);
    if (err) {
      p.log.error(err);
      process.exit(1);
    }
  }

  // --- Target directory ---
  const targetDir = resolve(opts.directory ?? name);
  if (existsSync(targetDir)) {
    if (nonInteractive) {
      p.log.error(`Directory ${targetDir} already exists.`);
      process.exit(1);
    }
    const overwrite = await p.confirm({
      message: `Directory ${pc.yellow(targetDir)} already exists. Continue?`,
      initialValue: false,
    });
    if (p.isCancel(overwrite) || !overwrite) {
      p.cancel("Cancelled.");
      process.exit(0);
    }
  }

  // --- Resolve template ---
  const template = await resolveTemplate(opts.template);
  if (!template) {
    p.log.error("No accessible template repository found. Check your GitHub authentication.");
    process.exit(1);
  }

  const templateSlug = `${template.owner}/${template.name}`;

  // --- Confirm plan ---
  if (!nonInteractive) {
    const plan = await p.confirm({
      message: `Create ${pc.green(name)} from ${pc.cyan(templateSlug)} in ${pc.yellow(targetDir)}?`,
      initialValue: true,
    });
    if (p.isCancel(plan) || !plan) {
      p.cancel("Cancelled.");
      process.exit(0);
    }
  }

  // --- Create repo ---
  const s = p.spinner();
  const parentDir = resolve(targetDir, "..");

  if (hasGh) {
    // Use gh CLI to create from template (creates GitHub repo + clones)
    s.start("Creating repository from template...");
    const ghResult = await run(
      "gh",
      ["repo", "create", name, "--template", templateSlug, "--clone", "--public"],
      { cwd: parentDir }
    );

    if (ghResult === null) {
      s.stop("gh repo create failed, falling back to git clone...");
      // Fallback: plain clone
      await runOrThrow("git", ["clone", `https://github.com/${templateSlug}.git`, targetDir]);
    } else {
      s.stop("Repository created on GitHub and cloned.");
    }
  } else {
    // No gh CLI — plain clone
    s.start("Cloning template...");
    await runOrThrow("git", ["clone", `https://github.com/${templateSlug}.git`, targetDir]);
    s.stop("Template cloned.");
    p.log.info(`Tip: Install ${pc.cyan("gh")} CLI to auto-create a GitHub repo.`);
  }

  // --- Setup upstream remote ---
  // The upstream is the template this project was created from, so `shipkit sync`
  // pulls from the same place. Bones is the root; ShipKit's own upstream is Bones.
  s.start("Setting up upstream remote...");
  const upstreamUrl = `https://github.com/${templateSlug}.git`;
  if (upstreamUrl) {
    const existing = await run("git", ["remote", "get-url", UPSTREAM_REMOTE], {
      cwd: targetDir,
    });
    if (existing) {
      await run("git", ["remote", "set-url", UPSTREAM_REMOTE, upstreamUrl], {
        cwd: targetDir,
      });
    } else {
      await run("git", ["remote", "add", UPSTREAM_REMOTE, upstreamUrl], {
        cwd: targetDir,
      });
    }
    s.stop(`Upstream remote set to ${pc.cyan(upstreamUrl)}`);
  } else {
    s.stop("No accessible upstream found (can be added later).");
  }

  // --- Graft upstream history ---
  // gh repo create --template produces a single "Initial commit" with no
  // relation to the template's git history.  We merge upstream with
  // --allow-unrelated-histories so that future `shipkit sync` (regular
  // merge) works without needing that flag every time.
  //
  // Because the files are identical at creation time, any add/add conflicts
  // are resolved automatically by keeping "ours" (the cloned template).
  if (upstreamUrl) {
    s.start("Grafting upstream history...");
    await run("git", ["fetch", UPSTREAM_REMOTE], { cwd: targetDir });
    const mergeBase = await run("git", ["merge-base", "HEAD", `${UPSTREAM_REMOTE}/main`], {
      cwd: targetDir,
    });
    if (mergeBase === null) {
      // No common ancestor — graft with allow-unrelated-histories
      const graft = await run(
        "git",
        [
          "merge",
          `${UPSTREAM_REMOTE}/main`,
          "--allow-unrelated-histories",
          "--no-edit",
          "-m",
          "chore: graft upstream template history\n\nConnects this repo's history with the upstream template,\nenabling clean future syncs via 'shipkit sync'.",
        ],
        { cwd: targetDir }
      );
      if (graft !== null) {
        s.stop("Upstream history grafted.");
      } else {
        // Merge had conflicts (expected: add/add from identical files).
        // Auto-resolve by keeping ours and completing the merge.
        p.log.info("Resolving graft conflicts (keeping local versions)...");
        const conflicted = await run("git", ["diff", "--name-only", "--diff-filter=U"], {
          cwd: targetDir,
        });
        if (conflicted) {
          for (const file of conflicted.split("\n").filter(Boolean)) {
            await run("git", ["checkout", "--ours", file], { cwd: targetDir });
            await run("git", ["add", file], { cwd: targetDir });
          }
        }
        // Also stage any auto-merged files
        await run("git", ["add", "-A"], { cwd: targetDir });
        const commit = await run(
          "git",
          [
            "commit",
            "--no-edit",
            "-m",
            "chore: graft upstream template history\n\nConnects this repo's history with the upstream template,\nenabling clean future syncs via 'shipkit sync'.\n\nConflicts auto-resolved by keeping local versions.",
          ],
          { cwd: targetDir }
        );
        if (commit !== null) {
          s.stop("Upstream history grafted (conflicts auto-resolved).");
        } else {
          s.stop("History graft incomplete — run 'shipkit sync --direct' to retry.");
        }
      }
    } else {
      s.stop("Histories already connected.");
    }
  }

  // --- Drop the shadcn registry ---
  // A new site never publishes /r/*.json, and the files go stale the moment a
  // template page is deleted. Later `shipkit sync` runs keep them out too.
  if (await stripRegistryUnit(targetDir)) {
    p.log.info("Removed the template's shadcn registry files (this site does not publish them).");
  }

  // --- Install dependencies ---
  // Bones uses pnpm and ShipKit uses bun; follow the template's package.json.
  const pm = await detectPackageManager(targetDir);
  const shouldInstall = opts.install !== false;
  if (shouldInstall) {
    s.start(`Installing dependencies with ${pm}...`);
    const installed = await run(pm, ["install"], { cwd: targetDir });
    if (installed === null) {
      s.stop(`${pm} install failed. Run it yourself after fixing the error above.`);
    } else {
      s.stop("Dependencies installed.");
    }
  }

  // --- .env.local with the one secret every project needs ---
  // ShipKit refuses to derive a session secret from the public URL, so a build
  // without APP_SECRET fails. Generate it here; the person never has to know.
  const envLocal = resolve(targetDir, ".env.local");
  if (!existsSync(envLocal)) {
    writeFileSync(
      envLocal,
      [
        "# Generated by create-shipkit-app. Add service keys below; features turn on when their keys exist.",
        `APP_SECRET=${randomBytes(32).toString("hex")}`,
        "AUTH_STRATEGY=better-auth",
        "",
      ].join("\n")
    );
    p.log.success("Wrote .env.local with APP_SECRET and AUTH_STRATEGY=better-auth");
  }

  // --- MCP config so a coding agent can operate the project from the first prompt ---
  // Claude Code reads .mcp.json and Cursor reads .cursor/mcp.json; both ask
  // the person before trusting a server a project brought with it.
  const wrote = writeMcpConfig(targetDir);
  if (wrote.length > 0) {
    p.log.success(`Wrote ${wrote.join(" and ")} so your coding agent can run ShipKit tools`);
  }

  // --- Registry items ---
  if (opts.add) {
    if (!shouldInstall) {
      p.log.warn("--add needs dependencies installed; skipping. Run 'shipkit add' after installing.");
    } else {
      await add([opts.add], { yes: nonInteractive, cwd: targetDir });
    }
  }

  // --- Done ---
  p.outro(pc.green("✓ ShipKit project created!"));

  console.log();
  console.log(`  ${pc.bold("Next steps:")}`);
  console.log();
  console.log(`  ${pc.cyan("cd")} ${name}`);
  if (!shouldInstall) {
    console.log(`  ${pc.cyan(`${pm} install`)}`);
  }
  console.log(`  ${pc.dim("Add DATABASE_URL and service keys to")} ${pc.cyan(".env.local")}`);
  console.log(`  ${pc.cyan(`${pm} dev`)}`);
  console.log();
  console.log(`  ${pc.dim("Add integrations:")} ${pc.cyan("npx shadcn add @shipkit/<item>")}`);
  console.log();
  console.log(`  ${pc.dim("Sync upstream:")} ${pc.cyan("shipkit sync")}`);
  console.log(`  ${pc.dim("Deploy:")}         ${pc.cyan("shipkit deploy")}`);
  console.log();
}
