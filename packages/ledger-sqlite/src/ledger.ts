import {
  BLOCKING_STATUSES,
  canonicalJson,
  sha256Hex,
  type ExistingInvoiceRef,
  type Issue,
  type VendorAlias,
  type VendorCandidate,
  type VendorMatch,
} from "@apagent/core";
import { chmodSync, mkdirSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { all, asNumber, asText, get, nextCounter, openDatabase, requiredText, run, transaction, type SqlRow } from "./db.js";
import { LedgerError } from "./errors.js";
import { headHash, insertEvent, listEvents, verifyEvents, type ChainVerification, type EventRecord } from "./events.js";
import { migrate } from "./migrate.js";

const BLOCKING = new Set<string>(BLOCKING_STATUSES);

export const INVOICE_STATUSES = [
  "pending_approval",
  "approved",
  "posted",
  "rejected",
  "exception",
  "duplicate",
  "dead_letter",
] as const;

export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export type LineRecord = {
  description: string | null;
  quantity: string | null;
  unitPrice: string | null;
  amountCents: number | null;
  expenseCategory: string | null;
};

export type InvoiceRecord = {
  id: string;
  status: InvoiceStatus;
  fileHash: string;
  filePath: string | null;
  filename: string;
  contentType: string;
  source: string;
  submitter: string | null;
  dedupeKey: string | null;
  vendorName: string | null;
  vendorNormalized: string | null;
  vendorEmail: string | null;
  invoiceNumber: string | null;
  invoiceNumberNormalized: string | null;
  invoiceDate: string | null;
  dueDate: string | null;
  currency: string | null;
  totalCents: number | null;
  subtotalCents: number | null;
  taxCents: number | null;
  shippingCents: number | null;
  confidence: number | null;
  route: string | null;
  issues: Issue[];
  policyVersion: number | null;
  promptVersion: string | null;
  billId: string | null;
  docNumber: string | null;
  requestId: string | null;
  accountingVendorId: string | null;
  approvedBy: string | null;
  duplicateOf: string | null;
  poNumber: string | null;
  slackChannel: string | null;
  slackTs: string | null;
  extractionJson: string | null;
  vendorMatch: VendorMatch | null;
  createdAt: string;
  updatedAt: string;
};

export type ApprovalRecord = {
  id: string;
  invoiceId: string;
  decision: string;
  actor: string;
  reason: string | null;
  createdAt: string;
};

export type DeadLetterRecord = {
  id: string;
  invoiceId: string | null;
  step: string;
  error: string;
  attempts: number;
  createdAt: string;
};

export type NewInvoice = {
  now: string;
  fileHash: string;
  filePath: string | null;
  filename: string;
  contentType: string;
  source: string;
  submitter: string | null;
  extractionJson: string | null;
  vendorName: string | null;
  vendorNormalized: string | null;
  vendorEmail: string | null;
  invoiceNumber: string | null;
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
  route: string;
  status: InvoiceStatus;
  issues: Issue[];
  policyVersion: number;
  promptVersion: string;
  vendorMatch: VendorMatch | null;
  duplicateOf: string | null;
  lines: readonly LineRecord[];
};

export type Ledger = {
  readonly home: string;
  readonly db: DatabaseSync;
  close(): void;
};

export function openLedger(home: string, now = new Date().toISOString()): Ledger {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  mkdirSync(join(home, "files"), { recursive: true, mode: 0o700 });
  const db = openDatabase(join(home, "ledger.sqlite"));
  migrate(db, now);
  return {
    home,
    db,
    close() {
      db.close();
    },
  };
}

function parseIssues(value: string): Issue[] {
  const parsed = JSON.parse(value) as unknown;
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is Issue => {
    if (!item || typeof item !== "object") return false;
    const record = item as Record<string, unknown>;
    return typeof record.code === "string" && typeof record.message === "string";
  });
}

function parseVendorMatch(value: string | null): VendorMatch | null {
  if (!value) return null;
  const parsed = JSON.parse(value) as VendorMatch;
  if (!parsed || typeof parsed !== "object" || typeof parsed.band !== "string") return null;
  return parsed;
}

