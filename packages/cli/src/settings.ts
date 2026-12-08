import {
  DEFAULT_SETTINGS,
  resolveSettings,
  type Settings,
} from "@apagent/core";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CliError } from "./errors.js";

const SECRET_KEYS = new Set([
  "accesstoken",
  "access_token",
  "apikey",
  "api_key",
  "clientid",
  "client_id",
  "clientsecret",
  "client_secret",
  "password",
  "refreshtoken",
  "refresh_token",
  "secret",
  "token",
]);

const TOP_LEVEL = new Set([
  "accounting",
  "approvalTimeoutHours",
  "approvers",
  "autoApproveLimit",
  "autoPost",
  "categoryAccounts",
  "channels",
  "digestDay",
  "homeCurrency",
  "maxPostAttempts",
  "minConfidence",
  "nearDuplicateDays",
  "newVendorNeedsApproval",
  "paymentTermsDays",
  "reminderHours",
  "requireApproverNotSubmitter",
  "retentionDays",
  "senderAllowlist",
  "vendorAutoMatchThreshold",
  "vendorSuggestThreshold",
]);

const ACCOUNTING_KEYS = new Set(["mode", "realmId", "system", "tokenFile"]);
const CHANNEL_KEYS = new Set(["approvals", "ops"]);

export const DIGEST_DAYS = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;

export type DigestDay = (typeof DIGEST_DAYS)[number];

export type ApSettings = {
  source: "defaults" | "file";
  fallbacks: string[];
  autoPost: boolean;
  requireApproverNotSubmitter: boolean;
  approvers: string[];
  channels: { approvals: string; ops: string };
  senderAllowlist: string[];
  reminderHours: number;
  digestDay: DigestDay;
  retentionDays: number;
  accounting: {
    system: "mock" | "qbo";
    mode: "mock" | "qbo_sandbox";
    tokenFile: string;
    realmId: string;
  };
  policy: Settings;
};

export type LoadedSettings = {
  path: string | null;
  raw: unknown | null;
  settings: ApSettings;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function rejectSecrets(value: unknown, path: string): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => rejectSecrets(item, `${path}[${index}]`));
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_KEYS.has(key.toLowerCase())) {
      const where = path ? `${path}.${key}` : key;
      throw new CliError(
        "secrets_in_settings",
        `Remove ${where} from settings.json. Tokens and client secrets belong in the token file.`,
      );
    }
    rejectSecrets(child, path ? `${path}.${key}` : key);
  }
}

function rejectUnknown(record: Record<string, unknown>, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new CliError("unknown_setting", `Unknown ${label} setting "${key}"`);
    }
  }
}

function booleanSetting(value: unknown, key: string, fallback: boolean, fallbacks: string[]): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") {
    fallbacks.push(key);
    return fallback;
  }
  return value;
}

function stringList(value: unknown, key: string, fallbacks: string[]): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    fallbacks.push(key);
    return [];
  }
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      fallbacks.push(key);
      return [];
    }
    items.push(item.trim());
  }
  return items;
}

function channelsOf(value: unknown, fallbacks: string[]): { approvals: string; ops: string } {
  const empty = { approvals: "", ops: "" };
  if (value === undefined) return empty;
  const record = asRecord(value);
  if (!record) {
    fallbacks.push("channels");
    return empty;
  }
  rejectUnknown(record, CHANNEL_KEYS, "channels");
  const read = (key: "approvals" | "ops"): string => {
    if (record[key] === undefined) return "";
    if (typeof record[key] !== "string") {
      fallbacks.push(`channels.${key}`);
      return "";
    }
    return record[key].trim();
  };
  return { approvals: read("approvals"), ops: read("ops") };
}

