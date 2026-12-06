import {
  DuplicateKeyError,
  type InvoiceRow,
  type InvoiceStore,
} from "./store.js";
import type { ObjectStore } from "./objects.js";
import {
  ExtractionError,
  PROMPT_VERSION,
  RetryableError,
  buildBillDraft,
  canonicalJson,
  checkDuplicates,
  decideRoute,
  deterministicId,
  idempotencyKeyFor,
  isRetryableError,
  matchVendor,
  parseExtraction,
  postWithRetries,
  safeFilename,
  sha256Hex,
  validateExtraction,
  withRetry,
  type AccountingProvider,
  type Extractor,
  type Issue,
  type ResolvedSettings,
  type VendorMatch,
} from "@apagent/core";

export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;

export type AttemptOptions = {
  maxAttempts: number;
  throwRetryable: boolean;
};

export type RunnerDeps = {
  store: InvoiceStore;
  objects: ObjectStore;
  accounting: AccountingProvider;
  extractor: Extractor;
  settings: ResolvedSettings;
  now: () => Date;
  sleep?: (ms: number) => Promise<void>;
};

export type IntakeInput = {
  bytes: Uint8Array;
  filename: string;
  contentType: string;
  source: string;
  submitter: string | null;
  messageId: string | null;
  requestId?: string;
  executionMode: "inline" | "workflow";
  ignoredAttachments?: number;
  startWorkflow?: (invoiceId: string) => Promise<void>;
};

const INLINE_ATTEMPTS: AttemptOptions = { maxAttempts: 3, throwRetryable: false };

function nowIso(deps: RunnerDeps): string {
  return deps.now().toISOString();
}

async function record(
  deps: RunnerDeps,
  invoiceId: string | null,
  actor: string,
  action: string,
  payload: unknown,
): Promise<void> {
  const payloadJson = canonicalJson(payload);
  await deps.store.appendEvent({
    invoiceId,
    actor,
    action,
    payloadJson,
    payloadHash: await sha256Hex(payloadJson),
    now: nowIso(deps),
  });
}

async function mustInvoice(store: InvoiceStore, id: string): Promise<InvoiceRow> {
  const invoice = await store.getInvoice(id);
  if (!invoice) throw new Error(`invoice ${id} not found`);
  return invoice;
}

function issue(code: string, message: string): Issue {
  return { code, severity: "error", message };
}

export async function intakeDocument(deps: RunnerDeps, input: IntakeInput): Promise<InvoiceRow> {
  if (input.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new ExtractionError("attachment is larger than 8 MiB", false);
  }
  const fileHash = await sha256Hex(input.bytes);
  const identity = input.messageId ?? input.requestId ?? "";
  const id = await deterministicId(`${input.source}|${identity}|${fileHash}`);
  const inserted = await deps.store.insertReceived({
    id,
    fileHash,
    r2Key: `invoices/${id}/${safeFilename(input.filename)}`,
    filename: safeFilename(input.filename),
    contentType: input.contentType,
    source: input.source,
    submitter: input.submitter,
    messageId: input.messageId,
    executionMode: input.executionMode,
    now: nowIso(deps),
  });
  if (inserted.kind === "duplicate") {
    await record(deps, inserted.invoice.id, "system", "duplicate_received", {
      duplicateOf: inserted.duplicateOf.id,
      code: "file_hash_duplicate",
    });
    return inserted.invoice;
  }
  if (inserted.kind === "replay") {
    await record(deps, inserted.invoice.id, "system", "intake_replayed", { status: inserted.invoice.status });
    if (input.executionMode === "workflow" && inserted.invoice.status === "received") {
      await input.startWorkflow?.(inserted.invoice.id);
    }
    if (
      input.executionMode === "inline" &&
      (inserted.invoice.status === "received" || inserted.invoice.status === "extracting")
    ) {
      return processInline(deps, inserted.invoice.id);
    }
    return inserted.invoice;
  }
  const invoice = inserted.invoice;
  if (!invoice.r2Key) throw new Error("invoice is missing a storage key");
  await deps.objects.put(invoice.r2Key, input.bytes, input.contentType);
  await record(deps, invoice.id, input.submitter ?? "system", "invoice_received", {
    source: input.source,
    filename: invoice.filename,
    contentType: input.contentType,
    byteLength: input.bytes.byteLength,
    ignoredAttachments: input.ignoredAttachments ?? 0,
    executionMode: input.executionMode,
  });
  if (input.executionMode === "workflow") {
    await input.startWorkflow?.(invoice.id);
    return mustInvoice(deps.store, invoice.id);
  }
  return processInline(deps, invoice.id);
}

