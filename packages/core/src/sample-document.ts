import { buildTextPdf } from "./pdf.js";

export type SampleLine = {
  description: string;
  quantity: string;
  unitPrice: string;
  amount: string;
  category: string;
};

/** Fields for one generated document. Callers supply the values; this module stores none. */
export type SampleDocument = {
  documentType: string;
  isInvoice: boolean;
  vendor: string;
  email?: string;
  number: string;
  invoiceDate: string;
  dueDate?: string;
  currency: string;
  po?: string;
  confidence: string;
  lines: SampleLine[];
  subtotal: string;
  tax: string;
  shipping: string;
  total: string;
  notes?: string;
};

export function sampleDocumentLines(document: SampleDocument): string[] {
  const rows = [
    `DOCUMENT_TYPE: ${document.documentType}`,
    `IS_INVOICE: ${document.isInvoice ? "true" : "false"}`,
    `VENDOR: ${document.vendor}`,
    `VENDOR_EMAIL: ${document.email ?? ""}`,
    `INVOICE_NUMBER: ${document.number}`,
    `INVOICE_DATE: ${document.invoiceDate}`,
    `DUE_DATE: ${document.dueDate ?? ""}`,
    `CURRENCY: ${document.currency}`,
    `PO_NUMBER: ${document.po ?? ""}`,
    `CONFIDENCE: ${document.confidence}`,
  ];
  for (const line of document.lines) {
    rows.push(`LINE: ${line.description}|${line.quantity}|${line.unitPrice}|${line.amount}|${line.category}`);
  }
  rows.push(
    `SUBTOTAL: ${document.subtotal}`,
    `TAX: ${document.tax}`,
    `SHIPPING: ${document.shipping}`,
    `TOTAL: ${document.total}`,
    `NOTES: ${document.notes ?? ""}`,
  );
  return rows;
}

export function sampleDocumentPdf(document: SampleDocument): { filename: string; bytes: Uint8Array } {
  return { filename: "document.pdf", bytes: buildTextPdf(sampleDocumentLines(document)) };
}
