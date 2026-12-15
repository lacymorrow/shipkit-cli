import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  target: "node18",
  clean: true,
  // dts disabled: CLI binary, not a library — no consumers need .d.ts
  dts: false,
  // The MCP SDK pulls in express, hono and ~90 other packages that a stdio
  // server never loads. Bundle the part we use into its own lazy chunk so
  // `npx create-shipkit-app` installs nothing extra.
  noExternal: ["@modelcontextprotocol/sdk", "zod"],
  banner: {
    js: "#!/usr/bin/env node",
  },
});
