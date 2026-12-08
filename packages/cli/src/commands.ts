import {
  ExtractionError,
  assertNotProductionQuickBooks,
  buildBillDraft,
  buildExtractionPrompt,
  checkDuplicates,
  createQboProvider,
  createSyntheticExtractor,
  decideRoute,
  idempotencyKeyFor,
  matchVendor,
  normalizeVendorName,
  parseExtraction,
  postWithRetries,
  safeFilename,
  sha256Hex,
  validateExtraction,
  extractionJsonSchema,
  PROMPT_VERSION,
  type AccountingProvider,
  type RouteDecision,
} from "@apagent/core";
import {
  addAlias,
  applyDecision,
  auditHead,
  createLedgerMockProvider,
  getInvoice,
  listAliases,
  listApprovals,
  listDeadLetters,
  listEvents,
  listExisting,
  listInvoices,
  listLines,
  listVendors,
  markPostFailed,
  markPosted,
  openLedger,
  recordSettings,
  recordSlack,
  rememberRequestId,
  saveInvoice,
  upsertVendor,
  verifyLedger,
  type InvoiceRecord,
  type InvoiceStatus,
  type Ledger,
} from "@apagent/ledger-sqlite";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { renderSlackCard } from "./card.js";
import { isDemoScenario, writeDemoInvoice } from "./demo.js";
import { CliError } from "./errors.js";
import { withPostLock } from "./lock.js";
import { loadSettings, type ApSettings } from "./settings.js";
import { ensureAccessToken, readTokenFile, resolveTokenPath } from "./tokens.js";

export type Runtime = {
  home: string;
  now: () => Date;
  fetchImpl: typeof fetch;
  cwd: string;
  stdin?: string;
  sleep?: (ms: number) => Promise<void>;
  baseDelayMs?: number;
  lockTimeoutMs?: number;
  /** Test seam. The argv parser never sets this. */
  provider?: AccountingProvider;
};

export type Flags = Map<string, string>;

const MAX_PDF = 8 * 1024 * 1024;
const OPEN = new Set(["pending_approval", "approved", "exception", "dead_letter"]);

function iso(now: Date): string {
  return now.toISOString();
}

function flag(flags: Flags, name: string): string | undefined {
  const value = flags.get(name);
  return value === undefined || value.length === 0 ? undefined : value;
}

function requireFlag(flags: Flags, name: string): string {
  const value = flag(flags, name);
  if (!value) throw new CliError("usage", `--${name} is required`);
  return value;
}

function invoiceId(value: string): string {
  if (!/^AP-\d{4,}$/.test(value)) throw new CliError("invalid_invoice", "invoice id must look like AP-0001");
  return value;
}

async function using<T>(home: string, now: string, fn: (ledger: Ledger) => Promise<T>): Promise<T> {
  const ledger = openLedger(home, now);
  try {
    return await fn(ledger);
  } finally {
    ledger.close();
  }
}

function summary(invoice: InvoiceRecord) {
  return {
    id: invoice.id,
    status: invoice.status,
    route: invoice.route,
    vendorName: invoice.vendorName,
    invoiceNumber: invoice.invoiceNumber,
    invoiceDate: invoice.invoiceDate,
    dueDate: invoice.dueDate,
    currency: invoice.currency,
    totalCents: invoice.totalCents,
    confidence: invoice.confidence,
    duplicateOf: invoice.duplicateOf,
    billId: invoice.billId,
    docNumber: invoice.docNumber,
    requestId: invoice.requestId,
    submitter: invoice.submitter,
    approvedBy: invoice.approvedBy,
    policyVersion: invoice.policyVersion,
    createdAt: invoice.createdAt,
    updatedAt: invoice.updatedAt,
  };
}

function readInput(flags: Flags, stdin: string | undefined): unknown | undefined {
  const file = flag(flags, "file");
  const text = file ? readFileSync(file, "utf8") : stdin;
  if (text === undefined) return undefined;
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    throw new CliError("invalid_json", "input is not valid JSON");
  }
}

