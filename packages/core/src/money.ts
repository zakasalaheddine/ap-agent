export class MoneyParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MoneyParseError";
  }
}

type Decimal = { negative: boolean; coef: bigint; scale: number };

/** Printed decimal. Commas and a leading $ are stripped; the numeric text is otherwise exact. */
export function parseDecimal(value: string): Decimal {
  const cleaned = value.trim().replace(/[$,\s]/g, "");
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(cleaned);
  if (!match) {
    throw new MoneyParseError(`not a decimal: ${value}`);
  }
  const whole = match[2] ?? "0";
  const frac = match[3] ?? "";
  const digits = `${whole}${frac}`.replace(/^0+(?=\d)/, "");
  return {
    negative: match[1] === "-" && digits !== "0",
    coef: BigInt(digits),
    scale: frac.length,
  };
}

function bigintToCents(coef: bigint, scale: number, negative: boolean): number {
  let scaled = coef;
  let places = scale;
  if (places < 2) {
    scaled = scaled * 10n ** BigInt(2 - places);
    places = 2;
  }
  const factor = 10n ** BigInt(places - 2);
  const whole = scaled / factor;
  const remainder = scaled % factor;
  let cents = whole;
  if (remainder * 2n >= factor) cents += 1n;
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new MoneyParseError("amount exceeds a safe integer");
  }
  const amount = Number(cents);
  return negative ? -amount : amount;
}

/** Money as printed, at most two decimal places. Does not round extra digits away. */
export function parseMoneyToCents(value: string): number {
  const decimal = parseDecimal(value);
  if (decimal.scale > 2) {
    throw new MoneyParseError("money has more than 2 decimal places");
  }
  return bigintToCents(decimal.coef, decimal.scale, decimal.negative);
}

/** qty × unit price, half-up (away from zero) to integer cents. */
export function decimalProductToCents(quantity: string, unitPrice: string): number {
  const left = parseDecimal(quantity);
  const right = parseDecimal(unitPrice);
  if (left.scale > 6 || right.scale > 6) {
    throw new MoneyParseError("quantity or unit price has more than 6 decimal places");
  }
  const negative = left.negative !== right.negative && left.coef !== 0n && right.coef !== 0n;
  return bigintToCents(left.coef * right.coef, left.scale + right.scale, negative);
}

export function formatCents(cents: number): string {
  if (!Number.isSafeInteger(cents)) {
    throw new MoneyParseError("cents must be a safe integer");
  }
  const negative = cents < 0;
  const abs = Math.abs(cents);
  const text = `${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
  return negative ? `-${text}` : text;
}

export function centsToJsonNumber(cents: number): number {
  return Number(formatCents(cents));
}

export function addDays(isoDate: string, days: number): string {
  const parsed = parseIsoDate(isoDate);
  if (!parsed) throw new MoneyParseError(`invalid date: ${isoDate}`);
  const date = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function parseIsoDate(value: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!year || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return { year, month, day };
}

export function daysBetween(left: string, right: string): number {
  const a = parseIsoDate(left);
  const b = parseIsoDate(right);
  if (!a || !b) throw new MoneyParseError("invalid date");
  const aMs = Date.UTC(a.year, a.month - 1, a.day);
  const bMs = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((aMs - bMs) / 86_400_000);
}

/** A JSON number that was already parsed, kept only as a last resort. Strings are the contract. */
export function numberToDecimalString(value: number): string {
  if (!Number.isFinite(value)) throw new MoneyParseError("amount is not finite");
  const fixed = value.toFixed(6);
  if (!fixed.includes(".")) return fixed;
  return fixed.replace(/0+$/, "").replace(/\.$/, "");
}
