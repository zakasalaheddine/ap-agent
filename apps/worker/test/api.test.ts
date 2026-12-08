import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  addDays,
  bytesToBase64,
  createMemoryAccountingProvider,
  resolveSettings,
  sampleDocumentPdf,
  signIntakeRequest,
  type SampleDocument,
} from "@apagent/core";
import { describe, expect, it } from "vitest";
import { createApp, type AppDeps } from "../src/app.js";
import { handleEmail } from "../src/email.js";
import { createMemoryStore } from "../src/memory-store.js";
import { createMemoryObjectStore } from "../src/objects.js";
import type { RunnerDeps } from "../src/runner.js";

const NOW = new Date("2026-12-06T12:00:00.000Z");
const SECRET = "local-test-secret-value";
const REVIEW = "review-token-value-ok";
const KNOWN = { id: "vendor-example", displayName: "Example Supplies", email: "ap@example.com" };

function document(overrides: Partial<SampleDocument> = {}): SampleDocument {
  const invoiceDate = addDays("2026-12-06", -10);
  return {
    documentType: "invoice",
    isInvoice: true,
    vendor: KNOWN.displayName,
    email: KNOWN.email,
    number: "DOC-1",
    invoiceDate,
    dueDate: addDays(invoiceDate, 30),
    currency: "USD",
    confidence: "0.97",
    lines: [{ description: "Item", quantity: "2", unitPrice: "5.00", amount: "10.00", category: "office_supplies" }],
    subtotal: "10.00",
    tax: "0.00",
    shipping: "0.00",
    total: "10.00",
    ...overrides,
  };
}

async function harness(overrides?: Partial<AppDeps>) {
  const store = createMemoryStore();
  const settings = await store.ensureDefaults(resolveSettings(null).settings, { vendors: [] });
  const accounting = createMemoryAccountingProvider([KNOWN]);
  const runner: RunnerDeps = {
    store,
    objects: createMemoryObjectStore(),
    accounting,
    extractor: (await import("@apagent/core")).createSyntheticExtractor(),
    settings,
    now: () => NOW,
    sleep: async () => undefined,
  };
  const deps: AppDeps = {
    runner,
    intakeSecret: SECRET,
    reviewToken: REVIEW,
    executionMode: "inline",
    providerName: "mock",
    extractorName: "synthetic",
    ...overrides,
  };
  return { app: createApp(deps), store, accounting, runner };
}

async function postDocument(app: ReturnType<typeof createApp>, doc: SampleDocument, secret: string | null = SECRET) {
  const pdf = sampleDocumentPdf(doc);
  const body = JSON.stringify({
    filename: pdf.filename,
    contentType: "application/pdf",
    contentBase64: bytesToBase64(pdf.bytes),
  });
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (secret) {
    const timestamp = String(Math.floor(NOW.getTime() / 1000));
    headers["x-ap-timestamp"] = timestamp;
    headers["x-ap-signature"] = await signIntakeRequest(secret, timestamp, body);
  }
  const response = await app.request("/api/test/invoices", { method: "POST", headers, body });
  const payload = (await response.json()) as {
    id: string;
    status: string;
    route: string | null;
    billId: string | null;
    reasons: { code: string }[];
  };
  return { response, payload, pdf };
}