export async function processInline(deps: RunnerDeps, invoiceId: string): Promise<InvoiceRow> {
  const options: AttemptOptions = {
    maxAttempts: deps.settings.settings.maxPostAttempts || INLINE_ATTEMPTS.maxAttempts,
    throwRetryable: false,
  };
  const extracted = await runExtract(deps, invoiceId, options);
  if (!extracted.continue) return mustInvoice(deps.store, invoiceId);
  const decided = await runDecide(deps, invoiceId, options);
  if (decided.route === "auto" && decided.status === "approved") {
    return runPost(deps, invoiceId, "policy", options);
  }
  return decided;
}

export async function runExtract(
  deps: RunnerDeps,
  invoiceId: string,
  options: AttemptOptions,
): Promise<{ continue: boolean }> {
  const invoice = await mustInvoice(deps.store, invoiceId);
  if (await deps.store.getExtraction(invoiceId)) return { continue: true };
  if (invoice.status === "duplicate" || invoice.status === "exception" || invoice.status === "dead_letter") {
    return { continue: false };
  }
  await deps.store.updateInvoice(invoiceId, { status: "extracting" }, nowIso(deps));
  if (!invoice.r2Key) {
    await markException(deps, invoiceId, [issue("missing_file", "The file is not in storage")]);
    return { continue: false };
  }
  const file = await deps.objects.get(invoice.r2Key);
  if (!file) {
    await markException(deps, invoiceId, [issue("missing_file", "The file is not in storage")]);
    return { continue: false };
  }
  try {
    const extraction = await withRetry(
      () => deps.extractor.extract({ bytes: file.bytes, mediaType: invoice.contentType, filename: invoice.filename }),
      { maxAttempts: options.maxAttempts, baseDelayMs: 25, sleep: deps.sleep },
    );
    await deps.store.saveExtraction({
      invoiceId,
      model: deps.extractor.model,
      promptVersion: PROMPT_VERSION,
      rawJson: canonicalJson(extraction),
      now: nowIso(deps),
    });
    await record(deps, invoiceId, "system", "extracted", {
      model: deps.extractor.model,
      promptVersion: PROMPT_VERSION,
    });
    return { continue: true };
  } catch (error) {
    if (options.throwRetryable && isRetryableError(error)) throw error;
    if (isRetryableError(error)) {
      await writeDeadLetter(deps, invoiceId, "extract", error, options.maxAttempts);
      return { continue: false };
    }
    const message = error instanceof Error ? error.message : "extraction failed";
    await markException(deps, invoiceId, [issue("extraction_failed", message)]);
    return { continue: false };
  }
}

