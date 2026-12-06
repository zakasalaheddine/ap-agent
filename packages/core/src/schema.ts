import { z } from "zod";
import { numberToDecimalString } from "./money.js";

export const PROMPT_VERSION = "ap-extract-v1";

export const DOCUMENT_TYPES = [
  "invoice",
  "credit_note",
  "statement",
  "receipt",
  "quote",
  "other",
] as const;

export type DocumentType = (typeof DOCUMENT_TYPES)[number];

const decimalInput = z.union([z.string(), z.number()]).nullable().optional();

const LooseLineSchema = z.object({
  description: z.string().nullable().optional(),
  quantity: decimalInput,
  unit_price: decimalInput,
  amount: decimalInput,
  expense_category: z.string().nullable().optional(),
});

const LooseExtractionSchema = z.object({
  is_invoice: z.boolean(),
  document_type: z.enum(DOCUMENT_TYPES),
  vendor_name: z.string().nullable().optional(),
  vendor_email: z.string().nullable().optional(),
  invoice_number: z.string().nullable().optional(),
  invoice_date: z.string().nullable().optional(),
  due_date: z.string().nullable().optional(),
  currency: z.string().nullable().optional(),
  po_number: z.string().nullable().optional(),
  line_items: z.array(LooseLineSchema).optional().default([]),
  subtotal: decimalInput,
  tax: decimalInput,
  shipping: decimalInput,
  total: decimalInput,
  confidence: z.number().min(0).max(1).nullable().optional(),
  notes: z.string().nullable().optional(),
  page_count: z.number().int().nonnegative().nullable().optional(),
  field_confidence: z.record(z.number()).nullable().optional(),
});

export const LineSchema = z.object({
  description: z.string().nullable(),
  quantity: z.string().nullable(),
  unit_price: z.string().nullable(),
  amount: z.string().nullable(),
  expense_category: z.string().nullable(),
});

export const ExtractionSchema = z.object({
  is_invoice: z.boolean(),
  document_type: z.enum(DOCUMENT_TYPES),
  vendor_name: z.string().nullable(),
  vendor_email: z.string().nullable(),
  invoice_number: z.string().nullable(),
  invoice_date: z.string().nullable(),
  due_date: z.string().nullable(),
  currency: z.string().nullable(),
  po_number: z.string().nullable(),
  line_items: z.array(LineSchema),
  subtotal: z.string().nullable(),
  tax: z.string().nullable(),
  shipping: z.string().nullable(),
  total: z.string().nullable(),
  confidence: z.number().min(0).max(1).nullable(),
  notes: z.string().nullable(),
  page_count: z.number().int().nonnegative().nullable(),
  field_confidence: z.record(z.number()).nullable(),
});

export type Extraction = z.infer<typeof ExtractionSchema>;
export type ExtractionLine = z.infer<typeof LineSchema>;

export class ExtractionError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "ExtractionError";
  }
}

function blankToNull(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function decimalToString(value: string | number | null | undefined): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number") return numberToDecimalString(value);
  const cleaned = value.trim().replace(/[$,\s]/g, "");
  return cleaned.length === 0 ? null : cleaned;
}

export function parseExtraction(input: unknown): Extraction {
  const loose = LooseExtractionSchema.safeParse(input);
  if (!loose.success) {
    throw new ExtractionError("extraction did not match the schema", false);
  }
  const raw = loose.data;
  const normalized = {
    is_invoice: raw.is_invoice,
    document_type: raw.document_type,
    vendor_name: blankToNull(raw.vendor_name),
    vendor_email: blankToNull(raw.vendor_email),
    invoice_number: blankToNull(raw.invoice_number),
    invoice_date: blankToNull(raw.invoice_date),
    due_date: blankToNull(raw.due_date),
    currency: blankToNull(raw.currency)?.toUpperCase() ?? null,
    po_number: blankToNull(raw.po_number),
    line_items: raw.line_items.map((line) => ({
      description: blankToNull(line.description),
      quantity: decimalToString(line.quantity),
      unit_price: decimalToString(line.unit_price),
      amount: decimalToString(line.amount),
      expense_category: blankToNull(line.expense_category),
    })),
    subtotal: decimalToString(raw.subtotal),
    tax: decimalToString(raw.tax),
    shipping: decimalToString(raw.shipping),
    total: decimalToString(raw.total),
    confidence: raw.confidence ?? null,
    notes: blankToNull(raw.notes),
    page_count: raw.page_count ?? null,
    field_confidence: raw.field_confidence ?? null,
  };
  const strict = ExtractionSchema.safeParse(normalized);
  if (!strict.success) {
    throw new ExtractionError("extraction failed schema validation", false);
  }
  return strict.data;
}

/** JSON schema handed to Claude as a tool input_schema. Money fields are strings on purpose. */
export const extractionJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "is_invoice",
    "document_type",
    "vendor_name",
    "vendor_email",
    "invoice_number",
    "invoice_date",
    "due_date",
    "currency",
    "po_number",
    "line_items",
    "subtotal",
    "tax",
    "shipping",
    "total",
    "confidence",
    "notes",
    "page_count",
  ],
  properties: {
    is_invoice: { type: "boolean" },
    document_type: { type: "string", enum: [...DOCUMENT_TYPES] },
    vendor_name: { type: ["string", "null"] },
    vendor_email: { type: ["string", "null"] },
    invoice_number: { type: ["string", "null"] },
    invoice_date: { type: ["string", "null"], description: "YYYY-MM-DD as printed, or null" },
    due_date: { type: ["string", "null"], description: "YYYY-MM-DD as printed, or null" },
    currency: { type: ["string", "null"], description: "ISO 4217 as printed, or null" },
    po_number: { type: ["string", "null"] },
    line_items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["description", "quantity", "unit_price", "amount", "expense_category"],
        properties: {
          description: { type: ["string", "null"] },
          quantity: { type: ["string", "null"] },
          unit_price: { type: ["string", "null"] },
          amount: { type: ["string", "null"] },
          expense_category: { type: ["string", "null"] },
        },
      },
    },
    subtotal: { type: ["string", "null"] },
    tax: { type: ["string", "null"] },
    shipping: { type: ["string", "null"] },
    total: { type: ["string", "null"] },
    confidence: { type: ["number", "null"], minimum: 0, maximum: 1 },
    notes: { type: ["string", "null"] },
    page_count: { type: ["integer", "null"] },
  },
} as const;
