import {
  addDays,
  daysBetween,
  decimalProductToCents,
  MoneyParseError,
  parseIsoDate,
  parseMoneyToCents,
} from "./money.js";
import type { Extraction } from "./schema.js";
import type { Settings } from "./settings.js";
import { dedupeKey, normalizeInvoiceNumber, normalizeVendorName } from "./vendor.js";

export type Issue = {
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
};

export type ValidatedLine = {
  description: string | null;
  quantity: string | null;
  unitPrice: string | null;
  amountCents: number | null;
  expenseCategory: string | null;
};

export type ValidatedInvoice = {
  issues: Issue[];
  vendorName: string | null;
  vendorEmail: string | null;
  invoiceNumber: string | null;
  vendorNormalized: string | null;
  invoiceNumberNormalized: string | null;
  dedupeKey: string | null;
  invoiceDate: string | null;
  dueDate: string | null;
  currency: string | null;
  totalCents: number | null;
  subtotalCents: number | null;
  taxCents: number | null;
  shippingCents: number | null;
  confidence: number | null;
  poNumber: string | null;
  lines: ValidatedLine[];
};

const NON_INVOICE = new Set(["statement", "receipt", "quote", "other"]);

function money(value: string | null, code: string, issues: Issue[]): number | null {
  if (value === null) return null;
  try {
    return parseMoneyToCents(value);
  } catch (error) {
    const message = error instanceof MoneyParseError ? error.message : "invalid amount";
    issues.push({ code, severity: "error", message });
    return null;
  }
}

function withinCent(left: number, right: number): boolean {
  return Math.abs(left - right) <= 1;
}

