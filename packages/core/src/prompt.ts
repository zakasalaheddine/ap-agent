import { EXPENSE_CATEGORIES } from "./settings.js";
import { PROMPT_VERSION } from "./schema.js";

export function buildExtractionPrompt(): string {
  const categories = EXPENSE_CATEGORIES.join(", ");
  return [
    `You extract one accounts-payable document into the record_extraction tool. Prompt version ${PROMPT_VERSION}.`,
    "Copy numbers exactly as printed. Never recompute, rebalance, or correct arithmetic.",
    "Use null for any field that is not printed. Do not guess a vendor, a date, a currency, or a total.",
    "Money fields are decimal strings with a dot, not JSON numbers. Keep the printed scale (45.00 stays \"45.00\").",
    "Dates are YYYY-MM-DD. Currency is the printed ISO code.",
    "Set is_invoice to false for receipts, quotes, statements, purchase orders, and anything that is not a supplier invoice.",
    "Set document_type to invoice, credit_note, statement, receipt, quote, or other.",
    "A credit note is document_type credit_note even when it looks like an invoice.",
    `expense_category must be one of: ${categories}. Use null when the line does not say.`,
    "confidence is your overall confidence from 0 to 1 that the extraction matches the page. Do not inflate it to force a post.",
    "One document only. Ignore letterhead slogans that are not the supplier name.",
  ].join("\n");
}
