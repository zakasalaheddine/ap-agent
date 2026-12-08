import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createMemoryAccountingProvider, ProviderHttpError } from "./accounting.js";
import { signIntakeRequest, timingSafeEqual, verifyIntakeSignature } from "./auth.js";
import { checkDuplicates, type ExistingInvoiceRef } from "./duplicates.js";
import { sha256Hex } from "./hash.js";
import { emailAuthOk, selectAttachment, senderAllowed } from "./intake.js";
import { addDays, decimalProductToCents, parseMoneyToCents } from "./money.js";
import { buildTextPdf, extractPdfTextLines } from "./pdf.js";
import { buildBillDraft, idempotencyKeyFor, postWithRetries } from "./posting.js";
import { buildExtractionPrompt } from "./prompt.js";
import { withRetry } from "./retry.js";
import { decideRoute } from "./route.js";
import { sampleDocumentLines, sampleDocumentPdf, type SampleDocument } from "./sample-document.js";
import { extractionJsonSchema, PROMPT_VERSION } from "./schema.js";
import { DEFAULT_SETTINGS, EXPENSE_CATEGORIES, resolveSettings } from "./settings.js";
import { createSyntheticExtractor } from "./synthetic.js";
import { validateExtraction, type ValidatedInvoice } from "./validate.js";
import { jaroWinkler, matchVendor, normalizeVendorName, type VendorCandidate } from "./vendor.js";

const NOW = new Date("2026-12-06T12:00:00.000Z");
const SETTINGS = resolveSettings(null).settings;
const KNOWN: VendorCandidate = { id: "vendor-example", displayName: "Example Supplies", email: "ap@example.com" };

