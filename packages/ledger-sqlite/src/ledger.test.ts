import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GENESIS_HASH } from "./events.js";
import { applyDecision, getInvoice, openLedger, saveInvoice, verifyLedger, type NewInvoice } from "./ledger.js";

const homes: string[] = [];

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "ap-ledger-"));
  homes.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function draft(now: string, fileHash: string, overrides: Partial<NewInvoice> = {}): NewInvoice {
  return {
    now,
    fileHash,
    filePath: null,
    filename: "document.pdf",
    contentType: "application/pdf",
    source: "test",
    submitter: "sender@example.com",
    extractionJson: "{}",
    vendorName: "Example Supplies",
    vendorNormalized: "example supplies",
    vendorEmail: "ap@example.com",
    invoiceNumber: "DOC-1",
    invoiceNumberNormalized: "doc1",
    dedupeKey: "example supplies|doc1",
    invoiceDate: "2026-12-01",
    dueDate: "2026-12-31",
    currency: "USD",
    totalCents: 1000,
    subtotalCents: 1000,
    taxCents: 0,
    shippingCents: 0,
    confidence: 0.96,
    poNumber: null,
    route: "approval",
    status: "pending_approval",
    issues: [],
    policyVersion: 1,
    promptVersion: "ap-extract-v1",
    vendorMatch: { band: "none", score: 0, vendor: null, method: "none" },
    duplicateOf: null,
    lines: [
      {
        description: "Paper",
        quantity: "1",
        unitPrice: "10.00",
        amountCents: 1000,
        expenseCategory: "office_supplies",
      },
    ],
    ...overrides,
  };
}

describe("sqlite ledger", () => {
  it("chains events and refuses an edit", async () => {
    const ledger = openLedger(home(), "2026-12-08T12:00:00.000Z");
    const invoice = await saveInvoice(ledger.db, draft("2026-12-08T12:00:00.000Z", "hash-1"));
    expect(invoice.id).toBe("AP-0001");
    const intact = await verifyLedger(ledger.db);
    expect(intact.ok).toBe(true);
    if (intact.ok) expect(intact.headHash).not.toBe(GENESIS_HASH);
    expect(() => ledger.db.prepare("UPDATE events SET payload_json = ? WHERE seq = 1").run("{}")).toThrow(/append-only/);
    expect(() => ledger.db.prepare("DELETE FROM events WHERE seq = 1").run()).toThrow(/append-only/);
    ledger.db.exec("DROP TRIGGER events_no_update");
    ledger.db.prepare("UPDATE events SET actor = ? WHERE seq = 1").run("tampered");
    const broken = await verifyLedger(ledger.db);
    expect(broken.ok).toBe(false);
    if (!broken.ok) expect(broken.brokenAt).toBe(1);
    ledger.close();
  });

  it("turns a second copy of the same file into a duplicate", async () => {
    const ledger = openLedger(home());
    const first = await saveInvoice(ledger.db, draft("2026-12-08T12:00:00.000Z", "same-hash"));
    const second = await saveInvoice(
      ledger.db,
      draft("2026-12-08T12:05:00.000Z", "same-hash", { status: "pending_approval", route: "approval" }),
    );
    expect(second.status).toBe("duplicate");
    expect(second.duplicateOf).toBe(first.id);
    expect(getInvoice(ledger.db, first.id)?.status).toBe("pending_approval");
    ledger.close();
  });

  it("approves only from pending", async () => {
    const ledger = openLedger(home());
    const invoice = await saveInvoice(ledger.db, draft("2026-12-08T12:00:00.000Z", "hash-2"));
    const approved = await applyDecision(ledger.db, {
      id: invoice.id,
      action: "approve",
      actor: "approver@example.com",
      reason: null,
      now: "2026-12-08T13:00:00.000Z",
    });
    expect(approved.status).toBe("approved");
    expect(() => ledger.db.prepare("DELETE FROM approvals WHERE invoice_id = ?").run(invoice.id)).toThrow(/append-only/);
    await expect(
      applyDecision(ledger.db, {
        id: invoice.id,
        action: "reject",
        actor: "approver@example.com",
        reason: "late",
        now: "2026-12-08T14:00:00.000Z",
      }),
    ).rejects.toThrow(/cannot reject/);
    ledger.close();
  });
});
