import { daysBetween } from "./money.js";

export const BLOCKING_STATUSES = [
  "received",
  "extracting",
  "pending_approval",
  "approved",
  "posted",
  "processing",
  "queued",
  "dead_letter",
] as const;

const BLOCKING = new Set<string>(BLOCKING_STATUSES);

export type ExistingInvoiceRef = {
  id: string;
  status: string;
  fileHash: string;
  dedupeKey: string | null;
  vendorNormalized: string | null;
  invoiceNumberNormalized: string | null;
  totalCents: number | null;
  invoiceDate: string | null;
};

export type DuplicateCheck = {
  fileHash: ExistingInvoiceRef | null;
  exactKey: ExistingInvoiceRef | null;
  near: ExistingInvoiceRef | null;
};

export function checkDuplicates(input: {
  fileHash: string;
  dedupeKey: string | null;
  vendorNormalized: string | null;
  invoiceNumberNormalized: string | null;
  totalCents: number | null;
  invoiceDate: string | null;
  selfId?: string;
  existing: readonly ExistingInvoiceRef[];
  nearDays?: number;
}): DuplicateCheck {
  const others = input.existing.filter((row) => row.id !== input.selfId);
  const fileHash = others.find((row) => row.fileHash === input.fileHash && row.status !== "duplicate") ?? null;
  const exactKey =
    input.dedupeKey === null
      ? null
      : (others.find((row) => row.dedupeKey === input.dedupeKey && BLOCKING.has(row.status)) ?? null);
  let near: ExistingInvoiceRef | null = null;
  if (
    !fileHash &&
    !exactKey &&
    input.vendorNormalized &&
    input.totalCents !== null &&
    input.invoiceDate &&
    input.invoiceNumberNormalized
  ) {
    const window = input.nearDays ?? 7;
    near =
      others.find((row) => {
        if (!BLOCKING.has(row.status)) return false;
        if (row.vendorNormalized !== input.vendorNormalized) return false;
        if (row.totalCents !== input.totalCents) return false;
        if (!row.invoiceDate || !row.invoiceNumberNormalized) return false;
        if (row.invoiceNumberNormalized === input.invoiceNumberNormalized) return false;
        return Math.abs(daysBetween(input.invoiceDate!, row.invoiceDate)) <= window;
      }) ?? null;
  }
  return { fileHash, exactKey, near };
}