export async function runDecide(deps: RunnerDeps, invoiceId: string, options: AttemptOptions): Promise<InvoiceRow> {
  const invoice = await mustInvoice(deps.store, invoiceId);
  if (!["received", "extracting"].includes(invoice.status)) return invoice;
  const stored = await deps.store.getExtraction(invoiceId);
  if (!stored) {
    await markException(deps, invoiceId, [issue("extraction_missing", "No extraction is stored")]);
    return mustInvoice(deps.store, invoiceId);
  }
  let extraction;
  try {
    extraction = parseExtraction(JSON.parse(stored.rawJson) as unknown);
  } catch (error) {
    const message = error instanceof Error ? error.message : "extraction could not be read";
    await markException(deps, invoiceId, [issue("extraction_failed", message)]);
    return mustInvoice(deps.store, invoiceId);
  }
  const validated = validateExtraction(extraction, deps.settings.settings, deps.now());
  if (deps.settings.fallbacks.length > 0) {
    validated.issues.push({
      code: "settings_fallback",
      severity: "info",
      message: `Settings fell back on ${deps.settings.fallbacks.join(", ")}`,
    });
  }
  let vendorMatch: VendorMatch | null = null;
  if (!validated.issues.some((item) => item.severity === "error")) {
    try {
      const vendors = await withRetry(() => deps.accounting.listVendors(), {
        maxAttempts: options.maxAttempts,
        baseDelayMs: 25,
        sleep: deps.sleep,
      });
      const aliases = await deps.store.listAliases();
      vendorMatch = matchVendor({
        vendorName: extraction.vendor_name,
        vendorEmail: extraction.vendor_email,
        vendors,
        aliases,
        autoThreshold: deps.settings.settings.vendorAutoMatchThreshold,
        suggestThreshold: deps.settings.settings.vendorSuggestThreshold,
      });
    } catch (error) {
      if (options.throwRetryable && isRetryableError(error)) throw error;
      if (isRetryableError(error)) {
        await writeDeadLetter(deps, invoiceId, "vendor_lookup", error, options.maxAttempts);
        return mustInvoice(deps.store, invoiceId);
      }
      validated.issues.push(issue("vendor_lookup_failed", "Vendor lookup failed"));
    }
  }
  const duplicate = checkDuplicates({
    selfId: invoiceId,
    fileHash: invoice.fileHash,
    dedupeKey: validated.dedupeKey,
    vendorNormalized: validated.vendorNormalized,
    invoiceNumberNormalized: validated.invoiceNumberNormalized,
    totalCents: validated.totalCents,
    invoiceDate: validated.invoiceDate,
    existing: await deps.store.listExisting(),
    nearDays: deps.settings.settings.nearDuplicateDays,
  });
  const decision = decideRoute({
    validated,
    vendorMatch,
    duplicate,
    settings: deps.settings.settings,
  });
  await deps.store.saveLines(invoiceId, validated.lines);
  const status = decision.status === "ready_to_post" ? "approved" : decision.status;
  const patch = {
    status,
    route: decision.route,
    reasonsJson: JSON.stringify(decision.issues),
    policyVersion: deps.settings.version,
    dedupeKey: validated.dedupeKey,
    vendorName: validated.vendorName,
    vendorNormalized: validated.vendorNormalized,
    invoiceNumber: validated.invoiceNumber,
    invoiceNumberNormalized: validated.invoiceNumberNormalized,
    invoiceDate: validated.invoiceDate,
    dueDate: validated.dueDate,
    currency: validated.currency,
    totalCents: validated.totalCents,
    confidence: validated.confidence,
    poNumber: validated.poNumber,
    duplicateOf: duplicate.exactKey?.id ?? duplicate.fileHash?.id ?? null,
    approvedBy: decision.route === "auto" ? "policy" : null,
    accountingVendorId: vendorMatch?.vendor?.id ?? null,
  } as const;
  try {
    await deps.store.updateInvoice(invoiceId, patch, nowIso(deps));
  } catch (error) {
    if (!(error instanceof DuplicateKeyError)) throw error;
    const issues = [
      ...decision.issues,
      issue("duplicate_invoice", `Vendor and invoice number match ${error.existingId}`),
    ];
    await deps.store.updateInvoice(
      invoiceId,
      { ...patch, status: "duplicate", route: "exception", duplicateOf: error.existingId, reasonsJson: JSON.stringify(issues) },
      nowIso(deps),
    );
  }
  const saved = await mustInvoice(deps.store, invoiceId);
  await record(deps, invoiceId, "policy", "routed", {
    route: saved.route,
    status: saved.status,
    policyVersion: deps.settings.version,
    reasons: JSON.parse(saved.reasonsJson ?? "[]") as unknown,
  });
  return saved;
}