function accountingOf(
  value: unknown,
  fallbacks: string[],
): ApSettings["accounting"] {
  const defaults: ApSettings["accounting"] = {
    system: "mock",
    mode: "mock",
    tokenFile: "qbo-tokens.json",
    realmId: "",
  };
  if (value === undefined) return defaults;
  const record = asRecord(value);
  if (!record) {
    fallbacks.push("accounting");
    return defaults;
  }
  rejectUnknown(record, ACCOUNTING_KEYS, "accounting");
  let system = defaults.system;
  if (record.system !== undefined) {
    if (record.system === "mock" || record.system === "qbo") system = record.system;
    else {
      fallbacks.push("accounting.system");
    }
  }
  let mode = defaults.mode;
  if (record.mode !== undefined) {
    if (record.mode === "mock" || record.mode === "qbo_sandbox") mode = record.mode;
    else fallbacks.push("accounting.mode");
  }
  let tokenFile = defaults.tokenFile;
  if (record.tokenFile !== undefined) {
    if (typeof record.tokenFile === "string" && record.tokenFile.trim().length > 0 && !record.tokenFile.includes("\0")) {
      tokenFile = record.tokenFile.trim();
    } else {
      fallbacks.push("accounting.tokenFile");
    }
  }
  let realmId = defaults.realmId;
  if (record.realmId !== undefined) {
    if (typeof record.realmId === "string" && /^[A-Za-z0-9]*$/.test(record.realmId)) realmId = record.realmId;
    else fallbacks.push("accounting.realmId");
  }
  return { system, mode, tokenFile, realmId };
}

export function parseSettings(input: unknown, source: "defaults" | "file"): ApSettings {
  if (source === "file") {
    rejectSecrets(input, "");
    const record = asRecord(input);
    if (!record) throw new CliError("invalid_settings", "settings.json must be a JSON object");
    rejectUnknown(record, TOP_LEVEL, "top-level");
  }
  const resolved = resolveSettings(source === "file" ? { version: 1, json: input } : null);
  const fallbacks = [...resolved.fallbacks];
  const record = asRecord(input) ?? {};
  let reminderHours = 24;
  if (record.reminderHours !== undefined) {
    const value = record.reminderHours;
    if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 24 * 14) reminderHours = value;
    else {
      fallbacks.push("reminderHours");
    }
  }
  if (reminderHours >= resolved.settings.approvalTimeoutHours) {
    fallbacks.push("reminderHours");
    reminderHours = Math.max(1, Math.min(24, resolved.settings.approvalTimeoutHours - 1));
  }
  let digestDay: DigestDay = "monday";
  if (record.digestDay !== undefined) {
    const value = typeof record.digestDay === "string" ? record.digestDay.toLowerCase() : "";
    if ((DIGEST_DAYS as readonly string[]).includes(value)) digestDay = value as DigestDay;
    else fallbacks.push("digestDay");
  }
  let retentionDays = 365;
  if (record.retentionDays !== undefined) {
    const value = record.retentionDays;
    if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 3650) retentionDays = value;
    else fallbacks.push("retentionDays");
  }
  return {
    source,
    fallbacks,
    autoPost: booleanSetting(record.autoPost, "autoPost", false, fallbacks),
    requireApproverNotSubmitter: booleanSetting(
      record.requireApproverNotSubmitter,
      "requireApproverNotSubmitter",
      true,
      fallbacks,
    ),
    approvers: stringList(record.approvers, "approvers", fallbacks),
    channels: channelsOf(record.channels, fallbacks),
    senderAllowlist: stringList(record.senderAllowlist, "senderAllowlist", fallbacks),
    reminderHours,
    digestDay,
    retentionDays,
    accounting: accountingOf(record.accounting, fallbacks),
    policy: resolved.settings,
  };
}

export function defaultSettings(): ApSettings {
  return parseSettings(null, "defaults");
}

export function loadSettings(home: string): LoadedSettings {
  const path = join(home, "settings.json");
  if (!existsSync(path)) {
    return { path: null, raw: null, settings: defaultSettings() };
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new CliError("invalid_settings", "settings.json could not be read");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new CliError("invalid_settings", "settings.json is not valid JSON");
  }
  return { path, raw: parsed, settings: parseSettings(parsed, "file") };
}

export function settingsPath(home: string): string {
  return join(home, "settings.json");
}

export { DEFAULT_SETTINGS };