function document(overrides: Partial<SampleDocument> = {}): SampleDocument {
  const invoiceDate = addDays("2026-12-06", -10);
  return {
    documentType: "invoice",
    isInvoice: true,
    vendor: KNOWN.displayName,
    email: KNOWN.email ?? undefined,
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

async function evaluate(doc: SampleDocument, existing: ExistingInvoiceRef[] = []) {
  const pdf = sampleDocumentPdf(doc);
  const fileHash = await sha256Hex(pdf.bytes);
  const extraction = await createSyntheticExtractor().extract({
    bytes: pdf.bytes,
    mediaType: "application/pdf",
    filename: pdf.filename,
  });
  const validated = validateExtraction(extraction, SETTINGS, NOW);
  const vendorMatch = matchVendor({
    vendorName: extraction.vendor_name,
    vendorEmail: extraction.vendor_email,
    vendors: [KNOWN],
    aliases: [],
    autoThreshold: SETTINGS.vendorAutoMatchThreshold,
    suggestThreshold: SETTINGS.vendorSuggestThreshold,
  });
  const duplicate = checkDuplicates({
    fileHash,
    dedupeKey: validated.dedupeKey,
    vendorNormalized: validated.vendorNormalized,
    invoiceNumberNormalized: validated.invoiceNumberNormalized,
    totalCents: validated.totalCents,
    invoiceDate: validated.invoiceDate,
    existing,
  });
  const decision = decideRoute({ validated, vendorMatch, duplicate, settings: SETTINGS });
  return { pdf, fileHash, extraction, validated, vendorMatch, decision };
}

function codes(decision: { issues: { code: string }[] }): string[] {
  return decision.issues.map((issue) => issue.code);
}

function prior(validated: ValidatedInvoice, fileHash: string, id = "prior"): ExistingInvoiceRef {
  return {
    id,
    status: "posted",
    fileHash,
    dedupeKey: validated.dedupeKey,
    vendorNormalized: validated.vendorNormalized,
    invoiceNumberNormalized: validated.invoiceNumberNormalized,
    totalCents: validated.totalCents,
    invoiceDate: validated.invoiceDate,
  };
}

describe("generated documents", () => {
  it("round-trips text the caller supplied", () => {
    const lines = sampleDocumentLines(document());
    expect(extractPdfTextLines(buildTextPdf(lines))).toEqual(lines);
  });

  it("posts a matching document and does not create a second bill for the same key", async () => {
    const first = await evaluate(document());
    expect(first.decision.route).toBe("auto");
    expect(first.validated.totalCents).toBe(1000);
    const accounting = createMemoryAccountingProvider([KNOWN]);
    const draft = buildBillDraft({
      validated: first.validated,
      vendorMatch: first.vendorMatch,
      settings: SETTINGS,
      invoiceId: "doc-1",
      policyVersion: 1,
    });
    const key = await idempotencyKeyFor(first.validated.dedupeKey ?? "doc-1");
    const posted = await postWithRetries({
      accounting,
      draft,
      idempotencyKey: key,
      existingBillId: null,
      existingVendorId: draft.vendorId,
      attachment: { filename: first.pdf.filename, contentType: "application/pdf", bytes: first.pdf.bytes },
      maxAttempts: 2,
      baseDelayMs: 1,
      sleep: async () => undefined,
    });
    expect(posted.ok).toBe(true);
    const again = await postWithRetries({
      accounting,
      draft,
      idempotencyKey: key,
      existingBillId: null,
      existingVendorId: draft.vendorId,
      attachment: null,
      maxAttempts: 1,
      baseDelayMs: 1,
      sleep: async () => undefined,
    });
    expect(again.ok && posted.ok && again.billId).toBe(posted.ok ? posted.billId : "");
    expect(accounting.bills).toHaveLength(1);
  });

  it("keeps a printed total that does not match the lines", async () => {
    const { validated, decision } = await evaluate(document({ total: "12.00" }));
    expect(decision.route).toBe("exception");
    expect(validated.totalCents).toBe(1200);
    expect(codes(decision)).toContain("total_mismatch");
  });

  it("blocks the same file and the same vendor plus number", async () => {
    const first = await evaluate(document());
    const sameFile = await evaluate(document(), [prior(first.validated, first.fileHash)]);
    expect(sameFile.decision.status).toBe("duplicate");
    expect(codes(sameFile.decision)).toContain("file_hash_duplicate");
    const sameKey = await evaluate(document(), [prior(first.validated, "other-hash", "other")]);
    expect(codes(sameKey.decision)).toContain("duplicate_invoice");
  });

  it("holds an unknown vendor, a low score, a large total, and a foreign currency", async () => {
    const unknown = await evaluate(document({ vendor: "Other Example", email: "ap@other.example.net", number: "DOC-2" }));
    expect(unknown.decision.route).toBe("approval");
    expect(codes(unknown.decision)).toContain("new_vendor");
    const low = await evaluate(document({ confidence: "0.40", number: "DOC-3" }));
    expect(codes(low.decision)).toContain("low_confidence");
    const large = await evaluate(
      document({
        number: "DOC-4",
        lines: [{ description: "Item", quantity: "1", unitPrice: "600.00", amount: "600.00", category: "software" }],
        subtotal: "600.00",
        total: "600.00",
      }),
    );
    expect(codes(large.decision)).toContain("over_auto_approve_limit");
    const foreign = await evaluate(document({ currency: "EUR", number: "DOC-5" }));
    expect(foreign.decision.route).toBe("exception");
    expect(codes(foreign.decision)).toContain("currency_mismatch");
  });

  it("refuses a non-invoice and a credit note", async () => {
    const receipt = await evaluate(document({ documentType: "receipt", isInvoice: false, number: "DOC-6" }));
    expect(codes(receipt.decision)).toEqual(["not_an_invoice"]);
    const credit = await evaluate(
      document({
        documentType: "credit_note",
        number: "DOC-7",
        lines: [{ description: "Item", quantity: "1", unitPrice: "-10.00", amount: "-10.00", category: "office_supplies" }],
        subtotal: "-10.00",
        total: "-10.00",
      }),
    );
    expect(credit.validated.totalCents).toBe(-1000);
    expect(codes(credit.decision)).toContain("credit_note_requires_manual_review");
  });
});

describe("rules", () => {
  it("uses integer cents", () => {
    expect(parseMoneyToCents("10.00")).toBe(1000);
    expect(decimalProductToCents("2", "5.00")).toBe(1000);
    expect(decimalProductToCents("3", "0.33")).toBe(99);
  });

  it("allows one cent of line drift and flags two", async () => {
    const close = validateExtraction(
      (
        await evaluate(
          document({
            lines: [{ description: "Item", quantity: "3", unitPrice: "0.33", amount: "1.00", category: "equipment" }],
            subtotal: "1.00",
            total: "1.00",
          }),
        )
      ).extraction,
      SETTINGS,
      NOW,
    );
    expect(close.issues.some((issue) => issue.code === "line_amount_mismatch")).toBe(false);
    const off = await evaluate(
      document({
        number: "DOC-8",
        lines: [{ description: "Item", quantity: "3", unitPrice: "0.33", amount: "1.02", category: "equipment" }],
        subtotal: "1.02",
        total: "1.02",
      }),
    );
    expect(codes(off.decision)).toContain("line_amount_mismatch");
    expect(off.validated.totalCents).toBe(102);
  });

  it("defaults a missing due date to Net 30 and still auto-posts", async () => {
    const { validated, decision } = await evaluate(document({ dueDate: undefined }));
    expect(validated.dueDate).toBe("2026-12-26");
    expect(decision.route).toBe("auto");
    expect(codes(decision)).toContain("due_date_defaulted");
  });

  it("treats the auto-approve limit as inclusive", async () => {
    const atLimit = await evaluate(
      document({
        number: "DOC-9",
        lines: [{ description: "Item", quantity: "1", unitPrice: "500.00", amount: "500.00", category: "professional_services" }],
        subtotal: "500.00",
        total: "500.00",
      }),
    );
    expect(atLimit.decision.route).toBe("approval");
    const under = await evaluate(
      document({
        number: "DOC-10",
        lines: [{ description: "Item", quantity: "1", unitPrice: "499.99", amount: "499.99", category: "professional_services" }],
        subtotal: "499.99",
        total: "499.99",
      }),
    );
    expect(under.decision.route).toBe("auto");
  });

  it("warns when the same vendor and amount use another number", async () => {
    const first = await evaluate(document());
    const near = checkDuplicates({
      fileHash: "another",
      dedupeKey: "example supplies|doc11",
      vendorNormalized: first.validated.vendorNormalized,
      invoiceNumberNormalized: "doc11",
      totalCents: first.validated.totalCents,
      invoiceDate: first.validated.invoiceDate,
      existing: [prior(first.validated, first.fileHash)],
    });
    expect(near.near?.id).toBe("prior");
  });

  it("matches a suffixed name and an alias", () => {
    expect(jaroWinkler("MARTHA", "MARHTA")).toBeCloseTo(0.961, 2);
    expect(normalizeVendorName("Example Supplies LLC")).toBe("example supplies");
    const auto = matchVendor({
      vendorName: "Example Supplies LLC",
      vendorEmail: null,
      vendors: [KNOWN],
      aliases: [],
      autoThreshold: 0.92,
      suggestThreshold: 0.75,
    });
    expect(auto.band).toBe("auto");
    const alias = matchVendor({
      vendorName: "Other Name",
      vendorEmail: null,
      vendors: [KNOWN],
      aliases: [{ aliasNormalized: normalizeVendorName("Other Name"), vendorId: KNOWN.id }],
      autoThreshold: 0.92,
      suggestThreshold: 0.75,
    });
    expect(alias.method).toBe("alias");
  });

  it("falls back one invalid settings field", () => {
    const stored = resolveSettings({ version: 4, json: { autoApproveLimit: "nope", minConfidence: 0.8, homeCurrency: "usd" } });
    expect(stored.fallbacks).toContain("autoApproveLimit");
    expect(stored.settings.autoApproveLimit).toBe(DEFAULT_SETTINGS.autoApproveLimit);
    expect(stored.settings.minConfidence).toBe(0.8);
    expect(EXPENSE_CATEGORIES).toHaveLength(13);
  });

  it("fails closed on the intake signature", async () => {
    const body = "{}";
    const secret = "local-test-secret-value";
    const timestamp = "1765000000";
    const signature = await signIntakeRequest(secret, timestamp, body);
    expect((await verifyIntakeSignature({ secret, timestamp, signature, body, nowSeconds: 1_765_000_100 })).ok).toBe(true);
    expect((await verifyIntakeSignature({ secret: undefined, timestamp, signature, body, nowSeconds: 1_765_000_100 })).ok).toBe(false);
    expect((await verifyIntakeSignature({ secret, timestamp, signature, body, nowSeconds: 1_765_000_301 })).ok).toBe(false);
    expect(timingSafeEqual(signature, `${signature}x`)).toBe(false);
    expect(senderAllowed("Person <ap@example.com>", [])).toBe(false);
    expect(senderAllowed("Person <ap@example.com>", ["ap@example.com"])).toBe(true);
    expect(emailAuthOk("mx.example.com; spf=pass; dkim=pass")).toBe(true);
    expect(emailAuthOk("mx.example.com; spf=fail; dkim=pass")).toBe(false);
    expect(selectAttachment([{ mimeType: "image/png" }, { mimeType: "application/pdf" }])).toMatchObject({ index: 1, kind: "pdf" });
  });

  it("backs off on 429 and stops on 400", async () => {
    const delays: number[] = [];
    let calls = 0;
    await withRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw new ProviderHttpError(429, "slow down");
        return "ok";
      },
      { maxAttempts: 4, baseDelayMs: 10, sleep: async (ms) => void delays.push(ms) },
    );
    expect(delays).toEqual([10, 20]);
    const accounting = createMemoryAccountingProvider([KNOWN]);
    accounting.failNext(400, 5);
    const { validated, vendorMatch } = await evaluate(document());
    const posted = await postWithRetries({
      accounting,
      draft: buildBillDraft({ validated, vendorMatch, settings: SETTINGS, invoiceId: "x", policyVersion: 1 }),
      idempotencyKey: "once",
      existingBillId: null,
      existingVendorId: KNOWN.id,
      attachment: null,
      maxAttempts: 3,
      baseDelayMs: 5,
      sleep: async () => undefined,
    });
    expect(posted.ok).toBe(false);
    if (!posted.ok) expect(posted.attempts).toBe(1);
  });

  it("stops after repeated 503 responses", async () => {
    const accounting = createMemoryAccountingProvider([KNOWN]);
    accounting.failNext(503, 20);
    const { validated, vendorMatch } = await evaluate(document());
    const posted = await postWithRetries({
      accounting,
      draft: buildBillDraft({ validated, vendorMatch, settings: SETTINGS, invoiceId: "x", policyVersion: 1 }),
      idempotencyKey: "dead",
      existingBillId: null,
      existingVendorId: KNOWN.id,
      attachment: null,
      maxAttempts: 3,
      baseDelayMs: 1,
      sleep: async () => undefined,
    });
    expect(posted.ok).toBe(false);
    if (!posted.ok) expect(posted.attempts).toBe(3);
  });

  it("tells the model not to recompute", () => {
    expect(buildExtractionPrompt()).toContain("Never recompute");
    expect(buildExtractionPrompt()).toContain(PROMPT_VERSION);
    expect(extractionJsonSchema.properties.total.type).toEqual(["string", "null"]);
  });

  it("does not import a runtime", () => {
    const files = walk(join(import.meta.dirname, "..", "src")).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));
    for (const file of files) {
      expect(readFileSync(file, "utf8")).not.toMatch(/cloudflare:|from ["']hono|from ["']wrangler/);
    }
  });
});

function walk(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}
