import { chmodSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const esbuild = require("esbuild");
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const outfile = join(packageRoot, "dist", "apctl.mjs");

await esbuild.build({
  entryPoints: [join(packageRoot, "src", "main.ts")],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  outfile,
  banner: { js: "#!/usr/bin/env node" },
  legalComments: "none",
});
chmodSync(outfile, 0o755);