function mapInvoice(row: SqlRow): InvoiceRecord {
  const status = requiredText(row, "status");
  if (!INVOICE_STATUSES.includes(status as InvoiceStatus)) {
    throw new LedgerError("corrupt_row", `unknown invoice status ${status}`);
  }
  return {
    id: requiredText(row, "id"),
    status: status as InvoiceStatus,
    fileHash: requiredText(row, "file_hash"),
    filePath: asText(row.file_path),
    filename: requiredText(row, "filename"),
    contentType: requiredText(row, "content_type"),
    source: requiredText(row, "source"),
    submitter: asText(row.submitter),
    dedupeKey: asText(row.dedupe_key),
    vendorName: asText(row.vendor_name),
    vendorNormalized: asText(row.vendor_normalized),
    vendorEmail: asText(row.vendor_email),
    invoiceNumber: asText(row.invoice_number),
    invoiceNumberNormalized: asText(row.invoice_number_normalized),
    invoiceDate: asText(row.invoice_date),
    dueDate: asText(row.due_date),
    currency: asText(row.currency),
    totalCents: asNumber(row.total_cents),
    subtotalCents: asNumber(row.subtotal_cents),
    taxCents: asNumber(row.tax_cents),
    shippingCents: asNumber(row.shipping_cents),
    confidence: asNumber(row.confidence),
    route: asText(row.route),
    issues: parseIssues(requiredText(row, "reasons_json")),
    policyVersion: asNumber(row.policy_version),
    promptVersion: asText(row.prompt_version),
    billId: asText(row.bill_id),
    docNumber: asText(row.doc_number),
    requestId: asText(row.request_id),
    accountingVendorId: asText(row.accounting_vendor_id),
    approvedBy: asText(row.approved_by),
    duplicateOf: asText(row.duplicate_of),
    poNumber: asText(row.po_number),
    slackChannel: asText(row.slack_channel),
    slackTs: asText(row.slack_ts),
    extractionJson: asText(row.extraction_json),
    vendorMatch: parseVendorMatch(asText(row.vendor_match_json)),
    createdAt: requiredText(row, "created_at"),
    updatedAt: requiredText(row, "updated_at"),
  };
}

const INVOICE_COLUMNS = `id, status, file_hash, file_path, filename, content_type, source, submitter,
  dedupe_key, vendor_name, vendor_normalized, vendor_email, invoice_number, invoice_number_normalized,
  invoice_date, due_date, currency, total_cents, subtotal_cents, tax_cents, shipping_cents, confidence,
  route, reasons_json, policy_version, prompt_version, bill_id, doc_number, request_id, accounting_vendor_id,
  approved_by, duplicate_of, po_number, slack_channel, slack_ts, extraction_json, vendor_match_json,
  created_at, updated_at`;

export function getInvoice(db: DatabaseSync, id: string): InvoiceRecord | null {
  const row = get(db, `SELECT ${INVOICE_COLUMNS} FROM invoices WHERE id = ?`, [id]);
  return row ? mapInvoice(row) : null;
}

export function listInvoices(db: DatabaseSync): InvoiceRecord[] {
  return all(db, `SELECT ${INVOICE_COLUMNS} FROM invoices ORDER BY created_at ASC, id ASC`).map(mapInvoice);
}

export function listExisting(db: DatabaseSync): ExistingInvoiceRef[] {
  return listInvoices(db).map((invoice) => ({
    id: invoice.id,
    status: invoice.status,
    fileHash: invoice.fileHash,
    dedupeKey: invoice.dedupeKey,
    vendorNormalized: invoice.vendorNormalized,
    invoiceNumberNormalized: invoice.invoiceNumberNormalized,
    totalCents: invoice.totalCents,
    invoiceDate: invoice.invoiceDate,
  }));
}

export function listLines(db: DatabaseSync, invoiceId: string): LineRecord[] {
  return all(db, "SELECT * FROM lines WHERE invoice_id = ? ORDER BY line_index ASC", [invoiceId]).map((row) => ({
    description: asText(row.description),
    quantity: asText(row.quantity),
    unitPrice: asText(row.unit_price),
    amountCents: asNumber(row.amount_cents),
    expenseCategory: asText(row.expense_category),
  }));
}

export function listApprovals(db: DatabaseSync, invoiceId: string): ApprovalRecord[] {
  return all(db, "SELECT * FROM approvals WHERE invoice_id = ? ORDER BY created_at ASC, id ASC", [invoiceId]).map(
    (row) => ({
      id: requiredText(row, "id"),
      invoiceId: requiredText(row, "invoice_id"),
      decision: requiredText(row, "decision"),
      actor: requiredText(row, "actor"),
      reason: asText(row.reason),
      createdAt: requiredText(row, "created_at"),
    }),
  );
}

