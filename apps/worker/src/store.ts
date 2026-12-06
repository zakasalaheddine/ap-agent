import type { ExistingInvoiceRef, ResolvedSettings, Settings, ValidatedLine, VendorAlias } from "@apagent/core";

export class DuplicateKeyError extends Error {
  constructor(readonly existingId: string) {
    super("duplicate invoice key");
    this.name = "DuplicateKeyError";
  }
}

export type InvoiceStatus =
  | "received"
  | "extracting"
  | "pending_approval"
  | "approved"
  | "posted"
  | "rejected"
  | "exception"
  | "duplicate"
  | "dead_letter";

export type InvoiceRow = {
  id: string;
  status: InvoiceStatus;
  workflowInstanceId: string | null;
  messageId: string | null;
  fileHash: string;
  r2Key: string | null;
  filename: string;
  contentType: string;
  source: string;
  submitter: string | null;
  executionMode: "inline" | "workflow";
  dedupeKey: string | null;
  vendorName: string | null;
  vendorNormalized: string | null;
  invoiceNumber: string | null;
  invoiceNumberNormalized: string | null;
  invoiceDate: string | null;
  dueDate: string | null;
  currency: string | null;
  totalCents: number | null;
  confidence: number | null;
  route: string | null;
  reasonsJson: string | null;
  policyVersion: number | null;
  billId: string | null;
  accountingVendorId: string | null;
  approvedBy: string | null;
  duplicateOf: string | null;
  poNumber: string | null;
  createdAt: string;
  updatedAt: string;
};

export type InvoicePatch = Partial<Omit<InvoiceRow, "id" | "createdAt" | "fileHash" | "filename" | "contentType" | "source">>;

export type ExtractionRow = {
  model: string;
  promptVersion: string;
  rawJson: string;
  createdAt: string;
};

export type EventRow = {
  id: string;
  invoiceId: string | null;
  actor: string;
  action: string;
  payloadHash: string;
  payloadJson: string;
  createdAt: string;
};

export type DeadLetterRow = {
  id: string;
  invoiceId: string | null;
  step: string;
  error: string;
  attempts: number;
  payloadJson: string | null;
  createdAt: string;
  replayedAt: string | null;
};

export type InsertReceived = {
  id: string;
  fileHash: string;
  r2Key: string;
  filename: string;
  contentType: string;
  source: string;
  submitter: string | null;
  messageId: string | null;
  executionMode: "inline" | "workflow";
  now: string;
};

export type InsertResult =
  | { kind: "created"; invoice: InvoiceRow }
  | { kind: "replay"; invoice: InvoiceRow }
  | { kind: "duplicate"; invoice: InvoiceRow; duplicateOf: InvoiceRow };

export type LocalVendor = { id: string; displayName: string; email: string | null };

export interface InvoiceStore {
  ensureDefaults(settings: Settings, options?: { vendors?: readonly LocalVendor[] }): Promise<ResolvedSettings>;
  insertReceived(input: InsertReceived): Promise<InsertResult>;
  getInvoice(id: string): Promise<InvoiceRow | null>;
  listInvoices(): Promise<InvoiceRow[]>;
  listExisting(): Promise<ExistingInvoiceRef[]>;
  updateInvoice(id: string, patch: InvoicePatch, now: string): Promise<InvoiceRow>;
  saveExtraction(input: { invoiceId: string; model: string; promptVersion: string; rawJson: string; now: string }): Promise<void>;
  getExtraction(invoiceId: string): Promise<ExtractionRow | null>;
  saveLines(invoiceId: string, lines: readonly ValidatedLine[]): Promise<void>;
  listLines(invoiceId: string): Promise<ValidatedLine[]>;
  appendEvent(input: {
    invoiceId: string | null;
    actor: string;
    action: string;
    payloadJson: string;
    payloadHash: string;
    now: string;
  }): Promise<void>;
  listEvents(invoiceId: string): Promise<EventRow[]>;
  appendApproval(input: {
    invoiceId: string;
    decision: string;
    actor: string;
    reason: string | null;
    now: string;
  }): Promise<void>;
  addAlias(aliasNormalized: string, vendorId: string, now: string): Promise<void>;
  listAliases(): Promise<VendorAlias[]>;
  upsertVendor(input: { id: string; displayName: string; email: string | null; source: string; now: string }): Promise<void>;
  insertDeadLetter(input: {
    invoiceId: string | null;
    step: string;
    error: string;
    attempts: number;
    payloadJson: string | null;
    now: string;
  }): Promise<DeadLetterRow>;
  listDeadLetters(): Promise<DeadLetterRow[]>;
  getDeadLetter(id: string): Promise<DeadLetterRow | null>;
  markDeadLetterReplayed(id: string, now: string): Promise<void>;
  getOauth(provider: string): Promise<{ refreshToken: string; accessToken: string | null; accessExpiresAt: string | null } | null>;
  saveOauth(input: {
    provider: string;
    refreshToken: string;
    accessToken: string | null;
    accessExpiresAt: string | null;
    now: string;
  }): Promise<void>;
}

export function toExisting(row: InvoiceRow): ExistingInvoiceRef {
  return {
    id: row.id,
    status: row.status,
    fileHash: row.fileHash,
    dedupeKey: row.dedupeKey,
    vendorNormalized: row.vendorNormalized,
    invoiceNumberNormalized: row.invoiceNumberNormalized,
    totalCents: row.totalCents,
    invoiceDate: row.invoiceDate,
  };
}
