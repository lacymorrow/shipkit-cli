import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isValidItem, unansweredOverwrite } from "../src/add";
import { addForAgent, parseDryRun } from "../src/agent-add";
import { writeMcpConfig } from "../src/create";
import { createServer } from "../src/mcp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { version } from "../package.json";
import { doctor } from "../src/doctor";
import nextEnv from "@next/env";
import { envSet } from "../src/env-set";
import { databaseTarget, dbRun, deployForAgent, syncApply, syncCheck } from "../src/ops";
import { mergeUpstream } from "../src/registry-unit";
import { envKeysIn, getStatus, makeRedactor, readEnvValues, stripCredentials } from "../src/status";

const dirs: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "shipkit-mcp-"));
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
/** Use the machine's git identity; give the fixture one only where there is none (CI). */
function identify(dir: string) {
  try {
    if (git(dir, "config", "user.email")) return;
  } catch {
    // not set
  }
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "test");
}
function repo(files: Record<string, string>): string {
  const dir = project(files);
  git(dir, "init", "-q", "-b", "main");
  identify(dir);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const SECRET = "sk_live_do_not_leak";
const DB_URL = `postgres://admin:${SECRET}@db.example.com:5432/app`;
const PKG = { name: "my-app", version: "0.2.3", packageManager: "npm@10.0.0" };
const BONES = {
  "package.json": JSON.stringify(PKG),
  "components.json": JSON.stringify({ registries: { "@shipkit": "https://shipkit.io/r/{name}.json" } }),
  ".gitignore": ".env*.local\nnode_modules\n",
};
/** The two calls a client without elicitation makes: plan, then confirm with its token. */
async function approved<T extends { planToken?: string }>(
  call: (approval?: { confirm: boolean; planToken?: string }) => Promise<T>
): Promise<T> {
  const { planToken } = await call();
  return call({ confirm: true, planToken });
}
/** No tool result may ever contain an env value. */
const clean = (result: unknown) => expect(JSON.stringify(result)).not.toContain(SECRET);

describe("status", () => {
  test("reports a Bones project and never returns an env value", async () => {
    const dir = project({
      ...BONES,
      ".env.local": `DATABASE_URL=${DB_URL}\nRESEND_API_KEY="${SECRET}"\nSTRIPE_SECRET_KEY=\n`,
    });
    const status = await getStatus(dir);
    expect(status.isShipkitProject).toBe(true);
    expect(status.version.local).toBe("0.2.3");
    expect(status.database.configured).toBe(true);
    expect(status.providers.email).toEqual(["resend"]);
    clean(status);
  });

  test("says so when the folder is not a ShipKit project", async () => {
    const status = await getStatus(project({ "package.json": "{}" }));
    expect(status.isShipkitProject).toBe(false);
    expect(status.reason).toContain("@shipkit");
  });

  test("an empty key is not a configured key", () => {
    const dir = project({ ".env": "A=1\nB=\nC=''\n# D=2\nexport E=3 # note\n" });
    expect([...envKeysIn(join(dir, ".env"))]).toEqual(["A", "E"]);
    expect([...envKeysIn(join(dir, ".env"), { includeEmpty: true })]).toEqual(["A", "B", "C", "E"]);
  });

  test("strips credentials from a remote URL", () => {
    expect(stripCredentials("https://x-access-token:ghp_abc@github.com/a/b.git")).toBe("https://github.com/a/b.git");
    expect(stripCredentials("git@github.com:a/b.git")).toBe("git@github.com:a/b.git");
  });

  test("the redactor removes env values, URL credentials and KEY=value", () => {
    const dir = project({ ".env.local": `TOKEN=${SECRET}\n` });
    const out = makeRedactor(dir)(`a ${SECRET} b\nconnect postgres://u:hunter2pw@host/db\nOTHER_KEY=plainvalue`);
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain("hunter2pw");
    expect(out).not.toContain("plainvalue");
    expect(out).toContain("postgres://<redacted>@host/db");
  });
});

describe("redactor", () => {
  test("knows production env files, short credentials and the process env", () => {
    const dir = project({
      ".env.production.local": "STRIPE_SECRET_KEY=prodsecretvalue\nDB_PASSWORD=pw9\nPORT=3000\n",
      ".env.example": "EXAMPLE_KEY=not-a-real-secret\n",
    });
    process.env.REDIS_URL = "redis://:r3dispw@cache.internal:6379";
    process.env.SESSION_TOKEN = "tok_from_process_env";
    try {
      const out = makeRedactor(dir)(
        [
          "stripe prodsecretvalue",
          "password is pw9 on port 3000",
          "REDIS_URL=redis://:r3dispw@cache.internal:6379",
          "connecting to redis://:r3dispw@cache.internal:6379 failed",
          "auth with r3dispw rejected",
          "token tok_from_process_env",
          "fallback rediss://:otherpw@elsewhere:6380 and https://ghp_tokenonly@github.com/a/b",
          "see not-a-real-secret in the example",
        ].join("\n")
      );
      for (const leak of ["prodsecretvalue", "pw9", "r3dispw", "tok_from_process_env", "otherpw", "ghp_tokenonly"]) {
        expect(out).not.toContain(leak);
      }
      expect(out).toContain("port 3000");
      expect(out).toContain("rediss://<redacted>@elsewhere:6380");
      expect(out).toContain("not-a-real-secret");
    } finally {
      delete process.env.REDIS_URL;
      delete process.env.SESSION_TOKEN;
    }
  });

  test("a script that prints a process-env URL comes back clean", async () => {
    const scripts = { "db:migrate": "node -e \"console.log('REDIS_URL=' + process.env.REDIS_URL); console.log('using', process.env.REDIS_URL)\"" };
    const dir = project({
      ...BONES,
      "package.json": JSON.stringify({ ...PKG, scripts }),
      ".env.local": "DATABASE_URL=postgres://u:p@localhost/app\n",
      "node_modules/.keep": "",
    });
    process.env.REDIS_URL = "redis://:r3dispw@cache.internal:6379";
    try {
      const result = await approved((a) => dbRun(dir, "migrate", a));
      expect(result.ok).toBe(true);
      expect(result.output).toContain("using");
      expect(JSON.stringify(result)).not.toContain("r3dispw");
    } finally {
      delete process.env.REDIS_URL;
    }
  });
});

describe("doctor", () => {
  test("names what is missing, with a fix, and no values", async () => {
    const dir = repo({
      ...BONES,
      ".env.local": `AUTH_GITHUB_ID=${SECRET}\nRESEND_API_KEY=\n`,
    });
    const report = await doctor(dir);
    const by = (id: string) => report.checks.find((c) => c.id === id);
    expect(report.ok).toBe(false);
    expect(by("env:APP_SECRET")?.status).toBe("fail");
    expect(by("dependencies")?.status).toBe("fail");
    expect(by("provider:github")?.message).toContain("AUTH_GITHUB_SECRET");
    expect(by("env-empty")?.message).toContain("RESEND_API_KEY");
    expect(by("database")?.status).toBe("warn");
    for (const c of report.checks) if (c.status !== "pass") expect(c.fix).toBeTruthy();
    clean(report);
  });

  test("fails when .env.local is not git-ignored", async () => {
    const dir = repo({ ...BONES, ".gitignore": "node_modules\n", ".env.local": `APP_SECRET=${SECRET}\n` });
    const report = await doctor(dir);
    expect(report.checks.find((c) => c.id === "env-ignored:.env.local")?.status).toBe("fail");
    clean(report);
  });

  test("passes a healthy project", async () => {
    const dir = repo({ ...BONES, ".env.local": `APP_SECRET=${SECRET}\nDATABASE_URL=${DB_URL}\n`, "node_modules/.keep": "" });
    const report = await doctor(dir);
    expect(report.ok).toBe(true);
    clean(report);
  });
});

describe("env_set", () => {
  test("adds, then updates, and never echoes the value", async () => {
    const dir = repo({ ...BONES, ".env.local": "APP_SECRET=abc\n" });
    const added = await envSet(dir, "RESEND_API_KEY", SECRET);
    expect(added).toMatchObject({ ok: true, action: "added", name: "RESEND_API_KEY" });
    clean(added);
    const updated = await envSet(dir, "RESEND_API_KEY", `${SECRET} with "quotes" #x`);
    expect(updated.action).toBe("updated");
    clean(updated);
    expect(envKeysIn(join(dir, ".env.local")).has("RESEND_API_KEY")).toBe(true);
    expect(readFileSync(join(dir, ".env.local"), "utf8").startsWith("APP_SECRET=abc\n")).toBe(true);
  });

  // The reader that matters is the one Next.js uses, so check against it.
  function nextReads(dir: string, name: string): string | undefined {
    // Next skips .env.local when NODE_ENV is "test", which is what bun sets here.
    const mode = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    delete process.env[name];
    try {
      const log = { info() {}, error() {} };
      return nextEnv.loadEnvConfig(dir, true, log, true).combinedEnv[name];
    } finally {
      delete process.env[name];
      process.env.NODE_ENV = mode;
    }
  }
  const TRICKY = [
    "plain-value_123",
    "pa$word$1",
    'a"b',
    "C:\\new\\dir",
    "it's",
    "a`b",
    "${HOME}/x $HOME",
    "a #not a comment",
    "  spaces around  ",
    'json {"k":"v","n":1}',
    "trailing\\",
    "\\n is two characters",
    "postgres://user:p@ss/w$rd@db.example.com:5432/app?sslmode=require",
    "'quoted'",
    "=starts=with=equals",
  ];

  test("every value reads back through @next/env exactly as given", async () => {
    const dir = repo(BONES);
    for (const value of TRICKY) {
      const result = await envSet(dir, "TRICKY_VALUE", value);
      expect(result.ok).toBe(true);
      expect(nextReads(dir, "TRICKY_VALUE")).toBe(value);
      // Our own reader, which feeds the child env and the redactor, must agree.
      expect(readEnvValues(dir).TRICKY_VALUE).toBe(value);
    }
  });

  test("refuses a value it cannot store faithfully, and leaves the file alone", async () => {
    const dir = repo({ ...BONES, ".env.local": "KEEP=1\n" });
    for (const value of ["both ' and `", "backslash \\$ dollar"]) {
      const result = await envSet(dir, "TRICKY_VALUE", value);
      expect(result.ok).toBe(false);
      expect(result.next).toContain("by hand");
    }
    expect(readFileSync(join(dir, ".env.local"), "utf8")).toBe("KEEP=1\n");
  });

  test("refuses when .env.local could be committed", async () => {
    const dir = repo({ ...BONES, ".gitignore": "node_modules\n" });
    const result = await envSet(dir, "STRIPE_SECRET_KEY", SECRET);
    expect(result.ok).toBe(false);
    expect(result.next).toContain("git-ignored");
    expect(existsSync(join(dir, ".env.local"))).toBe(false);
    clean(result);
  });

  test("does not echo a secret pasted into the name field", async () => {
    const result = await envSet(project(BONES), `${SECRET}=oops`, "x");
    expect(result.ok).toBe(false);
    clean(result);
  });
});

describe("add", () => {
  test("refuses outside a ShipKit project without running anything", async () => {
    const result = await addForAgent(project({ "package.json": "{}" }), ["email"]);
    expect(result.ok).toBe(false);
    expect(result.next).toContain("components.json");
  });

  test("rejects names that are not registry slugs", async () => {
    const result = await addForAgent(project(BONES), ["--registry=evil", "email"]);
    expect(result.ok).toBe(false);
    expect(result.next).toContain("--registry=evil");
    expect(isValidItem("payments")).toBe(true);
    expect(isValidItem("../x")).toBe(false);
  });

  test("reads the file plan from a shadcn dry run", () => {
    const out = [
      "┌ shadcn add @shipkit/email (dry run)",
      "├ Files (4) +1 new, ~2 overwrite, =1 skip",
      "│ \u001b[33m~\u001b[39m src/lib/utils/cn.ts              overwrite",
      "│ ~ src/config/features-config.ts    overwrite",
      "│ + src/lib/feature-guard.ts         create",
      "│ = src/lib/resend.ts                skip (identical)",
      "├ Dependencies (1)",
      "│ + resend@6.28.0",
    ].join("\n");
    expect(parseDryRun(out)).toEqual({
      create: ["src/lib/feature-guard.ts"],
      overwrite: ["src/lib/utils/cn.ts", "src/config/features-config.ts"],
    });
    expect(parseDryRun("something else entirely")).toBeNull();
  });

  /** Put a fake npx first on PATH: it prints `dryRun` for --dry-run and logs every real run. */
  async function withNpx<T>(dryRun: string, body: (log: string) => Promise<T>): Promise<T> {
    const bin = tmp();
    const log = join(bin, "runs.log");
    writeFileSync(join(bin, "plan.txt"), dryRun);
    writeFileSync(
      join(bin, "npx"),
      `#!/bin/sh\ncase "$*" in *--dry-run*) cat "${bin}/plan.txt";; *) echo "$*" >> "${log}"; echo changed > src/a.ts;; esac\n`
    );
    chmodSync(join(bin, "npx"), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      return await body(log);
    } finally {
      process.env.PATH = path;
    }
  }
  const PLAN = "├ Files (1) ~1 overwrite\n│ ~ src/a.ts   overwrite\n";

  test("fails closed when the plan cannot be read, even with overwrite: true", async () => {
    const dir = repo({ ...BONES, "src/a.ts": "mine\n" });
    writeFileSync(join(dir, "src/a.ts"), "uncommitted edit\n");
    await withNpx("some new output format nobody has seen", async (log) => {
      const result = await addForAgent(dir, ["email"], true);
      expect(result.ok).toBe(false);
      expect(result.next).toContain("Could not read shadcn's plan");
      expect(existsSync(log)).toBe(false);
    });
    expect(readFileSync(join(dir, "src/a.ts"), "utf8")).toBe("uncommitted edit\n");
  });

  test("will not replace a git-ignored or modified file, even with overwrite: true", async () => {
    const ignored = repo({ ...BONES, ".gitignore": "src/a.ts\n", "src/a.ts": "ignored, so never committed\n" });
    const modified = repo({ ...BONES, "src/a.ts": "v1\n" });
    writeFileSync(join(modified, "src/a.ts"), "v2 not committed\n");
    await withNpx(PLAN, async (log) => {
      for (const dir of [ignored, modified]) {
        const result = await addForAgent(dir, ["email"], true);
        expect(result.ok).toBe(false);
        expect(result.confirmRequired).toBeUndefined();
        expect(result.next).toContain("not committed: src/a.ts");
      }
      expect(existsSync(log)).toBe(false);
    });
    expect(readFileSync(join(ignored, "src/a.ts"), "utf8")).toBe("ignored, so never committed\n");
  });

  test("asks first for a committed file, then replaces it with overwrite: true", async () => {
    const dir = repo({ ...BONES, "src/a.ts": "committed\n" });
    await withNpx(PLAN, async (log) => {
      const asked = await addForAgent(dir, ["email"]);
      expect(asked).toMatchObject({ ok: false, confirmRequired: true, overwritten: ["src/a.ts"] });
      expect(existsSync(log)).toBe(false);
      const done = await addForAgent(dir, ["email"], true);
      expect(done).toMatchObject({ ok: true, overwritten: ["src/a.ts"] });
      expect(readFileSync(log, "utf8")).toContain("--overwrite");
    });
  });

  test("spots the overwrite prompt an older shadcn stops on", () => {
    const out = "- Updating files.\n\u001b[?25l\u001b[36m?\u001b[39m The file cn.ts already exists. Would you like to overwrite? › (y/N)";
    expect(unansweredOverwrite(out)).toBe("cn.ts");
    expect(unansweredOverwrite("✔ Created 3 files:\n  - src/lib/a.ts")).toBeNull();
  });
});

describe("sync", () => {
  function pair() {
    const upstream = repo({ ...BONES, "a.txt": "one\n" });
    const dir = tmp();
    git(dir, "clone", "-q", upstream, ".");
    git(dir, "remote", "add", "upstream", upstream);
    identify(dir);
    return { upstream, dir };
  }
  function commit(dir: string, file: string, text: string) {
    writeFileSync(join(dir, file), text);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", `change ${file}`);
  }

  test("check reports commits behind and a clean merge; apply needs confirm", async () => {
    const { upstream, dir } = pair();
    commit(upstream, "b.txt", "new\n");
    const check = await syncCheck(dir);
    expect(check).toMatchObject({ ok: true, behind: 1, filesChanged: 1, conflicts: [], dirty: false });
    expect(check.commits[0]).toContain("change b.txt");

    const refused = await syncApply(dir, undefined);
    expect(refused).toMatchObject({ ok: false, confirmRequired: true, branch: null });
    expect(refused.wouldDo).toContain("merge 1 upstream commit");
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(existsSync(join(dir, "b.txt"))).toBe(false);

    const applied = await syncApply(dir, true);
    expect(applied).toMatchObject({ ok: true, merged: 1, conflicts: [] });
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe(applied.branch ?? "");
    expect(existsSync(join(dir, "b.txt"))).toBe(true);
    expect((await syncCheck(dir)).behind).toBe(0);
  });

  test("check predicts conflicts, and apply refuses a dirty tree", async () => {
    const { upstream, dir } = pair();
    commit(upstream, "a.txt", "theirs\n");
    commit(dir, "a.txt", "ours\n");
    expect((await syncCheck(dir)).conflicts).toEqual(["a.txt"]);
    writeFileSync(join(dir, "wip.txt"), "x");
    const result = await syncApply(dir, true);
    expect(result.ok).toBe(false);
    expect(result.next).toContain("uncommitted");
  });

  test("apply says where it left the working tree, clean or mid-merge", async () => {
    const { upstream, dir } = pair();
    commit(upstream, "a.txt", "theirs\n");
    commit(dir, "a.txt", "ours\n");
    const refused = await syncApply(dir, undefined);
    expect(refused).toMatchObject({ checkedOut: "main", mergeInProgress: false });
    expect(refused.wouldDo).toContain("left there, mid-merge");

    const result = await syncApply(dir, true);
    expect(result).toMatchObject({ ok: false, mergeInProgress: true, conflicts: ["a.txt"] });
    expect(result.checkedOut).toBe(result.branch);
    expect(result.next).toContain(`on ${result.branch} with the merge in progress`);
    expect(result.next).toContain("git merge --abort && git checkout main");
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe(result.branch ?? "");
  });

  test("a merge that waits on a hook is killed by the timeout", async () => {
    const { upstream, dir } = pair();
    commit(upstream, "b.txt", "new\n");
    git(dir, "fetch", "-q", "upstream");
    // A hook that never returns, like a signing prompt nobody can answer.
    mkdirSync(join(dir, "hooks"));
    for (const hook of ["pre-merge-commit", "pre-commit"]) {
      writeFileSync(join(dir, "hooks", hook), "#!/bin/sh\nsleep 60\n");
      chmodSync(join(dir, "hooks", hook), 0o755);
    }
    git(dir, "config", "core.hooksPath", join(dir, "hooks"));
    const started = Date.now();
    expect(await mergeUpstream(dir, "upstream/main", { timeoutMs: 1500 })).toBe(false);
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 30_000);

  test("says what to do without an upstream remote", async () => {
    const result = await syncCheck(repo(BONES));
    expect(result.ok).toBe(false);
    expect(result.next).toContain("git remote add upstream");
  });
});

describe("db", () => {
  // The script prints its DATABASE_URL, the way a failing driver might.
  const scripts = { "db:migrate": "node -e \"console.log('migrating', process.env.DATABASE_URL)\"" };
  const files = (url: string) => ({
    ...BONES,
    "package.json": JSON.stringify({ ...PKG, scripts }),
    ".env.local": `DATABASE_URL=${url}\n`,
    "node_modules/.keep": "",
  });

  test("refuses without confirm and says what it would do", async () => {
    const result = await dbRun(project(files(DB_URL)), "migrate");
    expect(result).toMatchObject({ ok: false, confirmRequired: true, databaseTarget: "remote", output: "" });
    expect(result.wouldDo).toContain("npm run db:migrate");
    expect(result.wouldDo).toContain("may be production");
    clean(result);
  });

  test("runs with confirm and redacts the output", async () => {
    const dir = project(files(DB_URL));
    const result = await approved((a) => dbRun(dir, "migrate", a));
    expect(result.ok).toBe(true);
    expect(result.output).toContain("migrating");
    clean(result);
    expect(result.output).not.toContain("db.example.com");
  });

  test("knows a local database, a missing script and a missing URL", async () => {
    const local = await dbRun(project(files("postgres://u:p@localhost:5432/app")), "migrate");
    expect(local.databaseTarget).toBe("local");
    expect((await dbRun(project(files(DB_URL)), "seed", { confirm: true })).next).toContain("no db:seed script");
    const unset = await dbRun(project({ ...files(DB_URL), ".env.local": "" }), "migrate", { confirm: true });
    expect(unset.next).toContain("DATABASE_URL is not set");
  });
});

describe("database target", () => {
  test("is local only for a loopback host", () => {
    for (const url of [
      "postgres://u:p@localhost:5432/app",
      "postgres://u:p@127.0.0.1/app",
      "postgres://u:p@[::1]:5432/app",
      "postgres://u:p/with/slash@localhost/app",
      "postgres://localhost/app",
      "postgres://u:p@db.localhost/app",
    ]) {
      expect(databaseTarget(url)).toBe("local");
    }
    for (const url of [
      "postgres://u:p@db.example.com/app",
      "postgres://u:p@[2001:db8::1]:5432/app",
      "postgres://u:p@prod-db:5432/app",
      "postgres://u:pa/ss@db.example.com/app",
      "postgres://u:p@localhost@db.example.com/app",
      "postgres://u:localhost/x@db.example.com/app",
      "postgres://u:p@10.0.0.5/app",
      "postgres://u:p@localhost.evil.com/app",
      "postgres:///app?host=db.example.com",
      "not a url",
    ]) {
      expect(databaseTarget(url)).toBe("remote");
    }
    expect(databaseTarget(undefined)).toBe("unset");
  });

  test("the refusal warns about production and does not echo a secret in the script", async () => {
    const scripts = { "db:seed": `DATABASE_URL=${DB_URL} tsx scripts/seed.ts --token ${SECRET}` };
    const dir = project({
      ...BONES,
      "package.json": JSON.stringify({ ...PKG, scripts }),
      ".env.local": `DATABASE_URL=postgres://u:pa/ss@prod-db:5432/app\nSEED_TOKEN=${SECRET}\n`,
      "node_modules/.keep": "",
    });
    const result = await dbRun(dir, "seed");
    expect(result).toMatchObject({ confirmRequired: true, databaseTarget: "remote" });
    expect(result.wouldDo).toContain("may be production");
    expect(result.wouldDo).toContain("tsx scripts/seed.ts");
    clean(result);
    expect(result.wouldDo).not.toContain("db.example.com");
  });
});

describe("deploy", () => {
  test("refuses without confirm, then runs the Vercel CLI with it", async () => {
    const bin = tmp();
    const log = join(bin, "calls.log");
    writeFileSync(join(bin, "vercel"), `#!/bin/sh\necho "$@" >> "${log}"\necho "Production: https://my-app.vercel.app [2s]"\n`);
    chmodSync(join(bin, "vercel"), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const dir = repo(BONES);
      const refused = await deployForAgent(dir);
      expect(refused).toMatchObject({ ok: false, confirmRequired: true, method: "vercel-cli", url: null });
      expect(refused.wouldDo).toContain("vercel --prod --yes");
      expect(refused.wouldDo).toContain("create a new project");
      expect(existsSync(log)).toBe(false);

      const done = await approved((a) => deployForAgent(dir, a));
      expect(done).toMatchObject({ ok: true, url: "https://my-app.vercel.app" });
      expect(readFileSync(log, "utf8").trim()).toBe("--prod --yes");
    } finally {
      process.env.PATH = path;
    }
  });
});

describe("create", () => {
  test("writes MCP config for Claude Code and Cursor, and leaves existing files alone", () => {
    const dir = project({ ".cursor/mcp.json": "{}" });
    expect(writeMcpConfig(dir)).toEqual([".mcp.json"]);
    expect(readFileSync(join(dir, ".cursor/mcp.json"), "utf8")).toBe("{}");
    const config = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
    expect(config.mcpServers.shipkit.args).toEqual(["-y", `create-shipkit-app@${version}`, "mcp"]);
    expect(writeMcpConfig(tmp())).toEqual([".mcp.json", ".cursor/mcp.json"]);
  });
});

describe("security review of #14", () => {
  const PLAN = "├ Files (1) ~1 overwrite\n│ ~ src/a.ts   overwrite\n";

  /** Fake executables first on PATH. Each logs its arguments, then runs `script`. */
  async function withBin<T>(name: string, script: string, body: (log: string) => Promise<T>): Promise<T> {
    const bin = tmp();
    const log = join(bin, "runs.log");
    writeFileSync(join(bin, name), `#!/bin/sh\nLOG="${log}"\n${script}\n`);
    chmodSync(join(bin, name), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      return await body(log);
    } finally {
      process.env.PATH = path;
    }
  }
  const npx = `case "$*" in *--dry-run*) printf '${PLAN}';; *) echo "$*" >> "$LOG"; echo changed > src/a.ts;; esac`;

  test("add keeps uncommitted work when the project is in a repo subfolder", async () => {
    const files = Object.fromEntries(Object.entries({ ...BONES, "src/a.ts": "v1\n" }).map(([k, v]) => [`apps/my web/${k}`, v]));
    const root = repo(files);
    const dir = join(root, "apps/my web");
    writeFileSync(join(dir, "src/a.ts"), "uncommitted work\n");
    await withBin("npx", npx, async (log) => {
      const result = await addForAgent(dir, ["email"], true);
      expect(result.ok).toBe(false);
      expect(result.next).toContain("not committed: src/a.ts");
      expect(existsSync(log)).toBe(false);
      git(root, "commit", "-qam", "save");
      const done = await addForAgent(dir, ["email"], true);
      expect(done).toMatchObject({ ok: true, overwritten: ["src/a.ts"], alsoChanged: [] });
    });
  });

  test("add is not a success when shadcn stops on a prompt", async () => {
    const dir = repo({ ...BONES, "src/a.ts": "v1\n" });
    const stops = `case "$*" in *--dry-run*) printf '├ Files (1) +1 new\\n│ + src/b.ts   create\\n';; *) echo "? The file a.ts already exists. Would you like to overwrite? (y/N)";; esac`;
    await withBin("npx", stops, async () => {
      expect((await addForAgent(dir, ["email"])).ok).toBe(false);
    });
  });

  const vercel = `echo "$*" >> "$LOG"; echo https://x.vercel.app`;

  test("deploy does not run on a first call, or with a token for another plan", async () => {
    const dir = repo(BONES);
    await withBin("vercel", vercel, async (log) => {
      const first = await deployForAgent(dir, { confirm: true });
      expect(first).toMatchObject({ ok: false, confirmRequired: true });
      writeFileSync(join(dir, "new.txt"), "changes the plan");
      expect((await deployForAgent(dir, { confirm: true, planToken: first.planToken })).ok).toBe(false);
      expect(existsSync(log)).toBe(false);
      const { planToken } = await deployForAgent(dir);
      expect((await deployForAgent(dir, { confirm: true, planToken })).ok).toBe(true);
      expect((await deployForAgent(dir, { confirm: true, planToken })).ok).toBe(false);
      expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
    });
  });

  test("a client with elicitation asks the person, and confirm alone does not deploy", async () => {
    const dir = repo(BONES);
    await withBin("vercel", vercel, async (log) => {
      let answer: { action: "accept" | "decline"; content?: { approve: boolean } } = { action: "decline" };
      const asked: string[] = [];
      const client = new Client({ name: "t", version: "1" }, { capabilities: { elicitation: {} } });
      client.setRequestHandler(ElicitRequestSchema, async (r) => {
        asked.push(r.params.message);
        return answer;
      });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([createServer(dir, "1").connect(a), client.connect(b)]);
      const call = () => client.callTool({ name: "deploy", arguments: { confirm: true } });
      for (const no of [{ action: "decline" as const }, { action: "accept" as const, content: { approve: false } }]) {
        answer = no;
        expect((await call()).structuredContent).toMatchObject({ ok: false });
      }
      expect(existsSync(log)).toBe(false);
      answer = { action: "accept", content: { approve: true } };
      expect((await call()).structuredContent).toMatchObject({ ok: true });
      expect(asked[0]).toContain("vercel --prod");
      expect(asked).toHaveLength(3);
      await client.close();
    });
  });

  test("redacts each line of a multi-line value and a password in a query string", async () => {
    const body = "MIIEvQIBADANBgkqhkiG9w0BAQ";
    const pem = `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;
    const dir = project({
      ...BONES,
      ".env.local": `PEM="${pem}"\nDATABASE_URL=postgres://db.example.com/app?password=qs%21secret9\nAFTER=plainvalue1\n`,
    });
    const redact = makeRedactor(dir);
    for (const leak of [pem, body, "qs%21secret9", "qs!secret9", "plainvalue1"]) {
      expect(redact(`error: ${leak} rejected`)).not.toContain(leak);
    }
    expect(redact("GET /x?token=unknown-to-us&a=1")).toBe("GET /x?token=<redacted>&a=1");
    expect(readEnvValues(dir).PEM).toBe(pem);
  });

  test("env_set replaces the whole of a multi-line value", async () => {
    const dir = repo(BONES);
    writeFileSync(join(dir, ".env.local"), `A=1\nPEM="one\ntwo\nthree"\nB=2\n`);
    expect(await envSet(dir, "PEM", "new")).toMatchObject({ action: "updated" });
    expect(readFileSync(join(dir, ".env.local"), "utf8")).toBe("A=1\nPEM=new\nB=2\n");
  });

  test("env_set will not write through a symlink", async () => {
    const dir = repo({ ...BONES, "tracked.txt": "safe\n" });
    symlinkSync("tracked.txt", join(dir, ".env.local"));
    expect((await envSet(dir, "KEY", "value")).ok).toBe(false);
    expect(readFileSync(join(dir, "tracked.txt"), "utf8")).toBe("safe\n");
  });

  test("?host= makes a database remote", () => {
    expect(databaseTarget("postgres://localhost/db?host=prod.example.com")).toBe("remote");
    expect(databaseTarget("postgres://localhost/db?sslmode=disable&hostaddr=10.0.0.1")).toBe("remote");
  });

  test("nothing generated or documented runs @latest against a project", () => {
    expect(version).toBeTruthy();
    expect(readFileSync("README.md", "utf8")).not.toContain("create-shipkit-app@latest mcp");
  });
});