export function validateExtraction(extraction: Extraction, settings: Settings, now: Date): ValidatedInvoice {
  const issues: Issue[] = [];
  const vendorNormalized = extraction.vendor_name ? normalizeVendorName(extraction.vendor_name) : null;
  const invoiceNumberNormalized = extraction.invoice_number
    ? normalizeInvoiceNumber(extraction.invoice_number)
    : null;
  const key =
    extraction.vendor_name && extraction.invoice_number
      ? dedupeKey(extraction.vendor_name, extraction.invoice_number)
      : null;

  const lines: ValidatedLine[] = extraction.line_items.map((line) => ({
    description: line.description,
    quantity: line.quantity,
    unitPrice: line.unit_price,
    amountCents: null,
    expenseCategory: line.expense_category,
  }));

  const base: ValidatedInvoice = {
    issues,
    vendorName: extraction.vendor_name,
    vendorEmail: extraction.vendor_email,
    invoiceNumber: extraction.invoice_number,
    vendorNormalized: vendorNormalized || null,
    invoiceNumberNormalized: invoiceNumberNormalized || null,
    dedupeKey: key,
    invoiceDate: null,
    dueDate: null,
    currency: extraction.currency,
    totalCents: null,
    subtotalCents: null,
    taxCents: null,
    shippingCents: null,
    confidence: extraction.confidence,
    poNumber: extraction.po_number,
    lines,
  };

  if (!extraction.is_invoice || NON_INVOICE.has(extraction.document_type)) {
    issues.push({
      code: "not_an_invoice",
      severity: "error",
      message: `Document is ${extraction.document_type} and is not posted as a bill`,
    });
    return base;
  }

  if (!extraction.vendor_name || !vendorNormalized) {
    issues.push({ code: "missing_vendor", severity: "error", message: "Vendor name is missing" });
  }
  if (!extraction.invoice_number || !invoiceNumberNormalized) {
    issues.push({ code: "missing_invoice_number", severity: "error", message: "Invoice number is missing" });
  }
  if (!extraction.currency) {
    issues.push({ code: "missing_currency", severity: "error", message: "Currency is missing" });
  } else if (extraction.currency !== settings.homeCurrency) {
    issues.push({
      code: "currency_mismatch",
      severity: "error",
      message: `Currency ${extraction.currency} is not ${settings.homeCurrency}`,
    });
  }
  if (extraction.confidence === null) {
    issues.push({ code: "confidence_missing", severity: "error", message: "Confidence was not returned" });
  }

  if (!extraction.invoice_date || !parseIsoDate(extraction.invoice_date)) {
    issues.push({ code: "invalid_date", severity: "error", message: "Invoice date must be YYYY-MM-DD" });
  } else {
    base.invoiceDate = extraction.invoice_date;
    const today = now.toISOString().slice(0, 10);
    if (daysBetween(extraction.invoice_date, today) > 1) {
      issues.push({ code: "date_in_future", severity: "warning", message: "Invoice date is in the future" });
    }
    if (daysBetween(today, extraction.invoice_date) > 365) {
      issues.push({ code: "date_too_old", severity: "warning", message: "Invoice date is more than a year old" });
    }
  }

  if (extraction.due_date === null && base.invoiceDate) {
    base.dueDate = addDays(base.invoiceDate, settings.paymentTermsDays);
    issues.push({
      code: "due_date_defaulted",
      severity: "info",
      message: `Due date set to Net ${settings.paymentTermsDays}`,
    });
  } else if (!extraction.due_date || !parseIsoDate(extraction.due_date)) {
    issues.push({ code: "invalid_due_date", severity: "error", message: "Due date must be YYYY-MM-DD" });
  } else {
    base.dueDate = extraction.due_date;
  }

  if (extraction.line_items.length === 0) {
    issues.push({ code: "missing_lines", severity: "error", message: "Invoice has no lines" });
  }

  let lineSum = 0;
  let lineSumKnown = extraction.line_items.length > 0;
  extraction.line_items.forEach((line, index) => {
    const validated = lines[index];
    if (!validated) return;
    const amount = money(line.amount, "invalid_line_amount", issues);
    validated.amountCents = amount;
    if (amount === null) {
      lineSumKnown = false;
      issues.push({
        code: "line_amount_missing",
        severity: "error",
        message: `Line ${index + 1} has no amount`,
      });
    } else {
      lineSum += amount;
    }
    if (line.quantity !== null && line.unit_price !== null && amount !== null) {
      try {
        const expected = decimalProductToCents(line.quantity, line.unit_price);
        if (!withinCent(expected, amount)) {
          issues.push({
            code: "line_amount_mismatch",
            severity: "error",
            message: `Line ${index + 1} prints ${line.amount} but quantity times unit price is ${expected} cents`,
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "line math failed";
        issues.push({ code: "line_amount_mismatch", severity: "error", message });
      }
    } else if (line.quantity === null || line.unit_price === null) {
      issues.push({
        code: "line_quantity_or_price_missing",
        severity: "warning",
        message: `Line ${index + 1} is missing quantity or unit price`,
      });
    }
    if (!line.expense_category) {
      issues.push({
        code: "category_missing",
        severity: "warning",
        message: `Line ${index + 1} has no expense category`,
      });
    } else if (!settings.categoryAccounts[line.expense_category]) {
      issues.push({
        code: "unknown_expense_category",
        severity: "warning",
        message: `Line ${index + 1} category ${line.expense_category} is not in the account map`,
      });
    }
  });

  base.subtotalCents = money(extraction.subtotal, "invalid_subtotal", issues);
  base.taxCents = extraction.tax === null ? 0 : money(extraction.tax, "invalid_tax", issues);
  base.shippingCents = extraction.shipping === null ? 0 : money(extraction.shipping, "invalid_shipping", issues);
  base.totalCents = money(extraction.total, "invalid_total", issues);

  if (extraction.subtotal === null) {
    issues.push({ code: "subtotal_missing", severity: "error", message: "Subtotal is not printed" });
  } else if (base.subtotalCents !== null && lineSumKnown && !withinCent(lineSum, base.subtotalCents)) {
    issues.push({
      code: "subtotal_mismatch",
      severity: "error",
      message: `Lines sum to ${lineSum} cents and the printed subtotal is ${base.subtotalCents} cents`,
    });
  }

  if (extraction.total === null) {
    issues.push({ code: "total_missing", severity: "error", message: "Total is not printed" });
  }

  if (
    base.subtotalCents !== null &&
    base.taxCents !== null &&
    base.shippingCents !== null &&
    base.totalCents !== null &&
    !withinCent(base.subtotalCents + base.taxCents + base.shippingCents, base.totalCents)
  ) {
    issues.push({
      code: "total_mismatch",
      severity: "error",
      message: "Subtotal plus tax plus shipping does not equal the printed total",
    });
  }

  if (extraction.document_type === "credit_note" || (base.totalCents !== null && base.totalCents < 0)) {
    issues.push({
      code: "credit_note_requires_manual_review",
      severity: "error",
      message: "Credit notes are not auto-posted",
    });
  } else if (base.totalCents !== null && base.totalCents <= 0) {
    issues.push({ code: "non_positive_total", severity: "error", message: "Total must be greater than zero" });
  }

  if (extraction.po_number) {
    issues.push({
      code: "po_not_matched",
      severity: "info",
      message: `PO ${extraction.po_number} is stored and not matched yet`,
    });
  }

  return base;
}
