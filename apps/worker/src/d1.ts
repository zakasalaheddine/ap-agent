import {
  BLOCKING_STATUSES,
  normalizeVendorName,
  resolveSettings,
  sha256Hex,
  type AccountingProvider,
  type Settings,
  type ValidatedLine,
  type VendorAlias,
} from "@apagent/core";
import { ProviderHttpError } from "@apagent/core";
import {
  DuplicateKeyError,
  type DeadLetterRow,
  type ExtractionRow,
  type InsertReceived,
  type InsertResult,
  type InvoicePatch,
  type InvoiceRow,
  type InvoiceStatus,
  type InvoiceStore,
} from "./store.js";

const BLOCKING = new Set<string>(BLOCKING_STATUSES);

type SqlStatement = {
  bind(...values: unknown[]): SqlStatement;
  run(): Promise<unknown>;
  all<T>(): Promise<{ results: T[] }>;
  first<T>(): Promise<T | null>;
};

export type SqlDatabase = {
  prepare(query: string): SqlStatement;
};

type InvoiceSql = {
  id: string;
  status: string;
  workflow_instance_id: string | null;
  message_id: string | null;
  file_hash: string;
  r2_key: string | null;
  filename: string;
  content_type: string;
  source: string;
  submitter: string | null;
  execution_mode: string;
  dedupe_key: string | null;
  vendor_name: string | null;
  vendor_normalized: string | null;
  invoice_number: string | null;
  invoice_number_normalized: string | null;
  invoice_date: string | null;
  due_date: string | null;
  currency: string | null;
  total_cents: number | null;
  confidence: number | null;
  route: string | null;
  reasons_json: string | null;
  policy_version: number | null;
  bill_id: string | null;
  accounting_vendor_id: string | null;
  approved_by: string | null;
  duplicate_of: string | null;
  po_number: string | null;
  created_at: string;
  updated_at: string;
};

const PATCH_COLUMNS: Record<keyof InvoicePatch, string> = {
  status: "status",
  workflowInstanceId: "workflow_instance_id",
  messageId: "message_id",
  r2Key: "r2_key",
  submitter: "submitter",
  executionMode: "execution_mode",
  dedupeKey: "dedupe_key",
  vendorName: "vendor_name",
  vendorNormalized: "vendor_normalized",
  invoiceNumber: "invoice_number",
  invoiceNumberNormalized: "invoice_number_normalized",
  invoiceDate: "invoice_date",
  dueDate: "due_date",
  currency: "currency",
  totalCents: "total_cents",
  confidence: "confidence",
  route: "route",
  reasonsJson: "reasons_json",
  policyVersion: "policy_version",
  billId: "bill_id",
  accountingVendorId: "accounting_vendor_id",
  approvedBy: "approved_by",
  duplicateOf: "duplicate_of",
  poNumber: "po_number",
  updatedAt: "updated_at",
};

