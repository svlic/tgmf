import { existsSync } from "node:fs";
import { resolve } from "node:path";

const standaloneServer = resolve(process.cwd(), ".next/standalone/server.js");
const rootServer = resolve(process.cwd(), "server.js");

if (existsSync(rootServer)) {
  await import(rootServer);
} else if (existsSync(standaloneServer)) {
  await import(standaloneServer);
} else {
  throw new Error("No built Next.js standalone server found. Run `npm run build` first.");
}
