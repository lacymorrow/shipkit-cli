import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { BONES_URL, createForAgent } from "../src/create-agent";
import { envSet } from "../src/env-set";
import { createServer } from "../src/mcp";
import { deployForAgent } from "../src/ops";
import { resolveRoot } from "../src/root";
import { stripeSetup } from "../src/stripe";

const dirs: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "shipkit-v11-"));
  dirs.push(dir);
  return dir;
}
function project(files: Record<string, string>, dir = tmp()): string {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const BONES = {
  "package.json": JSON.stringify({ name: "my-app", version: "0.2.3", packageManager: "npm@10.0.0" }),
  "components.json": JSON.stringify({ registries: { "@shipkit": "https://shipkit.io/r/{name}.json" } }),
  ".gitignore": ".env*.local\nnode_modules\n",
};
/** A local stand-in for the Bones repo, so no test touches the network. */
function fakeBones(): string {
  const dir = project(BONES);
  git(dir, "init", "-q", "-b", "main");
  // The machine's identity; the fixture gets one only where there is none (CI).
  try {
    if (!git(dir, "config", "user.email")) throw new Error("unset");
  } catch {
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "user.name", "test");
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}
async function connect(base: string) {
  const client = new Client({ name: "t", version: "1" }, { capabilities: {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([createServer(base, "1").connect(a), client.connect(b)]);
  return client;
}
async function approved<T extends { planToken?: string }>(
  call: (approval?: { confirm: boolean; planToken?: string }) => Promise<T>
): Promise<T> {
  const { planToken } = await call();
  return call({ confirm: true, planToken });
}

describe("tool surface", () => {
  test("ten tools: create and stripe_setup added, db_seed gone", async () => {
    const client = await connect(tmp());
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(
      ["add", "create", "db_migrate", "deploy", "doctor", "env_set", "status", "stripe_setup", "sync_apply", "sync_check"].sort()
    );
    await client.close();
  });

  test("create cannot be pointed at another template", async () => {
    const client = await connect(tmp());
    const create = (await client.listTools()).tools.find((t) => t.name === "create");
    expect(Object.keys(create?.inputSchema.properties ?? {})).toEqual(["name"]);
    expect(BONES_URL).toBe("https://github.com/shipkit-io/bones.git");
    expect(BONES_URL).not.toContain("lacymorrow/shipkit");
    await client.close();
  });
});

describe("empty folder", () => {
  test("status names the create tool instead of sending the agent elsewhere", async () => {
    const client = await connect(tmp());
    const result = (await client.callTool({ name: "status", arguments: {} })).structuredContent as { isShipkitProject: boolean; next: string; reason: string };
    expect(result.isShipkitProject).toBe(false);
    expect(result.next).toContain("create tool");
    expect(result.reason).not.toContain("Run from the project root");
    await client.close();
  });

  test("create scaffolds into an empty folder, keeps a client's config file, and sets upstream", async () => {
    const dir = project({ ".mcp.json": "{}" });
    const result = await createForAgent(dir, undefined, fakeBones());
    expect(result).toMatchObject({ ok: true, directory: "." });
    expect(existsSync(join(dir, "package.json"))).toBe(true);
    expect(readFileSync(join(dir, ".mcp.json"), "utf8")).toBe("{}");
    expect(git(dir, "remote")).toBe("upstream");
    expect(result.next).toContain("install");
  });

  test("create into a named folder, and refuses a folder that has files", async () => {
    const base = tmp();
    expect(await createForAgent(base, "my-app", fakeBones())).toMatchObject({ ok: true, directory: "my-app" });
    expect(existsSync(join(base, "my-app", "package.json"))).toBe(true);

    const full = project({ "notes.txt": "mine" });
    const refused = await createForAgent(full, undefined, fakeBones());
    expect(refused.ok).toBe(false);
    expect(readdirSync(full)).toEqual(["notes.txt"]);
    expect((await createForAgent(base, "my-app", fakeBones())).ok).toBe(false);
    expect((await createForAgent(base, "../escape", fakeBones())).ok).toBe(false);
  });

  test("a failed download leaves the folder as it was", async () => {
    const dir = project({ ".mcp.json": "{}" });
    const result = await createForAgent(dir, undefined, join(tmp(), "no-such-repo"));
    expect(result.ok).toBe(false);
    expect(readdirSync(dir)).toEqual([".mcp.json"]);
  });
});

describe("project root is found per call", () => {
  test("a project that appears after the server started is seen by the next call", async () => {
    const base = tmp();
    const client = await connect(base);
    const call = async () => (await client.callTool({ name: "status", arguments: {} })).structuredContent as { cwd: string; isShipkitProject: boolean };
    expect((await call()).isShipkitProject).toBe(false);
    project(BONES, join(base, "app"));
    const after = await call();
    expect(after.isShipkitProject).toBe(true);
    expect(after.cwd).toBe(join(base, "app"));
    await client.close();
  });

  test("the folder itself wins, and two candidate folders stay ambiguous", () => {
    const own = project(BONES);
    project(BONES, join(own, "child"));
    expect(resolveRoot(own)).toBe(own);
    const two = tmp();
    project(BONES, join(two, "a"));
    project(BONES, join(two, "b"));
    expect(resolveRoot(two)).toBe(two);
  });
});

describe("deploy carries env", () => {
  const VALUE = "value-that-must-not-leak-9";
  /** vercel stub: `env ls` lists AUTH_SECRET; `env add` records argv and stdin; everything logs argv. */
  function stub(extra = ""): { bin: string; log: string; stdin: string } {
    const bin = tmp();
    const log = join(bin, "argv.log");
    const stdin = join(bin, "stdin.log");
    writeFileSync(
      join(bin, "vercel"),
      `#!/bin/sh
echo "$*" >> "${log}"
case "$1 $2" in
  "env ls") echo '{"envs":[{"key":"AUTH_SECRET"}]}';;
  "env add") cat >> "${stdin}"; ${extra};;
  *) echo "Production: https://my-app.vercel.app [2s]";;
esac
`
    );
    chmodSync(join(bin, "vercel"), 0o755);
    return { bin, log, stdin };
  }
  async function withPath<T>(bin: string, body: () => Promise<T>): Promise<T> {
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      return await body();
    } finally {
      process.env.PATH = path;
    }
  }
  const linked = (env: string, more: Record<string, string> = {}) =>
    project({ ...BONES, ".vercel/project.json": "{}", ".env.local": env, ".env.example": "AUTH_SECRET=\nNEW_KEY=\nDATABASE_URL=\n", ...more });
  const ENV = `AUTH_SECRET=already-there-1\nNEW_KEY=${VALUE}\nDATABASE_URL=postgres://u:p@localhost:5432/app\n`;

  test("the plan names the keys to push, only the missing ones, and no values", async () => {
    const s = stub();
    const dir = linked(ENV);
    await withPath(s.bin, async () => {
      const plan = await deployForAgent(dir);
      expect(plan.confirmRequired).toBe(true);
      expect(plan.wouldDo).toContain("NEW_KEY");
      expect(plan.wouldDo).not.toContain("AUTH_SECRET");
      expect(plan.wouldDo).not.toContain("DATABASE_URL");
      expect(JSON.stringify(plan)).not.toContain(VALUE);
      expect(readFileSync(s.log, "utf8")).not.toContain("add");
    });
  });

  test("confirmed deploy pushes the key before building, value on stdin and never in argv", async () => {
    const s = stub();
    const dir = linked(ENV);
    await withPath(s.bin, async () => {
      const done = await approved((a) => deployForAgent(dir, a));
      expect(done).toMatchObject({ ok: true, envPushed: ["NEW_KEY"] });
      expect(JSON.stringify(done)).not.toContain(VALUE);
    });
    const argv = readFileSync(s.log, "utf8").trim().split("\n");
    // Once for the plan, once when it runs; the push comes after both and before the build.
    expect(argv).toEqual(["env ls production --format json", "env ls production --format json", "env add NEW_KEY production", "--prod --yes"]);
    expect(argv.join("\n")).not.toContain(VALUE);
    expect(readFileSync(s.stdin, "utf8")).toBe(VALUE);
  });

  test("a failed push does not echo the value and does not deploy", async () => {
    const s = stub(`echo "bad token ${VALUE}" >&2; exit 1`);
    const dir = linked(ENV);
    await withPath(s.bin, async () => {
      const done = await approved((a) => deployForAgent(dir, a));
      expect(done.ok).toBe(false);
      expect(done.next).toContain("NEW_KEY");
      expect(JSON.stringify(done)).not.toContain(VALUE);
    });
    expect(readFileSync(s.log, "utf8")).not.toContain("--prod");
  });

  test("if the project's keys cannot be read, nothing is pushed", async () => {
    const bin = tmp();
    const log = join(bin, "argv.log");
    writeFileSync(join(bin, "vercel"), `#!/bin/sh\necho "$*" >> "${log}"\ncase "$1" in env) exit 1;; esac\necho https://x.vercel.app\n`);
    chmodSync(join(bin, "vercel"), 0o755);
    const dir = linked(ENV);
    await withPath(bin, async () => {
      const plan = await deployForAgent(dir);
      expect(plan.wouldDo).toContain("none will be pushed");
      await approved((a) => deployForAgent(dir, a));
    });
    expect(readFileSync(log, "utf8")).not.toContain("env add");
  });

  test("an unlinked project is linked first when there is something to push", async () => {
    const s = stub();
    const dir = project({ ...BONES, ".env.example": "NEW_KEY=\n", ".env.local": `NEW_KEY=${VALUE}\n` });
    await withPath(s.bin, async () => {
      await approved((a) => deployForAgent(dir, a));
    });
    expect(readFileSync(s.log, "utf8").trim().split("\n")).toEqual(["link --yes", "env ls production --format json", "env add NEW_KEY production", "--prod --yes"]);
  });
  test("the value comes from .env.local alone, not an override in .env.development.local", async () => {
    const s = stub();
    const dir = linked(ENV, { ".env.development.local": "NEW_KEY=dev-override-value\n" });
    await withPath(s.bin, async () => {
      await approved((a) => deployForAgent(dir, a));
    });
    expect(readFileSync(s.stdin, "utf8")).toBe(VALUE);
  });

  test("keys the project does not declare and env_set did not write are skipped by name", async () => {
    const s = stub();
    const dir = linked(`${ENV}GITHUB_TOKEN=personal-token-7\n`);
    await withPath(s.bin, async () => {
      const plan = await deployForAgent(dir);
      expect(plan.wouldDo).toContain("Not pushed");
      expect(plan.wouldDo).toContain("GITHUB_TOKEN");
      expect(JSON.stringify(plan)).not.toContain("personal-token-7");
      const done = await approved((a) => deployForAgent(dir, a));
      expect(done).toMatchObject({ ok: true, envPushed: ["NEW_KEY"] });
    });
    expect(readFileSync(s.stdin, "utf8")).not.toContain("personal-token-7");
  });

  test("a key env_set wrote this session is pushed even if undeclared", async () => {
    const s = stub();
    const dir = project({ ...BONES, ".vercel/project.json": "{}", ".gitignore": ".env.local\n" });
    await envSet(dir, "SESSION_KEY", "abc123");
    await withPath(s.bin, async () => {
      const done = await approved((a) => deployForAgent(dir, a));
      expect(done).toMatchObject({ ok: true, envPushed: ["SESSION_KEY"] });
    });
  });

  test("after vercel link, keys the project already has are not pushed", async () => {
    const s = stub();
    const dir = project({ ...BONES, ".env.example": "AUTH_SECRET=\nNEW_KEY=\n", ".env.local": `AUTH_SECRET=local-1\nNEW_KEY=${VALUE}\n` });
    await withPath(s.bin, async () => {
      const done = await approved((a) => deployForAgent(dir, a));
      expect(done).toMatchObject({ ok: true, envPushed: ["NEW_KEY"] });
    });
    const argv = readFileSync(s.log, "utf8").trim().split("\n");
    expect(argv).toEqual(["link --yes", "env ls production --format json", "env add NEW_KEY production", "--prod --yes"]);
  });
});

describe("stripe_setup is test mode only", () => {
  // Built at run time so a secret scanner has nothing to match in the source.
  const stripeKey = (kind: string, mode: string) => `${kind}_${mode}_` + "51Abc123def";
  const TEST = stripeKey("sk", "test");
  const LIVE = stripeKey("sk", "live");
  const PRICING = { name: "Pro", amount: 1900, currency: "usd", interval: "month" as const };
  let calls: Array<{ url: string; headers: Record<string, string>; body: string }>;
  let livemode: boolean;
  const fake = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
    const id = url.endsWith("products") ? "prod_1" : "price_1";
    return Response.json({ id, livemode });
  }) as unknown as typeof fetch;
  const saved = process.env.STRIPE_SECRET_KEY;
  beforeEach(() => {
    calls = [];
    livemode = false;
    delete process.env.STRIPE_SECRET_KEY;
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = saved;
  });
  const withKey = (key: string) => project({ ...BONES, ".env.local": `STRIPE_SECRET_KEY=${key}\n` });

  for (const key of [LIVE, stripeKey("rk", "live"), "sk_Abc123", stripeKey("pk", "test"), "not a key"]) {
    test(`refuses ${key.slice(0, 8)} before any network call, even when confirmed`, async () => {
      const result = await stripeSetup(withKey(key), PRICING, { confirm: true }, fake);
      expect(result.ok).toBe(false);
      expect(result.next).toContain("test");
      expect(calls).toHaveLength(0);
      expect(JSON.stringify(result)).not.toContain(key);
    });
  }

  test("refuses a live key that arrives through the environment beside a test key in the file", async () => {
    process.env.STRIPE_SECRET_KEY = LIVE;
    // Plan, then confirm with its token, so only the key check can be what stops it.
    const result = await approved((a) => stripeSetup(withKey(TEST), PRICING, a, fake));
    expect(result.ok).toBe(false);
    expect(result.next).toContain("not a Stripe test key");
    expect(calls).toHaveLength(0);
  });

  test("a live key only in the environment is refused too", async () => {
    process.env.STRIPE_SECRET_KEY = LIVE;
    const result = await approved((a) => stripeSetup(project(BONES), PRICING, a, fake));
    expect(result.ok).toBe(false);
    expect(result.next).toContain("not a Stripe test key");
    expect(calls).toHaveLength(0);
  });

  test("fails closed when there is no key", async () => {
    const result = await approved((a) => stripeSetup(project(BONES), PRICING, a, fake));
    expect(result.ok).toBe(false);
    expect(result.next).toContain("Ask the person for their Stripe TEST secret key");
    expect(calls).toHaveLength(0);
  });

  test("a test key asks first, then creates the product and price and writes the price id", async () => {
    const dir = withKey(TEST);
    const plan = await stripeSetup(dir, PRICING, {}, fake);
    expect(plan).toMatchObject({ ok: false, confirmRequired: true });
    expect(plan.wouldDo).toContain("TEST mode");
    expect(calls).toHaveLength(0);

    const done = await approved((a) => stripeSetup(dir, PRICING, a, fake));
    expect(done).toMatchObject({ ok: true, mode: "test", productId: "prod_1", priceId: "price_1" });
    expect(calls.map((c) => c.url)).toEqual(["https://api.stripe.com/v1/products", "https://api.stripe.com/v1/prices"]);
    expect(calls[1]?.body).toContain("unit_amount=1900");
    expect(calls[1]?.body).toContain("product=prod_1");
    expect(readFileSync(join(dir, ".env.local"), "utf8")).toContain("STRIPE_PRICE_ID=");
    expect(readFileSync(join(dir, ".env.local"), "utf8")).toContain("price_1");
    expect(JSON.stringify(done)).not.toContain(TEST);
  });

  test("stops if Stripe says the objects are live, and writes nothing", async () => {
    livemode = true;
    const dir = withKey(TEST);
    const done = await approved((a) => stripeSetup(dir, PRICING, a, fake));
    expect(done.ok).toBe(false);
    expect(calls).toHaveLength(1);
    expect(readFileSync(join(dir, ".env.local"), "utf8")).not.toContain("STRIPE_PRICE_ID");
  });

  test("an error from Stripe that echoes the key is redacted", async () => {
    const dir = withKey(TEST);
    const bad = (async () => Response.json({ error: { message: `Invalid API Key provided: ${TEST}` } }, { status: 401 })) as unknown as typeof fetch;
    const done = await approved((a) => stripeSetup(dir, PRICING, a, bad));
    expect(done.ok).toBe(false);
    expect(JSON.stringify(done)).not.toContain(TEST);
  });

  test("reads name, amount and currency from shipkit.pricing.json", async () => {
    const dir = project({ ...BONES, ".env.local": `STRIPE_SECRET_KEY=${TEST}\n`, "shipkit.pricing.json": JSON.stringify({ name: "Plus", amount: 500, currency: "EUR" }) });
    await approved((a) => stripeSetup(dir, {}, a, fake));
    expect(calls[0]?.body).toContain("name=Plus");
    expect(calls[1]?.body).toContain("currency=eur");
  });
});
