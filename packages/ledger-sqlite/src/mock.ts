import {
  ProviderHttpError,
  normalizeVendorName,
  sha256Hex,
  type AccountingBill,
  type AccountingProvider,
  type AccountingVendor,
  type CreateBillInput,
} from "@apagent/core";
import type { DatabaseSync } from "node:sqlite";
import { all, asNumber, asText, get, nextCounter, requiredText, run } from "./db.js";
import { upsertVendor } from "./ledger.js";

function billFromRow(row: Record<string, string | number | bigint | Uint8Array | null>): AccountingBill {
  return {
    id: requiredText(row, "id"),
    vendorId: requiredText(row, "vendor_id"),
    docNumber: asText(row.doc_number),
    txnDate: requiredText(row, "txn_date"),
    totalCents: asNumber(row.total_cents) ?? 0,
    idempotencyKey: requiredText(row, "idempotency_key"),
  };
}

/** Mock books stored in the ledger so a second process sees the same bill. */
export function createLedgerMockProvider(db: DatabaseSync, now: () => string): AccountingProvider {
  return {
    name: "mock",
    async listVendors(): Promise<AccountingVendor[]> {
      return all(db, "SELECT id, display_name, email FROM vendors ORDER BY display_name ASC").map((row) => ({
        id: requiredText(row, "id"),
        displayName: requiredText(row, "display_name"),
        email: asText(row.email),
      }));
    },
    async createVendor(input) {
      const vendors = all(db, "SELECT id, display_name, email FROM vendors");
      const existing = vendors.find(
        (row) => requiredText(row, "display_name").toLowerCase() === input.displayName.toLowerCase(),
      );
      if (existing) {
        return {
          id: requiredText(existing, "id"),
          displayName: requiredText(existing, "display_name"),
          email: asText(existing.email),
        };
      }
      const created = {
        id: `vendor-${nextCounter(db, "vendor")}`,
        displayName: input.displayName,
        email: input.email,
      };
      upsertVendor(db, {
        id: created.id,
        displayName: created.displayName,
        normalizedName: normalizeVendorName(created.displayName),
        email: created.email,
        source: "mock",
        now: now(),
      });
      return created;
    },
    async findBill(query) {
      const rows = all(db, "SELECT * FROM mock_bills WHERE vendor_id = ? AND txn_date = ?", [
        query.vendorId,
        query.txnDate,
      ]);
      const match = rows
        .map(billFromRow)
        .find((bill) => Math.abs(bill.totalCents - query.totalCents) <= 1);
      return match ?? null;
    },
    async createBill(input: CreateBillInput, options) {
      const existing = get(db, "SELECT * FROM mock_bills WHERE idempotency_key = ?", [options.idempotencyKey]);
      if (existing) return billFromRow(existing);
      const id = `mock-bill-${nextCounter(db, "mock_bill")}`;
      const bill: AccountingBill = {
        id,
        vendorId: input.vendorId,
        docNumber: input.docNumber,
        txnDate: input.txnDate,
        totalCents: input.totalCents,
        idempotencyKey: options.idempotencyKey,
      };
      run(
        db,
        `INSERT INTO mock_bills(
          id, idempotency_key, vendor_id, doc_number, txn_date, due_date, total_cents, currency, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          bill.id,
          bill.idempotencyKey,
          bill.vendorId,
          bill.docNumber,
          bill.txnDate,
          input.dueDate,
          bill.totalCents,
          input.currency,
          JSON.stringify({
            privateNote: input.privateNote,
            lines: input.lines,
          }),
          now(),
        ],
      );
      return bill;
    },
    async attachFile(billId, file) {
      const bill = get(db, "SELECT id FROM mock_bills WHERE id = ?", [billId]);
      if (!bill) throw new ProviderHttpError(404, "bill not found");
      const id = `mock-file-${nextCounter(db, "mock_file")}`;
      const sha256 = await sha256Hex(file.bytes);
      run(
        db,
        `INSERT INTO mock_attachments(id, bill_id, filename, content_type, byte_length, sha256, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [id, billId, file.filename, file.contentType, file.bytes.byteLength, sha256, now()],
      );
      return { id };
    },
  };
}
