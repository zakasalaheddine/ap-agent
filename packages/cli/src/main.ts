import { runCli } from "./run.js";

const argv = process.argv.slice(2);
const command = argv.find((token) => token && !token.startsWith("--"));
const wantsStdin =
  !argv.includes("--file") && (command === "validate" || (command === "check" && !argv.includes("--pdf")));

async function stdinText(): Promise<string | undefined> {
  if (!wantsStdin || process.stdin.isTTY) return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

const code = await runCli(argv, { stdin: await stdinText() });
process.exit(code);
