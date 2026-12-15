import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { addForAgent } from "./agent-add.js";
import { createForAgent } from "./create-agent.js";
import { doctor } from "./doctor.js";
import { envSet } from "./env-set.js";
import { type Approval, dbRun, deployForAgent, syncApply, syncCheck } from "./ops.js";
import { resolveRoot } from "./root.js";
import { getStatus } from "./status.js";
import { stripeSetup } from "./stripe.js";

/**
 * `shipkit mcp`: a stdio MCP server so a coding agent can operate the ShipKit
 * or Bones project in the folder it was started from.
 *
 * stdout is the protocol channel. Nothing in this file, or anything it calls,
 * may print to stdout; child processes run with captured output for that reason.
 *
 * Every call works out its project folder again (see root.ts), so a tool that
 * changes the tree under the start folder is seen by the next call.
 *
 * Three kinds of tool:
 *   read only          status, doctor, sync_check
 *   writes the project create, add, env_set
 *   needs confirm      db_migrate, sync_apply, deploy, stripe_setup
 *   asks the person    deploy, stripe_setup, and db_migrate on a remote database (or a planToken)
 */

function reply(data: object) {
  // Lead with the verdict so an agent, or a person reading a log, sees it first.
  const { ok, confirmRequired, wouldDo, ...rest } = data as Record<string, unknown>;
  const ordered = {
    ...(ok === undefined ? {} : { ok }),
    ...(confirmRequired ? { confirmRequired } : {}),
    ...(wouldDo ? { wouldDo } : {}),
    ...rest,
  };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(ordered, null, 2) }],
    structuredContent: ordered,
    // Asking for confirmation is the tool working, not the tool failing.
    isError: ok === false && !confirmRequired,
  };
}

const READ_ONLY = { readOnlyHint: true, openWorldHint: true };
const confirm = z
  .boolean()
  .optional()
  .describe("Leave unset first: the tool then changes nothing and returns wouldDo. Set true only after the person has agreed to it.");

const planTokenInput = z
  .string()
  .optional()
  .describe("The planToken from the refusal, passed back unchanged with confirm: true. Not needed if the client asks the person itself.");

/** A way to put a yes/no question to the person, if the client has one. */
function askPerson(server: McpServer): Approval["ask"] {
  const elicitation = server.server.getClientCapabilities()?.elicitation;
  if (!elicitation || (!elicitation.form && elicitation.url)) return undefined;
  return async (message) => {
    const answer = await server.server.elicitInput(
      {
        message,
        requestedSchema: {
          type: "object",
          properties: { approve: { type: "boolean", title: "Yes, run this" } },
          required: ["approve"],
        },
      },
      { timeout: 10 * 60_000 }
    );
    return answer.action === "accept" && answer.content?.approve === true;
  };
}

