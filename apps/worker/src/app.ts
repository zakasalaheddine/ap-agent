import { Hono, type Context } from "hono";
import { base64ToBytes, timingSafeEqual, verifyIntakeSignature } from "@apagent/core";
import { reviewPage } from "./review-page.js";
import {
  assertActor,
  intakeDocument,
  runPost,
  writeDeadLetter,
  type RunnerDeps,
} from "./runner.js";
import type { EventRow, InvoiceRow } from "./store.js";
import type { ValidatedLine } from "@apagent/core";

export type AppDeps = {
  runner: RunnerDeps;
  intakeSecret: string | undefined;
  reviewToken: string | undefined;
  executionMode: "inline" | "workflow";
  providerName: string;
  extractorName: string;
  startWorkflow?: (invoiceId: string) => Promise<void>;
  sendApproval?: (input: {
    invoiceId: string;
    decision: "approved" | "rejected";
    actor: string;
    reason: string | null;
  }) => Promise<void>;
};

const ALLOWED_TYPES = new Set(["application/pdf", "image/png", "image/jpeg", "image/webp", "image/gif"]);

function reasons(invoice: InvoiceRow): unknown[] {
  if (!invoice.reasonsJson) return [];
  try {
    const parsed = JSON.parse(invoice.reasonsJson) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function invoiceJson(
  invoice: InvoiceRow,
  extra?: { lines?: ValidatedLine[]; events?: EventRow[]; extraction?: unknown },
) {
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
    poNumber: invoice.poNumber,
    reasons: reasons(invoice),
    billId: invoice.billId,
    policyVersion: invoice.policyVersion,
    duplicateOf: invoice.duplicateOf,
    source: invoice.source,
    submitter: invoice.submitter,
    filename: invoice.filename,
    createdAt: invoice.createdAt,
    updatedAt: invoice.updatedAt,
    ...(extra ?? {}),
  };
}

function unauthorized(c: { json: (body: unknown, status?: number) => Response }): Response {
  return c.json({ error: "unauthorized" }, 401);
}

function reviewAllowed(deps: AppDeps, header: string | undefined): boolean {
  if (!deps.reviewToken || deps.reviewToken.length < 16) return false;
  const token = header?.toLowerCase().startsWith("bearer ") ? header.slice("bearer ".length).trim() : "";
  return timingSafeEqual(token, deps.reviewToken);
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();

  app.get("/health", (c) =>
    c.json({
      ok: true,
      provider: deps.providerName,
      extractor: deps.extractorName,
      executionMode: deps.executionMode,
    }),
  );

  app.get("/", (c) => c.html(reviewPage));
  app.get("/review", (c) => c.html(reviewPage));

  app.post("/api/test/invoices", async (c) => {
    const body = await c.req.text();
    const verdict = await verifyIntakeSignature({
      secret: deps.intakeSecret,
      timestamp: c.req.header("x-ap-timestamp") ?? null,
      signature: c.req.header("x-ap-signature") ?? null,
      body,
      nowSeconds: Math.floor(deps.runner.now().getTime() / 1000),
    });
    if (!verdict.ok) return unauthorized(c);
    let parsed: { filename?: unknown; contentType?: unknown; contentBase64?: unknown };
    try {
      parsed = JSON.parse(body) as typeof parsed;
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }
    if (typeof parsed.filename !== "string" || typeof parsed.contentType !== "string" || typeof parsed.contentBase64 !== "string") {
      return c.json({ error: "invalid_body" }, 400);
    }
    if (!ALLOWED_TYPES.has(parsed.contentType)) return c.json({ error: "unsupported_media" }, 415);
    if (parsed.contentBase64.length > 12_000_000) return c.json({ error: "payload_too_large" }, 413);
    let bytes: Uint8Array;
    try {
      bytes = base64ToBytes(parsed.contentBase64);
    } catch {
      return c.json({ error: "invalid_base64" }, 400);
    }
    if (bytes.byteLength > 8 * 1024 * 1024) return c.json({ error: "payload_too_large" }, 413);
    try {
      const invoice = await intakeDocument(deps.runner, {
        bytes,
        filename: parsed.filename,
        contentType: parsed.contentType,
        source: "test",
        submitter: "test-endpoint",
        messageId: null,
        requestId: crypto.randomUUID(),
        executionMode: deps.executionMode,
        startWorkflow: deps.startWorkflow,
      });
      const httpStatus = deps.executionMode === "workflow" && invoice.status === "received" ? 202 : 200;
      return c.json(invoiceJson(invoice), httpStatus);
    } catch (error) {
      const message = error instanceof Error ? error.message : "intake failed";
      console.error(JSON.stringify({ message: "intake_failed", error: message }));
      return c.json({ error: "intake_failed" }, 400);
    }
  });

  app.get("/api/invoices", async (c) => {
    const denied = guard(c, deps);
    if (denied) return denied;
    const invoices = await deps.runner.store.listInvoices();
    return c.json({ invoices: invoices.map((invoice) => invoiceJson(invoice)) });
  });

  app.get("/api/invoices/:id", async (c) => {
    const denied = guard(c, deps);
    if (denied) return denied;
    const invoice = await deps.runner.store.getInvoice(c.req.param("id") ?? "");
    if (!invoice) return c.json({ error: "not_found" }, 404);
    const extraction = await deps.runner.store.getExtraction(invoice.id);
    return c.json(
      invoiceJson(invoice, {
        lines: await deps.runner.store.listLines(invoice.id),
        events: await deps.runner.store.listEvents(invoice.id),
        extraction: extraction ? JSON.parse(extraction.rawJson) : null,
      }),
    );
  });

  app.get("/api/invoices/:id/file", async (c) => {
    const denied = guard(c, deps);
    if (denied) return denied;
    const invoice = await deps.runner.store.getInvoice(c.req.param("id") ?? "");
    if (!invoice?.r2Key) return c.json({ error: "not_found" }, 404);
    const file = await deps.runner.objects.get(invoice.r2Key);
    if (!file) return c.json({ error: "not_found" }, 404);
    const copy = new Uint8Array(file.bytes.byteLength);
    copy.set(file.bytes);
    return new Response(copy.buffer, {
      headers: {
        "content-type": file.contentType,
        "content-disposition": `attachment; filename="${invoice.filename}"`,
      },
    });
  });

  app.get("/api/invoices/:id/events", async (c) => {
    const denied = guard(c, deps);
    if (denied) return denied;
    const invoice = await deps.runner.store.getInvoice(c.req.param("id") ?? "");
    if (!invoice) return c.json({ error: "not_found" }, 404);
    return c.json({ events: await deps.runner.store.listEvents(invoice.id) });
  });

  app.post("/api/invoices/:id/approve", async (c) => decide(c, deps, "approved"));
  app.post("/api/invoices/:id/reject", async (c) => decide(c, deps, "rejected"));

  app.get("/api/dead-letters", async (c) => {
    const denied = guard(c, deps);
    if (denied) return denied;
    return c.json({ deadLetters: await deps.runner.store.listDeadLetters() });
  });

  app.post("/api/dead-letters/:id/replay", async (c) => {
    const denied = guard(c, deps);
    if (denied) return denied;
    const letter = await deps.runner.store.getDeadLetter(c.req.param("id") ?? "");
    if (!letter || letter.replayedAt || !letter.invoiceId) return c.json({ error: "not_replayable" }, 409);
    const invoice = await deps.runner.store.getInvoice(letter.invoiceId);
    if (!invoice || invoice.status !== "dead_letter") return c.json({ error: "not_replayable" }, 409);
    await deps.runner.store.markDeadLetterReplayed(letter.id, deps.runner.now().toISOString());
    const posted = await runPost(deps.runner, invoice.id, "replay", {
      maxAttempts: deps.runner.settings.settings.maxPostAttempts,
      throwRetryable: false,
    });
    return c.json(invoiceJson(posted));
  });

  app.get("/api/settings", (c) => {
    const denied = guard(c, deps);
    if (denied) return denied;
    const settings = deps.runner.settings.settings;
    return c.json({
      version: deps.runner.settings.version,
      source: deps.runner.settings.source,
      autoApproveLimit: settings.autoApproveLimit,
      minConfidence: settings.minConfidence,
      homeCurrency: settings.homeCurrency,
      newVendorNeedsApproval: settings.newVendorNeedsApproval,
      paymentTermsDays: settings.paymentTermsDays,
      fallbacks: deps.runner.settings.fallbacks,
    });
  });

  return app;
}

function guard(c: Context, deps: AppDeps): Response | null {
  if (!reviewAllowed(deps, c.req.header("authorization"))) return unauthorized(c);
  return null;
}

async function decide(c: Context, deps: AppDeps, decision: "approved" | "rejected"): Promise<Response> {
  const denied = guard(c, deps);
  if (denied) return denied;
  const invoice = await deps.runner.store.getInvoice(c.req.param("id") ?? "");
  if (!invoice) return c.json({ error: "not_found" }, 404);
  if (invoice.status !== "pending_approval") return c.json({ error: "not_pending" }, 409);
  const body = (await c.req.json().catch(() => null)) as { actor?: unknown; reason?: unknown } | null;
  const actor = typeof body?.actor === "string" ? body.actor : "";
  const reason = typeof body?.reason === "string" ? body.reason : null;
  if (decision === "rejected" && (!reason || reason.trim().length === 0)) {
    return c.json({ error: "reason_required" }, 400);
  }
  const actorError = assertActor(actor, invoice.submitter);
  if (actorError) return c.json({ error: actorError }, actorError === "approver_must_differ_from_submitter" ? 403 : 400);
  const now = deps.runner.now().toISOString();
  await deps.runner.store.appendApproval({
    invoiceId: invoice.id,
    decision,
    actor: actor.trim(),
    reason,
    now,
  });
  if (decision === "rejected") {
    const rejected = await deps.runner.store.updateInvoice(
      invoice.id,
      { status: "rejected", approvedBy: actor.trim() },
      now,
    );
    if (deps.executionMode === "workflow") {
      await deps.sendApproval?.({ invoiceId: invoice.id, decision: "rejected", actor: actor.trim(), reason });
    }
    return c.json(invoiceJson(rejected));
  }
  await deps.runner.store.updateInvoice(invoice.id, { status: "approved", approvedBy: actor.trim() }, now);
  if (deps.executionMode === "workflow") {
    await deps.sendApproval?.({ invoiceId: invoice.id, decision: "approved", actor: actor.trim(), reason });
    const waiting = await deps.runner.store.getInvoice(invoice.id);
    return c.json(invoiceJson(waiting ?? invoice), 202);
  }
  try {
    const posted = await runPost(deps.runner, invoice.id, actor.trim(), {
      maxAttempts: deps.runner.settings.settings.maxPostAttempts,
      throwRetryable: false,
    });
    return c.json(invoiceJson(posted));
  } catch (error) {
    await writeDeadLetter(deps.runner, invoice.id, "post", error, 1);
    const failed = await deps.runner.store.getInvoice(invoice.id);
    return c.json(invoiceJson(failed ?? invoice), 502);
  }
}
