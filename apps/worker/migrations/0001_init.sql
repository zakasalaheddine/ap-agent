-- AP Agent v2. events and approvals are append-only.
-- The database_id in wrangler.jsonc is a local placeholder. Do not create a remote database from this repo.

CREATE TABLE invoices (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  workflow_instance_id TEXT,
  message_id TEXT,
  file_hash TEXT NOT NULL,
  r2_key TEXT,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  source TEXT NOT NULL,
  submitter TEXT,
  execution_mode TEXT NOT NULL,
  dedupe_key TEXT,
  vendor_name TEXT,
  vendor_normalized TEXT,
  invoice_number TEXT,
  invoice_number_normalized TEXT,
  invoice_date TEXT,
  due_date TEXT,
  currency TEXT,
  total_cents INTEGER,
  confidence REAL,
  route TEXT,
  reasons_json TEXT,
  policy_version INTEGER,
  bill_id TEXT,
  accounting_vendor_id TEXT,
  approved_by TEXT,
  duplicate_of TEXT,
  po_number TEXT,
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

CREATE TABLE extractions (
  id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  raw_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX extractions_invoice ON extractions(invoice_id, created_at);

CREATE TABLE lines (
  id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL,
  line_index INTEGER NOT NULL,
  description TEXT,
  quantity TEXT,
  unit_price TEXT,
  amount_cents INTEGER,
  expense_category TEXT
);

CREATE INDEX lines_invoice ON lines(invoice_id, line_index);

CREATE TABLE vendors (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  email TEXT,
  external_id TEXT,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE vendor_aliases (
  id TEXT PRIMARY KEY,
  alias_normalized TEXT NOT NULL UNIQUE,
  vendor_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL,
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
  id TEXT PRIMARY KEY,
  invoice_id TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX events_invoice ON events(invoice_id, created_at);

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

CREATE TABLE settings (
  version INTEGER PRIMARY KEY,
  json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE dead_letters (
  id TEXT PRIMARY KEY,
  invoice_id TEXT,
  step TEXT NOT NULL,
  error TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  payload_json TEXT,
  created_at TEXT NOT NULL,
  replayed_at TEXT
);

CREATE TABLE mock_bills (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  vendor_id TEXT NOT NULL,
  vendor_name TEXT NOT NULL,
  doc_number TEXT,
  txn_date TEXT NOT NULL,
  total_cents INTEGER NOT NULL,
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

CREATE TABLE oauth_tokens (
  provider TEXT PRIMARY KEY,
  refresh_token TEXT NOT NULL,
  access_token TEXT,
  access_expires_at TEXT,
  updated_at TEXT NOT NULL
);
