import {
  type AccountingBill,
  type AccountingProvider,
  type AttachmentInput,
  ProviderHttpError,
} from "./accounting.js";
import { deterministicId } from "./hash.js";
import { formatCents } from "./money.js";
import { PROMPT_VERSION } from "./schema.js";
import type { Settings } from "./settings.js";
import type { ValidatedInvoice } from "./validate.js";
import type { VendorMatch } from "./vendor.js";

export type BillDraft = {
  vendorMode: "existing" | "create";
  vendorId: string | null;
  vendorDisplayName: string;
  vendorEmail: string | null;
  txnDate: string;
  dueDate: string;
  docNumber: string;
  currency: string;
  totalCents: number;
  privateNote: string;
  lines: { description: string; amountCents: number; accountId: string }[];
};

export type PostAttempt =
  | {
      ok: true;
      billId: string;
      vendorId: string;
      totalCents: number;
      attachmentId: string | null;
      attachmentError: string | null;
    }
  | {
      ok: false;
      retryable: boolean;
      code: string;
      message: string;
      billId: string | null;
      vendorId: string | null;
    };

export async function idempotencyKeyFor(dedupeKey: string): Promise<string> {
  return deterministicId(`ap-bill:${dedupeKey}`);
}

export function buildBillDraft(input: {
  validated: ValidatedInvoice;
  vendorMatch: VendorMatch;
  settings: Settings;
  invoiceId: string;
  policyVersion: number;
}): BillDraft {
  if (!input.validated.invoiceDate || !input.validated.dueDate || input.validated.totalCents === null) {
    throw new Error("bill draft requires a date and a total");
  }
  if (!input.validated.currency || !input.validated.invoiceNumberNormalized) {
    throw new Error("bill draft requires currency and an invoice number");
  }
  const lines: BillDraft["lines"] = [];
  for (const line of input.validated.lines) {
    if (line.amountCents === null) throw new Error("line is missing an amount");
    const category = line.expenseCategory && input.settings.categoryAccounts[line.expenseCategory]
      ? line.expenseCategory
      : "other";
    const accountId = input.settings.categoryAccounts[category];
    if (!accountId) throw new Error(`no account for ${category}`);
    lines.push({
      description: line.description ?? category,
      amountCents: line.amountCents,
      accountId,
    });
  }
  if (input.validated.taxCents) {
    const accountId = input.settings.categoryAccounts.tax;
    if (!accountId) throw new Error("no tax account");
    lines.push({ description: "Tax", amountCents: input.validated.taxCents, accountId });
  }
  if (input.validated.shippingCents) {
    const accountId = input.settings.categoryAccounts.shipping;
    if (!accountId) throw new Error("no shipping account");
    lines.push({ description: "Shipping", amountCents: input.validated.shippingCents, accountId });
  }
  const rolled = lines.reduce((sum, line) => sum + line.amountCents, 0);
  if (Math.abs(rolled - input.validated.totalCents) > 1) {
    throw new Error("bill lines do not add up to the printed total");
  }
  const vendor = input.vendorMatch.vendor;
  return {
    vendorMode: input.vendorMatch.band === "none" || !vendor ? "create" : "existing",
    vendorId: vendor?.id ?? null,
    vendorDisplayName: vendor?.displayName ?? input.validated.vendorName ?? "Unknown vendor",
    vendorEmail: vendor?.email ?? input.validated.vendorEmail,
    txnDate: input.validated.invoiceDate,
    dueDate: input.validated.dueDate,
    docNumber: input.validated.invoiceNumber ?? input.validated.invoiceNumberNormalized ?? "",
    currency: input.validated.currency,
    totalCents: input.validated.totalCents,
    privateNote: `ap-agent ${input.invoiceId} policy v${input.policyVersion} prompt ${PROMPT_VERSION} total ${formatCents(input.validated.totalCents)}`,
    lines,
  };
}