export async function runPost(
  deps: RunnerDeps,
  invoiceId: string,
  actor: string | null,
  options: AttemptOptions,
): Promise<InvoiceRow> {
  const invoice = await mustInvoice(deps.store, invoiceId);
  if (invoice.status === "posted") return invoice;
  if (invoice.status !== "approved" && invoice.status !== "dead_letter") return invoice;
  const stored = await deps.store.getExtraction(invoiceId);
  if (!stored) {
    await markException(deps, invoiceId, [issue("extraction_missing", "No extraction is stored")]);
    return mustInvoice(deps.store, invoiceId);
  }
  const extraction = parseExtraction(JSON.parse(stored.rawJson) as unknown);
  const validated = validateExtraction(extraction, deps.settings.settings, deps.now());
  if (validated.issues.some((item) => item.severity === "error")) {
    await markException(deps, invoiceId, validated.issues.filter((item) => item.severity === "error"));
    return mustInvoice(deps.store, invoiceId);
  }
  const vendors = await deps.accounting.listVendors();
  const vendorMatch = matchVendor({
    vendorName: extraction.vendor_name,
    vendorEmail: extraction.vendor_email,
    vendors,
    aliases: await deps.store.listAliases(),
    autoThreshold: deps.settings.settings.vendorAutoMatchThreshold,
    suggestThreshold: deps.settings.settings.vendorSuggestThreshold,
  });
  if (invoice.accountingVendorId && vendorMatch.band === "none") {
    const known = vendors.find((vendor) => vendor.id === invoice.accountingVendorId);
    if (known) {
      vendorMatch.band = "auto";
      vendorMatch.vendor = known;
      vendorMatch.method = "alias";
      vendorMatch.score = 1;
    }
  }
  const draft = buildBillDraft({
    validated,
    vendorMatch,
    settings: deps.settings.settings,
    invoiceId,
    policyVersion: invoice.policyVersion ?? deps.settings.version,
  });
  const file = invoice.r2Key ? await deps.objects.get(invoice.r2Key) : null;
  const result = await postWithRetries({
    accounting: deps.accounting,
    draft,
    idempotencyKey: await idempotencyKeyFor(validated.dedupeKey ?? invoiceId),
    existingBillId: invoice.billId,
    existingVendorId: invoice.accountingVendorId ?? draft.vendorId,
    attachment: file ? { filename: invoice.filename, contentType: invoice.contentType, bytes: file.bytes } : null,
    maxAttempts: options.maxAttempts,
    baseDelayMs: 25,
    sleep: deps.sleep,
  });
  if (result.vendorId || result.billId) {
    await deps.store.updateInvoice(
      invoiceId,
      { accountingVendorId: result.vendorId ?? invoice.accountingVendorId, billId: result.billId ?? invoice.billId },
      nowIso(deps),
    );
  }
  if (!result.ok) {
    if (result.retryable) {
      if (options.throwRetryable) throw new RetryableError(result.code);
      await writeDeadLetter(deps, invoiceId, "post", new Error(result.code), result.attempts);
      return mustInvoice(deps.store, invoiceId);
    }
    await markException(deps, invoiceId, [issue(result.code, result.message)]);
    return mustInvoice(deps.store, invoiceId);
  }
  if (validated.vendorNormalized && result.vendorId && vendorMatch.band !== "auto") {
    await deps.store.addAlias(validated.vendorNormalized, result.vendorId, nowIso(deps));
  }
  if (result.vendorId) {
    await deps.store.upsertVendor({
      id: result.vendorId,
      displayName: draft.vendorDisplayName,
      email: draft.vendorEmail,
      source: deps.accounting.name,
      now: nowIso(deps),
    });
  }
  const posted = await deps.store.updateInvoice(
    invoiceId,
    {
      status: "posted",
      billId: result.billId,
      accountingVendorId: result.vendorId,
      approvedBy: invoice.approvedBy ?? actor,
    },
    nowIso(deps),
  );
  await record(deps, invoiceId, actor ?? "system", "posted", {
    billId: result.billId,
    vendorId: result.vendorId,
    totalCents: result.totalCents,
    attachmentId: result.attachmentId,
  });
  if (result.attachmentError) {
    await record(deps, invoiceId, "system", "attachment_failed", { message: result.attachmentError });
  }
  return posted;
}

async function markException(deps: RunnerDeps, invoiceId: string, issues: Issue[]): Promise<void> {
  await deps.store.updateInvoice(
    invoiceId,
    { status: "exception", route: "exception", reasonsJson: JSON.stringify(issues) },
    nowIso(deps),
  );
  await record(deps, invoiceId, "system", "exception", { reasons: issues });
}

export async function writeDeadLetter(
  deps: RunnerDeps,
  invoiceId: string,
  step: string,
  error: unknown,
  attempts: number,
): Promise<void> {
  const message = error instanceof Error ? error.message : "step failed";
  await deps.store.insertDeadLetter({
    invoiceId,
    step,
    error: message.slice(0, 300),
    attempts,
    payloadJson: null,
    now: nowIso(deps),
  });
  await deps.store.updateInvoice(invoiceId, { status: "dead_letter", route: "exception" }, nowIso(deps));
  await record(deps, invoiceId, "system", "dead_lettered", { step, attempts, message: message.slice(0, 300) });
}

export function assertActor(actor: string, submitter: string | null): string | null {
  const name = actor.trim();
  if (name.length < 2 || name.length > 200) return "actor is required";
  if (submitter && name.toLowerCase() === submitter.trim().toLowerCase()) {
    return "approver_must_differ_from_submitter";
  }
  return null;
}