function ledgerStatus(decision: RouteDecision): InvoiceStatus {
  if (decision.status === "ready_to_post") return "approved";
  if (decision.status === "pending_approval") return "pending_approval";
  if (decision.status === "duplicate") return "duplicate";
  return "exception";
}

async function storePdf(home: string, source: string): Promise<{ fileHash: string; filePath: string; bytes: Uint8Array }> {
  const absolute = resolve(source);
  if (!existsSync(absolute)) throw new CliError("missing_pdf", "PDF path does not exist");
  const bytes = new Uint8Array(readFileSync(absolute));
  mkdirSync(join(home, "files"), { recursive: true, mode: 0o700 });
  if (bytes.byteLength > MAX_PDF) throw new CliError("payload_too_large", "PDF is larger than 8MB");
  if (bytes.byteLength < 5 || bytes[0] !== 0x25) throw new CliError("not_a_pdf", "file is not a PDF");
  const fileHash = await sha256Hex(bytes);
  const filePath = join(home, "files", `${fileHash}.pdf`);
  if (resolve(absolute) !== resolve(filePath) && !existsSync(filePath)) {
    copyFileSync(absolute, filePath);
  }
  chmodSync(filePath, 0o600);
  return { fileHash, filePath, bytes };
}

export function commandSchema(): unknown {
  return {
    ok: true,
    promptVersion: PROMPT_VERSION,
    prompt: buildExtractionPrompt(),
    jsonSchema: extractionJsonSchema,
  };
}

export async function commandValidate(runtime: Runtime, flags: Flags): Promise<unknown> {
  const body = readInput(flags, runtime.stdin);
  if (body === undefined) throw new CliError("missing_input", "validate reads extraction JSON from --file or stdin");
  const loaded = loadSettings(runtime.home);
  let extraction;
  try {
    extraction = parseExtraction(body);
  } catch (error) {
    if (error instanceof ExtractionError) throw new CliError("invalid_extraction", error.message);
    throw error;
  }
  const validated = validateExtraction(extraction, loaded.settings.policy, runtime.now());
  return {
    ok: true,
    valid: !validated.issues.some((issue) => issue.severity === "error"),
    issues: validated.issues,
    vendorName: validated.vendorName,
    invoiceNumber: validated.invoiceNumber,
    currency: validated.currency,
    invoiceDate: validated.invoiceDate,
    dueDate: validated.dueDate,
    totalCents: validated.totalCents,
    subtotalCents: validated.subtotalCents,
    taxCents: validated.taxCents,
    shippingCents: validated.shippingCents,
    confidence: validated.confidence,
    dedupeKey: validated.dedupeKey,
    fallbacks: loaded.settings.fallbacks,
  };
}

type CheckBody = {
  extraction?: unknown;
  pdfPath?: string;
  submitter?: string;
  source?: string;
  filename?: string;
};