function classify(error: unknown): { retryable: boolean; message: string; code: string } {
  if (error instanceof ProviderHttpError) {
    return {
      retryable: error.retryable,
      message: error.message.slice(0, 300),
      code: error.retryable ? "provider_unavailable" : "provider_rejected",
    };
  }
  if (error instanceof TypeError) {
    return { retryable: true, message: "network error", code: "provider_unavailable" };
  }
  const message = error instanceof Error ? error.message : "posting failed";
  return { retryable: false, message: message.slice(0, 300), code: "provider_rejected" };
}

export async function postWithRetries(
  input: {
    accounting: AccountingProvider;
    draft: BillDraft;
    idempotencyKey: string;
    existingBillId: string | null;
    existingVendorId: string | null;
    attachment?: AttachmentInput | null;
    maxAttempts: number;
    baseDelayMs: number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<PostAttempt & { attempts: number }> {
  const sleep = input.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  let billId = input.existingBillId;
  let vendorId = input.existingVendorId;
  let last: PostAttempt | null = null;
  for (let attempt = 1; attempt <= input.maxAttempts; attempt += 1) {
    last = await postBillAttempt({ ...input, existingBillId: billId, existingVendorId: vendorId });
    billId = last.billId ?? billId;
    vendorId = last.vendorId ?? vendorId;
    if (last.ok || !last.retryable || attempt === input.maxAttempts) {
      return { ...last, attempts: attempt };
    }
    await sleep(Math.min(30_000, input.baseDelayMs * 2 ** (attempt - 1)));
  }
  return { ...(last as PostAttempt), attempts: input.maxAttempts };
}

export async function postBillAttempt(input: {
  accounting: AccountingProvider;
  draft: BillDraft;
  idempotencyKey: string;
  existingBillId: string | null;
  existingVendorId: string | null;
  attachment?: AttachmentInput | null;
}): Promise<PostAttempt> {
  let vendorId = input.existingVendorId ?? input.draft.vendorId;
  let billId = input.existingBillId;
  try {
    if (!vendorId) {
      const created = await input.accounting.createVendor({
        displayName: input.draft.vendorDisplayName,
        email: input.draft.vendorEmail,
      });
      vendorId = created.id;
    }
    if (!billId) {
      const found = await input.accounting.findBill({
        vendorId,
        txnDate: input.draft.txnDate,
        totalCents: input.draft.totalCents,
      });
      if (found && found.docNumber === input.draft.docNumber) {
        billId = found.id;
      } else if (found) {
        return {
          ok: false,
          retryable: false,
          code: "accounting_duplicate_bill",
          message: `Accounting already has bill ${found.id} for this vendor, date, and amount`,
          billId: null,
          vendorId,
        };
      } else {
        const bill: AccountingBill = await input.accounting.createBill(
          {
            vendorId,
            txnDate: input.draft.txnDate,
            dueDate: input.draft.dueDate,
            docNumber: input.draft.docNumber,
            privateNote: input.draft.privateNote,
            currency: input.draft.currency,
            lines: input.draft.lines,
            totalCents: input.draft.totalCents,
          },
          { idempotencyKey: input.idempotencyKey },
        );
        billId = bill.id;
      }
    }
    let attachmentId: string | null = null;
    let attachmentError: string | null = null;
    if (input.attachment) {
      try {
        const attached = await input.accounting.attachFile(billId, input.attachment);
        attachmentId = attached.id;
      } catch (error) {
        const classified = classify(error);
        if (classified.retryable) {
          return {
            ok: false,
            retryable: true,
            code: "attachment_failed",
            message: classified.message,
            billId,
            vendorId,
          };
        }
        attachmentError = classified.message;
      }
    }
    return { ok: true, billId, vendorId, totalCents: input.draft.totalCents, attachmentId, attachmentError };
  } catch (error) {
    const classified = classify(error);
    return {
      ok: false,
      retryable: classified.retryable,
      code: classified.code,
      message: classified.message,
      billId,
      vendorId,
    };
  }
}