describe("review API", () => {
  it("fails closed without a valid signature", async () => {
    const { app } = await harness();
    expect((await postDocument(app, document(), null)).response.status).toBe(401);
    const { app: closed } = await harness({ intakeSecret: undefined });
    expect((await postDocument(closed, document())).response.status).toBe(401);
  });

  it("posts one generated document and blocks the same file", async () => {
    const { app, accounting } = await harness();
    const first = await postDocument(app, document());
    expect(first.payload.status).toBe("posted");
    expect(accounting.bills).toHaveLength(1);
    const second = await postDocument(app, document());
    expect(second.payload.status).toBe("duplicate");
    expect(second.payload.reasons.some((reason) => reason.code === "file_hash_duplicate")).toBe(true);
    expect(accounting.bills).toHaveLength(1);
    expect((await app.request("/api/invoices")).status).toBe(401);
    const file = await app.request(`/api/invoices/${first.payload.id}/file`, {
      headers: { authorization: `Bearer ${REVIEW}` },
    });
    expect(new TextDecoder().decode(new Uint8Array(await file.arrayBuffer())).startsWith("%PDF")).toBe(true);
  });

  it("approves only when the actor differs from the submitter", async () => {
    const { app, accounting } = await harness();
    const fresh = await postDocument(
      app,
      document({ vendor: "Other Example", email: "ap@other.example.net", number: "DOC-2" }),
    );
    expect(fresh.payload.status).toBe("pending_approval");
    const samePerson = await app.request(`/api/invoices/${fresh.payload.id}/approve`, {
      method: "POST",
      headers: { authorization: `Bearer ${REVIEW}`, "content-type": "application/json" },
      body: JSON.stringify({ actor: "test-endpoint" }),
    });
    expect(samePerson.status).toBe(403);
    const approved = await app.request(`/api/invoices/${fresh.payload.id}/approve`, {
      method: "POST",
      headers: { authorization: `Bearer ${REVIEW}`, "content-type": "application/json" },
      body: JSON.stringify({ actor: "reviewer@example.com" }),
    });
    expect(((await approved.json()) as { status: string }).status).toBe("posted");
    expect(accounting.bills).toHaveLength(1);
  });

  it("dead-letters repeated 503 responses and replays once", async () => {
    const { app, accounting } = await harness();
    accounting.failNext(503, 9, "createBill");
    const failed = await postDocument(app, document());
    expect(failed.payload.status).toBe("dead_letter");
    const letters = (await (
      await app.request("/api/dead-letters", { headers: { authorization: `Bearer ${REVIEW}` } })
    ).json()) as { deadLetters: { id: string }[] };
    accounting.failNext(200, 0, "createBill");
    const replay = await app.request(`/api/dead-letters/${letters.deadLetters[0]?.id}/replay`, {
      method: "POST",
      headers: { authorization: `Bearer ${REVIEW}` },
    });
    expect(((await replay.json()) as { status: string }).status).toBe("posted");
  });

  it("returns 202 when a workflow is configured and does not post yet", async () => {
    const started: string[] = [];
    const { app, accounting } = await harness({
      executionMode: "workflow",
      startWorkflow: async (invoiceId) => {
        started.push(invoiceId);
      },
    });
    const response = await postDocument(app, document({ number: "DOC-3" }));
    expect(response.response.status).toBe(202);
    expect(response.payload.status).toBe("received");
    expect(started).toEqual([response.payload.id]);
    expect(accounting.bills).toHaveLength(0);
  });

  it("rejects email that is not allow-listed", async () => {
    const { runner } = await harness();
    const pdf = sampleDocumentPdf(document());
    let reason = "";
    await handleEmail(fakeEmail("stranger@example.com", mimeWithPdf(pdf.bytes), (message) => {
      reason = message;
    }), {
      allowlist: [],
      requireAuth: true,
      runner,
      executionMode: "inline",
    });
    expect(reason).toBe("rejected by policy");
    expect(await runner.store.listInvoices()).toHaveLength(0);
  });

  it("gitignores local sample folders", () => {
    const ignore = readFileSync(resolve(".gitignore"), "utf8");
    expect(ignore).toMatch(/^fixtures\/$/m);
    expect(ignore).toMatch(/^testdata\/$/m);
    expect(ignore).toMatch(/^samples\/$/m);
    expect(ignore).toMatch(/^\.dev\.vars$/m);
    expect(ignore).toMatch(/^\.wrangler$/m);
  });
});

function fakeEmail(from: string, raw: string, setReject: (reason: string) => void) {
  const bytes = new TextEncoder().encode(raw);
  return {
    from,
    to: "ap@example.com",
    headers: new Headers({ from }),
    raw: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    rawSize: bytes.byteLength,
    setReject,
  };
}

function mimeWithPdf(pdf: Uint8Array): string {
  return [
    "From: Example <ap@example.com>",
    "To: ap@example.com",
    "Subject: Document",
    "MIME-Version: 1.0",
    "Content-Type: multipart/mixed; boundary=abc",
    "",
    "--abc",
    "Content-Type: text/plain",
    "",
    "Generated document attached.",
    "--abc",
    "Content-Type: application/pdf",
    "Content-Disposition: attachment; filename=\"document.pdf\"",
    "Content-Transfer-Encoding: base64",
    "",
    bytesToBase64(pdf),
    "--abc--",
    "",
  ].join("\r\n");
}
