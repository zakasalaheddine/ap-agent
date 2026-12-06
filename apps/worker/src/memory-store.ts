import { BLOCKING_STATUSES, resolveSettings, ***REMOVED***, type Settings, type ValidatedLine, type VendorAlias } from "@apagent/core";
import {
  DuplicateKeyError,
  toExisting,
  type DeadLetterRow,
  type EventRow,
  type ExtractionRow,
  type InsertReceived,
  type InsertResult,
  type InvoicePatch,
  type InvoiceRow,
  type InvoiceStatus,
  type InvoiceStore,
} from "./store.js";

const BLOCKING = new Set<string>(BLOCKING_STATUSES);

function clone<T>(value: T): T {
  return structuredClone(value);
}

function blankInvoice(input: InsertReceived, status: InvoiceStatus): InvoiceRow {
  return {
    id: input.id,
    status,
    workflowInstanceId: input.id,
    messageId: input.messageId,
    fileHash: input.fileHash,
    r2Key: input.r2Key,
    filename: input.filename,
    contentType: input.contentType,
    source: input.source,
    submitter: input.submitter,
    executionMode: input.executionMode,
    dedupeKey: null,
    vendorName: null,
    vendorNormalized: null,
    invoiceNumber: null,
    invoiceNumberNormalized: null,
    invoiceDate: null,
    dueDate: null,
    currency: null,
    totalCents: null,
    confidence: null,
    route: status === "duplicate" ? "exception" : null,
    reasonsJson: null,
    policyVersion: null,
    billId: null,
    accountingVendorId: null,
    approvedBy: null,
    duplicateOf: null,
    poNumber: null,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

export function createMemoryStore(): InvoiceStore {
  const invoices: InvoiceRow[] = [];
  const extractions: (ExtractionRow & { invoiceId: string })[] = [];
  const lines = new Map<string, ValidatedLine[]>();
  const events: EventRow[] = [];
  const approvals: { invoiceId: string; decision: string; actor: string; reason: string | null; createdAt: string }[] = [];
  const aliases: VendorAlias[] = [];
  const vendors: { id: string; displayName: string; email: string | null; source: string }[] = [];
  const deadLetters: DeadLetterRow[] = [];
  let settingsVersion: { version: number; json: unknown } | null = null;
  const oauth = new Map<string, { refreshToken: string; accessToken: string | null; accessExpiresAt: string | null }>();

  return {
    async ensureDefaults(settings: Settings, options) {
      if (!settingsVersion) {
        settingsVersion = { version: 1, json: structuredClone(settings) };
      }
      if (options.seedVendors && vendors.length === 0) {
        for (const vendor of ***REMOVED***) {
          vendors.push({ ...vendor, source: "mock" });
        }
      }
      return resolveSettings(settingsVersion);
    },
    async insertReceived(input) {
      const existing = invoices.find((row) => row.id === input.id);
      if (existing) return { kind: "replay", invoice: clone(existing) } satisfies InsertResult;
      const active = invoices.find((row) => row.fileHash === input.fileHash && row.status !== "duplicate");
      if (active) {
        const duplicate = blankInvoice({ ...input, id: crypto.randomUUID() }, "duplicate");
        duplicate.duplicateOf = active.id;
        duplicate.route = "exception";
        duplicate.reasonsJson = JSON.stringify([
          { code: "file_hash_duplicate", severity: "error", message: `Same file as ${active.id}` },
        ]);
        invoices.push(duplicate);
        return { kind: "duplicate", invoice: clone(duplicate), duplicateOf: clone(active) };
      }
      const created = blankInvoice(input, "received");
      invoices.push(created);
      return { kind: "created", invoice: clone(created) };
    },
    async getInvoice(id) {
      const row = invoices.find((invoice) => invoice.id === id);
      return row ? clone(row) : null;
    },
    async listInvoices() {
      return invoices.map((row) => clone(row)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    async listExisting() {
      return invoices.map(toExisting);
    },
    async updateInvoice(id, patch: InvoicePatch, now) {
      const row = invoices.find((invoice) => invoice.id === id);
      if (!row) throw new Error(`invoice ${id} not found`);
      const nextStatus = patch.status ?? row.status;
      const nextKey = patch.dedupeKey === undefined ? row.dedupeKey : patch.dedupeKey;
      if (nextKey && BLOCKING.has(nextStatus)) {
        const other = invoices.find(
          (invoice) => invoice.id !== id && invoice.dedupeKey === nextKey && BLOCKING.has(invoice.status),
        );
        if (other) throw new DuplicateKeyError(other.id);
      }
      Object.assign(row, patch, { updatedAt: now });
      return clone(row);
    },
    async saveExtraction(input) {
      extractions.push({
        invoiceId: input.invoiceId,
        model: input.model,
        promptVersion: input.promptVersion,
        rawJson: input.rawJson,
        createdAt: input.now,
      });
    },
    async getExtraction(invoiceId) {
      const rows = extractions.filter((row) => row.invoiceId === invoiceId);
      const latest = rows[rows.length - 1];
      return latest
        ? { model: latest.model, promptVersion: latest.promptVersion, rawJson: latest.rawJson, createdAt: latest.createdAt }
        : null;
    },
    async saveLines(invoiceId, next) {
      lines.set(invoiceId, next.map((line) => ({ ...line })));
    },
    async listLines(invoiceId) {
      return (lines.get(invoiceId) ?? []).map((line) => ({ ...line }));
    },
    async appendEvent(input) {
      events.push({
        id: crypto.randomUUID(),
        invoiceId: input.invoiceId,
        actor: input.actor,
        action: input.action,
        payloadHash: input.payloadHash,
        payloadJson: input.payloadJson,
        createdAt: input.now,
      });
    },
    async listEvents(invoiceId) {
      return events.filter((event) => event.invoiceId === invoiceId).map((event) => clone(event));
    },
    async appendApproval(input) {
      approvals.push({ ...input, createdAt: input.now });
    },
    async addAlias(aliasNormalized, vendorId) {
      if (aliases.some((alias) => alias.aliasNormalized === aliasNormalized)) return;
      aliases.push({ aliasNormalized, vendorId });
    },
    async listAliases() {
      return aliases.map((alias) => ({ ...alias }));
    },
    async upsertVendor(input) {
      const existing = vendors.find((vendor) => vendor.id === input.id);
      if (existing) {
        existing.displayName = input.displayName;
        existing.email = input.email;
        return;
      }
      vendors.push({ id: input.id, displayName: input.displayName, email: input.email, source: input.source });
    },
    async insertDeadLetter(input) {
      const row: DeadLetterRow = {
        id: crypto.randomUUID(),
        invoiceId: input.invoiceId,
        step: input.step,
        error: input.error,
        attempts: input.attempts,
        payloadJson: input.payloadJson,
        createdAt: input.now,
        replayedAt: null,
      };
      deadLetters.push(row);
      return clone(row);
    },
    async listDeadLetters() {
      return deadLetters.map((row) => clone(row));
    },
    async getDeadLetter(id) {
      const row = deadLetters.find((letter) => letter.id === id);
      return row ? clone(row) : null;
    },
    async markDeadLetterReplayed(id, now) {
      const row = deadLetters.find((letter) => letter.id === id);
      if (row && !row.replayedAt) row.replayedAt = now;
    },
    async getOauth(provider) {
      const row = oauth.get(provider);
      return row ? { ...row } : null;
    },
    async saveOauth(input) {
      oauth.set(input.provider, {
        refreshToken: input.refreshToken,
        accessToken: input.accessToken,
        accessExpiresAt: input.accessExpiresAt,
      });
    },
  };
}