export function listDeadLetters(db: DatabaseSync, invoiceId?: string): DeadLetterRecord[] {
  const rows = invoiceId
    ? all(db, "SELECT * FROM dead_letters WHERE invoice_id = ? ORDER BY created_at ASC", [invoiceId])
    : all(db, "SELECT * FROM dead_letters ORDER BY created_at ASC");
  return rows.map((row) => ({
    id: requiredText(row, "id"),
    invoiceId: asText(row.invoice_id),
    step: requiredText(row, "step"),
    error: requiredText(row, "error"),
    attempts: asNumber(row.attempts) ?? 0,
    createdAt: requiredText(row, "created_at"),
  }));
}

function mustInvoice(db: DatabaseSync, id: string): InvoiceRecord {
  const invoice = getInvoice(db, id);
  if (!invoice) throw new LedgerError("not_found", `invoice ${id} was not found`);
  return invoice;
}

function fileHolder(db: DatabaseSync, fileHash: string): string | null {
  const row = get(db, "SELECT id FROM invoices WHERE file_hash = ? AND status != 'duplicate' LIMIT 1", [fileHash]);
  return row ? requiredText(row, "id") : null;
}

function keyHolder(db: DatabaseSync, dedupeKey: string | null): string | null {
  if (!dedupeKey) return null;
  const rows = all(db, "SELECT id, status FROM invoices WHERE dedupe_key = ?", [dedupeKey]);
  for (const row of rows) {
    if (BLOCKING.has(requiredText(row, "status"))) return requiredText(row, "id");
  }
  return null;
}

