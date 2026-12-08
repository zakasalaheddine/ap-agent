import { refreshQboAccessToken } from "@apagent/core";
import { chmodSync, closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { CliError } from "./errors.js";
import { assertOutsideWorkTree } from "./worktree.js";

export type TokenFile = {
  realmId: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  accessToken: string | null;
  accessExpiresAt: string | null;
};

function modeOf(path: string): number {
  return lstatSync(path).mode & 0o777;
}

export function resolveTokenPath(home: string, tokenFile: string): string {
  const path = isAbsolute(tokenFile) ? tokenFile : join(home, tokenFile);
  assertOutsideWorkTree(path);
  return path;
}

function tighten(path: string): void {
  if (lstatSync(path).isSymbolicLink()) {
    throw new CliError("token_symlink", "token file must not be a symlink");
  }
  if (modeOf(path) !== 0o600) chmodSync(path, 0o600);
  if (modeOf(path) !== 0o600) {
    throw new CliError("token_permissions", "token file must be mode 600");
  }
}

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new CliError("token_invalid", `token file is missing ${key}`);
  }
  return value.trim();
}

export function readTokenFile(path: string): TokenFile {
  tighten(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("token_invalid", "token file is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliError("token_invalid", "token file must be a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  const access = record.accessToken;
  const expires = record.accessExpiresAt;
  return {
    realmId: requiredString(record, "realmId"),
    clientId: requiredString(record, "clientId"),
    clientSecret: requiredString(record, "clientSecret"),
    refreshToken: requiredString(record, "refreshToken"),
    accessToken: typeof access === "string" && access.length > 0 ? access : null,
    accessExpiresAt: typeof expires === "string" && expires.length > 0 ? expires : null,
  };
}

/** Write the whole token file in one rename so a crash cannot leave a partial secret. */
export function writeTokenFile(path: string, tokens: TokenFile): void {
  assertOutsideWorkTree(path);
  const payload = JSON.stringify(
    {
      realmId: tokens.realmId,
      clientId: tokens.clientId,
      clientSecret: tokens.clientSecret,
      refreshToken: tokens.refreshToken,
      accessToken: tokens.accessToken,
      accessExpiresAt: tokens.accessExpiresAt,
    },
    null,
    2,
  );
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, payload);
    fsyncSync(fd);
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw error;
  }
  closeSync(fd);
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

function expiresSoon(tokens: TokenFile, now: Date): boolean {
  if (!tokens.accessToken || !tokens.accessExpiresAt) return true;
  const expires = Date.parse(tokens.accessExpiresAt);
  if (!Number.isFinite(expires)) return true;
  return expires - now.getTime() < 60_000;
}

/**
 * Refresh when the access token is missing or within a minute of expiry.
 * Intuit retires the previous refresh token, so the file is rewritten every time we refresh.
 */
export async function ensureAccessToken(
  path: string,
  tokens: TokenFile,
  fetchImpl: typeof fetch,
  now: Date,
): Promise<TokenFile> {
  if (!expiresSoon(tokens, now)) return tokens;
  let refreshed: { accessToken: string; refreshToken: string; expiresIn: number };
  try {
    refreshed = await refreshQboAccessToken({
      clientId: tokens.clientId,
      clientSecret: tokens.clientSecret,
      refreshToken: tokens.refreshToken,
      fetch: fetchImpl,
    });
  } catch (error) {
    if (error instanceof Error && /token|refresh|access|secret/i.test(error.message) && error.message.length > 80) {
      throw new CliError("token_refresh_failed", "quickbooks token refresh failed");
    }
    const message = error instanceof Error ? error.message : "quickbooks token refresh failed";
    if (message.includes(tokens.refreshToken) || message.includes(tokens.clientSecret) || message.includes(tokens.accessToken ?? "\0")) {
      throw new CliError("token_refresh_failed", "quickbooks token refresh failed");
    }
    throw new CliError("token_refresh_failed", message.slice(0, 200));
  }
  const next: TokenFile = {
    ...tokens,
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken,
    accessExpiresAt: new Date(now.getTime() + refreshed.expiresIn * 1000).toISOString(),
  };
  writeTokenFile(path, next);
  return next;
}
