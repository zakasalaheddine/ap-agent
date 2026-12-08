import type { DatabaseSync } from "node:sqlite";
import { get, run } from "./db.js";

const MIGRATION = `
CREATE TABLE invoices (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN (
    'pending_approval',
    'approved',
    'posted',
    'rejected',
    'exception',
    'duplicate',
    'dead_letter'
  )),
  file_hash TEXT NOT NULL,
  file_path TEXT,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  source TEXT NOT NULL,
  submitter TEXT,
  dedupe_key TEXT,
  vendor_name TEXT,
  vendor_normalized TEXT,
  vendor_email TEXT,
  invoice_number TEXT,
  invoice_number_normalized TEXT,
  invoice_date TEXT,
  due_date TEXT,
  currency TEXT,
  total_cents INTEGER,
  subtotal_cents INTEGER,
  tax_cents INTEGER,
  shipping_cents INTEGER,
  confidence REAL,
  route TEXT,
  reasons_json TEXT NOT NULL,
  policy_version INTEGER,
  prompt_version TEXT,
  bill_id TEXT,
  doc_number TEXT,
  request_id TEXT,
  accounting_vendor_id TEXT,
  approved_by TEXT,
  duplicate_of TEXT,
  po_number TEXT,
  slack_channel TEXT,
  slack_ts TEXT,
  extraction_json TEXT,
  vendor_match_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX invoices_file_hash_active
  ON invoices(file_hash)
  WHERE status != 'duplicate';

CREATE UNIQUE INDEX invoices_dedupe_active
  ON invoices(dedupe_key)
  WHERE dedupe_key IS NOT NULL
    AND status IN (
      'received',
      'extracting',
      'pending_approval',
      'approved',
      'posted',
      'processing',
      'queued',
      'dead_letter'
    );

CREATE INDEX invoices_status ON invoices(status, created_at);

CREATE TABLE lines (
  invoice_id TEXT NOT NULL REFERENCES invoices(id),
  line_index INTEGER NOT NULL,
  description TEXT,
  quantity TEXT,
  unit_price TEXT,
  amount_cents INTEGER,
  expense_category TEXT,
  PRIMARY KEY (invoice_id, line_index)
);

CREATE TABLE vendors (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  email TEXT,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE vendor_aliases (
  alias_normalized TEXT PRIMARY KEY,
  vendor_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL REFERENCES invoices(id),
  decision TEXT NOT NULL,
  actor TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL
);

CREATE TRIGGER approvals_no_update
BEFORE UPDATE ON approvals
BEGIN
  SELECT RAISE(ABORT, 'approvals are append-only');
END;

CREATE TRIGGER approvals_no_delete
BEFORE DELETE ON approvals
BEGIN
  SELECT RAISE(ABORT, 'approvals are append-only');
END;

CREATE TABLE events (
  seq INTEGER PRIMARY KEY,
  invoice_id TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  policy_version INTEGER,
  prompt_version TEXT,
  prev_hash TEXT NOT NULL,
  row_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX events_invoice ON events(invoice_id, seq);

CREATE TRIGGER events_no_update
BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;

CREATE TRIGGER events_no_delete
BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;

CREATE TABLE settings_versions (
  version INTEGER PRIMARY KEY,
  json TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TRIGGER settings_versions_no_update
BEFORE UPDATE ON settings_versions
BEGIN
  SELECT RAISE(ABORT, 'settings versions are append-only');
END;

CREATE TRIGGER settings_versions_no_delete
BEFORE DELETE ON settings_versions
BEGIN
  SELECT RAISE(ABORT, 'settings versions are append-only');
END;

CREATE TABLE dead_letters (
  id TEXT PRIMARY KEY,
  invoice_id TEXT,
  step TEXT NOT NULL,
  error TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE mock_bills (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  vendor_id TEXT NOT NULL,
  doc_number TEXT,
  txn_date TEXT NOT NULL,
  due_date TEXT NOT NULL,
  total_cents INTEGER NOT NULL,
  currency TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE mock_attachments (
  id TEXT PRIMARY KEY,
  bill_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE counters (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
`;

export function migrate(db: DatabaseSync, now: string): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  const current = get(db, "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1");
  if (current) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    const again = get(db, "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1");
    if (!again) {
      db.exec(MIGRATION);
      run(db, "INSERT INTO schema_migrations(version, applied_at) VALUES (1, ?)", [now]);
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // already closed
    }
    throw error;
  }
}
