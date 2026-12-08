import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { CliError } from "./errors.js";

function nearestExisting(path: string): string {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return current;
}

function gitRoot(start: string): string | null {
  let current = start;
  for (;;) {
    if (existsSync(resolve(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** Refuse paths that live inside a git work tree, including through symlinks. */
export function assertOutsideWorkTree(targetPath: string): string {
  const absolute = resolve(targetPath);
  const existing = nearestExisting(absolute);
  let realExisting = existing;
  try {
    realExisting = realpathSync(existing);
  } catch {
    realExisting = existing;
  }
  const root = gitRoot(realExisting);
  if (!root) return absolute;
  let realRoot = root;
  try {
    realRoot = realpathSync(root);
  } catch {
    realRoot = root;
  }
  const fromRoot = relative(realRoot, absolute);
  const inside = fromRoot === "" || (!fromRoot.startsWith("..") && !isAbsolute(fromRoot));
  if (inside) {
    throw new CliError("inside_work_tree", "refusing to write inside a git work tree");
  }
  return absolute;
}