function mapInvoice(row: InvoiceSql): InvoiceRow {
  return {
    id: row.id,
    status: row.status as InvoiceStatus,
    workflowInstanceId: row.workflow_instance_id,
    messageId: row.message_id,
    fileHash: row.file_hash,
    r2Key: row.r2_key,
    filename: row.filename,
    contentType: row.content_type,
    source: row.source,
    submitter: row.submitter,
    executionMode: row.execution_mode === "workflow" ? "workflow" : "inline",
    dedupeKey: row.dedupe_key,
    vendorName: row.vendor_name,
    vendorNormalized: row.vendor_normalized,
    invoiceNumber: row.invoice_number,
    invoiceNumberNormalized: row.invoice_number_normalized,
    invoiceDate: row.invoice_date,
    dueDate: row.due_date,
    currency: row.currency,
    totalCents: row.total_cents,
    confidence: row.confidence,
    route: row.route,
    reasonsJson: row.reasons_json,
    policyVersion: row.policy_version,
    billId: row.bill_id,
    accountingVendorId: row.accounting_vendor_id,
    approvedBy: row.approved_by,
    duplicateOf: row.duplicate_of,
    poNumber: row.po_number,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function getById(db: SqlDatabase, id: string): Promise<InvoiceRow | null> {
  const row = await db.prepare("SELECT * FROM invoices WHERE id = ?").bind(id).first<InvoiceSql>();
  return row ? mapInvoice(row) : null;
}

export function createD1Store(db: SqlDatabase): InvoiceStore {
  return {
    async ensureDefaults(settings, options) {
      const latest = await db
        .prepare("SELECT version, json FROM settings ORDER BY version DESC LIMIT 1")
        .bind()
        .first<{ version: number; json: string }>();
      if (!latest) {
        const now = new Date().toISOString();
        await db
          .prepare("INSERT INTO settings (version, json, created_at) VALUES (1, ?, ?)")
          .bind(JSON.stringify(settings), now)
          .run();
      }
      const seed = options?.vendors ?? [];
      if (seed.length > 0) {
        const count = await db.prepare("SELECT COUNT(*) AS count FROM vendors").bind().first<{ count: number }>();
        if (!count || count.count === 0) {
          const now = new Date().toISOString();
          for (const vendor of seed) {
            await db
              .prepare(
                "INSERT INTO vendors (id, display_name, normalized_name, email, external_id, source, created_at) VALUES (?, ?, ?, ?, NULL, 'mock', ?)",
              )
              .bind(vendor.id, vendor.displayName, normalizeVendorName(vendor.displayName), vendor.email, now)
              .run();
          }
        }
      }
      const stored = latest
        ? { version: latest.version, json: JSON.parse(latest.json) as unknown }
        : { version: 1, json: settings };
      return resolveSettings(stored);
    },
    async insertReceived(input: InsertReceived): Promise<InsertResult> {
      try {
        await db
          .prepare(
            `INSERT INTO invoices (
              id, status, workflow_instance_id, message_id, file_hash, r2_key, filename, content_type,
              source, submitter, execution_mode, created_at, updated_at
            ) VALUES (?, 'received', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            input.id,
            input.id,
            input.messageId,
            input.fileHash,
            input.r2Key,
            input.filename,
            input.contentType,
            input.source,
            input.submitter,
            input.executionMode,
            input.now,
            input.now,
          )
          .run();
        const created = await getById(db, input.id);
        if (!created) throw new Error("invoice insert did not persist");
        return { kind: "created", invoice: created };
      } catch (error) {
        const text = errorText(error);
        if (!text.includes("UNIQUE")) throw error;
        if (text.includes("invoices.id") || text.includes("PRIMARY")) {
          const existing = await getById(db, input.id);
          if (!existing) throw error;
          return { kind: "replay", invoice: existing };
        }
        const active = await db
          .prepare("SELECT * FROM invoices WHERE file_hash = ? AND status != 'duplicate' LIMIT 1")
          .bind(input.fileHash)
          .first<InvoiceSql>();
        if (!active) throw error;
        const duplicateId = crypto.randomUUID();
        const reasons = JSON.stringify([
          { code: "file_hash_duplicate", severity: "error", message: `Same file as ${active.id}` },
        ]);
        await db
          .prepare(
            `INSERT INTO invoices (
              id, status, workflow_instance_id, message_id, file_hash, r2_key, filename, content_type,
              source, submitter, execution_mode, route, reasons_json, duplicate_of, created_at, updated_at
            ) VALUES (?, 'duplicate', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'exception', ?, ?, ?, ?)`,
          )
          .bind(
            duplicateId,
            duplicateId,
            input.messageId,
            input.fileHash,
            input.r2Key,
            input.filename,
            input.contentType,
            input.source,
            input.submitter,
            input.executionMode,
            reasons,
            active.id,
            input.now,
            input.now,
          )
          .run();
        const duplicate = await getById(db, duplicateId);
        if (!duplicate) throw new Error("duplicate row did not persist");
        return { kind: "duplicate", invoice: duplicate, duplicateOf: mapInvoice(active) };
      }
    },
    getInvoice: (id) => getById(db, id),
    async listInvoices() {
      const rows = await db.prepare("SELECT * FROM invoices ORDER BY created_at DESC").bind().all<InvoiceSql>();
      return rows.results.map(mapInvoice);
    },
    async listExisting() {
      const rows = await this.listInvoices();
      return rows.map((row) => ({
        id: row.id,
        status: row.status,
        fileHash: row.fileHash,
        dedupeKey: row.dedupeKey,
        vendorNormalized: row.vendorNormalized,
        invoiceNumberNormalized: row.invoiceNumberNormalized,
        totalCents: row.totalCents,
        invoiceDate: row.invoiceDate,
      }));
    },
    async updateInvoice(id, patch, now) {
      const current = await getById(db, id);
      if (!current) throw new Error(`invoice ${id} not found`);
      const nextStatus = patch.status ?? current.status;
      const nextKey = patch.dedupeKey === undefined ? current.dedupeKey : patch.dedupeKey;
      if (nextKey && BLOCKING.has(nextStatus)) {
        const other = await db
          .prepare(
            `SELECT id FROM invoices WHERE dedupe_key = ? AND id != ? AND status IN (${BLOCKING_STATUSES.map(() => "?").join(", ")}) LIMIT 1`,
          )
          .bind(nextKey, id, ...BLOCKING_STATUSES)
          .first<{ id: string }>();
        if (other) throw new DuplicateKeyError(other.id);
      }
      const assignments = ["updated_at = ?"];
      const values: unknown[] = [now];
      for (const [key, column] of Object.entries(PATCH_COLUMNS) as [keyof InvoicePatch, string][]) {
        if (key === "updatedAt" || !(key in patch)) continue;
        assignments.push(`${column} = ?`);
        values.push(patch[key] ?? null);
      }
      values.push(id);
      try {
        await db.prepare(`UPDATE invoices SET ${assignments.join(", ")} WHERE id = ?`).bind(...values).run();
      } catch (error) {
        if (!errorText(error).includes("UNIQUE")) throw error;
        const other = nextKey
          ? await db
              .prepare("SELECT id FROM invoices WHERE dedupe_key = ? AND id != ? LIMIT 1")
              .bind(nextKey, id)
              .first<{ id: string }>()
          : null;
        throw new DuplicateKeyError(other?.id ?? "unknown");
      }
      const updated = await getById(db, id);
      if (!updated) throw new Error(`invoice ${id} missing after update`);
      return updated;
    },
    async saveExtraction(input) {
      await db
        .prepare(
          "INSERT INTO extractions (id, invoice_id, model, prompt_version, raw_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(crypto.randomUUID(), input.invoiceId, input.model, input.promptVersion, input.rawJson, input.now)
        .run();
    },
    async getExtraction(invoiceId): Promise<ExtractionRow | null> {
      const row = await db
        .prepare(
          "SELECT model, prompt_version, raw_json, created_at FROM extractions WHERE invoice_id = ? ORDER BY created_at DESC LIMIT 1",
        )
        .bind(invoiceId)
        .first<{ model: string; prompt_version: string; raw_json: string; created_at: string }>();
      return row
        ? { model: row.model, promptVersion: row.prompt_version, rawJson: row.raw_json, createdAt: row.created_at }
        : null;
    },
    async saveLines(invoiceId, lines) {
      await db.prepare("DELETE FROM lines WHERE invoice_id = ?").bind(invoiceId).run();
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (!line) continue;
        await db
          .prepare(
            "INSERT INTO lines (id, invoice_id, line_index, description, quantity, unit_price, amount_cents, expense_category) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .bind(
            crypto.randomUUID(),
            invoiceId,
            index,
            line.description,
            line.quantity,
            line.unitPrice,
            line.amountCents,
            line.expenseCategory,
          )
          .run();
      }
    },
    async listLines(invoiceId) {
      const rows = await db
        .prepare(
          "SELECT description, quantity, unit_price, amount_cents, expense_category FROM lines WHERE invoice_id = ? ORDER BY line_index",
        )
        .bind(invoiceId)
        .all<{
          description: string | null;
          quantity: string | null;
          unit_price: string | null;
          amount_cents: number | null;
          expense_category: string | null;
        }>();
      return rows.results.map((line) => ({
        description: line.description,
        quantity: line.quantity,
        unitPrice: line.unit_price,
        amountCents: line.amount_cents,
        expenseCategory: line.expense_category,
      }));
    },
    async appendEvent(input) {
      await db
        .prepare(
          "INSERT INTO events (id, invoice_id, actor, action, payload_hash, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(crypto.randomUUID(), input.invoiceId, input.actor, input.action, input.payloadHash, input.payloadJson, input.now)
        .run();
    },
    async listEvents(invoiceId) {
      const rows = await db
        .prepare(
          "SELECT id, invoice_id, actor, action, payload_hash, payload_json, created_at FROM events WHERE invoice_id = ? ORDER BY created_at",
        )
        .bind(invoiceId)
        .all<{
          id: string;
          invoice_id: string | null;
          actor: string;
          action: string;
          payload_hash: string;
          payload_json: string;
          created_at: string;
        }>();
      return rows.results.map((event) => ({
        id: event.id,
        invoiceId: event.invoice_id,
        actor: event.actor,
        action: event.action,
        payloadHash: event.payload_hash,
        payloadJson: event.payload_json,
        createdAt: event.created_at,
      }));
    },
    async appendApproval(input) {
      await db
        .prepare("INSERT INTO approvals (id, invoice_id, decision, actor, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(crypto.randomUUID(), input.invoiceId, input.decision, input.actor, input.reason, input.now)
        .run();
    },
    async addAlias(aliasNormalized, vendorId, now) {
      await db
        .prepare("INSERT OR IGNORE INTO vendor_aliases (id, alias_normalized, vendor_id, created_at) VALUES (?, ?, ?, ?)")
        .bind(crypto.randomUUID(), aliasNormalized, vendorId, now)
        .run();
    },
    async listAliases(): Promise<VendorAlias[]> {
      const rows = await db
        .prepare("SELECT alias_normalized, vendor_id FROM vendor_aliases")
        .bind()
        .all<{ alias_normalized: string; vendor_id: string }>();
      return rows.results.map((row) => ({ aliasNormalized: row.alias_normalized, vendorId: row.vendor_id }));
    },
    async upsertVendor(input) {
      await db
        .prepare(
          `INSERT INTO vendors (id, display_name, normalized_name, email, external_id, source, created_at)
           VALUES (?, ?, ?, ?, NULL, ?, ?)
           ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name, email = excluded.email, normalized_name = excluded.normalized_name`,
        )
        .bind(input.id, input.displayName, normalizeVendorName(input.displayName), input.email, input.source, input.now)
        .run();
    },
    async insertDeadLetter(input) {
      const id = crypto.randomUUID();
      await db
        .prepare(
          "INSERT INTO dead_letters (id, invoice_id, step, error, attempts, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(id, input.invoiceId, input.step, input.error, input.attempts, input.payloadJson, input.now)
        .run();
      return {
        id,
        invoiceId: input.invoiceId,
        step: input.step,
        error: input.error,
        attempts: input.attempts,
        payloadJson: input.payloadJson,
        createdAt: input.now,
        replayedAt: null,
      };
    },
    async listDeadLetters() {
      const rows = await db
        .prepare("SELECT id, invoice_id, step, error, attempts, payload_json, created_at, replayed_at FROM dead_letters ORDER BY created_at DESC")
        .bind()
        .all<{
          id: string;
          invoice_id: string | null;
          step: string;
          error: string;
          attempts: number;
          payload_json: string | null;
          created_at: string;
          replayed_at: string | null;
        }>();
      return rows.results.map(mapDeadLetter);
    },
    async getDeadLetter(id) {
      const row = await db
        .prepare("SELECT id, invoice_id, step, error, attempts, payload_json, created_at, replayed_at FROM dead_letters WHERE id = ?")
        .bind(id)
        .first<{
          id: string;
          invoice_id: string | null;
          step: string;
          error: string;
          attempts: number;
          payload_json: string | null;
          created_at: string;
          replayed_at: string | null;
        }>();
      return row ? mapDeadLetter(row) : null;
    },
    async markDeadLetterReplayed(id, now) {
      await db.prepare("UPDATE dead_letters SET replayed_at = ? WHERE id = ? AND replayed_at IS NULL").bind(now, id).run();
    },
    async getOauth(provider) {
      const row = await db
        .prepare("SELECT refresh_token, access_token, access_expires_at FROM oauth_tokens WHERE provider = ?")
        .bind(provider)
        .first<{ refresh_token: string; access_token: string | null; access_expires_at: string | null }>();
      return row
        ? { refreshToken: row.refresh_token, accessToken: row.access_token, accessExpiresAt: row.access_expires_at }
        : null;
    },
    async saveOauth(input) {
      await db
        .prepare(
          `INSERT INTO oauth_tokens (provider, refresh_token, access_token, access_expires_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(provider) DO UPDATE SET
             refresh_token = excluded.refresh_token,
             access_token = excluded.access_token,
             access_expires_at = excluded.access_expires_at,
             updated_at = excluded.updated_at`,
        )
        .bind(input.provider, input.refreshToken, input.accessToken, input.accessExpiresAt, input.now)
        .run();
    },
  };
}

function mapDeadLetter(row: {
  id: string;
  invoice_id: string | null;
  step: string;
  error: string;
  attempts: number;
  payload_json: string | null;
  created_at: string;
  replayed_at: string | null;
}): DeadLetterRow {
  return {
    id: row.id,
    invoiceId: row.invoice_id,
    step: row.step,
    error: row.error,
    attempts: row.attempts,
    payloadJson: row.payload_json,
    createdAt: row.created_at,
    replayedAt: row.replayed_at,
  };
}

type MockBillSql = {
  id: string;
  idempotency_key: string;
  vendor_id: string;
  doc_number: string | null;
  txn_date: string;
  total_cents: number;
};

export function createD1MockAccounting(db: SqlDatabase): AccountingProvider {
  return {
    name: "mock",
    async listVendors() {
      const rows = await db
        .prepare("SELECT id, display_name, email FROM vendors ORDER BY display_name")
        .bind()
        .all<{ id: string; display_name: string; email: string | null }>();
      return rows.results.map((row) => ({ id: row.id, displayName: row.display_name, email: row.email }));
    },
    async createVendor(input) {
      const existing = await db
        .prepare("SELECT id, display_name, email FROM vendors WHERE lower(display_name) = lower(?) LIMIT 1")
        .bind(input.displayName)
        .first<{ id: string; display_name: string; email: string | null }>();
      if (existing) return { id: existing.id, displayName: existing.display_name, email: existing.email };
      const id = crypto.randomUUID();
      await db
        .prepare(
          "INSERT INTO vendors (id, display_name, normalized_name, email, external_id, source, created_at) VALUES (?, ?, ?, ?, NULL, 'mock', ?)",
        )
        .bind(id, input.displayName, normalizeVendorName(input.displayName), input.email, new Date().toISOString())
        .run();
      return { id, displayName: input.displayName, email: input.email };
    },
    async findBill(query) {
      const rows = await db
        .prepare("SELECT id, idempotency_key, vendor_id, doc_number, txn_date, total_cents FROM mock_bills WHERE vendor_id = ? AND txn_date = ?")
        .bind(query.vendorId, query.txnDate)
        .all<MockBillSql>();
      const match = rows.results.find((row) => Math.abs(row.total_cents - query.totalCents) <= 1);
      if (!match) return null;
      return {
        id: match.id,
        vendorId: match.vendor_id,
        docNumber: match.doc_number,
        txnDate: match.txn_date,
        totalCents: match.total_cents,
        idempotencyKey: match.idempotency_key,
      };
    },
    async createBill(input, options) {
      const existing = await db
        .prepare("SELECT id, idempotency_key, vendor_id, doc_number, txn_date, total_cents FROM mock_bills WHERE idempotency_key = ?")
        .bind(options.idempotencyKey)
        .first<MockBillSql>();
      if (existing) {
        return {
          id: existing.id,
          vendorId: existing.vendor_id,
          docNumber: existing.doc_number,
          txnDate: existing.txn_date,
          totalCents: existing.total_cents,
          idempotencyKey: existing.idempotency_key,
        };
      }
      const id = `mock-bill-${crypto.randomUUID()}`;
      await db
        .prepare(
          "INSERT INTO mock_bills (id, idempotency_key, vendor_id, vendor_name, doc_number, txn_date, total_cents, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          id,
          options.idempotencyKey,
          input.vendorId,
          input.vendorId,
          input.docNumber,
          input.txnDate,
          input.totalCents,
          JSON.stringify({ lines: input.lines, note: input.privateNote, currency: input.currency }),
          new Date().toISOString(),
        )
        .run();
      return {
        id,
        vendorId: input.vendorId,
        docNumber: input.docNumber,
        txnDate: input.txnDate,
        totalCents: input.totalCents,
        idempotencyKey: options.idempotencyKey,
      };
    },
    async attachFile(billId, file) {
      const bill = await db.prepare("SELECT id FROM mock_bills WHERE id = ?").bind(billId).first<{ id: string }>();
      if (!bill) throw new ProviderHttpError(404, "bill not found");
      const id = `mock-file-${crypto.randomUUID()}`;
      await db
        .prepare(
          "INSERT INTO mock_attachments (id, bill_id, filename, content_type, byte_length, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(id, billId, file.filename, file.contentType, file.bytes.byteLength, await sha256Hex(file.bytes), new Date().toISOString())
        .run();
      return { id };
    },
  };
}
