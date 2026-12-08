#!/usr/bin/env node
/**
 * Fail if the git index contains invoice-like data or a non-example address.
 * Run from the repo root: node scripts/guard-repo.mjs
 * Pass a directory to scan that checkout instead.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";

const root = process.argv[2] ?? process.cwd();
const blockedExt = new Set([
  ".pdf",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".tif",
  ".tiff",
  ".heic",
  ".heif",
  ".csv",
  ".xls",
  ".xlsx",
  ".xlsm",
  ".eml",
  ".msg",
]);
const blockedDirs = new Set(["fixtures", "testdata", "samples", "seed"]);
const email = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

function allowedHost(host) {
  const name = host.toLowerCase().replace(/\.$/, "");
  return (
    name === "example.com" ||
    name === "example.org" ||
    name === "example.net" ||
    name.endsWith(".example.com") ||
    name.endsWith(".example.org") ||
    name.endsWith(".example.net")
  );
}

let listed;
try {
  listed = execFileSync("git", ["ls-files", "-z"], { cwd: root });
} catch {
  console.error("guard: not a git checkout");
  process.exit(2);
}

const files = listed
  .toString("utf8")
  .split("\0")
  .map((file) => file.trim())
  .filter((file) => file.length > 0);

const problems = [];

for (const file of files) {
  const parts = file.split("/");
  const ext = posix.extname(file).toLowerCase();
  if (blockedExt.has(ext)) problems.push(`${file}: blocked file type ${ext}`);
  if (parts.some((part) => blockedDirs.has(part))) problems.push(`${file}: blocked path`);
  const absolute = join(root, file);
  let bytes;
  try {
    bytes = readFileSync(absolute);
  } catch {
    problems.push(`${file}: tracked file is missing`);
    continue;
  }
  if (bytes.includes(0)) continue;
  const text = bytes.toString("utf8");
  for (const match of text.matchAll(email)) {
    const found = match[0];
    const host = found.slice(found.lastIndexOf("@") + 1);
    if (!allowedHost(host)) problems.push(`${file}: email-like string ${found}`);
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`guard: ${problem}`);
  process.exit(1);
}
