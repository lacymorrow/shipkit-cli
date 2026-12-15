# create-shipkit-app

Scaffold and manage [ShipKit](https://shipkit.io) sites from the command line.

## Quick start

```bash
npm create shipkit-app@latest my-new-site
```

Or install globally:

```bash
npm install -g create-shipkit-app
shipkit create my-new-site
```

## Commands

| Command | What it does |
|---------|--------------|
| `shipkit create [name]` | Create a new project from [Bones](https://github.com/shipkit-io/bones), the public root template (or `--template lacymorrow/shipkit` for the everything-included build). Creates a GitHub repo (via `gh`), clones it, sets the `upstream` remote to the template, grafts upstream history so future syncs merge cleanly, and installs with the template's package manager. |
| `shipkit add <items...>` | Add ShipKit registry items (`npx shadcn add @shipkit/<item>`), for example `shipkit add payments email`. Adds `--overwrite` automatically for items that replace a Bones stub (payments, storage, payload). `shipkit create my-app --add payments,email` does it right after install. |
| `shipkit sync` | Pull upstream template changes into your project. Opens a PR branch by default; use `--direct` to merge into the current branch. |
| `shipkit deploy` | Deploy your ShipKit site to Vercel. |
| `shipkit mcp` | Run an MCP server over stdio so a coding agent can work on the project. See [Use it from your coding agent](#use-it-from-your-coding-agent). |

All commands support `-y` / `--yes` for non-interactive use (CI, agents):

```bash
npx create-shipkit-app my-new-site --yes
shipkit sync --yes --direct
```

### `create` options

- `-t, --template <owner/repo>`: template repo to scaffold from (defaults to ShipKit Premium, falls back to [shipkit-io/bones](https://github.com/shipkit-io/bones))
- `-d, --directory <dir>`: target directory
- `--no-install`: skip dependency installation

## Use it from your coding agent

`shipkit mcp` is an MCP server for the project in the current folder. It works on free Bones projects and on ShipKit. New projects get a `.mcp.json` and a `.cursor/mcp.json`, so Claude Code and Cursor find it on their own and ask once before using it.

To add it to an existing project, run this from the project root. In an empty folder, start the server there and ask the agent to build your app: `status` tells it to call `create`.

```bash
# Pin a version, so a new release never runs next to your secrets unasked
VERSION=$(npm view create-shipkit-app version)

# Claude Code
claude mcp add shipkit -- npx -y create-shipkit-app@$VERSION mcp

# Codex
codex mcp add shipkit -- npx -y create-shipkit-app@$VERSION mcp
```

| Tool | What it does |
|------|--------------|
| `status` | Says whether this is a ShipKit or Bones project, its template version against the latest upstream, which providers are configured, and whether `DATABASE_URL` is set. In a folder with no project it says so and names `create`. |
| `create` | Scaffolds a new app from Bones, the free public template, into an empty folder or a new folder you name. Local only: no GitHub repo, no install. It can't use any other template. |
| `doctor` | Finds what would stop a build: missing env keys, half-configured providers, missing dependencies, an old Node. Every problem comes with a fix. |
| `sync_check` | Fetches the template and reports how many commits you're behind and whether merging them would conflict. |
| `add` | Installs registry items, the same as `shipkit add`. It plans first, and if existing files would be replaced it changes nothing until called again with `overwrite: true`. It never replaces a file with uncommitted changes. |
| `env_set` | Writes one key to `.env.local`. Refuses if that file isn't git-ignored. |
| `stripe_setup` | Creates a Stripe product and price in **test mode** and writes `STRIPE_PRICE_ID` to `.env.local`. Name, amount and currency come from its arguments or `shipkit.pricing.json`. It reads `STRIPE_SECRET_KEY` and refuses anything that isn't an `sk_test_` or `rk_test_` key, before it contacts Stripe. A live key in the project or in your environment is refused, and so is a key it can't identify. |
| `sync_apply` | Merges template updates into a new local branch. It doesn't push. |
| `db_migrate` | Runs the project's own `db:migrate` script. |
| `deploy` | Deploys to production with the Vercel CLI, or the repo's deploy workflow. With the Vercel CLI it first pushes the keys in `.env.local` that the Vercel project doesn't have yet; the plan lists their names. It never overwrites a key the project already has, and never sends a `DATABASE_URL` that points at your own machine. |

Every call works out the project folder again, so a project that `create` just made is the one the next tool sees.

`status`, `doctor` and `sync_check` only read. `sync_apply`, `db_migrate`, `stripe_setup` and `deploy` do nothing unless called with `confirm: true`; without it they return a `wouldDo` line describing exactly what would happen, so the agent can show you first.

**`confirm` is a prompt to the agent, not a lock.** The agent sets it, so it isn't proof that you agreed. If your client supports MCP elicitation, `deploy`, `stripe_setup` and `db_migrate` against a remote database also ask you directly, and that is a real question to a person. Most clients don't, Cursor among them. There the agent supplies both `confirm` and the `planToken` itself. The token only stops a first-call run on a plan that has since changed; it doesn't involve you. **So your client's own tool approval is the real lock: don't set `deploy`, `stripe_setup`, `db_migrate` or `sync_apply` to auto-approve.**

Tested with: Claude Code and Codex, driven in their apps. Cursor connects, lists the tools and calls them over stdio JSON-RPC, and a client with no elicitation was checked that way; the Cursor app itself has not been driven.

Env values never appear in a tool result. Tools report env vars by name, and command output is scrubbed of the values in your env files before the agent sees it.

## Requirements

- Node.js 18+
- `git` (required)
- [`gh` CLI](https://cli.github.com) (optional, enables GitHub repo creation)

## Development

```bash
bun install
bun run build      # tsup -> dist/index.js
bun run typecheck
node dist/index.js create --help
```

This CLI previously lived in the [lacymorrow/shipkit](https://github.com/lacymorrow/shipkit) repo under `cli/`. It was extracted so the ShipKit template ships lighter.

## License

MIT
