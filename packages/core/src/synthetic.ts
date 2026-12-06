import { extractPdfTextLines } from "./pdf.js";
import { ExtractionError, parseExtraction, type Extraction } from "./schema.js";

export type ExtractInput = {
  bytes: Uint8Array;
  mediaType: string;
  filename: string;
};

export interface Extractor {
  readonly name: string;
  readonly model: string;
  extract(input: ExtractInput): Promise<Extraction>;
}

const KEYS = [
  "DOCUMENT_TYPE",
  "IS_INVOICE",
  "VENDOR",
  "VENDOR_EMAIL",
  "INVOICE_NUMBER",
  "INVOICE_DATE",
  "DUE_DATE",
  "CURRENCY",
  "PO_NUMBER",
  "CONFIDENCE",
  "SUBTOTAL",
  "TAX",
  "SHIPPING",
  "TOTAL",
  "NOTES",
] as const;

function emptyToNull(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/** Reads the text operators of a synthetic sample PDF. This is not a general PDF parser. */
export function createSyntheticExtractor(): Extractor {
  return {
    name: "synthetic",
    model: "synthetic-pdf-v1",
    async extract(input) {
      if (input.mediaType !== "application/pdf") {
        throw new ExtractionError("synthetic extractor only reads the sample PDFs", false);
      }
      const text = extractPdfTextLines(input.bytes);
      const fields = new Map<string, string>();
      const lineItems: {
        description: string | null;
        quantity: string | null;
        unit_price: string | null;
        amount: string | null;
        expense_category: string | null;
      }[] = [];
      for (const row of text) {
        if (row.startsWith("LINE:")) {
          const parts = row.slice("LINE:".length).split("|");
          lineItems.push({
            description: emptyToNull(parts[0]),
            quantity: emptyToNull(parts[1]),
            unit_price: emptyToNull(parts[2]),
            amount: emptyToNull(parts[3]),
            expense_category: emptyToNull(parts[4]),
          });
          continue;
        }
        const split = row.indexOf(":");
        if (split === -1) continue;
        const key = row.slice(0, split).trim();
        if ((KEYS as readonly string[]).includes(key)) {
          fields.set(key, row.slice(split + 1).trim());
        }
      }
      if (!fields.has("DOCUMENT_TYPE") || !fields.has("IS_INVOICE")) {
        throw new ExtractionError("sample PDF is missing document markers", false);
      }
      const confidenceText = fields.get("CONFIDENCE");
      const confidence = confidenceText ? Number(confidenceText) : null;
      if (confidenceText && !Number.isFinite(confidence)) {
        throw new ExtractionError("sample confidence is not a number", false);
      }
      return parseExtraction({
        is_invoice: fields.get("IS_INVOICE") === "true",
        document_type: fields.get("DOCUMENT_TYPE"),
        vendor_name: emptyToNull(fields.get("VENDOR")),
        vendor_email: emptyToNull(fields.get("VENDOR_EMAIL")),
        invoice_number: emptyToNull(fields.get("INVOICE_NUMBER")),
        invoice_date: emptyToNull(fields.get("INVOICE_DATE")),
        due_date: emptyToNull(fields.get("DUE_DATE")),
        currency: emptyToNull(fields.get("CURRENCY")),
        po_number: emptyToNull(fields.get("PO_NUMBER")),
        line_items: lineItems,
        subtotal: emptyToNull(fields.get("SUBTOTAL")),
        tax: emptyToNull(fields.get("TAX")),
        shipping: emptyToNull(fields.get("SHIPPING")),
        total: emptyToNull(fields.get("TOTAL")),
        confidence,
        notes: emptyToNull(fields.get("NOTES")),
        page_count: 1,
      });
    },
  };
}
