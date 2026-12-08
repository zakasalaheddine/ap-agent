import { homedir } from "node:os";
import { join } from "node:path";
import { assertOutsideWorkTree } from "./worktree.js";
import {
  commandCheck,
  commandDecide,
  commandDemo,
  commandDigest,
  commandHelp,
  commandLedger,
  commandPost,
  commandSchema,
  commandSlack,
  commandValidate,
  type Flags,
  type Runtime,
} from "./commands.js";
import { CliError } from "./errors.js";
import { LedgerError } from "@apagent/ledger-sqlite";

const VALUE_FLAGS = new Set([
  "action",
  "by",
  "channel",
  "file",
  "home",
  "invoice",
  "out",
  "pdf",
  "reason",
  "scenario",
  "since",
  "source",
  "submitter",
  "ts",
]);

export type RunResult = { code: number; body: unknown };

export type RunOptions = {
  stdin?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  baseDelayMs?: number;
  lockTimeoutMs?: number;
  provider?: Runtime["provider"];
};

export function parseArgs(argv: readonly string[]): { positionals: string[]; flags: Flags } {
  const positionals: string[] = [];
  const flags: Flags = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    if (token === "--") {
      positionals.push(...argv.slice(index + 1).filter((item): item is string => item !== undefined));
      break;
    }
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
    if (!name || !VALUE_FLAGS.has(name)) throw new CliError("usage", `unknown flag --${name || token}`);
    const value = eq === -1 ? argv[index + 1] : token.slice(eq + 1);
    if (eq === -1) index += 1;
    if (value === undefined || value.startsWith("--")) throw new CliError("usage", `--${name} needs a value`);
    flags.set(name, value);
  }
  return { positionals, flags };
}

function homeFrom(flags: Flags, env: NodeJS.ProcessEnv): string {
  const home = flags.get("home") ?? env.AP_HOME ?? join(homedir(), ".ap-agent");
  assertOutsideWorkTree(join(home, "ledger.sqlite"));
  return home;
}

export async function run(argv: readonly string[], options: RunOptions = {}): Promise<RunResult> {
  try {
    const { positionals, flags } = parseArgs(argv);
    const command = positionals[0];
    if (!command || command === "help") return { code: 0, body: commandHelp() };
    const runtime: Runtime = {
      home: homeFrom(flags, options.env ?? process.env),
      now: options.now ?? (() => new Date()),
      fetchImpl: options.fetchImpl ?? fetch,
      cwd: options.cwd ?? process.cwd(),
      stdin: options.stdin,
      sleep: options.sleep,
      baseDelayMs: options.baseDelayMs,
      lockTimeoutMs: options.lockTimeoutMs,
      provider: options.provider,
    };
    const body = await dispatch(command, positionals[1], flags, runtime);
    return { code: 0, body };
  } catch (error) {
    if (error instanceof CliError || error instanceof LedgerError) {
      return { code: 1, body: { ok: false, error: error.code, message: error.message } };
    }
    const message = error instanceof Error ? error.message : "command failed";
    return { code: 1, body: { ok: false, error: "command_failed", message: message.slice(0, 300) } };
  }
}

async function dispatch(command: string, sub: string | undefined, flags: Flags, runtime: Runtime): Promise<unknown> {
  if (command === "schema") return commandSchema();
  if (command === "validate") return commandValidate(runtime, flags);
  if (command === "check") return commandCheck(runtime, flags);
  if (command === "decide") return commandDecide(runtime, flags);
  if (command === "post") return commandPost(runtime, flags);
  if (command === "ledger") return commandLedger(runtime, sub, flags);
  if (command === "digest") return commandDigest(runtime, flags);
  if (command === "demo-invoice") return commandDemo(flags);
  if (command === "slack-card") return commandSlack(runtime, flags);
  throw new CliError("usage", `unknown command ${command}`);
}

export async function runCli(
  argv: readonly string[],
  options: RunOptions & { write?: (body: unknown) => void },
): Promise<number> {
  const result = await run(argv, options);
  const write = options.write ?? ((body: unknown) => process.stdout.write(`${JSON.stringify(body, null, 2)}\n`));
  write(result.body);
  return result.code;
}
