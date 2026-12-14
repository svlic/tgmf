import { build } from "esbuild";
import { cpSync, existsSync } from "node:fs";

await build({
  entryPoints: ["worker/index.ts"],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  outfile: "dist/worker.cjs",
  // Keep native addons external (loaded from .next/standalone/node_modules in Docker),
  // and bundle pure-JS dependencies including GramJS so the standalone runner image needs no full node_modules.
  external: ["better-sqlite3", "bufferutil", "utf-8-validate"],
  tsconfig: "tsconfig.worker.json",
  minifySyntax: true,
  sourcemap: false,
});

// Keep local `npm run start` able to serve static assets from `.next/standalone/.next/static`.
if (existsSync(".next/standalone/.next") && existsSync(".next/static")) {
  cpSync(".next/static", ".next/standalone/.next/static", { recursive: true, force: true });
}
