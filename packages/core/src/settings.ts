/** Thirteen expense categories, plus tax and shipping control accounts. */
export const EXPENSE_CATEGORIES = [
  "office_supplies",
  "software",
  "professional_services",
  "travel",
  "meals",
  "utilities",
  "rent",
  "insurance",
  "marketing",
  "freight",
  "equipment",
  "repairs",
  "other",
] as const;

export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

export const DEFAULT_CATEGORY_ACCOUNTS: Record<string, string> = {
  office_supplies: "local:office-supplies",
  software: "local:software",
  professional_services: "local:professional-services",
  travel: "local:travel",
  meals: "local:meals",
  utilities: "local:utilities",
  rent: "local:rent",
  insurance: "local:insurance",
  marketing: "local:marketing",
  freight: "local:freight",
  equipment: "local:equipment",
  repairs: "local:repairs",
  other: "local:other",
  tax: "local:tax",
  shipping: "local:shipping",
};

export type Settings = {
  /** Major units of homeCurrency. 500 means 500.00. */
  autoApproveLimit: number;
  minConfidence: number;
  homeCurrency: string;
  newVendorNeedsApproval: boolean;
  paymentTermsDays: number;
  categoryAccounts: Record<string, string>;
  vendorAutoMatchThreshold: number;
  vendorSuggestThreshold: number;
  approvalTimeoutHours: number;
  maxPostAttempts: number;
  nearDuplicateDays: number;
};

export const DEFAULT_SETTINGS: Settings = {
  autoApproveLimit: 500,
  minConfidence: 0.9,
  homeCurrency: "USD",
  newVendorNeedsApproval: true,
  paymentTermsDays: 30,
  categoryAccounts: { ...DEFAULT_CATEGORY_ACCOUNTS },
  vendorAutoMatchThreshold: 0.92,
  vendorSuggestThreshold: 0.75,
  approvalTimeoutHours: 48,
  maxPostAttempts: 3,
  nearDuplicateDays: 7,
};

export type ResolvedSettings = {
  version: number;
  source: "defaults" | "stored";
  settings: Settings;
  fallbacks: string[];
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function pickNumber(value: unknown, min: number, max: number, integer = false): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) return undefined;
  if (integer && !Number.isInteger(value)) return undefined;
  return value;
}

function mergeAccounts(value: unknown, fallbacks: string[]): Record<string, string> {
  const merged = { ...DEFAULT_CATEGORY_ACCOUNTS };
  if (value === undefined) return merged;
  const record = asRecord(value);
  if (!record) {
    fallbacks.push("categoryAccounts");
    return merged;
  }
  for (const [key, account] of Object.entries(record)) {
    if (typeof account !== "string" || account.trim().length === 0) {
      fallbacks.push(`categoryAccounts.${key}`);
      continue;
    }
    merged[key] = account.trim();
  }
  return merged;
}

/**
 * Versioned settings with validated fallbacks.
 * `stored === null` means the built-in defaults (version 0) and the worker should persist version 1.
 */
export function resolveSettings(stored: { version: number; json: unknown } | null): ResolvedSettings {
  if (!stored) {
    return { version: 0, source: "defaults", settings: structuredClone(DEFAULT_SETTINGS), fallbacks: [] };
  }
  const fallbacks: string[] = [];
  const source = asRecord(stored.json);
  if (!source) {
    return {
      version: stored.version,
      source: "stored",
      settings: structuredClone(DEFAULT_SETTINGS),
      fallbacks: ["document"],
    };
  }
  const pick = <T>(key: string, parse: (value: unknown) => T | undefined, fallback: T): T => {
    if (!(key in source)) return fallback;
    const parsed = parse(source[key]);
    if (parsed === undefined) {
      fallbacks.push(key);
      return fallback;
    }
    return parsed;
  };
  const autoThreshold = pick("vendorAutoMatchThreshold", (value) => pickNumber(value, 0, 1), DEFAULT_SETTINGS.vendorAutoMatchThreshold);
  let suggestThreshold = pick(
    "vendorSuggestThreshold",
    (value) => pickNumber(value, 0, 1),
    DEFAULT_SETTINGS.vendorSuggestThreshold,
  );
  if (suggestThreshold > autoThreshold) {
    fallbacks.push("vendorSuggestThreshold");
    suggestThreshold = DEFAULT_SETTINGS.vendorSuggestThreshold;
  }
  const settings: Settings = {
    autoApproveLimit: pick("autoApproveLimit", (value) => pickNumber(value, 0.01, 1_000_000_000), DEFAULT_SETTINGS.autoApproveLimit),
    minConfidence: pick("minConfidence", (value) => pickNumber(value, 0, 1), DEFAULT_SETTINGS.minConfidence),
    homeCurrency: pick(
      "homeCurrency",
      (value) => (typeof value === "string" && /^[A-Za-z]{3}$/.test(value) ? value.toUpperCase() : undefined),
      DEFAULT_SETTINGS.homeCurrency,
    ),
    newVendorNeedsApproval: pick(
      "newVendorNeedsApproval",
      (value) => (typeof value === "boolean" ? value : undefined),
      DEFAULT_SETTINGS.newVendorNeedsApproval,
    ),
    paymentTermsDays: pick("paymentTermsDays", (value) => pickNumber(value, 1, 365, true), DEFAULT_SETTINGS.paymentTermsDays),
    categoryAccounts: mergeAccounts(source.categoryAccounts, fallbacks),
    vendorAutoMatchThreshold: autoThreshold,
    vendorSuggestThreshold: suggestThreshold,
    approvalTimeoutHours: pick(
      "approvalTimeoutHours",
      (value) => pickNumber(value, 1, 24 * 365, true),
      DEFAULT_SETTINGS.approvalTimeoutHours,
    ),
    maxPostAttempts: pick("maxPostAttempts", (value) => pickNumber(value, 1, 8, true), DEFAULT_SETTINGS.maxPostAttempts),
    nearDuplicateDays: pick("nearDuplicateDays", (value) => pickNumber(value, 0, 90, true), DEFAULT_SETTINGS.nearDuplicateDays),
  };
  return { version: stored.version, source: "stored", settings, fallbacks };
}

export function majorUnitsToCents(major: number): number {
  if (!Number.isFinite(major) || major < 0) {
    throw new Error("auto-approve limit is not a positive amount");
  }
  return Math.round(major * 100);
}