export async function saveInvoice(db: DatabaseSync, input: NewInvoice): Promise<InvoiceRecord> {
  return transaction(db, async () => {
    let status = input.status;
    let route = input.route;
    let duplicateOf = input.duplicateOf;
    const issues = [...input.issues];
    const fileHit = fileHolder(db, input.fileHash);
    const keyHit = fileHit ? null : keyHolder(db, input.dedupeKey);
    const hit = fileHit ?? keyHit;
    if (hit && status !== "duplicate") {
      status = "duplicate";
      route = "exception";
      duplicateOf = hit;
      const code = fileHit ? "file_hash_duplicate" : "duplicate_invoice";
      if (!issues.some((issue) => issue.code === code)) {
        issues.push({
          code,
          severity: "error",
          message: fileHit ? `Same file as invoice ${fileHit}` : `Vendor and invoice number match ${keyHit}`,
        });
      }
    }
    const id = `AP-${String(nextCounter(db, "invoice")).padStart(4, "0")}`;
    const approvedBy = status === "approved" ? "policy" : null;
    run(
      db,
      `INSERT INTO invoices(
        id, status, file_hash, file_path, filename, content_type, source, submitter,
        dedupe_key, vendor_name, vendor_normalized, vendor_email, invoice_number, invoice_number_normalized,
        invoice_date, due_date, currency, total_cents, subtotal_cents, tax_cents, shipping_cents, confidence,
        route, reasons_json, policy_version, prompt_version, bill_id, doc_number, request_id, accounting_vendor_id,
        approved_by, duplicate_of, po_number, slack_channel, slack_ts, extraction_json, vendor_match_json,
        created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?
      )`,
      [
        id,
        status,
        input.fileHash,
        input.filePath,
        input.filename,
        input.contentType,
        input.source,
        input.submitter,
        input.dedupeKey,
        input.vendorName,
        input.vendorNormalized,
        input.vendorEmail,
        input.invoiceNumber,
        input.invoiceNumberNormalized,
        input.invoiceDate,
        input.dueDate,
        input.currency,
        input.totalCents,
        input.subtotalCents,
        input.taxCents,
        input.shippingCents,
        input.confidence,
        route,
        JSON.stringify(issues),
        input.policyVersion,
        input.promptVersion,
        null,
        null,
        null,
        null,
        approvedBy,
        duplicateOf,
        input.poNumber,
        null,
        null,
        input.extractionJson,
        input.vendorMatch ? JSON.stringify(input.vendorMatch) : null,
        input.now,
        input.now,
      ],
    );
    input.lines.forEach((line, index) => {
      run(
        db,
        `INSERT INTO lines(invoice_id, line_index, description, quantity, unit_price, amount_cents, expense_category)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [id, index, line.description, line.quantity, line.unitPrice, line.amountCents, line.expenseCategory],
      );
    });
    await insertEvent(db, {
      invoiceId: id,
      actor: "apctl",
      action: "routed",
      payload: {
        status,
        route,
        duplicateOf,
        issues,
        fileHash: input.fileHash,
        totalCents: input.totalCents,
        vendorName: input.vendorName,
        invoiceNumber: input.invoiceNumber,
      },
      policyVersion: input.policyVersion,
      promptVersion: input.promptVersion,
      now: input.now,
    });
    return mustInvoice(db, id);
  });
}

export async function applyDecision(
  db: DatabaseSync,
  input: {
    id: string;
    action: "approve" | "reject";
    actor: string;
    reason: string | null;
    now: string;
  },
): Promise<InvoiceRecord> {
  return transaction(db, async () => {
    const invoice = mustInvoice(db, input.id);
    if (invoice.status !== "pending_approval") {
      throw new LedgerError(
        "invalid_transition",
        `cannot ${input.action} an invoice in status ${invoice.status}`,
      );
    }
    const status: InvoiceStatus = input.action === "approve" ? "approved" : "rejected";
    run(
      db,
      "UPDATE invoices SET status = ?, approved_by = ?, updated_at = ? WHERE id = ?",
      [status, input.action === "approve" ? input.actor : invoice.approvedBy, input.now, invoice.id],
    );
    run(
      db,
      "INSERT INTO approvals(id, invoice_id, decision, actor, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      [crypto.randomUUID(), invoice.id, status, input.actor, input.reason, input.now],
    );
    await insertEvent(db, {
      invoiceId: invoice.id,
      actor: input.actor,
      action: input.action,
      payload: { status, reason: input.reason },
      policyVersion: invoice.policyVersion,
      promptVersion: invoice.promptVersion,
      now: input.now,
    });
    return mustInvoice(db, invoice.id);
  });
}

export async function markPosted(
  db: DatabaseSync,
  input: {
    id: string;
    billId: string;
    docNumber: string | null;
    requestId: string;
    vendorId: string;
    attachmentId: string | null;
    now: string;
    actor: string;
  },
): Promise<InvoiceRecord> {
  return transaction(db, async () => {
    const invoice = mustInvoice(db, input.id);
    if (invoice.status === "posted") return invoice;
    if (invoice.status !== "approved" && invoice.status !== "dead_letter") {
      throw new LedgerError("invalid_transition", `cannot post an invoice in status ${invoice.status}`);
    }
    run(
      db,
      `UPDATE invoices
       SET status = 'posted', bill_id = ?, doc_number = ?, request_id = ?, accounting_vendor_id = ?, updated_at = ?
       WHERE id = ?`,
      [input.billId, input.docNumber, input.requestId, input.vendorId, input.now, invoice.id],
    );
    await insertEvent(db, {
      invoiceId: invoice.id,
      actor: input.actor,
      action: "posted",
      payload: {
        billId: input.billId,
        docNumber: input.docNumber,
        requestId: input.requestId,
        vendorId: input.vendorId,
        attachmentId: input.attachmentId,
      },
      policyVersion: invoice.policyVersion,
      promptVersion: invoice.promptVersion,
      now: input.now,
    });
    return mustInvoice(db, invoice.id);
  });
}

export async function markPostFailed(
  db: DatabaseSync,
  input: {
    id: string;
    retryable: boolean;
    code: string;
    message: string;
    attempts: number;
    billId: string | null;
    vendorId: string | null;
    requestId: string | null;
    now: string;
  },
): Promise<InvoiceRecord> {
  return transaction(db, async () => {
    const invoice = mustInvoice(db, input.id);
    if (invoice.status !== "approved" && invoice.status !== "dead_letter") {
      throw new LedgerError("invalid_transition", `cannot fail a post from status ${invoice.status}`);
    }
    const status: InvoiceStatus = input.retryable ? "dead_letter" : "exception";
    run(
      db,
      `UPDATE invoices
       SET status = ?, route = 'exception', bill_id = COALESCE(?, bill_id),
           accounting_vendor_id = COALESCE(?, accounting_vendor_id),
           request_id = COALESCE(?, request_id), updated_at = ?
       WHERE id = ?`,
      [status, input.billId, input.vendorId, input.requestId, input.now, invoice.id],
    );
    if (input.retryable) {
      run(
        db,
        "INSERT INTO dead_letters(id, invoice_id, step, error, attempts, created_at) VALUES (?, ?, 'post', ?, ?, ?)",
        [crypto.randomUUID(), invoice.id, input.message, input.attempts, input.now],
      );
    }
    await insertEvent(db, {
      invoiceId: invoice.id,
      actor: "apctl",
      action: input.retryable ? "post_failed" : "post_rejected",
      payload: { code: input.code, message: input.message, attempts: input.attempts, status },
      policyVersion: invoice.policyVersion,
      promptVersion: invoice.promptVersion,
      now: input.now,
    });
    return mustInvoice(db, invoice.id);
  });
}

export async function recordSlack(
  db: DatabaseSync,
  input: { id: string; channel: string; ts: string; now: string },
): Promise<InvoiceRecord> {
  return transaction(db, async () => {
    const invoice = mustInvoice(db, input.id);
    run(db, "UPDATE invoices SET slack_channel = ?, slack_ts = ?, updated_at = ? WHERE id = ?", [
      input.channel,
      input.ts,
      input.now,
      invoice.id,
    ]);
    await insertEvent(db, {
      invoiceId: invoice.id,
      actor: "apctl",
      action: "slack_posted",
      payload: { channel: input.channel, ts: input.ts },
      policyVersion: invoice.policyVersion,
      promptVersion: invoice.promptVersion,
      now: input.now,
    });
    return mustInvoice(db, invoice.id);
  });
}

export async function rememberRequestId(db: DatabaseSync, id: string, requestId: string, now: string): Promise<void> {
  const invoice = mustInvoice(db, id);
  if (invoice.requestId && invoice.requestId !== requestId) return;
  run(db, "UPDATE invoices SET request_id = ?, updated_at = ? WHERE id = ? AND request_id IS NULL", [
    requestId,
    now,
    id,
  ]);
}

export function listVendors(db: DatabaseSync): VendorCandidate[] {
  return all(db, "SELECT id, display_name, email FROM vendors ORDER BY display_name ASC").map((row) => ({
    id: requiredText(row, "id"),
    displayName: requiredText(row, "display_name"),
    email: asText(row.email),
  }));
}

export function listAliases(db: DatabaseSync): VendorAlias[] {
  return all(db, "SELECT alias_normalized, vendor_id FROM vendor_aliases ORDER BY alias_normalized ASC").map((row) => ({
    aliasNormalized: requiredText(row, "alias_normalized"),
    vendorId: requiredText(row, "vendor_id"),
  }));
}

export function upsertVendor(
  db: DatabaseSync,
  input: { id: string; displayName: string; normalizedName: string; email: string | null; source: string; now: string },
): void {
  const existing = get(db, "SELECT id FROM vendors WHERE id = ?", [input.id]);
  if (existing) {
    run(db, "UPDATE vendors SET display_name = ?, normalized_name = ?, email = ?, source = ? WHERE id = ?", [
      input.displayName,
      input.normalizedName,
      input.email,
      input.source,
      input.id,
    ]);
    return;
  }
  run(
    db,
    "INSERT INTO vendors(id, display_name, normalized_name, email, source, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    [input.id, input.displayName, input.normalizedName, input.email, input.source, input.now],
  );
}

export function addAlias(db: DatabaseSync, aliasNormalized: string, vendorId: string, now: string): void {
  if (!aliasNormalized) return;
  run(
    db,
    "INSERT INTO vendor_aliases(alias_normalized, vendor_id, created_at) VALUES (?, ?, ?) ON CONFLICT(alias_normalized) DO NOTHING",
    [aliasNormalized, vendorId, now],
  );
}

export async function recordSettings(db: DatabaseSync, raw: unknown, now: string): Promise<number> {
  if (raw === null) return 0;
  const json = canonicalJson(raw);
  const contentHash = await sha256Hex(json);
  return transaction(db, async () => {
    const latest = get(db, "SELECT version, content_hash FROM settings_versions ORDER BY version DESC LIMIT 1");
    if (latest && asText(latest.content_hash) === contentHash) {
      return asNumber(latest.version) ?? 0;
    }
    const version = (latest ? (asNumber(latest.version) ?? 0) : 0) + 1;
    run(db, "INSERT INTO settings_versions(version, json, content_hash, created_at) VALUES (?, ?, ?, ?)", [
      version,
      json,
      contentHash,
      now,
    ]);
    await insertEvent(db, {
      invoiceId: null,
      actor: "apctl",
      action: "settings_saved",
      payload: { version, contentHash },
      policyVersion: version,
      promptVersion: null,
      now,
    });
    return version;
  });
}

export function latestSettingsVersion(db: DatabaseSync): number {
  const row = get(db, "SELECT version FROM settings_versions ORDER BY version DESC LIMIT 1");
  return row ? (asNumber(row.version) ?? 0) : 0;
}

export async function verifyLedger(db: DatabaseSync): Promise<ChainVerification> {
  return verifyEvents(listEvents(db));
}

export function auditHead(db: DatabaseSync): { headHash: string; events: number } {
  const count = asNumber(get(db, "SELECT COUNT(*) AS n FROM events")?.n) ?? 0;
  return { headHash: headHash(db), events: count };
}

export { listEvents, type EventRecord };