function checkBody(value: unknown): CheckBody {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CliError("invalid_json", "check input must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  if ("is_invoice" in record) return { extraction: value };
  return {
    extraction: record.extraction,
    pdfPath: typeof record.pdfPath === "string" ? record.pdfPath : undefined,
    submitter: typeof record.submitter === "string" ? record.submitter : undefined,
    source: typeof record.source === "string" ? record.source : undefined,
    filename: typeof record.filename === "string" ? record.filename : undefined,
  };
}

export async function commandCheck(runtime: Runtime, flags: Flags): Promise<unknown> {
  const raw = readInput(flags, runtime.stdin);
  const body = raw === undefined ? {} : checkBody(raw);
  if (flag(flags, "pdf")) body.pdfPath = flag(flags, "pdf");
  if (flag(flags, "submitter")) body.submitter = flag(flags, "submitter");
  if (flag(flags, "source")) body.source = flag(flags, "source");
  if (!body.pdfPath) throw new CliError("missing_pdf", "check needs --pdf or pdfPath");
  const pdfPath = body.pdfPath;
  const nowDate = runtime.now();
  const now = iso(nowDate);
  const stored = await storePdf(runtime.home, pdfPath);
  let extraction;
  try {
    extraction = body.extraction
      ? parseExtraction(body.extraction)
      : await createSyntheticExtractor().extract({
          bytes: stored.bytes,
          mediaType: "application/pdf",
          filename: body.filename ?? basename(pdfPath),
        });
  } catch (error) {
    if (error instanceof ExtractionError) {
      throw new CliError("invalid_extraction", `${error.message}. Pass extraction JSON for a real PDF.`);
    }
    throw error;
  }
  return using(runtime.home, now, async (ledger) => {
    const loaded = loadSettings(runtime.home);
    const version = await recordSettings(ledger.db, loaded.raw, now);
    if (loaded.settings.requireApproverNotSubmitter && !body.submitter?.trim()) {
      throw new CliError("submitter_required", "check needs a submitter when the approver must differ from them");
    }
    const validated = validateExtraction(extraction, loaded.settings.policy, nowDate);
    const vendors = listVendors(ledger.db);
    const vendorMatch = matchVendor({
      vendorName: extraction.vendor_name,
      vendorEmail: extraction.vendor_email,
      vendors,
      aliases: listAliases(ledger.db),
      autoThreshold: loaded.settings.policy.vendorAutoMatchThreshold,
      suggestThreshold: loaded.settings.policy.vendorSuggestThreshold,
    });
    const duplicate = checkDuplicates({
      fileHash: stored.fileHash,
      dedupeKey: validated.dedupeKey,
      vendorNormalized: validated.vendorNormalized,
      invoiceNumberNormalized: validated.invoiceNumberNormalized,
      totalCents: validated.totalCents,
      invoiceDate: validated.invoiceDate,
      existing: listExisting(ledger.db),
      nearDays: loaded.settings.policy.nearDuplicateDays,
    });
    let decision = decideRoute({
      validated,
      vendorMatch,
      duplicate,
      settings: loaded.settings.policy,
    });
    if (decision.route === "auto" && !loaded.settings.autoPost) {
      decision = {
        route: "approval",
        status: "pending_approval",
        issues: [
          ...decision.issues,
          {
            code: "auto_post_disabled",
            severity: "info",
            message: "Auto-post is off; a human must approve",
          },
        ],
      };
    }
    const saved = await saveInvoice(ledger.db, {
      now,
      fileHash: stored.fileHash,
      filePath: stored.filePath,
      filename: safeFilename(body.filename ?? basename(pdfPath)),
      contentType: "application/pdf",
      source: body.source?.trim() || "cli",
      submitter: body.submitter?.trim() || null,
      extractionJson: JSON.stringify(extraction),
      vendorName: validated.vendorName,
      vendorNormalized: validated.vendorNormalized,
      vendorEmail: validated.vendorEmail,
      invoiceNumber: validated.invoiceNumber,
      invoiceNumberNormalized: validated.invoiceNumberNormalized,
      dedupeKey: validated.dedupeKey,
      invoiceDate: validated.invoiceDate,
      dueDate: validated.dueDate,
      currency: validated.currency,
      totalCents: validated.totalCents,
      subtotalCents: validated.subtotalCents,
      taxCents: validated.taxCents,
      shippingCents: validated.shippingCents,
      confidence: validated.confidence,
      poNumber: validated.poNumber,
      route: decision.route,
      status: ledgerStatus(decision),
      issues: decision.issues,
      policyVersion: version,
      promptVersion: PROMPT_VERSION,
      vendorMatch,
      duplicateOf: duplicate.fileHash?.id ?? duplicate.exactKey?.id ?? duplicate.near?.id ?? null,
      lines: validated.lines,
    });
    return {
      ok: true,
      invoice: summary(saved),
      issues: saved.issues,
      duplicate: {
        fileHash: duplicate.fileHash?.id ?? null,
        exactKey: duplicate.exactKey?.id ?? null,
        near: duplicate.near?.id ?? null,
      },
      vendorMatch: saved.vendorMatch,
      route: saved.route,
      status: saved.status,
      policyVersion: saved.policyVersion,
      promptVersion: PROMPT_VERSION,
      fallbacks: loaded.settings.fallbacks,
    };
  });
}

function assertApprover(settings: ApSettings, invoice: InvoiceRecord, actor: string): void {
  const name = actor.trim();
  if (name.length < 2 || name.length > 200) throw new CliError("actor_required", "approver is required");
  const allowed = new Set(settings.approvers.map((item) => item.trim().toLowerCase()));
  if (!allowed.has(name.toLowerCase())) {
    throw new CliError("approver_not_allowlisted", "approver is not on the allowlist");
  }
  if (!settings.requireApproverNotSubmitter) return;
  if (!invoice.submitter) {
    throw new CliError("submitter_unknown", "invoice has no submitter, so it cannot be decided");
  }
  if (invoice.submitter.trim().toLowerCase() === name.toLowerCase()) {
    throw new CliError("approver_must_differ_from_submitter", "approver must differ from the submitter");
  }
}

export async function commandDecide(runtime: Runtime, flags: Flags): Promise<unknown> {
  const id = invoiceId(requireFlag(flags, "invoice"));
  const action = requireFlag(flags, "action");
  if (action !== "approve" && action !== "reject") {
    throw new CliError("usage", "--action must be approve or reject");
  }
  const by = requireFlag(flags, "by");
  const reason = flag(flags, "reason") ?? null;
  if (action === "reject" && !reason?.trim()) throw new CliError("reason_required", "reject needs --reason");
  const now = iso(runtime.now());
  return using(runtime.home, now, async (ledger) => {
    const loaded = loadSettings(runtime.home);
    const invoice = getInvoice(ledger.db, id);
    if (!invoice) throw new CliError("not_found", `invoice ${id} was not found`);
    assertApprover(loaded.settings, invoice, by);
    const saved = await applyDecision(ledger.db, {
      id,
      action,
      actor: by.trim(),
      reason: reason?.trim() ?? null,
      now,
    });
    return {
      ok: true,
      invoice: summary(saved),
      action,
      by: by.trim(),
      fallbacks: loaded.settings.fallbacks,
    };
  });
}

async function accountingProvider(
  runtime: Runtime,
  ledger: Ledger,
  settings: ApSettings,
  now: Date,
): Promise<AccountingProvider> {
  if (runtime.provider) return runtime.provider;
  if (settings.accounting.mode !== "qbo_sandbox") {
    return createLedgerMockProvider(ledger.db, () => iso(runtime.now()));
  }
  assertNotProductionQuickBooks("sandbox");
  const tokenPath = resolveTokenPath(runtime.home, settings.accounting.tokenFile);
  if (!existsSync(tokenPath)) {
    throw new CliError("token_missing", "accounting mode is qbo_sandbox but the token file is missing");
  }
  const current = readTokenFile(tokenPath);
  if (settings.accounting.realmId && settings.accounting.realmId !== current.realmId) {
    throw new CliError("realm_mismatch", "settings realmId does not match the token file");
  }
  const fresh = await ensureAccessToken(tokenPath, current, runtime.fetchImpl, now);
  if (!fresh.accessToken) throw new CliError("token_refresh_failed", "quickbooks token refresh failed");
  return createQboProvider({
    realmId: fresh.realmId,
    accessToken: fresh.accessToken,
    fetch: runtime.fetchImpl,
  });
}

export async function commandPost(runtime: Runtime, flags: Flags): Promise<unknown> {
  const id = invoiceId(requireFlag(flags, "invoice"));
  const nowDate = runtime.now();
  const now = iso(nowDate);
  return withPostLock(runtime.home, () =>
    using(runtime.home, now, async (ledger) => {
      const existing = getInvoice(ledger.db, id);
      if (!existing) throw new CliError("not_found", `invoice ${id} was not found`);
      if (existing.status === "posted") {
        return {
          ok: true,
          idempotent: true,
          provider: "stored",
          invoice: summary(existing),
        };
      }
      const loaded = loadSettings(runtime.home);
      if (loaded.settings.accounting.mode === "qbo_sandbox" && !runtime.provider) {
        const placeholders = Object.values(loaded.settings.policy.categoryAccounts).filter((account) =>
          account.startsWith("local:"),
        );
        if (placeholders.length > 0) {
          throw new CliError(
            "account_placeholders",
            "account map still uses local: placeholders; set QuickBooks account ids before posting",
          );
        }
        const tokenPath = resolveTokenPath(runtime.home, loaded.settings.accounting.tokenFile);
        if (!existsSync(tokenPath)) {
          throw new CliError("token_missing", "accounting mode is qbo_sandbox but the token file is missing");
        }
      }
      const provider = await accountingProvider(runtime, ledger, loaded.settings, nowDate);
      const invoice = getInvoice(ledger.db, id);
      if (!invoice) throw new CliError("not_found", `invoice ${id} was not found`);
      if (invoice.status !== "approved" && invoice.status !== "dead_letter") {
        throw new CliError("invalid_transition", `cannot post an invoice in status ${invoice.status}`);
      }
      if (!invoice.extractionJson) throw new CliError("extraction_missing", "invoice has no stored extraction");
      let extraction;
      try {
        extraction = parseExtraction(JSON.parse(invoice.extractionJson) as unknown);
      } catch (error) {
        if (error instanceof ExtractionError) throw new CliError("invalid_extraction", error.message);
        throw error;
      }
      const validated = validateExtraction(extraction, loaded.settings.policy, nowDate);
      const errors = validated.issues.filter((issue) => issue.severity === "error");
      if (errors.length > 0) {
        const failed = await markPostFailed(ledger.db, {
          id,
          retryable: false,
          code: errors[0]?.code ?? "validation_failed",
          message: errors[0]?.message ?? "validation failed",
          attempts: 1,
          billId: null,
          vendorId: null,
          requestId: invoice.requestId,
          now,
        });
        throw new CliError(errors[0]?.code ?? "validation_failed", failed.issues[0]?.message ?? errors[0]?.message ?? "validation failed");
      }
      for (const vendor of await provider.listVendors()) {
        upsertVendor(ledger.db, {
          id: vendor.id,
          displayName: vendor.displayName,
          normalizedName: normalizeVendorName(vendor.displayName),
          email: vendor.email,
          source: provider.name,
          now,
        });
      }
      const vendorMatch = matchVendor({
        vendorName: extraction.vendor_name,
        vendorEmail: extraction.vendor_email,
        vendors: listVendors(ledger.db),
        aliases: listAliases(ledger.db),
        autoThreshold: loaded.settings.policy.vendorAutoMatchThreshold,
        suggestThreshold: loaded.settings.policy.vendorSuggestThreshold,
      });
      if (invoice.accountingVendorId && vendorMatch.band === "none") {
        const known = listVendors(ledger.db).find((vendor) => vendor.id === invoice.accountingVendorId);
        if (known) {
          vendorMatch.band = "auto";
          vendorMatch.vendor = known;
          vendorMatch.score = 1;
          vendorMatch.method = "alias";
        }
      }
      const draft = buildBillDraft({
        validated,
        vendorMatch,
        settings: loaded.settings.policy,
        invoiceId: invoice.id,
        policyVersion: invoice.policyVersion ?? 0,
      });
      if (provider.name === "qbo" && draft.lines.some((line) => line.accountId.startsWith("local:"))) {
        throw new CliError(
          "account_placeholders",
          "account map still uses local: placeholders; set QuickBooks account ids before posting",
        );
      }
      if (!invoice.filePath || !existsSync(invoice.filePath)) {
        throw new CliError("missing_pdf", "the stored PDF is missing");
      }
      const requestId = invoice.requestId ?? (await idempotencyKeyFor(validated.dedupeKey ?? invoice.id));
      await rememberRequestId(ledger.db, invoice.id, requestId, now);
      const bytes = new Uint8Array(readFileSync(invoice.filePath));
      const result = await postWithRetries({
        accounting: provider,
        draft,
        idempotencyKey: requestId,
        existingBillId: invoice.billId,
        existingVendorId: invoice.accountingVendorId ?? draft.vendorId,
        attachment: { filename: invoice.filename, contentType: invoice.contentType, bytes },
        maxAttempts: loaded.settings.policy.maxPostAttempts,
        baseDelayMs: runtime.baseDelayMs ?? 200,
        sleep: runtime.sleep,
      });
      if (!result.ok) {
        await markPostFailed(ledger.db, {
          id,
          retryable: result.retryable,
          code: result.code,
          message: result.message,
          attempts: result.attempts,
          billId: result.billId,
          vendorId: result.vendorId,
          requestId,
          now: iso(runtime.now()),
        });
        throw new CliError(result.code, result.message);
      }
      if (result.vendorId) {
        upsertVendor(ledger.db, {
          id: result.vendorId,
          displayName: draft.vendorDisplayName,
          normalizedName: normalizeVendorName(draft.vendorDisplayName),
          email: draft.vendorEmail,
          source: provider.name,
          now: iso(runtime.now()),
        });
        if (validated.vendorNormalized && vendorMatch.band !== "auto") {
          addAlias(ledger.db, validated.vendorNormalized, result.vendorId, iso(runtime.now()));
        }
      }
      const posted = await markPosted(ledger.db, {
        id,
        billId: result.billId,
        docNumber: draft.docNumber,
        requestId,
        vendorId: result.vendorId,
        attachmentId: result.attachmentId,
        now: iso(runtime.now()),
        actor: "apctl",
      });
      return {
        ok: true,
        idempotent: false,
        provider: provider.name,
        attempts: result.attempts,
        attachmentId: result.attachmentId,
        invoice: summary(posted),
      };
    }),
  runtime.lockTimeoutMs ?? 15_000);
}

export async function commandLedger(runtime: Runtime, sub: string | undefined, flags: Flags): Promise<unknown> {
  const now = iso(runtime.now());
  if (sub === "list") {
    return using(runtime.home, now, async (ledger) => ({
      ok: true,
      invoices: listInvoices(ledger.db).map(summary),
    }));
  }
  if (sub === "show") {
    const id = invoiceId(requireFlag(flags, "invoice"));
    return using(runtime.home, now, async (ledger) => {
      const invoice = getInvoice(ledger.db, id);
      if (!invoice) throw new CliError("not_found", `invoice ${id} was not found`);
      return {
        ok: true,
        invoice,
        lines: listLines(ledger.db, id),
        approvals: listApprovals(ledger.db, id),
        events: listEvents(ledger.db, id).map((event) => ({
          seq: event.seq,
          actor: event.actor,
          action: event.action,
          payloadHash: event.payloadHash,
          prevHash: event.prevHash,
          rowHash: event.rowHash,
          policyVersion: event.policyVersion,
          promptVersion: event.promptVersion,
          createdAt: event.createdAt,
          payload: JSON.parse(event.payloadJson) as unknown,
        })),
        deadLetters: listDeadLetters(ledger.db, id),
      };
    });
  }
  if (sub === "verify") {
    return using(runtime.home, now, async (ledger) => {
      const result = await verifyLedger(ledger.db);
      if (!result.ok) {
        throw new CliError("chain_broken", result.message);
      }
      return { ok: true, events: result.events, headHash: result.headHash };
    });
  }
  throw new CliError("usage", "ledger needs list, show, or verify");
}

function counts(invoices: readonly InvoiceRecord[], key: "route" | "status"): Record<string, number> {
  const out: Record<string, number> = {};
  for (const invoice of invoices) {
    const value = invoice[key] ?? "none";
    out[value] = (out[value] ?? 0) + 1;
  }
  return out;
}

export async function commandDigest(runtime: Runtime, flags: Flags): Promise<unknown> {
  const sinceText = requireFlag(flags, "since");
  const now = runtime.now();
  const sinceMs = Date.parse(sinceText);
  if (!Number.isFinite(sinceMs)) throw new CliError("invalid_since", "--since must be a date");
  if (sinceMs > now.getTime()) throw new CliError("invalid_since", "--since is in the future");
  return using(runtime.home, iso(now), async (ledger) => {
    const invoices = listInvoices(ledger.db);
    const inWindow = invoices.filter((invoice) => Date.parse(invoice.createdAt) >= sinceMs);
    const posted = inWindow.filter((invoice) => invoice.status === "posted");
    const pendingOver24h = invoices
      .filter((invoice) => invoice.status === "pending_approval")
      .map((invoice) => ({ invoice, ageHours: (now.getTime() - Date.parse(invoice.createdAt)) / 3_600_000 }))
      .filter((item) => item.ageHours > 24)
      .map((item) => ({
        id: item.invoice.id,
        vendorName: item.invoice.vendorName,
        totalCents: item.invoice.totalCents,
        ageHours: Math.round(item.ageHours * 10) / 10,
      }));
    const oldest = invoices
      .filter((invoice) => OPEN.has(invoice.status))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
    const head = auditHead(ledger.db);
    return {
      ok: true,
      since: new Date(sinceMs).toISOString(),
      countsByRoute: { auto: 0, approval: 0, exception: 0, ...counts(inWindow, "route") },
      countsByStatus: counts(inWindow, "status"),
      pendingOver24h,
      exceptions: inWindow.filter((invoice) => invoice.status === "exception" || invoice.status === "dead_letter").length,
      postedCount: posted.length,
      postedTotalCents: posted.reduce((sum, invoice) => sum + (invoice.totalCents ?? 0), 0),
      oldestOpen: oldest
        ? {
            id: oldest.id,
            status: oldest.status,
            vendorName: oldest.vendorName,
            createdAt: oldest.createdAt,
            ageHours: Math.round(((now.getTime() - Date.parse(oldest.createdAt)) / 3_600_000) * 10) / 10,
          }
        : null,
      auditHeadHash: head.headHash,
      auditEventCount: head.events,
    };
  });
}

export async function commandDemo(flags: Flags): Promise<unknown> {
  const scenario = requireFlag(flags, "scenario");
  if (!isDemoScenario(scenario)) {
    throw new CliError("usage", "--scenario must be happy, over_limit, duplicate, new_vendor, math_error, or not_invoice");
  }
  const out = requireFlag(flags, "out");
  const written = await writeDemoInvoice(scenario, out);
  return { ok: true, ...written };
}

export async function commandSlack(runtime: Runtime, flags: Flags): Promise<unknown> {
  const id = invoiceId(requireFlag(flags, "invoice"));
  const channel = flag(flags, "channel");
  const ts = flag(flags, "ts");
  if ((channel && !ts) || (!channel && ts)) {
    throw new CliError("usage", "--channel and --ts are set together");
  }
  const now = iso(runtime.now());
  return using(runtime.home, now, async (ledger) => {
    let invoice = getInvoice(ledger.db, id);
    if (!invoice) throw new CliError("not_found", `invoice ${id} was not found`);
    if (channel && ts) invoice = await recordSlack(ledger.db, { id, channel, ts, now });
    const text = renderSlackCard(invoice, listLines(ledger.db, id));
    return {
      ok: true,
      invoiceId: invoice.id,
      channel: invoice.slackChannel,
      ts: invoice.slackTs,
      text,
    };
  });
}

export function commandHelp(): unknown {
  return {
    ok: true,
    tool: "apctl",
    home: "AP_HOME or --home, default ~/.ap-agent",
    commands: [
      "schema",
      "validate [--file extraction.json]",
      "check [--file payload.json | --pdf path] [--submitter user] [--source name]",
      "decide --invoice <id> --action approve|reject --by <user> [--reason text]",
      "post --invoice <id>",
      "ledger list",
      "ledger show --invoice <id>",
      "ledger verify",
      "digest --since <iso>",
      "demo-invoice --scenario happy|over_limit|duplicate|new_vendor|math_error|not_invoice --out <path>",
      "slack-card --invoice <id> [--channel id --ts ts]",
    ],
  };
}
