import { formatCents, type Issue } from "@apagent/core";
import type { InvoiceRecord, LineRecord } from "@apagent/ledger-sqlite";

const MATH_CODES = new Set([
  "line_amount_mismatch",
  "subtotal_mismatch",
  "total_mismatch",
  "invalid_line_amount",
  "invalid_subtotal",
  "invalid_tax",
  "invalid_shipping",
  "invalid_total",
]);

const TITLES: Record<string, string> = {
  pending_approval: "needs your OK",
  approved: "approved, ready to file",
  posted: "posted",
  rejected: "rejected",
  exception: "exception, not filed",
  duplicate: "duplicate, not filed",
  dead_letter: "posting failed",
};

export function formatGroupedCents(cents: number): string {
  const text = formatCents(cents);
  const negative = text.startsWith("-");
  const unsigned = negative ? text.slice(1) : text;
  const [whole, frac] = unsigned.split(".");
  const grouped = (whole ?? "0").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${grouped}.${frac ?? "00"}`;
}

function vendorPhrase(invoice: InvoiceRecord): string {
  const name = invoice.vendorName ?? "unknown";
  const match = invoice.vendorMatch;
  if (!match || match.band === "none") return `${name} (new vendor)`;
  const score = match.score.toFixed(2);
  if (match.band === "confirm") {
    return `${name} (did you mean ${match.vendor?.displayName ?? "another vendor"}, ${score})`;
  }
  return `${name} (matched, ${score})`;
}

function mathPhrase(issues: readonly Issue[]): string {
  if (issues.some((issue) => issue.code === "not_an_invoice")) return "not checked";
  if (issues.some((issue) => MATH_CODES.has(issue.code))) return "❌ does not match the printed numbers";
  return "✅ checked by code";
}

function whyPhrase(issues: readonly Issue[]): string {
  const relevant = issues.filter(
    (issue) => issue.severity === "error" || issue.severity === "warning" || issue.code === "auto_post_disabled",
  );
  if (relevant.length === 0) return "within policy";
  return relevant.map((issue) => issue.message).join("; ");
}

function duplicatePhrase(invoice: InvoiceRecord): string {
  const codes = new Set(invoice.issues.map((issue) => issue.code));
  const other = invoice.duplicateOf ?? "an earlier invoice";
  if (codes.has("file_hash_duplicate")) return `same file as ${other}`;
  if (codes.has("duplicate_invoice")) return `same vendor and number as ${other}`;
  if (codes.has("possible_duplicate")) return `possible duplicate of ${other}`;
  return "none";
}

function breakdown(invoice: InvoiceRecord): string {
  const subtotal = invoice.subtotalCents === null ? "unknown" : formatGroupedCents(invoice.subtotalCents);
  let text = subtotal;
  if (invoice.taxCents) text += ` + tax ${formatGroupedCents(invoice.taxCents)}`;
  if (invoice.shippingCents) text += ` + shipping ${formatGroupedCents(invoice.shippingCents)}`;
  return text;
}

function footer(invoice: InvoiceRecord): string {
  if (invoice.status === "pending_approval") {
    return "React ✅ to approve and file in QuickBooks sandbox, ❌ to reject, or reply `reject <reason>`.";
  }
  if (invoice.status === "duplicate") return "Nothing was filed. This matches an invoice already on the ledger.";
  if (invoice.status === "exception" || invoice.status === "dead_letter") {
    return "Nothing was filed. Fix the document and send it again, or leave it closed.";
  }
  if (invoice.status === "approved") return "Approved. apctl post files the bill and attaches the PDF.";
  if (invoice.status === "posted") {
    return invoice.billId ? `Posted: bill ${invoice.billId}, PDF attached.` : "Posted, PDF attached.";
  }
  if (invoice.status === "rejected") return "Rejected. Nothing was filed.";
  return "";
}

/** Slack markdown for one invoice. The connector has no buttons, so the decision is a reaction or a reply. */
export function renderSlackCard(invoice: InvoiceRecord, lines: readonly LineRecord[]): string {
  const total =
    invoice.totalCents === null || !invoice.currency
      ? "Total: unknown"
      : `Total: ${invoice.currency} ${formatGroupedCents(invoice.totalCents)}  = ${breakdown(invoice)}`;
  const renderedLines =
    lines.length === 0
      ? "none"
      : lines
          .map((line) => {
            const label = line.description ?? line.expenseCategory ?? "Line";
            return line.amountCents === null ? label : `${label} ${formatGroupedCents(line.amountCents)}`;
          })
          .join(" · ");
  const confidence = invoice.confidence === null ? "n/a" : invoice.confidence.toFixed(2);
  return [
    `🧾 ${invoice.id} · ${TITLES[invoice.status] ?? invoice.status}`,
    `Vendor: ${vendorPhrase(invoice)}   Invoice: ${invoice.invoiceNumber ?? "unknown"}   Date: ${invoice.invoiceDate ?? "unknown"}   Due: ${invoice.dueDate ?? "unknown"}`,
    `${total}   Math: ${mathPhrase(invoice.issues)}`,
    `Why you're seeing this: ${whyPhrase(invoice.issues)}`,
    `Lines: ${renderedLines}`,
    `Duplicate check: ${duplicatePhrase(invoice)} · Confidence: ${confidence} · Policy v${invoice.policyVersion ?? 0}`,
    "",
    footer(invoice),
  ].join("\n");
}
