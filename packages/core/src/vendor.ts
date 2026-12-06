const PUBLIC_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "yahoo.com",
  "icloud.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
]);

export function normalizeVendorName(name: string): string {
  const folded = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\b(incorporated|corporation|company|limited|inc|llc|ltd|corp|co|plc|gmbh|sarl)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return folded;
}

export function normalizeInvoiceNumber(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function dedupeKey(vendorName: string, invoiceNumber: string): string | null {
  const vendor = normalizeVendorName(vendorName);
  const number = normalizeInvoiceNumber(invoiceNumber);
  if (!vendor || !number) return null;
  return `${vendor}|${number}`;
}

export function jaroWinkler(left: string, right: string): number {
  if (left === right) return 1;
  if (left.length === 0 || right.length === 0) return 0;
  const window = Math.max(0, Math.floor(Math.max(left.length, right.length) / 2) - 1);
  const leftMatch = new Array<boolean>(left.length).fill(false);
  const rightMatch = new Array<boolean>(right.length).fill(false);
  let matches = 0;
  for (let i = 0; i < left.length; i += 1) {
    const start = Math.max(0, i - window);
    const end = Math.min(i + window + 1, right.length);
    for (let j = start; j < end; j += 1) {
      if (rightMatch[j]) continue;
      if (left[i] !== right[j]) continue;
      leftMatch[i] = true;
      rightMatch[j] = true;
      matches += 1;
      break;
    }
  }
  if (matches === 0) return 0;
  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < left.length; i += 1) {
    if (!leftMatch[i]) continue;
    while (!rightMatch[k]) k += 1;
    if (left[i] !== right[k]) transpositions += 1;
    k += 1;
  }
  const jaro =
    (matches / left.length + matches / right.length + (matches - transpositions / 2) / matches) / 3;
  let prefix = 0;
  const maxPrefix = Math.min(4, left.length, right.length);
  while (prefix < maxPrefix && left[prefix] === right[prefix]) prefix += 1;
  return jaro + prefix * 0.1 * (1 - jaro);
}

export function levenshteinSimilarity(left: string, right: string): number {
  if (left === right) return 1;
  const max = Math.max(left.length, right.length);
  if (max === 0) return 1;
  if (max > 200) return jaroWinkler(left.slice(0, 200), right.slice(0, 200));
  const rows = left.length + 1;
  const cols = right.length + 1;
  const matrix: number[][] = [];
  for (let i = 0; i < rows; i += 1) {
    matrix.push(new Array<number>(cols).fill(0));
    matrix[i]![0] = i;
  }
  const header = matrix[0];
  if (!header) return 0;
  for (let j = 0; j < cols; j += 1) header[j] = j;
  for (let i = 1; i < rows; i += 1) {
    const row = matrix[i];
    const previous = matrix[i - 1];
    if (!row || !previous) continue;
    for (let j = 1; j < cols; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      row[j] = Math.min((previous[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost);
    }
  }
  const distance = matrix[left.length]?.[right.length] ?? max;
  return 1 - distance / max;
}

function tokens(value: string): string[] {
  return value.split(" ").filter((token) => token.length > 0).sort();
}

function tokenJaccard(left: string, right: string): number {
  const a = new Set(tokens(left));
  const b = new Set(tokens(right));
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function emailDomain(email: string | null | undefined): string | null {
  if (!email) return null;
  const at = email.lastIndexOf("@");
  if (at < 1) return null;
  const domain = email.slice(at + 1).toLowerCase().trim();
  if (!domain.includes(".") || PUBLIC_EMAIL_DOMAINS.has(domain)) return null;
  return domain;
}

export type VendorCandidate = {
  id: string;
  displayName: string;
  email: string | null;
};

export type VendorAlias = {
  aliasNormalized: string;
  vendorId: string;
};

export type VendorMatch = {
  band: "auto" | "confirm" | "none";
  score: number;
  vendor: VendorCandidate | null;
  method: "alias" | "name" | "email_domain" | "none";
};

function scorePair(extracted: string, candidate: string): number {
  let score = Math.max(jaroWinkler(extracted, candidate), levenshteinSimilarity(extracted, candidate));
  if (tokenJaccard(extracted, candidate) >= 0.67) {
    score = Math.max(score, jaroWinkler(tokens(extracted).join(" "), tokens(candidate).join(" ")));
  }
  const shorter = Math.min(extracted.length, candidate.length);
  const longer = Math.max(extracted.length, candidate.length);
  if (longer > 0 && shorter / longer < 0.6) {
    score = Math.min(score, 0.9);
  }
  return score;
}

export function matchVendor(input: {
  vendorName: string | null;
  vendorEmail: string | null;
  vendors: readonly VendorCandidate[];
  aliases: readonly VendorAlias[];
  autoThreshold: number;
  suggestThreshold: number;
}): VendorMatch {
  const none: VendorMatch = { band: "none", score: 0, vendor: null, method: "none" };
  if (!input.vendorName) return none;
  const normalized = normalizeVendorName(input.vendorName);
  if (!normalized) return none;
  const alias = input.aliases.find((item) => item.aliasNormalized === normalized);
  if (alias) {
    const vendor = input.vendors.find((item) => item.id === alias.vendorId) ?? null;
    if (vendor) return { band: "auto", score: 1, vendor, method: "alias" };
  }
  const extractedDomain = emailDomain(input.vendorEmail);
  let best: VendorMatch = none;
  let second = 0;
  for (const vendor of input.vendors) {
    const candidate = normalizeVendorName(vendor.displayName);
    if (!candidate) continue;
    let score = scorePair(normalized, candidate);
    let method: VendorMatch["method"] = "name";
    const vendorDomain = emailDomain(vendor.email);
    if (extractedDomain && vendorDomain && extractedDomain === vendorDomain) {
      if (0.93 > score) method = "email_domain";
      score = Math.max(score, 0.93);
    }
    if (score > best.score) {
      second = best.score;
      best = { band: "none", score, vendor, method };
    } else if (score > second) {
      second = score;
    }
  }
  if (!best.vendor) return none;
  if (best.score >= input.autoThreshold && best.score - second < 0.02 && second >= input.autoThreshold) {
    return { ...best, band: "confirm" };
  }
  if (best.score >= input.autoThreshold) return { ...best, band: "auto" };
  if (best.score >= input.suggestThreshold) return { ...best, band: "confirm" };
  return { ...best, band: "none", vendor: null };
}
