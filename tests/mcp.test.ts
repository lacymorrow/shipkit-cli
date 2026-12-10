import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isValidItem, unansweredOverwrite } from "../src/add";
import { addForAgent, redactOutput } from "../src/mcp";
import { envKeysIn, getStatus, stripCredentials } from "../src/status";

const dirs: string[] = [];
function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "shipkit-mcp-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const BONES = {
  "package.json": JSON.stringify({ name: "my-app", version: "0.2.3", packageManager: "pnpm@10.25.0" }),
  "components.json": JSON.stringify({ registries: { "@shipkit": "https://shipkit.io/r/{name}.json" } }),
};
const SECRET = "sk_live_do_not_leak";

describe("status", () => {
  test("reports a Bones project and never returns an env value", async () => {
    const dir = project({
      ...BONES,
      ".env.local": `DATABASE_URL=postgres://u:${SECRET}@db/x\nRESEND_API_KEY="${SECRET}"\nSTRIPE_SECRET_KEY=\n`,
    });
    const status = await getStatus(dir);
    expect(status.isShipkitProject).toBe(true);
    expect(status.version.local).toBe("0.2.3");
    expect(status.packageManager).toBe("pnpm");
    expect(status.database.configured).toBe(true);
    expect(status.providers.email).toEqual(["resend"]);
    expect(status.envFiles).toEqual([".env.local"]);
    expect(JSON.stringify(status)).not.toContain(SECRET);
  });

  test("says so when the folder is not a ShipKit project", async () => {
    const status = await getStatus(project({ "package.json": "{}" }));
    expect(status.isShipkitProject).toBe(false);
    expect(status.template).toBeNull();
    expect(status.reason).toContain("@shipkit");
  });

  test("an empty key is not a configured key", () => {
    const dir = project({ ".env": "A=1\nB=\nC=''\n# D=2\nexport E=3 # note\n" });
    expect([...envKeysIn(join(dir, ".env"))]).toEqual(["A", "E"]);
    expect([...envKeysIn(join(dir, ".env"), { includeEmpty: true })]).toEqual(["A", "B", "C", "E"]);
  });

  test("strips credentials from a remote URL", () => {
    expect(stripCredentials("https://x-access-token:ghp_abc@github.com/a/b.git")).toBe(
      "https://github.com/a/b.git"
    );
    expect(stripCredentials("git@github.com:a/b.git")).toBe("git@github.com:a/b.git");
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

  test("spots the overwrite prompt shadcn stops on", () => {
    const out =
      "✔ Installing dependencies.\n- Updating files.\n\u001b[?25l\u001b[36m?\u001b[39m \u001b[1mThe file cn.ts already exists. Would you like to overwrite?\u001b[22m \u001b[90m›\u001b[39m (y/N)";
    expect(unansweredOverwrite(out)).toBe("cn.ts");
    expect(unansweredOverwrite("✔ Created 3 files:\n  - src/lib/a.ts")).toBeNull();
  });

  test("redacts env values in tool output", () => {
    const out = redactOutput(`ok\nRESEND_API_KEY=${SECRET}\n  + RESEND_AUDIENCE_ID`);
    expect(out).not.toContain(SECRET);
    expect(out).toContain("RESEND_API_KEY=<redacted>");
    expect(out).toContain("+ RESEND_AUDIENCE_ID");
  });
});