export function createServer(base: string, version: string): McpServer {
  // Per call, never cached: `create` and any later tool can change what the project root is.
  const root = () => resolveRoot(base);
  const server = new McpServer({ name: "shipkit", version });

  server.registerTool(
    "status",
    {
      title: "Project status",
      description:
        "Report on the ShipKit or Bones project in the current folder: whether it is one, its template version against the latest upstream, which providers are configured, and whether a database is set. Read only. Env vars are reported by name, never by value. Call this first. In a folder with no project it says so and names the create tool.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => reply(await getStatus(root()))
  );

  server.registerTool(
    "create",
    {
      title: "Create a new app",
      description:
        "Scaffold a new app from Bones, the free public ShipKit template, into this folder if it is empty or into a new folder called name. Local only: it makes no GitHub repo and installs nothing. Sets the template as the upstream remote so sync_check works. Refuses a folder that already has files. Call status first; it names this tool when there is no project.",
      inputSchema: {
        name: z
          .string()
          .optional()
          .describe("Folder to create inside the current one. Leave unset to use the current folder, which must be empty."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ name }) => reply(await createForAgent(base, name))
  );

  server.registerTool(
    "doctor",
    {
      title: "Check the project",
      description:
        "Find what would stop this project from building or running: missing env keys, half-configured providers, missing dependencies, wrong Node version. Read only. Every problem comes with a fix. Call it when something does not work, and before deploy.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => reply(await doctor(root()))
  );

  server.registerTool(
    "add",
    {
      title: "Add a feature",
      description:
        "Install ShipKit registry items into this project (runs npx shadcn add @shipkit/<item>). It plans first: if existing files would be replaced it changes nothing and lists them, and you call again with overwrite: true. It refuses to replace a file whose current contents are not committed. Returns the files created and replaced and the env key names added. Can take a minute or more.",
      inputSchema: {
        items: z.array(z.string()).min(1).describe('Registry item names, for example ["payments", "email"]'),
        overwrite: z
          .boolean()
          .optional()
          .describe("Replace existing files. Only set this after a first call listed what would be replaced."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ items, overwrite }) => reply(await addForAgent(root(), items, overwrite))
  );

  server.registerTool(
    "env_set",
    {
      title: "Set an env var",
      description:
        "Write one key to .env.local, adding it or replacing its current value, quoted so Next.js reads back exactly what you passed. The value is stored and never returned or logged. Refuses if .env.local is not git-ignored. For a secret you do not have, ask the person for it; do not invent one.",
      inputSchema: {
        name: z.string().describe("The env var name, for example RESEND_API_KEY"),
        value: z.string().describe("The value to store. An empty string turns the feature off."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ name, value }) => reply(await envSet(root(), name, value))
  );

  server.registerTool(
    "sync_check",
    {
      title: "Check for template updates",
      description:
        "Fetch the upstream template and report how many commits this project is behind, what they are, and whether merging them would conflict. Changes no files.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => reply(await syncCheck(root()))
  );

  server.registerTool(
    "sync_apply",
    {
      title: "Merge template updates",
      description:
        "Merge the upstream template's new commits into a new local branch. It switches the working tree to that branch and leaves it there; if the merge conflicts, it stops mid-merge on that branch for you to resolve. Never pushes, never opens a pull request, and never changes the branch you were on. The result says which branch is checked out and whether a merge is in progress. Needs confirm: true; without it, returns what it would do.",
      inputSchema: { confirm },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ confirm }) => reply(await syncApply(root(), confirm))
  );

  server.registerTool(
    "db_migrate",
    {
      title: "Run database migrations",
      description:
        "Run the project's db:migrate script against the database in DATABASE_URL. Needs confirm: true; without it, returns the command and whether the database is local or remote.",
      inputSchema: { confirm, planToken: planTokenInput },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ confirm, planToken }) => reply(await dbRun(root(), "migrate", { confirm, planToken, ask: askPerson(server) }))
  );

  server.registerTool(
    "stripe_setup",
    {
      title: "Create a Stripe test product and price",
      description:
        "Create a product and a price in Stripe TEST mode and write the price id to STRIPE_PRICE_ID in .env.local. Test mode only: it refuses any key that is not sk_test_ or rk_test_ before contacting Stripe. The key is read from STRIPE_SECRET_KEY (set it with env_set), never passed here. Name, amount and currency come from the arguments or shipkit.pricing.json. Needs confirm: true; without it, returns what it would create.",
      inputSchema: {
        name: z.string().optional().describe("Product name, for example Pro"),
        amount: z.number().int().optional().describe("Price in the smallest currency unit: 1900 is $19.00"),
        currency: z.string().optional().describe("Three-letter currency code, for example usd"),
        interval: z.enum(["month", "year"]).optional().describe("Leave unset for a one-time price"),
        confirm,
        planToken: planTokenInput,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ name, amount, currency, interval, confirm, planToken }) =>
      reply(await stripeSetup(root(), { name, amount, currency, interval }, { confirm, planToken, ask: askPerson(server) }))
  );

  server.registerTool(
    "deploy",
    {
      title: "Deploy to production",
      description:
        "Deploy this project to production with the Vercel CLI, or the repo's deploy workflow if there is no CLI. With the Vercel CLI it first pushes the keys in .env.local that the Vercel project lacks (names listed in the plan, values never shown), so the live site has its secrets. Needs confirm: true; without it, returns the exact command and what it would put live. Call doctor first.",
      inputSchema: { confirm, planToken: planTokenInput },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ confirm, planToken }) => reply(await deployForAgent(root(), { confirm, planToken, ask: askPerson(server) }))
  );

  return server;
}

export async function mcp(version: string): Promise<void> {
  await createServer(process.cwd(), version).connect(new StdioServerTransport());
}
